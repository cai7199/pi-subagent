/** AppContainer setup runs as the invoking user. Windows asks for elevation for drive-root read grants and the package's loopback rule. */
import { spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { depsDirOfCli, resolveDepsDir } from "./deps-guard.ts";
import { LOWPRIV_BRIDGE_VERSION, lowPrivConfigFile, lowPrivConfigFromEnv, type LowPrivRuntimeConfig } from "./lowpriv-config.ts";
import { disableSubagentAcl, enableSubagentAcl, readSubagentConfig } from "./config.ts";

export type SetupStatus = "off" | "ready" | "setup-required" | "misconfigured" | "unsupported";

/**
 * 低权隔离就是 Windows AppContainer；macOS / Linux 上没有对应实现，子代理直接走内置路径与命令检查。
 * 这些平台不该提示“未启用 /subagent-setup”，也不该让命令去调 powershell.exe。
 */
export function lowPrivSupported(platform: NodeJS.Platform = process.platform): boolean {
	return platform === "win32";
}

export interface SetupReport {
	status: SetupStatus;
	configFile: string;
	bridge: string;
	reason?: string;
}

export interface SetupSkip {
	root: string;
	fs: string;
}
/** 被 setup 脚本跳过的非 NTFS 驱动器根（无安全描述符，icacls 只会空转/挂起）。 */
export interface SetupRunResult {
	ok: boolean;
	status: number;
	output: string;
	skips: SetupSkip[];
	error?: string;
}

export function setupScriptPath(): string {
	return fileURLToPath(new URL("./native/setup-lowpriv.ps1", import.meta.url));
}

export function setupLogPath(): string {
	return `${lowPrivConfigFile()}.setup.log`;
}

interface CommandResult {
	status: number | null;
	stdout: string;
	stderr: string;
}

/** 异步跑子进程；UAC 等待和原生 bridge 都不能卡住 Pi 的事件循环。 */
function runCommand(file: string, args: string[], timeoutMs: number, env?: NodeJS.ProcessEnv): Promise<CommandResult> {
	return new Promise((resolve) => {
		let stdout = "";
		let stderr = "";
		let settled = false;
		const child = spawn(file, args, { windowsHide: true, env });
		const finish = (result: CommandResult): void => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			resolve(result);
		};
		const timer = setTimeout(() => {
			try {
				child.kill();
			} catch {
				/* already exited */
			}
			finish({ status: null, stdout, stderr: `${stderr}timeout after ${timeoutMs}ms` });
		}, timeoutMs);
		child.stdout?.on("data", (chunk: Buffer) => {
			stdout += chunk.toString();
		});
		child.stderr?.on("data", (chunk: Buffer) => {
			stderr += chunk.toString();
		});
		child.on("error", (error) => finish({ status: null, stdout, stderr: `${stderr}${error.message}` }));
		child.on("close", (code) => finish({ status: code, stdout, stderr }));
	});
}

interface CheckLocation { configFile: string; bridge: string; }
function location(env: NodeJS.ProcessEnv): CheckLocation {
	return { configFile: lowPrivConfigFile(), bridge: lowPrivConfigFromEnv(env).bridgeExe };
}
function setupReport(loc: CheckLocation, version?: string, platform: NodeJS.Platform = process.platform): SetupReport {
	if (!lowPrivSupported(platform)) {
		return { ...loc, status: "unsupported", reason: "Windows AppContainer isolation is unavailable on this platform" };
	}
	if (!readSubagentConfig().acl || !loc.bridge) return { ...loc, status: "off" };
	if (version?.trim() === LOWPRIV_BRIDGE_VERSION) return { ...loc, status: "ready" };
	return { ...loc, status: "setup-required", reason: "AppContainer bridge or profile requires /subagent-setup" };
}
export function inspectLowPrivSetup(env = process.env, _options: { probeCredentials?: boolean; platform?: NodeJS.Platform } = {}): SetupReport {
	const loc = location(env);
	const platform = _options.platform ?? process.platform;
	// 非 Windows 上 bridge 是不存在的 .exe，探了也只会在 spawnSync 里报错；先判平台再判文件。
	const probe = lowPrivSupported(platform) && loc.bridge && existsSync(loc.bridge) ? spawnSync(loc.bridge, ["--check-profile"], { windowsHide: true, encoding: "utf8", timeout: 5000 }) : undefined;
	return setupReport(loc, probe?.status === 0 ? probe.stdout : undefined, platform);
}
export async function inspectLowPrivSetupAsync(env = process.env, options: { platform?: NodeJS.Platform } = {}): Promise<SetupReport> {
	const loc = location(env);
	const platform = options.platform ?? process.platform;
	const probe = lowPrivSupported(platform) && loc.bridge && existsSync(loc.bridge) ? await runCommand(loc.bridge, ["--check-profile"], 5000) : undefined;
	return setupReport(loc, probe?.status === 0 ? probe.stdout : undefined, platform);
}

export const SETUP_READY_NOTICE = "低权隔离已启动，/subagent-setup 可关闭";

export function disableLowPrivSetup(): { ok: boolean; line: string } {
	if (!readSubagentConfig().acl) return { ok: true, line: "低权隔离已经是关闭状态" };
	return disableSubagentAcl()
		? { ok: true, line: "低权隔离已关闭" }
		: { ok: false, line: "关闭失败：subagent.json 解析失败" };
}

/** `/subagent-setup` 无参数时按当前开关决定动作。 */
export function setupActionFor(status: SetupStatus): "off" | "install" | "unsupported" {
	if (status === "unsupported") return "unsupported";
	return status === "ready" ? "off" : "install";
}

/** 非 Windows 上 `/subagent-setup` 的唯一一句说明。 */
export const LOWPRIV_UNSUPPORTED_LINE = "低权隔离仅 Windows 可用；当前平台由内置路径与命令检查保护子代理";

export function formatSetupStatus(report: SetupReport): string {
	switch (report.status) {
		case "ready":
			return "低权隔离已启用";
		case "off":
			return "低权隔离未启用 · /subagent-setup";
		case "setup-required":
		case "misconfigured":
			return "低权隔离需要初始化 · /subagent-setup";
		case "unsupported":
			return "低权隔离仅 Windows 可用";
	}
}

export function buildSetupCommand(config: LowPrivRuntimeConfig | undefined): { file: string; args: string[] } {
	const tooling = config?.tooling ?? depsDirOfCli(process.env.PI_SUBAGENT_CLI ?? process.argv[1]) ?? resolveDepsDir();
	const writeRoots = readSubagentConfig().writeRoots;
	return { file: "powershell.exe", args: ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", setupScriptPath(),
		"-ConfigPath", lowPrivConfigFile(), "-BridgeSource", fileURLToPath(new URL("./native/lowpriv-bridge.cs", import.meta.url)),
		"-BridgeExe", config?.bridgeExe ?? fileURLToPath(new URL("./native/lowpriv-bridge.exe", import.meta.url)),
		"-BridgeVersion", LOWPRIV_BRIDGE_VERSION, "-LogPath", setupLogPath(),
		"-Extensions", fileURLToPath(new URL("../", import.meta.url)), ...(tooling ? ["-Tooling", tooling] : []), ...(config?.tooling ? ["-PersistTooling"] : []),
		...(writeRoots.length ? ["-WriteRoots", ...writeRoots] : [])] };
}
/** 解析 setup 脚本 stdout 里的 SETUP_SKIP=/SETUP_ERROR= 标记。纯函数，可单测。 */
export function parseSetupOutput(stdout: string, stderr: string): { skips: SetupSkip[]; error?: string } {
	const skips: SetupSkip[] = [];
	let error: string | undefined;
	for (const raw of (stdout + "\n" + stderr).split(/\r?\n/)) {
		const line = raw.trim();
		const skip = line.match(/^SETUP_SKIP=(.+)\|([A-Za-z0-9]+)$/);
		if (skip) {
			skips.push({ root: skip[1], fs: skip[2] });
			continue;
		}
		const err = line.match(/^SETUP_ERROR=(.+)$/);
		if (err) error = err[1].trim();
	}
	return { skips, error };
}

/**
 * 被跳过的非 NTFS 驱动器根的用户提示，说清两条后果：
 * ① 沙箱真跑起来时，该盘上的文件因无 ACL 授权而不可见；
 * ② 若子代理的目标目录或 tooling 依赖树落在该盘，decideIsolation 的
 *    target-fs/tooling-fs 检查失败，低权路径整体被拒、回退内置文本闸——
 *    此时根本没有沙箱，该盘文件照旧可读（实测 2026-12-27 三探针全 text-only）。
 */
export function setupSkipNote(skips: SetupSkip[]): string {
	if (!skips.length) return "";
	const parts = skips.map(
		(s) =>
			`${s.root} (${s.fs}) 盘无访问控制，未授予驱动器级只读：其上文件在低权沙箱中不可见；子代理的目标目录或 tooling 依赖树落在该盘时，低权隔离不生效，派发回退内置文本闸`,
	);
	return "；注意：" + parts.join("；");
}

/** 把 setup 的失败原因（英文标记/超时）映射成一句中文提示。 */
export function setupErrorNote(run: { output: string; error?: string }): string {
	if (/timeout after \d+ms/.test(run.output)) return "等待超时（UAC 未点完或驱动器响应慢）";
	const msg = run.error ?? "";
	const known: Array<[RegExp, string]> = [
		[/compile the AppContainer bridge/i, "AppContainer bridge 编译失败"],
		[/register the application profile/i, "AppContainer 应用配置注册失败"],
		[/provision read access/i, "运行时文件授权失败"],
		[/grant read access/i, "驱动器级只读授权失败（UAC 被拒、驱动器拒绝或授权超时）"],
		[/write grant timed out/i, "写入根授权超时"],
		[/grant write access/i, "写入根授权失败"],
		[/local model endpoints/i, "loopback 网络规则添加失败（UAC 被拒或未完成）"],
	];
	for (const [re, zh] of known) if (re.test(msg)) return zh;
	return msg || "配置失败";
}

export async function runLowPrivSetupAsync(env = process.env, timeoutMs = 300000, platform: NodeJS.Platform = process.platform): Promise<SetupRunResult> {
	if (!lowPrivSupported(platform)) {
		return { ok: false, status: 1, output: "Windows AppContainer isolation is unavailable on this platform", skips: [] };
	}
	const launch = buildSetupCommand(lowPrivConfigFromEnv(env));
	const result = await runCommand(launch.file, launch.args, timeoutMs, env);
	const { skips, error } = parseSetupOutput(result.stdout, result.stderr);
	if (result.status === 0) enableSubagentAcl();
	const out: SetupRunResult = { ok: result.status === 0, status: result.status ?? 1, output: (result.stdout + result.stderr).trim(), skips };
	if (error) out.error = error;
	return out;
}
export const verifyLowPrivSetupAsync = inspectLowPrivSetupAsync;

/** 只给日志/排障用；不要直接拼给用户。 */
export function setupLogTail(limit = 2000): string {
	try {
		return readFileSync(setupLogPath(), "utf8").slice(-limit);
	} catch {
		return "";
	}
}
