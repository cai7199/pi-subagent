/**
 * git 命令薄封装（全异步）。
 *
 * 为什么异步：这些调用跑在主进程（TUI 事件循环）里，`spawnSync` 会把界面冻住——
 * 建 worktree ~1.5s、收尾导出补丁 ~0.2s，用户侧就是「派发卡一下、注入卡一下」。
 * 只做「跑命令 + 取结果」，策略在 worktree.ts。
 */
import { execFile } from "node:child_process";
import { resolve } from "node:path";

import { commitOf, isWorkTreeOf, toplevelOf } from "../lib/repo-ensure.ts";

export class GitError extends Error {
	readonly args: string[];
	readonly code: number | null;
	readonly stderr: string;

	constructor(args: string[], cwd: string, code: number | null, stderr: string) {
		super(`git ${args.join(" ")} failed (cwd=${cwd}, exit=${code ?? "?"}): ${stderr.trim() || "(no stderr)"}`);
		this.name = "GitError";
		this.args = args;
		this.code = code;
		this.stderr = stderr;
	}
}

export interface GitRunOptions {
	/** 输入写进 stdin（例如 `git apply -`） */
	input?: string | Buffer;
	/** 超时，默认 120s（大仓库 diff 可能慢） */
	timeoutMs?: number;
	/** 额外环境变量（同名覆盖父进程）：临时 index 判「补丁是不是已经在 HEAD 里」时要用 GIT_INDEX_FILE */
	env?: Record<string, string>;
}

interface RawResult {
	code: number | null;
	stdout: Buffer;
	stderr: string;
}

function execGit(args: string[], cwd: string, opts: GitRunOptions = {}): Promise<RawResult> {
	// 所有 git 调用一律加 `-c core.quotepath=false`：默认 quotepath=true 会把非 ASCII 路径
	// C 转义成 "a/\346\227\245..." 形态（diff 头 / --name-only / status --porcelain 都一样），
	// 解析出来的路径跟用户给的路径永远对不上，中文目录名直接合不进来。这里统一让路径以原始 UTF-8 出。
	const gitArgs = ["-c", "core.quotepath=false", ...args];
	return new Promise<RawResult>((resolvePromise) => {
		const child = execFile(
			"git",
			gitArgs,
			{
				cwd,
				timeout: opts.timeoutMs ?? 120_000,
				maxBuffer: 64 * 1024 * 1024,
				windowsHide: true,
				encoding: "buffer",
				env: opts.env ? { ...process.env, ...opts.env } : process.env,
			},
			(err, stdout, stderr) => {
				const out = Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout ?? "");
				const errText = Buffer.isBuffer(stderr) ? stderr.toString("utf8") : String(stderr ?? "");
				// 超时被杀时 error.code 是字符串（'ETIMEDOUT'），被信号杀时为 null，统一归 null
				const rawCode = (err as (NodeJS.ErrnoException & { code?: unknown }) | null)?.code;
				let code: number | null;
				if (!err) {
					code = 0;
				} else if (typeof rawCode === "number") {
					code = rawCode;
				} else {
					code = null;
				}
				resolvePromise({ code, stdout: out, stderr: errText });
			},
		);
		if (opts.input !== undefined) child.stdin?.end(opts.input);
	});
}

/** 跑 git，非 0 抛 GitError，返回 trim 过的 stdout */
export async function runGit(args: string[], cwd: string, opts: GitRunOptions = {}): Promise<string> {
	const { code, stdout, stderr } = await execGit(args, cwd, opts);
	if (code !== 0) throw new GitError(args, cwd, code, stderr);
	return stdout.toString("utf8").trim();
}

/** 跑 git，非 0 抛 GitError，返回原始 Buffer（`diff --binary` 用） */
export async function runGitBuffer(args: string[], cwd: string, opts: GitRunOptions = {}): Promise<Buffer> {
	const { code, stdout, stderr } = await execGit(args, cwd, opts);
	if (code !== 0) throw new GitError(args, cwd, code, stderr);
	return stdout;
}

/** 跑 git，永不抛；用于「允许失败」的探测（如 worktree remove） */
export async function tryGit(
	args: string[],
	cwd: string,
	opts: GitRunOptions = {},
): Promise<{ ok: boolean; stdout: string; stderr: string }> {
	const { code, stdout, stderr } = await execGit(args, cwd, opts);
	return { ok: code === 0, stdout: stdout.toString("utf8").trim(), stderr };
}

/** 给 lib/repo-ensure.ts 的纯解释器（toplevelOf 等）用的「只探测不抛错」形态 */
async function probe(args: string[], cwd: string): Promise<{ status: number; stdout: string }> {
	const { code, stdout } = await execGit(args, cwd);
	return { status: code ?? -1, stdout: stdout.toString("utf8") };
}

export async function isRepo(cwd: string): Promise<boolean> {
	return isWorkTreeOf(await probe(["rev-parse", "--is-inside-work-tree"], cwd));
}

/** 工作区顶层目录（不是 git dir） */
export async function showToplevel(cwd: string): Promise<string> {
	const args = ["rev-parse", "--show-toplevel"];
	const result = await probe(args, cwd);
	const root = toplevelOf(result);
	if (!root) throw new GitError(args, cwd, result.status, "(empty output: not inside a repository)");
	return resolve(root);
}

/** 主仓库的 .git 目录；链接 worktree 里跑也能拿到主仓库的那份 */
export async function commonDir(cwd: string): Promise<string> {
	return resolve(cwd, await runGit(["rev-parse", "--git-common-dir"], cwd));
}

export async function headSha(cwd: string): Promise<string> {
	const args = ["rev-parse", "--verify", "HEAD^{commit}"];
	const result = await probe(args, cwd);
	const sha = commitOf(result);
	if (!sha) throw new GitError(args, cwd, result.status, "HEAD does not exist yet (empty repository)");
	return sha;
}

export async function revListCount(range: string, cwd: string): Promise<number> {
	const out = await runGit(["rev-list", "--count", range], cwd);
	const n = Number.parseInt(out, 10);
	return Number.isFinite(n) ? n : 0;
}

export async function worktreeAdd(worktreePath: string, branch: string, cwd: string, startPoint = "HEAD"): Promise<void> {
	await runGit(["worktree", "add", worktreePath, "-b", branch, startPoint], cwd, { timeoutMs: 300_000 });
}

export async function worktreeRemove(worktreePath: string, cwd: string): Promise<void> {
	await runGit(["worktree", "remove", "--force", worktreePath], cwd, { timeoutMs: 300_000 });
}

export async function worktreePrune(cwd: string): Promise<void> {
	await tryGit(["worktree", "prune"], cwd);
}

export async function branchDelete(branch: string, cwd: string): Promise<void> {
	// git branch -D expects a branch name, not its fully qualified ref.
	const name = branch.startsWith("refs/heads/") ? branch.slice("refs/heads/".length) : branch;
	await tryGit(["branch", "-D", "--", name], cwd);
}

/** Automatic cleanup requires the exact branch tip to be reachable from HEAD. */
export async function deleteBranchInHead(branch: string, cwd: string): Promise<boolean> {
	const branchTip = await branchTipOf(branch, cwd);
	const head = (await tryGit(["rev-parse", "--verify", "HEAD^{commit}"], cwd)).stdout;
	if (!branchTip || !validOid(head)) return false;
	if (!(await tryGit(["merge-base", "--is-ancestor", branchTip, head], cwd)).ok) return false;
	return deleteBranchAtTip(branch, branchTip, cwd, head);
}

function validOid(sha: string): boolean {
	return /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(sha);
}

function localBranchRef(branch: string): string {
	return branch.startsWith("refs/heads/") ? branch : `refs/heads/${branch}`;
}

export async function branchTipOf(branch: string, cwd: string): Promise<string | undefined> {
	const result = await tryGit(["rev-parse", "--verify", "--end-of-options", `${localBranchRef(branch)}^{commit}`], cwd);
	return result.ok && validOid(result.stdout) ? result.stdout : undefined;
}

/** Delete precisely the version accepted in a merge or ancestry check. */
export async function deleteBranchAtTip(branch: string, tip: string, cwd: string, verifiedHead?: string): Promise<boolean> {
	const ref = localBranchRef(branch);
	if (!validOid(tip) || !(await tryGit(["check-ref-format", ref], cwd)).ok) return false;
	const trees = await tryGit(["worktree", "list", "--porcelain"], cwd);
	if (!trees.ok || trees.stdout.split(/\r?\n/).includes(`branch ${ref}`)) return false;
	return (await tryGit(["update-ref", "--stdin"], cwd, {
		input: `${verifiedHead ? `verify HEAD ${verifiedHead}\n` : ""}delete ${ref} ${tip}\n`,
	})).ok;
}

/** 灌未提交改动；失败返回 stderr 而不是抛 */
export async function applyPatch3way(patchFile: string, cwd: string): Promise<{ ok: boolean; stderr: string }> {
	const res = await tryGit(["apply", "--3way", "--whitespace=nowarn", patchFile], cwd, { timeoutMs: 300_000 });
	return { ok: isCleanApply(res), stderr: res.stderr };
}

/** 直接应用到工作区（不看 index）：主工作区脏时只有它能用 */
export async function applyPatch(patchFile: string, cwd: string): Promise<{ ok: boolean; stderr: string }> {
	const res = await tryGit(["apply", "--whitespace=nowarn", patchFile], cwd, { timeoutMs: 300_000 });
	return { ok: isCleanApply(res), stderr: res.stderr };
}

/** `git apply -3` 出错时退出码也可能是 0，所以必须看 stderr */
export function isCleanApply(res: { ok: boolean; stderr: string; stdout?: string }): boolean {
	return res.ok && !/error:|fatal:|patch failed/i.test(res.stderr) && !/error:|fatal:/i.test(res.stdout ?? "");
}

/** 把当前 index 写成 tree（不改 HEAD），用于记 seed 基准 */
export async function writeTree(cwd: string): Promise<string> {
	return runGit(["write-tree"], cwd);
}

export async function mergeSquash(
	branch: string,
	cwd: string,
): Promise<{ ok: boolean; conflicts: string[]; stderr: string }> {
	const res = await tryGit(["merge", "--squash", branch], cwd, { timeoutMs: 300_000 });
	return { ok: res.ok, conflicts: await conflictedFiles(cwd), stderr: res.stderr || res.stdout };
}

/** `git merge --abort` 清掉 squash 失败残留；没有 merge/squash 在进行时视为已清理；
 *  但还得看 index：`git apply --3way` 冲突没有 merge 可 abort，只会留下 UU 这类 unmerged 条目，
 *  这时 `merge --abort` 会报 “no merge in progress”，必须再 `reset --merge` 才能把 index 清干净。 */
export async function abortMerge(cwd: string): Promise<{ ok: boolean; stderr: string }> {
	const a = await tryGit(["merge", "--abort"], cwd);
	if (a.ok) return { ok: true, stderr: "" };
	if (/no (squash )?merge in progress/i.test(a.stderr) && (await conflictedFiles(cwd)).length === 0) {
		return { ok: true, stderr: "" };
	}
	const r = await tryGit(["reset", "--merge"], cwd);
	return { ok: r.ok, stderr: [a.stderr.trim(), r.stderr.trim()].filter(Boolean).join("\n") };
}

/** 当前 index 里的冲突文件（UU/AA/DD/...） */
export async function conflictedFiles(cwd: string): Promise<string[]> {
	const out = (await tryGit(["status", "--porcelain"], cwd)).stdout;
	return out
		.split(/\r?\n/)
		.flatMap((line) => (/^(UU|AA|DD|AU|UA|DU|UD) /.test(line) ? [line.slice(3).trim()] : []))
		.filter(Boolean);
}

export async function porcelain(cwd: string): Promise<string> {
	return (await tryGit(["status", "--porcelain"], cwd)).stdout;
}

/** `add -A` 之后导出相对某个 tree 的二进制补丁（seedTree → worker 当前）。
 *  失败（超时 / 超限 / 非零退出）时 index 已被 add -A 全部暂存：留着它，后续 `git status` 会看到
 *  一大堆临时 staged 改动（SUB-6 的语义误导），所以用 `read-tree HEAD` 把 index 还原回调用前状态
 *  （只动 index、不丢工作区文件），并在错误回执里附「index 已还原」一行让调用方看得出发生过什么。
 *  成功路径与 diff 产物格式不变。 */
export async function stagedDiffBinary(cwd: string, against = "HEAD"): Promise<Buffer> {
	try {
		await runGit(["add", "-A"], cwd, { timeoutMs: 300_000 });
		return await runGitBuffer(["diff", "--cached", "--binary", against], cwd, { timeoutMs: 300_000 });
	} catch (err) {
		const restore = await tryGit(["read-tree", "HEAD"], cwd);
		const note = restore.ok
			? "index restored to HEAD via `git read-tree HEAD` (worktree files untouched)"
			: `index restore failed: ${(restore.stderr || "").trim() || "(no stderr)"}`;
		if (err instanceof GitError) {
			const detail = err.stderr.trim() || "(no stderr)";
			throw new GitError(["diff", "--cached", "--binary", against], cwd, err.code, `${detail}\n(${note})`);
		}
		throw err;
	}
}
