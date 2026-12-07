/**
 * subagent 的纯渲染面：widget 右侧摘要的行/签名（widgetRows / widgetSignature / NO_PAINT）、
 * 注入回执（renderInjection / renderAsking / renderRecovered 及其专属助手）与掐停首行 stoppedHeader。
 * 不持有任何可变状态：任务表 / 顺序等闭包状态由 index.ts 以入参传入；widget 的推/清闸门
 * （widgetUi / widgetPaint / pushedRight / lastSignature）与 refreshWidget 留在 index.ts。
 */

import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { composeAskingInjection, fixInMainWanted, STOP_REASON_PREFIX } from "./contract.ts";
import { composeInjection, formatElapsedMs, formatHeader, tailLines, type InjectionFacts } from "./inject.ts";
import { fallbackNotes } from "./shared.ts";
import { readJson as readJsonFile, taskPaths, type TaskPaths } from "./state.ts";
import { TERMINAL_STATES, type TaskMeta, type TaskRuntime, type TaskState } from "./types.ts";
import { type Paint, type WidgetRow } from "./widget.ts";
import { patchChanges, outsidePaths, promptSurfaces } from "./worktree.ts";

/** 注入尾部行数预算（口径同 tail-read.ts 的 readTailLines；index.ts 的 output.md 尾读共用） */
export const INJECT_TAIL_LINES = 15;

// ── 掐停：不是故障，是调用方让它停 ──────────────────────────────────

/**
 * 掐停回执的首行：`state="aborted"` 仍是机器可读的 aborted（状态机不动），这一行补上
 * 「调用方让它停的、还能续」，别让调用方只看到 aborted 就当这单砸了。
 * 只认掐停自己的 reason 前缀：真超时 / 自己崩的 aborted 不贴这两个属性。
 */
export function stoppedHeader(header: string, state: TaskState, reason?: string): string {
	if (state !== "aborted" || !reason?.startsWith(STOP_REASON_PREFIX)) return header;
	// 排队中被掐的活儿压根没起过进程，worktree 里没东西可续——只报「谁停的」，不许续跑的诺
	const resumable = reason.startsWith(`${STOP_REASON_PREFIX} (queued)`) ? "" : " resumable=\"subagent_ops op=resume\"";
	return header.replace(/>$/, ` stopped="by the caller"${resumable}>`);
}

// ── widget ──────────────────────────────────────────────────────

/** 主题不可得时的退化画刷（widget 永远渲染在实时主题下，这只是保险） */
export const NO_PAINT: Paint = { fg: (_color, input) => input, bold: (input) => input };

/** 活动任务 → 行；终态任务不上 widget（结果已经注入过） */
export function widgetRows(order: readonly string[], tasks: ReadonlyMap<string, TaskRuntime>): WidgetRow[] {
	const rows: WidgetRow[] = [];
	const now = Date.now();
	for (const id of order) {
		const rt = tasks.get(id);
		if (!rt || TERMINAL_STATES.has(rt.meta.state)) continue;
		rows.push({
			agent: rt.meta.spec.agent,
			state: rt.meta.state,
			model: rt.meta.model,
			effort: rt.meta.thinking,
			tool: rt.currentToolDetail ?? rt.currentTool,
			// 与 subagent_ops(status) 同一 startedAt > 0 守卫：坏 meta（startedAt=0）时 elapsed 记 0，防 now-0 出几十亿秒
			elapsedMs: rt.startedAt > 0 ? (rt.endedAt ?? now) - rt.startedAt : 0,
			asking: rt.meta.pending?.question,
			isolation: rt.meta.isolation,
		});
	}
	return rows;
}

/** 当前画面内容签名：只看「会改变像素」的东西。
 * 耗时不计入——widget 不显示秒数，把它算进签名只会让整屏每秒重画一次；
 * 开着秒表的场景在浮层详情页，那里自己按秒刷新。 */
export function widgetSignature(rows: WidgetRow[]): string {
	return rows
		.map((row) => `${row.agent}|${row.state}|${row.model ?? ""}|${row.effort ?? ""}|${row.tool ?? ""}|${row.asking ?? ""}|${row.isolation ?? ""}`)
		.join("\n");
}

// ── 注入回执 ──────────────────────────────────────────────────────

/** 固定行：标题 / 问题原文 / 怎么回 / 回什么（计划 §11） */
export function renderAsking(rt: TaskRuntime, pending: { n: number; question: string }): string {
	const elapsed = formatElapsedMs(Date.now() - (rt.startedAt || Date.now()));
	return composeAskingInjection(rt.meta.taskId, rt.meta.spec.agent, elapsed, pending.question);
}

export function renderInjection(
	rt: TaskRuntime,
	state: TaskState,
	elapsed: number,
	paths: TaskPaths,
	patch?: { patchFile: string; patchBytes: number },
	report?: Record<string, unknown>,
): string {
	const head = formatHeader({
		taskId: rt.meta.taskId,
		agent: rt.meta.spec.agent,
		state,
		elapsedMs: elapsed,
		tokens: rt.outTokens,
		ctxTokens: rt.ctxTokens,
		attempt: rt.meta.attempt,
		nudges: rt.meta.nudges,
		fallbacks: rt.meta.fallbacks,
	});
	const reason = state === "done" ? undefined : rt.meta.reason ?? "unknown";
	const blocked = blockedPaths(paths);
	return composeInjection(stoppedHeader(head, state, rt.meta.reason), {
		...reportFacts(rt.meta.spec.agent, report, patch?.patchFile),
		declared: rt.meta.spec.paths,
		outside: outsideOf(rt.meta, patch?.patchFile),
		tail: report ? undefined : transcriptTail(rt),
		hasReport: Boolean(report),
		dir: paths.dir,
		branch: rt.meta.branch,
		patchBytes: patch?.patchBytes,
		seedBytes: rt.meta.seedBytes,
		wiped: rt.meta.wiped,
		reason,
		warnings: rt.meta.warnings,
		fallbacks: rt.meta.fallbacks,
		fallbackNotes: rt.meta.exitCodes && rt.meta.exitCodes.length > 0 ? fallbackNotes(rt.meta.exitCodes) : undefined,
		blockedWrites: blocked.length > 0 ? blocked : undefined,
	});
}

/** 没有 report.json 时，拿子代理最后几行输出顶上；空就什么都不出 */
function transcriptTail(rt: TaskRuntime): string | undefined {
	const text = rt.transcript.join("\n").trim();
	return text ? tailLines(text, INJECT_TAIL_LINES) : undefined;
}

/**
 * report.json → 注入字段。字段的“有/无”在这里决定：必填字段在 schema 里仍然必填，
 * 但空数组与空串不占注入行。改动清单不取自 report（files_changed 已退场、多写也静默忽略）：
 * 由 patchChanges(patchFile) 机械解析 patch.diff；patch 文件缺失或读不出 → 空数组（<files> 段不出，不回退自报值）。
 */
function reportFacts(agent: string, report?: Record<string, unknown>, patchFile?: string): Omit<InjectionFacts, "dir"> {
	if (!report) return {};
	const status = typeof report.status === "string" && report.status.trim() ? report.status.trim() : undefined;
	const summary = typeof report.summary === "string" ? report.summary : undefined;
	const caveats = Array.isArray(report.caveats) ? report.caveats.map(String) : undefined;
	const notCovered = Array.isArray(report.not_covered) ? report.not_covered.map(String) : undefined;
	if (agent === "explorer") {
		const evidence = Array.isArray(report.evidence) ? report.evidence.map(String) : undefined;
		return { status, summary, evidence, caveats, notCovered };
	}
	if (agent === "reviewer") {
		// reviewer 回执：裁决 + 按严重度排序的 findings；没有 status/tests（它不写码不跑命令）
		const verdict = typeof report.verdict === "string" && report.verdict.trim() ? report.verdict.trim() : undefined;
		const findings = (Array.isArray(report.findings) ? report.findings : []).map((raw) => {
			const f = (raw ?? {}) as Record<string, unknown>;
			return {
				severity: String(f.severity ?? "?"),
				at: String(f.at ?? ""),
				issue: String(f.issue ?? ""),
				fix: typeof f.fix === "string" && f.fix.trim() ? f.fix.trim() : undefined,
			};
		});
		const blockedOn = typeof report.blocked_on === "string" ? report.blocked_on : undefined;
		// 路由提示：只有明确说 yes 才出这一行（解析容错在 fixInMainWanted；缺省/乱写一律不触发）
		const fixInMain = fixInMainWanted(report.fix_in_main) || undefined;
		return { verdict, summary, findings, caveats, notCovered, blockedOn, fixInMain };
	}
	const files = patchFile ? patchChanges(patchFile) : [];
	// 提示词面吃 files 的同一份解析结果（不二次读 patch.diff）；无 patch 时 files 为空 → 不出段
	const prompts = promptSurfaces(files);
	const tests = (Array.isArray(report.tests) ? report.tests : []).map((raw) => {
		const t = (raw ?? {}) as Record<string, unknown>;
		return { name: String(t.name ?? "?"), result: String(t.result ?? "?"), detail: String(t.detail ?? "") };
	});
	const blockedOn = typeof report.blocked_on === "string" ? report.blocked_on : undefined;
	// 评审门建议：父侧路由规则据此决定要不要派 reviewer（skip / suggest / required；缺省 = 未表态）
	const needsReview =
		typeof report.needs_review === "string" && report.needs_review.trim() ? report.needs_review.trim() : undefined;
	return { status, summary, files, prompts, tests, caveats, notCovered, blockedOn, needsReview };
}

/**
 * 命线对账：patch 改动里越出全部声明范围（spec.paths）的文件；未声明范围、无 patch 或无越界 → undefined（<outside> 段不出）。
 */
function outsideOf(meta: TaskMeta, patchFile: string | undefined): string[] | undefined {
	const declared = meta.spec.paths;
	if (!declared || declared.length === 0 || !patchFile) return undefined;
	const out = outsidePaths(patchChanges(patchFile), declared);
	return out.length > 0 ? out : undefined;
}

/** 读 `<taskDir>/paths.log` 里的 BLOCK 行 → 注入里拼 `越界写：…` */
function blockedPaths(paths: TaskPaths): string[] {
	let text: string;
	try {
		text = readFileSync(join(paths.dir, "paths.log"), "utf8");
	} catch {
		return [];
	}
	const seen = new Set<string>();
	for (const line of text.split(/\r?\n/)) {
		const parts = line.split("\t");
		if (parts.length < 4 || parts[1] !== "BLOCK") continue;
		seen.add(`${parts[2]} ${parts.slice(3).join("\t").slice(0, 120)}`);
	}
	return [...seen];
}

// ── 崩溃恢复（task-04） ──────────────────────────────────────

/** 重启后补投递：优先用 report.json，否则拿 stdout 尾部顶上 */
export function renderRecovered(rt: TaskRuntime, dir: string, noteOverride?: string): string {
	const paths = taskPaths(dir);
	const report = readJsonFile<Record<string, unknown>>(paths.reportJson);
	// 与 makeRuntime 同风格：Date.parse 坏值 → NaN，必须拦住，别让 NaN / 0 基准流进下面的 Math.max
	const startedRaw = rt.meta.startedAt ? Date.parse(rt.meta.startedAt) : 0;
	const startedAt = Number.isFinite(startedRaw) ? startedRaw : 0;
	const endedRaw = rt.meta.endedAt ? Date.parse(rt.meta.endedAt) : startedAt;
	const endedAt = Number.isFinite(endedRaw) ? endedRaw : startedAt;
	const head = formatHeader({
		taskId: rt.meta.taskId,
		agent: rt.meta.spec.agent,
		state: rt.meta.state,
		elapsedMs: Math.max(0, endedAt - startedAt),
		tokens: rt.meta.outTokens ?? 0,
		ctxTokens: rt.meta.ctxTokens ?? 0,
		attempt: rt.meta.attempt,
		nudges: rt.meta.nudges,
		fallbacks: rt.meta.fallbacks,
	});
	const patchBytes = existsSync(paths.patch) ? statSync(paths.patch).size : undefined;
	return composeInjection(stoppedHeader(head, rt.meta.state, rt.meta.reason), {
		...reportFacts(rt.meta.spec.agent, report, paths.patch),
		outside: outsideOf(rt.meta, paths.patch),
		tail: report ? undefined : tailOfFile(paths.stdoutLog),
		dir: paths.dir,
		branch: rt.meta.branch,
		patchBytes,
		reason: rt.meta.reason,
		warnings: rt.meta.warnings,
		fallbacks: rt.meta.fallbacks,
		fallbackNotes: rt.meta.exitCodes && rt.meta.exitCodes.length > 0 ? fallbackNotes(rt.meta.exitCodes) : undefined,
		note: noteOverride ?? (report ? "re-delivered after restart" : "re-delivered after restart, the previous run never reported"),
	});
}

function tailOfFile(file: string): string | undefined {
	try {
		if (!existsSync(file)) return undefined;
		const text = readFileSync(file, "utf8").trimEnd();
		return text ? tailLines(text, INJECT_TAIL_LINES) : undefined;
	} catch {
		return undefined;
	}
}
