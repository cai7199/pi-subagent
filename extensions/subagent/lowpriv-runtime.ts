/** Windows task-local state and the ACL manifest consumed by the restricted-token bridge. */
import { spawnSync, type ChildProcess } from "node:child_process";
import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, isAbsolute, join, parse, resolve } from "node:path";

import type { FsKind, Runner } from "./deps-guard.ts";
import { classifyVolumeFs, probeVolumeFsCached } from "./deps-guard.ts";
import { skillLibraryRoots } from "./skill-lib.ts";
import { agentDir } from "../lib/agent-dir.ts";
import {
	classifyPath,
	decideIsolation,
	formatIsolationReport,
	type IsolationRole,
	type PathFacts,
} from "./isolation-capability.ts";
import { launchLowPrivChild, serializeBridgeEnv } from "./lowpriv-launcher.ts";
import { taskPaths } from "./state.ts";
import type { WorkerSpawnPlan } from "./spawn-plan.ts";

import {
	LOWPRIV_BRIDGE_VERSION,
	lowPrivConfigFromEnv,
	type LowPrivRuntimeConfig,
} from "./lowpriv-config.ts";

export { lowPrivConfigFromEnv } from "./lowpriv-config.ts";
export type { LowPrivRuntimeConfig } from "./lowpriv-config.ts";

/** 父 agentDir 里子进程注册自定义 provider 需要的配置文件；不复制 sessions/ 等会话状态。 */
const LOWPRIV_SEED_FILES = ["models.json", "auth.json", "settings.json", "models-store.json"] as const;

/**
 * 把父 Pi 的 provider 配置复制到 task-local agentDir。
 * 低权 agentDir 是空的，子 Pi 看不到 agnes 等自定义 provider；
 * 复制 models.json（含 endpoint/apiKey）和 auth.json 是必要的，settings.json 只作默认值兜底。
 * 失败不阻断 spawn：没有这些文件时仍可能用内置 provider，真正失败会在子进程 stderr 里出现。
 */
export function seedLowPrivAgentConfig(parentAgentDir: string | undefined, childAgentDir: string): void {
	if (!parentAgentDir) return;
	if (resolve(parentAgentDir) === resolve(childAgentDir)) return;
	if (!existsSync(parentAgentDir)) return;
	for (const name of LOWPRIV_SEED_FILES) {
		const source = join(parentAgentDir, name);
		if (!existsSync(source)) continue;
		try {
			if (name === "settings.json") {
				// 子进程已经用 `--no-extensions` + 显式 `-e` 加载扩展；若把父 settings 的
				// `packages` 原样带进 task-local agent，Pi 会把每个包重新 git clone/npm install
				// 到 lowpriv/agent，单次启动多出数十秒。这里只保留 provider/默认值，剥掉 packages。
				const parsed: unknown = JSON.parse(readFileSync(source, "utf8"));
				if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
					const settings = { ...(parsed as Record<string, unknown>) };
					delete settings.packages;
					writeFileSync(join(childAgentDir, name), JSON.stringify(settings, null, 2), "utf8");
					continue;
				}
			}
			copyFileSync(source, join(childAgentDir, name));
		} catch {
			/* 单个配置复制失败不阻断；子进程会给出缺 provider 的明确错误 */
		}
	}
}

/** 从 `-e/--skill` argv 里挑出父 agentDir 下的扩展/技能路径，另加主代理技能库根目录（skill_search 按需发现要整库可读），授予低权只读。 */
export function readonlyArgPaths(args: string[], parentAgentDir: string | undefined): { trees: string[]; files: string[] } {
	const trees = new Set<string>();
	const files = new Set<string>();
	if (!parentAgentDir) return { trees: [], files: [] };
	const root = resolve(parentAgentDir);
	const consider = (candidate: string): void => {
		if (!candidate || candidate.startsWith("builtin:")) return;
		const p = resolve(candidate);
		if (!existsSync(p)) return;
		try {
			if (statSync(p).isDirectory()) trees.add(p);
			else {
				files.add(p);
				// 入口文件能打开不代表它的 import 能打开：入口的兄弟模块/依赖在包根下。
				// 以最近的 package.json 为包根授整树 RX；没有 package.json 就退到入口所在目录。
				trees.add(packageRootOf(p, isUnder(root, p) ? root : parse(p).root));
			}
		} catch {
			/* 读不到就当不存在 */
		}
	};
	for (let i = 0; i < args.length; i += 1) {
		const arg = args[i];
		if (arg === "-e" || arg === "--skill" || arg === "--extension") consider(args[i + 1] ?? "");
		else if (arg.startsWith("--skill=") || arg.startsWith("--extension=")) consider(arg.slice(arg.indexOf("=") + 1));
	}
	// 子代理技能按需发现（skill-latch 的 skill_search）读的是主代理整个技能库：库根目录整目录授只读，
	// 否则 ACL 模式下子进程一读就被拒。与 -e/--skill 旧授权叠加而非替代（兼容旧定义里的显式技能路径）。
	// 钉死耦合点：此处与 env 路径（skillDiscoveryEnv → skillLibraryRoots，skill-lib.ts:151/162）都用默认 options 推导根目录，
	// 两处必须同步：将来任何一处改传 options（如传任务 cwd），另一处也要跟上，否则 SUBAGENT_SKILL_LIB 与读 ACL 会脱钩。
	for (const dir of skillLibraryRoots(parentAgentDir)) consider(dir);
	return { trees: [...trees], files: [...files] };
}

function packageRootOf(file: string, boundary: string): string {
	const fallback = dirname(file);
	let dir = fallback;
	while (isUnder(boundary, dir)) {
		if (existsSync(join(dir, "package.json"))) return dir === boundary ? fallback : dir;
		const next = dirname(dir);
		if (next === dir || !isUnder(boundary, next)) break;
		dir = next;
	}
	return fallback;
}


const realRunner: Runner = (file, args) => {
	try {
		const res = spawnSync(file, args, { windowsHide: true, encoding: "utf8", timeout: 20_000 });
		return { status: res.status ?? 1, stdout: String(res.stdout ?? "") };
	} catch {
		return { status: 1, stdout: "" };
	}
};

function factsOf(path: string, run: Runner): PathFacts {
	const classification = classifyPath(path);
	let stat: ReturnType<typeof lstatSync> | undefined;
	try {
		stat = lstatSync(path);
	} catch {
		stat = undefined;
	}
	const fs: FsKind = classifyVolumeFs(probeVolumeFsCached(path, run));
	return {
		path,
		kind: classification.kind,
		drive: classification.drive,
		fs,
		exists: !!stat,
		directory: !!stat?.isDirectory(),
		reparse: stat ? (stat.isSymbolicLink() ? "symlink" : "none") : "unknown",
	};
}

function isUnder(root: string, child: string): boolean {
	const r = resolve(root).toLowerCase().replace(/\\+$/, "");
	const c = resolve(child).toLowerCase().replace(/\\+$/, "");
	return c === r || c.startsWith(`${r}\\`);
}

/** Refuse a redirected write root or pre-existing files shared with another directory.
 * Windows may propagate an inheritable DACL to existing descendants when granting it.
 * Links that stay inside `root` are harmless; escaping or unreadable links fail closed
 * instead of downgrading the task to the weaker fallback. */
export function verifyWritableTree(path: string, root = path): void {
	const stat = lstatSync(path);
	if (stat.isSymbolicLink()) {
		let target: string;
		try { target = realpathSync.native(path); } catch { throw new Error(`linked writable path is unreadable: ${path}`); }
		if (!isUnder(root, target)) throw new Error(`linked writable path escapes the writable root: ${path} -> ${target}`);
		return;
	}
	if (!stat.isDirectory()) {
		if (!stat.isFile()) throw new Error(`cannot lease a non-regular writable path: ${path}`);
		if (stat.nlink !== 1) {
			const result = spawnSync("fsutil", ["hardlink", "list", path], { encoding: "utf8", windowsHide: true, timeout: 15_000 });
			if (result.error || result.status !== 0) {
				throw new Error(`cannot inspect hardlinks for writable path: ${path}: ${(result.stderr || result.error?.message || `fsutil exit ${result.status}`).trim()}`);
			}
			const names = (result.stdout ?? "").split(/\r?\n/).map(line => line.trim()).filter(line => line.length > 0 && isAbsolute(line));
			if (names.length === 0) throw new Error(`cannot inspect hardlinks for writable path: ${path}: no paths reported`);
			for (const name of names) {
				const full = /^[A-Za-z]:/.test(name) ? name : resolve(parse(path).root, name);
				if (!isUnder(root, full)) throw new Error(`linked writable path escapes the writable root: ${path} -> ${full}`);
			}
		}
		return;
	}
	for (const name of readdirSync(path)) verifyWritableTree(join(path, name), root);
}

/** Only pre-launch ACL unavailability may fall back to the command guard. */
export class LowPrivUnavailableError extends Error {}

/** 回退判定：只有 LowPrivUnavailableError 或权限类 errno 允许降级；ENOENT 等配置/路径错误必须失败。 */
export function isLowPrivFallback(error: unknown): boolean {
	if (error instanceof LowPrivUnavailableError) return true;
	const code = (error as NodeJS.ErrnoException | undefined)?.code;
	return ["EACCES", "EPERM", "EROFS", "ENOTSUP", "EBUSY"].includes(code ?? "");
}

export interface LowPrivPrepared {
	child: ChildProcess;
	cleanup: (abnormal?: boolean) => Promise<void>;
	startedFile: string;
}

/** 低权启动的“已判定”部分：只读探测，不建目录、不写文件、不起进程。 */
export interface LowPrivPlan {
	plan: WorkerSpawnPlan;
	role: IsolationRole;
	worker: boolean;
	cwd: string;
	taskDir: string;
	paths: ReturnType<typeof taskPaths>;
	worktree?: string;
	target: string;
	tooling: string;
	parentAgent: string;
	readRoots: string[];
	writable: string[];
	/** 显式写根（subagent.json.writeRoots）：运行时只建/授根本身，已有子树的递归授权在 setup 完成。 */
	extraWritable: string[];
	stdioShim: string;
	bridgeExe: string;
}

/** 校验路径/能力并算出读写根；ACL 不可用抛 LowPrivUnavailableError，配置错误抛普通 Error。 */
export function planLowPrivSpawn(input: {
	plan: WorkerSpawnPlan; cwd: string; role: IsolationRole; config: LowPrivRuntimeConfig;
	repo?: string; worktree?: string; run?: Runner; writeRoots?: string[];
}): LowPrivPlan {
	const { plan, config, role } = input;
	const run = input.run ?? realRunner;
	const taskDir = plan.taskDir && resolve(plan.taskDir);
	if (!taskDir) throw new Error("low-priv spawn: missing task directory");
	const paths = taskPaths(taskDir);
	const worker = role === "worker";
	const cwd = resolve(input.cwd);
	const worktree = worker ? paths.worktree : undefined;
	if (worker && (!input.repo || !input.worktree || resolve(input.worktree).toLowerCase() !== worktree!.toLowerCase()
		|| cwd.toLowerCase() !== worktree!.toLowerCase())) {
		throw new Error("write agent requires this dispatch's generated worktree");
	}
	const target = worker ? resolve(input.repo!) : cwd;
	if (!existsSync(config.bridgeExe)) throw new LowPrivUnavailableError("restricted bridge missing; run /subagent-setup");
	if (run(config.bridgeExe, ["--lease-version"]).stdout.trim() !== LOWPRIV_BRIDGE_VERSION) throw new LowPrivUnavailableError("AppContainer bridge upgrade required; run /subagent-setup");
	const tooling = config.tooling ?? plan.depsDir ?? plan.env.SUBAGENT_DEPS_DIR;
	if (!tooling) throw new LowPrivUnavailableError("cannot locate the Pi installation for the restricted child");
	const decision = decideIsolation(role, {
		target: factsOf(target, run), tooling: factsOf(tooling, run),
		scratch: worktree ? factsOf(worktree, run) : undefined,
	}, { allowBestEffort: false });
	if (decision.mode !== (worker ? "os-write" : "os-readonly")) {
		throw new LowPrivUnavailableError(`low-priv spawn refused: ${formatIsolationReport(decision)} — ${decision.reasons.join(", ")}`);
	}
	if (realpathSync.native(taskDir).toLowerCase() !== taskDir.toLowerCase() || isUnder(tooling, taskDir)) {
		throw new Error("task directory must be a physical path outside the Pi installation");
	}
	const parentAgent = plan.env.PI_CODING_AGENT_DIR || agentDir();
	const argPaths = readonlyArgPaths(plan.args, parentAgent);
	const extensionRoot = fileURLToPath(new URL("../", import.meta.url));
	const stdioShim = fileURLToPath(new URL("./native/appcontainer-stdio.cjs", import.meta.url));
	const readers = new Set([target, resolve(tooling), taskDir, extensionRoot, ...argPaths.trees, ...argPaths.files]);
	for (let i = 0; i < plan.args.length - 1; i++) {
		if (!["-e", "--extension", "--skill"].includes(plan.args[i])) continue;
		const entry = plan.args[i + 1];
		if (existsSync(entry)) readers.add(statSync(entry).isDirectory() ? entry : dirname(entry));
	}
	// AppContainer resolves a granted file by its full path. Changing an ancestor
	// DACL can make Windows propagate ACL metadata through an entire installation.
	const distinct = [...new Map([...readers].map(path => [resolve(path).toLowerCase(), resolve(path)])).values()];
	const readRoots = distinct.filter(path => !distinct.some(other =>
		path !== other && isUnder(other, path) && statSync(other).isDirectory()));

	// Protocol output and private Pi state are explicit exceptions. Never create an empty
	// report payload: its existence is the parent's success signal.
	const writable = [join(taskDir, "scratch"), join(taskDir, "qa"), paths.sessions, paths.tmp, paths.npmCache];
	const extraWritable = [...new Map((input.writeRoots ?? []).map(path => [resolve(path).toLowerCase(), resolve(path)])).values()];
	return { plan, role, worker, cwd, taskDir, paths, worktree, target, tooling, parentAgent, readRoots, writable, extraWritable, stdioShim, bridgeExe: config.bridgeExe };
}

/** 落盘并启动：建可写目录、写 env/lease、起 bridge；失败时回收本次 launchDir。 */
export function materializeLowPrivSpawn(low: LowPrivPlan): LowPrivPrepared {
	const { plan, worker, cwd, taskDir, paths, worktree, target, writable, extraWritable, stdioShim, bridgeExe } = low;
	for (const dir of writable) {
		mkdirSync(dir, { recursive: true });
		verifyWritableTree(dir, dir);
	}
	// 显式写根可能很大：只检查根本身，递归授权由 /subagent-setup 做；
	// 否则每次派发都遍历整棵树，正好违背这次“运行流畅”的目标。
	for (const dir of extraWritable) {
		mkdirSync(dir, { recursive: true });
		const stat = lstatSync(dir);
		if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error(`cannot lease a linked writable root: ${dir}`);
	}
	if (worktree) verifyWritableTree(worktree, worktree);
	// A separate, parent-owned directory for the bootstrap and its journal. No write
	// grant is made to it or to taskDir, including meta, owner, policy and Git state.
	sweepTaskLeases(taskDir, bridgeExe);
	const launchDir = mkdtempSync(join(taskDir, ".lease-"));
	const stateDir = join(launchDir, "state");
	const home = join(stateDir, "home"), childAgent = join(stateDir, "agent"), lens = join(stateDir, "lens");
	const appData = join(home, "AppData", "Roaming"), localAppData = join(home, "AppData", "Local");
	const envFile = join(launchDir, "child.env"), leaseFile = join(launchDir, "lease");
	const cleanup = async (abnormal = false): Promise<void> => {
		// This callback runs after the bridge has exited and its job handle has closed.
		const journal = leaseFile + ".active";
		if (abnormal || existsSync(journal)) {
			const recovery = spawnSync(bridgeExe, ["--release-stale", journal], { windowsHide: true, encoding: "utf8" });
			if (recovery.status !== 0) throw new Error("ACL recovery deferred: " + (recovery.stderr.trim() || recovery.error?.message || journal));
		}
		await rm(launchDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 });
	};
	try {
		for (const dir of [home, childAgent, lens, appData, localAppData]) mkdirSync(dir, { recursive: true });
		seedLowPrivAgentConfig(low.parentAgent, childAgent);
		const env = {
			...plan.env, USERPROFILE: home, HOME: home,
			NODE_OPTIONS: [plan.env.NODE_OPTIONS, "--preserve-symlinks", "--preserve-symlinks-main", "--require=" + JSON.stringify(stdioShim)].filter(Boolean).join(" "),
			HOMEDRIVE: home.slice(0, 2), HOMEPATH: home.slice(2), APPDATA: appData, LOCALAPPDATA: localAppData,
			PI_CODING_AGENT_DIR: childAgent, PI_LENS_HOME: lens, SUBAGENT_PRIVATE_STATE: "1",
			TEMP: paths.tmp, TMP: paths.tmp, TMPDIR: paths.tmp, NPM_CONFIG_CACHE: paths.npmCache,
			GIT_OPTIONAL_LOCKS: "0", GIT_CONFIG_COUNT: worker ? "2" : "1",
			GIT_CONFIG_KEY_0: "safe.directory", GIT_CONFIG_VALUE_0: cwd,
			...(worker && { GIT_CONFIG_KEY_1: "safe.directory", GIT_CONFIG_VALUE_1: target }),
		};
		writeFileSync(envFile, serializeBridgeEnv(env), { flag: "wx" });
		writeFileSync(leaseFile, leaseManifest([], low.readRoots, [...writable, ...extraWritable, stateDir, ...(worktree ? [worktree] : [])]), { flag: "wx" });
		writeFileSync(join(launchDir, "owner"), String(process.pid), { flag: "wx" });
		const child = launchLowPrivChild({ bridgeExe, cwd, app: process.execPath, args: plan.args, envFile, leaseFile });
		// Use the live bridge as the lease owner so recovery also works while the parent is still running.
		if (child.pid) {
			try { writeFileSync(join(launchDir, "owner"), String(child.pid)); } catch { /* The parent remains the recovery owner. */ }
		}
		return { child, cleanup, startedFile: leaseFile + ".started" };
	} catch (err) {
		void cleanup().catch(() => { /* Orphan sweep retains the recovery journal. */ });
		throw err;
	}
}

/** 组合入口：判定 + 落盘启动。调用方通常只需要这一个函数。 */
export function prepareLowPrivSpawn(input: {
	plan: WorkerSpawnPlan; cwd: string; role: IsolationRole; config: LowPrivRuntimeConfig;
	repo?: string; worktree?: string; run?: Runner; writeRoots?: string[];
}): LowPrivPrepared {
	return materializeLowPrivSpawn(planLowPrivSpawn(input));
}

/** One rule per physical path, with explicit write roots taking precedence. */
export function leaseManifest(traverse: Iterable<string>, readers: Iterable<string>, writers: Iterable<string>): string {
	const entries = new Map<string, { path: string; mode: string }>();
	for (const [mode, paths] of [["X", traverse], ["R", readers], ["M", writers]] as const) {
		for (const path of paths) {
			if (/[\r\n\t]/.test(path)) throw new Error("invalid character in ACL path");
			entries.set(resolve(path).toLowerCase(), { path: resolve(path), mode });
		}
	}
	return [...entries.values()].map(({ path, mode }) => mode + "\t" + path).join("\n") + "\n";
}

/** A killed bridge can leave ACEs for an expired logon. Reap only our launch
 * directories and use the same native DACL lock as live workers. */
export function sweepTaskLeases(taskDir: string, bridge: string): void {
	const tasksDir = dirname(taskDir);
	for (const task of readdirSync(tasksDir, { withFileTypes: true })) {
		if (!task.isDirectory()) continue;
		const path = join(tasksDir, task.name);
		for (const entry of readdirSync(path, { withFileTypes: true })) {
			if (!entry.isDirectory() || !/^\.lease-[\da-z]{6}$/i.test(entry.name)) continue;
			const launch = join(path, entry.name);
			try {
				const pid = Number(readFileSync(join(launch, "owner"), "utf8"));
				if (!Number.isSafeInteger(pid) || pid <= 0) continue;
				try { process.kill(pid, 0); continue; } catch (err) {
					if ((err as NodeJS.ErrnoException).code !== "ESRCH") continue;
				}
				const journal = join(launch, "lease.active");
				if (existsSync(journal) && spawnSync(bridge, ["--release-stale", journal], { windowsHide: true }).status !== 0) continue;
				rmSync(launch, { recursive: true, force: true });
			} catch { /* A live cleanup or a later dispatch can take over. */ }
		}
	}
}
