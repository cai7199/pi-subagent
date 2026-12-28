/**
 * subagent 扩展入口（task-01：RPC 常驻 + 异步派发 + 完成推送）
 *
 * 本阶段能力：异步派发、并发 4 + FIFO、RPC 常驻子进程、500ms 状态扫描、
 * 完成注入、取消、父死子死、worktree 补丁、report/ask_parent、nudge/revive、widget、沙箱验收。
 */

import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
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
import { registerPromptGuidelines } from "../lib/prompt-guidelines.ts";
import { dropCodemodeToolsOnSessionStart } from "../lib/active-tools.ts";
import { sweepOrphanedArtifactDirs, sweepOrphanedArtifacts, sweepOrphanedWorktrees, recordSweepEvent, SUBAGENT_SWEEP_LOG } from "./sweep-artifacts.ts";
import { agentsDir, buildChildArgs, loadAgentRoster, piCliPath, resolveAgentSpec, resolveModel, skillDiscoveryEnv, THINKING_LEVELS } from "./agents.ts";
import { aclUnavailableNotice } from "./deps-guard.ts";
import { claimDelivery, releaseDeliveryClaim } from "./delivery-claim.ts";
import { LOWPRIV_UNSUPPORTED_LINE, SETUP_READY_NOTICE, disableLowPrivSetup, formatSetupStatus, inspectLowPrivSetup, inspectLowPrivSetupAsync, lowPrivSupported, runLowPrivSetupAsync, setupActionFor, setupErrorNote, setupSkipNote, verifyLowPrivSetupAsync } from "./lowpriv-setup.ts";
import { clampRunning, readSubagentConfig } from "./config.ts";
import { customTypeOf, formatElapsedMs, formatTokens, Injector, stateLabel } from "./inject.ts";
import {
	NUDGE_PROMPT,
	SOFT_NUDGE_PROMPT,
	validateTaskBrief,
	fallbackPromptSuffix,
	reviveBaselineNotice,
	stopReason,
} from "./contract.ts";
import { deadlineAt, decideEmptyTurns, decideSettle, decideSoftNudge, elapsedOf } from "./monitor.ts";
import { applyNetEnvPatch, netDenialNotice, resolveNetSpawn } from "./net-policy.ts";
import { taskBriefSchema, type TaskBrief } from "./contract.ts";
import {
	finalWindowPrompt,
	subagentPromptGuidelines,
	subagentToolDescription,
	MAX_TASKS_PER_CALL,
	STATUS_ROWS,
	PARAM_AGENT,
	PARAM_OPS_ANSWER,
	PARAM_OPS_NOTE,
	PARAM_OPS_OP,
	PARAM_OPS_PATHS,
	PARAM_OPS_TASK_ID,
	PARAM_TASKS,
	PARAM_TASKS_CWD,
	PARAM_TASKS_DELIVERY,
	PARAM_TASKS_THINKING,
	SHORTCUT_F2_DESCRIPTION,
	SUBAGENT_NAMESPACE,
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
	clearInterruptionMarks,
	clearOwnerLock,
	createSettleBus,
	ensureDir,
	isProcessAlive,
	looksLikeReusedPid,
	nextRunId,
	readIndex,
	readMeta,
	readOwnerLock,
	processStartTimeMsAsync,
	gitSubagentsBase,
	sessionIdFromFile,
	settleReportArtifacts,
	taskDirFor,
	taskPaths,
	writeIndexGrouped,
	writeInterruptMark,
	writeMeta,
	writeOwnerLock,
	type IndexEntry,
	type TaskPaths,
} from "./state.ts";
import { canTransition, isolationIsFallback, TERMINAL_STATES, type AgentSpec, type TaskMeta, type TaskRuntime, type TaskState } from "./types.ts";
import type { SessionScope } from "./context.ts";
import { createStatusOps } from "./status-ops.ts";
import { createMergeOp } from "./merge-op.ts";
import { createResumeOps } from "./resume-ops.ts";
import { createDropOp } from "./drop-op.ts";
import { createWatchOps } from "./watch-ops.ts";
import { createRecover } from "./recover.ts";
import { createDispatch } from "./dispatch.ts";
import { createFinalize } from "./finalize.ts";
import { MAX_FINAL_RESETS, canResetFinal, finalGraceMs, finishInjectionIsCurrent, formatElapsed, isNoiseStderr, runtimeAgentSpec, statusReasonSpan, stopArtifactLines, textResult } from "./task-utils.ts";
import { MAX_RETAINED_TASKS, pickEvictableTaskIds } from "./retention.ts";
export { MAX_FINAL_RESETS, canResetFinal, finalGraceMs, finishInjectionIsCurrent, isNoiseStderr, runtimeAgentSpec, statusReasonSpan, stopArtifactLines } from "./task-utils.ts";
export { clampRunning } from "./config.ts";
import { WIDGET_KEY, renderWidget, rightText, type Paint } from "./widget.ts";
import { bindStatusRowChange, hasStatusRowConsumer, setRightText } from "../lib/status-row.ts";
import { NO_PAINT, renderAsking, renderRecovered, widgetRows, widgetSignature } from "./subagent-panel.ts";
export { stoppedHeader } from "./subagent-panel.ts";
import { changedFilesBetween, createWorktree, coversPath, detectWipedInBranch, exportPatch, exportPatchFromBranch, exportPatchScoped, exportPatchScopedWorktree, foreignSessionRoots, mergeWorktree, reclaimFinishedTasks, reclaimWorktree, readSeedSize, selectPatchPaths, validateWorktreeGitPointer } from "./worktree.ts";
import { indexRoots, sweepMergedBranches, trackSweep } from "./sweep.ts";
import { pruneTaskBranches, renderPrunePrompt } from "./prune.ts";
import { createWorkspacePresence, presenceCommunicationHint } from "./presence.ts";
import { installQuestionNote } from "./question-note.ts";
export { drainStartupSweep, sweepMergedBranches } from "./sweep.ts";
export { renderPrunePrompt, renderPruneSummary } from "./prune.ts";

// ── 常量 ────────────────────────────────────────────────────────────

/**
 * 同时跑几个子进程。每个子代理是完整的 pi 进程（实测：模型流式输出时 ≈1 核、峰值 ~0.5GB），
 * 默认 6 个；解析顺序：`subagent.json` 的 `maxRunning`（1~8 的整数）> env `PI_SUBAGENT_MAX_RUNNING` > 默认 6，
 * 范围校验统一走 clampRunning；键缺失时行为与旧版完全一致。
 */
const fileMaxRunning = readSubagentConfig().maxRunning;
const MAX_RUNNING = clampRunning(fileMaxRunning !== undefined ? String(fileMaxRunning) : process.env.PI_SUBAGENT_MAX_RUNNING);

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
/** 子进程 stderr 里已知的无害噪音 */

/** 由父扩展强制注入子进程的工具与扩展（agent md 关不掉）；三角色（explorer / worker / reviewer）一律齐备 */
const CHILD_TOOLS = ["report", "ask_parent"] as const;
const CHILD_EXTENSION = "subagent-child";
/** 子代理提问后父侧读问题文件的等待上限 */
const QUESTION_PICKUP_MS = 2_000;

/** 两个工具共用的结构化外壳：固定形状，脚本不用先判字段在不在。 */
const SUBAGENT_OUTPUT_SCHEMA = Type.Object({
	ok: Type.Boolean(),
	text: Type.String(),
	taskIds: Type.Array(Type.String()),
	runId: Type.String(),
	accepted: Type.Array(Type.String()),
	rejected: Type.Array(Type.String()),
});


// ── 会话级上下文 ────────────────────────────────────────────────────

// ── 扩展入口 ────────────────────────────────────────────────────────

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
export default function subagentExtension(pi: ExtensionAPI): void {
	// 派发权只在主代理：子进程即便意外加载到这个扩展也不注册任何工具/schema。
	// 主路径是 spawn 时 --no-extensions + 只 -e 声明过的扩展；这条是兜底。
	if (process.env.PI_SUBAGENT_CHILD === "1") return;

	// 用户消息带问号时附一条一次性隐藏提醒（见 question-note.ts）。
	installQuestionNote(pi);

	// L0 行为规则走扩展级注册：工具转 codemode 隐藏后不再声明，工具级 promptGuidelines 不进 <rules>；
	// 常驻规则（含 MAX_RUNNING 插值）留在扩展级，与旧工具级规则等价且与 --tools 无关。
	registerPromptGuidelines(pi, "subagent", subagentPromptGuidelines(MAX_RUNNING));
	// 老会话 /reload 会把转 codemode 前的 direct 工具留在 active 表（继续声明给模型），在 session_start 剔掉。
	dropCodemodeToolsOnSessionStart(pi, ["subagent", "subagent_ops"]);

	const dir = agentsDir();
	const loaded = loadAgentRoster(dir);
	const workspacePresence = createWorkspacePresence({
		communicationHint: () => {
			try {
				return presenceCommunicationHint(typeof pi.getAllTools === "function" ? pi.getAllTools() : undefined);
			} catch {
				return undefined;
			}
		},
	});
	pi.on("before_agent_start", () => workspacePresence.beforeAgentStart());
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
	/** 上次刷新时 todo widget 是否正挂着；每次 refresh 重新探测，todo 中途挂/摘能跟着切换 */
	let todoStatusRow: boolean | undefined;
	/** 没有 todo 时本扩展自挂的 widget；有 todo 时始终 false（摘要走右侧文本） */
	let selfWidgetMounted = false;
	let selfWidgetRequestRender: (() => void) | undefined;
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

	function makeRuntime(meta: TaskMeta, paths: TaskPaths, agentSpec?: AgentSpec): TaskRuntime {
		// 从磁盘回来的任务要把时间和 token 账补齐，否则状态行只剩“-”和 0；新任务在 start() 里重写 startedAt
		const started = meta.startedAt ? Date.parse(meta.startedAt) : 0;
		const ended = meta.endedAt ? Date.parse(meta.endedAt) : 0;
		return {
			meta,
			dir: paths.dir,
			agentSpec,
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

	/** 历史进度落盘节流表；现在 token/currentTool 只留在内存显示（完成时统一写 meta），表保留用于任务刮擦清理 */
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
			// 回退档也要有 taskDir/tmp：rpc.ts 把 worker 的 TEMP/TMP 指到这里，文本闸按它放行。
			ensureDir(paths.tmp);
			const args = buildChildArgs({
				spec,
				modelArg,
				thinkingArg: resolved.thinkingArg,
				// 重跑另起新会话：同一 session id 会让 Pi 恢复上一轮上下文，与「纯重跑」的设计相反
				sessionId: (rt.meta.fallbacks ?? 0) > 0 ? `${rt.meta.taskId}-f${rt.meta.fallbacks}` : rt.meta.taskId,
				sessionDir: paths.sessions,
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
					// 技能按需发现通道：SUBAGENT=1 marker + SUBAGENT_SKILL_LIB 库根目录清单（agents.ts skillDiscoveryEnv）。
					// 裸 SUBAGENT 不被上面的 ^SUBAGENT_ 过滤器拦，但仍显式写入：marker 的来源是 spawn 侧，不是继承链。
					...skillDiscoveryEnv(),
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
		// deps-guard：守卫报告与依赖树变化在 handle 上（paths.log 仍留一份审计副本）；卷类型不支持 ACL 时每个父会话只提示一次。
		// 该提示是运维信息，走 UI 通道而不注入会话上下文（防御边界不裸给模型）；拿不到 ui 就静默不提示，也不占去重名额。
		const guardUi = lateCtxRead((hostCtx) => hostCtx.ui) ?? widgetUi;
		// 非 Windows 上 deps-guard 的 ACL 层天然缺席，这不是异常；只在 Windows 报“本卷兜底不可用”。
		const guardNotice = guardUi && process.platform === "win32" ? guardNoticeOf(handle) : undefined;
		if (guardNotice) guardUi?.notify?.(guardNotice, "warning");
		// 非 Windows 没有 AppContainer，回退是设计内状态；只对 Windows 上“本该有 ACL 却没生效”提示一次。
		if (process.platform === "win32" && isolationIsFallback(handle.isolation) && !textOnlyNoticeShown) {
			textOnlyNoticeShown = true;
			guardUi?.notify?.("当前任务使用内置命令和路径检查，ACL 隔离未生效。", "warning");
		}
		// 依赖树快照差异（沙箱三章 B）：同样是运维信息，走 UI 不进会话上下文
		const depsNotice = guardUi ? depsChangeNoticeOf(handle) : undefined;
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
		return runtimeAgentSpec(rt, loaded.specs, dir);
	}

	/** 父会话当前的模型（provider/id）；拿不到就 undefined，由调用方退回 agent 定义 */
	function parentModelArgOf(_rt: TaskRuntime): string | undefined {
		const model = ctxOf(_rt).model as { provider?: string; id?: string } | undefined;
		return model?.provider && model?.id ? `${model.provider}/${model.id}` : undefined;
	}

	/** contextWindow 缓存：面板每拍刷新 × 每个任务都会查一次，同一 provider/id 只查一次注册表。
	 *  只缓存查到的正值；查不到不进表（模型可能晚些才注册好，负结果不缓存）。 */
	const contextWindowCache = new Map<string, number>();
	/** 任务模型（provider/id）的上下文窗口 token；模型未知/注册表没有/未配置 → undefined，占用列不渲染。 */
	function contextWindowOf(model: string | undefined): number | undefined {
		if (!model) return undefined;
		const trimmed = model.trim();
		const idx = trimmed.indexOf("/");
		if (idx <= 0) return undefined; // 没有 provider 段或 provider 为空：定位不了，不猜
		const cached = contextWindowCache.get(trimmed);
		if (cached !== undefined) return cached;
		const provider = trimmed.slice(0, idx);
		const id = trimmed.slice(idx + 1);
		// 走 lateCtxRead：浮层可能在 ctx 作废后才刷新，safeRead 把「读不到」降级成 undefined
		const found = lateCtxRead((hostCtx) => hostCtx.modelRegistry.find(provider, id))?.contextWindow;
		if (typeof found === "number" && Number.isFinite(found) && found > 0) {
			contextWindowCache.set(trimmed, found);
			return found;
		}
		return undefined;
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
		if (setState(rt, "reporting")) {
			note(rt, "[report] subagent report accepted");
			if (lateCtxRead((hostCtx) => hostCtx.isIdle()) === false) {
				note(rt, "[delivery] parent is busy; receipt waits for its current step to finish");
			}
		}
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
			const found = await newestQuestion(taskDir);
			if (found) return found;
			await new Promise((done) => setTimeout(done, 100));
		}
		return undefined;
	}

	/** 异步扫最新提问文件（ask_parent 的父侧等待不能每 100ms 同步扫目录/读文件堵事件循环）。 */
	async function newestQuestion(taskDir: string): Promise<{ n: number; question: string; at: string } | undefined> {
		try {
			const dirs = [taskDir, join(taskDir, "qa")];
			const candidates: Array<{ dir: string; name: string; n: number }> = [];
			for (const dir of dirs) {
				let names: string[] = [];
				try {
					names = await readdir(dir);
				} catch {
					continue;
				}
				for (const name of names) {
					const hit = QUESTION_FILE_RE.exec(name);
					if (hit) candidates.push({ dir, name, n: Number(hit[1]) });
				}
			}
			candidates.sort((a, b) => b.n - a.n);
			for (const { dir, name, n } of candidates) {
				try {
					const parsed = JSON.parse(await readFile(join(dir, name), "utf8")) as { question?: unknown; at?: unknown };
					if (!parsed || typeof parsed.question !== "string") continue;
					return {
						n,
						question: parsed.question,
						at: typeof parsed.at === "string" ? parsed.at : new Date().toISOString(),
					};
				} catch {
					/* 半截/坏文件：继续找下一份 */
				}
			}
			return undefined;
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

	function deliveryErrorText(error: unknown): string {
		const raw = error instanceof Error ? error.message : String(error ?? "unknown error");
		const flat = raw.replace(/\s+/g, " ").trim();
		return flat.length > 200 ? `${flat.slice(0, 199)}…` : flat || "unknown error";
	}

	/** sendMessage 成功返回（已交宿主队列/会话）才算 delivered，但不等于父模型已消费。 */
	function markDeliveryQueued(rt: TaskRuntime): void {
		rt.meta.delivered = true;
		rt.meta.deliveryQueuedAt = new Date().toISOString();
		delete rt.meta.deliveryError;
		delete rt.meta.deliveryFailedAt;
		persist(rt);
		const parentBusy = lateCtxRead((hostCtx) => hostCtx.isIdle()) === false;
		note(
			rt,
			parentBusy
				? "[delivery] handed to parent session; parent is busy, receipt waits for the next step"
				: "[delivery] handed to parent session; awaiting model consumption",
		);
	}

	/** Injector 同步发送失败：写进 meta 并在首次失败时提示用户；重试成功会清掉错误标记。 */
	function recordDeliveryFailure(rt: TaskRuntime, error: unknown): void {
		const message = deliveryErrorText(error);
		const first = !rt.meta.deliveryError;
		rt.meta.deliveryError = message;
		rt.meta.deliveryFailedAt = new Date().toISOString();
		rt.meta.deliveryAttempts = (rt.meta.deliveryAttempts ?? 0) + 1;
		persist(rt);
		if (first) {
			note(rt, `[delivery] send failed: ${message}; retrying`);
			notify(widgetUi, `subagent ${rt.meta.taskId}: receipt delivery failed (${message}); retrying`, "warning");
		}
	}

	/** 检测父代理请求里是否已经带上了子代理完成回执（custom 消息里的 <subagent id=...>）。 */
	function markDeliveryConsumedFromMessages(messages: unknown): void {
		if (!Array.isArray(messages)) return;
		const pending = new Map<string, TaskRuntime>();
		for (const rt of tasks.values()) {
			if (rt.meta.deliveryQueuedAt && !rt.meta.deliveryConsumedAt) pending.set(rt.meta.taskId, rt);
		}
		if (pending.size === 0) return;
		for (let i = messages.length - 1; i >= 0 && pending.size > 0; i -= 1) {
			const raw = messages[i] as { customType?: unknown; content?: unknown } | null | undefined;
			if (!raw || typeof raw.customType !== "string" || !raw.customType.startsWith("subagent-")) continue;
			let text = "";
			if (typeof raw.content === "string") text = raw.content;
			else if (Array.isArray(raw.content)) {
				text = raw.content
					.map((part) => {
						if (typeof part === "string") return part;
						if (part && typeof part === "object" && typeof (part as { text?: unknown }).text === "string") {
							return (part as { text: string }).text;
						}
						return "";
					})
					.join("\n");
			}
			if (!text) continue;
			const re = /<subagent\s+[^>]*\bid="([^"]+)"/g;
			let match: RegExpExecArray | null;
			while ((match = re.exec(text)) !== null) {
				const taskId = match[1];
				if (!taskId) continue;
				const rt = pending.get(taskId);
				if (!rt) continue;
				rt.meta.deliveryConsumedAt = new Date().toISOString();
				persist(rt);
				note(rt, "[delivery] parent model consumed receipt");
				pending.delete(taskId);
			}
		}
	}

	// ── 收尾 ──────────────────────────────────────────────────────

	// 收尾信号：置终态的同一步唤醒等待者，别再叠一层轮询（上游 watch 800ms 一拍，
	// 定时问只会空转）。超时只当兜底，兜的是没走 finish 的落终态路径。
	const settleBus = createSettleBus();
	const signalSettled = (rt: TaskRuntime): void => settleBus.signal(rt.meta.taskId);

	// 在飞的 finalize 登记表：删除任务前等收尾落账结束，避免 persist 把删掉的目录重建出来
	const finalizing = new Map<string, Promise<void>>();

	const statusOps = createStatusOps({
		tasks,
		order,
		queue,
		running: () => running,
		finalizing,
		scope: () => scope,
		rootsOf: (current) => scopeRoots(current),
		persist: (rt) => persist(rt),
		finish: (rt, state, reason, opts) => finish(rt, state, reason, opts),
		signalSettled: (rt) => signalSettled(rt),
		budgetSpan: (rt) => budgetSpan(rt),
	});
	// 连续 status 轮询的硬闸：连续计数只在「另一个工具调用 / 新 agent run / 新用户输入」时清零。
	// codemode 容器本身不算模型意图（它调用的嵌套工具会各自过这个钩子），否则每次查状态都会自己清零。
	// 嵌套调用带回 parentToolCallId，工具名就是注册名（codemode → executeTool(name)）；
	// 不是 status 的任何调用（含 subagent 派发与 resume/merge 等其它 op）都把计数清零。
	pi.on("tool_call", (event) => {
		if (!event.parentToolCallId && event.toolName === "codemode") return;
		const input = event.input as { op?: unknown } | undefined;
		if (event.toolName === "subagent_ops" && input?.op === "status") return;
		statusOps.resetPollGuard();
	});
	pi.on("agent_start", () => statusOps.resetPollGuard());
	pi.on("input", () => statusOps.resetPollGuard());
	// 父代理下一次模型请求真正带上完成回执时，把投递状态从“已交给宿主”推进到“已被消费”。
	pi.on("context", (event) => {
		try {
			markDeliveryConsumedFromMessages((event as { messages?: unknown } | undefined)?.messages);
		} catch {
			/* 只读观察，失败不影响请求 */
		}
	});

	const mergeOp = createMergeOp(statusOps);
	// 正在被 resume 接手的任务：在此之前已发起的收尾不得再投停止回执（见 finishInjectionIsCurrent）
	const resuming = new Set<string>();
	const resumeOps = createResumeOps({
		tasks,
		order,
		queue,
		finalizing,
		resuming,
		statusOps,
		makeRuntime: (meta, paths) => makeRuntime(meta, paths),
		persist: (rt) => persist(rt),
		pump: () => pump(),
		refreshWidget: (ui, force) => refreshWidget(ui, force),
		newestQuestion: (dir) => newestQuestion(dir),
	});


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

	function finish(rt: TaskRuntime, state: TaskState, reason?: string, opts?: { silent?: boolean; deliver?: boolean }): Promise<void> {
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
		refreshWidget(undefined, true); // 收尾时先清一次旧摘要；待父消费/投递重试的任务由后续 tick 按 widgetRows 显示
		// 收尾的 git 与注入全部放异步：导出补丁要跑 git（~0.2s），同步会把 TUI 卡一下。
		// .catch 兜底：既有调用点不 await，返回值被忽略时不能冒出 unhandled rejection
		const taskId = rt.meta.taskId;
		const done = finalizeOps.finalize(rt, state, elapsed, paths, opts).catch(() => {}).finally(() => {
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
	 * 守卫报告在句柄构造时已算好（rpc.ts 的 ChildHandle.guardReport）→ deps-guard 的 ACL 缺席提示：
	 * 父会话 id 去重后返回文案；无报告 / 本会话已提示过都安静返回 undefined。
	 */
	function guardNoticeOf(handle: ChildHandle): string | undefined {
		const report = handle.guardReport;
		return report ? aclUnavailableNotice(report, scope?.parentSid ?? "unknown") : undefined;
	}

	/**
	 * 句柄上的依赖树变化提示：同一句话本会话只提示一次；无变化就安静返回 undefined。
	 */
	const depsNoticed = new Set<string>();
	function depsChangeNoticeOf(handle: ChildHandle): string | undefined {
		const line = handle.depsNotice?.trim();
		if (!line || depsNoticed.has(line)) return undefined;
		depsNoticed.add(line);
		return line;
	}

	// ── widget ────────────────────────────────────────────────

	// ── 预检文案 ────────────────────────────────────────

	/**
	 * 显示端探测（每次 refresh 都问一次）：todo 只在 widget 挂着时认领右侧文本。
	 * 有 todo → 摘要拼进它末行右侧；todo 空表摘掉（或没装，如发布包用户）→ 本扩展自己挂一行。
	 * probe 自带运行期存活判断：/reload 后旧 todo 即使漏了解绑，也不会让这里误以为还有显示端。
	 */
	function todoConsumesStatusRow(): boolean {
		return hasStatusRowConsumer();
	}

	/** 摘掉本扩展自挂的 widget；force 连宿主里可能残留的同名 key 一起清（session_start）。 */
	function unmountSelfWidget(force = false): void {
		if (!selfWidgetMounted && !force) return;
		selfWidgetMounted = false;
		selfWidgetRequestRender = undefined;
		try {
			widgetUi?.setWidget?.(WIDGET_KEY, undefined);
		} catch {
			/* 会话已关闭/已被宿主换掉：清不掉就算了 */
		}
	}

	/** 没有 todo 时自己挂一行摘要；渲染回调每次读当前 rows，不用重建组件。 */
	function mountSelfWidget(): void {
		// 没有 todo 消费右侧文本：把可能残留的推串清掉，避免之后 reload 出 todo 时冒出旧摘要。
		setRightText(undefined);
		pushedRight = false;
		if (!widgetUi || typeof widgetUi.setWidget !== "function" || selfWidgetMounted) return;
		widgetUi.setWidget(WIDGET_KEY, (tui, theme) => {
			widgetPaint = theme;
			selfWidgetRequestRender = () => tui.requestRender();
			return {
				render: (width: number) => renderWidget(widgetRows(order, tasks), widgetPaint ?? NO_PAINT, width),
				invalidate: () => {},
			};
		});
		selfWidgetMounted = true;
	}

	// todo 挂载/摘除时立刻切换，不等下一次 tick（否则最多 1s 会出现两行）。
	const releaseStatusRowChange = bindStatusRowChange(() => refreshWidget());

	/**
	 * 摘要的推/清。paint 在首次拿到 ui 时从 ui.theme 捕获；文本模式（print / ACP）下 setWidget 不存在、
	 * 注册表只存不显示，两条路径都是零副作用。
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
			lastSignature = "";
			unmountSelfWidget(force);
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

		// 显示端可能中途变化（todo 建表挂载 / 全完成摘除），先探测再走签名闸门。
		const consumer = todoConsumesStatusRow();
		const modeChanged = consumer !== todoStatusRow;
		todoStatusRow = consumer;
		const signature = widgetSignature(rows);
		if (!force && !modeChanged && signature === lastSignature) return;
		lastSignature = signature;
		if (consumer) {
			// 有人接右侧文本：确保自挂 widget 已摘，再推当前摘要。
			if (selfWidgetMounted) unmountSelfWidget();
			setRightText(rightText(rows, widgetPaint ?? NO_PAINT));
			pushedRight = true;
			return;
		}
		// 没人接：本扩展自己挂一行；挂上后只需按签名变化 requestRender。
		if (selfWidgetMounted) {
			if (pushedRight) {
				setRightText(undefined);
				pushedRight = false;
			}
			selfWidgetRequestRender?.();
			return;
		}
		mountSelfWidget();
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

	const finalizeOps = createFinalize({
		handles,
		injector,
		resuming,
		injectionQueuedTaskIds,
		shuttingDown: () => shuttingDown,
		claimInjection: (rt, attempt) => claimInjection(rt, attempt),
		releaseInjection: (rt, token) => releaseInjection(rt, token),
		markDeliveryQueued: (rt) => markDeliveryQueued(rt),
		recordDeliveryFailure: (rt, error) => recordDeliveryFailure(rt, error),
		persist: (rt) => persist(rt),
		releaseSlot: () => {
			running = Math.max(0, running - 1);
			pump();
		},
	});
	const dropOp = createDropOp({
		statusOps,
		queue,
		tasks,
		order,
		handles,
		sinks,
		lastMetaWrite,
		fallbackNoticeShown,
		finalizing,
		scope: () => scope,
		finish: (rt, state, reason, opts) => finish(rt, state, reason, opts),
		signalSettled: (rt) => signalSettled(rt),
		persist: (rt) => persist(rt),
		emitBusy: () => emitBusy(),
		knownRootsOf: (root) => knownRootsOf(root),
	});
	const watchOps = createWatchOps({
		tasks,
		order,
		statusOps,
		rev: () => watchRev,
		contextWindowOf,
	});
	const recoverOps = createRecover({
		tasks,
		order,
		injectionQueuedTaskIds,
		injector,
		instanceId: INSTANCE_ID,
		scopeRoots: (current) => scopeRoots(current),
		knownRootsOf: (root) => knownRootsOf(root),
		makeRuntime: (meta, paths) => makeRuntime(meta, paths),
		claimInjection: (rt, attempt) => claimInjection(rt, attempt),
		releaseInjection: (rt, token) => releaseInjection(rt, token),
		markDeliveryQueued: (rt) => markDeliveryQueued(rt),
		recordDeliveryFailure: (rt, error) => recordDeliveryFailure(rt, error),
	});
	const dispatchOps = createDispatch({
		specs: loaded.specs,
		tasks,
		order,
		queue,
		running: () => running,
		setDispatchCtx: (c) => {
			dispatchCtx = c;
		},
		refreshWidget: (ui) => refreshWidget(ui),
		ensureScope: (c) => ensureScope(c),
		nextRunId: () => nextRunId(),
		makeRuntime: (meta, paths, spec) => makeRuntime(meta, paths, spec),
		persist: (rt) => persist(rt),
		pump: () => pump(),
		registerArtifactOnce: (current) => registerArtifactOnce(current),
		registerBaseOnce: (base, current) => registerBaseOnce(base, current),
	});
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

	/**
	 * 终态任务的内存上限：活跃/未投递/收尾中/注入中/续跑中的不动；超上限先淘汰最老的已投递终态 runtime。
	 * 任务目录、meta、index 行仍在盘上，subagent_ops(resume/drop) 与本进程状态查询仍可按 id 重新落回磁盘路径。
	 */
	function pruneRetainedTasks(): void {
		const protectedIds = new Set<string>([...handles.keys(), ...finalizing.keys(), ...injectionQueuedTaskIds, ...resuming]);
		const evict = pickEvictableTaskIds(order, tasks, { maxRetained: MAX_RETAINED_TASKS, protectedIds });
		if (evict.length === 0) return;
		const evictSet = new Set(evict);
		for (const taskId of evict) {
			const scratch = sinks.get(taskId);
			if (scratch) {
				// 丢弃未写日志，防止晚到 flush 给已离开任务表的任务继续写文件；issued 保留（目录还在盘上，防本进程重发同号）
				scratch.out.clear();
				scratch.err.clear();
			}
			sinks.delete(taskId);
			lastMetaWrite.delete(taskId);
			fallbackNoticeShown.delete(taskId);
			tasks.delete(taskId);
		}
		for (let i = order.length - 1; i >= 0; i -= 1) {
			if (evictSet.has(order[i]!)) order.splice(i, 1);
		}
		bumpWatch();
		emitBusy();
	}

	const tick = setInterval(() => {
		for (const id of order) {
			const rt = tasks.get(id);
			if (!rt) continue;
			if (rt.meta.state !== "running" && rt.meta.state !== "asking" && rt.meta.state !== "nudging" && rt.meta.state !== "final") continue;
			const handle = handles.get(id);
			if (!handle) continue;
			// token/currentTool 是纯展示进度：只留在内存供状态行/面板读取，不每 2s 重写 meta.json + index.json。
			// 崩溃恢复不依赖它们（resume 会清零重算），真正的状态变化由 setState/finish 等路径自己 persist。
			rt.outTokens = (rt.tokenBase ?? 0) + handle.outTokens;
			rt.ctxTokens = handle.ctxTokens;
			rt.currentTool = handle.currentTool;
			rt.currentToolDetail = handle.currentToolDetail;
		}
		flushLogs();
		pruneRetainedTasks();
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
	pi.on("session_shutdown", async () => {
		process.off("exit", onProcessExit);
		releaseStatusRowChange();
		unmountSelfWidget();
		// 本实例的任务级定时器不能等子进程退出回调再清：/reload 后旧实例若晚一步触发，
		// 会拿旧 tasks 算出的忙碌级别发出去，把新实例刚公布的数目盖掉（last-write-wins）。
		for (const rt of tasks.values()) {
			if (rt.timer) clearTimeout(rt.timer);
			if (rt.softTimer) clearTimeout(rt.softTimer);
			if (rt.finalTimer) clearTimeout(rt.finalTimer);
		}
		// injector 的重试定时器是同一类“旧定时器”：停掉后旧运行时不再向已关闭的会话注入；
		// 未回执条目留在 pending，下一次 session_start 的 revive + recover 接手（claim 已在盘上）。
		injector.dispose();
		killAll();
		await workspacePresence.sessionShutdown();
	});

	// ── 工具 ──────────────────────────────────────────────────────


	// 唯一入口 F2：终端把 F 键当 ESC 序列直接透传（\x1bOQ），键盘布局和输入法都不会拦。
	// 不再挂 alt+s 备用键：一个功能占一个键，省下的键位留给别的扩展和终端自己。
	// 用可选调用：早于该 API 的 pi 版本仍能加载扩展，只是没有浮层入口。
	pi.registerShortcut?.("f2", {
		description: SHORTCUT_F2_DESCRIPTION,
		// 没有子代理时按 F2 什么都不做：这个键有反应，就说明真有东西可看。
		handler: (ctx) => (watchOps.watchTasks().length === 0 ? undefined : watchOps.openWatch(ctx)),
	});

	pi.registerCommand("subagents", {
		description: SUBAGENTS_COMMAND_DESCRIPTION,
		handler: (_args, ctx) => watchOps.openWatch(ctx),
	});

	// 第 3 条 C′：prune 是 harness 的自动动作（session_start 同批），模型不为「该清了」付判断成本；
	// 需要人工立刻触发时走 command（用户敲 /），不是 tool（模型选）——不新增 tool、不新增 op、不加参数。
	const SUBAGENT_PRUNE_COMMAND_DESCRIPTION = "手动触发 subagent 分支 prune：删除 orphan/empty/taken 三类分支，把需决断的 leftover/outside 分支交给模型处理";
	pi.registerCommand("subagent-prune", {
		description: SUBAGENT_PRUNE_COMMAND_DESCRIPTION,
		handler: async (_args: string, ctx: ExtensionContext) => {
			await runPrune(ctx);
		},
	});

	// 低权隔离的用户侧入口：只暴露一个动作，不把账户/SID/ACL 细节抛给用户。
	const runSetupAction = async (op: "check" | "install", ctx: ExtensionContext): Promise<string> => {
		const before = await inspectLowPrivSetupAsync();
		if (before.status === "unsupported") return LOWPRIV_UNSUPPORTED_LINE;
		if (op === "check" || before.status === "ready") return formatSetupStatus(before);
		if (!ctx.hasUI) return "低权隔离需要桌面终端执行 /subagent-setup";
		const ok = await ctx.ui.confirm("配置低权隔离？", "需要一次 Windows UAC 授权。");
		if (!ok) return "已保留内置命令和路径检查";
		notify(ctx.ui, "等待 Windows UAC 授权…", "info");
		const run = await runLowPrivSetupAsync();
		const after = await verifyLowPrivSetupAsync();
		const skipNote = setupSkipNote(run.skips);
		if (after.status === "ready") return "低权隔离已启用" + skipNote;
		if (run.ok) return "隔离验证失败" + skipNote + "，已保留内置命令和路径检查";
		return "配置未完成：" + setupErrorNote(run) + skipNote + "，已保留内置命令和路径检查";
	};

	const setupCommand = {
		description: "一键切换低权隔离（就绪→关闭，未就绪→配置并开）",
		handler: async (args: string, ctx: ExtensionContext) => {
			const mode = args.trim().toLowerCase();
			const report = await inspectLowPrivSetupAsync();
			const action = mode === "off" ? "off" : mode === "on" ? (report.status === "unsupported" ? "unsupported" : "install") : setupActionFor(report.status);
			if (action === "unsupported") {
				notify(ctx.ui, LOWPRIV_UNSUPPORTED_LINE, "info");
				return;
			}
			if (action === "off") {
				const off = disableLowPrivSetup();
				notify(ctx.ui, off.line, "warning");
				return;
			}
			const line = await runSetupAction("install", ctx);
			notify(ctx.ui, line, line === "低权隔离已启用" ? "info" : "warning");
		},
	};
	pi.registerCommand("subagent-setup", setupCommand);

	pi.registerTool({
		name: "subagent",
		label: "Subagent",
		// codemode 命名空间：每轮只见一行 catalog，工具描述与 roster 在 api("subagent") 时才取。
		exposure: "codemode",
		namespace: SUBAGENT_NAMESPACE,
		description: subagentToolDescription(rosterText, issueText),
		promptSnippet: SUBAGENT_TOOL_PROMPT_SNIPPET,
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
							delivery: Type.Optional(
								Type.Union([Type.Literal("steer"), Type.Literal("followUp")], { description: PARAM_TASKS_DELIVERY }),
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
			return dispatchOps.dispatch(params, ctx);
		},
	});



	pi.registerTool({
		name: "subagent_ops",
		label: "Subagent ops",
		exposure: "codemode",
		namespace: SUBAGENT_NAMESPACE,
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
					return statusOps.opStatus();
				case "interrupt":
					if (p.taskId === undefined) return out("op interrupt requires taskId", true);
					return statusOps.opInterrupt(p.taskId);
				case "resume":
					return resumeOps.opResume({ taskId: p.taskId, note: p.note }, ctx);
				case "reply":
					if (p.taskId === undefined) return out("op reply requires taskId", true);
					return resumeOps.opReply({ taskId: p.taskId, answer: p.answer });
				case "merge":
					if (p.taskId === undefined) return out("op merge requires taskId", true);
					return mergeOp.opMerge({ taskId: p.taskId, paths: p.paths });
				case "drop":
					if (p.taskId === undefined) return out("op drop requires taskId", true);
					return dropOp.opDrop(p.taskId);
				default:
					return out(`unknown op: ${p.op ?? "(none)"} — ops: status / interrupt / resume / reply / merge / drop`, true);
			}
		},
	});

	// ── 崩溃恢复（task-04） ──────────────────────────────────────


	/**
	 * 用户手动触发入口（command，不是 tool）：与 session_start 同一套判据，但**全量**扫描账本里的外会话根。
	 * 启动巡检为了不阻塞开机按 cursor 轮转取窗口；手动命令若也只看一个窗口，会漏掉窗口外那些
	 * 刚在开机摘要里被点名的分支（提示 3 条、/subagent-prune 却说 nothing needs a decision）。
	 * 手动命令不传 cursorFile：既扫全量，也不扰动启动巡检的轮转位置。
	 */
	async function runPrune(ctx: ExtensionContext): Promise<void> {
		const scope = ensureScope(ctx);
		const agentBase = agentDir();
		const foreign = await foreignSessionRoots({
			indexFile: join(agentBase, ARTIFACT_INDEX),
			current: scopeRoots(scope),
			limit: Number.MAX_SAFE_INTEGER,
		});
		const own = scopeRoots(scope);
		const roots = [...new Set([...own, ...foreign.flatMap((fr) => indexRoots(fr))])];
		const res = await pruneTaskBranches(ctx.ui, roots, new Set(own), { verbose: true, notify: "none" });
		const prompt = renderPrunePrompt(res, { cwd: ctx.cwd });
		if (!prompt) {
			ctx.ui?.notify?.("subagent-prune: nothing needs a decision", "info");
			return;
		}
		// 注入失败会按 Injector 语义回退 pending 自动重试；成功才给人一行确认，失败首次也提示
		let pruneFailureNotified = false;
		void injector
			.queue("subagent-prune", prompt, {
				onFailure: (error) => {
					if (pruneFailureNotified) return;
					pruneFailureNotified = true;
					ctx.ui?.notify?.(`subagent-prune: delivery failed (${deliveryErrorText(error)}); retrying`, "warning");
				},
			})
			.then(() => {
				ctx.ui?.notify?.("subagent-prune: the branch list was handed to the model", "info");
			});
	}


	pi.on("session_start", async (_event: unknown, ctx: ExtensionContext) => {
		// 同实例重新进会话（/new 不换模块）：解除 injector 拦截，未回执条目自动续上退避重试，
		// 否则上一次 session_shutdown 的 dispose 会让整个实例的注入永久哑火。
		injector.revive();
		try {
			dispatchCtx = ctx;
			await recoverOps.recover(ensureScope(ctx));
		} catch {
			/* 恢复失败不该拖死启动 */
		}
		pruneRetainedTasks();
		// 恢复完就把“还有几个在跑”重新公布一次：/reload 后新实例从 0 起步，而盘上未终态的任务
		// 已经恢复进 tasks（下表）——不广播的话，消费者（todo）会一直以为空闲，拿“等待期不催收”
		// 这份保护当不存在。
		emitBusy();
		// 低权隔离自检：启动时就提示，而不是等第一次只读任务已经跑成 text-only 才提示。
		// 只做便宜检查（不 spawn bridge 验凭据）；凭据缺失由 /subagent-setup 的完整检查兜底。
		// 非 Windows 没有 AppContainer：这不算“没启用”，不提示 /subagent-setup。
		if (ctx.hasUI && lowPrivSupported()) {
			const isolation = inspectLowPrivSetup(process.env, { probeCredentials: false });
			notify(ctx.ui, isolation.status === "ready" ? SETUP_READY_NOTICE : formatSetupStatus(isolation), "warning");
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
					await pruneTaskBranches(ctx.ui, [...new Set([...roots, ...foreign.flatMap((fr) => indexRoots(fr))])], new Set(roots), { notify: "summary" }).catch(() => {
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
		// 用 force 清一次上一任留下的右侧文本与自挂 key；具体走哪条路由 refreshWidget 动态探测。
		refreshWidget(ctx.ui, true);
		try {
			await workspacePresence.sessionStart(ctx);
		} catch {
			/* 工作区感知是旁路，不阻塞启动 */
		}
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
				const queued = injector.queue(customTypeOf(rt.meta.spec.agent), renderRecovered(rt, rt.dir), {
					onFailure: (error) => recordDeliveryFailure(rt, error),
					delivery: rt.meta.spec.delivery,
				});
				void queued
					.then(() => {
						markDeliveryQueued(rt);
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
