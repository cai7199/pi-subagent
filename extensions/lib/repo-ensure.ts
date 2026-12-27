/**
 * repo-ensure.ts — 让一个目录成为可用 git 仓库的公共实现
 *
 * auto-git 扩展用它做「干活前顺手建仓」；subagent 用它做「worker 派发前自愈」——
 * 后者还要求基线提交（worktree 建在 HEAD 上），所以这里额外提供 hasHead / ensureBaseline。
 * 默认只建仓不提交（auto-git.json 的 commit / ignore 控制）；ensureBaseline 只补空提交，
 * 绝不把目录里已有的文件写进历史。
 */
import { closeSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, openSync, renameSync, rmdirSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { isAbsolute, join, parse, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { loadJsonConfig } from "./json-config.ts";
import { execFile, spawnSync } from "node:child_process";

export type AutoGitConfig = {
	schema: number;
	enabled: boolean;
	commit: boolean;
	initialBranch: string;
	ignore: string[];
	deny: string[];
	message: string;
};

export const DEFAULT_CONFIG: AutoGitConfig = {
	schema: 1,
	enabled: true,
	commit: false,
	initialBranch: "",
	// 默认就要挡住的东西：首提交把密钥 / 依赖树 / 日志一并写进历史，
	// 而 subagent 的 worktree 从 HEAD 检出——一份 .env 会被带进每个 worker。
	ignore: [".env", ".env.*", "node_modules/", "*.log", "*.pem", "*.key"],
	deny: [],
	message: "Initial commit",
};

/** 首提交时无论如何都不入库的路径（即使目录里已有的 .gitignore 没写这些）。
 *  `git add -A` 会照单全收，所以靠 pathspec 排除兜底一层。 */
const NEVER_COMMIT = [".env", ".env.*", "node_modules", "*.log", "*.pem", "*.key"];

export const CONFIG_PATH = fileURLToPath(new URL("../auto-git/auto-git.json", import.meta.url));

/** deny 条目共用的占位符写法：${VAR} 与 %VAR% 两种（读当前进程的环境变量）。 */
const DENY_PLACEHOLDER = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}|%([A-Za-z_][A-Za-z0-9_]*)%/g;
const DENY_PLACEHOLDER_RESIDUE = /\$\{[A-Za-z_][A-Za-z0-9_]*\}|%[A-Za-z_][A-Za-z0-9_]*%/

/** 展开一条 deny 条目：失败时 value 为 undefined，reason 给出人话原因（status 原样引用）。 */
export function expandDenyEntry(entry: string): { value?: string; reason?: string } {
	let missing: string | undefined;
	const expanded = entry.replace(DENY_PLACEHOLDER, (match, braced, percented) => {
		const name = braced ?? percented;
		const value = process.env[name];
		if (value === undefined || value === "") {
			if (missing === undefined) missing = match;
			return match;
		}
		return value;
	});
	if (missing !== undefined) return { reason: `${missing} 未设置` };
	const residue = DENY_PLACEHOLDER_RESIDUE.exec(expanded);
	if (residue) return { reason: `展开后仍残留未解析占位符 ${residue[0]}` };
	return { value: expanded };
}

/** 展开全部 deny 条目：失效条目从 entries 剔除，按索引写进 failures（如 deny[0] 解析失败: ${FOO} 未设置）。 */
export function expandDenyEntries(entries: string[]): { entries: string[]; failures: string[] } {
	const result: { entries: string[]; failures: string[] } = { entries: [], failures: [] };
	entries.forEach((entry, index) => {
		const state = expandDenyEntry(entry);
		if (state.value === undefined) result.failures.push(`deny[${index}] 解析失败: ${state.reason}`);
		else result.entries.push(state.value);
	});
	return result;
}

const strings = (input: unknown): string[] =>
	Array.isArray(input) ? input.filter((item): item is string => typeof item === "string" && item.trim() !== "").map(item => item.trim()) : [];

export function normalizeConfig(raw: unknown): AutoGitConfig {
	const value = (raw ?? {}) as Record<string, unknown>;
	// 分支名进 git 参数（不经 shell），仍按 git ref 的字符集收窄，免得写进奇怪的东西。
	const branch = typeof value.initialBranch === "string" && /^[A-Za-z0-9._/-]+$/.test(value.initialBranch.trim()) ? value.initialBranch.trim() : "";
	return {
		schema: typeof value.schema === "number" && Number.isFinite(value.schema) ? Math.trunc(value.schema) : DEFAULT_CONFIG.schema,
		enabled: typeof value.enabled === "boolean" ? value.enabled : DEFAULT_CONFIG.enabled,
		commit: typeof value.commit === "boolean" ? value.commit : DEFAULT_CONFIG.commit,
		initialBranch: branch,
		ignore: value.ignore === undefined ? [...DEFAULT_CONFIG.ignore] : strings(value.ignore),
		deny: strings(value.deny),
		message: typeof value.message === "string" && value.message.trim() ? value.message.trim() : DEFAULT_CONFIG.message,
	};
}

export function loadConfig(
	file = process.env.AUTO_GIT_CONFIG || CONFIG_PATH,
	onError?: (error: Error) => void,
): AutoGitConfig {
	return loadJsonConfig(file, DEFAULT_CONFIG, normalizeConfig, onError);
}

/** 文件签名没有变化时复用解析结果。/reload 通过 force 立即重读。 */
export function createConfigReader() {
	let signature: string | undefined;
	let config = DEFAULT_CONFIG;
	let problem: Error | undefined;
	return (file: string, force = false, onError?: (error: Error) => void): AutoGitConfig => {
		let next = file;
		try {
			const stat = statSync(file, { bigint: true, throwIfNoEntry: false });
			if (stat) next += `:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
		} catch {
			// loadConfig 统一报告读取失败。
		}
		if (force || signature !== next) {
			signature = next;
			problem = undefined;
			config = loadConfig(file, (error) => { problem = error; });
		}
		if (problem) onError?.(problem);
		return config;
	};
}

const ENABLED_OVERRIDES = Symbol.for("pi.local.auto-git.enabled-overrides");
type GitSession = { getSessionId?: () => string };
type EnabledOverrides = { ids: Map<string, boolean>; managers: WeakMap<object, boolean> };

/** jiti can load this library separately for auto-git and subagent. */
function sessionEnabledOverrides(): EnabledOverrides {
	const host = globalThis as typeof globalThis & { [ENABLED_OVERRIDES]?: EnabledOverrides };
	const overrides = host[ENABLED_OVERRIDES];
	if (overrides?.ids && overrides.managers) return overrides;
	return (host[ENABLED_OVERRIDES] = { ids: new Map(), managers: new WeakMap() });
}

function sessionId(session: GitSession): string | undefined {
	try {
		return session.getSessionId?.() || undefined;
	} catch {
		return undefined;
	}
}

export function gitEnabledOverride(session: GitSession | undefined): boolean | undefined {
	if (!session) return undefined;
	const id = sessionId(session);
	const overrides = sessionEnabledOverrides();
	return id ? overrides.ids.get(id) : overrides.managers.get(session);
}

export function setGitEnabledOverride(session: GitSession | undefined, enabled: boolean | undefined): void {
	if (!session) return;
	const id = sessionId(session);
	const overrides = sessionEnabledOverrides();
	if (id) {
		if (enabled === undefined) overrides.ids.delete(id);
		else overrides.ids.set(id, enabled);
	} else if (enabled === undefined) {
		overrides.managers.delete(session);
	} else {
		overrides.managers.set(session, enabled);
	}
}

// ── 路径归一化：实现在 lib/paths.ts，这里转出给既有调用方 ────────────────

import { expandUserPath, inside, pathKey } from "./paths.ts";

export { expandUserPath, inside, pathKey };

/** 配置命中的拒绝前缀：这是用户自己定的规则，提示按常规信息给出；内置保护才值得警告。 */
export const CONFIG_DENY_PREFIX = "deny list covers ";

/** 受保护位置；返回原因，返回 undefined 表示可以建仓库。 */
export function denyReason(dir: string, config: AutoGitConfig): string | undefined {
	const key = pathKey(dir);
	if (key === pathKey(parse(resolve(dir)).root)) return "drive root";
	if (key === pathKey(homedir())) return "home directory";
	// 挡的是「程序自留地」：AppData 树、系统目录、临时目录，以及 ssh / 云凭据这类配置目录——
	// 在那里建仓，git 会把私钥和缓存当普通文件看。
	// 别把 %APPDATA% 的父目录塞进来：那等于整个 %USERPROFILE%，Windows 上最常见的项目位置会全部
	// 建不了仓（主目录**本身**由上面那行单独挡，它下面正常放项目）。
	const profile = homedir();
	const protectedPaths = [
		tmpdir(),
		process.env.WINDIR,
		process.env.ProgramFiles,
		process.env["ProgramFiles(x86)"],
		process.env.ProgramData,
		process.env.APPDATA,
		process.env.LOCALAPPDATA,
		join(profile, ".ssh"),
		join(profile, ".gnupg"),
		join(profile, ".aws"),
		join(profile, ".azure"),
		join(profile, ".kube"),
	];
	for (const candidate of protectedPaths) {
		if (candidate && inside(dir, candidate)) return `protected location (${candidate})`;
	}
	if (process.env.PI_CODING_AGENT_DIR && inside(dir, process.env.PI_CODING_AGENT_DIR)) return "pi agent directory";
	if (/(^|[\\/])node_modules([\\/]|$)/i.test(key)) return "inside node_modules";
	if (/(^|[\\/])\.git([\\/]|$)/i.test(key)) return "inside .git";
	// 占位符在消费层统一展开：auto-git 与 subagent 都只传原始配置，两条路径共用同一份规则；
	// 失效条目（变量未设/为空/残留占位符）在这里忽略，/auto-git status 另行按索引报出。
	for (const rawEntry of config.deny) {
		const expanded = expandDenyEntry(rawEntry);
		if (expanded.value === undefined) continue;
		if (inside(dir, expandUserPath(expanded.value))) return `${CONFIG_DENY_PREFIX}${expanded.value}`;
	}
	return undefined;
}

// ── git 调用 ──────────────────────────────────────────────────────────────

export type GitResult = { status: number; stdout: string; stderr: string; missing?: boolean };
export type GitRunner = (args: string[], cwd: string, environment?: NodeJS.ProcessEnv) => GitResult;
type GitStep = Parameters<GitRunner>;

/** 同步入口保留给既有调用方。ENOENT 记为 missing。 */
export function spawnGit(args: string[], cwd: string, env?: NodeJS.ProcessEnv): GitResult {
	const result = spawnSync("git", args, { cwd, env: { ...process.env, LC_ALL: "C", ...env }, encoding: "utf8", windowsHide: true, timeout: 15_000 });
	if (result.error && (result.error as NodeJS.ErrnoException).code === "ENOENT") return { status: -1, stdout: "", stderr: "", missing: true };
	return { status: result.status ?? -1, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

export function runRepoGit(args: string[], cwd: string, env?: NodeJS.ProcessEnv): Promise<GitResult> {
	return new Promise((done) => {
		execFile("git", args, { cwd, env: { ...process.env, LC_ALL: "C", ...env }, encoding: "utf8", windowsHide: true, timeout: 15_000 }, (error, stdout, stderr) => {
			done({ status: error ? (typeof error.code === "number" ? error.code : -1) : 0, stdout, stderr,
				...(error?.code === "ENOENT" ? { missing: true } : {}) });
		});
	});
}

/**
 * `rev-parse` 输出的解释层：同步执行器（GitResult）和异步执行器（subagent/git.ts）共用这一份，
 * 免得「空仓库 HEAD 打的是字面量」这类坑在两边各踩一次。
 */
export type GitProbe = { status: number; stdout: string };

/** `--show-toplevel` → 工作树根；不在仓库里返回 undefined。 */
export function toplevelOf(probe: GitProbe): string | undefined {
	if (probe.status !== 0) return undefined;
	const line = probe.stdout.split(/\r?\n/).find(entry => entry.trim() !== "");
	return line ? line.trim() : undefined;
}

/** `--is-inside-work-tree` → 是否在 git 工作树内。 */
export function isWorkTreeOf(probe: GitProbe): boolean {
	return probe.status === 0 && probe.stdout.trim() === "true";
}

/** 空仓库里 `rev-parse HEAD` 把字面量 "HEAD" 打到 stdout，所以只认「成功 + 不是字面量」。 */
export function commitOf(probe: GitProbe): string | undefined {
	const out = probe.stdout.trim();
	return probe.status === 0 && out !== "" && out !== "HEAD" ? out : undefined;
}

export function repoRoot(dir: string, git: GitRunner = spawnGit): { root?: string; missing?: boolean } {
	const result = git(["-C", dir, "rev-parse", "--show-toplevel"], dir);
	if (result.missing) return { missing: true };
	const root = toplevelOf(result);
	return root ? { root } : {};
}

/** 同步探针：只用于派发前的一次性入参校验（异步会让调用方拿不到即时抛错）。 */
export function isWorkTreeSync(dir: string, git: GitRunner = spawnGit): boolean {
	return isWorkTreeOf(git(["rev-parse", "--is-inside-work-tree"], dir));
}

export type EnsureOptions = {
	git?: GitRunner;
	allow?: Set<string>;
	deny?: Set<string>;
	/** 目录不存在时是否先建出来（write / edit 的目标目录；write 本来也会建父目录）。 */
	create?: boolean;
	/** commit 时只 add 这些路径（相对仓库根）；省略才表示 add -A .。 */
	paths?: string[];
};

export type EnsureResult = {
	dir: string;
	action: "initialized" | "already" | "denied" | "missing" | "no-git" | "failed";
	reason?: string;
	detail?: string;
	/** 非阻断提示（如「已有提交、存在未触碰的 staged 改动」）。 */
	note?: string;
	commit?: { ok: boolean; detail?: string };
};

export function ensureRepo(dir: string, config: AutoGitConfig, options: EnsureOptions = {}): EnsureResult {
	const git = options.git ?? spawnGit;
	const operations = ensureRepoSteps(dir, config, options);
	try {
		let step = operations.next();
		while (!step.done) step = operations.next(git(...step.value));
		return step.value;
	} finally {
		operations.return({ dir, action: "failed" });
	}
}

export async function ensureRepoAsync(
	dir: string,
	config: AutoGitConfig,
	options: Omit<EnsureOptions, "git"> = {},
): Promise<EnsureResult> {
	const operations = ensureRepoSteps(dir, config, options);
	try {
		let step = operations.next();
		while (!step.done) step = operations.next(await runRepoGit(...step.value));
		return step.value;
	} finally {
		operations.return({ dir, action: "failed" });
	}
}

function* ensureRepoSteps(dir: string, config: AutoGitConfig, options: EnsureOptions): Generator<GitStep, EnsureResult, GitResult> {
	const target = resolve(dir);
	if (!config.enabled) return { dir: target, action: "denied", reason: "auto-git is disabled" };
	if (options.deny?.has(pathKey(target))) return { dir: target, action: "denied", reason: "denied for this session" };
	const allowed = options.allow?.has(pathKey(target)) ?? false;
	if (!allowed) {
		const reason = denyReason(target, config);
		if (reason) return { dir: target, action: "denied", reason };
	}

	let stat = statSync(target, { throwIfNoEntry: false });
	if (!stat) {
		if (!options.create) return { dir: target, action: "missing", reason: "directory does not exist" };
		try {
			mkdirSync(target, { recursive: true });
		} catch (error) {
			return { dir: target, action: "failed", detail: String(error) };
		}
		stat = statSync(target, { throwIfNoEntry: false });
	}
	if (!stat?.isDirectory()) return { dir: target, action: "missing", reason: "not a directory" };

	const probe = yield [["-C", target, "rev-parse", "--show-toplevel"], target];
	if (probe.missing) return { dir: target, action: "no-git" };
	const existing = toplevelOf(probe);
	if (existing) return { dir: target, action: "already", detail: existing };
	if (probe.status !== 128 || (probe.stderr && !/not a git repository/i.test(probe.stderr))) {
		return { dir: target, action: "failed", detail: probe.stderr.trim() || `repository probe exited ${probe.status}` };
	}
	if (process.env.GIT_DIR || process.env.GIT_WORK_TREE || process.env.GIT_COMMON_DIR || process.env.GIT_INDEX_FILE) {
		return { dir: target, action: "denied", reason: "custom Git paths are active" };
	}

	const init = yield [["init", "--quiet", ...(config.initialBranch ? ["-b", config.initialBranch] : []), target], target];
	if (init.missing) return { dir: target, action: "no-git" };
	if (init.status !== 0) return { dir: target, action: "failed", detail: (init.stderr || init.stdout).trim() || `git init exited ${init.status}` };

	writeIgnore(target, config.ignore);
	if (!config.commit) return { dir: target, action: "initialized" };

	const scoped = options.paths === undefined ? undefined : usablePaths(target, options.paths);
	if (scoped?.length === 0) return { dir: target, action: "initialized", commit: { ok: false, detail: "no eligible paths to commit" } };
	const paths = scoped?.map((path) => `:(literal)${relative(target, path).split(sep).join("/") || "."}`) ?? ["."];
	const gitDir = join(target, ".git");
	const index = join(gitDir, "index");
	const lock = join(gitDir, "index.lock");
	let ownsLock = false;
	let scratch: string | undefined;
	let tempIndex: string | undefined;
	const skipped = (detail: string): EnsureResult => ({ dir: target, action: "initialized", commit: { ok: false, detail } });
	try {
		if (!options.git || existsSync(gitDir)) {
			const fd = openSync(lock, "wx");
			ownsLock = true;
			closeSync(fd);
			const head = yield [["rev-parse", "--verify", "HEAD^{commit}"], target];
			if (commitOf(head) || existsSync(index)) return skipped("repository acquired a HEAD or staged entries during initialization");
			scratch = mkdtempSync(join(gitDir, "pi-initial-index-"));
			tempIndex = join(scratch, "index");
		}
		const env = tempIndex ? { GIT_INDEX_FILE: tempIndex } : undefined;
		const added = yield [["add", "-A", "--", ...paths, ...NEVER_COMMIT.map((pattern) => `:(exclude)${pattern}`)], target, env];
		if (added.status !== 0) return skipped((added.stderr || added.stdout).trim() || "git add failed");
		const committed = yield [["commit", "-m", config.message, "--no-gpg-sign"], target, env];
		if (committed.status !== 0) return skipped(identityHint(committed));
		if (tempIndex) {
			copyFileSync(tempIndex, lock);
			renameSync(lock, index);
			ownsLock = false;
		}
		return { dir: target, action: "initialized", commit: { ok: true } };
	} catch (error) {
		return skipped(String(error));
	} finally {
		if (ownsLock) removeOwnFile(lock);
		if (tempIndex) {
			removeOwnFile(tempIndex);
			removeOwnFile(`${tempIndex}.lock`);
		}
		if (scratch) {
			try { rmdirSync(scratch); } catch { /* keep an inaccessible scratch directory */ }
		}
	}
}

function removeOwnFile(path: string): void {
	try { unlinkSync(path); } catch { /* already removed or inaccessible */ }
}

/**
 * paths 的可提交子集：只收「在 target 内」且「此刻确实存在」的条目。
 *
 * 存在性过滤不是洁癖：auto-git 的 paths 来自 write/edit 的 tool_call（**文件落盘之前**），
 * 把还没创建的路径交给 `git add` 会以 `did not match any files` 非零退出，整条初始提交就丢了。
 * 显式路径全部不可用时跳过首提。
 */
function usablePaths(target: string, paths: readonly string[] | undefined): string[] {
	const out: string[] = [];
	for (const entry of paths ?? []) {
		const raw = String(entry ?? "").trim();
		if (!raw) continue;
		const abs = isAbsolute(raw) ? raw : join(target, raw);
		if (!inside(abs, target)) continue;
		if (!existsSync(abs)) continue;
		if (!out.includes(abs)) out.push(abs);
	}
	return out;
}

function identityHint(result: GitResult): string {
	const text = (result.stderr || result.stdout).trim();
	return /user\.(name|email)|who you are|auto-detect/i.test(text) ? "git user.name / user.email are not configured" : text || "git commit failed";
}

/** 只在没有 .gitignore 时写；已有内容一律不动。 */
export function writeIgnore(dir: string, lines: string[]): boolean {
	if (!lines.length) return false;
	try {
		writeFileSync(join(dir, ".gitignore"), `${lines.join("\n")}\n`, { flag: "wx" });
		return true;
	} catch {
		return false;
	}
}

// ── 基线提交（subagent 的 worktree 需要） ─────────────────────────────────

export const BASELINE_MESSAGE = "baseline: empty commit (subagent worktree base)";

/**
 * HEAD 是否已出生。空仓库里 `rev-parse HEAD` 会把字面量 "HEAD" 打到 stdout 再退出 128，
 * 所以不能只看 stdout 非空（worktree.ts 踩过同一个坑）。
 */
export function hasHead(dir: string, git: GitRunner = spawnGit): boolean {
	return commitOf(git(["-C", dir, "rev-parse", "--verify", "HEAD^{commit}"], dir)) !== undefined;
}

/** 没有身份配置时的兜底：只作用于这一条命令，不改用户 git config。 */
const FALLBACK_IDENTITY = ["-c", "user.name=pi subagent", "-c", "user.email=subagent@pi.local"];

export type BaselineResult = { ok: boolean; created: boolean; detail?: string };

/**
 * worktree 必须有基线 commit，但派发不该把目录里已有的文件写进历史：
 * 只补一条空提交（--allow-empty），未跟踪文件保持未跟踪。
 * 先按用户自己的身份提交；失败了才用兜底身份重试一次。
 */
export function ensureBaseline(
	dir: string,
	options: { git?: GitRunner; message?: string } = {},
): BaselineResult {
	const git = options.git ?? spawnGit;
	const operations = baselineSteps(dir, options.message);
	let step = operations.next();
	while (!step.done) step = operations.next(git(...step.value));
	return step.value;
}

export async function ensureBaselineAsync(dir: string, message?: string): Promise<BaselineResult> {
	const operations = baselineSteps(dir, message);
	let step = operations.next();
	while (!step.done) step = operations.next(await runRepoGit(...step.value));
	return step.value;
}

function* baselineSteps(dir: string, message = BASELINE_MESSAGE): Generator<GitStep, BaselineResult, GitResult> {
	const head = yield [["rev-parse", "--verify", "HEAD^{commit}"], dir];
	if (commitOf(head)) return { ok: true, created: false };
	const args = ["commit", "--only", "--allow-empty", "--no-gpg-sign", "-m", message];
	let result = yield [args, dir];
	if (result.status !== 0) result = yield [[...FALLBACK_IDENTITY, ...args], dir];
	if (result.status !== 0) {
		return { ok: false, created: false, detail: (result.stderr || result.stdout).trim() || `git commit exited ${result.status}` };
	}
	return { ok: true, created: true };
}
