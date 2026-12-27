/**
 * 完成推送：把子代理结果注入主会话。
 *
 * - `customType` 按 agent 区分：`subagent-explorer` / `subagent-worker` / `subagent-reviewer`；`/subagent-prune` 的模型提示词用 `subagent-prune`
 * - 终态/补投递回执首行是 `<subagent id="…" agent="…" state="…">` 标签（`formatHeader`，可带可选 `attempt` / `nudged` 属性）；重跑记录在正文 `<fallback>` 段
 * - `=== subagent <id> · …` 纯文本风格仅用于 asks 提问块的首行（文案在 contract.ts §8 的 `composeAskingInjection`，本文件只负责渲染）
 * - 正文 ≤ 2KB，超出裁切并给落盘路径
 * - 同一 tick 的多条合并成一条，`triggerTurn: true`
 */

import type { ExtensionAPI } from "../lib/host.ts";
import type { SubagentDelivery } from "./types.ts";
import {
	SUMMARY_MISSING_TEXT,
	moreInReportText,
	BLOCKED_NEXT_TEXT,
	FIX_IN_MAIN_TEXT,
	PROMPTS_LINE_HINT,
} from "./contract.ts";
import { formatFileLine, type PatchChange } from "./worktree.ts";

/**
 * 中部预算：summary 之后、固定收尾之前的正文最多占这么多；summary 本身与收尾（artifacts/next/收尾标签）都不参与。
 * 总注入的硬件上限见 INJECT_HARD_LIMIT。
 */
export const INJECT_LIMIT = 2000;

/** 整条注入消息的硬件上限：summary 无上限，所以总长由这里兜底 */
export const INJECT_HARD_LIMIT = 20000;

export type InjectKind = "subagent-explorer" | "subagent-worker" | "subagent-reviewer" | "subagent-prune";

export function customTypeOf(agent: string): InjectKind {
	if (agent === "explorer") return "subagent-explorer";
	if (agent === "reviewer") return "subagent-reviewer";
	return "subagent-worker";
}

/** 毫秒 → `x.xs`。改名 formatElapsedMs 与 thinking-fold 的 formatSeconds（接收秒）区分，同名不同单位是静默 bug 陷阱 */
export function formatElapsedMs(ms: number): string {
	return `${(ms / 1000).toFixed(1)}s`;
}

/** 面向人的状态词；注入首行仍用英文 state（机器可读） */
const STATE_LABELS: Record<string, string> = {
	queued: "queued",
	starting: "starting",
	running: "running",
	asking: "awaiting answer",
	nudging: "nudging",
	reporting: "reporting",
	done: "done",
	fail: "failed",
	timeout: "timed out",
	aborted: "interrupted",
};

export function stateLabel(state: string): string {
	return STATE_LABELS[state] ?? state;
}

/** 复活占的是调度槽位：回执要报这一刻的真相。排队时写死「在跑」就是假话——
 * 主代理读到「resumed」+「在跑」，会据此认定子代理已在工作，反过来读不到停止回执时判不出它其实还没起。 */
export function reviveSlotStatus(queued: boolean): string {
	return queued ? "queued, runs when a slot frees" : "now running";
}

export function formatTokens(n: number): string {
	if (n >= 1000) return `${(n / 1000).toFixed(1)}k`;
	return String(n);
}

/** 末 N 行，保留尾部（错误/结论通常在最后）；前面被丢掉时只留一个省略号 */
export function tailLines(text: string, n: number): string {
	const lines = text.split(/\r?\n/);
	if (lines.length <= n) return text.trim();
	return `…\n${lines.slice(-n).join("\n").trim()}`;
}

export function truncateForInjection(text: string, limit = INJECT_LIMIT): string {
	if (text.length <= limit) return text;
	// 优先在任务边界（空行分界）下刀：多条合并回执不会把最后一条 XML 腰斩；
	// limit-4 保证结果（slice + "\n\n…"）不超 limit（lastIndexOf 的 position 含匹配起点本身）
	const cut = text.lastIndexOf("\n\n", limit - 4);
	if (cut > 0) return `${text.slice(0, cut).trimEnd()}\n\n…`;
	// 找不到任务边界才退化为行边界：尽量在行尾下刀，不在句子中间断开；找不到合适的换行就硬切
	let keep = Math.max(0, limit - 40);
	const nl = text.lastIndexOf("\n", keep);
	if (nl > keep * 0.6) keep = nl;
	return `${text.slice(0, keep).trimEnd()}\n…`;
}

export interface HeaderInput {
	taskId: string;
	agent: string;
	state: string;
	elapsedMs: number;
	/** 生成量（跨轮累加）：只给 widget/日志用，不进回信首行 */
	tokens: number;
	/** 末轮上下文大小（含 cacheRead）：只给窗口估算用，不进回信首行 */
	ctxTokens: number;
	attempt?: number;
	nudges?: number;
	/** 崩溃自动重跑的轮数；次数现在记在正文 <fallback> 段，首行不再带 fallbacks 属性（字段保留，供调用方兼容） */
	fallbacks?: number;
}

export function formatHeader(input: HeaderInput): string {
	const attrs = [`id="${input.taskId}"`, `agent="${input.agent}"`, `state="${input.state}"`];
	if ((input.attempt ?? 1) > 1) attrs.push(`attempt="${input.attempt}"`);
	if ((input.nudges ?? 0) > 0) attrs.push(`nudged="${input.nudges}x"`);
	return `<subagent ${attrs.join(" ")}>`;
}

export interface InjectionFacts {
	/** worker 的交付状态（done / blocked）：紧跟 summary，父代理先知道这单算不算交齐 */
	status?: string;
	/** reviewer 的裁决（approve / request_changes / blocked）：受保一行，紧跟 summary，父代理先知道能不能合 */
	verdict?: string;
	/** reviewer：主会话直接修（fix_in_main 解析为真）：受保一行；假与缺省整行不出 */
	fixInMain?: boolean;
	/** reviewer：按严重度排序的 findings（blocker → nit）；最多展开 8 条，超出指针落 report.md（进尽力池，优先级高于 evidence） */
	findings?: Array<{ severity: string; at: string; issue: string; fix?: string }>;
	/** worker 的评审门建议（skip / suggest / required）：受保一行；父侧路由规则据此决定要不要派 reviewer */
	needsReview?: string;
	/** 空则整行不出 */
	summary?: string;
	/** explorer：坐标（`path:line` / URL / `mcp__server__tool`），全量展示——它们是 summary 的凭据 */
	evidence?: string[];
	/** worker：改动文件；来源是 patch.diff 解析（worktree.ts patchChanges），传空数组 = patch 为空。遗留 string 条目按 M 渲染 */
	files?: Array<PatchChange | string>;
	/** worker：提示词面（来源是 patch.diff 解析，worktree.ts promptSurfaces）；count 永远是总条数，copy 计其中动了模型可见文案的条数（为 0 时省略该属性）；growth 是所列条目的提示词净字符增量合计（任一条带 growth 值才出该属性，0 也照出——机械量化不藏信息）；空数组不出段 */
	prompts?: Array<{ path: string; copy: boolean; growth?: number }>;
	/** worker：越出声明改动范围（spec.paths，worktree.ts outsidePaths）的文件；单行、count 属性、路径逗号连接；空数组 / 不传（未声明范围或不越界）不出段 */
	outside?: string[];
	/** worker：本任务已生效的声明范围（spec.paths 原样）。派发侧放行后回显，让调用方看到“范围真的挂上了”，而不是靠假设；空数组 / 不传（未声明）不出段 */
	declared?: string[];
	/** worker：跑了哪些验证；传空数组 = 没跑 */
	tests?: Array<{ name: string; result: string; detail: string }>;
	caveats?: string[];
	/** 两种 agent 都可选：没看/没做的部分（[] = 自称没缺口，缺字段 = 没表态） */
	notCovered?: string[];
	blockedOn?: string;
	/** 非 done 才有 */
	reason?: string;
	warnings?: string[];
	blockedWrites?: string[];
	/** 没拿到 report.json 时的原始尾巴（已按行裁切；正文只展示最后 5 行，每行 oneLine(200)） */
	tail?: string;
	/** report.json/report.md 是否真实存在：只有为真时空 summary 才打占位行（漏填显形） */
	hasReport?: boolean;
	/** 一次性说明（如重启补投递）；没有就不出这行 */
	note?: string;
	/** 崩溃自动重跑次数（>0 时在 <tail> 之后插 <fallback> 段；进中部预算池） */
	fallbacks?: number;
	/** 每次重跑的一行记录（`#1 exit=7 → same model`），逐条列在 <fallback> 段里 */
	fallbackNotes?: string[];
	dir: string;
	branch?: string;
	patchBytes?: number;
	/** 建树时带进 worktree 的未提交种子字节数（TaskMeta.seedBytes；0 = 干净树）：非 0 才进 artifacts（seed=N） */
	seedBytes?: number;
	/** 收尾提交时被「写空闸门」还原的已跟踪文件（TaskMeta.wiped）：非空才进 artifacts（wiped="a,b"） */
	wiped?: string[];
}

const LINE_MAX = 200;
const INDENT = "    ";

/** 一行化：折叠换行、控制宽度，不制造“半个句子”的断点 */
const oneLine = (text: string, max = LINE_MAX): string => {
	const flat = text.replace(/\s+/g, " ").trim();
	return flat.length <= max ? flat : `${flat.slice(0, max - 1)}…`;
};

/**
 * summary 块：父代理主要靠它一次拿到答案，所以不裁切、不拼行，多行原样保留（只去掉行尾空白与公共缩进）。
 * 返回的已经是最终行，不参与下面的裁剪预算。
 */
function summaryBlock(summary: string | undefined, hasReport: boolean): string[] {
	const raw = (summary ?? "").trim();
	// 漏填只有「交了 report 但 summary 是空的」才打占位显形；没交 report 时连占位都不出（原始尾巴已在 <tail> 里）
	if (!raw) return hasReport ? [`  <summary>${SUMMARY_MISSING_TEXT}</summary>`] : [];
	const rows = raw.split(/\r?\n/).map((line) => line.trimEnd());
	if (rows.length === 1) return [`  <summary>${rows[0]!.trim()}</summary>`];
	const out = ["  <summary>"];
	for (const row of rows) out.push(row.trim().length > 0 ? `${INDENT}${row.trim()}` : "");
	out.push("  </summary>");
	return out;
}

/** 落盘位置不放正文，只给“还有几条在 report.md”的小尾巴 */
const moreIn = (shown: number, total: number): string => `${INDENT}${moreInReportText(total - shown)}`;

/**
 * 正文拼装：XML 骨架 + `•` 小圆点逐层缩进（与 pi 自己的返回排版一致）。
 * 时间不进正文（由 widget/日志负责）；patch 仍落盘，只在 `<artifacts>` 处点一句。
 *
 * 双池 + 固定尾：
 * - 受保池（status / blocked_on / reason / warning / note / tail / fallback）：有就渲染，永不进 INJECT_LIMIT 预算；
 * - 尽力池（findings > evidence > tests > not_covered > caveats > blocked_paths）：先把各段行数组全部生成，再按优先级整段装入；
 *   段长 = lines.join("\n").length，装得下（≤ 剩余）整段装入并扣减，装不下整段丢弃（不得丢半段）；
 *   被丢弃段的完整条目数之和在尽力池末尾给一行 moreInReportText 指针；
 * - 固定尾（<files>）：全列无上限、不设预算、不带 moreIn 指针，与 <fallback>/<prompts> 同级拼装，永不被丢。
 */
export function composeInjection(header: string, f: InjectionFacts): string {
	const summaryLines = summaryBlock(f.summary, f.hasReport === true);
	// 首行 state：reason 去重与 blocked_paths 门控要复用
	const headState = header.match(/state="([^"]*)"/)?.[1];

	// 受保池：全部行数组先构建，永不参与预算
	const statusLines: string[] = [];
	if (f.status) statusLines.push(`  <status>${oneLine(f.status)}</status>`);
	const verdictLines: string[] = [];
	if (f.verdict) verdictLines.push(`  <verdict>${oneLine(f.verdict)}</verdict>`);
	// 主会话直接修：受保单行，不论预算；假与缺省不出行
	const fixInMainLines: string[] = [];
	if (f.fixInMain) fixInMainLines.push(FIX_IN_MAIN_TEXT);
	const needsReviewLines: string[] = [];
	if (f.needsReview && f.needsReview.trim()) needsReviewLines.push(`  <needs_review>${oneLine(f.needsReview)}</needs_review>`);
	const blockedOnLines: string[] = [];
	if (f.blockedOn && f.blockedOn.trim()) blockedOnLines.push(`  <blocked_on>${oneLine(f.blockedOn)}</blocked_on>`);
	// blocked 交卷的下一步：运行时状态是 done（进程已终结、worktree 可能已摘），可取值的是分支产出，
	// 缺的那块只能新派。这句话只在这一刻有用，所以进结果块，不进 L1/L0（常驻就是每轮计费空话）。
	const nextLines: string[] = [];
	if (f.status === "blocked") nextLines.push(BLOCKED_NEXT_TEXT);
	// reason 与 state 同义时省略：首行已带 state="timeout"，再写 "timed out" 是重复（注入修正 §3）
	const reasonNorm = f.reason?.trim().toLowerCase();
	const reasonRedundant =
		headState !== undefined &&
		reasonNorm !== undefined &&
		(reasonNorm === headState.toLowerCase() || reasonNorm === (STATE_LABELS[headState] ?? "").toLowerCase());
	const reasonLines: string[] = [];
	if (f.reason && !reasonRedundant) reasonLines.push(`  <reason>${oneLine(f.reason)}</reason>`);
	const warningLines: string[] = [];
	if (f.warnings && f.warnings.length > 0) warningLines.push(`  <warning>${oneLine(f.warnings.join("; "))}</warning>`);
	const noteLines: string[] = [];
	if (f.note) noteLines.push(`  <note>${oneLine(f.note)}</note>`);
	const tailLines: string[] = [];
	if (f.tail) {
		// tail 只在无报告时出现；no-report 属性让父代理一眼看出这是原始尾巴、不是漏写报告（§3：不新增标签）
		// 只留最后 5 行，每行过 oneLine(200)：调用方给 15 行，正文只进 5 行
		tailLines.push("  <tail no-report>");
		for (const line of f.tail.split(/\r?\n/).slice(-5)) tailLines.push(`${INDENT}${oneLine(line)}`);
		tailLines.push("  </tail>");
	}
	const fallbackLines: string[] = [];
	if ((f.fallbacks ?? 0) > 0) {
		fallbackLines.push(`  <fallback count="${f.fallbacks}">`);
		for (const note of f.fallbackNotes ?? []) fallbackLines.push(`${INDENT}• ${oneLine(note)}`);
		fallbackLines.push("  </fallback>");
	}
	// 提示词面：单行，与 <fallback> 同批受保行（不参与 INJECT_LIMIT 预算）；
	// 路径用 `, ` 连接；count 是总条数，copy 为 0 时省略该属性，growth 是所列条目提示词净字符增量合计（任一条带值才出，0 也照出）；整行过 oneLine(200)；空数组不出段
	const promptsLines: string[] = [];
	if (f.prompts && f.prompts.length > 0) {
		const copyCount = f.prompts.filter((p) => p.copy).length;
		const growths = f.prompts.map((p) => p.growth).filter((g): g is number => typeof g === "number");
		const attrs = [`count="${f.prompts.length}"`];
		if (copyCount > 0) attrs.push(`copy="${copyCount}"`);
		if (growths.length > 0) attrs.push(`growth="${growths.reduce((a, b) => a + b, 0)}"`);
		// 整条标签体过 oneLine(200)；两条空格缩进（与 <summary>/<artifacts> 同级，不用 4 格的 INDENT；oneLine 会 trim 行内空白所以放外面）
		promptsLines.push(`  ${oneLine(`<prompts ${attrs.join(" ")}>${f.prompts.map((p) => p.path).join(", ")}</prompts>`)}`);
		// 读法随行：这句只在真看到 <prompts> 时才付钱，所以从 L0 工具描述搬到这里（文案在 contract.ts）
		promptsLines.push(`  ${oneLine(PROMPTS_LINE_HINT, 220)}`);
	}
	// 越界改动：同 <prompts> 单行受保段——count 是总条数，路径逗号连接，整行过 oneLine(200)；空数组不出段
	const outsideLines: string[] = [];
	if (f.outside && f.outside.length > 0) {
		outsideLines.push(`  ${oneLine(`<outside count="${f.outside.length}">${f.outside.join(", ")}</outside>`)}`);
	}
	// 已生效的声明范围：同 <prompts>/<outside> 的单行受保段——回显让调用方确认防护真的生效了（空数组不出段）
	const declaredLines: string[] = [];
	if (f.declared && f.declared.length > 0) {
		// 只裁正文、不裁标签：声明很多条时也要留一个闭合的 </paths>（骨架不破，count 仍是总条数）
		const body = oneLine(f.declared.join(", "), LINE_MAX - 24);
		declaredLines.push(`  <paths count="${f.declared.length}">${body}</paths>`);
	}

	// 固定尾：<files> 全列（无 20 条上限、无 moreIn 指针、不参与 INJECT_LIMIT 预算），与 <fallback>/<prompts> 同级，永不被丢
	// 乙格式：`• M path +38 -7`（0 侧省略 / 二进制 bin / R 两侧）；遗留 string 条目按 M 渲染；count 为全部条数
	const filesLines: string[] = [];
	if (f.files && f.files.length > 0) {
		const items = f.files.map((x) => (typeof x === "string" ? ({ path: x, status: "M" as const, added: 0, removed: 0 } satisfies PatchChange) : x));
		filesLines.push(`  <files count="${f.files.length}">`);
		for (const c of items) filesLines.push(`${INDENT}• ${oneLine(formatFileLine(c))}`);
		filesLines.push("  </files>");
	}

	// 尽力池：单段上限（tests fail-skip 5 / caveats 8 / blocked_paths 5）；先全部生成行数组，再按优先级装入
	const segments: Array<{ lines: string[]; dropCount: number }> = [];

	if (f.findings && f.findings.length > 0) {
		// findings 是 reviewer 回执的主体：按严重度排序展示，前 8 条展开，其余指针落 report.md；空数组不出段
		const seg: string[] = ["  <findings>"];
		f.findings.slice(0, 8).forEach((fd, i) => {
			const fix = fd.fix ? ` — fix: ${oneLine(fd.fix)}` : "";
			seg.push(`${INDENT}${i + 1}. [${oneLine(fd.severity)}] ${oneLine(`${fd.at} ${fd.issue}`.trim())}${fix}`);
		});
		if (f.findings.length > 8) seg.push(moreIn(8, f.findings.length));
		seg.push("  </findings>");
		segments.push({ lines: seg, dropCount: f.findings.length });
	}

	if (f.evidence && f.evidence.length > 0) {
		const seg: string[] = ["  <evidence>"];
		for (const ref of f.evidence) seg.push(`${INDENT}• ${oneLine(ref)}`);
		seg.push("  </evidence>");
		segments.push({ lines: seg, dropCount: f.evidence.length });
	}

	if (f.tests && f.tests.length > 0) {
		// pass 项聚成一行省预算（name 原文 · 连接，整行过 oneLine(200)）；
		// fail/skip 逐条带大写前缀，最多 5 条，超出指针落 report.md
		const pass = f.tests.filter((t) => t.result === "pass");
		const other = f.tests.filter((t) => t.result !== "pass");
		const seg: string[] = ["  <tests>"];
		if (pass.length > 0) {
			seg.push(`${INDENT}• ${oneLine(pass.map((t) => t.name).join(" · "))} → ${pass.length} pass`);
		}
		for (const t of other.slice(0, 5)) {
			seg.push(`${INDENT}• ${oneLine(t.name)} → ${t.result.toUpperCase()} · ${oneLine(t.detail)}`);
		}
		if (other.length > 5) seg.push(moreIn(5, other.length));
		seg.push("  </tests>");
		segments.push({ lines: seg, dropCount: f.tests.length });
	}

	if (f.notCovered && f.notCovered.length > 0) {
		// 缺口段：催收尾之后，主代理先要知道“还剩什么没看”
		const seg: string[] = ["  <not_covered>"];
		f.notCovered.forEach((c, i) => {
			seg.push(`${INDENT}${i + 1}. ${oneLine(c)}`);
		});
		seg.push("  </not_covered>");
		segments.push({ lines: seg, dropCount: f.notCovered.length });
	}

	if (f.caveats && f.caveats.length > 0) {
		// caveats 是“做了但不确定”，编号列出，最多 8 条，超出给 report.md 指针
		const seg: string[] = ["  <caveats>"];
		f.caveats.slice(0, 8).forEach((c, i) => {
			seg.push(`${INDENT}${i + 1}. ${oneLine(c)}`);
		});
		if (f.caveats.length > 8) seg.push(moreIn(8, f.caveats.length));
		seg.push("  </caveats>");
		segments.push({ lines: seg, dropCount: f.caveats.length });
	}

	// blocked_paths 是非 done 态的信号：done 时“写被拦”不该再进正文，只留首行 state
	if (f.blockedWrites && f.blockedWrites.length > 0 && headState !== "done") {
		const seg: string[] = ["  <blocked_paths>"];
		for (const p of f.blockedWrites.slice(0, 5)) seg.push(`${INDENT}• ${oneLine(p)}`);
		if (f.blockedWrites.length > 5) seg.push(moreIn(5, f.blockedWrites.length));
		seg.push("  </blocked_paths>");
		segments.push({ lines: seg, dropCount: f.blockedWrites.length });
	}

	// 装入：段长 = lines.join("\n").length；装得下（≤ 剩余）就整段装入并扣减，装不下整段丢弃（不得丢半段）
	let budget = INJECT_LIMIT;
	let dropped = 0;
	const effort: string[] = [];
	for (const seg of segments) {
		const segLen = seg.lines.join("\n").length;
		if (segLen <= budget) {
			effort.push(...seg.lines);
			budget -= segLen;
		} else {
			dropped += seg.dropCount;
		}
	}
	// 被丢弃段不进正文展开：完整条目数之和给一行 report.md 指针
	if (dropped > 0) effort.push(`${INDENT}${moreInReportText(dropped)}`);

	const artifacts = [`dir="${f.dir}"`];
	if (f.patchBytes !== undefined) artifacts.push(`patch="patch.diff ${(f.patchBytes / 1024).toFixed(1)}KB"`);
	if (f.seedBytes !== undefined && f.seedBytes > 0) artifacts.push(`seed="${f.seedBytes}"`);
	// 被写空后还原的路径：合并时要对出「这份产出缺了哪几处」，所以给坐标而不是只给计数（最多列 3 个）
	if (f.wiped && f.wiped.length > 0) {
		const head = f.wiped.slice(0, 3).join(",");
		artifacts.push(`wiped="${f.wiped.length > 3 ? `${head} +${f.wiped.length - 3}` : head}"`);
	}
	if (f.branch) artifacts.push(`branch="${f.branch}"`);
	// 固定收尾：dir / patch / branch 是主代理合并时要用的坐标，骨架也不能破，所以不跟中部抢预算
	const lines: string[] = [
		header,
		...summaryLines,
		...statusLines,
		...verdictLines,
		...fixInMainLines,
		...needsReviewLines,
		...blockedOnLines,
		...nextLines,
		...reasonLines,
		...warningLines,
		...effort,
		...noteLines,
		...tailLines,
		...fallbackLines,
		...promptsLines,
		...declaredLines,
		...outsideLines,
		...filesLines,
		`  <artifacts ${artifacts.join(" ")}/>`,
		"</subagent>",
	];
	return lines.join("\n");
}

/** 发送失败重试的基础间隔（ms）：50→100→200… 每次连续失败翻倍，到 INJECT_RETRY_MAX_MS 封顶，避免热循环 */
export const INJECT_RETRY_BASE_MS = 50;
/** 发送失败重试间隔的上限（ms） */
export const INJECT_RETRY_MAX_MS = 5000;

/** 第 N 次连续发送失败（N 从 0 起）后的重试间隔（ms）：base→base×2→…→max 封顶。纯函数，测试可注入参数。 */
export function nextRetryDelay(failures: number, base: number = INJECT_RETRY_BASE_MS, max: number = INJECT_RETRY_MAX_MS): number {
	return Math.min(base * 2 ** failures, max);
}

export interface InjectorOptions {
	/** 覆盖基础重试间隔（ms），默认 INJECT_RETRY_BASE_MS（测试可注入短延时） */
	retryDelayMs?: number;
	/** 覆盖重试间隔上限（ms），默认 INJECT_RETRY_MAX_MS */
	maxRetryDelayMs?: number;
}

export interface InjectorQueueHooks {
	/** 同步发送失败时回调（每次失败都会调用；用于把错误写进任务状态/UI） */
	onFailure?: (error: unknown, failures: number) => void;
	/** 完成回执投递方式：steer（默认，下一模型步骤插入）或 followUp（等父代理自然收尾） */
	delivery?: SubagentDelivery;
}

/** 同 tick 合并 + 逐条发送 */
export class Injector {
	private readonly pi: ExtensionAPI;
	private readonly retryBaseMs: number;
	private readonly retryMaxMs: number;
	private pending: Array<{ kind: InjectKind; text: string; resolve: () => void; onFailure?: InjectorQueueHooks["onFailure"]; delivery?: SubagentDelivery }> = [];
	private timer: ReturnType<typeof setTimeout> | undefined;
	/** 连续 flush 失败次数：决定重试间隔；全成功一次后归 0 */
	private failures = 0;
	/** session_shutdown 之后、session_start revive 之前：拦截新注入，pending 条目留给下一轮 recover */
	private inert = false;

	constructor(pi: ExtensionAPI, options: InjectorOptions = {}) {
		this.pi = pi;
		this.retryBaseMs = options.retryDelayMs ?? INJECT_RETRY_BASE_MS;
		this.retryMaxMs = options.maxRetryDelayMs ?? INJECT_RETRY_MAX_MS;
	}

	/** Push a message. The returned Promise resolves when the message was successfully sent;
	 *  on send failure the item is re-queued and retried automatically with bounded backoff,
	 *  no external queue/flush/turn_end trigger needed.
	 *  While inert (session_shutdown → revive 之间) 不登记，返回永久 pending 的 Promise（claim 保留，由下一轮 recover 接手）。 */
	queue(kind: InjectKind, text: string, hooks?: InjectorQueueHooks): Promise<void> {
		if (this.inert) return new Promise<void>(() => {});
		let resolveFn: () => void = () => {};
		const p = new Promise<void>(r => { resolveFn = r; });
		this.pending.push({ kind, text, resolve: resolveFn, onFailure: hooks?.onFailure, delivery: hooks?.delivery });
		if (this.timer) return p;
		this.timer = setTimeout(() => {
			this.timer = undefined;
			this.flush();
		}, 0);
		return p;
	}

	flush(): void {
		if (this.inert) return;
		const batch = this.pending;
		this.pending = [];
		if (batch.length === 0) return;
		// 同 kind + 同 delivery 合并为一条；不同 kind 或投递方式各发一条
		type PendingItem = (typeof this.pending)[number];
		const merged = new Map<string, { kind: InjectKind; delivery?: SubagentDelivery; items: Array<{ text: string; resolve: () => void; onFailure?: InjectorQueueHooks["onFailure"]; delivery?: SubagentDelivery }> }>();
		for (const item of batch) {
			const key = `${item.kind}\u0000${item.delivery ?? "steer"}`;
			const group = merged.get(key) ?? { kind: item.kind, delivery: item.delivery, items: [] };
			group.items.push({ text: item.text, resolve: item.resolve, onFailure: item.onFailure, delivery: item.delivery });
			merged.set(key, group);
		}
		const failed: PendingItem[] = [];
		for (const { kind, delivery, items } of merged.values()) {
			const body = truncateForInjection(items.map(i => i.text).join("\n\n"), INJECT_HARD_LIMIT);
			try {
				this.pi.sendMessage(
					{
						customType: kind,
						content: [{ type: "text", text: body }],
						display: true,
					},
					delivery === "followUp" ? { triggerTurn: true, deliverAs: "followUp" } : { triggerTurn: true },
				);
				// 成功：回执每条消息
				for (const i of items) i.resolve();
			} catch (error) {
				// 失败：不丢，放回 pending；由 scheduleRetry 挂有界退避的自动重试
				const failures = this.failures + 1;
				for (const i of items) {
					failed.push({ kind, text: i.text, resolve: i.resolve, onFailure: i.onFailure, delivery: i.delivery });
					if (i.onFailure) {
						try {
							i.onFailure(error, failures);
						} catch {
							/* 观察者回调失败不能影响重试 */
						}
					}
				}
			}
		}
		if (failed.length > 0) {
			this.pending.push(...failed);
			this.scheduleRetry();
		} else {
			this.failures = 0;
		}
	}

	/** 发送失败后挂下一次重试（有界退避）。已有在飞 timer（queue 的 0ms 立即 flush 或更早挂的重试）时不叠加。
	 *  重试 timer unref：进程没有别的活跃句柄时，pending 重试不拖住进程退出——条目留在盘上 claim，由下一轮 recover 接手。 */
	private scheduleRetry(): void {
		if (this.inert || this.timer) return;
		const delay = nextRetryDelay(this.failures, this.retryBaseMs, this.retryMaxMs);
		this.failures += 1;
		const t = setTimeout(() => {
			this.timer = undefined;
			this.flush();
		}, delay);
		t.unref?.();
		this.timer = t;
	}

	/** session_shutdown：停掉重试定时器并拦截新注入；pending 条目与其回执 Promise 原样保留（未投递的 claim 由下一轮 recover / 补投接手）。
	 *  /reload 或进程退出后，旧运行时的定时器不会继续向已关闭的会话注入。 */
	dispose(): void {
		if (this.timer) clearTimeout(this.timer);
		this.timer = undefined;
		this.inert = true;
	}

	/** session_start 同实例重新进会话（/new 不换模块）：解除拦截；pending 条目自动续上有界退避重试。 */
	revive(): void {
		this.inert = false;
		if (this.pending.length > 0) this.scheduleRetry();
	}
}
