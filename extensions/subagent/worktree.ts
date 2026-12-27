/**
 * worker 的 git 隔离：一棵真 worktree、一份 seed 补丁、一份导出补丁，外加 merge/drop。
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";

import { isWorkTreeSync, runRepoGit } from "../lib/repo-ensure.ts";
import { PENDING_SESSIONS_MAX } from "../lib/session-limits.ts";

import {
	abortMerge,
	applyPatch,
	applyPatch3way,
	branchDelete,
	branchTipOf,
	conflictedFiles,
	GitError,
	isCleanApply,
	mergeSquash,
	porcelain,
	revListCount,
	runGit,
	runGitBuffer,
	showToplevel,
	stagedDiffBinary,
	tryGit,
	worktreeAdd,
	worktreePrune,
	writeTree,
} from "./git.ts";
import { ensureDir, isProcessAlive, ownerLockPath, readJson, readMeta, readOwnerLock, removeDir, taskDirFor, taskPaths, writeJson } from "./state.ts";
import { TERMINAL_STATES, type TaskState } from "./types.ts";

/** seed 上限：超过就不派发（全量 diff 太大时灌不进去，也不该灌） */
export const MAX_SEED_BYTES = 20 * 1024 * 1024;

export interface CreateWorktreeOptions {
	/** 派发时的 cwd（仓库内任意目录） */
	repoCwd: string;
	/** <root>/tasks/<taskId> */
	taskDir: string;
	parentSid: string;
	taskId: string;
	maxSeedBytes?: number;
}

export interface WorktreeInfo {
	worktree: string;
	branch: string;
	/** seed 之后的 HEAD（分支起点） */
	base: string;
	/** seed 灌完后的 index tree，导出补丁以它为基准（只含 worker 自己的改动） */
	seedTree: string;
	/** 原仓库顶层目录 */
	repo: string;
	seedBytes: number;
}

export function branchName(parentSid: string, taskId: string): string {
	return `subagents/${parentSid}/${taskId}`;
}

/** 取当前 HEAD 提交（tryGit 语义，永不抛）；无提交的仓库 / 非仓库返回 undefined */
export async function headCommitOf(cwd: string): Promise<string | undefined> {
	const res = await tryGit(["rev-parse", "--verify", "HEAD^{commit}"], cwd);
	return res.ok && res.stdout ? res.stdout : undefined;
}

/**
 * `from..to` 期间上游改过的文件清单（仓根相对、git 的写法）：`git diff --name-only from to`。
 * tryGit 语义、永不抛——缺参数 / 非仓库 / sha 失效一律回 []，调用方不必 try/catch。
 * 只管取数，不判交集：撞车判定在上游的 upstreamConflicts（纯函数，吃这两份清单）。
 */
export async function changedFilesBetween(cwd: string, from: string, to: string): Promise<string[]> {
	if (!from || !to) return [];
	const res = await tryGit(["diff", "--name-only", from, to], cwd);
	if (!res.ok || res.stdout === "") return [];
	return res.stdout
		.split(/\r?\n/)
		.map((line) => line.trim())
		.filter((line) => line !== "");
}

/**
 * 主检出此刻**未提交**的脏文件清单（仓根相对、git 写法）：已改/已暂存 `git diff --name-only HEAD`
 * 与未跟踪 `git ls-files --others --exclude-standard` 的并集（去空行、去重、保持出现顺序）。
 * 与 changedFilesBetween 互补：后者只看 commit，而 subagent_ops(op:"merge") 用 `git apply` 落盘、**不提交**——
 * 上一个任务刚合进来（或你自己没提交）的改动在 HEAD 上完全看不见，只有这条通路取得到。
 * tryGit 语义、永不抛：一条命令失败只少那一半清单，两条都失败回 []。
 * 不用 `git status --porcelain`：它的输出要解析引号路径与 `old -> new` 的 rename 记法，两条 name-only 更省事。
 */
export async function dirtyFilesOf(cwd: string): Promise<string[]> {
	const [tracked, untracked] = await Promise.all([
		tryGit(["diff", "--name-only", "HEAD"], cwd),
		tryGit(["ls-files", "--others", "--exclude-standard"], cwd),
	]);
	const out: string[] = [];
	const seen = new Set<string>();
	for (const res of [tracked, untracked]) {
		if (!res.ok || res.stdout === "") continue;
		for (const line of res.stdout.split(/\r?\n/)) {
			const p = line.trim();
			if (p === "" || seen.has(p)) continue;
			seen.add(p);
			out.push(p);
		}
	}
	return out;
}

/**
 * 派发前预检：worker 必须落在 git 工作树里。真建树在 `start()` 里做，这里只为把
 * 「派错目录」提前到派发那一刻报错——否则要等到子进程阶段才失败。
 */
export function isWorkTree(cwd: string): boolean {
	return isWorkTreeSync(cwd);
}

function assertRepo(cwd: string): void {
	if (!isWorkTree(cwd)) throw new Error(`not a git repository: ${cwd} (a worker must be dispatched into one)`);
}

/**
 * 建 worktree + 灌 seed。
 * 任何一步失败都会把 worktree / 分支 / 目录清干净再抛出，调用方据此拒绝派发。
 */
export async function createWorktree(opts: CreateWorktreeOptions): Promise<WorktreeInfo> {
	assertRepo(opts.repoCwd);
	const toplevel = await showToplevel(opts.repoCwd);
	const base = (await tryGit(["rev-parse", "--verify", "HEAD^{commit}"], opts.repoCwd)).stdout;
	// `rev-parse HEAD` 在未出生的仓库里会把字面量 "HEAD" 打到 stdout 并退出 128，
	// 光判 stdout 非空会误信基线存在，接下来 `git diff HEAD` 才以 exit 128 崩掉。
	if (!base) {
		throw new Error(
			`the repository has no commits yet (no HEAD), so no worktree can be created for a subagent: ${opts.repoCwd} — commit a baseline first, or point cwd at a repository that has commits`,
		);
	}

	const worktree = join(opts.taskDir, "worktree");
	const branch = branchName(opts.parentSid, opts.taskId);
	const seedPath = join(opts.taskDir, "seed.patch");

	// seed：主工作区未提交的改动（含已暂存 + 已修改，不含 untracked）
	const seed = await runGitBuffer(["diff", "HEAD", "--binary"], opts.repoCwd, { timeoutMs: 300_000 });
	const limit = opts.maxSeedBytes ?? MAX_SEED_BYTES;
	if (seed.length > limit) throw new Error(`seed.patch is ${(seed.length / 1024 / 1024).toFixed(1)}MB, over the ${(limit / 1024 / 1024).toFixed(0)}MB limit; dispatch refused`);
	ensureDir(opts.taskDir);
	writeFileSync(seedPath, seed);

	mkdirSync(opts.taskDir, { recursive: true });
	let seedTree = "";
	try {
		await worktreeAdd(worktree, branch, opts.repoCwd);
		if (seed.length > 0) {
			const applied = await applyPatch3way(seedPath, worktree);
			if (!applied.ok) {
				throw new Error(
					`seed.patch could not be applied to the new worktree (uncommitted changes conflict with HEAD): ${applied.stderr.trim() || "(no stderr)"}`,
				);
			}
		}
		// 把「seed 之后的状态」记成 tree，导出补丁时以它为基准（不建 commit）
		await runGit(["add", "-A"], worktree, { timeoutMs: 300_000 });
		seedTree = await writeTree(worktree);
	} catch (err) {
		await tryGit(["worktree", "remove", "--force", worktree], opts.repoCwd);
		if (existsSync(worktree)) removeDir(worktree);
		await branchDelete(branch, opts.repoCwd);
		await worktreePrune(opts.repoCwd);
		throw err;
	}

	return { worktree, branch: `refs/heads/${branch}`, base, seedTree, repo: toplevel, seedBytes: seed.length };
}

export interface ExportResult {
	patchFile: string;
	statusFile: string;
	patchBytes: number;
	statusLines: number;
}

/** add -A → patch.diff（seedTree → 现在）/ status.txt；worktree 已不存在时返回 undefined */
export async function exportPatch(worktree: string, taskDir: string, seedTree?: string): Promise<ExportResult | undefined> {
	if (!existsSync(worktree)) return undefined;
	const patch = await stagedDiffBinary(worktree, seedTree && seedTree.length > 0 ? seedTree : "HEAD");
	const patchFile = join(taskDir, "patch.diff");
	writeFileSync(patchFile, patch);
	const status = await porcelain(worktree);
	const statusFile = join(taskDir, "status.txt");
	writeFileSync(statusFile, status.length > 0 ? `${status}\n` : "");
	return { patchFile, statusFile, patchBytes: patch.length, statusLines: status.length > 0 ? status.split(/\r?\n/).length : 0 };
}

/**
 * 按路径导出（P1 部分取）：以分支 commit 为右端算 diff（`seedTree..branch -- paths`），在主检出（repoCwd）跑、
 * 不依赖 worktree 在场（worktree 摘后也能收窄）。`--` 必须放在基准之后、路径之前——
 * 用户字符串若以 `-` 开头会被误当选项。
 * 收窄载荷写 patch.apply.diff（全量 patch.diff 不动，始终是全量）；全取时调用方直接用 patch.diff、不写这里。
 * 未选中的改动留在分支上。
 */
export async function exportPatchScoped(
	repoCwd: string,
	branch: string,
	taskDir: string,
	paths: string[],
	seedTree?: string,
): Promise<string | undefined> {
	const against = seedTree && seedTree.length > 0 ? seedTree : "HEAD";
	const scoped = await runGitBuffer(
		["diff", "--binary", `${against}..${branch}`, "--", ...paths],
		repoCwd,
		{ timeoutMs: 300_000 },
	);
	const applyFile = join(taskDir, "patch.apply.diff");
	writeFileSync(applyFile, scoped);
	return applyFile;
}

/**
 * 从分支算全量 diff（`seedTree..branch`，与 exportPatch 同基准）→ patch.diff；worktree 已摘也能用。
 * 第 1 条③「done 以 meta.commit 为基准从分支导」的载体：done 收尾时 commitWorktree 已把全部产出提交到分支，
 * 分支是成果的唯一载体，worktree 只是可重建的检出副本。
 * 不写 status.txt（分支没有工作区可查）；调用方（merge）只取 patch.diff。
 */
export async function exportPatchFromBranch(
	repoCwd: string,
	branch: string,
	taskDir: string,
	seedTree?: string,
): Promise<{ patchFile: string; patchBytes: number }> {
	const against = seedTree && seedTree.length > 0 ? seedTree : "HEAD";
	const patch = await runGitBuffer(["diff", "--binary", `${against}..${branch}`], repoCwd, { timeoutMs: 300_000 });
	const patchFile = join(taskDir, "patch.diff");
	writeFileSync(patchFile, patch);
	return { patchFile, patchBytes: patch.length };
}

/**
 * 按路径导出（worktree 基准，非 done 任务）：worktree 还在（非 done 保留作 resume 载体）但分支没 commit，
 * 只能从 worktree 的 index 算 diff（先 add -A）。与 exportPatchScoped（分支基准，done 用）同载荷（patch.apply.diff），
 * 但 git 跑在 worktree、右端是 index。收窄载荷写 patch.apply.diff，全量 patch.diff 不动。
 * 失败路径对齐 SUB-6（stagedDiffBinary）：add -A / scoped diff 任一失败时 index 已被全部暂存，
 * 用 `read-tree HEAD` 还原（只动 index、不丢 worktree 文件），回执附「已还原 / 还原失败」一行。
 */
export async function exportPatchScopedWorktree(
	worktree: string,
	taskDir: string,
	paths: string[],
	seedTree?: string,
): Promise<string | undefined> {
	if (!existsSync(worktree)) return undefined;
	const against = seedTree && seedTree.length > 0 ? seedTree : "HEAD";
	try {
		await runGit(["add", "-A"], worktree, { timeoutMs: 300_000 });
		const scoped = await runGitBuffer(["diff", "--cached", "--binary", against, "--", ...paths], worktree, {
			timeoutMs: 300_000,
		});
		const applyFile = join(taskDir, "patch.apply.diff");
		writeFileSync(applyFile, scoped);
		return applyFile;
	} catch (err) {
		// add -A 成功后 index 已全量暂存：留着它，后续 merge/status 读到的都是「临时 staged 改动」、逻辑全错。
		// 还原只重写 index（worktree 文件原样），成功路径与 diff 产物格式不变。
		const restore = await tryGit(["read-tree", "HEAD"], worktree);
		const note = restore.ok
			? "index restored to HEAD via `git read-tree HEAD` (worktree files untouched)"
			: `index restore failed: ${(restore.stderr || "").trim() || "(no stderr)"}`;
		if (err instanceof GitError) {
			const detail = err.stderr.trim() || "(no stderr)";
			throw new GitError(err.args, worktree, err.code, `${detail}\n(${note})`);
		}
		throw err;
	}
}

export interface MergeOptions {
	repoCwd: string;
	branch: string;
	branchTip?: string;
	base: string;
	patchFile: string;
	/**
	 * P1 收窄：是否允许整分支 squash 兑底。false = 部分取（存在未选中改动）——
	 * `merge --squash` 会把未选中的改动一并并入主检出，所以 apply 失败时直接返回失败，
	 * worktree 与分支都保留（回执与 worktree 回收由调用方负责）。
	 */
	allowSquashFallback: boolean;
}

export interface MergeResult {
	mode: "apply" | "squash";
	conflicts: string[];
	stderr: string;
	empty?: boolean;
	/** true = 补丁根本没能落下（不是「有冲突待解」） */
	failed?: boolean;
	/** true = 冲突后已用 abortMerge 把主检出清干净（不再停在一个半合并状态） */
	cleaned?: boolean;
}

/** 干净主检出 + worker 有 commit + 全取 → 先试 `merge --squash`（保留 rename/删除语义、一次成功率高） */
export function shouldTrySquashFirst(i: { allowSquashFallback: boolean; ahead: number; mainDirty: boolean }): boolean {
	return i.allowSquashFallback && i.ahead > 0 && !i.mainDirty;
}

/**
 * 合并回主工作区：干净主检出 + worker 有 commit + 全取时先试 `merge --squash`（保留 git 的
 * rename/删除语义、一次成功率高），失败则 `abortMerge` 清干净后回退原有 apply 链路；
 * 脏主检出 / 部分取 / 无 commit 仍走 apply 优先（主检出带着未提交改动时只有直接 apply 能用）。
 */
export async function mergeWorktree(opts: MergeOptions): Promise<MergeResult> {
	assertRepo(opts.repoCwd);
	if (!existsSync(opts.patchFile)) throw new Error(`patch not found: ${opts.patchFile}`);
	if (statSync(opts.patchFile).size === 0) return { mode: "apply", conflicts: [], stderr: "", empty: true };

	// 兼容旧任务保存的短分支名，并始终解析为本地分支，避免同名 tag 歧义。
	const branchRef = opts.branchTip ?? (opts.branch.startsWith("refs/heads/") ? opts.branch : `refs/heads/${opts.branch}`);
	// a：worker 领先多少 commit、主检出是否脏（决定先 squash 还是先 apply）
	const aheadRes = await tryGit(["rev-list", "--count", `${opts.base}..${branchRef}`], opts.repoCwd);
	const ahead = Number.parseInt(aheadRes.stdout, 10) || 0;
	const mainDirty = (await porcelain(opts.repoCwd)).length > 0;

	// b：干净主检出 + 有 commit + 全取 → 先试 merge --squash；失败则清理后回退 apply 链路
	let squashFirst = false;
	if (shouldTrySquashFirst({ allowSquashFallback: opts.allowSquashFallback, ahead, mainDirty })) {
		squashFirst = true;
		const res = await mergeSquash(branchRef, opts.repoCwd);
		if (res.ok) return { mode: "squash", conflicts: [], stderr: res.stderr };
		const cl = await abortMerge(opts.repoCwd);
		if (!cl.ok) {
			return { mode: "apply", conflicts: res.conflicts, stderr: `merge --squash failed, leftovers not cleaned: ${cl.stderr}`, failed: true };
		}
	}

	// c：直接 apply 到工作区（脏主检出时只有它能用）
	const direct = await applyPatch(opts.patchFile, opts.repoCwd);
	if (direct.ok) return { mode: "apply", conflicts: [], stderr: direct.stderr };

	// d：P1 部分取：整分支合并通路关闭（squash 会把未选中改动一并并入），直接失败，worktree / 分支都保留
	if (!opts.allowSquashFallback) return { mode: "apply", conflicts: [], stderr: direct.stderr, failed: true };

	// e：主检出脏 / worker 无 commit 的旧兑底：直接 apply 不行但分支有 commit → 试 squash
	if (!squashFirst && ahead > 0) {
		const r = await mergeSquash(branchRef, opts.repoCwd);
		if (r.ok) return { mode: "squash", conflicts: [], stderr: r.stderr };
		// 失败必须把主检出清干净：留在 MERGING / 半个 unmerged index 上，后续并行合并全在脏 index 上跑。
		const cl = await abortMerge(opts.repoCwd);
		const note = cl.ok ? "merge --squash 冲突 · 已清理（abortMerge）" : `merge --squash 冲突 · 清理失败（abortMerge）：${cl.stderr.trim()}`;
		return {
			mode: "squash",
			conflicts: r.conflicts,
			stderr: [r.stderr.trim(), note].filter(Boolean).join("\n"),
			failed: !cl.ok || (!r.ok && r.conflicts.length === 0),
			cleaned: cl.ok,
		};
	}

	// f：原 3way 尾巴：`--3way` 兑底，冲突时列出冲突文件交给调用方回执
	const three = await applyPatch3way(opts.patchFile, opts.repoCwd);
	if (three.ok) return { mode: "apply", conflicts: [], stderr: three.stderr };
	const conflicts = await conflictedFiles(opts.repoCwd);
	// `apply --3way` 冲突不动 MERGING，但会把 UU 条目留在 index 里：同样得清，否则下一个并行合并
	// 在脏 index 上跑（`abortMerge` 已覆盖“无 merge 但有 unmerged”的情形）。
	const cl = await abortMerge(opts.repoCwd);
	const note = cl.ok ? "3way 冲突 · 已清理（abortMerge）" : `3way 冲突 · 清理失败（abortMerge）：${cl.stderr.trim()}`;
	return {
		mode: "apply",
		conflicts,
		stderr: [direct.stderr.trim(), three.stderr.trim(), note].filter(Boolean).join("\n"),
		failed: !cl.ok || conflicts.length === 0,
		cleaned: cl.ok,
	};
}

export interface DropOptions {
	repoCwd: string;
	worktree: string;
	branch: string;
	taskDir: string;
}

/**
 * removeDir 吞异常（Windows 文件句柄锁等）：杀完子进程立刻删目录可能留尾巴。
 * 删失败后异步等 250ms 再删，最多 3 次重试（总时长 ~750ms，1 秒以内）；
 * 全程 setTimeout 异步，不阻塞事件循环。耗尽后仍留尾巴，由调用方 leftovers 检查报 Drop left behind。
 */
const REMOVE_RETRY_DELAY_MS = 250;
const REMOVE_RETRIES = 3;

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export async function removeDirRetried(dir: string): Promise<void> {
	for (let attempt = 0; ; attempt += 1) {
		removeDir(dir);
		if (!existsSync(dir) || attempt >= REMOVE_RETRIES) return;
		await sleep(REMOVE_RETRY_DELAY_MS);
	}
}

/** 删 worktree → 删分支 → 删任务目录 */
export async function dropWorktree(opts: DropOptions): Promise<void> {
	if (existsSync(opts.worktree)) {
		const res = await tryGit(["worktree", "remove", "--force", opts.worktree], opts.repoCwd);
		if (!res.ok) await removeDirRetried(opts.worktree);
	}
	await branchDelete(opts.branch, opts.repoCwd);
	await worktreePrune(opts.repoCwd);
	if (existsSync(opts.taskDir)) await removeDirRetried(opts.taskDir);
}

/**
 * 结束态任务回收的 TTL（默认 7 天）：(a) done 任务满足整删条件（mergedAt 有值或从未建过 worktree）时再过了这道线，整个任务目录（meta / patch / report 一并）整删。
 * 可唤醒终态（fail / timeout / aborted）不是整删对象，TTL 对它们无效。导出便于测试与后续调参；删除本身走 removeDirRetried（Windows 文件句柄锁时重试）。
 */
export const FINISHED_TASK_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * 可唤醒终态：与 revive.ts 的 INTERRUPTED_STATES（fail / timeout / aborted，被打断的终态集合）同一集合。
 * 这里内联写而非 import revive.ts——新增 worktree → revive 边会造成 worktree → revive → contract → worktree 的循环边
 *（contract → worktree 是有意的既有边，见 contract.ts upstreamConflicts 处注释），模块图保持无环；
 * tests/subagent-worktree.test.mjs 的可唤醒态回收测试是两边不漂的兜底。这批状态回收时一律保留 sessions/ 与任务目录：
 * 会话文件是 resume 找旧台账的地方（revive.ts sessionFileFor → canRevive），删了等于把可唤醒任务废掉。
 */
const RESUMEABLE_STATES: ReadonlySet<TaskState> = new Set(["fail", "timeout", "aborted"]);

/**
 * 结束态任务回收：与 sweepMergedBranches 同批（session_start）触发，逐个 root 的 tasks/ 扫一遍。
 * 判据保守（宁可留、不废可唤醒任务）：
 * (a) state === "done"（含 mergedAt 有值）且 worktree 目录已不在 → 删 sessions/、tmp/ 与 .npm-cache/，保留 report.json / meta.json / patch.diff；
 *     其中 mergedAt 有值（改动已取走）或 meta.worktree 为空（从未建过 worktree，如 explorer 类任务），
 *     且 endedAt 早于 now − FINISHED_TASK_TTL_MS → 连任务目录整删（removeDirRetried）；
 *     有 worktree 字段但未合并的 done 任务只瘦身、不整删（patch.diff 还没取走，整删会把它带走）；
 * (b) 可唤醒终态 fail / timeout / aborted（RESUMEABLE_STATES，与 revive.ts 的 INTERRUPTED_STATES 同一集合）且 worktree 目录已不在 →
 *     只删 tmp/ 与 .npm-cache/，sessions/ 与任务目录一律保留（即使过了 TTL）——resume 还得能走；
 * (c) worktree 仍在时，只回收提交已核实且能由 Git 正常摘除的 done 工作树。
 * .npm-cache/ 是 rpc.ts 指给子进程的 npm 缓存（NPM_CONFIG_CACHE = <taskDir>/.npm-cache，每个任务一份，单份可达数十 MB）：
 * 纯可重下产物，不参与 resume（会话文件与任务目录才是），所以任何结束态回收都清它，下次 npm 运行自建。
 * 逐任务判定，互不影响；缺 meta.json / 读不出的任务跳过（判不了就不动）。永不抛：单任务失败只留残留，下次 session_start 再清。
 */
export async function reclaimFinishedTasks(roots: readonly string[]): Promise<void> {
	for (const root of roots) await reclaimTasksDir(root);
}

async function reclaimTasksDir(root: string): Promise<void> {
	const tasksDir = join(root, "tasks");
	let ids: string[];
	try {
		ids = readdirSync(tasksDir);
	} catch {
		return; // 没有任务目录（从未派发过的会话）：无事可清
	}
	for (const taskId of ids) {
		const taskDir = taskDirFor(root, root, taskId);
		try {
			await reclaimOneTask(taskDir);
		} catch {
			/* 单任务失败不影响其余任务，也不外抛 */
		}
	}
}

export function cleanupHasActiveOwner(taskDir: string, pid?: number): boolean {
	const owner = readOwnerLock(taskDir);
	if (!owner && existsSync(ownerLockPath(taskDir))) return true;
	if (owner && (!Number.isSafeInteger(owner.parentPid) || owner.parentPid <= 0)) return true;
	return isProcessAlive(pid) || isProcessAlive(owner?.parentPid) || isProcessAlive(owner?.childPid);
}

async function reclaimOneTask(taskDir: string): Promise<void> {
	const paths = taskPaths(taskDir);
	const meta = readMeta(paths);
	if (!meta || !TERMINAL_STATES.has(meta.state) || cleanupHasActiveOwner(taskDir, meta.pid)) return;
	if (meta.worktree && existsSync(meta.worktree)) {
		if (meta.state !== "done" || !meta.commit || !meta.branch || !meta.repo) return;
		if (await headCommitOf(meta.worktree) !== meta.commit || await branchTipOf(meta.branch, meta.repo) !== meta.commit) return;
		await reclaimWorktree({ repoCwd: meta.repo, worktree: meta.worktree });
		// Git refuses to remove a dirty worktree. Preserve the whole task in that case.
		if (existsSync(meta.worktree)) return;
	}
	// (b) 可唤醒终态：只删 tmp/ 与 .npm-cache/ 这两个大头；sessions/ 与任务目录一律保留（连过了 TTL 也不整删）——
	// 会话文件是 resume 找旧台账的所在（sessionFileFor → canRevive），删了就是把可唤醒任务废掉
	if (RESUMEABLE_STATES.has(meta.state)) {
		if (existsSync(paths.tmp)) removeDir(paths.tmp);
		if (existsSync(paths.npmCache)) removeDir(paths.npmCache);
		return;
	}
	// (a) done（含 mergedAt 有值）：删 sessions/、tmp/ 与 .npm-cache/（子会话 transcript、临时产物、npm 缓存三个大头），report.json / meta.json / patch.diff 留在原地
	if (meta.state !== "done") return;
	if (existsSync(paths.sessions)) removeDir(paths.sessions);
	if (existsSync(paths.tmp)) removeDir(paths.tmp);
	if (existsSync(paths.npmCache)) removeDir(paths.npmCache);
	// 整删条件：mergedAt 有值（改动已取走）或 meta.worktree 为空（从未建过 worktree，如 explorer 类任务）；
	// 有 worktree 字段但未合并 → 瘦身后的任务目录留着（patch.diff 还没取走，整删会把它带走）
	if (!meta.mergedAt && meta.worktree) return;
	// branchKept（部分取，分支上还留着没取走的 leftover）：任务目录是这条分支的**唯一锚点**——
	// 整删之后 /subagent-prune 只见分支不见任务，会把它当 orphan 删掉，而 leftover 只能 `git show <branch>:<path>` 取，
	// 那是不可逆的丢失（第 2 条）。故一律不整删：sessions/tmp/.npm-cache 已清，目录本身很小。
	if (meta.branchKept === true) return;
	// 过了 TTL 才整删；endedAt 缺失 / 读不出 → 保守跳过整删（sessions/tmp 已清，目录留着不碍事）
	const ended = Date.parse(meta.endedAt ?? "");
	if (!Number.isFinite(ended) || Date.now() - ended <= FINISHED_TASK_TTL_MS) return;
	if (meta.worktree) {
		if (!meta.repo || !meta.branch) return;
		const ref = meta.branch.startsWith("refs/heads/") ? meta.branch : `refs/heads/${meta.branch}`;
		const branch = await runRepoGit(["show-ref", "--verify", "--quiet", ref], meta.repo);
		if (branch.status !== 1) return;
	}
	await removeDirRetried(taskDir);
}

/**
 * 跨会话扇出上限：一次 session_start 最多回收 N 个别的会话的产物根，
 * 按账本顺序轮转（积压分几次启动慢慢清）；账本里连 N 个都不够时一次启动就清完。导出便于测试与调参。
 */
export const FOREIGN_RECLAIM_MAX_ROOTS = PENDING_SESSIONS_MAX; // 与 extension-doctor 的积压阈值同源（lib/session-limits.ts 的 PENDING_SESSIONS_MAX），改那里改两边

export interface ForeignSessionRootsOptions {
	/** artifacts 账本（`<agentDir>/subagent-artifacts.jsonl`）；一行一条 { root, sessionId, sessionFile, at? } */
	indexFile: string;
	/** 本次已经处理过的会话根（本会话 indexRoots + 会话根），再回收它们会重复，故跳过 */
	current: readonly string[];
	/** 轮转状态文件（agentDir 下，JSON `{ cursor }`）；undefined = 不轮转，恒取前 N 条；缺失 / 坏值 = 0 */
	cursorFile?: string;
	/** 单次启动上限，默认 FOREIGN_RECLAIM_MAX_ROOTS */
	limit?: number;
}

/**
 * 解析账本文本里的别的会话根：账本顺序去重；join 会跳出 root 的条目（如 `..`）拒收（双保险，与 acp-session-cleanup 同口径）；
 * 坏行 / 字段不全是跳过该行（账本里可能有别的扩展共用的行）；返回 resolve 后的会话根清单，永不抛。
 */
function parseForeignPairs(text: string, skip: Set<string>): string[] {
	const pairs: string[] = [];
	const seen = new Set<string>();
	for (const line of text.split(/\r?\n/)) {
		if (line.trim() === "") continue;
		let entry: { root?: unknown; sessionId?: unknown };
		try {
			entry = JSON.parse(line) as { root?: unknown; sessionId?: unknown };
		} catch {
			continue;
		}
		if (typeof entry.root !== "string" || entry.root === "") continue;
		if (typeof entry.sessionId !== "string" || entry.sessionId === "") continue;
		const dir = join(entry.root, entry.sessionId);
		if (!repoKeyOf(dir).startsWith(`${repoKeyOf(entry.root)}/`)) continue;
		const key = repoKeyOf(dir);
		if (seen.has(key) || skip.has(key)) continue;
		seen.add(key);
		pairs.push(resolve(dir));
	}
	return pairs;
}

/**
 * 从 artifacts 账本取**本会话**登记过的产物根：`join(root, sessionId)` 就是会话级根（`tasks/` 与 index.json 所在层）。
 * 读侧定位靠它：会话 cwd 换过仓库、或跳仓派活只在账本里留了行时，会话根的 index.json 读不到，
 * 但账本记得每个被派活仓库的 base。口径与 foreignSessionRoots 一致：坏行跳过、跳出 root 的条目拒收、永不抛。
 */
export function sessionRootsOf(indexFile: string, sessionId: string): string[] {
	const roots: string[] = [];
	const seen = new Set<string>();
	let text: string;
	try {
		text = readFileSync(indexFile, "utf8");
	} catch {
		return []; // 没登记过（从未派发）：只有会话根
	}
	for (const line of text.split(/\r?\n/)) {
		if (line.trim() === "") continue;
		let entry: { root?: unknown; sessionId?: unknown };
		try {
			entry = JSON.parse(line) as { root?: unknown; sessionId?: unknown };
		} catch {
			continue;
		}
		if (typeof entry.root !== "string" || entry.root === "") continue;
		if (entry.sessionId !== sessionId) continue;
		const dir = join(entry.root, sessionId);
		if (!repoKeyOf(dir).startsWith(`${repoKeyOf(entry.root)}/`)) continue;
		const key = repoKeyOf(dir);
		if (seen.has(key)) continue;
		seen.add(key);
		roots.push(resolve(dir));
	}
	return roots;
}

/**
 * 从 artifacts 账本取**别的会话**的产物根：`join(root, sessionId)` 即会话级根（`tasks/` 与 index.json 所在层），
 * 调用方把结果喂给 reclaimFinishedTasks，与本次会话同一套三判据回收（worktree 目录还在→不动；
 * 可唤醒终态 fail/timeout/aborted→只清 tmp/；done+（已合并 / 从未建过 worktree）+过 TTL→整删；
 * 正在跑 / 排队的一律碰不到——判据本身保证只拿「确定死透」的东西，跨会话也绝不例外）。
 * - 按账本顺序去重；已在 current 里的条目跳过（不重复回收）；join 会跳出 root 的条目（如 `..`）直接拒收（双保险，与 acp-session-cleanup 同口径）；
 * - 扇出上限 limit：从 cursor 起取连续 limit 条、环绕；cursor 是 cursorFile 里的持久状态，每次启动按取走条数推进——
 *   积压按账本顺序分几次启动慢慢清；账本条目少于 limit 时一趟收完；
 * - 永不抛：账本缺失 / 单行坏 / cursor 读不出都跳过或返回 []，不阻塞启动；cursor 写失败只影响下次窗口位置，不影响本次结果。
 */
export async function foreignSessionRoots(opts: ForeignSessionRootsOptions): Promise<string[]> {
	try {
		let text: string;
		try {
			text = readFileSync(opts.indexFile, "utf8");
		} catch {
			return []; // 没有账本（从未登记过会话）：跨会话回收无事可做
		}
		const pairs = parseForeignPairs(text, new Set(opts.current.map((r) => repoKeyOf(r))));
		if (pairs.length === 0) return [];
		const limit = Math.max(1, opts.limit ?? FOREIGN_RECLAIM_MAX_ROOTS);
		let start = 0;
		if (opts.cursorFile !== undefined) {
			const saved = readJson<{ cursor?: unknown }>(opts.cursorFile);
			const cursor = saved?.cursor;
			start =
				typeof cursor === "number" && Number.isFinite(cursor) && cursor > 0
					? ((cursor % pairs.length) + pairs.length) % pairs.length
					: 0;
		}
		const picked: string[] = [];
		const pickedKeys = new Set<string>();
		for (let i = 0; i < limit && picked.length < pairs.length; i += 1) {
			const idx = (start + i) % pairs.length;
			const key = repoKeyOf(pairs[idx]);
			if (pickedKeys.has(key)) continue; // 条目比 limit 少时环绕去重，不重复取
			pickedKeys.add(key);
			picked.push(pairs[idx]);
		}
		if (opts.cursorFile !== undefined) {
			try {
				writeJson(opts.cursorFile, { cursor: (start + picked.length) % pairs.length });
			} catch {
				/* 轮转状态是尽力而为：写失败只让下次窗口不动，不影响本次结果 */
			}
		}
		return picked;
	} catch {
		return []; // 读账本是尽力而为：任何意外都回 []，不抛给启动路径
	}
}

/**
 * 全取 merge 成功后删分支：全部改动已落主检出，分支成空壳。部分取（dropped > 0）与
 * Empty patch / 冲突回执都不删——未选中改动要靠 `git show <branch>:<path>` 取回。
 * 永不抛（与 reclaimWorktree 同车道）：失败只留残留，由 leftovers 检查报。
 */
export async function deleteMergedBranch(repoCwd: string, branch: string): Promise<void> {
	await branchDelete(branch, repoCwd);
}

/** 读 patch.diff 大小（决定注入消息里要不要提示「补丁很大」） */
export function patchSize(patchFile: string): number {
	try {
		return statSync(patchFile).size;
	} catch {
		return 0;
	}
}

/** 一条 patch.diff 里解析出的文件级改动：A 新增 / M 修改 / D 删除 / R 改名（path 是 b 侧，oldPath 是 a 侧旧名） */
export interface PatchChange {
	path: string;
	status: "A" | "M" | "D" | "R";
	/** `+` 行数；二进制文件为 null */
	added: number | null;
	/** `-` 行数；二进制文件为 null */
	removed: number | null;
	/** 仅 R：a 侧旧名 */
	oldPath?: string;
	/** `+` 侧变更行（已剥 `+`，不含 `+++ ` 行头）；二进制为空数组。只给 promptSurfaces 用 */
	addLines?: string[];
	/** `-` 侧变更行（已剥 `-`，不含 `--- ` 行头）；二进制为空数组。只给 promptSurfaces 用 */
	remLines?: string[];
}

/**
 * 解 git 的 C-quoted 路径（core.quotepath=true 时非 ASCII 会被转义成 `\346\227\245` 形态）：
 * 支持 `\"` `\\` `\a` `\b` `\t` `\n` `\v` `\f` `\r` 与八进制 `\NNN`。
 * 八进制先按**字节**收集、最后整段按 UTF-8 解码——一个汉字是 3 个八进制字节，逐字符解码会出乱码。
 */
function decodeCQuotedPath(raw: string): string {
	const body = raw.startsWith('"') && raw.endsWith('"') && raw.length >= 2 ? raw.slice(1, -1) : raw;
	const bytes: number[] = [];
	const pushText = (s: string): void => {
		for (const ch of s) for (const b of Buffer.from(ch, "utf8")) bytes.push(b);
	};
	const simple: Record<string, number> = {
		a: 0x07,
		b: 0x08,
		t: 0x09,
		n: 0x0a,
		v: 0x0b,
		f: 0x0c,
		r: 0x0d,
		'"': 0x22,
		"\\": 0x5c,
	};
	for (const m of body.matchAll(/\\([0-7]{1,3})|\\([abtnvfr"\\])|([^\\]+)/g)) {
		if (m[1] !== undefined) {
			bytes.push(Number.parseInt(m[1], 8) & 0xff);
			continue;
		}
		if (m[2] !== undefined) {
			const code = simple[m[2]];
			if (code === undefined) pushText(m[2]);
			else bytes.push(code);
			continue;
		}
		pushText(m[3] ?? "");
	}
	return Buffer.from(bytes).toString("utf8");
}

/** 从 pos 开始读一个 C-quoted token（形如 `"a/x\346..."`），返回解码后的文本与结束位置；不是引号开头 → undefined */
function readQuotedToken(text: string, pos: number): { text: string; end: number } | undefined {
	if (text[pos] !== '"') return undefined;
	let i = pos + 1;
	let raw = "";
	while (i < text.length) {
		const ch = text[i];
		if (ch === "\\") {
			raw += ch + (text[i + 1] ?? "");
			i += 2;
			continue;
		}
		if (ch === '"') return { text: decodeCQuotedPath(`"${raw}"`), end: i + 1 };
		raw += ch;
		i += 1;
	}
	return undefined;
}

/** 去掉一个 `a/` 或 `b/` 前缀（只去一个） */
function stripSidePrefix(p: string): string {
	return p.startsWith("a/") || p.startsWith("b/") ? p.slice(2) : p;
}

/** 路径 token：带引号就解码，否则原样（去首尾空白） */
function decodePathToken(raw: string): string {
	const text = raw.trim();
	if (text.startsWith('"')) {
		const q = readQuotedToken(text, 0);
		if (q) return q.text;
	}
	return text;
}

/**
 * 解析 `diff --git <a 侧> <b 侧>` 的两侧路径（去引号、去 `a/` `b/` 前缀）。
 * 引号形态：两侧各自 C-quoted，逐个读出；非引号形态：按 ` b/` 对称切分——
 * 取「` b/` 之后的剩余文本 == 之前的文本」的那个位置（文件名含空格时靠对称性消歧），
 * 对不上（rename 两侧不同）就退回**最后**一个 ` b/`——与旧的贪婪正则一致（旧名里含 ` b/` 时切在正确位置）。
 */
function parseDiffPathPair(body: string): { left: string; right: string } | undefined {
	const text = body.trim();
	if (text === "") return undefined;
	if (text.startsWith('"')) {
		const first = readQuotedToken(text, 0);
		if (!first) return undefined;
		const rest = text.slice(first.end).trimStart();
		if (rest.startsWith('"')) {
			const second = readQuotedToken(rest, 0);
			if (!second) return undefined;
			return { left: stripSidePrefix(first.text), right: stripSidePrefix(second.text) };
		}
		return { left: stripSidePrefix(first.text), right: stripSidePrefix(rest) };
	}
	const rest = text.startsWith("a/") ? text.slice(2) : text;
	let lastIdx = -1;
	for (let i = 0; i < rest.length; i += 1) {
		if (!rest.startsWith(" b/", i)) continue;
		const before = rest.slice(0, i);
		const after = rest.slice(i + 3);
		if (before === after) return { left: before, right: after };
		lastIdx = i;
	}
	if (lastIdx < 0) return undefined;
	return { left: rest.slice(0, lastIdx), right: rest.slice(lastIdx + 3) };
}

/**
 * `--- a/xxx` / `+++ b/xxx` 行里的路径：`/dev/null` → 空串（这一侧不存在）；
 * 带引号就解码；末尾单个 TAB 去掉（路径含空格时 git 会给行头补一个 TAB）。
 */
function parseSideLinePath(rest: string): string {
	if (rest.startsWith('"')) {
		const q = readQuotedToken(rest, 0);
		if (q) return stripSidePrefix(q.text);
	}
	let text = rest;
	if (text.endsWith("\t")) text = text.slice(0, -1);
	if (text === "/dev/null") return "";
	return stripSidePrefix(text);
}

/**
 * 逐行解析 patch.diff：`^diff --git` 开新块，路径取 `b` 侧（rename 两侧不同，`b` 是新名）；
 * 块头含 `new file mode` → A、`deleted file mode` → D、`rename from/to` → R（旧名记入 oldPath），其余 M；
 * 块内数 `+` / `-` 行（排除 `+++ ` / `--- ` 两行头与 `\ No newline at end of file`）；
 * `Binary files … differ` → added/removed 都 null；纯 rename / 纯 mode 变更 → 0/0。
 * 路径解析要扛住两种形态：git C 转义的引号形态（老 patch 文件 / 未加 quotepath=false 时写的）
 * 与原始 UTF-8 形态；文件名含空格时按 ` b/` 对称性切分，不靠猜。
 * 路径优先级：`rename to`（新名）→ 块头 b 侧 → `+++ b/…` → `--- a/…`；全空则整块跳过（不产空路径条目）。
 * patch 文件缺失或读不出 → 返回 []（「没有改动清单」，不回退任何自报值）。
 * `<files>` 注入、report.md `## Changes`、以及后续 `<prompts>` 文案面判定共用这一份解析结果。
 *
 * options.content：是否把 `+`/`-` 行原文存进 addLines/remLines（默认 true，promptSurfaces 靠它算 growth/命中）。
 * 只要 path/计数/status 的调用方（merge 选路径、prune 分类、非 worker 回执）传 false：
 * 大 patch 不再把整段变更行存进内存数组。
 */
export function patchChanges(patchFile: string, options?: { content?: boolean }): PatchChange[] {
	const withContent = options?.content !== false;
	let text: string;
	try {
		text = readFileSync(patchFile, "utf8");
	} catch {
		return [];
	}
	const changes: PatchChange[] = [];
	let cur:
		| {
				status: "A" | "M" | "D" | "R";
				/** 块头 `diff --git` 解析出的 b 侧路径 */
				headerPath: string;
				/** `+++ b/…` 行里的路径（/dev/null → 空） */
				newSide: string;
				/** `--- a/…` 行里的路径（/dev/null → 空） */
				oldSide: string;
				/** `rename from`（旧名）/ `rename to`（新名） */
				renameFrom: string;
				renameTo: string;
				added: number;
				removed: number;
				binary: boolean;
				addLines: string[];
				remLines: string[];
				/** 是否已进入 hunk（行头 `--- `/`+++ ` 只在 hunk 之前算路径） */
				inHunk: boolean;
		  }
		| undefined;
	const commit = (): void => {
		if (cur === undefined) return;
		// 路径优先级：rename to（新名）→ 块头 b 侧 → `+++ b/…` → `--- a/…`
		const path = cur.renameTo || cur.headerPath || cur.newSide || cur.oldSide;
		if (path === "") {
			cur = undefined;
			return;
		}
		const item: PatchChange = {
			path,
			status: cur.status,
			added: cur.binary ? null : cur.added,
			removed: cur.binary ? null : cur.removed,
			addLines: cur.binary ? [] : cur.addLines,
			remLines: cur.binary ? [] : cur.remLines,
		};
		if (cur.renameFrom !== "") item.oldPath = cur.renameFrom;
		changes.push(item);
		cur = undefined;
	};
	for (const line of text.split(/\r?\n/)) {
		if (line.startsWith("diff --git ")) {
			commit();
			const pair = parseDiffPathPair(line.slice("diff --git ".length));
			cur = {
				status: "M",
				headerPath: pair?.right ?? "",
				newSide: "",
				oldSide: "",
				renameFrom: "",
				renameTo: "",
				added: 0,
				removed: 0,
				binary: false,
				addLines: [],
				remLines: [],
				inHunk: false,
			};
			continue;
		}
		if (!cur) continue;
		if (line.startsWith("@@")) cur.inHunk = true;
		if (line.startsWith("new file mode")) cur.status = "A";
		else if (line.startsWith("deleted file mode")) cur.status = "D";
		else if (line.startsWith("rename from ")) {
			cur.status = "R";
			cur.renameFrom = decodePathToken(line.slice("rename from ".length));
		} else if (line.startsWith("rename to ")) {
			cur.status = "R";
			cur.renameTo = decodePathToken(line.slice("rename to ".length));
		} else if (!cur.inHunk && line.startsWith("--- ")) {
			cur.oldSide = parseSideLinePath(line.slice("--- ".length));
		} else if (!cur.inHunk && line.startsWith("+++ ")) {
			cur.newSide = parseSideLinePath(line.slice("+++ ".length));
		} else if (line.startsWith("Binary files ") && line.includes("differ")) cur.binary = true;
		else if (line.startsWith("+") && !line.startsWith("+++")) {
			cur.added += 1;
			if (withContent) cur.addLines.push(line.slice(1));
		} else if (line.startsWith("-") && !line.startsWith("---")) {
			cur.removed += 1;
			if (withContent) cur.remLines.push(line.slice(1));
		}
	}
	commit();
	return changes;
}

/**
 * 乙格式单行（`<files>` 注入与 report.md `## Changes` 共用）：
 * `M path +38 -7`——为 0 的一侧省略（`A` 只有 `+N`、`D` 只有 `-M`，纯 0/0 不带数字）；
 * 二进制写 `bin`；`R` 写 `R old → new`（两侧都显示，行数省略）。位数对齐不做，保持紧凑。
 */
export function formatFileLine(c: PatchChange): string {
	if (c.status === "R") return `R ${c.oldPath ? `${c.oldPath} → ${c.path}` : c.path}`;
	if (c.added === null || c.removed === null) return `${c.status} ${c.path} bin`;
	const counts = `${c.added > 0 ? ` +${c.added}` : ""}${c.removed > 0 ? ` -${c.removed}` : ""}`;
	return `${c.status} ${c.path}${counts}`;
}

/** P1 收窄：`paths` 在全量 patch 里选中了哪些条目（纯函数，吃 `patchChanges` 的同一份解析结果） */
export interface PathSelection {
	/** 未命中任何 patch 条目的 paths 条目（输入顺序）；非空 → merge 直接拒绝，不落任何改动 */
	missing: string[];
	/** patch 里有、`paths` 没覆盖到的条目数；驱动回执 `dropped <n> files` 行与分支去留 */
	dropped: number;
	/** 未覆盖条目的路径清单（patch 顺序）；与 dropped 同集，merge 回执逐条枚举未取走的文件用 */
	droppedPaths: string[];
}

/** 归一化用户输入：Windows 反斜杠转正斜杠、去掉尾随 /（目录前缀统一按无前缀尾比） */
export const toSlashPrefix = (p: string): string => p.replace(/\\/g, "/").replace(/\/+$/, "");

/**
 * 两条路径**范围**是否重叠（对称判定，只用于声明 vs 声明的冲突检测）：精确相等或互为目录前缀
 * （`a === b || a.startsWith(b + "/") || b.startsWith(a + "/")`），两侧先过 toSlashPrefix 归一化，不认 glob。
 * `""` 与 `"."` 表示仓根 = 全仓范围，与任何范围重叠。
 * 注意：判定“某条改动是否被某范围覆盖”不要用它，用定向的 coversPath（对称版会把 `a.ts/x` 也算成命中 `a.ts`）。
 */
export function rangeOverlaps(a: string, b: string): boolean {
	const na = toSlashPrefix(a);
	const nb = toSlashPrefix(b);
	if (na === "" || na === "." || nb === "" || nb === ".") return true;
	return na === nb || na.startsWith(`${nb}/`) || nb.startsWith(`${na}/`);
}

/**
 * 定向命中（裁定②的原语义）：范围 `scope` 是否覆盖路径 `path` —— 精确相等，或 scope 是 path 的目录前缀
 * （`path.startsWith(scope + "/")`），不认 glob；`""` / `"."` = 全仓范围。
 * 不对称：`a.ts/x` 不覆盖 `a.ts`（scope 只能在上层）。改动 vs 范围一律用它。
 */
export function coversPath(scope: string, path: string): boolean {
	const ns = toSlashPrefix(scope);
	const np = toSlashPrefix(path);
	if (ns === "" || ns === ".") return true;
	return ns === np || np.startsWith(`${ns}/`);
}

/**
 * 文件级比较键（**纯函数**，只用于「是否同一个文件」的相等判定）：toSlashPrefix 的斜杠归一再统一小写。
 * 小写口径与 lib/paths.ts 的 pathKey、rpc.ts fsWriteFlags 里的 key 一致（大小写差异 = 同一文件）；
 * 不做 realpath、不做前缀包含——这里比的是具体文件，不是范围。
 */
const comparePathKey = (p: string): string => toSlashPrefix(p).toLowerCase();

/**
 * 撞车求交的公共内核（**纯函数**）：先折 worker 侧成比较键集合，再扫上游侧——同键只留第一次出现的写法，
 * 最终按比较键升序。空串条目忽略。只做文件清单比较，不判交集、不出口径：
 * 撞车判定与文案在上游的 contract.ts（upstreamConflicts / worktreeClashNotice 等，
 * 靠既有 contract → worktree 边反向 import 本函数；文件清单的去重 / 排序留在 worktree 这一侧）。
 */
export function matchedPaths(workerPaths: string[], upstreamPaths: string[]): string[] {
	const mine = new Set<string>();
	for (const p of workerPaths) {
		const key = comparePathKey(p);
		if (key !== "") mine.add(key);
	}
	const hits = new Map<string, string>(); // 比较键 → 上游写法（同键只留第一次出现的写法）
	for (const p of upstreamPaths) {
		const key = comparePathKey(p);
		if (key === "" || !mine.has(key) || hits.has(key)) continue;
		hits.set(key, p);
	}
	return [...hits.keys()].sort().map((key) => hits.get(key) as string);
}

/**
 * 仓库根归一化 key：resolve（补绝对 / 消 `..`）+ 反斜杠转正斜杠 + 盘符小写。
 * ensureRepo 的根是 trim 值（未 resolve）、merge 的 meta.repo 是 resolve 值——两边必须折成同一个 key 才能分组比较。
 * Windows 盘符大小写不敏感（`E:/x` 与 `e:/x` 是同一个盘）：原样保留会把同一仓根劈成两根索引键，
 * 故只折最前盘符、路径其余部分原样（小写整串会影响大小写敏感文件系统的既有索引路径）。
 */
export function repoKeyOf(root: string): string {
	const key = resolve(root).replace(/\\/g, "/");
	return /^[A-Z]:/.test(key) ? `${key[0].toLowerCase()}${key.slice(1)}` : key;
}

/** 声明路径的归属判定结果：锚到仓库根 + 斜杠归一化；越出仓根的条目原样列出 */
export interface DeclaredPathsCheck {
	/** **仓根相对**的条目（输入顺序，正斜杠）——与 patch.diff 里的路径、subagent_ops(op:"merge") 的 paths 入参同一基准 */
	paths: string[];
	/** resolve 后越出仓根的原始输入条目（派发侧据此整条拒派） */
	outOfRoot: string[];
}

/**
 * 把相对（或同仓绝对）声明路径锚到仓库根，越出仓根的单独列出。
 * 输出统一折成**仓根相对**（绝对形式只用于 in/out-of-root 判定）：patch.diff 里的路径与 merge 的
 * paths 入参都是仓根相对，存绝对会让 merge 的默认范围全 miss、越界判定恒真。
 * 纯函数、不碰 git——仓库根由调用方从 ensureRepo 的结果现取（派发预检 2 已算出，零新增 git 调用）。
 */
export function resolveDeclaredPaths(repoKey: string, paths: string[]): DeclaredPathsCheck {
	const key = repoKeyOf(repoKey); // 调用方传 trim 值或 resolve 值都可能，统一折成 key
	const inside: string[] = [];
	const outOfRoot: string[] = [];
	for (const p of paths) {
		const abs = repoKeyOf(resolve(key, p));
		if (abs === key || abs.startsWith(`${key}/`)) {
			// 仓根本身 = 全仓范围，落成 "."；其余折回仓根相对
			inside.push(toSlashPrefix(relative(key, abs)) || ".");
		} else outOfRoot.push(p);
	}
	return { paths: inside, outOfRoot };
}

/**
 * 两个任务（各自仓库根 key + 声明范围）是否范围冲突：不同仓根恒不冲突；
 * 同仓根下任一对声明重叠（精确 / 目录前缀）即冲突。返回冲突对 `[本方, 对方]`（输入顺序）。
 */
export function declarationsConflict(
	keyA: string,
	pathsA: string[],
	keyB: string,
	pathsB: string[],
): Array<[string, string]> {
	if (keyA !== keyB) return [];
	const out: Array<[string, string]> = [];
	for (const a of pathsA) for (const b of pathsB) if (rangeOverlaps(a, b)) out.push([a, b]);
	return out;
}

/**
 * 命中语义（裁定②）：精确 `p === path` 或目录前缀 `path.startsWith(p + "/")`（p 尾随 / 去掉再比），
 * 不做 glob。`paths/` 尾斜杠 = 收该目录下全部；一条都未命中即 missing。
 */
export function selectPatchPaths(changes: PatchChange[], paths: string[]): PathSelection {
	const normalized = paths.map(toSlashPrefix);
	const missing = paths.filter((_, i) => !changes.some((c) => coversPath(normalized[i], c.path)));
	const droppedChanges = changes.filter((c) => !normalized.some((n) => coversPath(n, c.path)));
	return { missing, dropped: droppedChanges.length, droppedPaths: droppedChanges.map((c) => c.path) };
}

/**
 * 单条改动路径是否落在任一声明范围内（精确 / 目录前缀）；越出全部声明范围 = true。
 * 声明为空 = 未限定范围，恒 false（不产生越界判定）。
 */
export function outOfDeclared(path: string, declared: string[]): boolean {
	return declared.length > 0 && !declared.some((d) => coversPath(d, path));
}

/**
 * 命线对账：patch 改动里越出全部声明范围的文件路径（patch 顺序、同路径去重）；
 * 无声明或无越界 → []。rename 按 b 侧（新名）判——旧名未选中时仍留在分支上，由回执枚举。
 */
export function outsidePaths(changes: PatchChange[], declared: string[]): string[] {
	if (declared.length === 0) return [];
	const out: string[] = [];
	const seen = new Set<string>();
	for (const c of changes) {
		if (outOfDeclared(c.path, declared) && !seen.has(c.path)) {
			seen.add(c.path);
			out.push(c.path);
		}
	}
	return out;
}

/** prune 分类输入（第 3 条 C′）：一个任务目录 + 分支的四象限判据 */
export interface PruneTaskInput {
	/** 任务目录是否存在（orphan 判据：分支比它的任务活得久） */
	exists: boolean;
	/** patch.diff 的文件级改动（空数组 = patch 存在但无变更块）；文件缺失属于判不了，调用方不传（worktree.ts 的 prune 驱动已保证） */
	changes: PatchChange[];
	/** 已取走的路径（meta.takenPaths，累计去重） */
	takenPaths: string[];
	/** 声明改动面（meta.spec.paths；空 = 不限定，未取文件全部计 outside） */
	declared: string[];
}

export type PruneTaskKind = "orphan" | "empty" | "taken" | "leftover" | "outside";

/** 可删安全集：分支上已没有要的东西（全取走 / 无产出 / 任务已不在），直接删分支零损失 */
export const PRUNE_DELETABLE_KINDS: ReadonlySet<PruneTaskKind> = new Set(["orphan", "empty", "taken"]);

export interface PruneTaskVerdict {
	kinds: PruneTaskKind[];
	/** 是否落在 orphan/empty/taken 三安全集：调用方据此直接删分支；leftover/outside 只列不删 */
	deletable: boolean;
	/** patch.diff 文件数（按 path 去重；orphan 为 0） */
	files: number;
	/** 其中被 takenPaths 覆盖的文件数 */
	taken: number;
	/** 未取走的文件数（files − taken；orphan 为 0） */
	remaining: number;
	/** spec.paths 的声明条目数（0 = 未声明，通知里标 `0 declared`） */
	declared: number;
	/** 未取走文件里落在某个声明范围内的个数（leftover 象限的文件数；非该象限为 0） */
	leftover: number;
	/** 未取走文件里越出声明面的个数（outside 象限的文件数；非该象限为 0） */
	outside: number;
}

/**
 * prune 分类器（第 3 条 C′）：按文件给任务/分支分类，纯函数（无 IO、无副作用，可单测）。
 * 判据链依次短路：
 *   任务目录不存在 → orphan（任务目录没了、分支比它的任务活得久）
 *   patch.diff 改动为空（文件存在但无变更块）→ empty（worker 没产出东西）
 *   每个 path 都被 takenPaths 覆盖 → taken（分支已被完全取走）
 *   其余逐文件判：在某个声明范围（coversPath）内 → leftover（声明面里还有没取走的）；
 *   不在任何声明范围 → outside（改动越出了声明面）。一个任务可同时是 leftover + outside（两类范围的未取文件都有）。
 * 删除安全边界：orphan/empty/taken 三类可直删（deletable=true）；leftover/outside 只列不删——
 * 「故意没要」还是「忘了取」是人的判断，系统不代判。
 * 本分类器之外另有两条旁证判删除（外层与可删三类并列）：反向 apply（patchAlreadyInHead）与
 * 内容旁证（patchContentInHead）——主干重构后反向 apply 失效时的退路：每条有意义新增行都在 HEAD → 旁证可删，宁漏不误。
 */
export function classifyPruneTask(input: PruneTaskInput): PruneTaskVerdict {
	const { exists, changes, takenPaths, declared } = input;
	if (!exists) {
		return { kinds: ["orphan"], deletable: true, files: 0, taken: 0, remaining: 0, declared: 0, leftover: 0, outside: 0 };
	}
	// 按 path 去重（同文件多块会重复出现；rename 按 b 侧，patchChanges 已输出 b 侧）
	const paths: string[] = [];
	const seen = new Set<string>();
	for (const c of changes) {
		const key = comparePathKey(c.path);
		if (!seen.has(key)) {
			seen.add(key);
			paths.push(c.path);
		}
	}
	if (paths.length === 0) {
		return { kinds: ["empty"], deletable: true, files: 0, taken: 0, remaining: 0, declared: declared.length, leftover: 0, outside: 0 };
	}
	const takenSet = new Set(takenPaths.map(comparePathKey));
	const taken = paths.filter((p) => takenSet.has(comparePathKey(p))).length;
	const rest = paths.filter((p) => !takenSet.has(comparePathKey(p)));
	if (rest.length === 0) {
		return {
			kinds: ["taken"],
			deletable: true,
			files: paths.length,
			taken,
			remaining: 0,
			declared: declared.length,
			leftover: 0,
			outside: 0,
		};
	}
	// 未取走的逐文件分象限：声明范围内 → leftover；无声明范围或全越出 → outside（0 declared）。
	// 两类各记文件数：通知里一个分支只占一行，靠这两个数说清「哪些在声明面里、哪些越了出去」——
	// 只交 kinds 的话调用方只能按类分两段各印一次，同一分支就出现两遍、两遍还各缺一半字段。
	const kinds: PruneTaskKind[] = [];
	let leftover = 0;
	let outside = 0;
	for (const p of rest) {
		if (declared.some((d) => coversPath(d, p))) {
			leftover++;
			if (!kinds.includes("leftover")) kinds.push("leftover");
		} else {
			outside++;
			if (!kinds.includes("outside")) kinds.push("outside");
		}
	}
	return {
		kinds,
		deletable: false,
		files: paths.length,
		taken,
		remaining: rest.length,
		declared: declared.length,
		leftover,
		outside,
	};
}

/**
 * patch 是不是已经落进 repo 的 HEAD——用「反向补丁能不能干净应用」判。
 *
 * 判据只单向成立：能反向应用 = 每个改动块的后像都在当前树里 → 主干已经有这份改动，分支不再是唯一副本，可以删。
 * 反不过来**不等于**没合：之后主干又改过同一处（漂移）会让它假阴性，所以 false 一律当「不确定」，只列不删。
 *
 * 为什么要临时 index 对着 HEAD 的树判、而不是直接 `--check` 工作区：prune 跑在用户主检出里，主检出经常是脏的，
 * 直接判会把未提交改动算进判据；`--cached` + GIT_INDEX_FILE 只读 HEAD 的树，既不缠脏工作区，也不碰调用方的暂存区
 * （主检出里的 index 是用户自己的东西）。
 */
export async function patchAlreadyInHead(patchFile: string, repo: string): Promise<boolean> {
	if (!existsSync(patchFile)) return false;
	const indexPath = join(tmpdir(), `pi-prune-index-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`);
	const env = { GIT_INDEX_FILE: indexPath };
	try {
		const seeded = await tryGit(["read-tree", "HEAD"], repo, { env });
		if (!seeded.ok) return false;
		// 与入库时同一道闸（isCleanApply）：--check 失败时 git 也可能 0 退出，只看退出码不够
		const res = await tryGit(["apply", "--reverse", "--check", "--cached", "--whitespace=nowarn", patchFile], repo, { env });
		return isCleanApply(res);
	} finally {
		rmSync(indexPath, { force: true });
	}
}

/** 内容旁证的模式上限：有意义新增行（去重后）超过这个数不可证（git grep 的 -f 文件太大、判据也弱），一律 false */
const CONTENT_PATTERNS_MAX = 500;

/**
 * 内容旁证：把 patch 的「有意义新增行」抽成固定字符串模式。
 * 新增行 = `+` 开头（排除 `+++` 文件头），trim 后长度 ≥ 8 且含字母 / 数字 / 下划线（\p{L} 覆盖汉字）——
 * 纯括号、纯标点、过短的行特征太弱，一律丢弃（宁漏不误）；重复行去重（去重后的个数即独立证据数）。
 */
function extractContentPatterns(text: string): string[] {
	const seen = new Set<string>();
	const out: string[] = [];
	for (const raw of text.split(/\r?\n/)) {
		if (!raw.startsWith("+") || raw.startsWith("+++")) continue;
		const line = raw.slice(1).trim();
		if (line.length < 8) continue;
		if (!/[\p{L}\p{N}_]/u.test(line)) continue;
		if (seen.has(line)) continue;
		seen.add(line);
		out.push(line);
	}
	return out;
}

/**
 * 内容旁证（第二条旁证，与 patchAlreadyInHead 并列、更弱）：patch 里**每一条**有意义新增行都能在
 * HEAD 的文件里搜到 → 这条分支的成果已在主干。只能当旁证（宁漏不误）：
 * 只删行（无新增行）的 patch 不可证；有意义新增行 < 3 或去重后 > 500 → 不可证；
 * 文件不存在 / 不是 git 仓 / 无提交 / git 失败 / 任何异常 → false，永不抛。
 *
 * 为什么需要它：主干重构（搬函数、拆文件）后 `patchAlreadyInHead` 的「反向能干净 apply」必然失败——
 * 原文件没了、原处不再是后像——一批早已合进主干的旧分支会永久回报 `needs a decision`
 * （t10-0af6：内容已在 main，重构把它搬去了别的模块，反证失灵）。
 *
 * 判法：模式全写进 tmpdir 的一个 patterns 文件，只起一个 git 进程 `git grep -F -o -f <patterns> HEAD`
 * （-F 固定串；-o 输出命中片段；-f 逐行读模式）。输出 `path:num:片段` 按前两个冒号拆位后去重成集合，
 * 每条模式都在集合里才算 true（片段自身含 `:` 也不会误判：worst case 少算命中 = 漏删，不会误删）。
 */
export async function patchContentInHead(patchFile: string, repo: string): Promise<boolean> {
	if (!existsSync(patchFile)) return false;
	let patterns: string[];
	try {
		patterns = extractContentPatterns(readFileSync(patchFile, "utf8"));
	} catch {
		return false;
	}
	if (patterns.length < 3 || patterns.length > CONTENT_PATTERNS_MAX) return false;
	const patternsFile = join(tmpdir(), `pi-prune-content-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`);
	try {
		writeFileSync(patternsFile, patterns.join("\n"), "utf8");
		const res = await tryGit(["grep", "-F", "-o", "-f", patternsFile, "HEAD"], repo);
		if (!res.ok) return false; // 不是 git 仓 / 无提交 / 一条都没命中（grep 退 1）→ 不可证
		const matched = new Set<string>();
		for (const line of res.stdout.split(/\r?\n/)) {
			if (!line) continue;
			// 输出 `path:num:片段`：片段可能含 `:`，取第 2 个冒号之后整段拼回
			const parts = line.split(":");
			if (parts.length < 3) continue;
			matched.add(parts.slice(2).join(":"));
		}
		return patterns.every((p) => matched.has(p));
	} catch {
		return false;
	} finally {
		rmSync(patternsFile, { force: true });
	}
}

/**
 * 列出 cwd 仓库里匹配 glob 的本地分支（`git branch --list`；tryGit 语义永不抛，非 git 根 → []）。
 * prune 用它找「没有对应任务目录的分支」（orphan）：按 `subagents/<sid>/*` 限定本会话，
 * 免得把同一仓库里别的会话的分支误判成 orphan 删掉。
 */
export async function listSubagentBranches(cwd: string, pattern: string): Promise<string[]> {
	const res = await tryGit(["branch", "--list", pattern, "--format=%(refname:short)"], cwd);
	if (!res.ok) return [];
	return res.stdout
		.split(/\r?\n/)
		.map((line) => line.trim())
		.filter((line) => line !== "");
}

/**
 * 分支上有几个「别的 ref 都到不了的」提交——判「这条分支是不是某份改动的唯一副本」：
 * 0 = 这些提交别的 ref 上都有（删了零损失）；>0 = 只有它还留着；undefined = 判不出来（refs 读不到 / git 失败 / 分支已没了）。
 * 永不抛；调用方必须把 undefined 当「别动」，不能当 0——默认删会静默毁掉未取走的改动。
 */
export async function branchUniqueCommits(branch: string, cwd: string): Promise<number | undefined> {
	const ref = branch.startsWith("refs/heads/") ? branch : `refs/heads/${branch}`;
	const all = await tryGit(["for-each-ref", "--format=%(refname)", "refs/heads", "refs/tags", "refs/remotes"], cwd);
	if (!all.ok) return undefined;
	const others = all.stdout
		.split(/\r?\n/)
		.map((line) => line.trim())
		.filter((line) => line !== "" && line !== ref);
	const res = await tryGit(["rev-list", "--count", ref, "--not", ...others], cwd);
	if (!res.ok) return undefined;
	const n = Number.parseInt(res.stdout.trim(), 10);
	return Number.isFinite(n) ? n : undefined;
}

/**
 * 注入用：分支上不在 HEAD 的最近提交（`git log --oneline`，最多 limit 条）——
 * orphan 分支的任务目录已消失，把 log 直接拼进提示词，省模型一次往返。
 * 永不抛；git 失败 / 分支已没了返回 []。
 */
export async function branchLogVsHead(branch: string, cwd: string, limit = 5): Promise<string[]> {
	const name = branch.startsWith("refs/heads/") ? branch.slice("refs/heads/".length) : branch;
	const res = await tryGit(["log", "--oneline", `-${limit}`, `HEAD..${name}`, "--"], cwd);
	if (!res.ok) return [];
	return res.stdout
		.split(/\r?\n/)
		.map((line) => line.trim())
		.filter(Boolean);
}

/** 提示词面条目：patch 里哪些文件是提示词可见的（path 为 b 侧）；copy = 是否动了模型可见文案；growth = 提示词净字符增量（机械量化，见下） */
export interface PromptSurface {
	path: string;
	copy: boolean;
	/**
	 * 提示词净字符增量（Σ 加行长度 − Σ 删行长度，按变更行字符数，机械量化）：
	 * - .md / /skills/ 白名单文件：整块 ± 行都算（整个文件提示词可见）；
	 * - 内联提示词正文的 .ts（`INLINE_PROMPT_TS`：agents.ts / contract.ts）与白名单外的行级命中文件：同样整块 ± 行都算
	 *   （内联正文文件整文件是提示词面；行级命中文件按整块计，理由见 `promptSurfaces` 内的注释）；
	 * - 二进制块（addLines / remLines 为空）贡献 0；同文件多块累加。0 = 无净变化（调用方照出 growth="0"，不藏信息）。
	 */
	growth: number;
}

/** 行级关键词：白名单外文件的 `+` / `-` 变更行（排除 `+++ ` / `--- ` 行头）命中任一 ⇒ 文案面且 copy */
const PROMPT_LINE_MARKERS = ["description:", "_PROMPT", "PROMPT_SNIPPET", "guideline", "nudge"];
const markerHit = (line: string): boolean => PROMPT_LINE_MARKERS.some((marker) => line.includes(marker));

/**
 * 内联提示词正文的 .ts 文件（按文件名匹配，整文件按提示词面计、copy=true）：
 * `agents.ts` 是 agent 定义表；`contract.ts` 的 `BUILTIN_AGENT_SOURCES` 用模板字符串内联了 worker / explorer / child
 * 三份 agent md 正文（frontmatter + 正文）。那些行是纯 md 正文，一个 PROMPT_LINE_MARKERS 都不含，文件名也不在白名单里，
 * 行级判定对它们**整块隐形**：实测一张票 contract.ts 正文净 −438 字符 + LOCAL-CHANGES.md +411 字符，旧判定只报
 * `[{LOCAL-CHANGES.md, growth: 411}]`（真值 −27）——按量度做准入会被反着误导（真减报成增）。故与 agents.ts 同口径。
 */
const INLINE_PROMPT_TS: ReadonlySet<string> = new Set(["agents.ts", "contract.ts"]);

/** 行长累加：提示词净增量的口径是字符数（行内容长度求和，不含换行），不是行数 */
const lineLen = (lines: readonly string[] | undefined): number => (lines ?? []).reduce((n, l) => n + l.length, 0);

/**
 * 提示词面判定（**纯函数**，吃 `patchChanges` 的同一份解析结果，不另读文件）：
 * 文件级白名单 = 路径以 `.md` 结尾、或某段包含 `/skills/`、或文件名为 `INLINE_PROMPT_TS` 里的项（`agents.ts` / `contract.ts`）；
 * 白名单命中 copy 为 false，但 `INLINE_PROMPT_TS` 的 copy 为 true；白名单外文件走行级，
 * 该块 `+` 与 `-` 两侧变更行命中 PROMPT_LINE_MARKERS 任一 ⇒ copy 为 true（两侧都命中也是 true）；
 * 白名单与行级都命中时只出一条，copy 取 true；未命中文件不入列；
 * 同文件只出现一次（按 patch 里的出现顺序），多块的 copy 取或、growth 累加；传空数组（patch 缺失）→ []。
 * growth 口径：全部按全块 ± 行（`.md` / `/skills/` / 内联正文 .ts 整个文件提示词可见；行级命中文件为拆分/合并对称也按整块）。
 */
export function promptSurfaces(changes: PatchChange[]): PromptSurface[] {
	const order: string[] = [];
	const lineHit = new Map<string, boolean>();
	const textDelta = new Map<string, number>(); // 全块 ± 行字符差（提示词面 growth 的唯一口径）
	for (const c of changes) {
		if (!lineHit.has(c.path)) order.push(c.path);
		const adds = c.addLines ?? [];
		const rems = c.remLines ?? [];
		const hit = adds.some(markerHit) || rems.some(markerHit);
		lineHit.set(c.path, (lineHit.get(c.path) ?? false) || hit);
		textDelta.set(c.path, (textDelta.get(c.path) ?? 0) + lineLen(adds) - lineLen(rems));
	}
	const out: PromptSurface[] = [];
	for (const path of order) {
		const fileName = path.split("/").pop() ?? path;
		const inlinePromptTs = INLINE_PROMPT_TS.has(fileName);
		const whitelisted = path.endsWith(".md") || path.includes("/skills/") || inlinePromptTs;
		const hit = lineHit.get(path) ?? false;
		if (!whitelisted && !hit) continue;
		// .md / /skills/ / 内联正文 .ts 整块都是提示词可见（内联正文里一行 marker 都没有，整文件计是唯一不漏的口径）；
		// 命中关键词的代码文件同样按**整块**计——逐行只算命中行会把
		// 「description:\n'长文案' 合并成一行」记成净增（新增行含 `description:` 被计入，删掉的纯字符串续行不计），
		// 方向完全相反。整块计对拆分/合并对称，代价是同一 hunk 里的非文案行也计入（hunk 很小，可接受）。
		out.push({
			path,
			copy: inlinePromptTs || hit,
			growth: textDelta.get(path) ?? 0,
		});
	}
	return out;
}

/** 重放读取：给 merge 用（worktree 已被删时只剩补丁） */
export function readSeedSize(taskDir: string): number {
	try {
		return readFileSync(join(taskDir, "seed.patch")).length;
	} catch {
		return 0;
	}
}

/** 从 `--numstat -z` 输出里挑出「新内容 0 行」的路径（文本 `0\tN`、二进制 `-\t-`）；只是候选，要按字节再确认 */
function zeroAddedPaths(stdout: string): string[] {
	const paths: string[] = [];
	for (const rec of stdout.split("\0")) {
		if (!rec) continue;
		const parts = rec.split("\t");
		if (parts.length < 3) continue;
		if (parts[0] !== "0" && parts[0] !== "-") continue;
		paths.push(parts.slice(2).join("\t"));
	}
	return paths;
}

/** 按字节确认：`revFrom:<path>` 非 0 而 `revTo:<path>` 为 0（revTo 传空串表示 index，即 `:<path>`） */
async function confirmedWiped(cwd: string, revFrom: string, revTo: string, paths: string[]): Promise<string[]> {
	const wiped: string[] = [];
	for (const path of paths) {
		const before = await tryGit(["cat-file", "-s", `${revFrom}:${path}`], cwd);
		const after = await tryGit(["cat-file", "-s", `${revTo}:${path}`], cwd);
		if (!before.ok || !after.ok) continue;
		if (before.stdout !== "0" && after.stdout === "0") wiped.push(path);
	}
	return wiped;
}

/**
 * 收尾提交的「写空」闸门（t3-020a 教训）：`add -A` 之后、`commit` 之前，
 * 把「基线里非空、index 里 0 字节」的已跟踪文件还原成基线版本，返回被还原的路径。
 *
 * 为什么要拦：worker 被超时/中断打断时，写入可能停在 0 字节，`add -A` 会把空文件扫进提交——
 * 分支上留下的就是「把好文件清空」的提交（t3-020a 的 `prompt-check.mjs` / `typecheck.mjs` 即如此，
 * 603/162 行被提交成空 blob `e69de29b`，而基线里的好内容当时还在，白丢一次）。
 * 为什么还原而不是拒提交：基线里那份好内容本来就在，还原等于这次事故没发生；拒提交会让同任务的
 * 其余产出一起进不了分支，回执还只剩一句失败。
 * 判据只看「修改」：`--diff-filter=M` 排除新增文件（`.gitkeep` 这类新建空文件是合法产出）。
 * 永不抛：任何一步失败返回空数组，宁可放过也不拖死收尾。
 */
export async function restoreWipedInIndex(worktree: string): Promise<string[]> {
	const numstat = await tryGit(["diff", "--cached", "--numstat", "--diff-filter=M", "-z"], worktree);
	if (!numstat.ok) return [];
	const candidates = zeroAddedPaths(numstat.stdout);
	if (candidates.length === 0) return [];
	const wiped = await confirmedWiped(worktree, "HEAD", "", candidates);
	if (wiped.length === 0) return [];
	// 同时还原 index 与工作区：只退 index 会留 0 字节残骸，worktree 变脏后 reclaimWorktree 会拒删
	const restored = await tryGit(["restore", "--source=HEAD", "--staged", "--worktree", "--", ...wiped], worktree);
	return restored.ok ? wiped : [];
}

/**
 * 合并侧的「写空」对照（第 6 条的双保险，**只报不拦**）：列分支上「base 里非空、分支里 0 字节」的文件。
 *
 * 闸门只卡在 `commitWorktree` 这个唯一入口（worker 不许 git write，见 contract.ts 的 sandbox 句），
 * 但闸门上线**之前**产生的分支里已经躺着空 blob——那些提交无从追溯。这一步让它们在合并时显形，
 * 而不是等东西落进主检出才发现。
 * 为什么不拦：到 merge 这步，「被清空」和「故意清空」已经分不出来了，拦下来会误伤正常需求。
 * 永不抛：任一步失败返回空数组（老任务的 base 可能已被 gc，diff 直接失败）。
 */
export async function detectWipedInBranch(repoCwd: string, base: string, branch: string): Promise<string[]> {
	const branchRef = branch.startsWith("refs/heads/") ? branch : `refs/heads/${branch}`;
	const diff = await tryGit(["diff", "--numstat", "--diff-filter=M", "-z", `${base}..${branchRef}`], repoCwd);
	if (!diff.ok) return [];
	const candidates = zeroAddedPaths(diff.stdout);
	if (candidates.length === 0) return [];
	return confirmedWiped(repoCwd, base, branchRef, candidates);
}

/** `git ls-files --others --ignored --exclude-standard`：add -A 不会进 patch 的 worker 产出。 */
export async function ignoredFiles(worktree: string): Promise<string[]> {
	const res = await tryGit(["ls-files", "--others", "--ignored", "--exclude-standard", "-z"], worktree, {
		timeoutMs: 60_000,
	});
	if (!res.ok) return [];
	return res.stdout.split("\0").filter((p) => p.length > 0);
}

export interface WorktreePointerCheck {
	ok: boolean;
	reason?: string;
	gitDir?: string;
}

function samePath(a: string, b: string): boolean {
	return resolve(a).toLowerCase().replace(/\\+$/, "") === resolve(b).toLowerCase().replace(/\\+$/, "");
}

function isUnderPath(root: string, child: string): boolean {
	const r = resolve(root).toLowerCase().replace(/\\+$/, "");
	const c = resolve(child).toLowerCase().replace(/\\+$/, "");
	return c === r || c.startsWith(`${r}\\`);
}

/**
 * 父侧 commit 前的 `.git` 指针校验：低权 worker 可以写 worktree 里的 `.git` 文件，
 * 不能让它把父侧的 `git add/commit` 引到别的 gitdir。要求：
 *   1. `<worktree>/.git` 是普通文件（worktree 指针），不是目录/符号链接；
 *   2. `gitdir:` 指向 `<repo>/.git/worktrees/` 下的目录；
 *   3. 该 gitdir 的 `gitdir` 回指 `<worktree>/.git`；
 *   4. 可选：HEAD 仍在预期分支上。
 * 返回原因而不抛，调用方决定跳过导出/提交并记 warning。
 */
export async function validateWorktreeGitPointer(
	worktree: string,
	repo: string,
	expectedBranch?: string,
): Promise<WorktreePointerCheck> {
	const dotGit = join(worktree, ".git");
	let stat;
	try {
		stat = statSync(dotGit);
	} catch {
		return { ok: false, reason: ".git is missing" };
	}
	if (!stat.isFile()) return { ok: false, reason: ".git is not a regular file" };
	if (stat.size > 4096) return { ok: false, reason: ".git pointer is too large" };
	const text = readFileSync(dotGit, "utf8");
	const m = /^gitdir:\s*(.+?)\s*$/m.exec(text);
	if (!m) return { ok: false, reason: ".git has no gitdir: line" };
	const gitDir = resolve(worktree, m[1]);
	const worktreesRoot = join(resolve(repo), ".git", "worktrees");
	if (!isUnderPath(worktreesRoot, gitDir)) return { ok: false, reason: `gitdir escapes ${worktreesRoot}: ${gitDir}` };
	let back: string;
	try {
		back = readFileSync(join(gitDir, "gitdir"), "utf8").trim();
	} catch {
		return { ok: false, reason: `gitdir has no back-pointer: ${gitDir}` };
	}
	if (!samePath(back, dotGit)) return { ok: false, reason: `gitdir back-pointer mismatch: ${back}` };
	if (expectedBranch) {
		const head = await tryGit(["rev-parse", "--abbrev-ref", "HEAD"], worktree);
		if (!head.ok) return { ok: false, reason: "cannot read worktree HEAD" };
		const expected = expectedBranch.replace(/^refs\/heads\//, "");
		if (head.stdout.trim() !== expected) {
			return { ok: false, reason: `worktree HEAD is ${head.stdout.trim()}, expected ${expected}` };
		}
	}
	return { ok: true, gitDir };
}

/**
 * worker 收尾提交：把 worktree 里的改动提交到分支（固定 pi-subagent 身份，跳过 pre-commit/commit-msg 钩子）。
 * `add -A` 之后先过「写空」闸门（`restoreWipedInIndex`），被还原的路径经 `sink.wiped` 交回调用方。
 * 永不抛（调用方在 finalize 路径上，抛错会毁掉正常回执）：提交失败返回 undefined，成功返回新 HEAD sha。
 */
export async function commitWorktree(
	worktree: string,
	message: string,
	sink?: { wiped: string[] },
	guard?: { repo: string; branch?: string },
): Promise<string | undefined> {
	// 父侧唯一 commit 入口：先确认 worker 没把 .git 指到别的 gitdir/分支。
	if (guard) {
		const pointer = await validateWorktreeGitPointer(worktree, guard.repo, guard.branch);
		if (!pointer.ok) return undefined;
	}
	// add -A（worktree 根执行，遵循 .gitignore）：把 worker 的全部产出（含未跟踪文件）先落进 index
	const staged = await tryGit(["add", "-A"], worktree, { timeoutMs: 300_000 });
	if (!staged.ok) return undefined;
	// 闸门必须卡在 add -A 与 commit 之间：判据读 index 的新内容，还原动作也要改 index
	const wiped = await restoreWipedInIndex(worktree);
	if (wiped.length > 0 && sink) sink.wiped.push(...wiped);
	const res = await tryGit(
		[
			"-c",
			"user.name=pi-subagent",
			"-c",
			"user.email=subagent@pi.local",
			"commit",
			"--allow-empty",
			"--no-verify",
			"-m",
			message,
		],
		worktree,
		{ timeoutMs: 300_000 },
	);
	if (!res.ok) return undefined;
	const head = await tryGit(["rev-parse", "HEAD"], worktree);
	return head.ok ? head.stdout.trim() : undefined;
}

/**
 * merge 成功后回收：摘掉 worktree 登记（默认不带 --force，worker 的残留工作不许被硬删）再 prune。
 * 分支与任务目录一律保留。永不抛（调用方在 merge 回执路径上）：任一步失败只留残留，交由 leftovers 检查。
 * 自动巡检与 merge 使用默认行为，保留 Git 无法正常移除的工作树。
 */
export async function reclaimWorktree(opts: { repoCwd: string; worktree: string; force?: boolean }): Promise<void> {
	// worktreePrune 统一放在 remove 之后：remove 失败时登记可能仍在（git 的退出码不代表目录真的没了）
	await tryGit(["worktree", "remove", ...(opts.force ? ["--force"] : []), opts.worktree], opts.repoCwd);
	await worktreePrune(opts.repoCwd);
}

export { revListCount };
