/**
 * 低权只读运行时的配置来源。
 *
 * 两个入口，环境变量优先于文件：
 *   1. `<agentDir>/subagent-lowpriv.json`（默认 `~/.pi/agent/subagent-lowpriv.json`）
 *   2. `SUBAGENT_LOWPRIV*` 环境变量（便携启动器/调试用）
 *
 * 默认关闭：没有文件、文件里 `enabled` 不是 true、或环境变量明确写 0/off/false/no，
 * 都返回 undefined。只写 `shell: readonly` 不会自动开低权；它只决定“若开启，用哪一档”。
 *
 * 文件形状（全部可选）：
 * {
 *   "enabled": true,
 *   "user": "pi-reader",
 *   "credTarget": "pi-reader",
 *   "home": "D:\\profiles\\pi-reader",
 *   "bridge": "C:\\...\\native\\lowpriv-bridge.exe",
 *   "tooling": "C:\\pi-rp\\tooling"
 * }
 */
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { agentDir } from "../lib/agent-dir.ts";
import { loadJsonConfig } from "../lib/json-config.ts";

export interface LowPrivRuntimeConfig {
	/** Legacy account settings remain readable for older configuration callers. */
	user: string;
	credTarget: string;
	home: string;
	agentDir: string;
	lensHome: string;
	/** Legacy worker profile settings. Task capabilities now authorize file writes. */
	workerUser: string;
	workerCredTarget: string;
	workerHome: string;
	workerAgentDir: string;
	workerLensHome: string;
	bridgeExe: string;
	/** 覆盖 tooling 根；缺省用 plan.depsDir。VM 测试可指向 C:\pi-rp\tooling。 */
	tooling?: string;
	/** 本次配置来自哪里；只用于状态显示/排障，不参与安全判定。 */
	source?: "env" | "file";
}

export interface LowPrivFileConfig {
	enabled?: boolean;
	user?: string;
	credTarget?: string;
	home?: string;
	workerUser?: string;
	workerCredTarget?: string;
	workerHome?: string;
	bridge?: string;
	tooling?: string;
}

export const LOWPRIV_BRIDGE_VERSION = "4";
export const LOWPRIV_CONFIG_BASENAME = "subagent-lowpriv.json";

const ENABLED = new Set(["1", "on", "true", "yes"]);

/** 默认配置文件：父进程的 agent 目录，不跟着低权 home 走。 */
export function lowPrivConfigFile(): string {
	return join(agentDir(), LOWPRIV_CONFIG_BASENAME);
}

function stringField(value: unknown): string | undefined {
	return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

/** 收窄 JSON：坏字段忽略，不让一个手滑的 `"enabled": "yes"` 把整份配置变成 undefined。 */
export function normalizeLowPrivFile(raw: unknown): LowPrivFileConfig {
	if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return {};
	const obj = raw as Record<string, unknown>;
	return {
		enabled: typeof obj.enabled === "boolean" ? obj.enabled : undefined,
		user: stringField(obj.user),
		credTarget: stringField(obj.credTarget),
		home: stringField(obj.home),
		workerUser: stringField(obj.workerUser),
		workerCredTarget: stringField(obj.workerCredTarget),
		workerHome: stringField(obj.workerHome),
		bridge: stringField(obj.bridge),
		tooling: stringField(obj.tooling),
	};
}

/** 读文件；缺文件是常态，坏 JSON 才通过 onError 报出来。 */
export function readLowPrivFile(file: string, onError?: (error: Error) => void): LowPrivFileConfig {
	return loadJsonConfig(file, {}, normalizeLowPrivFile, onError);
}

/**
 * 解析最终配置：环境变量 > 文件 > 默认值；默认关闭。
 * 传 `opts.file` 只为测试/宿主显式指定，正常调用用 `lowPrivConfigFile()`。
 */
export function lowPrivConfigFromEnv(
	env: NodeJS.ProcessEnv = process.env,
	opts: { file?: string; onError?: (error: Error) => void } = {},
): LowPrivRuntimeConfig | undefined {
	const fromFile = readLowPrivFile(opts.file ?? lowPrivConfigFile(), opts.onError);
	const envFlag = String(env.SUBAGENT_LOWPRIV ?? "").trim().toLowerCase();
	// 环境变量只要出现，就是明确意图：1 开、0 关、其它值也按关处理（拼错不静默开启）。
	const enabled = envFlag ? ENABLED.has(envFlag) : fromFile.enabled === true;
	if (!enabled) return undefined;

	const user = stringField(env.SUBAGENT_LOWPRIV_USER) ?? fromFile.user ?? "pi-reader";
	if (!user) return undefined;
	// 低权用户的 profile 根从当前用户的 profile 推导（Windows 装在 D:、profile 改到别处时 C:\Users 是错的）；
	// 显式配置的 SUBAGENT_LOWPRIV_HOME / lowpriv.json 仍然优先。
	const profileRoot = dirname(resolve(stringField(env.USERPROFILE) ?? homedir()));
	const home = stringField(env.SUBAGENT_LOWPRIV_HOME) ?? fromFile.home ?? join(profileRoot, user);
	const workerUser = stringField(env.SUBAGENT_LOWPRIV_WORKER_USER) ?? fromFile.workerUser ?? "pi-worker";
	const workerHome =
		stringField(env.SUBAGENT_LOWPRIV_WORKER_HOME) ?? fromFile.workerHome ?? join(profileRoot, workerUser);
	const bridgeExe =
		stringField(env.SUBAGENT_LOWPRIV_BRIDGE) ??
		fromFile.bridge ??
		fileURLToPath(new URL("./native/lowpriv-bridge.exe", import.meta.url));
	const tooling = stringField(env.SUBAGENT_LOWPRIV_TOOLING) ?? fromFile.tooling;
	return {
		user,
		credTarget: stringField(env.SUBAGENT_LOWPRIV_CRED) ?? fromFile.credTarget ?? user,
		home,
		agentDir: join(home, ".pi", "agent"),
		lensHome: join(home, ".pi-lens"),
		workerUser,
		workerCredTarget: stringField(env.SUBAGENT_LOWPRIV_WORKER_CRED) ?? fromFile.workerCredTarget ?? workerUser,
		workerHome,
		workerAgentDir: join(workerHome, ".pi", "agent"),
		workerLensHome: join(workerHome, ".pi-lens"),
		bridgeExe,
		tooling,
		source: envFlag ? "env" : "file",
	};
}
