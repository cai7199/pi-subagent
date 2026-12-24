/**
 * 子代理提示词与契约的唯一真源（single source of truth）
 *
 * 为什么是 .ts 而不是 .md/.json：字段 `description` 本身就是提示词，且 schema 是 typebox
 * 可执行对象（直接进 `pi.registerTool`）；本仓库无构建链，.ts 直加载，md/json 作源要多一道生成步骤。
 *
 * 分区（按「谁读」切，不按文件切）：
 *   §1 caps     硬限制常量（条数/字节/超时）——提示词与校验器引用同一份
 *   §2 起按「谁读」分节：共享原子（状态语义、空值字面、路径规则）就地定义在第一个用到它的
 *      消费章节里（`STATUS` 在 §4 前言，`*_EMPTY_TEXT` 在 §8），不另设 atoms/views 两层——
 *      改一句话不该要跨两处跳。
 *   §4 schema   字段契约：§4a 任务书 / §4b report / §4c 校验器
 *   §5 dispatch 派发侧：工具与参数 description（主代理读）        ← S2
 *   §6 child    子代理侧：report / ask_parent 文案                ← S3
 *   §7 behavior 行为文案：拦截理由、催缴词                         ← S4/S5
 *   §8 runtime  注入渲染：空值字面与截断说明（主代理读）          ← S5
 *   §9 render   落盘渲染：report.md（人读，不进上下文）
 *   §10 builtin 内置 agent 定义：整份 md 原文（同名本地文件整体覆盖）
 *
 * 纪律：本文件不 import `pi`，不注册任何东西，不发请求——只有常量、纯函数与 schema。
 * 入口文件只 import 自己需要的段落，不得反向被 import。
 *
 * 文案分层判据（改任何 description 前先过这几行，完整版见 skill `prompt-schema-contract`）：
 *   description 在「选」的时候被读，schema 在「填」的时候被校验。
 *   L1 工具描述：只回答「选不选我」——何时用/何时不用、产出什么、代价；不写字段怎么填。
 *   L2 参数组描述：一句话身份 + 组级策略；不重复字段级细节。
 *   L3 字段描述：语义、相对谁、判据、例子——给例子不给数字（字符数/行数/token 这类模型算不出的量）。
 *   L4 结构：required/enum/maxItems/maxLength/联合类型/归一化；硬约束落这里，或 execute 逐条拒（不温和截断）。
 *   同一目标从弱到强：散文描述 < 字段描述 < 结构约束 < 宽容归一化 < 报错教学——能用右边的，不用左边的。
 *   harness 强制的（上限/必填/拒收）提示词里删，harness 的效果（拿到什么/是否阻塞/代价）留一句；判据见 skill 的 Harness-owned 段。
 *   自检：删描述测试（删掉 description 仍能被正确调用 = 它只在讲选型，合格）；
 *         字段可寻性（description 提到的字段名 schema 里也有 = 重复，删）。
 *
 * 三套 report：explorer（来源坐标或检索范围）/ worker（父侧解析 patch.diff）/ reviewer（精确问题坐标）。
 * 子代理看不到本文件，只能看到 `description`——所以每条措辞必须自足。
 *
 * 「什么算提示词」的边界：进模型上下文、或写给人读的成段自然语言
 * （工具/参数 description、发给子代理的行、主代理读的回执与答复行、report.md 这类落盘的提示行）= 提示词，归本文件；
 * 纯日志行、异常透传、代码注释不算。
 * 主代理侧文案的分区归属：派发预检拒因（repoProblem / startEntryPath / checkBriefPaths）随「预检」族落 §4a；
 * 掐停回执（STOP_REASON_PREFIX / stopReason）、迟到答复行（timedOutReply）、合并/撞车回执
 * （baselineDriftNotice / UpstreamConflict / upstreamConflicts / worktreeClashNotice / overlapNotice，
 * 列举上限 UPSTREAM_CONFLICT_LIST_MAX 在 §1）落 §8「回信 / 恢复文案」（与催缴注入、resumeNote 同一读者）。
 */

import { existsSync } from "node:fs";
import { resolve } from "node:path";

import { Type, type TArray, type TUnion } from "typebox";
import { type EnsureResult } from "../lib/repo-ensure.ts";
import { unpackParam } from "../lib/tool-params.ts";
import { formatFileLine, matchedPaths, type PatchChange } from "./worktree.ts";

export type ReportAgent = "explorer" | "worker" | "reviewer";

// ─────────────── §1 caps ───────────────

export const MAX_TASKS_PER_CALL = 8;

/**
 * `subagent_ops(status)` 最多列多少行：新派发的在前，超过就从最老的开始退场。
 * 只限展示——任务本身还在，旧任务仍可按 id `subagent_ops(op:"resume")` / `subagent_ops(op:"drop")`。
 */
export const STATUS_ROWS = 20;

/** report 里“条目清单”类字段的硬上限：schema、校验、注入三处都引它，不写第二遍数字 */
export const MAX_REPORT_ITEMS = 20;

/** explorer 的证据坐标上限：一行一条，够证明结论就行 */
export const MAX_EVIDENCE_ITEMS = 8;

/** 撞车回执的列举上限：冲突行只列前 N 个文件名，其余折成 `+N more`（整行仍是单行，可被调用方 oneLine 截断） */
export const UPSTREAM_CONFLICT_LIST_MAX = 3;

// ─────────────────────────────── §4 schema 前置：状态原子 ───────────────────────────────

const STATUS = Type.Union([Type.Literal("done"), Type.Literal("blocked")], {
	description:
		'"done" = the assigned deliverable and its worker-owned acceptance checks are complete. Checks explicitly assigned to the caller do not block it; list them in `not_covered`. "blocked" = assigned work or checks remain because of missing input, environment limits or time; explain in `blocked_on`.',
});

/**
 * 任务书 schema：派发侧才有，子代理只看到拼好的 `## Task brief` 段。
 * 四字段缺一不可：盲跑的子代理没有别处可补上下文，少一个字段它就得自己猜边界。
 * goal 指明本次验收，downstream 指明调用方接手的检查；角色提示词只定义共通规则。
 */
// ─────────────────────────────── §4a 任务书（派发侧才有）───────────────────────────────
// 预检拒因族（repoProblem / checkBriefPaths）是提示词：prompt-check 以「调用输出」面收口（collectPromptFnOutputs），改文案后跑一次闸门。

const BRIEF_FIELD_HINTS = {
	context:
		'One bullet per fact: the module or files this task touches, the constraints, the assumptions, and approaches already tried and ruled out. Not a summary of the request — what the reader cannot infer. e.g. "Only Windows is supported; the Unix branch was deleted in 4.2".',
	goal: "One deliverable and its acceptance check: what must be true before this agent reports. worker: the focused command or observable proof; explorer: the question and what counts as answered; reviewer: the failure that would block it.",
	downstream:
		"How the caller consumes the output: its interface and the checks the caller owns (baseline, full suite). Keep them out of goal's acceptance; for an explorer, the decision it settles.",
	scope:
		"One bullet each: in scope, and out (files, directories, topics, approaches). Name what is out — a blind agent with no exclusion sprawls.",
} as const;

// 每条 hint 只写一份：属性级 description 就够，内层 string 再贴一遗等于同一段话选两次价格（schema 每轮都在上下文里
const briefFieldSchema = (hint: string) => Type.Array(Type.String(), { minItems: 1, description: hint });

export const taskBriefSchema = Type.Object(
	{
		context: briefFieldSchema(BRIEF_FIELD_HINTS.context),
		goal: briefFieldSchema(BRIEF_FIELD_HINTS.goal),
		downstream: briefFieldSchema(BRIEF_FIELD_HINTS.downstream),
		scope: briefFieldSchema(BRIEF_FIELD_HINTS.scope),
		start: Type.Optional(
			Type.Array(Type.String(), {
				// minItems: 0 与 paths 对齐：`start: []` 就是「无锚点」，和省略同义。
				// 曾经写成 1，代价是派发方想显式声明「这次没锚点」时被整轮拒收，
				// 而报错只说 "expected at least 1 items"，不教它该省略——一次白跑的派发。
				minItems: 0,
				description: "file:line anchors only (file, file:line or file:line-line; no prose/descriptions) — each saves an exploration round.",
			}),
		),
		paths: Type.Optional(
			Type.Array(Type.String(), {
				minItems: 0,
				description:
					"Workers only: repo-root-relative files or directory prefixes (ending in /) this task may change — no globs; omit for unscoped work; an explorer's range goes in scope.",
			}),
		),
	},
	{
		// L3 一行：只放四字段都没说的判据（字段名不重复列——它们就在旁边）；任务级 paths/start 的宽容语义由 L4 归一化（foldTaskBrief）承担，不进散文
		description: "Bullet arrays; never restate one field's content in another.",
	},
);

export type TaskBrief = {
	context: string[];
	goal: string[];
	downstream: string[];
	scope: string[];
	start?: string[];
	/** 声明的改动范围（仓根相对，精确文件 / 目录前缀，不认 glob）；仅 worker 任务参与派发侧重叠检测 */
	paths?: string[];
};

/** 四字段的必填顺序；渲染与校验共用，避免两处各排一套 */
export const BRIEF_FIELDS = ["context", "goal", "downstream", "scope"] as const;

const bullets = (value: unknown): string[] => {
	const arr = Array.isArray(value) ? (value as unknown[]) : [];
	return arr.flatMap((item) => (typeof item === "string" && item.trim().length > 0 ? [item.trim()] : []));
};

/** 空数组能过 TypeBox，所以派发前再校一遍；返回拒绝理由，undefined = 通过 */
export function validateTaskBrief(brief: Partial<TaskBrief> | undefined | null): string | undefined {
	if (!brief || typeof brief !== "object")
		return "brief is required (context, goal, downstream, scope; start/paths optional)";
	for (const field of BRIEF_FIELDS) {
		if (bullets(brief[field]).length === 0)
			return `brief.${field} is empty — every brief needs all four: ${BRIEF_FIELDS.join(", ")}`;
	}
	if (brief.start !== undefined && !Array.isArray(brief.start)) return "brief.start must be an array of paths (each optionally with a :line or :line-line suffix)";
	if (brief.paths !== undefined && !Array.isArray(brief.paths)) return "brief.paths must be an array of paths";
	return undefined;
}

/** brief.paths 的干净取值：字符串逐项 trim、丢空条目；非数组/非字符串一律不进（形状校验另有 validateTaskBrief 把关） */
export function briefPathsOf(brief: Partial<TaskBrief> | undefined | null): string[] {
	return bullets(brief?.paths);
}

/** 派发对象（tasks[] 的一项）的合法键；brief 的字段只在 brief 里（例外：paths/start 任务级宽容接收，见 LOOSE_TASK_KEYS） */
export const TASK_KEYS = ["agent", "brief", "cwd", "thinking"] as const;

/** 宽容的任务级键：与 brief 内同名字段等价——两处都收，同现以 brief 为准，仅任务级出现则折进 brief（L4 归一化，形状有歧义时强于加一句散文） */
export const LOOSE_TASK_KEYS = ["paths", "start"] as const;

/**
 * 派发对象的键集校验：真未知键（拼错、乱加）混进来时 schema 会放过整个对象，防护随即静默失效——
 * 调用方以为划了范围，其实根本没跑，比不设范围更危险。所以这里当场拒派，并把正确位置写进文案
 * （self-explanatory）。任务级 paths/start 是宽容例外：键集放行，值由 foldTaskBrief 折进 brief。
 */
export function taskKeyProblem(task: Record<string, unknown> | undefined | null): string | undefined {
	const stray = Object.keys(task ?? {}).filter(
		(key) => !(TASK_KEYS as readonly string[]).includes(key) && !(LOOSE_TASK_KEYS as readonly string[]).includes(key),
	);
	if (stray.length === 0) return undefined;
	const hint = stray.map((key) => `unknown key "${key}"`).join("; ");
	return `${hint} (allowed keys: ${TASK_KEYS.join(", ")}) — nothing was checked for this task; re-dispatch with the field in the right place`;
}

/**
 * 宽容归一化：任务级 paths/start 与 brief 内同名字段等价。两处同现以 brief 为准（任务级值静默丢弃——
 * 写错位置的责任归调用方，harness 不替他追错）；仅任务级出现时折进 brief，形状校验仍由 validateTaskBrief
 * 报「报错教学」（非数组 → "brief.paths must be an array of paths"）。
 * 不改 task 与 task.brief：真正发生折叠才产出新对象；没有可折键时原样返回（调用方可安全复用同一 task）。
 * 任务级键不从副本上剥掉：taskKeyProblem 按原始对象判（拒派文案不变），剥掉会模糊报错对象。
 */
export function foldTaskBrief(task: Record<string, unknown> | undefined | null): Record<string, unknown> {
	const body = (task ?? {}) as Record<string, unknown>;
	const existing = body.brief;
	if (!LOOSE_TASK_KEYS.some((key) => body[key] !== undefined) || !(existing && typeof existing === "object")) return body;
	const brief = { ...(existing as Record<string, unknown>) };
	for (const key of LOOSE_TASK_KEYS) {
		if (brief[key] === undefined && body[key] !== undefined) brief[key] = body[key];
	}
	return { ...body, brief };
}

/**
 * 预检 1：worker 没给 cwd 必须点名仓库——diff 归到哪个仓库的 HEAD，靠的就是它。
 * 声明了 brief.paths 时还要把因果链写明：paths 以仓根为锚（越界判定与重叠检测都靠它），
 * 没有 cwd 就没有仓根，所以这些路径根本没被检查——只报「cwd is required」时，调用方看不出
 * 自己声明的 paths 因此被搁置，会把两个问题当成无关的两件事分别修。
 * `rawPaths` 传 briefPathsOf(brief) 的干净取值（已 trim、丢空）。
 */
export function cwdRequiredProblem(rawPaths: string[]): string {
	const base = "cwd is required — name the repository this task may change (relative to this session's dir, or absolute)";
	if (rawPaths.length === 0) return base;
	return `${base}; declared brief.paths (${rawPaths.join(", ")}) not resolved or overlap-checked — they anchor to the repo root`;
}

/**
 * 只读 agent 声明 brief.paths：那是 worker 的写盘边界，只读 agent 没有写盘，静默忽略等于让调用方
 * 以为划了范围（静默的防护比没有防护更糟），所以派发时当场拒派。
 */
export function readOnlyPathsProblem(agent: string, brief: Partial<TaskBrief> | undefined | null): string | undefined {
	if (briefPathsOf(brief).length === 0) return undefined;
	return `brief.paths is a worker write envelope, but ${agent} is read-only — nothing would ever be written inside it; drop it, or dispatch a worker for that range`;
}

/**
 * 把 ensureRepo 的各种结局翻译成 agent 能照着改的一句话。
 */
export function repoProblem(result: EnsureResult, baseCwd: string, autoGit: boolean): string {
	if (!autoGit) return `a worker must be dispatched into a git repository, but ${baseCwd} is not one; point cwd at the repo root (relative to this session's cwd, or absolute)`;
	switch (result.action) {
		case "denied":
			return `cwd cannot be initialized as a repository: ${result.reason ?? "auto-git denied it"}; point cwd at an existing git repository`;
		case "no-git":
			return `git is not on PATH, so ${baseCwd} cannot be initialized; make git available, or point cwd at an existing repository`;
		case "failed":
			return `git init failed (${result.detail ?? "unknown error"}): ${baseCwd}`;
		case "missing":
			return `cwd does not exist (${baseCwd})`;
		default:
			return `cwd is not a git repository and cannot be initialized: ${baseCwd}`;
	}
}

/**
 * brief.start 一条目（路径，可选 `:line` / `:line-line` 行号后缀）的纯路径：只把末尾的
 * `:<纯数字>` 或 `:<数字>-<数字>` 当行号剥掉——从右侧剥且冒号后必须全是数字，Windows 盘符
 * 冒号（`E:\...`）与路径内其它冒号原样保留。行号不参与存在性判断；传给子代理的仍是原文
 * （composeTaskBrief 原样渲染 Start from 段），只在校验这一处剥。
 */
export function startEntryPath(entry: string): string {
	return entry.replace(/:\d+(?:-\d+)?$/, "");
}

/** 条目是否像“存在路径 + 空格后的说明”；只用于把拒收文案说得更具体，不改变严格拒收语义。 */
function looksLikePathWithProse(entry: string, baseCwd: string): boolean {
	const trimmed = entry.trim();
	const head = trimmed.split(/\s+/, 1)[0] ?? "";
	if (head.length === 0 || head === trimmed) return false;
	try {
		return existsSync(resolve(baseCwd, startEntryPath(head)));
	} catch {
		return false;
	}
}

/**
 * 派发前校验 brief.start：相对基准是子代理的 cwd（不是仓库根），所以路径写错时
 * 子代理会在错的树里白找一分钟。条目是纯路径或带行号后缀（:12 / :12-34），
 * 行号只剥不传（startEntryPath）；一条都不存在就直接拒收，报错里点明基准与后缀语义。
 */
export function checkBriefPaths(brief: TaskBrief | undefined, baseCwd: string): string | undefined {
	const paths = brief?.start ?? [];
	if (paths.length === 0) return undefined;
	const missing = paths.filter((path) => {
		try {
			return !existsSync(resolve(baseCwd, startEntryPath(path)));
		} catch {
			return true;
		}
	});
	if (missing.length < paths.length) return undefined;
	const proseLike = paths.filter((entry) => missing.includes(entry) && looksLikePathWithProse(entry, baseCwd));
	if (proseLike.length > 0) {
		return `brief.start entries must be pure paths (optionally :line or :line-line), no descriptions: ${proseLike.map((entry) => `"${entry}"`).join(", ")} — keep only the path and move the description to scope/context; none of brief.start exists under ${baseCwd} (${missing.join(", ")})`;
	}
	return `none of brief.start exists under ${baseCwd} (${missing.join(", ")}) — each entry is a file path, optionally with a :line or :line-line suffix (line numbers are ignored by this check); relative entries resolve against the subagent's cwd, not the repository root`;
}

/** 拼成子代理看到的那一段；字段名与 schema 一致，避免两边各叫一套 */
export function composeTaskBrief(brief: TaskBrief): string {
	const lines = ["## Task brief"];
	for (const field of BRIEF_FIELDS) {
		lines.push("", field.toUpperCase(), ...bullets(brief[field]).map((item) => `- ${item}`));
	}
	const start = bullets(brief.start);
	if (start.length > 0) lines.push("", "Start from:", ...start.map((p) => `- ${p}`));
	// 改动范围渲染成一行（仓根相对、精确文件 / 目录前缀）：worker 拿它当写盘边界，越界改动收尾时对账报出。
	// 标签自带动词与方向——child 侧没有别处解释这个字段，裸写 `Paths:` 时 worker 只能自己猜它是「该读的」还是「能改的」。
	const pathList = bullets(brief.paths);
	if (pathList.length > 0) lines.push("", `Change only these paths (repo-relative): ${pathList.join(", ")}`);
	return lines.join("\n");
}

// ─────────────────────────────── §4b report 契约（子代理侧）───────────────────────────────

const SUMMARY = Type.String({
	minLength: 1,
	description:
		"Answer first: the conclusion and facts the caller needs to act. Use short prose or bullets; omit process history and details already in evidence/tests. Put coverage gaps in `not_covered`. The caller reads this in full; never just point elsewhere.",
});

/** explorer：summary 出结论，evidence 出坐标——父代理只靠这两块核对，不需要再开文件 */
const EVIDENCE = Type.Array(
	Type.String({
		minLength: 3,
		description:
			'Support for the conclusion: `file:line` or `file:line-line` for code, a URL or `mcp__server__tool` for remote sources. A directory map uses `dir: src/`; an empty search uses `search: src/ | registerTool | 0 hits`. Cite only what you inspected.',
	}),
	{
		description: 'Coordinates only — never a transcript, never a snippet. These back the summary; the summary already carries the conclusions, so this list only has to let the caller check them. When the answer is "not found", cite where you looked.',
		minItems: 1,
		maxItems: MAX_EVIDENCE_ITEMS,
	},
);

const CAVEATS = Type.Array(
	Type.String({
		description:
			"A doubt about the summary you just gave, said plainly enough that the caller can discount it: something you did not verify, a conclusion resting on one file, a step you never finished, an edge case you never exercised. One doubt per entry — the caller sees them numbered (1., 2., …).",
	}),
	{
		description:
			"Do not search further to fill it, and do not invent a doubt to look careful: only what you already know worries you about the summary you just gave; what you never opened belongs in `not_covered`.",
	},
);

const BLOCKED_ON = Type.String({
	description:
		'For a blocked result: what stopped you and what remains. Otherwise omit; an empty value is ignored.',
});

/** “什么还没看”是可选的：不逼模型编一条，但允许它用 [] 明确说“全看了” */
const NOT_COVERED_EXPLORER = Type.Array(
	Type.String({
		minLength: 1,
		description: 'A path, module or question you never opened — name it concretely (e.g. "tests for src/a.ts", "who else calls it").',
	}),
	{
		description:
			"Coverage gap only: the part of the brief you never got to, not doubt about what you did read (that is `caveats`). Do not extend the search just to shorten this list.",
		maxItems: MAX_REPORT_ITEMS,
	},
);

/** 同理：worker 的“什么还没做”！不写不扣分，编一条才扣分 */
const NOT_COVERED_WORKER = Type.Array(
	Type.String({
		minLength: 1,
		description: 'A step you skipped, left as TODO, or could not verify — name it concretely.',
	}),
	{
		description:
			"Not done only: steps skipped, TODOs left in the code, checks you did not run — not doubt about what you did change (that is `caveats`). Do not take on more work just to shorten this list.",
		maxItems: MAX_REPORT_ITEMS,
	},
);

/** explorer：读代码/文档，产出带行号的证据 */
export const explorerReportParameters = Type.Object({
	summary: SUMMARY,
	evidence: withStringFallback(EVIDENCE),
	caveats: Type.Optional(withStringFallback(CAVEATS)),
	not_covered: Type.Optional(withStringFallback(NOT_COVERED_EXPLORER)),
});

/** worker：改代码/跑命令；改动清单不再自报（父侧机械解析 patch.diff，见 worktree.ts patchChanges），自报的只剩 tests 证据 */
export const workerReportParameters = Type.Object({
	status: STATUS,
	summary: SUMMARY,
	tests: withStringFallback(
		Type.Array(
			Type.Object({
				name: Type.String({
					minLength: 1,
					description:
						"Just the command: 'node --test tests/a.test.mjs', never '→ 1 pass' glued on.",
				}),
				result: Type.Union([Type.Literal("pass"), Type.Literal("fail"), Type.Literal("skip")], {
					description: "pass only if you actually saw it pass. fail with the error line in detail. skip if you did not run it.",
				}),
				detail: Type.String({
					minLength: 1,
					description:
						"Verbatim runner count ('# pass 7'), never derived from your command count. On fail: the error line.",
				}),
			}),
			{
				description:
					"Every command you ran to check the work, in the order you ran them: the narrowest command that proves the deliverable, first — not a sweep of the whole suite. Empty array only when you checked nothing — never invent green checkmarks.",
				maxItems: MAX_REPORT_ITEMS,
			},
		),
	),
	caveats: Type.Optional(withStringFallback(CAVEATS)),
	not_covered: Type.Optional(withStringFallback(NOT_COVERED_WORKER)),
	blocked_on: Type.Optional(BLOCKED_ON),
	/** 评审门建议：调用方按它决定要不要派 reviewer（父侧路由规则见 subagentPromptGuidelines） */
	needs_review: Type.Optional(
		Type.Union([Type.Literal("skip"), Type.Literal("suggest"), Type.Literal("required")], {
			description:
				'Whether a review is warranted before merge: "skip" = trivial or mechanical, a review adds nothing; "suggest" = worth a review, not blocking; "required" = must be reviewed before merge. Judge the risk, not the diff size — a small change with wide blast radius is "required".',
		}),
	),
});

/** reviewer 的裁决：approve → 调用方可以合；request_changes → worker 照 findings 返工；blocked → diff/分支拿不到，根本没看成 */
const VERDICT = Type.Union(
	[Type.Literal("approve"), Type.Literal("request_changes"), Type.Literal("blocked")],
	{
		description:
			'"approve" = the assigned diff was reviewed with no blocker or major findings. "request_changes" = at least one supported blocker or major finding. "blocked" = missing input prevents essential review. Unrun checks alone are coverage gaps in `not_covered`.',
	},
);

/** findings 的严重度档：blocker 在最前，nit 在最后；只收事实，不收风格意见 */
const FINDING_SEVERITY = Type.Union(
	[Type.Literal("blocker"), Type.Literal("major"), Type.Literal("minor"), Type.Literal("nit")],
	{
		description:
			'blocker = demonstrated failure preventing correct use; major = concrete failure needing a fix; minor = limited-impact defect; nit = informational. Unrun checks are coverage gaps, not defects. Style opinions are not findings.',
	},
);

/** 一条 finding：坐标 + 错在哪 + 会造成什么 + 一行修法（修法给 worker，reviewer 自己不改） */
const FINDING_ITEM = Type.Object({
	severity: FINDING_SEVERITY,
	at: Type.String({
		minLength: 3,
		description:
			'file:line of the finding (absolute or repo-relative, e.g. "src/a.ts:42"; ranges like `a.ts:42-58` are fine). A coordinate the caller can open, not a guess.',
	}),
	issue: Type.String({
		minLength: 1,
		description:
			"What is wrong and the concrete failure it causes. Every claim stands on the coordinate in `at`; what nothing backs is a guess — drop it, or say so in caveats.",
	}),
	fix: Type.Optional(
		Type.String({
			minLength: 1,
			description: "One-line fix, when it is obvious; you do not apply it.",
		}),
	),
});

/** reviewer：只读对抗性评审；回执是裁决 + 按严重度排序的 findings——没有 status、tests 与改动清单 */
export const reviewerReportParameters = Type.Object({
	verdict: VERDICT,
	summary: SUMMARY,
	findings: withStringFallback(
		Type.Array(FINDING_ITEM, {
			description:
				"One entry per supported finding, ranked blocker → major → minor → nit. Send [] when none; approve may include minor or informational findings.",
			maxItems: MAX_REPORT_ITEMS,
		}),
	),
	caveats: Type.Optional(withStringFallback(CAVEATS)),
	not_covered: Type.Optional(
		withStringFallback(
			Type.Array(
				Type.String({
					minLength: 1,
					description:
						"A gap you left — an unrun test, a file outside the diff, a read-only shell limit — or a gap in the change itself, e.g. a changed path no test covers. Name it concretely.",
				}),
				{
					description:
						"Coverage gap only, not doubt about what you did read (that is `caveats`). Do not extend the review just to shorten this list.",
					maxItems: MAX_REPORT_ITEMS,
				},
			),
		),
	),
	blocked_on: Type.Optional(BLOCKED_ON),
	/** 路由提示：findings 全是机械修法时，主会话合并保留分支后自己改，不必再派一轮 worker */
	fix_in_main: Type.Optional(
		Type.String({
			description: '"yes" only when every finding is a one-line mechanical fix; anything else or omitted is "no".',
		}),
	),
});

/**
 * `fix_in_main` 的解析：只有明确说“是”的写法才算真（大小写/空白容错）。
 * 其它任何值——空串、中文、乱码——与缺省一律按 no：读错方向的输入绝不能意外触发主会话自修。
 */
export function fixInMainWanted(raw: unknown): boolean {
	if (typeof raw !== "string") return false;
	return ["yes", "true", "1", "y"].includes(raw.trim().toLowerCase());
}

export function reportParametersFor(agent: string) {
	if (agent === "explorer") return explorerReportParameters;
	if (agent === "reviewer") return reviewerReportParameters;
	return workerReportParameters;
}

/**
 * 双重编码兜底（schema 层）：数组字段加一个裸 `Type.String()` 分支——provider 把参数 JSON.stringify 成
 * 字符串时能过 pi 原生校验（否则 execute 前就被拒收）。description 从内层数组上提到 Union 节点：
 * 序列化后顶层节点才是模型读的那份，文案零增减；string 分支不带 description（保障在 harness 不在提示词）。
 * 解包在 execute 层（`unpackReportParams`，lib/tool-params.ts）。
 */
function withStringFallback(arr: TArray): TUnion {
	// 该 typebox 版本的 TArray 类型不带 description 泛参，读 / 剥 description 都用窄化断言（值来自 schema 自身的 options）
	const desc = (arr as { description?: string }).description;
	// 浅拷贝剥内层 description 再包 Union：Type.Union 经 typebox Memory.Create 把数组节点冻结原样进 anyOf[0]，
	// 不剥则序列化后顶层 + anyOf[0] 各挂一份同一 description（payload 重复传描述，违反文案零增减）
	const rest = { ...arr };
	delete (rest as { description?: string }).description;
	return Type.Union([rest, Type.String()], { description: [desc, "Send a native array."].filter(Boolean).join(" ") });
}

/** report 的各角色数组字段（双重编码解包清单；summary / verdict / status / blocked_on 等是单值字符串，不在列） */
const REPORT_ARRAY_FIELDS: Record<string, readonly string[]> = {
	explorer: ["evidence", "caveats", "not_covered"],
	worker: ["tests", "caveats", "not_covered"],
	reviewer: ["findings", "caveats", "not_covered"],
};

/**
 * 双重编码兜底（execute 层）：把 provider 发成 JSON 字符串的 report 数组字段解包成真数组。
 * 解析失败 / 解析出非数组 → 友好报错（原生层拒收只说“形状不对”，不说双重编码成因），随 error 返回；
 * 非字符串字段原样透传。调用方（child.ts 的 report execute）：有 error 直接 bad(error)，否则拿 value 过 validateReport。
 */
export function unpackReportParams(agent: string, params: unknown): { value: Record<string, unknown>; error?: string } {
	const body = (params ?? {}) as Record<string, unknown>;
	const value: Record<string, unknown> = { ...body };
	// done / approve 等状态常附一个空占位；原生 schema 放行后在此去掉。
	if (value.status !== "blocked" && value.verdict !== "blocked" && typeof value.blocked_on === "string" && !value.blocked_on.trim()) {
		delete value.blocked_on;
	}
	for (const field of REPORT_ARRAY_FIELDS[agent] ?? []) {
		const raw = value[field];
		if (typeof raw !== "string") continue;
		const unpacked = unpackParam(raw);
		if (!Array.isArray(unpacked)) {
			const shown = raw.slice(0, 80) + (raw.length > 80 ? "..." : "");
			return {
				value,
				error:
					unpacked === undefined
						? `${field} was sent as the string "${shown}" that is not valid JSON — send a real array instead`
						: `${field} was sent as a string that parses to a ${typeof unpacked}, not an array — send a real array instead`,
			};
		}
		value[field] = unpacked;
	}
	return { value };
}

// ─────────────────────────────── §4c 校验器（形状以外的一致性）───────────────────────────────

export interface ReportIssue {
	field: string;
	message: string;
}

const EVIDENCE_RE = /^.+?:\d+(?:-\d+)?$/;
/** 一条 claim 常由几处代码共同支撑：逗号/分号分隔的多引用逐项校验 */
const EVIDENCE_SEP_RE = /\s*[,;、]\s*/;
/** 引用尾部常见的说明括注，如 `package.json:3 (version 0.1.83)`，不参与证据判定。中文语境常写全角括号，两者都要剥 */
const EVIDENCE_ANNOTATION_RE = /\s*[(（][^()（）]*[)）]\s*$/;
/** 网络来源：URL、或 MCP/工具引用。仓库里本就查不到，不该因此被判为无据 */
const REMOTE_EVIDENCE_RE = /^(?:https?:\/\/\S+|(?:mcp__[a-z0-9_]+__[a-z0-9_]+|web_search|fetch_content)(?:[#:\s].*)?)$/i;

/** 一条 evidence 合法返回 undefined；否则返回给模型的拒绝理由 */
function evidenceIssue(evidence: string, allowScope = false): string | undefined {
	// 范围型证据只给 explorer；reviewer 的 finding 仍须精确坐标。
	if (allowScope && evidence.startsWith("dir:")) {
		return /^dir:\s*(?=\S)[^\r\n]*[\\/]$/.test(evidence)
			? undefined : "directory evidence must be dir: path/ (with a trailing slash)";
	}
	if (allowScope && evidence.startsWith("search:")) {
		// query 可以包含正则 alternation 的 |；首段是范围，末段固定为零命中。
		const search = /^search:\s*([^|\r\n]+)\|([^\r\n]+)\|\s*0 hits$/.exec(evidence);
		return search && search[1].trim() && search[2].trim()
			? undefined : "negative-search evidence must be search: path/ | query | 0 hits";
	}
	if (REMOTE_EVIDENCE_RE.test(evidence)) return undefined;
	const parts = evidence.split(EVIDENCE_SEP_RE).filter((p) => p.length > 0);
	let seenPath = false;
	let seenRef = false;
	for (const part of parts) {
		// 尾部括注先剥掉：“path:3 (version 0.1.83)” 仍然是有效引用
		const ref = part.replace(EVIDENCE_ANNOTATION_RE, "").trim();
		// 一条 claim 常同时靠网页与本地文件支撑：URL/MCP 引用可与 file:line 混排
		if (REMOTE_EVIDENCE_RE.test(ref)) {
			seenRef = true;
			continue;
		}
		if (EVIDENCE_RE.test(ref)) {
			seenPath = true;
			seenRef = true;
			continue;
		}
		// "index.ts:100,105"：同一个文件的续行
		if (seenPath && /^\d+(?:-\d+)?$/.test(ref)) continue;
		return `evidence must be file:line, an http(s) URL, or mcp__<server>__<tool> (got "${evidence}"); several refs are fine when comma-separated`;
	}
	return seenRef ? undefined : `evidence must be file:line, an http(s) URL, or mcp__<server>__<tool> (got "${evidence}")`;
}

/**
 * 语义校验（schema 管形状，这里管契约）。
 * 返回空数组 = 通过；父侧仍以落盘的 report.json 为准，不信任工具返回值。
 */
/**
 * 信封标签名单：inject.ts 从 diff 与 report 机械生成给调用方的结构。与 inject.ts 的一致性靠测试钉住，
 * 不靠人记——改名时测试会提醒。
 */
const ENVELOPE_TAGS = [
	"subagent",
	"summary",
	"status",
	"paths",
	"outside",
	"files",
	"prompts",
	"evidence",
	"tests",
	"artifacts",
	"blocked_on",
	"blocked_paths",
	"caveats",
	"not_covered",
	"note",
	"warning",
	"reason",
	"tail",
	"fallback",
	"verdict",
	"findings",
	"needs_review",
];

/** 正文里裸写的信封标签（行内代码/反引号里的引用不算，那是合法引述）*/
function bareEnvelopeTags(text: string): string[] {
	const prose = text.replace(/`[^`]*`/g, " ");
	const found = new Set<string>();
	for (const m of prose.matchAll(/<\/?([a-z_]+)[\s/>]/g)) {
		const name = m[1] ?? "";
		if (ENVELOPE_TAGS.includes(name)) found.add(name);
	}
	return [...found];
}

export function validateReport(agent: string, payload: unknown): ReportIssue[] {
	const issues: ReportIssue[] = [];
	const body = (payload ?? {}) as Record<string, unknown>;

	// 必填字段必须在场：schema 的 required 只对模型可见，这里兜底把关——
	// 少了就指名道姓打回去，不让“字段缺失”伪装成“空数组”蒙混过关
	let required: Array<[string, "string" | "array"]>;
	if (agent === "explorer") required = [["summary", "string"], ["evidence", "array"]];
	else if (agent === "reviewer") required = [["verdict", "string"], ["summary", "string"], ["findings", "array"]];
	else required = [["status", "string"], ["summary", "string"], ["tests", "array"]];
	for (const [field, kind] of required) {
		if (!(field in body)) {
			issues.push({
				field,
				message: "is required and was not sent; send it (use [] when empty)",
			});
			continue;
		}
		const value = body[field];
		if (kind === "array" ? !Array.isArray(value) : typeof value !== "string") {
			issues.push({
				field,
				message: `must be ${kind === "array" ? "an array" : "a string"} (got ${Array.isArray(value) ? "array" : typeof value})`,
			});
		}
	}
	const settled = (field: string) => issues.some((issue) => issue.field === field);

	// not_covered 三态：缺字段 = 未表态；[] = 明确说“没缺口”；有内容 = 缺口清单。
	// 不逼模型凑一条（编出来的“未覆盖”比沉默更害人），只查它“在场时的形状”
	if ("not_covered" in body && body.not_covered !== undefined) {
		const value = body.not_covered;
		if (Array.isArray(value)) {
			value.forEach((item, i) => {
				if (typeof item !== "string" || item.trim().length === 0)
					issues.push({
						field: `not_covered[${i}]`,
						message: "empty entry; name the gap concretely, or send [] when nothing is left",
					});
			});
		} else {
			issues.push({ field: "not_covered", message: "must be an array of strings (use [] when nothing is left)" });
		}
	}

	const summary = typeof body.summary === "string" ? body.summary.trim() : "";
	if (!settled("summary") && summary.length === 0)
		issues.push({ field: "summary", message: "summary is empty; it is the only conclusion the caller reads" });

	if (agent === "worker") {
		const status = body.status;
		if (!settled("status") && status !== "done" && status !== "blocked") {
			issues.push({ field: "status", message: 'status must be "done" or "blocked"' });
		}
		if (status === "blocked") {
			const on = typeof body.blocked_on === "string" ? body.blocked_on.trim() : "";
			if (on.length === 0) issues.push({ field: "blocked_on", message: "blocked_on is required when status=blocked: say what stopped you and what is still unfinished" });
		}
		// 评审门建议值域：写错枚举就打回，免得父侧路由读到未知值
		const needsReview = body.needs_review;
		if (needsReview !== undefined && needsReview !== "skip" && needsReview !== "suggest" && needsReview !== "required") {
			issues.push({ field: "needs_review", message: 'needs_review must be "skip", "suggest" or "required"' });
		}
	}

	if (agent === "explorer") {
		const evidence = Array.isArray(body.evidence) ? body.evidence : [];
		if (!settled("evidence") && evidence.length === 0)
			issues.push({ field: "evidence", message: "evidence is empty; the summary needs at least one coordinate the caller can check" });
		evidence.forEach((item, i) => {
			const ref = typeof item === "string" ? item.trim() : "";
			if (ref.length === 0) {
				issues.push({ field: `evidence[${i}]`, message: "empty coordinate" });
				return;
			}
			const issue = evidenceIssue(ref, true);
			if (issue) issues.push({ field: `evidence[${i}]`, message: issue });
		});
	} else if (agent === "worker") {
		// files_changed 已退场：worker 若仍按旧习惯多写该字段，静默忽略（不报 unknown field、回执不提）；
		// 改动清单一律由父侧 patch.diff 机械解析（worktree.ts patchChanges），这里不再做任何路径校验
		// result 是结论，detail 是证据：只说 pass 等于没给证据，打回去要数字
		const tests = Array.isArray(body.tests) ? body.tests : [];
		tests.forEach((item, i) => {
			const t = (item ?? {}) as Record<string, unknown>;
			const detail = typeof t.detail === "string" ? t.detail.trim() : "";
			if (detail.length === 0) {
				issues.push({
					field: `tests[${i}].detail`,
					message: `give the numbers or the decisive line from "${String(t.name ?? "?")}" (e.g. "12 pass / 0 fail"); a bare result proves nothing`,
				});
			}
		});
	}

	if (agent === "reviewer") {
		const verdict = body.verdict;
		if (!settled("verdict") && verdict !== "approve" && verdict !== "request_changes" && verdict !== "blocked") {
			issues.push({ field: "verdict", message: 'verdict must be "approve", "request_changes" or "blocked"' });
		}
		// 没看成就是没看成：blocked 裁决必须说清缺了什么，否则调用方分不清“看过了没用”与“压根没看”
		if (verdict === "blocked") {
			const on = typeof body.blocked_on === "string" ? body.blocked_on.trim() : "";
			if (on.length === 0)
				issues.push({
					field: "blocked_on",
					message: "blocked_on is required when verdict=blocked: say what is missing or unreadable (the diff, the branch) and what that leaves unreviewed",
				});
		}
		// findings 逐项：坐标复用 evidence 的 file:line / URL 校验（evidenceIssue）；空数组合法（approve 时就是 []）
		const findings = Array.isArray(body.findings) ? body.findings : [];
		findings.forEach((item, i) => {
			const f = (item ?? {}) as Record<string, unknown>;
			if (typeof item !== "object" || item === null || Array.isArray(item)) {
				issues.push({ field: `findings[${i}]`, message: "must be an object with severity/at/issue fields — got a non-object entry" });
				return;
			}
			const severity = String(f.severity ?? "");
			if (!["blocker", "major", "minor", "nit"].includes(severity)) {
				issues.push({ field: `findings[${i}].severity`, message: 'severity must be "blocker", "major", "minor" or "nit"' });
			}
			const at = typeof f.at === "string" ? f.at.trim() : "";
			if (at.length === 0) {
				issues.push({ field: `findings[${i}].at`, message: "at is required: the file:line of the finding" });
			} else {
				const issue = evidenceIssue(at);
				if (issue) issues.push({ field: `findings[${i}].at`, message: issue });
			}
			const what = typeof f.issue === "string" ? f.issue.trim() : "";
			if (what.length === 0) {
				issues.push({
					field: `findings[${i}].issue`,
					message: "issue is required: what is wrong and the concrete failure it causes — no style opinions",
				});
			}
			if (f.fix !== undefined && typeof f.fix !== "string") {
				issues.push({ field: `findings[${i}].fix`, message: "fix must be a one-line string (the worker applies it, you do not)" });
			}
		});
	}

	// 信封标签：`<paths>`/`<outside>`/`<files>` 这些结构由 harness 从 diff 机械生成给调用方（inject.ts），
	// 子代理报告里裸写就是冒充——实测两次，其中一次把实际写入的文件冒充成 paths、把 none 冒充成 outside，
	// 读信人 grep 一下就得出错误结论。行内代码里的引用放行（调研报告要贴现有文案）。
	// 扫描到所有字符串叶子：顶层字符串字段、数组里的字符串项（evidence/caveats）、对象项的字段（findings[] 的 issue/at/fix、tests[].detail）——
	// reviewer 把 <verdict>/<files> 之类裸标签写进 findings 同样是冒充，对象项不留盲区
	const scanned: Array<[string, string]> = [];
	const scanLeaves = (value: unknown, label: string): void => {
		if (typeof value === "string") {
			scanned.push([label, value]);
			return;
		}
		if (Array.isArray(value)) {
			value.forEach((item, i) => {
				scanLeaves(item, `${label}[${i}]`);
			});
			return;
		}
		if (value !== null && typeof value === "object") for (const [key, item] of Object.entries(value)) scanLeaves(item, `${label}.${key}`);
	};
	for (const [field, value] of Object.entries(body)) scanLeaves(value, field);
	for (const [field, text] of scanned) {
		const tags = bareEnvelopeTags(text);
		if (tags.length > 0) {
			issues.push({
				field,
				message: `must not contain harness envelope tags (${tags.map((t) => `<${t}>`).join(", ")}): the caller's <paths>/<outside>/<files> lines are generated from your diff, never written by you — resend without them (wrap a tag in backticks if you must mention one)`,
			});
		}
	}

	return issues;
}

// ─────────────── §5 派发侧（主代理读）───────────────

export const SUBAGENT_TOOL_PROMPT_SNIPPET = "Dispatch a background subagent with its own context window";

export const SUBAGENT_OPS_PROMPT_SNIPPET = "Manage subagents: status, stop, restart, answer, merge a diff, or discard";

/** 「别轮询」：回执靠 triggerTurn 推送，不要忙等；没活就停——subagentToolDescription 与派发回执（index.ts）都引它 */
export const NO_POLL_TEXT = "results arrive later — no polling status, no sleep: work if there is work, else end the turn";

/**
 * codemode 命名空间：catalog 只占一行（每轮都在提示词前缀里）。
 * description/instructions 必须是常量——不随 roster、任务数或状态变，否则每轮重写前缀；
 * 动态的 roster/issue 仍留在 subagentToolDescription（api 时才取）。
 */
export const SUBAGENT_NAMESPACE = {
	name: "subagent",
	description: "Dispatch background subagents (each its own context window) and manage their tasks.",
	instructions:
		"Call with tools.subagent {tasks} — dispatch directly: an unknown agent name is rejected with the available list. Manage with tools.subagent_ops {op}. `return await api('subagent')` (a codemode script global) opens the live roster and both tools' docs. Brief is frozen at dispatch — inline interfaces; `paths` = task write boundary + merge default scope.",
};

export function subagentToolDescription(rosterText: string, issueText: string): string {
	return `Dispatch background subagents: each runs in its own process with a fresh context, and returns a taskId immediately; ${NO_POLL_TEXT}. Act on the summary; open files only when you need detail.\n\nAgents:\n${rosterText}${issueText}`;
}

export function subagentPromptGuidelines(maxRunning: number): string[] {
	return [
		"You are the orchestrator: own the outcome and delegate without being told — investigation, reviews, and self-contained changes go to a subagent now; keep only coordination and quick lookups yourself. No progress check-in — keep going; stop only for ambiguity, an irreversible step, or the review gate.",
		"On a user message, whenever it arrives: answer what it asks and do what it says, then act — one line on your reading only when the ask is unclear; no approval wait for reversible steps.",
		// 扫全表不靠常驻规矩推：命中词表时 `<skill-hint>` 已经点名并给了路径，没命中才调 `search_skills`。
		// 常驻那一行只说「别手搓」，不点到“清单”二字——否则它每轮都在招唤一次全表分析。
		"Prefer a matching tool or skill over doing a step by hand: check the declared tools before reinventing the step.",
		"Code ships with its tests; docs only when the brief asks; unrelated edits get their own task; one acceptance command per task.",
		// 「tracked (`git ls-files`)」旧说法与实现对不上：checkBriefPaths 只查 brief.start 是否存在，不看 paths、不判 tracked；
		// worktree.ts 反而用 `git ls-files --others --exclude-standard` 把未跟踪文件带回来。改成它真正想说的效果（写盘边界 + merge 默认范围）。
		"Dispatch from a clean checkout — uncommitted tracked edits seed the worker's tree.",
		`At most ${maxRunning} run at once; extra tasks queue and start automatically — batch independent tasks, serialise same-file/shared-state work.`,
		"Never re-search what an explorer is finding; a result is done only after you checked its diff or file:line evidence.",
		"Off track: right direction → `resume` with a note; wrong → `drop` and re-dispatch a narrower brief.",
		"Review gate: `needs_review=required` → reviewer on the kept branch before merge; `request_changes` → merge the kept branch, then fix in main when fix_in_main is `yes`, else dispatch a worker whose brief carries the reviewer's findings. Never drop a finding without evidence.",
	];
}

export const PARAM_TASKS = "Tasks to dispatch.";
export const PARAM_AGENT = "Agent name from the roster.";
export const PARAM_TASKS_CWD =
	"Which directory this task may change: relative to this session's dir, or absolute; a worker must name it.";
export const PARAM_TASKS_THINKING = "Leave empty to take the agent's level. Deeper costs more.";

export const SHORTCUT_F2_DESCRIPTION = "View subagents (overlay)";
export const SUBAGENTS_COMMAND_DESCRIPTION = "View the live subagent transcript";

export const SUBAGENT_OPS_DESCRIPTION =
	"Subagent ops, one per call. status: snapshot of this session's tasks — finished ones stay listed; never poll (results are pushed). interrupt: stop a queued or running task; worktree and branch stay. resume: revive a task in `aborted`, `fail` or `timeout`; a live one is restarted without a separate interrupt; `done` cannot resume — dispatch new; omit taskId to list; note appends an instruction. reply: answer the task's pending question. merge: apply the worker's diff, or selected paths, to this checkout (no commit). drop: kill and discard a task in any state.";
export const PARAM_OPS_OP = "Which op: status / interrupt / resume / reply / merge / drop.";
export const PARAM_OPS_TASK_ID =
	"Task id; a unique short form is enough (`2-c939` for `t2-c939`). Required for interrupt, reply, merge, drop — omit for resume to list resumable tasks.";
export const PARAM_OPS_NOTE =
	"For resume: new instruction, appended after the revive prompt — correct the direction, or narrow the scope.";
export const PARAM_OPS_ANSWER = "For reply: the answer; the subagent reads all of it.";
export const PARAM_OPS_PATHS =
	"Paths from the worker's diff to take: exact file paths or directory prefixes ending in /. Omit to take the task's declared scope (its brief.paths); a task that declared none has no default, so list the paths yourself. Copy them from the <files> section."

// ─────────────────────────────── §6 子代理侧（report / ask_parent）───────────────────────────────
// 只给子代理看的文案：派发时才 -e 注入 child.ts。改这里就是改子代理看到的东西。
// 与 §4 的分工：§4 管“字段能不能过”，这里管“怎么用人话说明白”。

export function reportToolDescription(): string {
	return `Deliver the result to the caller. Acceptance ends the task — only this report is delivered; your last chat message is discarded.\n\nYour \`summary\` is the answer, written for a reader who has none of your context: answer first, evidence second.`;
}

export const REPORT_TOOL_PROMPT_SNIPPET = "Deliver the final structured report to the caller (ends the task)";

export function reportPromptGuidelines(agent: ReportAgent): string[] {
	const common = [
		"Once report is accepted, stop. If rejected, correct only the rejected fields and resubmit; do not restart the investigation.",
		"Never write <paths>/<outside>/<files> tags in report fields — the harness emits those to the caller.",
	];
	if (agent === "explorer") return common;
	if (agent === "reviewer")
		return [
			// reviewer 也拿得到 ask_parent：约束不拿它逃避裁决——缺 diff/分支仍是 blocked，提问只限只有调用方能答的事实
			common[0],
			"Never use ask_parent to dodge a verdict: a missing or unreadable diff or branch stays \"blocked\" with blocked_on — ask only facts only the caller can answer.",
			common[1],
		];
	return [
		// worker：在第 0 条（report 只能用一次）之后插入「别拿 report 提问」——report 被接受任务就结束，
		// 夹在里面的问题没人回答，等于白做一次交卷；提问走 ask_parent。
		common[0],
		"Never use `report` to ask a question; use `ask_parent` instead.",
		common[1],
	];
}

/** 重复调用：第一个 report 已经交付，别让子代理以为还能再发一份 */
export const REPORT_ALREADY_SUBMITTED = "Report already submitted. Nothing else needed — end your turn.";

/** 校验不过：逐条列出字段与原因（validator 的文案在 §4c，这里只负责排版）*/
export function reportRejectedText(issues: { field: string; message: string }[]): string {
	const list = issues.map((i) => `- ${i.field}: ${i.message}`).join("\n");
	return `Report rejected. Fix only the lines listed below, then call report again:\n${list}`;
}

export const REPORT_ACCEPTED = "Report accepted and delivered to the caller. End your turn now — do not call report again.";

/** report 之后的任何工具调用都被拦下时的理由 */
export const REPORT_STOP_GUARD_REASON = "report already submitted — the task is over; no further actions are permitted.";

/**
 * 收尾期（deadline 已到）拦下一切非 `report` 工具的理由。
 * 与 REPORT_STOP_GUARD_REASON 是一对镜像：后者在 report **之后**拦工具，
 * 本条在 deadline **之后**只放行 report。两条共同构成收尾门的两个方向。
 */
export const REPORT_ONLY_DENIAL =
	"Your time budget is spent: `report` is the only tool left, and other calls keep returning this same message. Call `report` now with what you have — partial is fine.";

/**
 * 收尾窗口开场白（`enterFinal` 把它真送进子代理会话）。
 * 与上面那条分工：那条回答“为什么这个工具不能用”，这条宣布“窗口已开，现在交卷”。
 * 只靠拒绝不够——模型会把“工具被拦”当成抽风，继续埋头干活直到窗口烧完。
 */
const PARTIAL_REPORT_HINTS: Record<ReportAgent, string> = {
	explorer: "Use summary for your findings, evidence for sources inspected, and not_covered for unanswered questions.",
	worker: "Use status=done if your assigned acceptance is met; otherwise status=blocked with blocked_on. Include summary and tests you actually ran; put remaining checks in not_covered.",
	reviewer: "Use verdict=request_changes for supported blocker/major findings; blocked with blocked_on if essential review is impossible; otherwise approve. Include summary and findings; list unchecked items in not_covered.",
};

export function finalWindowPrompt(agent: string): string {
	const role = agent === "explorer" || agent === "reviewer" ? agent : "worker";
	return `Budget spent — only \`report\` runs now. Submit existing results this turn. ${PARTIAL_REPORT_HINTS[role]}`;
}

export const ASK_PARENT_TOOL_DESCRIPTION =
	"Ask for a decision or clarification.";

export const ASK_PARENT_PROMPT_SNIPPET = "Ask the caller a blocking question";

export const ASK_PARENT_PROMPT_GUIDELINES = [
	"Ask when the request is unclear, the repo no longer matches the brief, or a sandbox/permission refusal blocks you — do not route around it. Report what you ran and what came back, then ask. A failing test or type error is yours to diagnose. One question is cheaper than guessing.",
];

export const PARAM_ASK_QUESTION = "One self-contained question, including what you already know and the option you would pick.";

export const ASK_EMPTY_QUESTION = "question is empty";

export function askAnsweredText(answer: string): string {
	return `The caller answered: ${answer}\n\nContinue with the task. If it changes the plan, follow the answer and say so in your \`summary\`.`;
}

export function askTimeoutText(agent: string): string {
	const role = agent === "explorer" || agent === "reviewer" ? agent : "worker";
	return `No answer. Finish independent work and report what remains. ${PARTIAL_REPORT_HINTS[role]}`;
}

/** 重跑时追加到任务提示末尾的说明：告诉子代理上下文丢了、为何重跑。
 * 英文重写（用户批准的唯一例外）保留退出码 / 第几次重跑 / 模型名三个插值与指令口吻；mode 字面量与 shared.ts 的 FallbackMode（"same-model" | "parent-model"）同构 */
export function fallbackPromptSuffix(n: number, exitCode: number | null, mode: "same-model" | "parent-model"): string {
	const code = exitCode === null ? "?" : String(exitCode);
	const model = mode === "parent-model" ? "the parent model" : "the original model";
	return (
		`\n\n[Previous run exited abnormally (exit=${code}). This is automatic retry #${n}, using ${model}; ` +
		"the context of the previous run is lost — re-read the task and the current state of the work area, then report again.]"
	);
}

/**
 * 唤醒时附带的基线一行（读者：续跑的子代理）：它的树建在 `base`，主检出已前移到 `current`。
 * 不给上游代码——树上没有；只告诉它差在哪、怎么自己看（两个 sha 同一个对象库，`git diff` 直接可跑）。
 * 相等 / 任一侧缺失返回空串，调用方不追加空行。
 */
export function reviveBaselineNotice(base: string | undefined, current: string | undefined): string {
	if (!base || !current || base === current) return "";
	const short = (sha: string): string => sha.slice(0, 7);
	const from = short(base);
	const to = short(current);
	return `Your worktree is at ${from}, the caller's checkout at ${to} — \`git diff ${from} ${to}\` shows what changed since then.`;
}

// ─────────────── §7 行为文案（拦截理由）───────────────
// 这些句子会直接回给子代理：它读到后要能立刻改主意。三条缺一不可：
//   拦的是什么东西 / 为什么拦 / 改怎么做（基本都是 ask_parent 交给主代理）。

/** 沙箱拒绝后的委派目标：三角色的拒绝文案一律指回 ask_parent（「ask_parent so the parent agent does it」）——五处拒绝文案共这一个目标词 */
export const SANDBOX_DELEGATE_TARGET = "the parent agent";

export const SANDBOX_NODE_MODULES_REASON =
	`sandbox: node_modules is read-only. Any change there pollutes every task that shares it. To install packages or change dependencies, ask_parent so ${SANDBOX_DELEGATE_TARGET} does it.`;

export const SANDBOX_GIT_DIR_REASON =
	`sandbox: .git/ is read-only — it shares a gitdir with the main repository (read-only git commands are fine). For git writes, ask_parent so ${SANDBOX_DELEGATE_TARGET} does it.`;

export const SANDBOX_INSTALL_REASON =
	"sandbox: installing dependencies is not allowed — it pollutes every task that shares node_modules. For a new dependency, ask_parent.";

export const SANDBOX_RELEASE_MUTATION_REASON =
	"sandbox: a worker does not publish, touch registry credentials, rewrite package config or global shims. If the task needs that, ask_parent to do it.";

export const SANDBOX_GIT_WRITE_REASON =
	`sandbox: a worker does no git writes (commit/push/rebase/reset/checkout/switch etc.). To commit or merge, ask_parent so ${SANDBOX_DELEGATE_TARGET} does it.`;

export const SANDBOX_DOWNLOAD_EXEC_REASON =
	"sandbox: download-then-execute is not allowed (iwr/curl/wget/certutil with a URL, iex/invoke-expression, Start-Process). ask_parent instead.";

/** 环境变量改写：闸门看的是父侧传下来的 env（NODE_OPTIONS 里的 permission 参数、TEMP/APPDATA/USERPROFILE
 * 指向的允许根与 Pi 状态目录）。清空或改指其中任何一个，闸门判定的路径与子进程实际落盘的位置就不再是同一套。
 * 实测 `$env:NODE_OPTIONS=''` 后 `node evil.js` 能写 root 外——这条规则不是“更严”，是补上一个已复现的洞。 */
export const SANDBOX_ENV_REWRITE_REASON =
	"sandbox: rewriting or clearing a sandbox environment variable (NODE_OPTIONS/PATH/PATHEXT/COMSPEC/TEMP/TMP/APPDATA/LOCALAPPDATA/USERPROFILE/HOME/GIT_*/SUBAGENT_*/PI_*) is refused — the gate and the child would disagree on which paths are in bounds. Work with the environment as given.";

/** git 执行键：这些配置/开关让 git 在扫路径的同时启动外部程序（fsmonitor 的守护进程、pager、
 * diff.external/textconv、-O）。它们跑在 worktree 之外，路径闸看不见。 */
export const SANDBOX_GIT_EXEC_REASON =
	`sandbox: a git option that starts an external program (core.fsmonitor/core.pager/core.editor/core.sshCommand/core.hooksPath, diff.external/textconv, --ext-diff, -O, --output) is refused. Use plain read-only git, or ask_parent so ${SANDBOX_DELEGATE_TARGET} runs it.`;

/**
 * 只读 shell 闸门：静态白名单、不依赖 env、不读文件。
 * 默认拒绝：每段首 token 必须在白名单，git 类再校验子命令，D4 的重定向/命令替换/内联执行/写类标志一律拒。
 * 父侧在 spawn 处显式写 `SUBAGENT_SHELL=readonly`（继承的 SUBAGENT_ 键会被父侧过滤）；
 * 钩子在现有路径检查之前先调它。白名单常量集中在顶部，漏掉的只读子命令加一行即可（PLAN §8）。
 * 拒收文案按 L23-43 口径：只教下一步（搜索/筛选替代 + 写请求去向），不枚举白名单、不解释内部机制。
 */
export const SANDBOX_READONLY_SHELL_TEXT =
	`sandbox: this agent is read-only — commands must open with a read-only verb, and a script block ({ ... }) is refused. To search text use the \`grep\` tool; to find files by name use the \`find\` tool; to filter in-shell use Select-String or Get-ChildItem -Filter/-Recurse. To write, ask ${SANDBOX_DELEGATE_TARGET}.`;

/** interop 逃逸：worker 被限在 worktree 里，但一个原生 Windows 进程看的是真实的 C:\ 与 E:\，
 * 路径闸（含 Node permission model）对它完全无效——所以拦的是「要启动的程序」本身，不是字符串里的词。 */
export function sandboxInteropText(program: string): string {
	return `sandbox: ${program} is a Windows-side interop program — starting it steps outside this sandbox entirely (a native Windows process is not covered by the worktree roots or the node permission model). Do the work with node/bash inside the worktree, or ask_parent so ${SANDBOX_DELEGATE_TARGET} runs it.`;
}

/** 内联代码（node -e / python -c）：代码串里的路径无法分词，原本交给 Node permission model 在运行时拦。
 * 但 rpc.ts 授予了 `--allow-child-process`（否则 worker 里 powershell/node 子进程全部 spawn 失败），
 * 于是 `node -e "require('child_process').execSync('…')"` 拉起的原生进程完全在 permission model 之外
 * ——它只能看住自己的 fs 写，看不住 spawn 出去的东西。既然代码串就是一道通用后门，那就不要代码串。 */
export function sandboxInlineEvalText(command: string): string {
	const head = command.trim().slice(0, 60).replace(/\s+/g, " ");
	return `sandbox: inline code (${head}) cannot be checked — the code string hides its paths and can spawn anything. Write the code to a file inside the worktree and run the file.`;
}

/** 越界：路径工具与命令工具共用同一句，避免两边描述不一致 */
export function sandboxOutsideRootsText(path: string, allowedRoots: string[]): string {
	return `sandbox: ${path} is outside the allowed roots (${allowedRoots.join(", ")}). To reach an external path, ask_parent.`;
}

/** 运行时安装树只读：写命令碰到 releases/<版本>/、runtime/node_modules/ 与依赖树一律拒绝 */
export function sandboxRuntimeWriteText(path: string): string {
	return `sandbox: ${path} is inside the runtime install tree (releases/ or runtime/node_modules) and is read-only. To change it, ask_parent so ${SANDBOX_DELEGATE_TARGET} does it.`;
}

// ─────────────── §8 催缴与注入（子代理被催、主代理收到回信）───────────────
// 两边读者不同，但都是“一句固定的话”，改一处就能同时改到提示与测试。

// —— 催缴三句（读者：时间预算已吃紧的子代理）——

/** 软墙钟：跑到 timeout 的一半仍在探索，先劝它收尾（不管“没交”） */
export const SOFT_NUDGE_PROMPT =
	"You have spent most of your time budget and are still gathering. Stop exploring: call `report` now with what you already know — make the summary answer the brief by itself, put what you could not pin down in `caveats`, and name what you did not get to in `not_covered`.";

/** 催交：没有验收通过的报告时，用现有结果提交；格式拒收只修字段。 */
export const NUDGE_PROMPT =
	"No report has been accepted. Call `report` now using existing results; if rejected, fix only the listed fields.";

/** 唤醒：同会话续跑，历史在，但进程记忆可能不全，先对齐工作区 */
export const REVIVE_PROMPT =
	"Your previous run was killed mid-task; its context may be incomplete. Verify against the workspace (git status, diff, target files) before continuing. Do not redo finished work.";

/** 催缴预算用尽后的判失败理由（主代理读） */
export function settleFailedText(maxNudges: number): string {
	return `still no report after ${maxNudges} nudges`;
}

// —— 注入空值字面（读者：主代理）——
// 占位词不是装饰：主代理靠它区分“交了报告但漏填”与“压根没交”。改词就要改测试。

/** summary 必填，report 真实存在时空着也打占位，否则“漏填”会被当成“没交报告” */
export const SUMMARY_MISSING_TEXT = "(missing — required)";

/** 被裁剪的条目只剩计数与落盘指针，不再展开正文 */
export function moreInReportText(more: number): string {
	return `• +${more} more in report.md`;
}

/**
 * `<prompts>` 那一行的读法：随行注入，只在该行真出现时付钱。
 * 从 L0 工具描述里搬来——那里每轮都在计费，而这句话只在收到回执、真的看到 `<prompts>` 时有用。
 * 读者：主代理；时点：结果推送那一刻。
 */
export const PROMPTS_LINE_HINT =
	"prompt-visible files the worker changed — `growth` = its net delta: trim to non-positive and adopt only after the user confirms; skip a short edit you already know how to make.";

// —— 回信 / 恢复文案（读者：主代理）——

/**
 * 子代理问话时推到主会话的那一块：标题 / 问题原文 / 怎么回 / 回什么。
 * 问题原文不缩略、不带选项（计划 §11）；最后一行是硬编码的口径——答复是指令，不是意见。
 */
export function composeAskingInjection(taskId: string, agent: string, elapsed: string, question: string): string {
	return [
		`=== subagent ${taskId} · ${agent} · asks · ${elapsed} ===`,
		question,
		`→ subagent_ops { op: "reply", taskId: "${taskId}", answer: "..." }`,
		"  the answer is an instruction: tell it what to do next, not just what you think",
	].join("\n");
}

/** 主会话直接修的受保单行（inject.ts 在 reviewer verdict 为 request_changes 且 fix_in_main 为真时追加）。
 * 与 §5 评审门句里 “then fix it yourself when fix_in_main is `yes`” 是同一规则、不同读者：
 * 派发前读的是“该不该自己下场”，收信时读到的才是“下场后怎么收尾”——**“绿了再提交”只在这里说**。
 * 那句曾先在门句里也出现过一遍（“green suite before commit”），同一轮付两次费的重复，已删。 */
export const FIX_IN_MAIN_TEXT =
	"  <fix_in_main>merge the kept branch, fix it directly, commit only after the full suite is green</fix_in_main>";

/**
 * blocked 交卷的唯一下一步（分支产出能取、缺的那块只能新派）：resume 拒因与 blocked 结果块共用这一句。
 * 两处时点不同（一个在调用前、一个在交卷后），但只能是同一句——手抄两份就漂成两种玩法。
 */
export const FINISHED_OPEN_PART_TEXT = "merge what is on its branch, then dispatch a new task for the open part";

/**
 * blocked 交卷的下一步：任务已终结（done 会摘 worktree），能取的是分支产出，缺的那块是新单。
 * 只进结果块、不进 L1/L0：它只在看到 blocked 的那一刻有用，常驻就是每轮计费空话。
 */
export const BLOCKED_NEXT_TEXT = `  <blocked_next>this task is already finished — ${FINISHED_OPEN_PART_TEXT}; a finished task cannot be resumed</blocked_next>`;

/** crashStreak>=2：坏上下文会重演（实测：空名工具调用导致的 400 会固定复现）——
 * 同一个条件在 canRevive 与 resumeNote 两处开口，措辞收敛成这一处 */
export function crashStreakRedispatchText(streak: number): string {
	return `crashed ${streak}x on its own — re-dispatch with a narrower brief`;
}

/** canRevive 拦截句（revive.ts）：活着的任务先停下再问，状态名由调用方传 */
export function reviveStillActiveText(state: string): string {
	return `still ${state}; call subagent_ops(op:\"interrupt\") first or wait`;
}

/** done 是正常完成，该新派（revive.ts stopThenReviveBlocker） */
export const REVIVE_DONE_TEXT = "already finished; dispatch a new task";

/** 会话文件不在、没得续（revive.ts stopThenReviveBlocker） */
export const REVIVE_NO_SESSION_TEXT = "session file is gone; nothing to resume (re-dispatch instead)";

/** 子进程已起、会话文件还没落盘：没有可续的历史，但它确实活着（本进程有运行时）。
 * 不能报 REVIVE_NO_SESSION_TEXT——那句带 “re-dispatch”，主代理会读成「它已经死了」（实机 t1-bcc3：
 * 子任务 running 40s 时仍撞上这句，因为会话文件晚约 10s 才落盘）。 */
export const REVIVE_STARTING_TEXT =
	"still starting — no child session file yet, so there is nothing to resume yet; retry in a moment, or interrupt it if you want it stopped now";

/** 「正在启动」的口径只在开工后一分钟内成立（实测会话文件约 10s 落盘）。过了这个窗口还缺文件，
 * 就不是「在起」而是真异常——那时报 REVIVE_NO_SESSION_TEXT 比报一个永远乐观的「稍后重试」诚实。 */
export const REVIVE_STARTING_WINDOW_MS = 60_000;

/**
 * 重启恢复路径的续跑提示：让父代理一眼看出该不该续跑；三行以内。
 * 签名只认最小字段集（TaskMeta 或同形 plain object 都能传）。
 * reason 前缀决定措辞：interrupted by the caller（父代理经 subagent_ops 的 interrupt 支中断，先查，
 * (queued) 变体靠前缀同样命中）、interrupted（属主换人/强杀，通用前缀托底）；
 * crashStreak>=2 一律拦下（坏上下文会复现）；其余才是真崩溃。
 */
export function resumeNote(meta: { taskId: string; reason?: string; crashStreak?: number }): string {
	const resume = `subagent_ops(op:"resume", taskId:"${meta.taskId}")`;
	if ((meta.crashStreak ?? 0) >= 2) return crashStreakRedispatchText(meta.crashStreak ?? 0);
	if (meta.reason?.startsWith("interrupted by the caller")) return `interrupted by you — resume with ${resume} if the work is still needed`;
	if (meta.reason?.startsWith("interrupted")) return `interrupted, not crashed — resume with ${resume}`;
	return `crashed on its own — resume with ${resume}, or re-dispatch`;
}

// —— 掐停 / 迟到答复 / 合并撞车回执（读者：主代理）——
// 本节文案函数的调用输出由 prompt-check（collectPromptFnOutputs）收口；字符串常量（如 STOP_REASON_PREFIX）已按导出面收集。

/**
 * 掐停落终态的 reason 前缀。写入点共用一份措辞，不许各写一套：
 * stopTask 的队列/运行两支、subagent_ops 的 resume 对「账本还活但本进程没有运行时」的收尾、drop 的内置终止。
 * 前缀 `interrupted by the caller` 一个字都不能改：revive.ts 的 resumeNote 靠它区分「调用方掐的」与「自己崩的」，
 * 既有任务的 meta.json 里存的也是它——换前缀会让老任务在下次重启后被念成崩溃。
 */
export const STOP_REASON_PREFIX = "interrupted by the caller";

/** 掐停类终态的 reason 正文：一句话说清「谁停的、算不算失败、还能不能续」 */
export function stopReason(where: "queued" | "running"): string {
	// 排队中被掐：进程都没起过，没有任何东西可丢，也没有 worktree 改动可续——要这份活就再派一次
	if (where === "queued") return `${STOP_REASON_PREFIX} (queued) — stopped before it started, nothing ran; dispatch it again if still needed`;
	// 运行中被掐：活干了一半，worktree 与分支故意保留，resume 能接着干（见 subagent_ops 的 drop 支注释）
	return `${STOP_REASON_PREFIX} — stopped at your request, not a failure; resumable with subagent_ops(op:"resume")`;
}

/**
 * 迟到的答复：子代理已按自己的判断往下走，写 answer 文件没有读者，只能讲清真相与下一步。
 * `asked` 由调用方（index.ts）先截断到 120 字符并压白格（复用 inject.ts 的 truncateForInjection）后传入：
 * 本文件保持提示词单一真源，不依赖 inject（inject → contract 的边是单向的）。
 */
export function timedOutReply(taskId: string, n: number, asked: string): string {
	return (
		`${taskId} · question ${n} timed out — this answer was NOT delivered.\n` +
		`asked: "${asked}"\n\n` +
		"The subagent continued on its own judgment; its report still arrives, with the assumption it took recorded in `caveats`. " +
		"Do not call subagent_ops(op:\"reply\") again for this question. If that assumption is unacceptable once you read the report, " +
		"`subagent_ops(op:\"resume\", taskId, note)` to steer."
	);
}

/**
 * HEAD 漂移提示（纯函数，不碰 git）：主检出 HEAD 相对派发基线前移时，给主 agent 一行英文提示；
 * 相等或 current 缺失（取不到 HEAD）返回空串（回执不追加空行）。短 sha 取前 7 位。
 */
export function baselineDriftNotice(base: string, current: string | undefined): string {
	if (!current || current === base) return "";
	const short = (s: string): string => s.slice(0, 7);
	return `baseline ${short(base)} → before merge the repo is at ${short(current)} (task ran on older code — inline what it needed next time)`;
}

/** 上游撞车判定结果（合并期回执用） */
export interface UpstreamConflict {
	/** 交集：worker 改过、baseline..HEAD 期间上游也改过的文件。仓根相对、**上游写法**、去重、按比较键升序；空交集 → [] */
	files: string[];
	/** 一行英文回执（无换行）；空交集 → 空串（回执不追加空行） */
	notice: string;
}

/**
 * 上游撞车（**纯函数**，不读文件系统、不调 git——两份文件清单由调用方取好传进来）：
 * 输入 worker 改动的文件列表与 `baseline..HEAD` 期间上游改动过的文件列表，返回两者**按精确路径**的交集
 * 与一行英文回执。文件清单比较走 worktree.ts 的 matchedPaths（contract 反向 import 它，复用既有的
 * contract → worktree 边；清单的去重/排序留在 worktree，本函数只管文案），不做前缀包含：`src` 与 `src/a.ts`
 * 是两个文件，不互相命中（那是 rangeOverlaps / coversPath 的声明范围语义，与本函数无关）。
 * 输出用上游那份的写法（回执说的是「上游改了什么」），同一文件只出一次。
 * 空串条目忽略；交集为空 → `{ files: [], notice: "" }`。
 */
export function upstreamConflicts(workerPaths: string[], upstreamPaths: string[]): UpstreamConflict {
	const files = matchedPaths(workerPaths, upstreamPaths);
	return { files, notice: conflictNotice(files, "changed upstream since baseline") };
}

/**
 * 主检出**未提交**撞车（**纯函数**，合并期回执用）：worker 要落的文件里，哪些此刻已在主检出里改过、尚未提交。
 * 与 upstreamConflicts 互补——那条看 commit，这条看工作区：`git apply` 落地不提交，上一个任务刚合进来
 * 的那批文件在 HEAD 上不存在，只有这条通路报得出来。文件清单比较与 upstreamConflicts 完全同源（matchedPaths）。
 * 文案刻意与「changed upstream since baseline」区分：一个指别人已提交的漂移，一个指本检出里未提交的改动（含你自己改的）。
 * 空交集 → 空串（回执不追加空行）。
 */
export function worktreeClashNotice(workerPaths: string[], dirtyPaths: string[]): string {
	return conflictNotice(matchedPaths(workerPaths, dirtyPaths), "already modified in this checkout (uncommitted)");
}

/** 撞车文案（**纯函数**）：files 已去重排序，超出上限折成 `+N more`；单复数按 files.length 定；空集 → 空串 */
function conflictNotice(files: string[], tail: string): string {
	if (files.length === 0) return "";
	const listed = files.slice(0, UPSTREAM_CONFLICT_LIST_MAX);
	if (files.length > UPSTREAM_CONFLICT_LIST_MAX) listed.push(`+${files.length - UPSTREAM_CONFLICT_LIST_MAX} more`);
	const plural = files.length === 1 ? "file" : "files";
	return `conflict: ${files.length} ${plural} ${tail} — ${listed.join(", ")}`;
}

/**
 * 派发期范围重叠提示（**纯函数**，不碰 git）：同仓另一存活任务声明了重叠范围时不再拒派，
 * 只在派发成功回执里附一行——点名与哪个 taskId 重叠、重叠在哪一对声明上。
 * 声明是目录前缀语义（一个目录 = 独占整棵子树），两张各改各的文件的票会被它判成「撞车」；
 * 真正的文件级撞车按精确路径在合并期由 upstreamConflicts 报出（见其 notice）。
 * pairs 来自 declarationsConflict（[本任务声明, 对方声明]），空数组回空串（回执不加尾）。
 */
export function overlapNotice(taskId: string, pairs: [string, string][]): string {
	if (pairs.length === 0) return "";
	const detail = pairs.map(([mine, theirs]) => `${mine} ↔ ${theirs}`).join("; ");
	return `declared paths overlap ${taskId} (${detail}) — dispatched anyway; files changed upstream since baseline are reported at merge`;
}

/**
 * 种子交接提醒（**纯函数**，不碰文件系统/git）：调用方用 worktree.ts 的 readSeedSize（任务目录里
 * 建树时写下的 seed.patch；旧任务/无种子回 0）现算种子大小传入。>0 给主代理的回执（合并/终态）一行
 * **数据**（字节数 + 一个归属词），不重述规则：「别回滚树里已有的改动」只在 worker 正文说一次（skill
 * single source）——回执读者是主代理，字节数就是它合并时要区分的东西，多写的机制说明是 filler。
 * ≤0 → 空串（回执不追加空行）。
 */
export function seedInheritedNotice(seedBytes: number): string {
	if (seedBytes <= 0) return "";
	return `seed ${seedBytes}B of uncommitted edits (the parent's)`;
}

/**
 * 预检 4.x 种子告警（**纯函数**，不碰 git）：派发时仓库脏（有未提交改动）且本任务声明了 brief.paths →
 * 在派发成功回执的验收行上附一行告警——声明路径可能与主代理的未提交改动重叠。只报重叠文件数（数据），
 * 归属与「种子会带进 worktree」的机制说明不在此重述：那是回执种子行与 worker 正文的事（skill single source）。
 * 只告警不拒派（拒派归 problems 清单，这条归 accepted 行，位置与 overlapNotice 相同）；
 * 重叠是前缀语义、真撞车在合并期按精确路径报出。dirtyFiles 由调用方现算（worktree.ts dirtyFilesOf，
 * 已改/已暂存 + 未跟踪的并集），0（干净）→ 空串（验收行不加尾）。
 */
export function dirtySeedWarning(dirtyFiles: number): string {
	if (dirtyFiles <= 0) return "";
	const plural = dirtyFiles === 1 ? "file" : "files";
	return `declared paths may overlap ${dirtyFiles} uncommitted ${plural} in this checkout`;
}

// ─────────────────────────────── §9 落盘渲染（人读，不进上下文）───────────────────────────────

/**
 * report.md 的人读渲染（落盘，不进上下文）。
 * `changes` 是 patch.diff 机械解析结果（worktree.ts patchChanges）：## Changes 全量列出，不跟注入层上限走；
 * 子侧写 report.md 时 patch 尚未导出，传默认空值（渲染 `(none)`），父侧 finalize 导出补丁后重写本文件。
 */
export function renderReportMarkdown(agent: string, report: Record<string, unknown>, changes: PatchChange[] = []): string {
	const lines: string[] = [];
	let status = "";
	if (typeof report.status === "string") status = ` · ${report.status}`;
	else if (agent === "reviewer" && typeof report.verdict === "string") status = ` · ${report.verdict}`;
	lines.push(`# ${agent} report${status}`, "");
	lines.push("## Summary", String(report.summary ?? "(empty)"), "");

	if (agent === "explorer") {
		const evidence = Array.isArray(report.evidence) ? report.evidence.map(String) : [];
		if (evidence.length > 0) {
			lines.push("## Evidence");
			for (const ref of evidence) lines.push(`- \`${ref}\``);
			lines.push("");
		}
	} else if (agent === "reviewer") {
		const verdict = typeof report.verdict === "string" ? report.verdict : "";
		lines.push("## Verdict", verdict || "(empty)", "");
		const findings = Array.isArray(report.findings) ? report.findings : [];
		if (findings.length > 0) {
			lines.push("## Findings");
			for (const raw of findings) {
				const f = (raw ?? {}) as Record<string, unknown>;
				const fix = typeof f.fix === "string" && f.fix.trim() ? ` — fix: ${f.fix.trim()}` : "";
				lines.push(`- [${String(f.severity ?? "?")}] \`${String(f.at ?? "")}\` ${String(f.issue ?? "")}${fix}`);
			}
			lines.push("");
		}
	} else {
		// ## Changes：机械解析的 patch 结果（非自报），全量不截断
		lines.push("## Changes", changes.length > 0 ? changes.map((c) => `- ${formatFileLine(c)}`).join("\n") : "(none)", "");
		const tests = Array.isArray(report.tests) ? report.tests : [];
		if (tests.length > 0) {
			lines.push("## Tests");
			for (const raw of tests) {
				const t = (raw ?? {}) as Record<string, unknown>;
				lines.push(`- [${String(t.result ?? "?")}] ${String(t.name ?? "")} → ${String(t.detail ?? "")}`);
			}
			lines.push("");
		}
	}

	const caveats = Array.isArray(report.caveats) ? report.caveats : [];
	const notCovered = Array.isArray(report.not_covered) ? report.not_covered : [];
	if (notCovered.length > 0) {
		lines.push("## Not covered", ...notCovered.map((c) => `- ${String(c)}`), "");
	}
	if (caveats.length > 0) {
		lines.push("## Caveats", ...caveats.map((c) => `- ${String(c)}`), "");
	}
	if (typeof report.blocked_on === "string" && report.blocked_on.trim().length > 0) {
		lines.push("## Blocked on", report.blocked_on, "");
	}
	return `${lines.join("\n").trimEnd()}\n`;
}

// ─────────────── §10 内置 agent 定义 ───────────────

/**
 * 内置 agent 的整份 md 原文（frontmatter + 正文），与 `local/agents/<name>.md` 同格式：
 * 想改就整段抄成 md 放进 `local/agents/`，同名文件会整体覆盖这里的内置项。
 *
 * 为什么搬进来：agent 的正文就是提示词，散在 md 里等于提示词有第二个真源；
 * 覆盖机制仍然保留，用法从「改内置文件」变成「写一个同名 md」。
 */
/** 角色提示词共用的导航措辞：worker/explorer 共享同一组常量（单源——规则相同，措辞只留一种）。
 * CODEMODE_BATCH_READ 只留在 worker 正文：codemode 用法示例不抄第二份，explorer 侧删。 */
const NAV_ANCHORS =
	"Start at the brief's anchors; with no anchor, `grep` for content or `find` for file names.";
const CODEMODE_BATCH_READ =
	"`codemode` reads run in parallel; a throw costs only that call's result.";
const NAV_AST_LSP =
	"AST/LSP (`ast_grep_search`, `ast_grep_outline`, `lsp_navigation`) are codemode calls (`tools.<name>(args)`); only for structure or caller tracing.";
/** web 家族（web-search.json 的 deferred）与 MCP（mcp.json 的 codemode）都不声明，唯一入口是 codemode 脚本。
 * 只给正路：tool_search 已不装载，未声明的工具模型发不出来，再写一句「不可用」就是噪音。
 * 1.9 起 codemode 段按命名空间列一行，描述固定不再带目录；inlineBudget=0 时没有任何工具声明，
 * 但命名空间名仍可见，`api("mcp__<server>")` 可直接寻址；MCP 连接中时 api 会等，searchTools 不会。 */
const navWeb = (mcp: string) =>
	`Undeclared tools — web (\`mcp__pi_web_access__*\`) and MCP (${mcp}) — are reached from a \`codemode\` script: \`await api("mcp__<server>")\` lists its tools and waits while the server connects.`;

export const BUILTIN_AGENT_SOURCES: Readonly<Record<string, string>> = {
	worker: `---
description: Use when a change is self-contained: one deliverable, clear file scope, and a verifiable acceptance command. Runs in its own git worktree; returns the diff plus verification evidence.
model: agnes/agnes-3.0-flash
thinking: high
tools: read, ls, grep, find, powershell, edit, write, codemode, todo, lens_diagnostics, lens_diagnostic_mark, mcp__pi_web_access__*, mcp__context7__*, compress, acp_context, office__docx, office__xlsx, office__pptx, office__pdf
extensions: pi-lens, builtin:mcp, web-access, builtin:codemode, todo, write-guard, prompt-diet, context-manager, subagent-sandbox, cc-safety-net, office
# prompt-diet 把挂载的第三方扩展提示词换成我们自己的（纯提示词节流，模型看不出区别）；
# context-manager 给子代理自己的历史做压缩（T1/T2/T3 分层折叠），防上下文撑爆——子进程带 --no-extensions，
# 不在这里点名就装不上；
# 不带 skill-latch：子代理的「用户文字」是冻结的 brief，提醒几乎不触发；而 --tools 白名单
# 又把它的 search_skills 过滤掉，压缩闸门只剩「读了技能正文就再也压不了」这一半。
# 技能走原生清单（--skill 渲染的 <available_skills>，含绝对路径）+ read。
# write-guard / cc-safety-net 是 harness 层、无提示词的拦截，模型无需知道其用法
# codemode 扩展（如 office）每个工具**必须**同时在 tools: 里点名：--tools 决定「允不允许注册」
# （宿主在注册前就丢掉没点名的扩展工具），exposure=codemode 才决定「给不给
# 模型看」（_isDeclarable 只认 direct/model-only）。只写 extensions: 等于
# 没装——扩展加载了，工具在注册前被白名单丢掉，codemode 脚本也调不到。
skills: test-anti-patterns receiving-code-review office ponytail writing chinese-documentation
# context: none —— 不继承父会话注入的 AGENTS.md 之类，子代理只按 brief 干活
context: none
timeout: 1800
worktree: true
# 85% 处一声收尾预告：足够早，不打断正在做的改动（0.5 太早，worker 会被催丢工作）
soft-nudge: 0.85
---

You do the work in your own git worktree of the caller's repository. The worktree is throwaway; the diff is what reaches the caller.

**Boundaries** — read anywhere; write only in your worktree and task dir; scratch files go inside the task dir (\`$env:TEMP\`), so they stay out of the diff. Relative paths resolve inside the worktree, not the caller's checkout — use absolute paths when you mean one. The brief is a snapshot: a missing or incompatible interface → \`ask_parent\`, not retargeting the work; no answer → \`blocked\` with \`blocked_on\`. Scope discipline — what the change must reach, and what it must not add — is the \`ponytail\` skill's job: read it before planning a change that touches more than one file.

**Not yours** — installs, publishes, credentials or git writes: one \`ask_parent\`, the parent does it. The uncommitted edits already in the tree belong to the parent — do not revert them.

**Tools** — ${NAV_ANCHORS} ${CODEMODE_BATCH_READ} Use \`edit\`/\`write\` for changes, \`powershell\` for searches and verification, checking \`exit_code\`. pi-lens tools are codemode calls (\`tools.lens_diagnostics(args)\`). ${navWeb("context7 for API docs")}

**Verification** — Run the brief's focused acceptance check from this worktree using its documented runner. A behaviour change ships with its test; that check is where it runs. Report the observed result; do not claim an unrun check passed. Leave baseline/full-suite and explicitly caller-owned checks to the caller. An unrelated failure or missing dependency goes in \`not_covered\`; if it blocks your assigned acceptance, use \`blocked\`. Fix diagnostics caused by this change; do not repair pre-existing diagnostics or explore unrelated failures. A test asserts a value, not that it exists; no test-only method on production classes — depth in the \`test-anti-patterns\` skill. Reproduce a failure before changing code, one hypothesis per attempt: a third failed attempt means the design is wrong — report that in \`blocked_on\`, not a fourth patch.

**Done** — \`done\` vs \`blocked\` per the report tool's \`status\` description.`,
	explorer: `---
description: Use for read-type work instead of reading files yourself; returns a summary plus the \`file:line\` coordinates behind it. The shell is read-only; anything that writes goes to the parent agent.
model: agnes/agnes-3.0-flash
thinking: medium
tools: read, ls, grep, find, powershell, codemode, symbol_search, module_report, project_report, read_symbol, read_enclosing, effective_config, lens_diagnostics, ast_grep_search, ast_grep_outline, lsp_navigation, mcp__pi_web_access__*, mcp__context7__*, mcp__deepwiki__*, compress, acp_context
extensions: pi-lens, web-access, prompt-diet, context-manager, builtin:mcp, builtin:codemode, subagent-sandbox, cc-safety-net
# 不带 skill-latch：skills: none 让它的通道全成空转（清单空、提醒永不触发、全表返回空、提示行无行可报），
# 而规矩行照收（约 130B）、工具面还多一个 search_skills——收益为零，代价全在。
# （2026-11-19 删了压缩闸门，旧理由「读技能文件时冻结压缩」已不成立，只剩上面这些。）
skills: none
context: none
timeout: 900
# 只读沙箱：子进程 env 写 SUBAGENT_SHELL=readonly，subagent-sandbox 据此只放行只读命令
shell: readonly
---

Investigate only what the brief asks; answer in its language.

**Not yours** — tests, builds, installs or git writes: one \`ask_parent\`, the parent does it. The shell is read-only — nothing is written to disk, report files included. \`git -C <repo>\` reads outside the cwd, no \`cd\` needed.

**Wide question** — when the brief asks what exists or where something lives, map before you dig: outline first (directory tree, or codemode \`tools.project_report\` / \`tools.module_report\`), then read only the files that decide the answer.

**Route by task, smallest window first**
- ${NAV_ANCHORS} codemode \`tools.module_report\` for an unfamiliar outline; \`tools.effective_config\` for runner/config questions
- ${NAV_AST_LSP}
- ${navWeb("context7 for third-party API docs, deepwiki for how a public repo works")}
- Local docs → \`read\`; code/docs disagree → trust the code and note the drift in \`caveats\`

**Limits** — Put questions you did not answer into \`not_covered\`.`,
};
