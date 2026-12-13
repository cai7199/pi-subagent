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

export interface SetupRunResult {
	ok: boolean;
	status: number;
	output: string;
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
export async function runLowPrivSetupAsync(env = process.env, timeoutMs = 180000, platform: NodeJS.Platform = process.platform): Promise<SetupRunResult> {
	if (!lowPrivSupported(platform)) {
		return { ok: false, status: 1, output: "Windows AppContainer isolation is unavailable on this platform" };
	}
	const launch = buildSetupCommand(lowPrivConfigFromEnv(env));
	const result = await runCommand(launch.file, launch.args, timeoutMs, env);
	if (result.status === 0) enableSubagentAcl();
	return { ok: result.status === 0, status: result.status ?? 1, output: (result.stdout + result.stderr).trim() };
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
