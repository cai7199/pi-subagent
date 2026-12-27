/**
 * subagent 扩展 · 类型契约
 *
 * 本文件是后续任务（02 worktree / 03 child tools / 04 nudge / 05 sandbox）的唯一接入面基线，
 * 新增字段只许追加，不许改既有字段语义。
 */

export type TaskState =
	| "queued"
	| "starting"
	| "running"
	| "asking"
	| "nudging"
	| "reporting"
	| "final"
	| "done"
	| "fail"
	| "timeout"
	| "aborted";

/** 终结态集合：进入后不再推进 */
export const TERMINAL_STATES: ReadonlySet<TaskState> = new Set<TaskState>([
	"done",
	"fail",
	"timeout",
	"aborted",
]);

/**
 * 终结态没有出口；`queued` 只能进 `starting`（或直接取消）。
 */
export const TRANSITIONS: Readonly<Record<TaskState, readonly TaskState[]>> = {
	queued: ["starting", "aborted"],
	starting: ["running", "fail", "timeout", "aborted"],
	running: ["asking", "nudging", "reporting", "final", "done", "fail", "timeout", "aborted"],
	asking: ["running", "nudging", "reporting", "final", "done", "fail", "timeout", "aborted"],
	nudging: ["running", "reporting", "final", "done", "fail", "timeout", "aborted"],
	reporting: ["final", "done", "fail", "timeout", "aborted"],
	// 收尾期：非终态——窗口内交报告走 done，过期没交落 timeout/fail，仍可取消
	final: ["reporting", "done", "fail", "timeout", "aborted"],
	done: [],
	fail: [],
	timeout: [],
	aborted: [],
};

export function canTransition(from: TaskState, to: TaskState): boolean {
	return TRANSITIONS[from].includes(to);
}

/** 完成回执投递方式：steer（默认，下一模型步骤插入）或 followUp（等父代理自然收尾时再收）。 */
export type SubagentDelivery = "steer" | "followUp";

export interface TaskSpec {
	agent: string;
	prompt: string;
	/** 绝对路径；带 worktree 的 agent 在 start() 里被改写为 worktree 路径 */
	cwd: string;
	thinking?: string;
	/** 派发时选定的完成回执投递方式；缺省（旧 meta）按 steer。随 meta 落盘，recover / resume 继承。 */
	delivery?: SubagentDelivery;
	/** 是否给这个任务拉 worktree（来自 agent frontmatter；worker 为 true） */
	worktree?: boolean;
	/** 声明的改动范围（brief.paths，仓根相对、斜杠归一化）：仅 worker 任务有；merge 的 paths 缺省即取它，
	 * 唤醒消息据此对账越界改动；随 meta.json 落盘，resume / recover 自动继承（prepareRevive 只重置状态字段） */
	paths?: string[];
	/** 派发预检算出的仓库根 key（resolve + 斜杠归一化，worktree.ts repoKeyOf）：同仓范围重叠检测的分组依据 */
	repoKey?: string;
}

export type TaskIsolation = "os-readonly" | "os-write" | "text-only" | "command-guard" | "write";

/** 隔离档的显示标签与回退标记：只作显示/审计，不是安全判据。 */
export const ISOLATION_META: Record<TaskIsolation, { short: string; long: string; fallback: boolean }> = {
	"os-readonly": { short: "os", long: "os-ro", fallback: false },
	"os-write": { short: "wr", long: "os-rw", fallback: false },
	"text-only": { short: "txt", long: "text-only", fallback: true },
	"command-guard": { short: "cmd", long: "command-guard", fallback: true },
	write: { short: "rw", long: "write", fallback: false },
};

/** 回退档判断：未 spawn/恢复前 isolation 可能缺失，按非回退处理。 */
export function isolationIsFallback(iso: TaskIsolation | undefined): boolean {
	return iso !== undefined && ISOLATION_META[iso].fallback;
}

export interface TaskMeta {
	taskId: string;
	runId: string;
	spec: TaskSpec;
	state: TaskState;
	pid?: number;
	/** 同一 task 的第几次进程；02/04 负责递增，本任务恒为 1 */
	attempt: number;
	/** 催缴次数；本任务恒为 0 */
	nudges: number;
	delivered: boolean;
	/** 回执已交给宿主会话的时间（sendMessage 返回成功；不等于父模型已消费） */
	deliveryQueuedAt?: string;
	/** 父代理模型实际消费到该回执的请求时间（父扩展 context 钩子观测到回执首次进入请求） */
	deliveryConsumedAt?: string;
	/** 投递失败（Injector 捕获的异常）：最近错误、失败时间与累计尝试次数，供状态可观测 */
	deliveryError?: string;
	deliveryFailedAt?: string;
	deliveryAttempts?: number;
	/** worktree 基准 commit；02 写入 */
	base?: string;
	/** worktree 分支名；02 写入 */
	branch?: string;
	/** worktree 目录；02 写入（worker 专用） */
	worktree?: string;
	/** 原仓库顶层目录，merge/drop 用；02 写入 */
	repo?: string;
	/** 任务目录所在的会话根（`<被派活仓库>/.git/subagents/<parentSid>` 一级）：
	 * 跟「被派活那个仓库」走而非会话 cwd 的仓库；旧数据没有此字段——回放/唤醒/分支清扫据此回退会话根 */
	root?: string;
	/** seed 之后的 index tree，导出补丁的基准；02 写入 */
	seedTree?: string;
	/** 建树时带进 worktree 的未提交种子字节数（createWorktree 返回的 seedBytes；0 = 干净树，未建 worktree 为 undefined）；02 写入
	 * 终态回执的 artifacts 展示位与合并回执的 seed 提醒据此报「哪些未提交改动是种子、归主代理」 */
	seedBytes?: number;
	/** 收尾提交时被「写空闸门」还原的已跟踪文件（`commitWorktree` 的 sink 交回）：还原后分支上留的是基线内容，
	 * 回执 artifacts 报出路径，合并时能对出「这份产出缺了哪几处」 */
	wiped?: string[];
	startedAt?: string;
	endedAt?: string;
	sessionFile?: string;
	/** 实际使用的模型（provider/id） */
	model?: string;
	/** 本 attempt 实际使用的隔离档：低权 ACL、纯文本闸、或可写。只作显示/审计，不是安全判据。 */
	isolation?: TaskIsolation;
	isolationReason?: string;
	/** 实际生效的 thinking 等级：任务 → agent 定义 → 父会话 三级解析后的结果 */
	thinking?: string;
	/** 已软催收尾的时间戳（父代理靠它看“已经喊过收尾了”） */
	softAt?: string;
	/** 收尾窗口因 report 被拒而重置的次数（上限 MAX_FINAL_RESETS=1）；父侧 resetFinalWindow 自增并落盘 */
	finalResets?: number;
	warnings?: string[];
	/** 失败原因短语，供注入首行/排障使用 */
	reason?: string;
	/** 连续「自己崩掉」的次数（被打断不算）；done 时清零，用于拦住反复复活 */
	crashStreak?: number;
	/** 崩溃自动重跑的轮数（0/1/2）；attempt>1 不重跑 */
	fallbacks?: number;
	/** 每轮崩溃的退出码（诊断用，与 fallbacks 等长） */
	exitCodes?: number[];
	/** 收尾时的 token 账（重启后仍能显示真实数字） */
	outTokens?: number;
	ctxTokens?: number;
	/** 待回答的提问（子代理 `ask_parent` 写盘后由父侧填入） */
	pending?: { n: number; question: string; at: string };
	/** 收尾自动提交的 sha，用于事后定位该任务在分支上的提交 */
	commit?: string;
	/** 合并成功并回收 worktree 的时间，之后该任务的 worktree 不再可用 */
	mergedAt?: string;
	/** 部分取（dropped > 0）故意保留分支的标记：未选中改动还要靠 `git show <branch>:<path>` 取回；
	 * 合并成功路径在 dropped > 0 时置 true，全取/空补丁/冲突路径不置——清扫（sweepMergedBranches）据此跳过该任务的分支 */
	branchKept?: boolean;
	/** 已落进主检出的路径（累积、去重）；与分支上的全量 diff 比对得出“还剩什么”。
	 * merge 部分取时写入，二次 merge 候选集 = 全量 − takenPaths（已取的不再入候选，避免 git apply 因内容已在工作区而失败）；
	 * 覆盖度据此重算 branchKept（takenPaths 覆盖全量 ⇒ 分支取完即删）。 */
	takenPaths?: string[];
	/** The full patch hash against which takenPaths was accepted. */
	takenPatchSha256?: string;
}

/** 终态任务是否还在等父代理消费回执，或投递失败正在重试；用于 widget/watch/status 保持可见。 */
export function pendingDeliveryOf(
	meta: Pick<TaskMeta, "state" | "deliveryQueuedAt" | "deliveryConsumedAt" | "deliveryError">,
): "awaiting" | "retry" | undefined {
	if (!TERMINAL_STATES.has(meta.state)) return undefined;
	if (meta.deliveryError) return "retry";
	if (meta.deliveryQueuedAt && !meta.deliveryConsumedAt) return "awaiting";
	return undefined;
}

/** 完成回执投递模式；旧 meta 缺省按 steer。 */
export function deliveryModeOf(meta: Pick<TaskMeta, "spec">): SubagentDelivery {
	return meta.spec.delivery === "followUp" ? "followUp" : "steer";
}

/** 终态待投递在 status/widget/F2 里的短标签；followUp 会等父代理自然收尾，显式标出让父代理知道在等什么。 */
export function pendingDeliveryToolLabel(
	meta: Pick<TaskMeta, "spec">,
	delivery: "awaiting" | "retry",
): string {
	const base = delivery === "retry" ? "delivery retry" : "awaiting parent";
	return deliveryModeOf(meta) === "followUp" ? `${base} (followUp)` : base;
}

/** 进程内运行时（不落盘的那部分） */
export interface TaskRuntime {
	meta: TaskMeta;
	/** <root>/<parentSid>/tasks/<taskId> */
	dir: string;
	/** 派发时解析好的 agent 定义快照（仅内存，不落盘）；recover/resume 新建的 runtime 没有它，退回当前名册 */
	agentSpec?: AgentSpec;
	startedAt: number;
	endedAt?: number;

	/** 生成多少 token（跨轮累加）与末轮上下文大小；两者语义不同，勿合一 */
	outTokens: number;
	ctxTokens: number;
	currentTool?: string;
	/** 正在执行的命令摘要（`powershell: npm test`），widget 用 */
	currentToolDetail?: string;
	stderrTail: string;
	/** 跨轮 token 基数：重跑后 handle 的 outTokens 从 0 起算，事件里要加回前几轮 */
	tokenBase?: number;
	/** 人类可读转录（assistant 文本 + 工具调用），收尾写 output.txt */
	transcript: string[];
	timer?: ReturnType<typeof setTimeout>;
	/** 软墙钟：跑到 timeout×SOFT_NUDGE_RATIO 时催一次收尾，与硬超时 timer 分开 */
	softTimer?: ReturnType<typeof setTimeout>;
	/** 本轮是否已软催过（只催一次） */
	softNudged?: boolean;
	/** 收尾期兜底 timer（enterFinal 挂载；finish 时清掉，窗口内交报告就不 abort） */
	finalTimer?: ReturnType<typeof setTimeout>;
	/** 收尾窗口截止时刻（epoch ms）；enterFinal 写入，到点仍无 report 才 abort 落 timeout */
	finalUntil?: number;
	/** 上游自动重试暂停起点（epoch ms）；auto_retry_end 时累计进 pausedMs 后清掉，绝不落盘 */
	retrySince?: number;
	/** 累计的上游重试暂停（ms）；父侧硬/软墙钟据此后移截止点，也随 deadline.txt 传给子侧门；内存态不落盘 */
	pausedMs?: number;
	/** 收尾期因上游自动重试重新挂窗口的次数（内存独立配额 2，不落盘；与 meta.finalResets 的「report 被拒」配额互不占用） */
	finalRetryResets?: number;
	closing: boolean;
	/** 本 attempt 内是否有验收通过、落盘的 report（尝试提交不算） */
	sawReport?: boolean;
	/** 子进程答过 get_state（通信正常）才允许崩溃重跑 */
	readyOk?: boolean;
	/** 重跑换模型：第 2 次用父会话模型 */
	retryModelOverride?: "parent";
	/** 唤醒时覆盖首条 prompt（revive 用） */
	promptOverride?: string;
	/** 连续「无工具调用且未交 report」回合数（内存态，不落盘、重启不计；到 MAX_EMPTY_TURNS 进收尾期） */
	emptyTurns?: number;
	/** 本回合（上次 prompt → 本次 settled）是否出现过工具调用（有则空回合计数清零） */
	turnHadTool?: boolean;
	/** 本回合（上次 prompt → 本次 settled）是否以上游报错结束（stopReason=error）：空回合计数不累加也不清零；内存态不落盘 */
	turnHadError?: boolean;
}

export interface AgentSpec {
	name: string;
	file: string;
	/** 定义来源：内置（contract.ts §10）或本地 md 覆盖 */
	source: "builtin" | "local";
	description: string;
	body: string;
	model?: string;
	thinking?: string;
	tools: string[];
	extensions: string[];
	/** 显式指定的 skill 名称/路径；skillsAll 为真时忽略 */
	skills: string[];
	skillsAll: boolean;
	contextFiles: boolean;
	timeoutMs: number;
	maxOutput: number;
	/** frontmatter `worktree: true` → 每个任务建一棵隔离 worktree（worker 专用） */
	worktree: boolean;
	/** frontmatter `shell: readonly` → 子进程 env 写 SUBAGENT_SHELL=readonly，子侧沙箱据此启用只读白名单；未写等价于 write（不限制） */
	shell?: "readonly" | "write";
	/** frontmatter `soft-nudge: 0.7` → 跑到 timeout 的这个比例就催一次收尾；未写 = timeout 的 50%，写 off/0 关掉 */
	softNudgeRatio?: number;
}

export interface AgentLoadIssue {
	name: string;
	message: string;
}
