/**
 * sweep-artifacts.ts — 子代理产物目录、孤儿会话目录、worktree/分支的回收
 *
 * 这些判据原本在 `acp-session-cleanup/sweep.ts` 里，与 ACP 的侧车/还原缓存回收混在一起。
 * 现在归位到 subagent：账本（`subagent-artifacts.jsonl`）的写入方本来就是这里，
 * git 原语（`worktree.ts` / `git.ts`）与启动清扫链（`index.ts` 的 `session_start`）也在这里，
 * 三类孤儿回收跟着启动链一起跑，不再由别人代扫。
 *
 * 判据边界（改之前先读）：
 *   - 只回收「父会话文件确已消失 + 过宽限期 + 归属可核实」的东西；活会话、状态不明、
 *     元数据读不全都保留——删是单向的，误判没有补救。
 *   - 每次删除都在 `withIndexOwner` 锁内重读现状；Git 拒绝摘除、分支 tip 变了、
 *     文件身份变了，一律放弃本次删除。
 *   - 这三个函数永不抛：单条失败只走 onIssue，留残留等下次启动再清。
 */
import { appendFile, mkdir } from "node:fs/promises";
import { execFile } from "node:child_process";
import type { Dirent, Stats } from "node:fs";
import { lstat, readdir, realpath, rm } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { agentDir } from "../lib/agent-dir.ts";
import { ARTIFACT_INDEX } from "../lib/artifacts.ts";
import type { ArtifactEntry } from "../lib/artifacts.ts";
import { readIndexLines, withIndexOwner } from "../lib/index-transaction.ts";
import { dropIndexGroup, exactIndexGroup, exactOwner, ownerGroups, sameFile } from "./owner-index.ts";
import {
	artifactTaskDirs,
	ownerPathKey,
	readTaskOwnership,
	statIfPresent,
	taskOwnerState,
	SESSION_OWNER_GRACE_MS,
} from "../lib/artifact-ownership.ts";
import type { TaskOwnership } from "../lib/artifact-ownership.ts";
import { sessionIdFromFile } from "./state.ts";

const GRACE_MS = SESSION_OWNER_GRACE_MS;
const MAX_DEPTH = 6;
const MAX_FILES = 5000;

const fold = ownerPathKey;

/** 孤儿回收的删除账本（agentDir 下）：谁被删、为什么删、什么时候删。只增不查，按轮封顶。 */
export const SUBAGENT_SWEEP_LOG = "subagent-sweep.jsonl";

/** 追加一条删除记录；best-effort——记不进去绝不影响回收结果。 */
export async function recordSweepEvent(entry: Record<string, unknown>, agentDirPath?: string): Promise<void> {
	const dir = agentDirPath ?? agentDir();
	try {
		await mkdir(dir, { recursive: true });
		await appendFile(join(dir, SUBAGENT_SWEEP_LOG), `${JSON.stringify({ at: new Date().toISOString(), ...entry })}\n`, "utf8");
	} catch {
		/* 记账失败不让回收回滚 */
	}
}

export type GitRunner = (args: string[], cwd: string) => Promise<string>;

/** 默认 git 运行器：与 `git.ts` 的 `runGit` 同源（同一份超时与 quotepath 处理），
 *  只把「非零退出码 → reject」这层留着给回收器的 try/catch 用。 */
const defaultGitRunner: GitRunner = (args, cwd) =>
	new Promise<string>((resolveP, rejectP) => {
		execFile("git", ["-c", "core.quotepath=false", ...args], { cwd, timeout: 120_000, windowsHide: true }, (error, stdout) => {
			if (error) rejectP(error);
			else resolveP(stdout);
		});
	});

/* ---------- 按账本回收产物目录（格式在 lib/artifacts.ts） ---------- */

export type ArtifactDeleteReason = "session-gone";

/** 产物目录被保留（跳过删除）的原因：活会话一律保留；宽限期内不动 */
export type ArtifactSkipReason = "live-session" | "within-grace" | "active-task" | "unknown-owner";

export type ArtifactSweepOptions = {
	indexFile?: string;
	now?: number;
	/** 删除宽限期（默认 GRACE_MS = 24h）：sessionFile 已不存在且目录 mtime 超过此值才删 */
	graceMs?: number;
	/** 当前会话文件路径；对应的目录不删 */
	current?: string | null;
	sessionDirs?: string[];
	gitRunner?: GitRunner;
	signal?: AbortSignal;
	onDelete?: (dir: string, sessionFile: string, reason: ArtifactDeleteReason, gitIssues?: string[]) => void;
	onIssue?: (dir: string, error: unknown) => void;
	/** 保留（跳过删除）的产物目录按原因回调；调用方据此记可读日志 */
	onSkip?: (dir: string, sessionFile: string, reason: ArtifactSkipReason) => void;
};

/** 目录名只能是单段文件名，堵住 `..` / 分隔符穿越。 */
const isSafeSegment = (value: string): boolean =>
	value.length > 0 &&
	value.length <= 120 &&
	value !== "." &&
	value !== ".." &&
	!value.includes("/") &&
	!value.includes("\\") &&
	!/[<>:"|?*]/.test(value) &&
	!Array.from(value).some((char) => char.charCodeAt(0) < 0x20);

/** Interpret the key even when old records lack ownership fields. */
function artifactRecord(line: string): { dir: string; sessionId: string; sessionFile?: string } | null {
	try {
		const entry: Partial<ArtifactEntry> = JSON.parse(line);
		if (typeof entry?.root !== "string" || !isAbsolute(entry.root) ||
			typeof entry.sessionId !== "string" || !isSafeSegment(entry.sessionId)) return null;
		const root = resolve(entry.root);
		if (basename(root) !== "subagents") return null;
		const dir = resolve(root, entry.sessionId);
		if (!fold(dir).startsWith(fold(root) + sep)) return null;
		const sessionFile = typeof entry.sessionFile === "string" && isAbsolute(entry.sessionFile) ? entry.sessionFile : undefined;
		return { dir, sessionId: entry.sessionId, sessionFile };
	} catch {
		return null;
	}
}

const artifactKey = (record: { dir: string }): string => fold(record.dir);

type ArtifactOwnerOptions = {
	current?: string | null;
	parent?: string;
	allowMissingOwner?: boolean;
	signal?: AbortSignal;
	gitRunner?: GitRunner;
	verifyOwner?: () => Promise<boolean>;
};

async function checkArtifactTasks(dir: string, options: ArtifactOwnerOptions): Promise<string[] | null> {
	const tasks = await artifactTaskDirs(dir);
	if (!tasks) return null;
	for (const task of tasks) {
		if (await taskOwnerState(await readTaskOwnership(task), options) !== "orphan") return null;
	}
	return tasks;
}

async function dropArtifactGitLeftovers(dir: string, options: ArtifactOwnerOptions): Promise<boolean> {
	const tasks = await checkArtifactTasks(dir, options);
	if (!tasks) return false;
	for (const task of tasks) {
		if (options.signal?.aborted) return false;
		const meta = await readTaskOwnership(task);
		if (!meta || await taskOwnerState(meta, options) !== "orphan") return false;
		const gitRunner = options.gitRunner ?? defaultGitRunner;
		await cleanTaskGit(task, meta, gitRunner, undefined, options.signal, async () => {
			if (options.parent && await statIfPresent(options.parent)) return false;
			if (options.verifyOwner && !await options.verifyOwner()) return false;
			const latest = await readTaskOwnership(task);
			return sameTaskOwnership(meta, latest) && await taskOwnerState(latest, options) === "orphan";
		});
	}
	return !options.signal?.aborted && await checkArtifactTasks(dir, options) !== null;
}

export async function sweepOrphanedArtifacts(options: ArtifactSweepOptions = {}): Promise<string[]> {
	const now = options.now ?? Date.now();
	const graceMs = options.graceMs ?? GRACE_MS;
	const indexFile = options.indexFile ?? join(agentDir(), ARTIFACT_INDEX);
	const deleted: string[] = [];
	let sessions: Promise<LiveSessions | null> | undefined;

	try {
		if (options.signal?.aborted) return deleted;
		const entries = ownerGroups(await readIndexLines(indexFile), artifactRecord, artifactKey);
		for (const [key, group] of entries) {
			if (options.signal?.aborted) break;
			const { dir, sessionId } = group[0]!;
			const sessionFile = exactOwner(group);
			if (!sessionFile) continue;
			try {
				if (options.current && fold(sessionFile) === fold(options.current)) continue;
				if (await statIfPresent(sessionFile)) {
					options.onSkip?.(dir, sessionFile, "live-session");
					continue;
				}
				const before = await statIfPresent(dir);
				let live: LiveSessions | null = null;
				if (before) {
					if (!before.isDirectory() || fold(await realpath(dir)) !== fold(dir)) continue;
					if (now - before.mtimeMs < graceMs) {
						options.onSkip?.(dir, sessionFile, "within-grace");
						continue;
					}
					if (sessions === undefined) sessions = collectLiveSids(options.sessionDirs ?? [join(agentDir(), "sessions")]);
					live = await sessions;
					if (!live || live.sids.has(fold(sessionId))) continue;
					if (!await checkArtifactTasks(dir, { ...options, parent: sessionFile })) {
						options.onSkip?.(dir, sessionFile, "active-task");
						continue;
					}
				}
				await withIndexOwner(indexFile, key, async () => {
					const latest = exactOwner(await exactIndexGroup(indexFile, key, artifactRecord, artifactKey));
					if (!latest || fold(latest) !== fold(sessionFile) || await statIfPresent(sessionFile) || options.signal?.aborted) return;
					if (before) {
						if (!live || !await live.unchanged() || !sameFile(before, await lstat(dir))) return;
						if (!await dropArtifactGitLeftovers(dir, { ...options, parent: sessionFile, verifyOwner: live.unchanged })) return;
						if (await statIfPresent(sessionFile) || !await live.unchanged() ||
							!sameFile(before, await lstat(dir)) || options.signal?.aborted) return;
						await rm(dir, { recursive: true, force: false });
						deleted.push(dir);
						options.onDelete?.(dir, sessionFile, "session-gone");
					} else if (await statIfPresent(dir)) return;
					await dropIndexGroup(indexFile, key, artifactRecord, artifactKey);
				}, 1_000);
			} catch (error) {
				options.onIssue?.(dir, error);
			}
		}
	} catch (error) {
		options.onIssue?.(indexFile, error);
	}
	return deleted;
}

/* ---------- Git worktree and branch cleanup through the asynchronous Git runner ---------- */

export type WorktreeSweepOptions = {
	repoRoot: string;
	now?: number;
	graceMs?: number;
	gitRunner?: GitRunner;
	removeWorktree?: (dir: string) => Promise<void>;
	indexFile?: string;
	current?: string | null;
	sessionDirs?: string[];
	signal?: AbortSignal;
	onDelete?: (taskDir: string) => void;
	onIssue?: (taskDir: string, error: unknown) => void;
};

async function resolveCommonDir(repoRoot: string, gitRunner: GitRunner): Promise<string | null> {
	try {
		const dotgit = resolve(repoRoot, ".git");
		if ((await statIfPresent(dotgit))?.isDirectory()) return dotgit;
		const result = (await gitRunner(["rev-parse", "--git-common-dir"], repoRoot)).trim();
		return result ? resolve(repoRoot, result) : null;
	} catch {
		return null;
	}
}

function sameTaskOwnership(before: TaskOwnership, after: TaskOwnership | null): boolean {
	return !!after && before.state === after.state && before.sessionFile === after.sessionFile &&
		before.repo === after.repo && before.branch === after.branch && before.worktree === after.worktree;
}

/** Check the branch and worktree belong to this task, and leave them intact
 *  when Git cannot verify receipt or refuses to remove a changed worktree. */
async function cleanTaskGit(
	taskDir: string,
	meta: TaskOwnership,
	git: GitRunner,
	removeWorktree?: (dir: string) => Promise<void>,
	signal?: AbortSignal,
	recheck?: () => Promise<boolean>,
): Promise<boolean> {
	const worktree = join(taskDir, "worktree");
	const worktreeStat = await statIfPresent(worktree);
	if (!worktreeStat && meta.repo === undefined && meta.branch === undefined && meta.worktree === undefined) return false;
	const tasksDir = dirname(taskDir);
	const sessionDir = dirname(tasksDir);
	const artifactRoot = dirname(sessionDir);
	const branch = `subagents/${basename(sessionDir)}/${basename(taskDir)}`;
	if (basename(tasksDir) !== "tasks" || basename(artifactRoot) !== "subagents" ||
		!isSafeSegment(basename(sessionDir)) || !isSafeSegment(basename(taskDir)) ||
		typeof meta.repo !== "string" || !isAbsolute(meta.repo) ||
		(meta.branch !== branch && meta.branch !== `refs/heads/${branch}`) ||
		(meta.worktree !== undefined && (typeof meta.worktree !== "string" || fold(meta.worktree) !== fold(worktree)))) {
		throw new Error("task worktree ownership is incomplete");
	}
	const repo = meta.repo;
	const commonDir = (await git(["rev-parse", "--git-common-dir"], repo)).trim();
	if (!commonDir || fold(resolve(repo, commonDir, "subagents")) !== fold(artifactRoot)) {
		throw new Error("task worktree belongs to a different repository");
	}
	const ref = `refs/heads/${branch}`;
	const branchExists = (await git(["branch", "--list", "--", branch], repo)).trim().length > 0;
	let tip: string | undefined;
	if (branchExists) {
		tip = (await git(["rev-parse", "--verify", ref], repo)).trim();
		if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(tip)) throw new Error("task branch tip could not be verified");
		await git(["merge-base", "--is-ancestor", tip, "HEAD"], repo);
	}
	const readRegistrations = async () => (await git(["worktree", "list", "--porcelain", "-z"], repo))
		.split("\0\0").map((entry) => entry.split("\0"));
	const registrations = await readRegistrations();
	const registration = registrations.find(([field]) => field?.startsWith("worktree ") && fold(field.slice(9)) === fold(worktree));
	const attachedBranch = `branch ${ref}`;
	if (registrations.some((entry) => entry !== registration && entry.includes(attachedBranch))) {
		throw new Error("task branch is checked out in another worktree");
	}
	if ((registration && !registration.includes(attachedBranch)) ||
		(worktreeStat && (!worktreeStat.isDirectory() || fold(await realpath(worktree)) !== fold(worktree) || !registration))) {
		throw new Error("task worktree differs from its Git registration");
	}
	if (signal?.aborted) return false;
	if (recheck && !await recheck()) throw new Error("task ownership changed before Git cleanup");
	if (tip && (await git(["rev-parse", "--verify", ref], repo)).trim() !== tip) throw new Error("task branch changed before Git cleanup");
	if (registration) {
		if (removeWorktree) await removeWorktree(worktree);
		await git(["worktree", "remove", "--", worktree], repo);
	}
	if (signal?.aborted) return !!registration;
	if (recheck && !await recheck()) throw new Error("task ownership changed during Git cleanup");
	if (tip) {
		if ((await readRegistrations()).some((entry) => entry.includes(attachedBranch))) {
			throw new Error("task branch still belongs to a worktree");
		}
		await git(["update-ref", "-d", ref, tip], repo);
	}
	return !!registration || branchExists;
}

type LiveSessions = { sids: Set<string>; unchanged: () => Promise<boolean> };

/** Include per-cwd directories and capture their identities for the final
 *  recheck. A partial scan cannot prove absence. */
async function collectLiveSids(sessionDirs: string[]): Promise<LiveSessions | null> {
	const sids = new Set<string>();
	const directories = new Map<string, Stats | null>();
	const seen = new Set<string>();
	const pending = sessionDirs.map((dir) => ({ dir, depth: 0 }));
	let remaining = MAX_FILES;
	try {
		while (pending.length > 0) {
			const { dir, depth } = pending.pop()!;
			const key = fold(dir);
			if (seen.has(key)) continue;
			seen.add(key);
			const stat = await statIfPresent(dir);
			directories.set(dir, stat);
			if (!stat && depth === 0) continue;
			if (!stat?.isDirectory() || fold(await realpath(dir)) !== key) return null;
			for (const entry of await readdir(dir, { withFileTypes: true })) {
				if (--remaining < 0) return null;
				if (entry.isDirectory()) {
					if (depth >= MAX_DEPTH) return null;
					pending.push({ dir: join(dir, entry.name), depth: depth + 1 });
					continue;
				}
				if (entry.isSymbolicLink() && !entry.name.toLowerCase().endsWith(".jsonl")) return null;
				if (!entry.name.toLowerCase().endsWith(".jsonl")) continue;
				const sid = sessionIdFromFile(entry.name);
				if (sid) sids.add(fold(sid));
			}
		}
	} catch {
		return null;
	}
	return {
		sids,
		async unchanged() {
			for (const [dir, before] of directories) {
				const after = await statIfPresent(dir);
				if (before ? !after || !sameFile(before, after) : after !== null) return false;
			}
			return true;
		},
	};
}

export type ArtifactDirSkipReason = "current-session" | "active-task" | "in-ledger" | "live-session" | "within-grace" | "unknown-owner";

export type ArtifactDirSweepOptions = Omit<WorktreeSweepOptions, "onDelete"> & {
	onDelete?: (dir: string, gitIssues?: string[]) => void;
	onSkip?: (dir: string, reason: ArtifactDirSkipReason) => void;
};

async function sweepArtifactDirs(options: ArtifactDirSweepOptions, commonDir: string, indexFile: string): Promise<string[]> {
	const subagentsDir = join(commonDir, "subagents");
	const deleted: string[] = [];
	const sessionDirs = options.sessionDirs ?? [join(agentDir(), "sessions")];
	const currentSid = options.current ? sessionIdFromFile(options.current) : undefined;
	const now = options.now ?? Date.now();
	const graceMs = options.graceMs ?? GRACE_MS;
	const stat = await statIfPresent(subagentsDir);
	if (!stat?.isDirectory() || fold(await realpath(subagentsDir)) !== fold(subagentsDir)) return deleted;
	const names = (await readdir(subagentsDir, { withFileTypes: true }))
		.filter((entry: Dirent) => entry.isDirectory() && isSafeSegment(entry.name));
	if (names.length === 0) return deleted;

	const registered = ownerGroups(await readIndexLines(indexFile), artifactRecord, artifactKey);
	const live = await collectLiveSids(sessionDirs);
	if (!live) return [];
	for (const { name } of names) {
		if (options.signal?.aborted) break;
		const dir = join(subagentsDir, name);
		const key = fold(dir);
		try {
			if (currentSid && fold(name) === fold(currentSid)) {
				options.onSkip?.(dir, "current-session");
				continue;
			}
			if (registered.has(key)) {
				options.onSkip?.(dir, "in-ledger");
				continue;
			}
			if (live.sids.has(fold(name))) {
				options.onSkip?.(dir, "live-session");
				continue;
			}
			if (/^local-\d+$/.test(name)) {
				options.onSkip?.(dir, "unknown-owner");
				continue;
			}
			const before = await statIfPresent(dir);
			if (!before?.isDirectory() || fold(await realpath(dir)) !== key) continue;
			if (now - before.mtimeMs < graceMs) {
				options.onSkip?.(dir, "within-grace");
				continue;
			}
			const taskOptions = { ...options, allowMissingOwner: true, verifyOwner: live.unchanged };
			if (!await checkArtifactTasks(dir, taskOptions)) {
				options.onSkip?.(dir, "active-task");
				continue;
			}
			await withIndexOwner(indexFile, key, async () => {
				if ((await exactIndexGroup(indexFile, key, artifactRecord, artifactKey)).length > 0) return;
				if (!await live.unchanged() || !sameFile(before, await lstat(dir))) return;
				if (!await dropArtifactGitLeftovers(dir, taskOptions)) return;
				if (!await live.unchanged() || !sameFile(before, await lstat(dir)) || options.signal?.aborted) return;
				await rm(dir, { recursive: true, force: false });
				deleted.push(dir);
				options.onDelete?.(dir);
			}, 1_000);
		} catch (error) {
			options.onIssue?.(dir, error);
		}
	}
	return deleted;
}

export async function sweepOrphanedArtifactDirs(options: ArtifactDirSweepOptions): Promise<string[]> {
	if (!options.repoRoot) return [];
	const commonDir = await resolveCommonDir(options.repoRoot, options.gitRunner ?? defaultGitRunner);
	if (!commonDir) return [];
	const indexFile = options.indexFile ?? join(agentDir(), ARTIFACT_INDEX);
	return sweepArtifactDirs(options, commonDir, indexFile).catch((error) => {
		options.onIssue?.(commonDir, error);
		return [];
	});
}

export async function sweepOrphanedWorktrees(options: WorktreeSweepOptions): Promise<string[]> {
	if (!options.repoRoot || options.signal?.aborted) return [];
	const now = options.now ?? Date.now();
	const graceMs = options.graceMs ?? GRACE_MS;
	const git = options.gitRunner ?? defaultGitRunner;
	const commonDir = await resolveCommonDir(options.repoRoot, git);
	if (!commonDir) return [];

	const root = join(commonDir, "subagents");
	const deleted: string[] = [];
	const indexFile = options.indexFile ?? join(agentDir(), ARTIFACT_INDEX);
	const currentSid = options.current ? sessionIdFromFile(options.current) : undefined;
	try {
		if (!(await statIfPresent(root))?.isDirectory() || fold(await realpath(root)) !== fold(root)) return deleted;
		const entries = await readdir(root, { withFileTypes: true });
		const sessionDirs = options.sessionDirs ?? [join(agentDir(), "sessions")];
		let sessionScan: Promise<LiveSessions | null> | undefined;
		for (const entry of entries) {
			if (options.signal?.aborted) break;
			if (!entry.isDirectory() || !isSafeSegment(entry.name)) continue;
			const sid = fold(entry.name);
			if (currentSid && fold(currentSid) === sid) continue;
			const artifactDir = join(root, entry.name);
			const key = fold(artifactDir);
			for (const task of await artifactTaskDirs(artifactDir) ?? []) {
				if (options.signal?.aborted) break;
				try {
					const before = await lstat(task);
					if (now - before.mtimeMs < graceMs) continue;
					const meta = await readTaskOwnership(task);
					if (!meta || await taskOwnerState(meta, options) !== "orphan" ||
						(meta.repo === undefined && meta.branch === undefined && meta.worktree === undefined)) continue;
					if (sessionScan === undefined) sessionScan = collectLiveSids(sessionDirs);
					const live = await sessionScan;
					if (!live || live.sids.has(sid)) continue;
					await withIndexOwner(indexFile, key, async () => {
						const records = await exactIndexGroup(indexFile, key, artifactRecord, artifactKey);
						if (records.length > 0) {
							const owner = exactOwner(records);
							if (!owner || typeof meta.sessionFile !== "string" || fold(owner) !== fold(meta.sessionFile)) return;
						}
						if (!sameFile(before, await lstat(task)) || options.signal?.aborted) return;
						if (await cleanTaskGit(task, meta, git, options.removeWorktree, options.signal, async () => {
							const latest = await readTaskOwnership(task);
							return sameTaskOwnership(meta, latest) && await taskOwnerState(latest, options) === "orphan" &&
								await live.unchanged();
						})) {
							deleted.push(task);
							options.onDelete?.(task);
						}
					}, 1_000);
				} catch (error) {
					options.onIssue?.(task, error);
				}
			}
		}
	} catch (error) {
		options.onIssue?.(root, error);
	}
	return deleted;
}
