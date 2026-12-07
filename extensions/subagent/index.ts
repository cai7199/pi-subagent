/**
 * subagent 扩展入口（task-01：RPC 常驻 + 异步派发 + 完成推送）
 *
 * 本阶段能力：异步派发、并发 4 + FIFO、RPC 常驻子进程、500ms 状态扫描、
 * 完成注入、取消、父死子死、worktree 补丁、report/ask_parent、nudge/revive、widget、沙箱验收。
 */

import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { Type } from "typebox";
import type { ExtensionAPI, ExtensionContext } from "../lib/host.ts";
import { notify, sessionFileOf } from "../lib/host.ts";
import { SUBAGENT_ENV_KEY } from "../lib/identity.ts";
import { emitChannel } from "../lib/bus.ts";
import { agentDir } from "../lib/agent-dir.ts";
import { ARTIFACT_INDEX, registerArtifacts } from "../lib/artifacts.ts";
import { capLedgerLines } from "../lib/ledger.ts";
import { writeSweepHeartbeat } from "../lib/sweep-heartbeat.ts";
import { safeRead } from "../lib/safe-read.ts";
import { sweepOrphanedArtifactDirs, sweepOrphanedArtifacts, sweepOrphanedWorktrees, recordSweepEvent, SUBAGENT_SWEEP_LOG } from "./sweep-artifacts.ts";
import { expandDenyEntries, gitEnabledOverride, loadConfig } from "../lib/repo-ensure.ts";
import { planWorkerRepo, prepareWorkerRepo } from "./dispatch-repo.ts";
import { unpackParam } from "../lib/tool-params.ts";
import { agentsDir, buildChildArgs, loadAgentRoster, parsePiSkills, piCliPath, resolveAgentSpec, resolveModel, THINKING_LEVELS } from "./agents.ts";
import { aclUnavailableNotice, parseGuardLine } from "./deps-guard.ts";
import { claimDelivery, releaseDeliveryClaim } from "./delivery-claim.ts";
import { formatSetupStatus, inspectLowPrivSetup, inspectLowPrivSetupAsync, runLowPrivSetupAsync, verifyLowPrivSetupAsync } from "./lowpriv-setup.ts";
import { customTypeOf, formatElapsedMs, formatTokens, Injector, reviveSlotStatus, stateLabel, truncateForInjection } from "./inject.ts";
import {
	NUDGE_PROMPT,
	SOFT_NUDGE_PROMPT,
	validateTaskBrief,
	renderReportMarkdown,
	fallbackPromptSuffix,
	reviveBaselineNotice,
	resumeNote,
	baselineDriftNotice,
	overlapNotice,
	stopReason,
	timedOutReply as lateReplyText,
	upstreamConflicts,
	worktreeClashNotice,
	dirtySeedWarning,
	seedInheritedNotice,
} from "./contract.ts";
import { deadlineAt, decideEmptyTurns, decideSettle, decideSoftNudge, elapsedOf } from "./monitor.ts";
import { applyNetEnvPatch, netDenialNotice, resolveNetSpawn } from "./net-policy.ts";
import { briefPathsOf, checkBriefPaths, composeTaskBrief, cwdRequiredProblem, foldTaskBrief, readOnlyPathsProblem, taskBriefSchema, taskKeyProblem, type TaskBrief } from "./contract.ts";
import {
	finalWindowPrompt,
	subagentPromptGuidelines,
	subagentToolDescription,
	MAX_TASKS_PER_CALL,
	NO_POLL_TEXT,
	STATUS_ROWS,
	PARAM_AGENT,
	PARAM_OPS_ANSWER,
	PARAM_OPS_NOTE,
	PARAM_OPS_OP,
	PARAM_OPS_PATHS,
	PARAM_OPS_TASK_ID,
	PARAM_TASKS,
	PARAM_TASKS_CWD,
	PARAM_TASKS_THINKING,
	SHORTCUT_F2_DESCRIPTION,
	FINISHED_OPEN_PART_TEXT,
	SUBAGENT_OPS_DESCRIPTION,
	SUBAGENT_OPS_PROMPT_SNIPPET,
	SUBAGENTS_COMMAND_DESCRIPTION,
	SUBAGENT_TOOL_PROMPT_SNIPPET,
} from "./contract.ts";
import { extractText, killTreeByPid, spawnChild, type ChildHandle } from "./rpc.ts";
import { createLogSink, type LogSink } from "./logsink.ts";
import {
	fallbackModeOf,
	fallbackSeparatorLine,
	modelFallbackNotice,
	QUESTION_FILE_RE,
	shouldRetryAfterCrash,
} from "./shared.ts";
import {
	appendTailBounded,
	classifyInterruption,
	clearInterruptionMarks,
	clearOwnerLock,
	createSettleBus,
	ensureDir,
	isProcessAlive,
	looksLikeReusedPid,
	makeTaskId,
	nextRunId,
	qaTimedOut,
	readJson as readJsonFile,
	readIndex,
	readMeta,
	readOwnerLock,
	processStartTimeMsAsync,
	resolveTaskId,
	gitSubagentsBase,
	sessionIdFromFile,
	settleReportArtifacts,
	taskDirFor,
	taskPaths,
	taskRootOf,
	writeIndexGrouped,
	writeInterruptMark,
	writeJson as writeJsonFile,
	writeMeta,
	writeOwnerLock,
	forgetTaskScratch,
	type IndexEntry,
	type TaskPaths,
} from "./state.ts";
import { canTransition, TERMINAL_STATES, type AgentSpec, type TaskMeta, type TaskRuntime, type TaskState } from "./types.ts";
import { archiveAttempt, canRevive, canReviveAfterStop, normalizeNote, prepareRevive, revivePrompt, reviveRefusal } from "./revive.ts";
import { rightText, type Paint } from "./widget.ts";
import { setRightText } from "../lib/status-row.ts";
import { readTailLines } from "./tail-read.ts";
import { INJECT_TAIL_LINES, NO_PAINT, renderAsking, renderInjection, renderRecovered, widgetRows, widgetSignature } from "./subagent-panel.ts";
export { stoppedHeader } from "./subagent-panel.ts";
import { WatchOverlay, panelWidth, type WatchSource, type WatchTask } from "./watch.ts";
import { branchTipOf, deleteBranchAtTip, deleteBranchInHead } from "./git.ts";
import { changedFilesBetween, classifyPruneTask, cleanupHasActiveOwner, commitWorktree, createWorktree, coversPath, declarationsConflict, detectWipedInBranch, dirtyFilesOf, dropWorktree, exportPatch, exportPatchFromBranch, exportPatchScoped, exportPatchScopedWorktree, foreignSessionRoots, headCommitOf, sessionRootsOf, listSubagentBranches, mergeWorktree, patchAlreadyInHead, patchChanges, patchContentInHead, reclaimFinishedTasks, reclaimWorktree, removeDirRetried, repoKeyOf, readSeedSize, resolveDeclaredPaths, selectPatchPaths, branchName, branchUniqueCommits, ignoredFiles, validateWorktreeGitPointer, type PruneTaskVerdict } from "./worktree.ts";

// ── 常量 ────────────────────────────────────────────────────────────

/**
 * 同时跑几个子进程。每个子代理是完整的 pi 进程（实测：模型流式输出时 ≈1 核、峰值 ~0.5GB），
 * 默认 6 个；机器核数少或有其他重活时可以压 `PI_SUBAGENT_MAX_RUNNING`（1~8）。
 */
const MAX_RUNNING = clampRunning(process.env.PI_SUBAGENT_MAX_RUNNING);

export function clampRunning(raw: string | undefined): number {
	const n = Number.parseInt(raw ?? "", 10);
	if (!Number.isFinite(n) || n < 1) return 6;
	return Math.min(n, 8);
}

/**
 * 本次扩展加载的实例身份。/reload 会重新求值这个模块，于是换一个新 id。
 * 任务目录里 owner.json 记的就是它；重启后拿它对旧任务判「属主是否换过人」。
 */
const INSTANCE_ID = randomUUID();

/** 单个日志文件的硬上限：超了就只留尾部，否则长跑任务的 stdout.log 能撑爆磁盘 */
const LOG_MAX_BYTES = 8 * 1024 * 1024;
const LOG_KEEP_BYTES = 4 * 1024 * 1024;
/** 单行日志上限：stdout 里的 message_end 带整段正文，原样写进去每次 flush 都是几百 KB */
const LOG_LINE_MAX = 2000;
/** 状态轮询间隔：1s 足够；500ms 换来的只是和主线程抢时长 */
const TICK_MS = 1000;
/** meta.json 最短重写间隔：token 数字每秒都在变，但那是显示值，不值得每次都落盘 */
const META_WRITE_MS = 2000;
/** 子进程 stderr 里已知的无害噪音 */
const NOISE_STDERR = /^Warning: No project session found with id /;

/** 由父扩展强制注入子进程的工具与扩展（agent md 关不掉）；三角色（explorer / worker / reviewer）一律齐备 */
const CHILD_TOOLS = ["report", "ask_parent"] as const;
const CHILD_EXTENSION = "subagent-child";
/** 子代理提问后父侧读问题文件的等待上限 */
const QUESTION_PICKUP_MS = 2_000;
/** 状态行里 reason 的长度上限：掐停的 reason 是一整句话（说清不是失败、还能续），行里只留开头 */
const STATUS_REASON_CHARS = 60;

/** 供测试：该行 stderr 是否应当丢弃 */
export function isNoiseStderr(text: string): boolean {
	return NOISE_STDERR.test(text);
}

type SubagentStructured = {
	ok: boolean;
	text: string;
	taskIds: string[];
	runId: string;
	accepted: string[];
	rejected: string[];
};

/** 两个工具共用的结构化外壳：固定形状，脚本不用先判字段在不在。 */
const SUBAGENT_OUTPUT_SCHEMA = Type.Object({
	ok: Type.Boolean(),
	text: Type.String(),
	taskIds: Type.Array(Type.String()),
	runId: Type.String(),
	accepted: Type.Array(Type.String()),
	rejected: Type.Array(Type.String()),
});

/** 工具返回：`details` 是 `AgentToolResult` 的必填字段（没人渲染细节，留 undefined 而非省略） */
function textResult(
	text: string,
	isError = false,
	extra: Omit<Partial<SubagentStructured>, "ok" | "text"> = {},
): { content: Array<{ type: "text"; text: string }>; isError: boolean; details: undefined; structuredContent: SubagentStructured } {
	const structuredContent: SubagentStructured = {
		ok: !isError,
		text,
		taskIds: extra.taskIds ?? [],
		runId: extra.runId ?? "",
		accepted: extra.accepted ?? [],
		rejected: extra.rejected ?? [],
	};
	return { content: [{ type: "text" as const, text }], isError, details: undefined, structuredContent };
}

// ── 会话级上下文 ────────────────────────────────────────────────────

interface SessionScope {
	/** `<cwd>/.git/subagents`，找不到 git 时用 `<agentsDir 的上级>/subagents`（如 local/subagents） */
	base: string;
	/** `<base>/<parentSid>`。惰性建：session_start 只算路径不 mkdir，首次派发落盘（ensureDir(taskRootOf(...)) + writeJson 自愈） */
	root: string;
	parentSid: string;
	legacyRoot?: string;
	sessionFile: string | null;
}

/** 从 cwd 向上找 `.git`；`.git` 是文件时按 gitdir 指针定位 common dir（worktree 场景） */

// ── 扩展入口 ────────────────────────────────────────────────────────

/**
 * 收尾期宽限时长（毫秒）：worker 120s（要写 summary + tests），其余（explorer / reviewer 等）90s（要写 summary + evidence / findings）。
 * 纯函数、按 agent 名分支，便于单测；enterFinal 用它挂兜底 timer。
 */
export function finalGraceMs(agent: string): number {
	return agent === "worker" ? 120_000 : 90_000;
}

/** 收尾窗口允许重置的上限：report 被拒（validateReport isError）给一次完整窗口重发，防反复拉扯 */
export const MAX_FINAL_RESETS = 1;

/** 是否还能再重置一次收尾窗口（纯函数，单测直接打表）；重发配额记在 meta.finalResets 上 */
export function canResetFinal(meta: TaskMeta): boolean {
	return (meta.finalResets ?? 0) < MAX_FINAL_RESETS;
}

// ── 掐停：不是故障，是调用方让它停 ──────────────────────────────────
// 掐停回执首行 stoppedHeader 已搬入 subagent-panel.ts（与注入回执同处渲染）；导出面经 re-export 保持，测试仍从本模块读

/**
 * 收尾回执是否仍属于当前这一轮：`subagent_ops(op:"resume")` 会就地复活同一个 rt（attempt+1、reason 清空），
 * 旧一轮的 finalize 若还在飞，渲染出来就是「aborted + 新 attempt + reason=unknown」的假回执
 * （t1-013a 实测：主代理据此以为新一轮也被中断，用户只好再问「它现在还在跑」）。
 * 已经换代的一律不投；resume 的返回值已经把「停了又续上」说清。
 * `resuming`：主代理把 interrupt 与 resume 塞进同一个 codemode 脚本并发跑时，interrupt 那条 finalize
 * 赶在换代前投递，attempt 还没变 —— 这一类同样作废，否则前台把 aborted 当成「续跑的这轮也停了」。
 */
export function finishInjectionIsCurrent(currentAttempt: number, attemptAtFinish: number, resuming = false): boolean {
	return !resuming && currentAttempt === attemptAtFinish;
}

/** 状态行的 reason 片段：掐停的 reason 是一整句话，行里只留开头（全句在回执里） */
export function statusReasonSpan(reason: string | undefined): string {
	if (!reason) return "";
	return ` · ${reason.length > STATUS_REASON_CHARS ? `${reason.slice(0, STATUS_REASON_CHARS)}…` : reason}`;
}

/**
 * P3 合并后分支清扫：删掉本会话任务们「已合并 + worktree 已回收 + 分支非故意保留」的分支。
 * 判据：meta.mergedAt 有值，且 worktree 目录不存在，且 meta.branchKept !== true。
 * branchKept=true 的任务（部分取故意保留，未取走的改动还要靠 `git show <branch>:<path>` 取回）跳过；
 * 未合并的任务跳过。
 * 任务目录可能散落在多个「被派活仓库」的 git 目录下（一个会话可派多个仓）：
 * 先读会话 index.json（root 即会话根），按 entries 记录的根（旧数据无 root → 会话根本身）各扫一遍 tasks/；
 * 无 index / 零条目（从未派发的会话）就只扫会话根。别的会话的分支一律不动。
 * 幂等：分支已删时 `git branch -D` 非 0，tryGit 内部吞掉不抛；调用方可 fire-and-forget（void），本函数永不 reject。
 */
/**
 * 读侧要扫的全部任务根，三路合流（任何一路缺失都不影响其它路）：
 * 1. 会话根本身；
 * 2. 本会话 index.json 里记的 root（任务目录跟被派活仓库走；旧数据无 root → 该根本身）；
 * 3. 产物账本 `subagent-artifacts.jsonl` 里本会话登记过的根——cwd 换过仓库、或本次启动的根与上次不同时，
 *    index.json 根本读不到，只有账本还记着任务落在哪。
 */
function indexRoots(root: string): string[] {
	const roots = new Set<string>([root]);
	for (const e of readIndex(root)) roots.add(e.root ?? root);
	for (const r of ledgerRoots(basename(root))) roots.add(r);
	return [...roots];
}

/** 产物账本里本会话登记的会话级根（`join(root, sessionId)`）；账本缺失/坏行一律跳过，永不抛 */
function ledgerRoots(sid: string): string[] {
	try {
		return sessionRootsOf(join(agentDir(), ARTIFACT_INDEX), sid);
	} catch {
		return [];
	}
}

/**
 * 会话根 → 仓库根：结构是 `<repo>/.git/subagents/<sid>`（sid 是末级，与 prune 的 sid 取法同源）。
 * base 上没有 `.git` 就返回 undefined——自定义布局不猜，宁可不扫。
 */
function repoBaseOf(root: string): string | undefined {
	const base = dirname(dirname(dirname(root)));
	return existsSync(join(base, ".git")) ? base : undefined;
}

/** 去重后的仓库根列表（多个会话根可能落在同一仓） */
function repoBasesOf(roots: readonly string[]): string[] {
	return [...new Set(roots.map(repoBaseOf).filter((x): x is string => x !== undefined))];
}

export async function sweepMergedBranches(root: string, parentSid?: string): Promise<void> {
	for (const r of indexRoots(root)) await sweepTasksDir(r, parentSid);
}

/**
 * 分支清扫的判据（mergedAt 有值 + worktree 目录已不在 + branchKept !== true）对每个会话根都成立，
 * 但分支名怎么取看 parentSid 知不知：本会话根传 parentSid（meta.branch 缺失才按规则现拼）；
 * 外会话根（第 3 条 A：cross-session sweep）父会话 id 不可知 → 以 meta.branch 为准，缺失就跳过该任务，不猜分支名。
 */
async function sweepTasksDir(root: string, parentSid?: string): Promise<void> {
	const tasksDir = join(root, "tasks");
	let ids: string[];
	try {
		ids = readdirSync(tasksDir);
	} catch {
		return; // 没有任务目录（从未派发过的会话）：无事可清
	}
	for (const taskId of ids) {
		const meta = readMeta(taskPaths(join(tasksDir, taskId)));
		if (!meta || !meta.mergedAt || !TERMINAL_STATES.has(meta.state) || meta.branchKept === true) continue;
		if (cleanupHasActiveOwner(join(tasksDir, taskId), meta.pid)) continue;
		if (meta.worktree && existsSync(meta.worktree)) continue; // worktree 还没回收：不在清扫范围
		// 分支名以 meta 记录的为准，缺了才按规则现拼（需要父会话 id）；git 目录优先用任务记录的 repo，退到 root（root 在 <repo>/.git 下，git 能解析到仓库）
		if (meta.branch) {
			await deleteBranchInHead(meta.branch, meta.repo ?? root);
			continue;
		}
		if (parentSid === undefined) continue; // 外会话根（第 3 条 A）：父会话 id 不可知且 meta.branch 缺失 → 跳过该任务，不现拼分支名
		await deleteBranchInHead(branchName(parentSid, meta.taskId), meta.repo ?? root);
	}
}

// ── 启动清扫链在飞登记表 ─────────────────────────────────────────────
// 只登记**启动清扫链**（session_start 钩子里 分支清扫 → 结束态回收 → 跨会话清扫/回收 → prune 分类
// 那条被 void 掉的 async IIFE）：外部（测试）可用 drainStartupSweep() 确定等到链跑完，不必赌固定硬睡。
// void 保持原样不 await、不阻断启动——trackSweep 只做登记，返回值被丢弃。
// 登记时挂的 then 会把 reject 一并吃掉：链内每一步都已各自 catch，能逃出来的只可能是外围异常（如
// foreignSessionRoots 读账本失败），与「不阻塞启动」同调；代价是这类外围异常不再冒成
// unhandledRejection——排障时要知道它现在只能从“链没做完”的残留里看出来。
// 注意：登记表不是 fire-and-forget 的万金油。扩展里其余的 fire-and-forget（任务侧 `void start(rt)` /
// `void handle.prompt(...)` / `void restart(rt)` 等）都不在登记表内——drainStartupSweep() 落定
// 只代表启动清扫链跑完，不代表所有后台工作结束。
const inFlightSweeps = new Set<Promise<unknown>>();

function trackSweep<T>(p: Promise<T>): Promise<T> {
	inFlightSweeps.add(p);
	void p.then(
		() => inFlightSweeps.delete(p),
		() => inFlightSweeps.delete(p),
	);
	return p;
}

/** 等全部在飞的启动清扫链落定（resolve / reject 都算）；没有登记时立即返回。不等其它 fire-and-forget——见登记表注释。 */
export async function drainStartupSweep(): Promise<void> {
	while (inFlightSweeps.size) {
		await Promise.allSettled([...inFlightSweeps]);
	}
}

/** 收尾上一任属主留下的子进程：活着就杀，但先排除 PID 复用（见 state.processStartTimeMs）。
 *  返回一条得进 meta.warnings 的文案；没事可做返回 null。抽成函数是为了不给 recover 再添分支。 */
async function killOrphanChild(dir: string): Promise<string | null> {
	const owner = readOwnerLock(dir);
	const orphan = owner?.childPid;
	if (typeof orphan !== "number" || !isProcessAlive(orphan)) return null;
	// pid “活着”不等于还是当初那个孩子：明显更晚出生的进程是别人复用了这个 pid。
	// 杀错别人比留一个孤儿严重，宁可不杀。探针走异步：会话启动不能卡在同步起 PowerShell 上。
	if (owner && looksLikeReusedPid(owner.startedAt, await processStartTimeMsAsync(orphan))) {
		return `skipped orphan pid ${orphan}: 该 pid 已被新进程复用`;
	}
	killTreeByPid(orphan);
	return `killed orphan child pid ${orphan}`;
}

export default function subagentExtension(pi: ExtensionAPI): void {
	// 派发权只在主代理：子进程即便意外加载到这个扩展也不注册任何工具/schema。
	// 主路径是 spawn 时 --no-extensions + 只 -e 声明过的扩展；这条是兜底。
	if (process.env.PI_SUBAGENT_CHILD === "1") return;

	const dir = agentsDir();
	const loaded = loadAgentRoster(dir);
	const tasks = new Map<string, TaskRuntime>();
	const order: string[] = [];
	const queue: string[] = [];
	const injector = new Injector(pi);
	/** 本扩展实例内已入队注入（尚未回执）的任务 id：turn_end / recover 的快速路径；跨实例靠 delivery.claim */
	const injectionQueuedTaskIds = new Set<string>();

	/** 取得持久化投递权；token 是成功后删 claim 的凭据。没抢到就不许 queue。 */
	function claimInjection(rt: TaskRuntime, attempt: number): string | undefined {
		const result = claimDelivery(taskPaths(rt.dir), rt.meta.taskId, attempt, INSTANCE_ID);
		if (!result.claimed || !result.token) return undefined;
		injectionQueuedTaskIds.add(rt.meta.taskId);
		return result.token;
	}

	function releaseInjection(rt: TaskRuntime, token: string): void {
		releaseDeliveryClaim(taskPaths(rt.dir), token);
		injectionQueuedTaskIds.delete(rt.meta.taskId);
	}

	let running = 0;
	/** 只读任务落到纯文本闸时，每个扩展实例只提示一次；避免每次派发都刷屏。 */
	let textOnlyNoticeShown = false;
	let scope: SessionScope | undefined;
	/** 已登记到产物账本的 base（`<repo>/.git/subagents`）：会话可跳仓派活，每个 base 各登记一次 */
	const registeredBases = new Set<string>();
	let shuttingDown = false;

	// ── widget ─────────────────────────────────────────────────────
	let widgetUi: ExtensionContext["ui"] | undefined;
	let widgetPaint: Paint | undefined;
	/** 右侧状态文本已推过（rows 非空时）；推空需幂等判断 */
	let pushedRight = false;
	/** 上次重画时的内容签名，相同就不重画 */
	let lastSignature = "";
	/** 浮层用的单调版本号：persist/note/流式增量都自增，浮层只比它决定要不要重画 */
	let watchRev = 0;
	const bumpWatch = (): void => {
		watchRev += 1;
	};

	const rosterText =
		loaded.specs.length > 0
			? loaded.specs
					.map((s) => {
						// 默认模型就是「不传 model」时真正跑的那个：写出来，调用方才知道自己在覆盖什么、要付多少
						let run = "parent's model";
						if (s.model) {
							run = s.model;
							if (s.thinking) run = `${run} ${s.thinking}`;
						}
						let suffix = "";
						if (s.source === "local") suffix = " [local override]";
						return `- \`${s.name}\` (${run}): ${s.description || "(no description)"}${suffix}`;
					})
					.join("\n")
			: "(no agent definitions loaded — contract.ts §10 failed to parse)";
	const issueText =
		loaded.issues.length > 0
			? `\n\nUnusable agent definitions:\n${loaded.issues.map((i) => `- ${i.name}: ${i.message}`).join("\n")}`
			: "";

	// ── 会话作用域 ────────────────────────────────────────────────

	function ensureScope(ctx: ExtensionContext): SessionScope {
		const freshFile = sessionFileOf(ctx);
		let hostId: string | undefined;
		try {
			const id = ctx.sessionManager?.getSessionId?.();
			if (typeof id === "string" && /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(id)) hostId = id;
		} catch { /* legacy host */ }
		if (scope?.sessionFile || (scope && !freshFile)) return scope;
		const fileId = sessionIdFromFile(freshFile);
		const parentSid = hostId ?? fileId ?? `local-${process.pid}`;
		const base = gitSubagentsBase(ctx.cwd) ?? scope?.base ?? join(dirname(agentsDir()), "subagents");
		const legacyRoot = fileId && fileId !== parentSid ? join(base, fileId) : undefined;
		scope = { base, root: join(base, parentSid), legacyRoot, parentSid, sessionFile: freshFile };
		return scope;
	}

	function scopeRoots(current: SessionScope): string[] {
		return [...new Set([...indexRoots(current.root), ...(current.legacyRoot ? indexRoots(current.legacyRoot) : [])])];
	}

	function registerBaseOnce(base: string, current: SessionScope): void {
		if (!current.sessionFile || registeredBases.has(base)) return;
		registeredBases.add(base);
		void registerArtifacts({
			root: base,
			sessionId: current.parentSid,
			sessionFile: current.sessionFile,
		}).catch(() => {
			// 登记失败要复位，下次 persist 还能再试
			registeredBases.delete(base);
		});
	}

	function registerArtifactOnce(current: SessionScope): void {
		registerBaseOnce(current.base, current);
	}

	// ── 任务对象 ──────────────────────────────────────────────────

	function makeRuntime(meta: TaskMeta, paths: TaskPaths): TaskRuntime {
		// 从磁盘回来的任务要把时间和 token 账补齐，否则状态行只剩“-”和 0；新任务在 start() 里重写 startedAt
		const started = meta.startedAt ? Date.parse(meta.startedAt) : 0;
		const ended = meta.endedAt ? Date.parse(meta.endedAt) : 0;
		return {
			meta,
			dir: paths.dir,
			startedAt: Number.isFinite(started) ? started : 0,
			endedAt: ended > 0 && Number.isFinite(ended) ? ended : undefined,
			outTokens: meta.outTokens ?? 0,
			ctxTokens: meta.ctxTokens ?? 0,
			stderrTail: "",
			transcript: [],
			closing: false,
		};
	}

	/** 本进程见过的全部任务根：会话根 + 活任务的 meta.root + 各账本里的 root 字段（收账时按这份名单判断谁空了） */
	function knownRootsOf(root: string): string[] {
		const roots = new Set<string>([root]);
		for (const rt of tasks.values()) if (rt.meta.root) roots.add(rt.meta.root);
		for (const r of indexRoots(root)) {
			roots.add(r);
			for (const e of readIndex(r)) if (e.root) roots.add(e.root);
		}
		return [...roots];
	}

	function persist(rt: TaskRuntime): void {
		try {
			writeMeta(taskPaths(rt.dir), rt.meta);
			if (scope) {
				// 一个任务根一本账：任务目录跟被派活仓库走，索引也只能落在各自的根里；
				// 空根删账本 + 收空壳由 writeIndexGrouped 一并处理（零任务派发不留空目录）
				writeIndexGrouped(
					scope.root,
					order.map((id) => tasks.get(id)?.meta).filter((m): m is TaskMeta => Boolean(m)),
					knownRootsOf(scope.root),
				);
			}
		} catch {
			/* 落盘失败不该拖死任务 */
		}
		bumpWatch();
		emitBusy();
	}

	function logLine(rt: TaskRuntime, file: "stdout" | "stderr", text: string): void {
		// pi 预指定 session id 时必醒一句 “No project session found with id …; creating a new session”
		// 属于预期行为，写进日志只会淹没真错误
		if (file === "stderr" && isNoiseStderr(text)) return;
		const entry = sinkFor(rt);
		const body = text.length > LOG_LINE_MAX ? `${text.slice(0, LOG_LINE_MAX)}…[${text.length} chars]` : text;
		(file === "stdout" ? entry.out : entry.err).push(body);
	}

	/** 每个任务的上次落盘时刻，配合 META_WRITE_MS 做写节流 */
	const lastMetaWrite = new Map<string, number>();

	/** 每个任务一对日志攒写器：stdout 是 token 级事件流，逐行同步落盘会把主进程写死 */
	const sinks = new Map<string, { out: LogSink; err: LogSink }>();

	function sinkFor(rt: TaskRuntime): { out: LogSink; err: LogSink } {
		const existing = sinks.get(rt.meta.taskId);
		if (existing) return existing;
		const paths = taskPaths(rt.dir);
		const entry = {
			out: createLogSink({
				write: (chunk) => appendTailBounded(paths.stdoutLog, chunk, { max: LOG_MAX_BYTES, keep: LOG_KEEP_BYTES }),
			}),
			err: createLogSink({
				write: (chunk) => appendTailBounded(paths.stderrLog, chunk, { max: LOG_MAX_BYTES, keep: LOG_KEEP_BYTES }),
			}),
		};
		sinks.set(rt.meta.taskId, entry);
		return entry;
	}

	/** 把某个（或缺省的全体）任务攒着的日志写出去 */
	function flushLogs(taskId?: string): void {
		if (taskId) {
			const entry = sinks.get(taskId);
			entry?.out.flush();
			entry?.err.flush();
			return;
		}
		for (const entry of sinks.values()) {
			entry.out.flush();
			entry.err.flush();
		}
	}

	/** 从工具参数里抽一行摘要，让浮层能看出「这一调用到底在做什么」 */
	function toolArgBrief(args: unknown): string {
		if (!args || typeof args !== "object") return "";
		const a = args as Record<string, unknown>;
		const oneLine = (v: unknown): string =>
			typeof v === "string" ? v.replace(/\s+/g, " ").trim() : "";
		// 按工具的「习惯字段」排队：先命令/路径，再搜索式字段，最后正文类
		const keys = [
			"command",
			"cmd",
			"path",
			"file_path",
			"filePath",
			"pattern",
			"query",
			"goal",
			"prompt",
			"brief",
			"url",
			"content",
			"text",
		];
		for (const k of keys) {
			const s = oneLine(a[k]);
			if (s) return s.length > 110 ? `${s.slice(0, 109)}…` : s;
		}
		return "";
	}

	function note(rt: TaskRuntime, line: string): void {
		rt.transcript.push(line);
		if (rt.transcript.length > 4000) rt.transcript.splice(0, rt.transcript.length - 4000);
		bumpWatch();
	}

	// ── 派发与调度 ────────────────────────────────────────────────

	function pump(): void {
		while (!shuttingDown && running < MAX_RUNNING && queue.length > 0) {
			const taskId = queue.shift();
			if (!taskId) break;
			const rt = tasks.get(taskId);
			if (!rt || TERMINAL_STATES.has(rt.meta.state)) continue;
			running += 1;
			void start(rt);
		}
	}

	async function start(rt: TaskRuntime): Promise<void> {
		rt.startedAt = Date.now();
		rt.meta.startedAt = new Date().toISOString();
		rt.meta.state = "starting";
		await startCore(rt);
	}

	/** 崩溃重跑是同一任务同一 attempt：不重置开始时间（总时长含重跑），只重置催缴判据；
	 * 定时器在 startCore 里按绝对截止点（startedAt + timeoutOf）的剩余预算重上，重跑不重置整份 timeout */
	async function restart(rt: TaskRuntime): Promise<void> {
		await startCore(rt);
	}

	/** 模型回退 notify 已弹过（每任务一次性，仅内存不进持久化 meta；扩展重载后不重弹） */
	const fallbackNoticeShown = new Map<string, boolean>();

	async function startCore(rt: TaskRuntime): Promise<void> {
		rt.sawReport = false;
		rt.readyOk = false;
		rt.emptyTurns = 0;
		rt.turnHadTool = false;
		persist(rt);

		const base = specOf(rt);
		if (!base) {
			finish(rt, "fail", `agent "${rt.meta.spec.agent}" is no longer defined (it left agents/ and contract.ts §10)`);
			return;
		}
		if (base.worktree) rt.meta.spec.worktree = true; // 兼容恢复旧的自定义写代理任务
		// worker 先在仓库里拉一棵 worktree（异步跑 git，不冻 UI）
		if (rt.meta.spec.worktree && !rt.meta.worktree) {
			try {
				const info = await createWorktree({
					repoCwd: rt.meta.spec.cwd,
					taskDir: rt.dir,
					parentSid: scope?.parentSid ?? "unknown",
					taskId: rt.meta.taskId,
				});
				rt.meta.worktree = info.worktree;
				rt.meta.branch = info.branch;
				rt.meta.base = info.base;
				rt.meta.repo = info.repo;
				rt.meta.seedTree = info.seedTree;
				rt.meta.seedBytes = info.seedBytes;
				rt.meta.spec.cwd = info.worktree;
				persist(rt);
			} catch (err) {
				finish(rt, "fail", `worktree setup failed: ${err instanceof Error ? err.message : String(err)}`);
				return;
			}
		}
		if (rt.closing) return;

		let handle: ChildHandle;
		const warnings: string[] = [];
		try {
			if (base.worktree && rt.meta.worktree && rt.meta.repo) {
				const pointer = await validateWorktreeGitPointer(rt.meta.worktree, rt.meta.repo, rt.meta.branch);
				if (!pointer.ok) throw new Error(`cannot start child in an unverified worktree: ${pointer.reason}`);
			}
			const spec = withChildTools(base);
			// 第 2 次崩溃重跑换父会话模型；父模型不可得就退回 agent 声明值
			const forcedModel = rt.retryModelOverride === "parent" ? parentModelArgOf(rt) : undefined;
			const parentCtx = ctxOf(rt);
			const resolved = resolveModel(parentCtx, spec, rt.meta.spec.thinking);
			// 崩溃重跑的父模型覆盖必须真的进 argv：resolveModel 已不再接受任务级 model，覆盖在这里合并
			const modelArg = forcedModel ?? resolved.modelArg;
			rt.meta.model = modelArg;
			rt.meta.thinking = resolved.thinkingArg;
			// 模型回退提示：崩溃重跑切父模型、或 agent 声明模型不可用回退父模型——只走这一行 UI warning；
			// 模型回退信息不进 rt.meta.warnings（本地 warnings 数组只承载 buildChildArgs 的 extension/skill warning）；
			// env 静音开关在这里读（SUBAGENT_QUIET_MODEL_FALLBACK=1）：只压 popup，retryAfterCrash 的 logLine/note（日志与 <fallback> 段）不受影响；
			// 一次性标记在闭包内存里（不落 meta）；拿不到 ui 就静默、不阻断派发
			const fallbackNotice = modelFallbackNotice({
				agent: spec.name,
				taskId: rt.meta.taskId,
				modelArg,
				fallbacks: rt.meta.fallbacks ?? 0,
				forcedModelApplied: forcedModel !== undefined,
				specFallback: resolved.fallback,
			});
			if (fallbackNotice && process.env.SUBAGENT_QUIET_MODEL_FALLBACK !== "1" && !fallbackNoticeShown.get(rt.meta.taskId)) {
				fallbackNoticeShown.set(rt.meta.taskId, true);
				// 这里是异步重跑路径，ctx 可能已经 stale：读不到 ui 就静默（同函数注释「拿不到 ui 就静默」）。
				(lateCtxRead((hostCtx) => hostCtx.ui) ?? widgetUi)?.notify?.(fallbackNotice, "warning");
			}

			const paths = taskPaths(rt.dir);
			ensureDir(paths.sessions);
			const args = buildChildArgs({
				spec,
				modelArg,
				thinkingArg: resolved.thinkingArg,
				// 重跑另起新会话：同一 session id 会让 Pi 恢复上一轮上下文，与「纯重跑」的设计相反
				sessionId: (rt.meta.fallbacks ?? 0) > 0 ? `${rt.meta.taskId}-f${rt.meta.fallbacks}` : rt.meta.taskId,
				sessionDir: paths.sessions,
				piSkills: parsePiSkills(parentCtx.getSystemPrompt?.() ?? ""),
				warnings,
			});
			rt.meta.warnings = [...warnings];
			// 网络策略（可选，默认 inherit 不开闸门）：allow/proxy 时写 <taskDir>/net/policy.json 快照、
			// 收敛代理变量并把闸门挂进 NODE_OPTIONS。配置坏了就失败关闭：派发直接失败并报出原因，
			// 而不是静默退回直连（用户以为开着闸门、实际全通，比报错糟得多）。
			const netPolicy = resolveNetSpawn({ taskDir: rt.dir });
			if (netPolicy.mode === "error") {
				finish(rt, "fail", netPolicy.error);
				return;
			}
			const childEnv = convergedEnv(rt);
			applyNetEnvPatch(childEnv, netPolicy);
			// 子侧 deadline 门：与 SUBAGENT_DEADLINE 同一绝对时刻（与硬定时器同源同锚），落一份到
			// <taskDir>/deadline.txt——子侧 tool_call 钩子每次重读；父侧在上游自动重试延长墙钟后
			// （auto_retry_end 分支）覆写它。写失败不致命：子侧读不到/解析失败回落 env 值。
			try {
				writeFileSync(join(rt.dir, "deadline.txt"), new Date(rt.startedAt + timeoutOf(rt)).toISOString(), "utf8");
			} catch {
				/* 写失败不致命：子侧读不到/解析失败回落 SUBAGENT_DEADLINE env 值 */
			}
			handle = await spawnChild({
				verifyAcl: true,
				cli: piCliPath(),
				args,
				cwd: rt.meta.spec.cwd,
				repo: rt.meta.repo,
				// 子代理侧扩展靠这几个变量定位任务目录、schema 与沙箱边界
				env: {
					...childEnv,
					SUBAGENT_TASK_DIR: rt.dir,
					[SUBAGENT_ENV_KEY]: spec.name,
					SUBAGENT_WORKTREE: rt.meta.worktree,
					// 必须写在 convergedEnv 之后：父侧会过滤所有 /^SUBAGENT_/i 继承键，子侧沙箱只认这个 env 名
					SUBAGENT_SHELL: spec.shell ?? "write",
					// 绝对收尾截止时刻（ISO，与子侧同时钟）：子侧 tool_call 门比对它，过期后只放行 `report`。
					// 与硬超时同源（startedAt + timeoutOf）；子侧缺失 / 解析失败 = 门不生效、一律放行。
					SUBAGENT_DEADLINE: new Date(rt.startedAt + timeoutOf(rt)).toISOString(),
					// 转发 ask_parent 的等待上限：该键被上面 convergedEnv 的 ^SUBAGENT_ 过滤器清掉，
					// 子进程永远继承不到——不在此显式转发，旋钮在子侧永远失效。父侧未设则键不传，子侧回退默认 150s。
					...(process.env.SUBAGENT_ASK_TIMEOUT_MS !== undefined && { SUBAGENT_ASK_TIMEOUT_MS: process.env.SUBAGENT_ASK_TIMEOUT_MS }),
				},
			});
		} catch (err) {
			finish(rt, "fail", err instanceof Error ? err.message : String(err));
			return;
		}

		if (rt.closing) {
			await handle.close();
			return;
		}
		handles.set(rt.meta.taskId, handle);
		rt.meta.pid = handle.pid;
		rt.meta.isolation = handle.isolation;
		rt.meta.isolationReason = handle.isolationReason;
		if (handle.isolationReason) note(rt, `[isolation] ${handle.isolation}: ${handle.isolationReason}`);
		persist(rt);
		// deps-guard：spawn 时守卫报告已写进 <taskDir>/paths.log 首行；卷类型不支持 ACL 时每个父会话只提示一次。
		// 该提示是运维信息，走 UI 通道而不注入会话上下文（防御边界不裸给模型）；拿不到 ui 就静默不提示，也不占去重名额。
		const guardUi = lateCtxRead((hostCtx) => hostCtx.ui) ?? widgetUi;
		const guardNotice = guardUi ? guardNoticeOf(rt) : undefined;
		if (guardNotice) guardUi?.notify?.(guardNotice, "warning");
		if ((handle.isolation === "text-only" || handle.isolation === "command-guard") && !textOnlyNoticeShown) {
			textOnlyNoticeShown = true;
			guardUi?.notify?.("当前任务使用内置命令和路径检查，ACL 隔离未生效。", "warning");
		}
		// 依赖树快照差异（沙箱三章 B）：同样是运维信息，走 UI 不进会话上下文
		const depsNotice = guardUi ? depsChangeNoticeOf(rt) : undefined;
		if (depsNotice) guardUi?.notify?.(depsNotice, "warning");
		// 属主登记：先清掉上一轮留下的留言，再写本实例身份（revive 走的也是这个入口）
		clearInterruptionMarks(rt.dir);
		writeOwnerLock(rt.dir, INSTANCE_ID, handle.pid);
		// 杀树时的 PID 归属复验锚点：startedAt（任务启动时刻，ms）随句柄透传给 killTree——pid 若已被新进程复用
		//（出生时间晚于锚点 120s），killTreeByPid 拒杀。startedAt 缺失（0）不锚定：保持旧行为照杀，守卫不误伤。
		handle.ownerStartedAtMs = rt.startedAt > 0 ? rt.startedAt : undefined;

		handle.on("line", (line: string) => logLine(rt, "stdout", line));
		handle.on("stderr", (chunk: string) => {
			rt.stderrTail = (rt.stderrTail + chunk).slice(-4000);
			logLine(rt, "stderr", chunk.replace(/\s+$/, ""));
		});
		handle.on("event", (event: Record<string, unknown>) => {
			// 上一轮进程的迟到事件不能写进这一轮：cancel 后立刻 resume 时，旧进程的
			// 退出与残余事件会比新进程先到，凭 rt 判断分不清是谁的。
			if (handles.get(rt.meta.taskId) !== handle) return;
			const type = event.type;
			if (type === "message_end") {
				// 只收完整消息：流式半句不上屏（用户要的是消息级刷新，不是逐字刷）
				const message = event.message as
					| { role?: string; content?: unknown; stopReason?: string; errorMessage?: string }
					| undefined;
				if (message?.role === "assistant") {
					const text = extractText(message.content);
					if (text.length > 0) note(rt, text);
					// 上游报错（API 闲置超时等）结束的本回合不算空回合：不计数、不清零（decideEmptyTurns 的 hadError 支）
					if (message.stopReason === "error") rt.turnHadError = true;
				}
			} else if (type === "auto_retry_start") {
				// 上游自动重试开始：墙钟暂停起算（嵌套/连续重试只记第一次起点，不重复累加）
				rt.retrySince = rt.retrySince ?? Date.now();
				// 上游报错撞进收尾窗口：重挂一个完整窗口（内存独立配额 2 次，不落盘；不碰 meta.finalResets——那是「report 被拒」的配额）
				if (rt.meta.state === "final" && (rt.finalRetryResets ?? 0) < 2) {
					rt.finalRetryResets = (rt.finalRetryResets ?? 0) + 1;
					if (rt.finalTimer) clearTimeout(rt.finalTimer);
					armFinalWindow(rt, finalGraceMs(rt.meta.spec.agent));
					note(rt, `[final] upstream retry — closing window re-armed (${rt.finalRetryResets}/2)`);
				}
			} else if (type === "auto_retry_end") {
				// 上游自动重试结束：累计暂停时长，父侧重挂定时器、子侧覆写 deadline.txt（两边墙钟一起后移）
				if (rt.retrySince !== undefined) {
					rt.pausedMs = (rt.pausedMs ?? 0) + Math.max(0, Date.now() - rt.retrySince);
					rt.retrySince = undefined;
					try {
						writeFileSync(
							join(rt.dir, "deadline.txt"),
							new Date(deadlineAt(rt.startedAt, timeoutOf(rt), rt.pausedMs)).toISOString(),
							"utf8",
						);
					} catch {
						/* 子侧文件写不进不致命：子侧门回落 SUBAGENT_DEADLINE env 值 */
					}
					armTimers(rt);
				}
				// 重试成功：本回合的上游报错不算数（报错回合的空回合判定跟着消失）
				if (event.success === true) rt.turnHadError = undefined;
			} else if (type === "tool_execution_start") {
				// 任何工具调用都算「本回合动过手」：空回合计数清零（settled 里的空回合判定）
				rt.turnHadTool = true;
				const name = typeof event.toolName === "string" ? event.toolName : "?";
				const brief = toolArgBrief(event.args);
				note(rt, brief ? `[tool] ${name} ${brief}` : `[tool] ${name}`);
				// report 开始调用不代表验收通过；currentTool 已能展示提交中的状态。
				if (name === "ask_parent") void handleAskParent(rt);
			} else if (type === "tool_execution_end") {
				const name = typeof event.toolName === "string" ? event.toolName : "";
				if (name === "ask_parent") clearAsking(rt);
				if (name === "report") {
					// 以验收后落盘为准；原生参数校验失败、业务拒收都不能关闭催交。
					settleReportPayload(taskPaths(rt.dir));
					rt.sawReport = existsSync(taskPaths(rt.dir).reportJson);
					if (rt.sawReport) markReporting(rt);
					else if (event.isError === true && rt.meta.state === "final" && canResetFinal(rt.meta)) {
						resetFinalWindow(rt);
					}
				}
			}
			rt.outTokens = (rt.tokenBase ?? 0) + handle.outTokens;
			rt.ctxTokens = handle.ctxTokens;
			rt.currentTool = handle.currentTool;
			rt.currentToolDetail = handle.currentToolDetail;
		});
		handle.on("settled", () => {
			// 一轮结束：交过报告就收工；没交就按预算催缴，催不动才判失败（plan §7）
			if (rt.closing) return;
			const paths = taskPaths(rt.dir);
			settleReportPayload(paths);
			const hasReport = existsSync(paths.reportJson);
			if (hasReport) {
				markReporting(rt);
				finish(rt, "done");
				return;
			}
			// 连续「无工具调用且未交 report」回合到 MAX_EMPTY_TURNS → 不继续 NUDGE_PROMPT，直接转收尾期强制交卷
			// （t6-d537 实测：12 个只有 thinking 的回合烧掉 ~580s 后撞超时、零交付）；计数只在内存（rt.emptyTurns），重启不计
			const empty = decideEmptyTurns({
				emptyTurns: rt.emptyTurns ?? 0,
				hadToolCall: rt.turnHadTool === true,
				hadError: rt.turnHadError === true,
				sawReport: rt.sawReport === true,
				state: rt.meta.state,
				closing: rt.closing,
			});
			rt.emptyTurns = empty.emptyTurns;
			rt.turnHadTool = false;
			rt.turnHadError = false;
			if (empty.action === "enter-final") {
				enterFinal(rt, "two consecutive idle turns");
				return;
			}
			const decision = decideSettle({ state: rt.meta.state, sawReport: rt.sawReport === true, nudges: rt.meta.nudges });
			if (decision.action === "nudge") {
				rt.meta.nudges += 1;
				if (rt.meta.state === "final") persist(rt); // 催交次数仍落盘，但不能退出收尾期。
				else setState(rt, "nudging");
				note(rt, `[nudge] escalation ${rt.meta.nudges}`);
				void handle.prompt(NUDGE_PROMPT).then((disposition) => {
					if (rt.closing) return;
					if (disposition === "handled") return finish(rt, "fail", "nudge was blocked by an extension and never reached the subagent");
					if (rt.meta.state === "nudging") setState(rt, "running");
				});
				return;
			}
			if (decision.action === "fail") {
				const suffix = rt.meta.fallbacks === 1 ? "" : "ies";
				const retried =
					(rt.meta.fallbacks ?? 0) > 0
						? ` (after ${rt.meta.fallbacks} crash retry${suffix})`
						: "";
				finish(rt, "fail", `${decision.reason}${retried}`);
			}
		});
		handle.on("exit", (code: number | null) => {
			// 复活会复用同一个 rt 并把 closing 重置为 false，所以不能只看 closing：
			// 认 handle，被新一轮取代过就直接丢弃这条讣告。
			if (handles.get(rt.meta.taskId) !== handle) return;
			if (rt.closing) return;
			// 崩溃（非 0、非超时、通信正常且有输出）→ 自动重跑，不落 fail；
			// 收尾期（final）关掉重跑：预算已尽，重跑只会白烧 fallback 配额
			if (
				rt.meta.state !== "final" &&
				shouldRetryAfterCrash({
					exitCode: code,
					attempt: rt.meta.attempt,
					fallbacks: rt.meta.fallbacks,
					hasOutput: rt.outTokens > 0 || rt.transcript.length > 0,
					ready: rt.readyOk === true,
				})
			) {
				retryAfterCrash(rt, code);
				return;
			}
			finish(rt, "fail", `child process exited (exit=${code ?? "?"})`);
		});

		// 硬/软定时器统一在 armTimers 里挂（auto_retry_end 的墙钟延长也复用）：
		// 硬定时器到点不再就地 abort，改进入收尾期（final），给子代理留一个 report-only 窗口；
		// 窗口（worker 120s / 其他 90s）内交 report 走 done，过期仍无 report 才 abort 并落 timeout。见 enterFinal。
		// 按绝对截止点（startedAt + timeoutOf + pausedMs）的剩余预算上钟，与注入的 SUBAGENT_DEADLINE /
		// deadline.txt、软催同源同锚：崩溃重跑 startedAt 不重置，重跑越晚剩余越少，绝不重新上整份 timeout
		//（父侧硬截止与子侧截止点不得漂移）。剩余 ≤ 0 时以 0ms 上钟 = 直接进 final 收尾窗口
		// 软催只计一次（rt.softNudged）：重置留在起跑这里，不搬进 armTimers——
		// 否则 auto_retry_end 的重挂会把已催过的软催重开。
		rt.softNudged = false;
		rt.meta.softAt = undefined;
		armTimers(rt);
		const ready = handle.ready;
		if (rt.closing) return;
		rt.meta.state = "running";
		persist(rt);
		// 不等待就绪：RPC 会把 prompt 排队，子进程就绪后自动开跑。
		void ready.then((ok) => {
			rt.readyOk = ok;
			if (!ok) note(rt, "[warn] child did not answer get_state within 20s");
		});

		const first = rt.promptOverride ?? rt.meta.spec.prompt;
		rt.promptOverride = undefined;
		const disposition = await handle.prompt(first);
		if (disposition === "handled") finish(rt, "fail", "prompt was blocked by an extension and never reached the subagent");
		else if (disposition === undefined && !rt.closing) note(rt, "[warn] prompt got no response (the child may have exited)");
	}

	/** 名册优先：内置 agent 没有 md 文件，回读磁盘只会失败；会话中新加的本地 md 仍兜底读一次。 */
	function specOf(rt: TaskRuntime): AgentSpec | undefined {
		return resolveAgentSpec(rt.meta.spec.agent, loaded.specs, dir);
	}

	/** 父会话当前的模型（provider/id）；拿不到就 undefined，由调用方退回 agent 定义 */
	function parentModelArgOf(_rt: TaskRuntime): string | undefined {
		const model = ctxOf(_rt).model as { provider?: string; id?: string } | undefined;
		return model?.provider && model?.id ? `${model.provider}/${model.id}` : undefined;
	}

	function timeoutOf(rt: TaskRuntime): number {
		return specOf(rt)?.timeoutMs ?? 600_000;
	}

	/** 缺省 timeout 的 50% 催一次；agent md 写 off/0 才关，写小数用小数 */
	function softNudgeRatioOf(rt: TaskRuntime): number | undefined {
		return specOf(rt)?.softNudgeRatio;
	}

	/** 预算跨度（父代理看「还剩多少时间」）：`/600.0s`；拿不到 timeout 或已结束就不显示 */
	function budgetSpan(rt: TaskRuntime): string {
		if (!(rt.startedAt > 0) || rt.endedAt) return "";
		const timeoutMs = specOf(rt)?.timeoutMs;
		if (!timeoutMs) return "";
		return `/${formatElapsedMs(timeoutMs)}`;
	}

	/** agent md 关不掉 report/ask_parent：子进程工具面在这里强制补齐 */
	function withChildTools(spec: AgentSpec): AgentSpec {
		const all = CHILD_TOOLS as readonly string[];
		const tools = spec.tools.filter((name) => !all.includes(name));
		const extensions = spec.extensions.filter((name) => name !== CHILD_EXTENSION);
		return { ...spec, tools: [...tools, ...all], extensions: [...extensions, CHILD_EXTENSION] };
	}

	/** 广播“还有几个子代理在跑”：别的扩展（如 todo）据此避免在等待期催收。 */
	function emitBusy(): void {
		let pending = 0;
		for (const rt of tasks.values()) if (!TERMINAL_STATES.has(rt.meta.state)) pending += 1;
		emitChannel(pi, "subagent_busy", { running: pending });
	}

	/** 状态推进（非法转换安静忽略，事件乱序时不应弄坏状态机） */
	function setState(rt: TaskRuntime, next: TaskState): boolean {
		if (rt.meta.state === next) return true;
		if (!canTransition(rt.meta.state, next)) return false;
		rt.meta.state = next;
		persist(rt);
		emitBusy();
		return true;
	}

	// ── report / ask_parent（子代理侧工具） ──────────────────

	function markReporting(rt: TaskRuntime): void {
		if (rt.meta.state === "reporting") return;
		if (setState(rt, "reporting")) note(rt, "[report] subagent report accepted");
	}

	/** 子代理与 ask_parent 同步阻塞，父侧在这里把问题取出来推到主会话 */
	async function handleAskParent(rt: TaskRuntime): Promise<void> {
		const pending = await pickUpQuestion(rt.dir);
		if (!pending || rt.closing || TERMINAL_STATES.has(rt.meta.state)) return;
		if (!setState(rt, "asking")) return;
		rt.meta.pending = pending;
		persist(rt);
		note(rt, `[ask] ${pending.question}`);
		injector.queue(customTypeOf(rt.meta.spec.agent), renderAsking(rt, pending));
	}

	async function pickUpQuestion(taskDir: string): Promise<{ n: number; question: string; at: string } | undefined> {
		const deadline = Date.now() + QUESTION_PICKUP_MS;
		while (Date.now() < deadline) {
			const found = newestQuestion(taskDir);
			if (found) return found;
			await new Promise((done) => setTimeout(done, 100));
		}
		return undefined;
	}

	function newestQuestion(taskDir: string): { n: number; question: string; at: string } | undefined {
		try {
			let best: { n: number; question: string; at: string } | undefined;
			const qa = join(taskDir, "qa");
			const files = [taskDir, ...(existsSync(qa) ? [qa] : [])].flatMap((dir) => readdirSync(dir).map((name) => ({ dir, name })));
			for (const { dir, name } of files) {
				const hit = QUESTION_FILE_RE.exec(name);
				if (!hit) continue;
				const n = Number(hit[1]);
				if (best && n <= best.n) continue;
				const parsed = readJsonFile<{ question?: unknown; at?: unknown }>(join(dir, name));
				if (!parsed || typeof parsed.question !== "string") continue;
				best = {
					n,
					question: parsed.question,
					at: typeof parsed.at === "string" ? parsed.at : new Date().toISOString(),
				};
			}
			return best;
		} catch {
			return undefined;
		}
	}

	function clearAsking(rt: TaskRuntime): void {
		if (rt.meta.state !== "asking") return;
		rt.meta.pending = undefined;
		if (setState(rt, "running")) persist(rt);
	}

	/** 最近一次 dispatch 的 ctx，供 start() 里解析模型 */
	let dispatchCtx: ExtensionContext | undefined;
	/**
	 * 迟到回调用：ctx 作废后读属性会抛（见 lib/safe-read.ts），这里把「读不到」降级成 undefined。
	 * 只在异步收尾路径用；同步的派发路径照旧直接读，不要用它掩盖真正的编程错误。
	 */
	function lateCtxRead<T>(read: (hostCtx: ExtensionContext) => T): T | undefined {
		const hostCtx = dispatchCtx;
		return hostCtx ? safeRead(() => read(hostCtx)) : undefined;
	}
	function ctxOf(_rt: TaskRuntime): ExtensionContext {
		if (!dispatchCtx) throw new Error("no extension context available");
		return dispatchCtx;
	}

	// ── 收尾 ──────────────────────────────────────────────────────

	// 收尾信号：置终态的同一步唤醒等待者，别再叠一层轮询（上游 watch 800ms 一拍，
	// 定时问只会空转）。超时只当兜底，兜的是没走 finish 的落终态路径。
	const settleBus = createSettleBus();
	const signalSettled = (rt: TaskRuntime): void => settleBus.signal(rt.meta.taskId);

	// 在飞的 finalize 登记表：删除任务前等收尾落账结束，避免 persist 把删掉的目录重建出来
	const finalizing = new Map<string, Promise<void>>();
	// 正在被 resume 接手的任务：在此之前已发起的收尾不得再投停止回执（见 finishInjectionIsCurrent）
	const resuming = new Set<string>();

	/**
	 * 收尾窗口兜底 timer：到点仍无 report.json 就 abort 子进程并落 timeout。
	 * enterFinal 与 resetFinalWindow 的 timer 体逐字相同，抽成一个局部函数。
	 */
	function armFinalWindow(rt: TaskRuntime, graceMs: number): void {
		rt.finalUntil = Date.now() + graceMs;
		rt.finalTimer = setTimeout(() => {
			if (rt.closing) return; // 窗口内已交报告（done）或被取消——不强制 timeout
			const paths = taskPaths(rt.dir);
			settleReportPayload(paths);
			if (existsSync(paths.reportJson)) return; // 报告已落盘，留给 settled 路径收 done
			const handle = handles.get(rt.meta.taskId);
			if (handle) handle.abort();
			finish(rt, "timeout", `${Math.round(graceMs / 1000)}s report-only window expired, no report delivered`);
		}, graceMs);
		rt.finalTimer.unref?.();
	}

	/**
	 * 父侧墙钟上钟（startCore 与 auto_retry_end 共用）：
	 * - 硬定时器：绝对截止点 deadlineAt(startedAt, timeout, pausedMs) 的剩余预算；到点进收尾期（enterFinal）
	 * - 软墙钟：timeout×ratio 的剩余预算（pausedMs 同样后移催点）；到点催一次收尾（不占 meta.nudges）
	 * 复活复用同一个 rt，所以每次上钟都按剩余预算重挂并清掉上一轮的软定时器；
	 * 软催是否重开由调用方管（startCore 重置 rt.softNudged，auto_retry_end 不重置——已催过的软催不再重开）。
	 */
	function armTimers(rt: TaskRuntime): void {
		const timeoutMs = timeoutOf(rt);
		const pausedMs = rt.pausedMs ?? 0;
		const hardMs = Math.max(0, deadlineAt(rt.startedAt, timeoutMs, pausedMs) - Date.now());
		// 必须先清上一颗：auto_retry_end 延长墙钟时旧定时器还挂在旧截止点上，
		// 不清它就会在原截止点先 fire 一次 enterFinal，把刚延出来的暂停时长又吃回去。
		if (rt.timer) clearTimeout(rt.timer);
		rt.timer = setTimeout(() => {
			enterFinal(rt);
		}, hardMs);
		rt.timer.unref?.();

		if (rt.softTimer) clearTimeout(rt.softTimer);
		const softRatio = softNudgeRatioOf(rt);
		if (softRatio !== undefined) {
			const softMs = Math.max(0, deadlineAt(rt.startedAt, Math.round(timeoutMs * softRatio), pausedMs) - Date.now());
			rt.softTimer = setTimeout(() => {
				const elapsed = elapsedOf(rt.startedAt, rt.pausedMs ?? 0, Date.now());
				if (!decideSoftNudge({ elapsedMs: elapsed, timeoutMs: timeoutOf(rt), sawReport: rt.sawReport === true, closing: rt.closing, softNudged: rt.softNudged, ratio: softRatio })) return;
				rt.softNudged = true;
				rt.meta.softAt = new Date().toISOString();
				persist(rt);
				note(rt, `[nudge] soft deadline ${Math.round(softRatio * 100)}% — wrap up`);
				void handles.get(rt.meta.taskId)?.prompt(SOFT_NUDGE_PROMPT);
			}, softMs);
			rt.softTimer.unref?.();
		}
	}

	/**
	 * 进入收尾期：预算到点，不 abort、不关 stdin——把任务转 `final`，给子代理一个 report-only 窗口。
	 * 子侧 tool_call 门在 SUBAGENT_DEADLINE 过后只放行 `report`；窗口（worker 120s / 其他 90s）内
	 * 子代理交 report 就走 settled → done。这里刻意不碰 handle：收尾期子代理还有交报告的余地，不能像旧逻辑那样一超时就杀掉。
	 */
	function enterFinal(rt: TaskRuntime, why = "budget spent"): void {
		if (rt.closing) return;
		// 终态（或已是 final）没有到 final 的出边，setState 返回 false，安静返回
		if (!setState(rt, "final")) return;
		note(rt, `[final] ${why} — report-only window opened`);
		// 真发一句话：只靠 tool_call 拒绝不够——模型会把“工具被拦”当成抽风，继续埋头干活直到窗口烧完。
		// 与软催同一条通道（handle.prompt），失败安静（子进程可能已退，note 已记账）。
		const handle = handles.get(rt.meta.taskId);
		void handle?.prompt(finalWindowPrompt(rt.meta.spec.agent));
		const graceMs = finalGraceMs(rt.meta.spec.agent);
		if (rt.finalTimer) clearTimeout(rt.finalTimer);
		armFinalWindow(rt, graceMs);
	}

	/**
	 * 重置收尾窗口：子代理的 report 被拒（validateReport 落 isError），残余时间不够重发——
	 * finalResets 记一次账，重新发一个完整窗口（同 enterFinal 的兜底 timer 语义）。
	 * 状态已是 final，不走状态机（没有 final→final 的出边），只换 timer、记 note。
	 */
	function resetFinalWindow(rt: TaskRuntime): void {
		if (rt.closing) return;
		rt.meta.finalResets = (rt.meta.finalResets ?? 0) + 1;
		persist(rt); // finalResets 进 meta.json，复活后不白捡配额
		note(rt, `[final] report rejected — window reset ${rt.meta.finalResets}/${MAX_FINAL_RESETS}, full window reopened`);
		const graceMs = finalGraceMs(rt.meta.spec.agent);
		if (rt.finalTimer) clearTimeout(rt.finalTimer);
		armFinalWindow(rt, graceMs);
	}

	function settleReportPayload(paths: TaskPaths): void {
		settleReportArtifacts(paths);
	}

	function finish(rt: TaskRuntime, state: TaskState, reason?: string, opts?: { silent?: boolean }): Promise<void> {
		if (rt.closing) return Promise.resolve();
		rt.closing = true;
		if (rt.timer) clearTimeout(rt.timer);
		if (rt.softTimer) clearTimeout(rt.softTimer);
		if (rt.finalTimer) clearTimeout(rt.finalTimer);
		rt.endedAt = Date.now();
		rt.meta.state = state;
		rt.meta.endedAt = new Date().toISOString();
		emitBusy();
		signalSettled(rt);
		if (reason) rt.meta.reason = reason;
		if (state === "done" || state === "fail") {
			// 网络闸门的拒绝记录：运维信息，走 UI 通道，不进会话上下文（与 deps/guard 提示同一规矩）
			const netNotice = netDenialNotice(join(rt.dir, "net", "denials.jsonl"));
			if (netNotice) widgetUi?.notify?.(netNotice, "warning");
		}
		if (state === "done") rt.meta.crashStreak = 0; // 交付成功就把崩溃账抹平
		// delivered 不再乐观置位：真正注入送出后才落盘（finalize / turn_end / recover 的回执）
		// token 账落盘：重启后从磁盘恢复的终结任务也能显示真实数字
		rt.meta.outTokens = rt.outTokens;
		rt.meta.ctxTokens = rt.ctxTokens;

		const elapsed = Math.max(0, (rt.endedAt ?? Date.now()) - (rt.startedAt || rt.endedAt || Date.now()));
		const paths = taskPaths(rt.dir);
		// 正常收尾：属主不再对这个任务负责，删掉登记
		// （留着会被下次启动判成「属主没清场就没了」，把正常完成误报成打断）
		clearOwnerLock(rt.dir);

		flushLogs(rt.meta.taskId); // 先把攒着的日志落盘，否则最后几秒的事件会丢
		refreshWidget(undefined, true); // 终态不上状态行：立即清空右侧文本
		// 收尾的 git 与注入全部放异步：导出补丁要跑 git（~0.2s），同步会把 TUI 卡一下。
		// .catch 兜底：既有调用点不 await，返回值被忽略时不能冒出 unhandled rejection
		const taskId = rt.meta.taskId;
		const done = finalize(rt, state, elapsed, paths, opts).catch(() => {}).finally(() => {
			if (finalizing.get(taskId) === done) finalizing.delete(taskId);
		});
		finalizing.set(taskId, done);
		return done;
	}

	/**
	 * 崩溃重跑：同一 attempt 内重新 spawn，不落 fail。
	 * 第 1 次沿用原模型，第 2 次换父会话模型；预算耗尽后正常走 fail。
	 */
	function retryAfterCrash(rt: TaskRuntime, code: number | null): void {
		const n = (rt.meta.fallbacks ?? 0) + 1;
		const mode = fallbackModeOf(n);
		rt.meta.fallbacks = n;
		rt.meta.exitCodes = [...(rt.meta.exitCodes ?? []), code ?? -1];
		rt.retryModelOverride = mode === "parent-model" ? "parent" : undefined;
		rt.promptOverride = `${rt.meta.spec.prompt}${fallbackPromptSuffix(n, code, mode)}`;
		rt.tokenBase = (rt.tokenBase ?? 0) + rt.outTokens;
		rt.meta.state = "running";
		logLine(rt, "stderr", fallbackSeparatorLine(n, code, mode));
		note(
			rt,
			`[fallback] #${n} exit=${code ?? "?"} → retrying with ${mode === "parent-model" ? "parent model" : "same model"}`,
		);
		handles.delete(rt.meta.taskId);
		if (rt.timer) clearTimeout(rt.timer);
		if (rt.softTimer) clearTimeout(rt.softTimer);
		// 旧定时器就此作废：重跑时 startCore 按绝对截止点剩余预算重新上钟，绝不重新上整份 timeout
		persist(rt);
		emitBusy();
		void restart(rt).catch((err) => {
			finish(rt, "fail", `crash retry failed: ${err instanceof Error ? err.message : String(err)}`);
		});
	}

	async function finalize(
		rt: TaskRuntime,
		state: TaskState,
		elapsed: number,
		paths: TaskPaths,
		opts?: { silent?: boolean },
	): Promise<void> {
		// 快照必须在这里（第一个 await 之前）取：复活会就地改写同一个 rt 的 attempt / reason，
		// 跨代之后这条回执就不再描述它自己那一轮，投出去只会误导调用方
		const attemptAtFinish = rt.meta.attempt;
		// 先杀子进程：abort 关 stdin → 等 exit 宽限 → 杀树。顺序放在导出/写产物之前，
		// 否则 exportPatch 导出期间子进程还活着，既慢又跟 git 抢句柄；await 保证
		// finalize 完成时进程已死。silent（subagent_ops(op:"drop") 的内置终止）只落账，跳过三件白活
		const handle = handles.get(rt.meta.taskId);
		handles.delete(rt.meta.taskId);
		try {
			if (handle) {
				if (state === "aborted" || state === "timeout") handle.abort();
				await handle.close(state === "done" ? 3_000 : 1_000);
			}
			if (opts?.silent) {
				// 静默收尾只落账；槽位释放在 finally，收尾中途抛错也不会漏掉
				persist(rt);
				return;
			}

			// worker 可以改 worktree 里的 .git 文件；父侧在跑任何 git 之前先校验指针，
			// 否则 export/commit 可能被引到别的 gitdir/分支。失败只跳过 git 产物并留 warning。
			let worktreeGitOk = true;
			if (rt.meta.worktree && rt.meta.repo) {
				const pointer = await validateWorktreeGitPointer(rt.meta.worktree, rt.meta.repo, rt.meta.branch);
				if (!pointer.ok) {
					worktreeGitOk = false;
					rt.meta.warnings = [...(rt.meta.warnings ?? []), `worktree .git pointer rejected: ${pointer.reason ?? "unknown"}`];
				}
			}
			if (worktreeGitOk && rt.meta.worktree) {
				try {
					const ignored = await ignoredFiles(rt.meta.worktree);
					if (ignored.length > 0) {
						writeFileSync(join(rt.dir, "ignored.txt"), `${ignored.join("\n")}\n`, "utf8");
						rt.meta.warnings = [
							...(rt.meta.warnings ?? []),
							`ignored files not included in patch: ${ignored.length} (see ignored.txt)`,
						];
					}
				} catch {
					/* 清单失败不阻断收尾；add -A 本来也不会收 ignored */
				}
			}
			let patch: { patchFile: string; patchBytes: number } | undefined;
			if (worktreeGitOk && rt.meta.worktree) {
				try {
					patch = await exportPatch(rt.meta.worktree, rt.dir, rt.meta.seedTree);
				} catch {
					/* 导出失败不该拖死收尾 */
				}
			}
			// 只 done 自动提交：非 done（fail/timeout/aborted）的空提交只是分支噪音，读日志会误以为有产出（t3-d5c0 教训）
			// 第 1 条④：done 一进终态就摘 worktree（reclaimWorktree 不带 --force，commitWorktree 的 add -A 已把非忽略产出全提交进分支，
			// 工作区干净 → 摘除自带安全网；commit 失败时残留会拒绝摘除，正好留档）。分支保留作「待取」载体——
			// worktree 是可重建的检出副本；非 done 的 worktree 是 resume 的载体，一律不动
			const wiped: string[] = [];
			if (worktreeGitOk && rt.meta.worktree && state === "done") {
				rt.meta.commit = await commitWorktree(
					rt.meta.worktree,
					`task ${rt.meta.taskId}: ${rt.meta.spec.agent} ${state}`,
					{ wiped },
					rt.meta.repo ? { repo: rt.meta.repo, branch: rt.meta.branch } : undefined,
				);
				if (wiped.length > 0) rt.meta.wiped = wiped;
				if (rt.meta.repo) await reclaimWorktree({ repoCwd: rt.meta.repo, worktree: rt.meta.worktree });
			}
			try {
				writeOutput(rt, paths, state, elapsed);
			} catch {
				/* ignore */
			}
			persist(rt);

			const report = (() => {
				settleReportPayload(paths);
				return readJsonFile<Record<string, unknown>>(paths.reportJson);
			})();
			// 子侧写 report.md 时 patch.diff 尚未导出（## Changes 只能写 (none)）；补丁导出后按机械解析结果重写，
			// 档案用途全量不截断。重写失败不拖收尾（report.json 已是权威落盘）
			if (report) {
				try {
					const changes = patch?.patchFile ? patchChanges(patch.patchFile) : [];
					writeFileSync(paths.reportMd, renderReportMarkdown(rt.meta.spec.agent, report, changes), "utf8");
				} catch {
					/* ignore */
				}
			}
			if (
				!shuttingDown &&
				finishInjectionIsCurrent(rt.meta.attempt, attemptAtFinish, resuming.has(rt.meta.taskId)) &&
				!injectionQueuedTaskIds.has(rt.meta.taskId)
			) {
				const token = claimInjection(rt, attemptAtFinish);
				if (token) {
					try {
						const queued = injector.queue(
							customTypeOf(rt.meta.spec.agent),
							renderInjection(rt, state, elapsed, paths, patch, report),
						);
						void queued
							.then(() => {
								rt.meta.delivered = true;
								persist(rt);
							})
							.catch(() => {
								/* 发送失败时 Injector 会把消息放回 pending；真 reject 也不留 claim，交给后续补投 */
							})
							.finally(() => {
								releaseInjection(rt, token);
							});
					} catch {
						releaseInjection(rt, token);
					}
				}
			}
		} finally {
			running = Math.max(0, running - 1);
			pump();
		}
	}

	function writeOutput(rt: TaskRuntime, paths: TaskPaths, state: TaskState, elapsed: number): void {
		const lines = [
			`task: ${rt.meta.taskId}`,
			`agent: ${rt.meta.spec.agent}`,
			`state: ${state}${rt.meta.reason ? ` (${rt.meta.reason})` : ""}`,
			`elapsed: ${(elapsed / 1000).toFixed(1)}s`,
			`tokens: ${rt.outTokens} out`,
			`cwd: ${rt.meta.spec.cwd}`,
			"",
			...rt.transcript,
		];
		appendFileSync(paths.output, `${lines.join("\n")}\n`, "utf8");
	}

	// ── 子代理环境收敛 ─────────────────────────────────────────────

	/**
	 * 父会话的身份类变量不传给子代理：`PI_MODEL`/`PI_PROVIDER`/推理等级属于主会话的选择，
	 * 子代理应该由 agent 定义决定；`PI_SESSION_*` 指主会话的会话文件。
	 * 配置目录、版本检查开关则必须保留，否则子代理找不到自己的扩展与 schema。
	 */
	const DROP_ENV = new Set(["PI_MODEL", "PI_PROVIDER", "PI_REASONING_LEVEL", "PI_SESSION_FILE", "PI_SESSION_ID"]);

	function convergedEnv(rt: TaskRuntime): NodeJS.ProcessEnv {
		const env: NodeJS.ProcessEnv = {};
		for (const [key, value] of Object.entries(process.env)) {
			if (value === undefined) continue;
			if (DROP_ENV.has(key) || /^SUBAGENT_/i.test(key)) continue;
			env[key] = value;
		}
		// temp 收敛到任务目录内，否则子代理写 %TEMP% 会被沙箱当成越界
		const tmp = join(rt.dir, "tmp");
		try {
			mkdirSync(tmp, { recursive: true });
		} catch {
			/* 建不出来就保留原值，沙箱会拦，不会放行 */
		}
		env.TEMP = tmp;
		env.TMP = tmp;
		env.TMPDIR = tmp;
		// 子进程自己看到这个值就不再注册 subagent 工具：派发权只在主代理手里，防递归也防 schema 外泄
		env.PI_SUBAGENT_CHILD = "1";
		return env;
	}

	// ── 沙箱审计 ───────────────────────────────────────────────

	/**
	 * `<taskDir>/paths.log` 首行守卫报告（spawn 时由 rpc.ts 的 writeGuardLine 写好）→ deps-guard
	 * 的 ACL 缺席提示：父会话 id 去重后返回文案；读不到 / 无守卫行 / 本会话已提示过都安静返回 undefined。
	 */
	function guardNoticeOf(rt: TaskRuntime): string | undefined {
		let text: string;
		try {
			text = readFileSync(join(rt.dir, "paths.log"), "utf8");
		} catch {
			return undefined;
		}
		const report = parseGuardLine(text);
		return report ? aclUnavailableNotice(report, scope?.parentSid ?? "unknown") : undefined;
	}

	/**
	 * `<taskDir>/deps.log` 的依赖树变化行（spawn 时由 rpc.ts 的 writeGuardLine 写入）：
	 * 同一句话本会话只提示一次；读不到就安静返回 undefined。
	 */
	const depsNoticed = new Set<string>();
	function depsChangeNoticeOf(rt: TaskRuntime): string | undefined {
		let text: string;
		try {
			text = readFileSync(join(rt.dir, "deps.log"), "utf8");
		} catch {
			return undefined;
		}
		const line = (text.split(/\r?\n/)[0] ?? "").trim();
		if (line === "" || depsNoticed.has(line)) return undefined;
		depsNoticed.add(line);
		return line;
	}

	// ── widget ────────────────────────────────────────────────

	// ── 预检文案 ────────────────────────────────────────

		/**
	 * 右侧状态文本的推/清。摘要不再单独占 widget 行（belowEditor 那套已拆掉），
	 * 而是经 lib/status-row.ts 注册表推进 todo widget 标题行的右侧；宽度/截断/提示降级由
	 * 显示方（todo.ts 的 composeRow）定，这里只给满提示的着色串。
	 * paint 不再从 widget 工厂捕获（没有挂载了）：首次拿到 ui 时从 ui.theme 捕获，
	 * 捕获后强制重推一次（签名闸门失效）。
	 * 文本模式（print / ACP）下注册表只存不显示，推空/推串都是零副作用。
	 */
	function refreshWidget(ui?: ExtensionContext["ui"], force = false): void {
		if (ui) widgetUi = ui;
		const rows = widgetRows(order, tasks);
		if (rows.length === 0) {
			// force（session_start / 首次拿到 paint）时无条件清一次：reload 在同一进程里换掉运行时而
			// globalThis 上的注册表还是上一任的，pushedRight 已归 false，不无条件清就会把上一屏的
			// 右段文本永远留在 todo 行上。注册表没内容时清空是零成本、只多一次重画。
			if (pushedRight || force) {
				setRightText(undefined);
				pushedRight = false;
			}
			return;
		}
		// tick 里的这次读是最容易踩雷的一处：会话结束后 ctx 已 stale，直接读 hasUI 会抛，
		// 而抛出点在 setInterval 回调里、没人接，进程就整个崩了。读不到当作「不知道」。
		if (!widgetPaint && lateCtxRead((hostCtx) => hostCtx.hasUI) !== false) {
			try {
				const theme = widgetUi?.theme;
				if (theme && typeof theme.fg === "function" && typeof theme.bold === "function") {
					widgetPaint = theme;
					lastSignature = "";
				}
			} catch {
				/* Some hosts expose the theme lazily. Plain status text is still available. */
			}
		}

		const signature = widgetSignature(rows);
		if (!force && signature === lastSignature && pushedRight) return;
		lastSignature = signature;
		setRightText(rightText(rows, widgetPaint ?? NO_PAINT));
		pushedRight = true;
	}

	// ── 句柄表 / 扫描 / 退出 ──────────────────────────────────────

	// 句柄表放 globalThis：/reload 会丢弃旧实例，若那一刻 session_shutdown 没跑到
	// （实测可能出现），子进程就没人持有 PID 了，变成孤儿一直写日志。
	// 新实例加载时先把上一代残留的进程树收掉，就不依赖 shutdown 钩子是否触发。
	const HANDLES = "__piSubagentHandles";
	// SAFETY: `__piSubagentHandles` 只由本扩展写入（存 Map<string, ChildHandle> 子进程句柄表，全仓库无其他模块读写此键，已 grep 核实）；
	// 下一行的缺值兜底之后，该键只可能是「不存在」或「当前代句柄表」，按 Record<string, Map<string, ChildHandle> | undefined> 读写安全。
	const handleGlobals = globalThis as unknown as Record<string, Map<string, ChildHandle> | undefined>;
	if (!handleGlobals[HANDLES]) handleGlobals[HANDLES] = new Map<string, ChildHandle>();
	const handles = handleGlobals[HANDLES];
	for (const staleId of [...handles.keys()]) {
		const stale = handles.get(staleId);
		handles.delete(staleId);
		try {
			stale?.killTree();
		} catch {
			/* ignore */
		}
	}

	// 重载防护：旧实例的 500ms 定时器不会被宿主自动回收，不清就会一路叠加
	const TICKER = "__piSubagentTicker";
	// SAFETY: `__piSubagentTicker` 只存本扩展上一次加载的 500ms 定时器停止句柄（本文件定时器装配完后写 `{ stop: () => clearInterval(tick) }`，全仓库无其他模块使用此键）；
	// `globals[TICKER]?.stop?.()` 双重可选链：键缺失或形状不符都退化为 no-op。
	const globals = globalThis as unknown as Record<string, { stop?: () => void } | undefined>;
	globals[TICKER]?.stop?.();

	const tick = setInterval(() => {
		for (const id of order) {
			const rt = tasks.get(id);
			if (!rt) continue;
			if (rt.meta.state !== "running" && rt.meta.state !== "asking" && rt.meta.state !== "nudging" && rt.meta.state !== "final") continue;
			const handle = handles.get(id);
			if (!handle) continue;
			// 只在数字真变了才落盘：500ms 无条件重写 meta.json 等于每秒 2~8 次磁盘写
			const changed =
				rt.outTokens !== handle.outTokens ||
				rt.ctxTokens !== handle.ctxTokens ||
				rt.currentTool !== handle.currentTool ||
				rt.currentToolDetail !== handle.currentToolDetail;
			if (!changed) continue;
			rt.outTokens = (rt.tokenBase ?? 0) + handle.outTokens;
			rt.ctxTokens = handle.ctxTokens;
			rt.currentTool = handle.currentTool;
			rt.currentToolDetail = handle.currentToolDetail;
			// 数字变了但落盘不必跟着变：2s 一次已经比画面刷新快
			const now = Date.now();
			if (now - (lastMetaWrite.get(id) ?? 0) < META_WRITE_MS) continue;
			lastMetaWrite.set(id, now);
			persist(rt);
		}
		flushLogs();
		refreshWidget();
	}, TICK_MS);
	tick.unref?.();
	globals[TICKER] = { stop: () => clearInterval(tick) };

	/**
	 * 批量终止：逐任务先留档再杀。
	 * 顺序不能反——taskkill /F 之后子进程再没机会写任何东西。
	 * 每个任务的标记落在各自 <taskDir>/interrupted.json，三个任务就是三份，互不牵连。
	 */
	function markAndKillAll(reason: string): void {
		for (const [taskId, handle] of handles) {
			const rt = tasks.get(taskId);
			if (rt && !TERMINAL_STATES.has(rt.meta.state)) writeInterruptMark(rt.dir, INSTANCE_ID, reason, rt.meta.pid);
			try {
				handle.killTree();
			} catch {
				/* 进程可能早就没了 */
			}
		}
		handles.clear();
	}

	function killAll(): void {
		shuttingDown = true;
		markAndKillAll("interrupted: parent session shut down (/reload or exit)");
	}

	const onProcessExit = () => {
		// exit 阶段只能做同步 fs：writeJson 是同步的，来得及
		markAndKillAll("interrupted: pi exited before the task finished");
	};
	process.on("exit", onProcessExit);
	pi.on("session_shutdown", () => {
		process.off("exit", onProcessExit);
		// 本实例的任务级定时器不能等子进程退出回调再清：/reload 后旧实例若晚一步触发，
		// 会拿旧 tasks 算出的忙碌级别发出去，把新实例刚公布的数目盖掉（last-write-wins）。
		for (const rt of tasks.values()) {
			if (rt.timer) clearTimeout(rt.timer);
			if (rt.softTimer) clearTimeout(rt.softTimer);
			if (rt.finalTimer) clearTimeout(rt.finalTimer);
		}
		killAll();
	});

	// ── 工具 ──────────────────────────────────────────────────────

	// ── 浮层：看子代理在干什么 ──────────────────────────────────

	/**
	 * 列表数据：只给正在跑的任务。
	 * 已结束的不再占列表——浮层是“现在在干什么”的窗口，历史结果看报告或 output.md。
	 */
	function watchTasks(): WatchTask[] {
		const live: WatchTask[] = [];
		const now = Date.now();
		for (const id of order) {
			const rt = tasks.get(id);
			if (!rt || TERMINAL_STATES.has(rt.meta.state)) continue;
			live.push({
				taskId: rt.meta.taskId,
				agent: rt.meta.spec.agent,
				state: rt.meta.state,
				model: rt.meta.model,
				effort: rt.meta.thinking,
				// 与 subagent_ops(status) 同一 startedAt > 0 守卫：坏 meta（startedAt=0）时 elapsed 记 0，防 now-0 出几十亿秒
				elapsedMs: rt.startedAt > 0 ? (rt.endedAt ?? now) - rt.startedAt : 0,
				tool: rt.currentToolDetail ?? rt.currentTool,
				asking: rt.meta.pending?.question,
				isolation: rt.meta.isolation,
			});
		}
		return live;
	}

	const watchSource: WatchSource = {
		tasks: watchTasks,
		transcript: (taskId) => {
			const rt = tasks.get(taskId);
			if (rt && rt.transcript.length > 0) return rt.transcript;
			// 重启恢复的任务没有内存转录，退回 output.md
			const found = locateTask(taskId);
			if (!found) return [];
			// 恢复型任务的 output.md 会随长跑长到 MB 级：只读尾部字节（口径同 tailOfFile 的 tailLines）
			const tail = readTailLines(join(found.dir, "output.md"), INJECT_TAIL_LINES);
			if (!tail) return [];
			return tail.truncated ? ["…", ...tail.lines] : tail.lines;
		},
		brief: (taskId) => {
			// 任务书：发出去的原文就是 spec.prompt，不截断
			const live = tasks.get(taskId)?.meta.spec.prompt;
			if (typeof live === "string" && live.trim().length > 0) return live.split(/\r?\n/);
			// 重启恢复的任务：回读 meta.json
			const saved = locateTask(taskId)?.meta?.spec?.prompt;
			return typeof saved === "string" && saved.trim().length > 0 ? saved.split(/\r?\n/) : [];
		},
		rev: () => watchRev,
	};

	/** 浮层开没开：重复按 F2 会叠出多层，每层 400ms 定时器——画面重复又卡，还关不干净 */
	let watchOpen = false;

	/** 文本/ACP 模式没有浮层，退化为一条列表通知 */
	async function openWatch(ctx: ExtensionContext): Promise<void> {
		const rows = watchTasks();
		// 空浮层没有任何信息，只会让人以为按键失灵：没有子代理就直说，不铺面板。
		if (rows.length === 0) {
			ctx.ui.notify?.("No subagents yet", "info");
			return;
		}
		if (ctx.mode !== "tui") {
			ctx.ui?.notify?.(rows.map((t) => `${t.taskId} ${t.agent} ${t.state} ${t.tool ?? ""}`.trimEnd()).join("\n"), "info");
			return;
		}
		if (watchOpen) return;
		watchOpen = true;
		try {
			// 尺寸交给 pi 定：width/maxHeight 固定后，覆盖层高度不再随我们返回的行数变化，
			// 切换列表/详情也不会因为高度跳变留残影。
			// 宽度必须自己算好再交给 pi：pi 按 overlayOptions.width 摆面板与底板，
			// 按 render(width) 要内容；之前给 "84%" 而 render 里又夹到 94 列，
			// 结果面板比边框宽一截，看上去就是「框在左、黑底伸到右边」。
			const cols = process.stdout.columns ?? 120;
			const width = panelWidth(cols);
			await ctx.ui.custom<void>(
				(tui, theme, _keybindings, done) => new WatchOverlay(tui, theme, watchSource, done),
				{
					overlay: true,
					overlayOptions: { width, maxHeight: "95%", anchor: "center" },
				},
			);
		} finally {
			watchOpen = false;
		}
	}

	// 唯一入口 F2：终端把 F 键当 ESC 序列直接透传（\x1bOQ），键盘布局和输入法都不会拦。
	// 不再挂 alt+s 备用键：一个功能占一个键，省下的键位留给别的扩展和终端自己。
	// 用可选调用：早于该 API 的 pi 版本仍能加载扩展，只是没有浮层入口。
	pi.registerShortcut?.("f2", {
		description: SHORTCUT_F2_DESCRIPTION,
		// 没有子代理时按 F2 什么都不做：这个键有反应，就说明真有东西可看。
		handler: (ctx) => (watchTasks().length === 0 ? undefined : openWatch(ctx)),
	});

	pi.registerCommand("subagents", {
		description: SUBAGENTS_COMMAND_DESCRIPTION,
		handler: (_args, ctx) => openWatch(ctx),
	});

	// 第 3 条 C′：prune 是 harness 的自动动作（session_start 同批），模型不为「该清了」付判断成本；
	// 需要人工立刻触发时走 command（用户敲 /），不是 tool（模型选）——不新增 tool、不新增 op、不加参数。
	const SUBAGENT_PRUNE_COMMAND_DESCRIPTION = "手动触发 subagent 分支 prune：删除 orphan/empty/taken 三类分支，列出需人工决断的 leftover/outside 分支";
	pi.registerCommand("subagent-prune", {
		description: SUBAGENT_PRUNE_COMMAND_DESCRIPTION,
		handler: async (_args: string, ctx: ExtensionContext) => {
			await runPrune(ctx);
		},
	});

	// 低权隔离的用户侧入口：只暴露一个动作，不把账户/SID/ACL 细节抛给用户。
	const runSetupAction = async (op: "check" | "install", ctx: ExtensionContext): Promise<string> => {
		const before = await inspectLowPrivSetupAsync();
		if (op === "check" || before.status === "ready") return formatSetupStatus(before);
		if (!ctx.hasUI) return "低权隔离需要桌面终端执行 /subagent-setup";
		const ok = await ctx.ui.confirm("配置低权隔离？", "需要一次 Windows UAC 授权。");
		if (!ok) return "已保留内置命令和路径检查";
		notify(ctx.ui, "等待 Windows UAC 授权…", "info");
		const run = await runLowPrivSetupAsync();
		const after = await verifyLowPrivSetupAsync();
		if (after.status === "ready") return "低权隔离已启用";
		return run.ok ? "隔离验证失败，已保留内置命令和路径检查" : "配置未完成，已保留内置命令和路径检查";
	};

	const setupCommand = {
		description: "一键配置低权隔离（一次 UAC）",
		handler: async (_args: string, ctx: ExtensionContext) => {
			const line = await runSetupAction("install", ctx);
			notify(ctx.ui, line, line === "低权隔离已启用" ? "info" : "warning");
		},
	};
	pi.registerCommand("subagent-setup", setupCommand);

	pi.registerTool({
		name: "subagent",
		label: "Subagent",
		description: subagentToolDescription(rosterText, issueText),
		promptSnippet: SUBAGENT_TOOL_PROMPT_SNIPPET,
		promptGuidelines: subagentPromptGuidelines(MAX_RUNNING),
		outputSchema: SUBAGENT_OUTPUT_SCHEMA,
		parameters: Type.Object({
			// 双重编码兜底（lib/tool-params.ts）：部分 provider 把 tasks 整个 JSON.stringify 成字符串——pi 原生层
			// 按本 schema 校验在先，纯数组形状会当场拒收（报错只说 shape 不对，不提双重编码）；
			// Union 放行 string 分支（裸 Type.String()，不贴 description：保障在 harness 不在提示词），execute 层解包。
			tasks: Type.Union(
				[
					Type.Array(
						Type.Object({
							agent: Type.String({ description: PARAM_AGENT }),
							brief: taskBriefSchema,
							cwd: Type.Optional(
								Type.String({
									description: PARAM_TASKS_CWD,
								}),
							),
							thinking: Type.Optional(
								Type.Union(
									// 档位是结构事实：改由字面量联合向模型声明，不再在描述里用散文枚举（空串 = 跟随 agent 默认，原语义保留）
									[...THINKING_LEVELS.map((level) => Type.Literal(level)), Type.Literal("")],
									{ description: PARAM_TASKS_THINKING },
								),
							),
						}),
						{ minItems: 1, maxItems: MAX_TASKS_PER_CALL },
					),
					Type.String(),
				],
				{ description: PARAM_TASKS },
			),
		}),

		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const raw = (params as unknown as { tasks?: unknown }).tasks;
			// 双重编码兜底（lib/tool-params.ts）：string 入参 JSON.parse；解析失败 / 非数组 → 友好报错
			// （原生层拒收只说“形状不对”，不说成因；正常路径零成本）。
			const unpacked = unpackParam(raw);
			if (typeof raw === "string") {
				if (unpacked === undefined)
					return textResult(
						`tasks was sent as the string "${raw.slice(0, 80)}${raw.length > 80 ? "..." : ""}" that is not valid JSON — send a real array of tasks instead`,
						true,
					);
				if (!Array.isArray(unpacked))
					return textResult(
						`tasks was sent as a string that parses to a ${typeof unpacked}, not an array — send a real array of tasks instead`,
						true,
					);
			}
			const list: Array<{
				agent: string;
				brief?: Partial<TaskBrief>;
				cwd?: string;
				thinking?: string;
			}> = Array.isArray(unpacked) ? unpacked : [];
			if (list.length === 0) {
				return textResult("No tasks", true);
			}
			if (list.length > MAX_TASKS_PER_CALL) {
				return textResult(`At most ${MAX_TASKS_PER_CALL} tasks per call, got ${list.length}`, true);
			}

				dispatchCtx = ctx;
			refreshWidget(ctx.ui);
			const current = ensureScope(ctx);

			// 预检：worker 必须先给到真仓库，explorer 有哪个目录就扫哪个。
			// 拒绝文案集中在 repoProblem：ensureRepo 的各种结局各给一句能照着改的话。
			// 单个任务发现的多个独立问题一次性全报（problems 按检查顺序累加，报废时每个任务一行），
			// 只有依赖链在它的阶段停：无可用 cwd → 没有仓根，2 / 2.5 / 4 不跑；2.5 outOfRoot → 4 不跑。
			const runId = nextRunId();
			const accepted: string[] = [];
			const acceptedDirs: string[] = [];
			const rejected: string[] = [];

			let gitConfig: ReturnType<typeof loadConfig> | undefined;
			const approved: Array<{
				task: typeof list[number]; spec: AgentSpec; taskBrief: Partial<TaskBrief> | undefined;
				baseCwd: string; declaredPaths: string[] | undefined; repoKey: string | undefined;
				repoPlan: Exclude<Awaited<ReturnType<typeof planWorkerRepo>>, { problem: string }> | undefined;
			}> = [];
			for (const task of list) {
				const spec = loaded.specs.find((s) => s.name === task.agent);
				if (!spec) {
					rejected.push(`${task.agent}: not in roster (available: ${loaded.specs.map((s) => s.name).join(", ") || "none"})`);
					continue;
				}
				// 本任务的独立问题都进 problems（按检查顺序累加），报废时一次报完、每任务一行；
				// 只有依赖关系决定某类检查是否还能跑（见下方 cwdUsable）。
				const problems: string[] = [];
				// 宽容归一化：任务级 paths/start 与 brief 内同名字段等价（同现以 brief 为准，仅任务级则折进 brief）；
				// 先折后检，后续预检 / 注入 / 提示词看到的都是同一形状。
				const taskBrief = foldTaskBrief(task as unknown as Record<string, unknown>).brief as Partial<TaskBrief> | undefined;
				const briefError = validateTaskBrief(taskBrief);
				if (briefError) problems.push(briefError);
				// 预检 0：派发对象的键集——真未知键（拼错、乱加）会被 schema 放过然后就静默失效，比没有防护更糟
				//（调用方以为划了范围），所以当场拒派并指出正确位置。任务级 paths/start 是宽容例外（上面已折进 taskBrief）；
				// 键集判定仍按原始对象，拒派文案不变。与 briefError 独立，一起判一起报。
				const keyError = taskKeyProblem(task as unknown as Record<string, unknown>);
				if (keyError) problems.push(keyError);

				const rawPaths = briefPathsOf(taskBrief);


				const baseCwd = task.cwd ? resolve(ctx.cwd, task.cwd) : ctx.cwd;
				const cwdMissing = !(existsSync(baseCwd) && statSync(baseCwd).isDirectory());
				if (cwdMissing) {
					problems.push(
						`cwd does not exist (${baseCwd}); create it first (dispatch does not create it)`,
					);
				}
				// 预检 1：worker 必须自己点名仓库 —— diff 最终归到那个仓库的 HEAD，
				// 给错仓库等于把改动落到错的树上，且要到最后 merge 才发现。
				// 声明了 paths 时把因果写明：没有 cwd 就没有仓根，paths 没被检查（cwdRequiredProblem）。
				const noCwd = spec.worktree && !task.cwd?.trim();
				if (noCwd) problems.push(cwdRequiredProblem(rawPaths));
				// 仓库相关的检查（2 / 2.5 / 4）与预检 3（brief.start 存在性）都要可用 cwd，
				// 缺了就停在这一段——但上面已报的独立问题不受影响。
				const cwdUsable = !cwdMissing && !noCwd;
				// 预检 2.5 / 4 的中间量：声明范围（归一化后）与仓库根 key，meta 构建时落进 spec
				let repoKey: string | undefined;
				let declaredPaths: string[] | undefined;
				let repoPlan: Awaited<ReturnType<typeof planWorkerRepo>> | undefined;
				if (spec.worktree && cwdUsable) {
					if (!gitConfig) {
						const loaded = loadConfig();
						const enabled = gitEnabledOverride(ctx.sessionManager);
						gitConfig = { ...loaded, enabled: enabled ?? loaded.enabled, deny: expandDenyEntries(loaded.deny).entries };
					}
					repoPlan = await planWorkerRepo(baseCwd, gitConfig);
					if ("problem" in repoPlan) problems.push(repoPlan.problem);
					else if (rawPaths.length > 0) {
						repoKey = repoKeyOf(repoPlan.root);
						const checked = resolveDeclaredPaths(repoKey, rawPaths);
						if (checked.outOfRoot.length > 0) {
							problems.push(
								`declared paths outside repository ${repoKey}: ${checked.outOfRoot.join(", ")}; rewrite relative to the repo root (not the task cwd)`,
							);
						} else {
							declaredPaths = checked.paths;
						}
					}
				}
				// 预检 3a：只读 agent 声明 brief.paths = 空头支票（它没有写盘），静默放过会让调用方误以为划了范围。
				// 与 cwd 无关，和上面的问题一起报。
				if (!spec.worktree) {
					const claimedPaths = readOnlyPathsProblem(task.agent, taskBrief);
					if (claimedPaths) problems.push(claimedPaths);
				}
				// 预检 3：brief.start 的相对基准是 cwd 而非仓库根，全军覆没通常是基准搞错了。
				// 只对不建 worktree 的 agent（explorer）生效：worker 的 goal 可能就是要新建文件，路径现在不存在是正常的。
				// 依赖 cwd：cwd 不可用时不跑（跑了只会误报「路径不存在」）。
				const pathsError = cwdUsable && !spec.worktree ? checkBriefPaths(taskBrief as TaskBrief, baseCwd) : undefined;
				if (pathsError) problems.push(pathsError);
				// 报废：本任务发现的独立问题全部进一行（"; " 分隔），全过才入表派发。
				if (problems.length > 0) {
					rejected.push(`${task.agent}: ${problems.join("; ")}`);
					continue;
				}

				approved.push({ task, spec, taskBrief, baseCwd, declaredPaths, repoKey,
					repoPlan: repoPlan && "root" in repoPlan ? repoPlan : undefined });
			}

			if (approved.length > 0) registerArtifactOnce(current);
			for (const { task, spec, taskBrief, baseCwd, declaredPaths, repoKey, repoPlan } of approved) {
				const taskId = makeTaskId(runId);
				// 预检 4（降级为告警）：同仓两个存活任务声明了重叠范围——不再拒派，只在派发成功回执里点名与谁重叠。
				// 声明范围是目录前缀语义（一个目录 = 独占整棵子树），两张各改各的文件的票会被它误判成撞车；
				// 真正的文件级撞车在合并期由 upstreamConflicts 按精确路径报出（worker 改了、基线之后上游也改过的文件）。
				// 同批逐对：tasks 已含本循环前面验收过的任务（每项收尾才入表），与「所有非终态且声明了 paths 的
				// 既有任务」一次遍历兼顾；纯内存比较、全同步、零 git 调用，绝不阻塞派发。
				let overlapWith: { taskId: string; pairs: [string, string][] } | undefined;
				// 预检 4.x 中间量：脏仓库种子告警行（与 overlapWith 同位、进 accepted 行；不进 problems 清单）
				let dirtySeed: string | undefined;
				if (declaredPaths && repoKey) {
					for (const rt of tasks.values()) {
						const theirs = rt.meta.spec.paths;
						if (!theirs || theirs.length === 0) continue;
						if (TERMINAL_STATES.has(rt.meta.state)) continue;
						if (rt.meta.spec.repoKey !== repoKey) continue; // 跨仓不冲突
						const pairs = declarationsConflict(repoKey, declaredPaths, rt.meta.spec.repoKey ?? "", theirs);
						if (pairs.length > 0) {
							overlapWith = { taskId: rt.meta.taskId, pairs };
							break;
						}
					}
				}
				// 预检 4.x（只告警，不阻断派发）：仓库脏（有未提交改动）且本任务声明了 paths → 声明范围可能与
				// 主代理的未提交改动重叠，种子会一并带进 worktree（seed 只带 tracked 改动，未跟踪文件只算「脏」）。
				// 告警挂 accepted 行（dirtySeedWarning），不进 problems 清单——真撞车在合并期按精确路径报出。
				// 只对需要检查的任务跑（worktree + 有 repoKey + 有声明），一次 dirtyFilesOf；其余任务零 git 成本。
				if (repoPlan?.action === "ready" && repoKey && declaredPaths && declaredPaths.length > 0) {
					const n = (await dirtyFilesOf(repoKey)).length;
					if (n > 0) dirtySeed = dirtySeedWarning(n);
				}

				if (gitConfig && repoPlan) {
					const prepared = await prepareWorkerRepo(repoPlan, gitConfig);
					if (prepared.problem) {
						rejected.push(`${task.agent}: ${prepared.problem}`);
						continue;
					}
					if (prepared.initialized) {
						try {
							ctx.ui?.notify?.(`auto-git: initialized a git repository in ${repoPlan.root}`, "info");
						} catch {
							/* Optional UI. */
						}
					}
				}

				// 任务目录跟「被派活那个仓库」走（baseCwd 所在的 git 目录），不是会话 cwd 的仓库：
				// worktree 登记项（.git/worktrees/）与任务产物留在被改的那个仓里；meta.root 记下事实，
				// 回放/唤醒/分支清扫都从落盘数据读，不再从会话根推导。非 git（explorer 无仓）回退会话基，行为不变。
				const taskRoot = ensureDir(taskRootOf(baseCwd, current.base, current.parentSid));
				// 跳仓派活：被改的那个 repo 的 base 也得进产物账本，否则下次启动（cwd 可能变了）就找不到这个任务
				registerBaseOnce(dirname(taskRoot), current);
				const taskDir = ensureDir(join(taskRoot, "tasks", taskId));
				const paths = taskPaths(taskDir);
				ensureDir(paths.sessions);

				const meta: TaskMeta = {
					taskId,
					runId,
					spec: {
						agent: task.agent,
						prompt: composeTaskBrief(taskBrief as TaskBrief),
						cwd: baseCwd,
						thinking: task.thinking,
						worktree: spec.worktree,
						paths: declaredPaths,
						repoKey,
					},
					state: "queued",
					attempt: 1,
					nudges: 0,
					delivered: false,
					sessionFile: current.sessionFile ?? undefined,
					root: taskRoot,
				};
				const rt = makeRuntime(meta, paths);

				// worktree 在 start() 里建：建树要跑 4~5 条 git（~1s），放这里会把派发卡住。
				tasks.set(taskId, rt);
				order.push(taskId);
				queue.push(taskId);
				persist(rt);
				const acceptedTail = [overlapWith ? overlapNotice(overlapWith.taskId, overlapWith.pairs) : "", dirtySeed].filter(Boolean);
				accepted.push(
					acceptedTail.length > 0
						? `${taskId} · ${task.agent} · ${acceptedTail.join(" · ")}`
						: `${taskId} · ${task.agent}`,
				);
				acceptedDirs.push(taskDir);
			}

			pump();

			let firstLine = `Dispatched ${accepted.length} task(s) (${runId})`;
			if (accepted.length > 0) {
				const summary = [`running ${running}`];
				if (queue.length > 0) summary.push(`queued ${queue.length}`);
				firstLine += ` · ${summary.join(", ")}`;
			}
			const lines = [firstLine];
			if (accepted.length > 0) lines.push(...accepted.map((a) => `- ${a}`));
			if (rejected.length > 0) lines.push("", "Rejected:", ...rejected.map((r) => `- ${r}`));
			if (accepted.length > 0) {
				// 每个任务的目录跟「被派活仓库」走（meta.root 的同款落点），不再统一定指会话根
				lines.push("", `${NO_POLL_TEXT}.`, ...acceptedDirs.map((d) => `dir: ${d}`));
			}
			const taskIds = accepted.map((line) => line.split(" · ")[0]).filter(Boolean);
			return textResult(lines.join("\n"), rejected.length > 0 && accepted.length === 0, {
				taskIds,
				runId,
				accepted,
				rejected,
			});
		},
	});

	/** subagent_ops 的 status 支（原 subagent_ops(status)）：无参，只读本进程账本 */
	async function opStatus() {
		if (order.length === 0) {
			return textResult("No subagent tasks.");
		}
		// 新派发的排前面；超过上限只列最近的 STATUS_ROWS 条，更老的从这张清单里退场
		const shown = order.slice(-STATUS_ROWS).toReversed();
		const rows = shown.map((id) => {
			const rt = tasks.get(id);
			if (!rt) return id;
			const elapsed = rt.startedAt > 0 ? formatElapsed((rt.endedAt ?? Date.now()) - rt.startedAt) : "-";
			const tail = rt.currentTool ? ` · ${rt.currentTool}` : "";
			const reason = statusReasonSpan(rt.meta.reason);
			const q = rt.meta.pending;
			let qText = "";
			if (q) qText = q.question.length > 60 ? `${q.question.slice(0, 60)}…` : q.question;
			const asking = q ? ` · awaiting answer #${q.n}: ${qText}` : "";
			const wrapUp = rt.meta.softAt ? " · wrap-up requested" : "";
			// 交付状态与运行时状态是两件事：done 是“交卷了”，blocked 是“卷子上写着缺件”。
			// 不带这一格，唯一能巡检的那一面就看不出两者差别（实机 t2-c939 就这样被读成“已经交齐”）。
			const delivery = deliveryFlagOf(rt.dir);
			const report = delivery ? ` · report: ${delivery}` : "";
			return `${id} · ${rt.meta.spec.agent} · ${stateLabel(rt.meta.state)}${report} · ${elapsed}${budgetSpan(rt)} · ${formatTokens(rt.outTokens)} out${tail}${reason}${asking}${wrapUp}`;
		});
		const head = queue.length > 0 ? `running ${running}, queued ${queue.length}` : `running ${running}`;
		const hidden = order.length - shown.length;
		// 退场不等于丢失：这些任务还在，能按 id 续跑或丢弃，所以这行要说清去哪找
		const footer = hidden > 0 ? [`+${hidden} older task(s) not listed — still reachable by id via subagent_ops(op:"resume") / subagent_ops(op:"drop")`] : [];
		return textResult([head, ...rows, ...footer].join("\n"));
	}

	/**
	 * 掐停的收尾（subagent_ops 的 interrupt / resume 支 的内联掐停共用这一份账本，不另外写一套）：
	 * 排队中的直接出队，跑着的走 finish 的终止路径。`wait` 必须等 finalize 走完才能重派——
	 * 同一 taskId 的旧句柄还在表里、running 槽位也还占着，赶在收尾前起新进程会跟它抢同一个句柄键和槽位。
	 * `silent`：只落账不投回执（内联掐停马上重派，中间那条 abort 回执只是噪音）。
	 */
	async function stopTask(rt: TaskRuntime, opts: { wait?: boolean; silent?: boolean } = {}): Promise<string> {
		const taskId = rt.meta.taskId;
		const queuedAt = queue.indexOf(taskId);
		if (queuedAt >= 0) {
			queue.splice(queuedAt, 1);
			rt.closing = true;
			rt.meta.state = "aborted";
			rt.meta.reason = stopReason("queued");
			rt.meta.endedAt = new Date().toISOString();
			rt.meta.delivered = true; // 终态已投递（cancel 回执就是它），重启时 recover 不再补投 re-delivered
			signalSettled(rt); // 排队中被取消也是一条落终态的路，不走 finish
			persist(rt);
			return `${taskId} removed from the queue — it never started`;
		}
		const reason = stopReason("running");
		rt.meta.reason = reason;
		const done = finish(rt, "aborted", reason, opts.silent ? { silent: true } : undefined);
		if (opts.wait) await done;
		return `${taskId} stopped, not failed — resumable with subagent_ops(op:"resume")`;
	}

	/** subagent_ops 的 interrupt 支（原 subagent_interrupt）：只认本进程任务表 */
	async function opInterrupt(rawId: string) {
		const taskId = opTaskId(rawId);
		const rt = tasks.get(taskId);
		if (!rt) {
			return textResult(noTaskText(taskId), true);
		}
		if (TERMINAL_STATES.has(rt.meta.state)) {
			return textResult(`${taskId} is already ${stateLabel(rt.meta.state)}`);
		}
		return textResult(await stopTask(rt));
	}

	function locateTask(taskId: string): { rt?: TaskRuntime; meta: TaskMeta; dir: string } | undefined {
		const rt = tasks.get(taskId);
		if (rt) return { rt, meta: rt.meta, dir: rt.dir };
		const current = scope;
		if (!current) return undefined;
		// 落盘任务的目录可能不在会话根，而在「被派活仓库」的 git 目录下（index.json 的 root 字段，或产物账本指出的根）；
		// 逐根找，第一个能读到 meta.json 的就是它（旧数据无 root → 退回该根自己）
		for (const root of scopeRoots(current)) {
			const entry = readIndex(root).find((e) => e.taskId === taskId);
			const dir = taskDirFor(entry?.root, root, taskId);
			const meta = readMeta(taskPaths(dir));
			if (meta) return { meta, dir };
		}
		return undefined;
	}

	/** 本会话已知的 taskId：本进程账本优先，补上落盘 index（重启后仍有据可查） */
	function knownTaskIds(): string[] {
		const ids = new Set(order);
		if (!scope) return [...ids];
		// 只存在目录里的旧账（重启后、或测试直接摆的目录）也要能点名：index 不是唯一事实源；
		// 所有可能的根一起扫（会话根 + index 记的 root + 产物账本登记的根）
		for (const root of scopeRoots(scope)) {
			for (const entry of readIndex(root)) ids.add(entry.taskId);
			try {
				for (const name of readdirSync(join(root, "tasks"))) ids.add(name);
			} catch {
				// 该根没有 tasks 目录：没派过任务
			}
		}
		return [...ids];
	}

	/** 调用方写的 id → 真实 id：唯一近似照收（`2-c939` → `t2-c939`）；解析不出就原样交回，
	 *  由 locateTask / tasks 表裁决——落盘任务可能既不在账本也不在 index，不能在这里提前判死 */
	function opTaskId(raw: string): string {
		return resolveTaskId(raw, knownTaskIds()).id ?? raw.trim();
	}

	/**
	 * 找不到任务时的回执：解析得出来的名字直接点名，多命中列候选，全不中列本会话现有 id。
	 * `No task 2-c939` 这种回执让调用方只能猜（实机就这样绕去手接 git apply），所以这里必须能照着改。
	 */
	function noTaskText(input: string): string {
		const known = knownTaskIds();
		const { id, candidates } = resolveTaskId(input, known);
		// 名字本身是账本里的，但它的任务目录没了（回收链整删过）：不说“你是不是想找它”，直接说事实
		const listedButGone = known.includes(input.trim()) || (id !== undefined && known.includes(id));
		if (listedButGone) {
			return `${id ?? input.trim()} is listed in this session's index but its task dir is gone (pruned) — nothing left to act on`;
		}
		if (id) return `No task ${input} — did you mean ${id}?`;
		if (candidates.length > 1) return `No task ${input} — several tasks match: ${candidates.join(", ")}; pass the full id`;
		if (known.length === 0) return `No task ${input} — this session has no subagent tasks`;
		const listed = known.slice(0, 8).join(", ");
		return `No task ${input} — this session's tasks: ${listed}${known.length > 8 ? `, … (${known.length} total)` : ""}`;
	}

	/** 交付状态（report.json 的 status / verdict）：只拎出「没交齐」的两种，done/approve 是常态不占字 */
	function deliveryFlagOf(dir: string): "blocked" | "request_changes" | undefined {
		const report = readJsonFile<Record<string, unknown>>(taskPaths(dir).reportJson);
		const raw = typeof report?.status === "string" ? report.status : report?.verdict;
		return raw === "blocked" || raw === "request_changes" ? raw : undefined;
	}

	// ── revive（task-04） ────────────────────────────────────────

	/** 唤醒一个已死任务：归档旧账 → attempt+1 → 重新入队（同会话、同 worktree）
	 *  `steerNote`：附在 REVIVE_PROMPT 之后的新指令；取消后转向就走这里
	 *  树是旧的（`meta.base`），唤醒时把主检出的现 HEAD 一并告诉它——否则它只能照着上一轮记住的接口往下写 */
	async function reviveTask(
		found: { rt?: TaskRuntime; meta: TaskMeta; dir: string },
		why: string,
		steerNote?: string,
	): Promise<{ ok: boolean; text: string }> {
		const check = canRevive(found.meta, found.dir);
		if (!check.ok) return { ok: false, text: `${found.meta.taskId}：${check.why}` };
		const steerCheck = normalizeNote(steerNote);
		if (!steerCheck.ok) return { ok: false, text: `${found.meta.taskId}：${steerCheck.why}` };
		const extra = steerCheck.note;

		const moved = archiveAttempt(found.dir, found.meta.attempt);
		const rt = found.rt ?? makeRuntime(found.meta, taskPaths(found.dir));
		if (!found.rt) {
			tasks.set(found.meta.taskId, rt);
			order.push(found.meta.taskId);
		}

		prepareRevive(found.meta, { resetNudges: true });
		rt.closing = false;
		rt.endedAt = undefined;
		rt.sawReport = false;
		rt.emptyTurns = 0;
		rt.turnHadTool = false;
		rt.transcript = [];
		rt.stderrTail = "";
		rt.currentTool = undefined;
		rt.outTokens = 0;
		rt.ctxTokens = 0;
		// 漂移只看这一处：主检出取不到 HEAD（非仓 / 无提交）就不提，不让提示词多一行空话
		const current = found.meta.repo ? await headCommitOf(found.meta.repo) : undefined;
		rt.promptOverride = revivePrompt(extra, reviveBaselineNotice(found.meta.base, current));
		persist(rt);

		queue.push(found.meta.taskId);
		pump();

		const tail = moved.length > 0 ? `; previous deliverables archived to attempt-${found.meta.attempt - 1}/ (${moved.join(", ")})` : "";
		const steerTail = extra ? "; note delivered" : "";
		// pump 同步决定它是否立刻占槽位：没占到就是 queued。回执照实报，别让「resumed」被读成「已在跑」
		const slot = reviveSlotStatus(rt.meta.state === "queued");
		return { ok: true, text: `${found.meta.taskId} resumed: attempt ${found.meta.attempt} (${why}; ${slot})${tail}${steerTail}` };
	}

	/** subagent_ops 的 resume 支（原 subagent_resume）：taskId 可省 = 列可续任务；活着的先停掉再复活，仍走队列 */
	async function opResume(params: { taskId?: string; note?: string }, ctx: ExtensionContext) {
		const out = textResult;
		const rawId = params.taskId;
		const note = params.note;
		if (!rawId) {
			const rows: string[] = [];
			for (const id of order) {
				const rt = tasks.get(id);
				if (!rt) continue;
				// 能掐能续的都算：活着的也在列（resume 自己会先掐停）
				if (!canReviveAfterStop(rt.meta, rt.dir).ok) continue;
				rows.push(`${id} · ${rt.meta.spec.agent} · ${rt.meta.state} · attempt ${rt.meta.attempt}`);
			}
			return out(rows.length > 0 ? ["Resumable:", ...rows].join("\n") : "Nothing to resume (finished tasks cannot be resumed — dispatch a new one).");
		}
		const taskId = opTaskId(rawId);
		const found = locateTask(taskId);
		if (!found) return out(noTaskText(rawId), true);
		// 完成态：没有可续的历史，指路派新单（不拿“临时故障”的口径让人白试）。
		// blocked 交卷的 done 得分开说：它交了一半，能取的是分支产出、缺的那块是新单——只丢一句“不能续”等于把调用方堵死。
		if (found.meta.state === "done") {
			const flag = deliveryFlagOf(found.dir);
			const label = `${taskId} is finished${flag ? ` (report: ${flag})` : ""}`;
			// 与 blocked 结果块同一句（FINISHED_OPEN_PART_TEXT）：能取的是分支产出，缺的那块是新单
			return out(
				flag === "blocked"
					? `${label} — ${FINISHED_OPEN_PART_TEXT}; a finished task cannot be resumed`
					: `${label} — a finished task cannot be resumed; dispatch a new task for the work that is left`,
				true,
			);
		}

		// 排队中且进程还没起：没有可掐的东西。note 直接追加到待发提示词上——同一单、同一 attempt、队列位置不变
		if (found.rt && queue.includes(taskId)) {
			const steer = normalizeNote(note);
			if (!steer.ok) return out(`${taskId}：${steer.why}`, true);
			if (steer.note) found.rt.promptOverride = [found.rt.promptOverride ?? found.meta.spec.prompt, steer.note].join("\n\n");
			persist(found.rt);
			return out(`${taskId} is still queued (not started) — ${steer.note ? "note attached" : "nothing to resume"}; it runs when a slot frees`);
		}

		// 先查后掐：唤不回来的任务绝不能先杀，否则一次 resume 就把活任务变成尸体
		const afterStop = canReviveAfterStop(found.meta, found.dir);
		// 本进程有它的运行时 = 它确实活着，只是子进程刚起、会话文件还没落盘（实机 t1-bcc3：约 10s 才落盘）。
		// ageMs 用运行时自己的开工时刻（start() 每轮重写）：过了 REVIVE_STARTING_WINDOW_MS 还缺文件就不是「在起」，
		// 退回老口径；拿不到开工时刻传 Infinity —— 未知就不冒乐观。
		if (!afterStop.ok) {
			const ageMs = typeof found.rt?.startedAt === "number" ? Date.now() - found.rt.startedAt : Number.POSITIVE_INFINITY;
			return out(`${taskId}：${reviveRefusal(afterStop, { liveInProcess: !!found.rt, state: found.meta.state, ageMs })}`, true);
		}
		// 非终态 = 账本上还活着（跑着 / 等槽位 / 等答复）：就地掐停，等 finalize 走完再复活；复活仍走队列
		const alive = !TERMINAL_STATES.has(found.meta.state);
		// 从掐停到复活完成，这个任务上的停止回执一律作废：resume 自己那条已经 silent，
		// 剩下的是主代理并发塞进来的 interrupt 的回执 —— 前台读了只会以为续跑的这轮也停了（t1-013a 实测）。
		// 并发脚本里 interrupt 往往已经把账本改成 aborted，所以看「有没有在飞收尾」而不只看 alive。
		if (alive || finalizing.has(taskId)) resuming.add(taskId);
		try {
			if (alive && found.rt) await stopTask(found.rt, { wait: true, silent: true });
			else if (alive) {
				// 本进程没有它的运行时（上一轮会话没了）：没有进程可掐，只把账本按 interrupt 的口径收尾。
				// 不这样收尾它就成了一条谁都够不着的死账：interrupt 只认本进程的任务表，canRevive 又拒非终态。
				const wasQueued = found.meta.state === "queued";
				found.meta.state = "aborted";
				found.meta.reason = stopReason(wasQueued ? "queued" : "running");
				found.meta.endedAt = new Date().toISOString();
				found.meta.delivered = true;
			}
			// 掐停的收尾可能还在飞（interrupt 支不 wait）：先等它落账再复活，否则旧 finalize 会带着
			// 已经换代的账本渲染回执，也在复活前误减 running 槽位
			const inflight = finalizing.get(taskId);
			if (inflight) await inflight;
			const res = await reviveTask(
				found,
				alive ? "interrupted and resumed by the caller, same worktree and history" : "resumed by caller",
				note,
			);
			// 续跑的任务没有经过 subagent 派发，拿不到那边的 ctx.ui；不在这里补，widget 不回来
			refreshWidget(ctx.ui, true);
			return out(res.text, !res.ok);
		} finally {
			resuming.delete(taskId);
		}
	}

	/** 迟到的答复：子代理已按自己的判断往下走，写 answer 文件没有读者，只能讲清真相与下一步 */
	function timedOutReply(taskId: string, n: number, question: string): string {
		// 截断留在本地（inject.ts 的 truncateForInjection）；正文在 contract 的 timedOutReply，contract 不反向依赖 inject
		const asked = truncateForInjection(question, 120).replace(/\s+/g, " ").trim();
		return lateReplyText(taskId, n, asked);
	}

	/** subagent_ops 的 reply 支（原 subagent_reply）：把答案写给提问的子代理 */
	async function opReply(params: { taskId?: string; answer?: string }) {
		const out = textResult;
		const { taskId: rawId, answer } = params as { taskId: string; answer: string };
		if (typeof answer !== "string" || answer.trim().length === 0) return out("answer is empty", true);
		const taskId = opTaskId(rawId);
		const found = locateTask(taskId);
		if (!found) return out(noTaskText(rawId), true);
		if (!found.rt) return out(`${taskId} is not live in this process (left over from an earlier session) — it cannot be answered`, true);
		const pending = found.meta.pending;
		if (!pending) {
			// 子代理超时后会继续干活，父侧在那时就清了 pending（clearAsking）——迟到的答复正好落在这一支上，
			// 仍要说清「没送到」和之后怎么转向，不能只回一句「没有待答问题」。
			const last = newestQuestion(found.dir);
			if (last && qaTimedOut(found.dir, last.n)) return out(timedOutReply(taskId, last.n, last.question), true);
			return out(`${taskId} has no pending question (state=${found.meta.state})`, true);
		}
		// 子代理等满 150s 就带着最佳判断自己往下走了，此后写 answer 文件没有读者。
		// 回 "Answered" 会让调用方以为干预成功——那是最坏的一种谎。
		if (qaTimedOut(found.dir, pending.n)) {
			found.rt.meta.pending = undefined;
			persist(found.rt);
			return out(timedOutReply(taskId, pending.n, pending.question), true);
		}

		writeJsonFile(join(found.dir, `answer-${pending.n}.json`), {
			n: pending.n,
			answer,
			at: new Date().toISOString(),
		});
		found.rt.meta.pending = undefined;
		if (canTransition(found.rt.meta.state, "running")) {
			found.rt.meta.state = "running";
			persist(found.rt);
		}
		return out(`Answered ${taskId} (question ${pending.n}); the subagent continues and its result is still pushed.`);
	}

	function rowOf(found: { meta: TaskMeta }): string {
		const bits = [found.meta.taskId, found.meta.spec.agent, found.meta.state];
		if (found.meta.branch) bits.push(found.meta.branch);
		return bits.join(" · ");
	}

	/** subagent_ops 的 merge 支（原 subagent_merge）：把 worker 的改动落到主检出，提交由你做 */
	async function opMerge(params: { taskId?: string; paths?: unknown }) {
		const { taskId: rawId } = params as { taskId: string };
		// 双重编码兜底：string paths JSON.parse；解析失败 / 非数组 → 友好报错（先于任务查找，参数错不拿任务说事）
		const rawPaths = (params as unknown as { paths?: unknown }).paths;
		const unpackedPaths = unpackParam(rawPaths);
		if (typeof rawPaths === "string") {
			if (unpackedPaths === undefined)
				return textResult(
					`paths was sent as the string "${rawPaths.slice(0, 80)}${rawPaths.length > 80 ? "..." : ""}" that is not valid JSON — send a real array of paths instead`,
					true,
				);
			if (!Array.isArray(unpackedPaths))
				return textResult(
					`paths was sent as a string that parses to a ${typeof unpackedPaths}, not an array — send a real array of paths instead`,
					true,
				);
		}
		const hit = resolveTaskId(rawId, knownTaskIds());
		const out = textResult;
		const taskId = hit.id ?? rawId.trim();
		const found = locateTask(taskId);
		if (!found) return out(noTaskText(rawId), true);
		if (!found.meta.worktree || !found.meta.branch || !found.meta.base || !found.meta.repo)
			return out(`${taskId} (${found.meta.spec.agent}) has no worktree — nothing to merge`, true);
		if (!TERMINAL_STATES.has(found.meta.state))
			return out(`${taskId} is still ${found.meta.state}; wait for it or call subagent_ops(op:"interrupt") first`, true);
		try {
			const tip = found.meta.commit ? await branchTipOf(found.meta.branch, found.meta.repo) : undefined;
			if (found.meta.commit && !tip) return out(`branch is unavailable: ${found.meta.branch}`, true);
			const basis = found.meta.seedTree ?? found.meta.base;
			// 全量导出（第 1 条③）：按 meta.commit 分基准。done 收尾时 commitWorktree 已把全量提交到分支（meta.commit 有值），
			// 从分支算 diff（worktree 可能已被 finalize 摘除）；非 done 分支是空的，必须走 worktree。patch.diff 永远写全量。
			await (tip
				? exportPatchFromBranch(found.meta.repo, tip, found.dir, basis)
				: exportPatch(found.meta.worktree, found.dir, found.meta.seedTree));
			// paths 选填：省略 = 默认取任务声明的 spec.paths。未声明就**没有默认范围**——
			// 有改动却无范围直接报错，绝不静默“全取”（worker 的全部改动无声落进主检出正是要防的那件事）。
			// 空 diff 不做范围判定（没有可比对的东西），交给下面的 Empty patch 回执。
			// 全量文件清单；候选集 = 全量 − 已取（takenPaths）——已落进主检出的路径不再入候选，
			// 否则 git apply 会因内容已在工作区而失败（第 2 条口径 C）。
			const fullPatch = join(found.dir, "patch.diff");
			const all = patchChanges(fullPatch);
			const taken = found.meta.takenPaths ?? [];
			const patchVersion = createHash("sha256").update(await readFile(fullPatch)).digest("hex");
			if (taken.length > 0 && found.meta.takenPatchSha256 !== patchVersion) {
				return out("Previous takes belong to a different or unverified patch. Review the current branch and existing checkout before taking more paths.", true);
			}
			const pkey = (p: string): string => p.replace(/\\/g, "/").toLowerCase();
			const takenKeys = new Set(taken.map(pkey));
			const changes = all.filter((c) => !takenKeys.has(pkey(c.path)));
			let takes: string[] = Array.isArray(unpackedPaths) ? (unpackedPaths as unknown[]).map(String) : [];
			if (takes.length === 0) takes = found.meta.spec.paths ?? [];
			// 候选集已空（全量非空说明都取完了）→ 分支被消耗完，没有可取的东西
			if (changes.length === 0 && all.length > 0)
				return out(
					`nothing left to take; branch already consumed (${found.meta.branch}: all ${all.length} files are already in this checkout)`,
					true,
				);
			if (takes.length === 0 && changes.length > 0)
				return out(
					`no scope to default to: task ${taskId} declared no paths — pass paths explicitly (copy them from the <files> section)`,
					true,
				);
			const { missing, dropped, droppedPaths } =
				changes.length > 0 ? selectPatchPaths(changes, takes) : { missing: [], dropped: 0, droppedPaths: [] };
			// missing：takes 里没命中候选集的条目。拆两类：已在 takenPaths 里（本轮已取过）→ 新回执；真不在 diff 里 → 旧回执
			const alreadyTaken: string[] = [];
			const notInDiff: string[] = [];
			for (const m of missing) {
				(taken.some((tp) => coversPath(m, tp)) ? alreadyTaken : notInDiff).push(m);
			}
			if (alreadyTaken.length > 0) return out(`Requested paths already taken: ${alreadyTaken.join(", ")}`, true);
			if (notInDiff.length > 0) {
				const available = changes.map((c) => c.path);
				const listed = available.map((p) => `• ${p}`);
				return out(
					`Requested paths not in the worker's diff: ${notInDiff.join(", ")}\nAvailable paths (${available.length}, in diff order):\n${listed.join("\n")}`,
					true,
				);
			}
			// 本轮真落的文件 = 候选集里未被 dropped 的那批（候选集上面已按 takenPaths 排除过）。这个值同时是收窄载荷的
			// pathspec、撞车判定的输入、takenPaths 累积的来源——只算一次，三处口径不会漂移。
			const taking = changes.filter((c) => !droppedPaths.includes(c.path)).map((c) => c.path);
			// 收窄载荷（第 2 条）：部分取（dropped>0）或已有取用历史（takenPaths 非空）→ 只导本轮要取的那批到 patch.apply.diff
			// （全量 patch.diff 不动，已取的路径不在候选里、不进 apply.diff）。全取（dropped=0 且无历史）直接用 patch.diff。
			const narrowed = dropped > 0 || taken.length > 0;
			if (narrowed) {
				// 收窄基准与全量一致：done（meta.commit 有值）从分支导（worktree 可能已摘）；非 done 分支没 commit，只能走 worktree
				if (tip) {
					await exportPatchScoped(found.meta.repo, tip, found.dir, taking, basis);
				} else if (found.meta.worktree) {
					await exportPatchScopedWorktree(found.meta.worktree, found.dir, taking, found.meta.seedTree);
				}
			}
			const applyFile = narrowed ? join(found.dir, "patch.apply.diff") : join(found.dir, "patch.diff");
			// HEAD 漂移：主检出 HEAD 相对派发基线（meta.base）前移过就出一行提示（否则空串，回执不加空行）
			const head = await headCommitOf(found.meta.repo);
			const drift = baselineDriftNotice(found.meta.base, head);
			const driftLine = drift ? `\n${drift}` : "";
			// 上游撞车：worker 改过、而 meta.base..HEAD 期间主检出也改过的文件（精确路径，无前缀包含）。
			// 文件清单一次 git diff 取好（head 复用上面那次探测），判定走纯函数；空交集不出空行。
			const upstream = head ? await changedFilesBetween(found.meta.repo, found.meta.base, head) : [];
			// 未提交那一半：subagent_ops(op:"merge") 用 git apply 落盘不提交，上一个任务刚合进来的文件在 HEAD 上看不见。
			// 必须在 mergeWorktree 之前取——合并本身会把主工作区弄脏，之后取就把本次要落的东西算成“已被修改”。
			const dirty = await dirtyFilesOf(found.meta.repo);
			// 参与比较的只有本次真落的文件（taking，见上）
			const clashed = [upstreamConflicts(taking, upstream).notice, worktreeClashNotice(taking, dirty)]
				.filter(Boolean)
				.join("\n");
			const clashLine = clashed ? `\n${clashed}` : "";
			// 种子交接：建树时从主检出带进来的未提交改动（seed.patch 落任务目录，worktree 回收后仍可重读）。
			// 提醒归主代理——worker 只看自己的任务书，不知道树里已有改动是种子；>0 才出，空串不加空行。
			const seedNotice = seedInheritedNotice(readSeedSize(found.dir));
			const seedLine = seedNotice ? `\n${seedNotice}` : "";
			// 写空对照（第 6 条的双保险，只报不拦）：闸门只卡在 commitWorktree 这个唯一入口，闸门上线前产生的分支
			// 里已经躺着空 blob（t3-020a）——合并时让它们显形，而不是等东西落进主检出才发现。
			const wipedInBranch = await detectWipedInBranch(found.meta.repo, found.meta.base, tip ?? found.meta.branch);
			const wipedLine =
				wipedInBranch.length > 0
					? `\nwiped-in-branch (0 bytes; baseline had content — pre-dates the commit gate): ${wipedInBranch.join(", ")}`
					: "";
			const res = await mergeWorktree({
				repoCwd: found.meta.repo,
				branch: found.meta.branch,
				branchTip: tip,
				base: found.meta.base,
				patchFile: applyFile,
				allowSquashFallback: !narrowed,
			});
			const how = res.mode === "squash" ? `merged --squash ${found.meta.branch}` : `applied ${applyFile}`;
			if (res.failed) {
				return out(`${rowOf(found)}\n${how} failed; this checkout is unchanged:\n${res.stderr.trim() || "(no stderr)"}${clashLine}${seedLine}${wipedLine}`, true);
			}
			if (res.empty) {
				found.meta.mergedAt = new Date().toISOString();
				found.meta.branchKept = true;
				writeMeta(taskPaths(found.dir), found.meta);
				if (found.meta.state === "done") await reclaimWorktree({ repoCwd: found.meta.repo, worktree: found.meta.worktree });
				return out(`${rowOf(found)}\nEmpty patch — the worker changed nothing${driftLine}${clashLine}${seedLine}${wipedLine}`);
			}
			if (res.conflicts.length > 0) {
				const stateLine = res.cleaned
					? "conflicts remain (checkout cleaned with abortMerge — nothing is half-merged; re-apply patch.diff if you want the worker's bytes):"
					: "conflicts remain (this checkout is stopped mid-merge):";
				return out(
					`${rowOf(found)}\n${how}, but ${stateLine}\n${res.conflicts.map((f) => `- ${f}`).join("\n")}${driftLine}${clashLine}${seedLine}${wipedLine}`,
				);
			}
			found.meta.mergedAt = new Date().toISOString();
			// 取用状态累积（第 2 条）：本轮落进主检出的路径（taking = 候选集中未被 dropped 的那批）并入 takenPaths（去重、累积）。
			{
				const seen = new Set(taken.map(pkey));
				const merged = [...taken];
				for (const p of taking) {
					const k = pkey(p);
					if (!seen.has(k)) {
						seen.add(k);
						merged.push(p);
					}
				}
				found.meta.takenPaths = merged;
				found.meta.takenPatchSha256 = patchVersion;
			}
			// 覆盖度重算：takenPaths 覆盖全量 ⇒ 分支取完（branchKept=false）；否则保留（branchKept=true，未取走的还要靠
			// `git show <branch>:<path>` 取回）。语义从「单向开关」变成取用完成度的物化结果，每次 merge 重算；
			// sweepTasksDir 的判据（mergedAt 有值 + worktree 不在 + branchKept !== true）一行不改，但第一次有了真正的终点。
			{
				const covered = new Set((found.meta.takenPaths ?? []).map(pkey));
				const allCovered = all.length > 0 && all.every((c) => covered.has(pkey(c.path)));
				found.meta.branchKept = !(found.meta.state === "done" && allCovered && !res.empty);
			}
			writeMeta(taskPaths(found.dir), found.meta);
			// worktree 回收兜底（第 1 条④）：finalize 已在 done 收尾摘 worktree；老任务（本变更前派发的）worktree 可能还在，此处再摘一次（幂等）。
			// 分支删除与覆盖度联动：取完即删（branchKept=false）；部分取保留（branchKept=true）。非 done 的 worktree 是 resume 载体，一律不摘。
			let branchDeleted = false;
			if (found.meta.worktree && found.meta.repo && found.meta.state === "done") {
				await reclaimWorktree({ repoCwd: found.meta.repo, worktree: found.meta.worktree });
				if (!found.meta.branchKept && tip) branchDeleted = await deleteBranchAtTip(found.meta.branch, tip, found.meta.repo);
				if (!branchDeleted && !found.meta.branchKept) {
					found.meta.branchKept = true;
					writeMeta(taskPaths(found.dir), found.meta);
				}
			}
			// 部分取：未取走的文件单独一段逐条列出（省略 paths 时即越出声明范围的那批），保留的数与 dropped 同集；
			// 取全了就回执一句「分支已删」（原来那句「除非全取，否则分支保留」写在参数描述里，每轮都在计费——
			// 模型真正需要它的时候就是拿到回执这一刻：找不回的东西得当场知道）
			let tail = "";
			if (dropped > 0) tail = `\ndropped ${dropped} files, branch kept: ${found.meta.branch}\nnot taken: ${droppedPaths.join(", ")}`;
			else if (branchDeleted) tail = `\nall paths taken — branch ${found.meta.branch} deleted`;
			else if (found.meta.branchKept && found.meta.state === "done") tail = `\nbranch kept: ${found.meta.branch}`;
			return out(
				`${rowOf(found)}\n${how}. Changes are in this checkout, uncommitted — review, then commit yourself.${tail}${driftLine}${clashLine}${seedLine}${wipedLine}`,
			);
		} catch (err) {
			return out(`Merge failed: ${err instanceof Error ? err.message : String(err)}`, true);
		}
	}

	/** subagent_ops 的 drop 支（原 subagent_drop）：终止 + 删除 */
	async function opDrop(rawId: string) {
		const out = textResult;
		const taskId = opTaskId(rawId);
		const found = locateTask(taskId);
		if (!found) return out(noTaskText(rawId), true);
		// 内置终止：任意非终态先终结再删，不再要求调用方先走 subagent_ops(op:"interrupt")。
		// - 在队列：原位静默排队终止（不走 finalize，子进程从未生过，也产不出回执）；
		// - 运行中/reporting：await 静默 finish——finalize 先杀子进程再落账，不产回执/补丁/汇总；
		// - 盘上遗留、无内存 rt：进程已死，跳过终止直接进删除。
		if (!TERMINAL_STATES.has(found.meta.state) && found.rt) {
			const queuedAt = queue.indexOf(taskId);
			if (queuedAt >= 0) {
				queue.splice(queuedAt, 1);
				found.rt.closing = true;
				found.rt.meta.state = "aborted";
				found.rt.meta.reason = stopReason("queued");
				found.rt.meta.endedAt = new Date().toISOString();
				found.rt.meta.delivered = true;
				signalSettled(found.rt);
				persist(found.rt);
			} else {
				await finish(found.rt, "aborted", stopReason("running"), { silent: true });
			}
		}
		// 删除前先等在飞的收尾落账：finalize 还在 close/persist 时删目录，persist 会重建空壳
		const inflight = finalizing.get(taskId);
		if (inflight) await inflight;
		try {
			if (found.meta.worktree && found.meta.branch && found.meta.repo) {
				await dropWorktree({ repoCwd: found.meta.repo, worktree: found.meta.worktree, branch: found.meta.branch, taskDir: found.dir });
			} else {
				await removeDirRetried(found.dir);
			}
			if (found.rt) {
				found.rt.closing = true;
				handles.delete(taskId);
				tasks.delete(taskId);
				// 任务级家算表跟着任务一起清：sinks 里每个任务一对日志攒写器（未 flush 时各 64KB），
				// lastMetaWrite / fallbackNoticeShown 各一个 key，issued 是一条 id 串。
				// 只删 handles / tasks 的话，这几张表会随“派过多少任务”一路长下去。
				const scratch = sinks.get(taskId);
				if (scratch) {
					// 先丢弃未写内容：晚到的 flush 会把刚删的任务目录重新建出来。
					scratch.out.clear();
					scratch.err.clear();
				}
				forgetTaskScratch([sinks, lastMetaWrite, fallbackNoticeShown], taskId);
				const at = order.indexOf(taskId);
				if (at >= 0) order.splice(at, 1);
				emitBusy();
			}
			if (scope) {
				// 被 drop 的任务已从 tasks/order 里摘掉，但它的根还得算进来：根空了要顺手收账本/收壳
				writeIndexGrouped(
					scope.root,
					order.map((id) => tasks.get(id)?.meta).filter((m): m is TaskMeta => Boolean(m)),
					[...knownRootsOf(scope.root), found.meta.root ?? scope.root],
				);
			}
			// removeDir 吞错（Windows 句柄锁等）：别谎报成功，验一下路径真没了
			const leftovers: string[] = [];
			if (found.meta.worktree && existsSync(found.meta.worktree)) leftovers.push(found.meta.worktree);
			if (existsSync(found.dir)) leftovers.push(found.dir);
			if (leftovers.length > 0) return out(`Drop left behind: ${leftovers.join(", ")}`, true);
			return out(`${taskId} dropped`);
		} catch (err) {
			return out(`Drop failed: ${err instanceof Error ? err.message : String(err)}`, true);
		}
	}

	pi.registerTool({
		name: "subagent_ops",
		label: "Subagent ops",
		description: SUBAGENT_OPS_DESCRIPTION,
		promptSnippet: SUBAGENT_OPS_PROMPT_SNIPPET,
		outputSchema: SUBAGENT_OUTPUT_SCHEMA,
		parameters: Type.Object({
			op: Type.Union(
				[
					Type.Literal("status"),
					Type.Literal("interrupt"),
					Type.Literal("resume"),
					Type.Literal("reply"),
					Type.Literal("merge"),
					Type.Literal("drop"),
				],
				{ description: PARAM_OPS_OP },
			),
			taskId: Type.Optional(Type.String({ description: PARAM_OPS_TASK_ID })),
			note: Type.Optional(Type.String({ description: PARAM_OPS_NOTE })),
			answer: Type.Optional(Type.String({ description: PARAM_OPS_ANSWER })),
			paths: Type.Optional(
				Type.Union(
					// 双重编码兜底（lib/tool-params.ts）：同 tasks——string 分支在 schema 层放行，execute 层解包
					[Type.Array(Type.String(), { minItems: 1 }), Type.String()],
					{ description: PARAM_OPS_PATHS },
				),
			),
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			// SAFETY: per-op required-param guards sit in the switch below; the cast mirrors the existing tasks-tool cast.
			const out = textResult;
			const p = params as unknown as { op?: string; taskId?: string; note?: string; answer?: string; paths?: unknown };
			switch (p.op) {
				case "status":
					return opStatus();
				case "interrupt":
					if (p.taskId === undefined) return out("op interrupt requires taskId", true);
					return opInterrupt(p.taskId);
				case "resume":
					return opResume({ taskId: p.taskId, note: p.note }, ctx);
				case "reply":
					if (p.taskId === undefined) return out("op reply requires taskId", true);
					return opReply({ taskId: p.taskId, answer: p.answer });
				case "merge":
					if (p.taskId === undefined) return out("op merge requires taskId", true);
					return opMerge({ taskId: p.taskId, paths: p.paths });
				case "drop":
					if (p.taskId === undefined) return out("op drop requires taskId", true);
					return opDrop(p.taskId);
				default:
					return out(`unknown op: ${p.op ?? "(none)"} — ops: status / interrupt / resume / reply / merge / drop`, true);
			}
		},
	});

	// ── 崩溃恢复（task-04） ──────────────────────────────────────


	/** `session_start` 后：重建任务表 → 未投递的补一条 → 没跑完的自动续跑 */
	/**
	 * prune 分类（第 3 条 C′ + A）：按 session 根（本会话 indexRoots + 外会话账本根）逐个枚举本会话的
	 * `subagents/<sid>/*` 分支，对每个分支按判据链分类（worktree.ts classifyPruneTask 纯函数）：
	 *   分支没有对应任务目录 → orphan；patch.diff 存在但改动为空 → empty；takenPaths 全盖 diff → taken
	 *   → 直接删分支，静默（三类共同点是「成果已经不在这个分支上」，删除零损失；只进日志，不进上下文）；
	 *   leftover（声明范围内还有未取走）/ outside（改动越出声明面）→ 只列不删（「故意没要」vs「忘了取」只能人判），
	 *   同一分支两类都有也只占一行（行内标各几个文件）；kept 非空推一条 UI 通知（与 net 拒绝摘要同一条
	 *   通路，不进上下文），空则不推（不刷屏）。
	 * 不碰 running/queued（patch.diff 尚未导出，「empty」会误判）；meta 读不出、patch 从未导出（文件不存在）、
	 * 分支与任务目录不对应 → 判不了就不动。
	 * 旁证两条（与可删三类并列）：patch 反向能干净 apply（patchAlreadyInHead）= 已在主干；反向 apply 因主干重构
	 * 失效时退内容旁证（patchContentInHead）：patch 的每条有意义新增行都能在 HEAD 搜到 → 旁证成果已在主干，宁漏不误。
	 * 永不抛：单分支失败只留残留，不阻塞启动 / command。
	 */
	async function pruneTaskBranches(
		ui: ExtensionContext["ui"],
		scope: SessionScope,
		foreign: readonly string[],
		opts: { verbose?: boolean } = {},
	): Promise<void> {
		const roots = [...new Set([...scopeRoots(scope), ...foreign.flatMap((fr) => indexRoots(fr))])];
		const deleted = { orphan: 0, merged: 0 };
		const kept: Array<{ branch: string; state: TaskState; verdict: PruneTaskVerdict; endedAt?: string; evidence?: string }> = [];
		/** 任务目录没了但分支上还有提交（未取走改动的唯一副本）：只列不删 */
		const orphanKept: Array<{ branch: string; commits?: number }> = [];
		for (const r of roots) {
			// sid = root 末级（<repo>/.git/subagents/<sid>，结构性的，不是猜父会话 id）：分支枚举限定本会话，
			// 免得把同一仓库里别的会话的分支误判成 orphan 删掉
			const sid = r.split(/[\\/]/).filter(Boolean).pop() ?? "";
			for (const branch of sid ? await listSubagentBranches(r, `subagents/${sid}/*`) : []) {
				try {
					// 分支名 subagents/<sid>/<taskId>：任务目录按 taskId 找（判据链第一步：任务目录不存在 → orphan）
					const taskId = branch.split("/").pop() ?? "";
					const taskDir = join(r, "tasks", taskId);
					if (!existsSync(taskDir)) {
						// orphan：任务目录没了。但分支上若还有「别的 ref 都到不了的提交」，它就是某份改动的**唯一副本**
						// （第 2 条：leftover 只能 `git show <branch>:<path>` 取），静默删掉就是不可逆的丢失 → 只列不删。
						// 判不出来（undefined）同样不动：宁可留残留，也不赌着删。
						if (await deleteBranchInHead(branch, r)) deleted.orphan++;
						else orphanKept.push({ branch, commits: opts.verbose ? await branchUniqueCommits(branch, r) : undefined });
						continue;
					}
					const meta = readMeta(taskPaths(taskDir));
					if (!meta || !meta.branch) continue; // 判不了就不动；外会话根 parentSid 不可知：以 meta.branch 为准，缺失跳过（不猜分支名）
					if (meta.branch.replace(/^refs\/heads\//, "") !== branch) continue; // 分支与任务目录不对应：不动
					if (!TERMINAL_STATES.has(meta.state) || meta.branchKept || cleanupHasActiveOwner(taskDir, meta.pid)) continue;
					// patch 从未导出（文件不存在）→ 判不了「分支上有没有产出」，不动：
					// 四象限的「empty」只对**存在**的空 patch 成立；未导出过的分支指针与 worktree 是 resume 唯一载体，不赌着删
					const patchFile = taskPaths(taskDir).patch;
					if (!existsSync(patchFile)) continue;
					if (await deleteBranchInHead(branch, meta.repo ?? r)) {
						deleted.merged++;
						continue;
					}
					const verdict = classifyPruneTask({
						exists: true,
						changes: patchChanges(patchFile),
						takenPaths: meta.takenPaths ?? [],
						declared: meta.spec?.paths ?? [],
					});
					// 补丁及路径记录用于人工核对，分支 tip 可能已有更新。
					let evidence: string | undefined;
					if (opts.verbose) {
						if (await patchAlreadyInHead(patchFile, meta.repo ?? r)) evidence = "patch reverses on HEAD";
						else if (await patchContentInHead(patchFile, meta.repo ?? r)) evidence = "added lines match elsewhere in HEAD";
					}
					kept.push({ branch, state: meta.state, verdict, endedAt: meta.endedAt, evidence });
				} catch {
					/* 单分支失败只留残留，不影响其余分支，也不外抛 */
				}
			}
		}
		// 第二遍：按**仓库**枚举全部 `subagents/*/*`，补上「会话根整个消失」这一层。
		// 上面按 root 枚举——root 目录一旦被删（旧会话目录清理、换机搬迁），那些分支就再也扫不到，
		// 而 orphan 的典型形态恰恰是 root 消失（任务目录随 root 一起没）。实测踩过：两个 UUID 会话根
		// 已不在磁盘，两条带未取走提交的分支就这样隐形了。
		for (const repo of repoBasesOf(roots)) {
			for (const branch of await listSubagentBranches(repo, "subagents/*/*")) {
				const sid = branch.split("/")[1] ?? "";
				if (!sid) continue;
				if (existsSync(join(repo, ".git", "subagents", sid))) continue; // root 还在：第一遍已按任务目录判过
				try {
					// 与第一遍同一道闸：判不出来或还有唯一提交 → 只列不删
					if (await deleteBranchInHead(branch, repo)) deleted.orphan++;
					else orphanKept.push({ branch, commits: opts.verbose ? await branchUniqueCommits(branch, repo) : undefined });
				} catch {
					/* 单分支失败只留残留，不影响其余分支 */
				}
			}
		}
		if (kept.length === 0 && orphanKept.length === 0) return; // leftover / outside 都为空：不推通知（不刷屏）
		// 时间只用来排序（最久挂着的排前），不作判据
		const msOf = (iso?: string): number => {
			const parsed = iso ? Date.parse(iso) : Number.NaN;
			return Number.isFinite(parsed) ? parsed : Number.POSITIVE_INFINITY;
		};
		kept.sort((a, b) => msOf(a.endedAt) - msOf(b.endedAt));
		const rel = (iso?: string): string => {
			const parsed = iso ? Date.parse(iso) : Number.NaN;
			if (!Number.isFinite(parsed)) return "";
			const delta = Math.max(0, Date.now() - parsed);
			if (delta < 60_000) return "just now";
			if (delta < 3_600_000) return `${Math.floor(delta / 60_000)}m ago`;
			if (delta < 86_400_000) return `${Math.floor(delta / 3_600_000)}h ago`;
			return `${Math.floor(delta / 86_400_000)}d ago`;
		};
		// 两个入口的显示策略不同：`/subagent-prune`（verbose）给全量明细；session_start（默认）只给摘要——
		// 25 条 orphan 每次开机刷一遍屏幕，人也不会去处置（任务目录早没了，连合并入口都不存在）。
		const verbose = opts.verbose === true;
		const cap = verbose ? Number.POSITIVE_INFINITY : 8;
		const deletedTotal = deleted.orphan + deleted.merged;
		const total = deletedTotal + kept.length + orphanKept.length;
		// 标签列对齐：最长的标签是「needs a decision」，其余标签补到同宽
		const row = (label: string): string => `  ${label.padEnd(16)} `;
		const lines: string[] = [`prune: ${total} branches`, ""];
		if (deleted.orphan > 0) lines.push(`${row("orphan")}${deleted.orphan}  → deleted   task dir gone (branch outlived its task)`);
		if (deleted.merged > 0)
			lines.push(`${row("merged")}${deleted.merged}  → deleted   branch tip is reachable from HEAD`);
		if (orphanKept.length > 0) {
			const why = verbose
				? "task dir gone, but the branch still holds commits"
				: "task dir gone, commits still in git — run /subagent-prune to list";
			lines.push(`${row("orphan")}${orphanKept.length}  → kept      ${why}`);
			if (verbose) {
				for (const k of orphanKept) {
					const count = k.commits === undefined ? "commit count unknown" : `${k.commits} commit${k.commits === 1 ? "" : "s"}`;
					lines.push(`      ${k.branch}   ${count}`);
				}
			}
		}
		// 只列不删的这一类：**一个分支一行**。同一分支可以同时有 leftover（声明面里没取走）与 outside
		// （改动越出声明面）两种文件——那是一个待决断，不是两个分支。早先按 kinds 分两段各印一次，
		// 同一分支就出现两遍、两遍还各缺一半字段（实测报警：`prune: 2 branches` 下面同一条分支既在
		// leftover 又在 outside，数字还互相矛盾）。段头仍叫 leftover/outside 的那两个词就降为行内标签。
		if (kept.length > 0) {
			const why = "branch tip is not verified in HEAD";
			lines.push(`${row("needs a decision")}${kept.length}  → kept      ${why}`);
			for (const k of kept.slice(0, cap)) {
				const split = [
					k.verdict.leftover > 0 ? `${k.verdict.leftover} in declared paths` : "",
					k.verdict.outside > 0 ? `${k.verdict.outside} outside` : "",
				]
					.filter(Boolean)
					.join(" · ");
				const tail = rel(k.endedAt) ? `   ${rel(k.endedAt)}` : "";
				lines.push(
					`      ${k.branch}   ${k.state}   ${k.verdict.files} files, ${k.verdict.declared} declared, ${k.verdict.taken} taken, ${k.verdict.remaining} remaining   ${split}${k.evidence ? ` · ${k.evidence}` : ""}${tail}`,
				);
			}
			if (kept.length > cap) lines.push(`      …and ${kept.length - cap} more (run /subagent-prune to list)`);
		}
		// 开机路径上只要没有待决断分支（kept 为空）就不推：删三类本来就被设计成静默，
		// 剩下的带提交 orphan 没人能处置——25 条逐行刷屏只会让人关掉通知。
		if (!verbose && kept.length === 0) return;
		ui?.notify?.(lines.join("\n"), "warning");
	}

	/** 用户手动触发入口（command，不是 tool）：与 session_start 同一套判据，外会话窗口同走账本轮转 */
	async function runPrune(ctx: ExtensionContext): Promise<void> {
		const scope = ensureScope(ctx);
		const agentBase = agentDir();
		const foreign = await foreignSessionRoots({
			indexFile: join(agentBase, ARTIFACT_INDEX),
			current: scopeRoots(scope),
			cursorFile: join(agentBase, "subagent-reclaim-cursor.json"),
		});
		await pruneTaskBranches(ctx.ui, scope, foreign, { verbose: true });
	}

	async function recover(current: SessionScope): Promise<void> {
		// 逐根恢复：会话根 + index 记的 root + 产物账本登记的根（cwd 换过仓库时只有账本能指出去）。
		// 每根两路取任务：index.json 条目，以及 tasks/ 里真实存在的任务目录——
		// 旧数据可能根本没写过 index（或曾经写在本次 cwd 的那个根里），目录才是事实源。
		const seen = new Set<string>();
		const pending: { root: string; entry: IndexEntry }[] = [];
		for (const root of scopeRoots(current)) {
			for (const entry of readIndex(root)) {
				const key = `${resolve(entry.root ?? root)}\u0000${entry.taskId}`;
				if (seen.has(key)) continue;
				seen.add(key);
				pending.push({ root, entry });
			}
			try {
				for (const name of readdirSync(join(root, "tasks"))) {
					const key = `${resolve(root)}\u0000${name}`;
					if (seen.has(key)) continue;
					seen.add(key);
					pending.push({ root, entry: { taskId: name, state: "", root: undefined } });
				}
			} catch {
				// 该根没有 tasks/：没派过任务
			}
		}
		if (pending.length === 0) return;
		let changed = false;

		for (const { root, entry } of pending) {
			// 同 locateTask：目录跟任务记录的根走，旧数据退回所在的那个根
			const dir = taskDirFor(entry.root, root, entry.taskId);
			const meta = readMeta(taskPaths(dir));
			if (!meta) continue;

			if (!tasks.has(meta.taskId)) {
				const rt = makeRuntime(meta, taskPaths(dir));
				if (TERMINAL_STATES.has(meta.state)) rt.closing = true;
				tasks.set(meta.taskId, rt);
				order.push(meta.taskId);
				changed = true;
			}
			const rt = tasks.get(meta.taskId);
			if (!rt) continue;

			if (TERMINAL_STATES.has(meta.state)) {
				if (!meta.delivered && !injectionQueuedTaskIds.has(meta.taskId)) {
					const token = claimInjection(rt, meta.attempt);
					if (token) {
						try {
							const queued = injector.queue(customTypeOf(meta.spec.agent), renderRecovered(rt, dir));
							void queued
								.then(() => {
									meta.delivered = true;
									try { writeMeta(taskPaths(dir), meta); } catch { /* ignore */ }
								})
								.catch(() => {
									/* 发送失败由 Injector 重排；真 reject 释放 claim 后由下一轮补投 */
								})
								.finally(() => {
									releaseInjection(rt, token);
								});
							changed = true;
						} catch {
							releaseInjection(rt, token);
						}
					}
				}
				continue;
			}

			// 上一轮进程没走完：只记账并上报，续不续由父代理决定——不自动复活
			// （判定看 owner.json / interrupted.json，由父进程的终止路径写入）
			const verdict = classifyInterruption(dir, INSTANCE_ID);

			// 上一任属主没来得及杀的子进程可能还活着：同一个 worktree 不能被两个进程双写
			const orphanNote = await killOrphanChild(dir);
			if (orphanNote) meta.warnings = [...(meta.warnings ?? []), orphanNote];

			meta.state = "aborted";
			meta.reason = verdict.reason;
			if (verdict.kind === "unknown") meta.crashStreak = (meta.crashStreak ?? 0) + 1;
			rt.closing = true;
			// delivered 不在这里乐观置位：注入真正送出后才落盘
			try {
				writeMeta(taskPaths(dir), meta);
			} catch {
				/* ignore */
			}
			const token = claimInjection(rt, meta.attempt);
			if (token) {
				try {
					const queued = injector.queue(customTypeOf(meta.spec.agent), renderRecovered(rt, dir, resumeNote(meta)));
					void queued
						.then(() => {
							meta.delivered = true;
							try { writeMeta(taskPaths(dir), meta); } catch { /* ignore */ }
						})
						.catch(() => {
							/* 发送失败由 Injector 重排 */
						})
						.finally(() => {
							releaseInjection(rt, token);
						});
				} catch {
					releaseInjection(rt, token);
				}
			}
			changed = true;
		}

		if (changed) {
			try {
				writeIndexGrouped(
					current.root,
					order.map((id) => tasks.get(id)?.meta).filter((m): m is TaskMeta => Boolean(m)),
					knownRootsOf(current.root),
				);
			} catch {
				/* 索引写不进去不影响恢复本身 */
			}
		}
	}

	pi.on("session_start", async (_event: unknown, ctx: ExtensionContext) => {
		try {
			dispatchCtx = ctx;
			await recover(ensureScope(ctx));
		} catch {
			/* 恢复失败不该拖死启动 */
		}
		// 恢复完就把“还有几个在跑”重新公布一次：/reload 后新实例从 0 起步，而盘上未终态的任务
		// 已经恢复进 tasks（下表）——不广播的话，消费者（todo）会一直以为空闲，拿“等待期不催收”
		// 这份保护当不存在。
		emitBusy();
		// 低权隔离自检：启动时就提示，而不是等第一次只读任务已经跑成 text-only 才提示。
		// 只做便宜检查（不 spawn bridge 验凭据）；凭据缺失由 /subagent-setup 的完整检查兜底。
		if (ctx.hasUI) {
			const isolation = inspectLowPrivSetup(process.env, { probeCredentials: false });
			if (isolation.status !== "ready") notify(ctx.ui, formatSetupStatus(isolation), "warning");
		}
		// P3 清扫 + 结束态回收 + 跨会话巡检 + prune 分类：会话开启时一次性批量完成——
		// 本会话「已合并 + worktree 已回收 + 非故意保留」分支删除；结束态任务回收（done：清 sessions/ 与 tmp/；
		// 可唤醒终态 fail/timeout/aborted：只清 tmp/、会话文件保留；done +（已合并 / 从未建过 worktree）+ 过 TTL → 整删任务目录；
		// 未合并的 worktree 任务保 patch.diff；worktree 目录仍在则按 meta.commit 判（第 4 条：有值 --force 摘除、无值留 resume 载体））；
		// 外会话：账本登记的别的会话根，已合并分支同判据清扫（第 3 条 A）；
		// 最后跑一次 prune 分类器（第 3 条 C′：逐文件四象限，安全三集静默删、两类列通知）。
		// 都按 index.json 各 root 扇出；fire-and-forget，不阻塞启动；失败只留残留，下次 session_start 再清
		// 这条链是唯一进在飞登记表的（trackSweep）：外部可 drainStartupSweep() 等它落定，void 语义不变
		try {
			const sweepScope = ensureScope(ctx);
			const roots = scopeRoots(sweepScope);
			// 跨会话巡检：把 artifacts 账本里**别的会话**登记的产物根也纳入同批——
			// 新会话开张时巡一遍所有在册会话（判据在 worktree.ts，只拿「确定死透」的东西，正在跑 / 可唤醒的一律不碰）；
			// 扇出有上限、按账本顺序轮转（cursor 落在 agentDir，积压分几次启动慢慢清）；本会话的根跳过避免重复处理；
			// 本会话与外会话同口径：各会话根再按各自 index.json 扇出到任务实际的 root
			const agentBase = agentDir();
			trackSweep(
				(async () => {
					const foreign = await foreignSessionRoots({
						indexFile: join(agentBase, ARTIFACT_INDEX),
						current: [...roots, sweepScope.root],
						cursorFile: join(agentBase, "subagent-reclaim-cursor.json"),
					});
					// ① 本会话：已合并分支清扫 + 结束态任务回收
					await sweepMergedBranches(sweepScope.root, sweepScope.parentSid).catch(() => {
						/* 分支清扫是尽力而为，失败不影响启动 */
					});
					await reclaimFinishedTasks(roots).catch(() => {
						/* 结束态回收是尽力而为，失败不影响启动 */
					});
					// ② 跨会话（第 3 条 A）：账本里别的会话的已合并分支同判据清扫 + 结束态回收（同一批、同一窗口）
					for (const fr of foreign) {
						await sweepMergedBranches(fr).catch(() => {
							/* 跨会话清扫是尽力而为，失败不影响启动 */
						});
					}
					await reclaimFinishedTasks(foreign.flatMap((fr) => indexRoots(fr))).catch(() => {
						/* 跨会话回收是尽力而为，失败不影响启动 */
					});
					// ③ prune 分类（第 3 条 C′）：本会话 + 外会话根，删三类静默、列两类通知；不碰 running/queued
					await pruneTaskBranches(ctx.ui, sweepScope, foreign).catch(() => {
						/* prune 是尽力而为，失败不影响启动 */
					});
					// ④ 孤儿回收（从 acp-session-cleanup 收回来的三类）：爹会话文件已消失、过宽限期、归属可核实才回收。
					// 与上面①②不是同一判据——那里按「任务已结束/分支已合并」，这里按「会话本身没了」；
					// 两边都不会碰活会话。判据在 sweep-artifacts.ts，失败只留残留，下次启动再清。
					const orphanSweep = {
						indexFile: join(agentBase, ARTIFACT_INDEX),
						current: sessionFileOf(ctx) ?? null,
						sessionDirs: [join(agentBase, "sessions")],
						repoRoot: ctx.cwd,
					};
					const record = (entry: Record<string, unknown>) => void recordSweepEvent(entry, agentBase);
					await sweepOrphanedArtifacts({
						...orphanSweep,
						onDelete: (dir, sessionFile, reason) => record({ kind: "artifact", dir, sessionFile, reason }),
						onIssue: (dir, error) => record({ event: "sweep-issue", kind: "artifact", dir, error: String(error) }),
					}).catch(() => {
						/* 产物目录孤儿回收是尽力而为，失败不影响启动 */
					});
					await sweepOrphanedArtifactDirs({
						...orphanSweep,
						onDelete: (dir) => record({ kind: "artifact-dir", dir, reason: "session-gone" }),
						onIssue: (dir, error) => record({ event: "sweep-issue", kind: "artifact-dir", dir, error: String(error) }),
					}).catch(() => {
						/* 未登记目录孤儿回收是尽力而为，失败不影响启动 */
					});
					await sweepOrphanedWorktrees({
						...orphanSweep,
						onDelete: (taskDir) => record({ kind: "worktree", taskDir, reason: "session-gone" }),
						onIssue: (taskDir, error) => record({ event: "sweep-issue", kind: "worktree", taskDir, error: String(error) }),
					}).catch(() => {
						/* worktree/分支孤儿回收是尽力而为，失败不影响启动 */
					});
					// 本链跑完 → 写 subagent 心跳（doctor 的积压判定等它），并封顶删除账本
					await capLedgerLines(join(agentBase, SUBAGENT_SWEEP_LOG)).catch(() => {});
					await writeSweepHeartbeat(agentBase);
				})()
			);
		} catch {
			/* 不阻塞启动 */
		}
		// reload 会换掉整个运行时：新运行时的 widgetUi 还是空的，不在这里补一次，
		// 之后所有 refreshWidget(undefined) 都在“没有 ui”上提前返回，widget 永远挂不回来。
		refreshWidget(ctx.ui, true);
	});

	// 名册坏文件提醒一次
	if (loaded.issues.length > 0) {
		pi.on("session_start", (_event: unknown, ctx: ExtensionContext) => {
			const text = `subagent: ${loaded.issues.length} agent definition(s) unusable\n${loaded.issues
				.map((i) => `- ${i.name}：${i.message}`)
				.join("\n")}`;
			ctx.ui?.notify?.(text, "warning");
		});
	}

	// 轮边界补投：终态 + 尚未回执的任务在此补投一次（recover / finalize 已入队的不重复）
	pi.on("turn_end", () => {
		let needsFlush = false;
		for (const rt of tasks.values()) {
			if (!TERMINAL_STATES.has(rt.meta.state) || rt.meta.delivered) continue;
			if (injectionQueuedTaskIds.has(rt.meta.taskId)) {
				// 已在 pending（sendMessage 失败被推回）：触发 flush 重试，不重复入队
				needsFlush = true;
				continue;
			}
			const token = claimInjection(rt, rt.meta.attempt);
			if (!token) continue;
			try {
				const queued = injector.queue(customTypeOf(rt.meta.spec.agent), renderRecovered(rt, rt.dir));
				void queued
					.then(() => {
						rt.meta.delivered = true;
						persist(rt);
					})
					.catch(() => {
						/* 发送失败由 Injector 重排 */
					})
					.finally(() => {
						releaseInjection(rt, token);
					});
			} catch {
				releaseInjection(rt, token);
			}
		}
		if (needsFlush) injector.flush();
	});
}

// ── 辅助 ────────────────────────────────────────────────────────────

function formatElapsed(ms: number): string {
	return `${(ms / 1000).toFixed(1)}s`;
}
