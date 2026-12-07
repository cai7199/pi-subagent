/**
 * 会话根扇出与启动清扫：分支清扫、结束态任务清扫、孤儿子进程收尾。
 *
 * 这里只放不持有扩展状态的纯过程；`subagentExtension` 负责把它们串进 session_start。
 */

import { existsSync, readdirSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { agentDir } from "../lib/agent-dir.ts";
import { ARTIFACT_INDEX } from "../lib/artifacts.ts";
import { deleteBranchInHead } from "./git.ts";
import { killTreeByPid } from "./rpc.ts";
import { isProcessAlive, looksLikeReusedPid, processStartTimeMsAsync, readIndex, readMeta, readOwnerLock, taskPaths } from "./state.ts";
import { TERMINAL_STATES } from "./types.ts";
import { branchName, cleanupHasActiveOwner, sessionRootsOf } from "./worktree.ts";

/**
 * 读侧要扫的全部任务根，三路合流（任何一路缺失都不影响其它路）：
 * 1. 会话根本身；
 * 2. 本会话 index.json 里记的 root（任务目录跟被派活仓库走；旧数据无 root → 该根本身）；
 * 3. 产物账本 `subagent-artifacts.jsonl` 里本会话登记过的根——cwd 换过仓库、或本次启动的根与上次不同时，
 *    index.json 根本读不到，只有账本还记着任务落在哪。
 */
export function indexRoots(root: string): string[] {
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
export function repoBasesOf(roots: readonly string[]): string[] {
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

export function trackSweep<T>(p: Promise<T>): Promise<T> {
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
export async function killOrphanChild(dir: string): Promise<string | null> {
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
