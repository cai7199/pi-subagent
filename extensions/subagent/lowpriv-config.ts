/**
 * 低权只读运行时的配置来源。
 *
 * 文件位置：`configFileForWrite(LOWPRIV_CONFIG_BASENAME)`，默认
 * `<agentDir>/subagent/subagent-lowpriv.json`；包仓库/源码 checkout 也可用
 * 包根的 `local.subagent-lowpriv.json`。读取时按 `configCandidates` 的第一个存在文件。
 *
 * ACL 开关不在这里：`subagent.json` 的 `acl` 决定开不开。本文件只回答
 * “如果开，用户/bridge/tooling 怎么配”。所有字段可选，环境变量逐字段覆盖：
 *   SUBAGENT_LOWPRIV_USER / _CRED / _HOME
 *   SUBAGENT_LOWPRIV_WORKER_USER / _WORKER_CRED / _WORKER_HOME
 *   SUBAGENT_LOWPRIV_BRIDGE / _TOOLING
 *
 * 文件形状（全部可选）：
 * {
 *   "user": "pi-reader",
 *   "credTarget": "pi-reader",
 *   "home": "D:\\profiles\\pi-reader",
 *   "workerUser": "pi-worker",
 *   "bridge": "C:\\...\\native\\lowpriv-bridge.exe",
 *   "tooling": "C:\\pi-rp\\tooling"
 * }
 */
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { agentDir } from "../lib/agent-dir.ts";
import { loadJsonConfig } from "../lib/json-config.ts";
import {
	configFileForWrite,
	findConfigFile,
	LOWPRIV_CONFIG_BASENAME,
} from "./config.ts";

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
export { LOWPRIV_CONFIG_BASENAME };

/** 写入位置：显式覆盖 → 已存在的用户文件 → 源码 checkout → 用户目录。 */
export function lowPrivConfigFile(): string {
	return configFileForWrite(LOWPRIV_CONFIG_BASENAME);
}

function stringField(value: unknown): string | undefined {
	return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

/** 收窄 JSON：坏字段忽略，不让一个手滑的字符串把整份配置变成 undefined。 */
export function normalizeLowPrivFile(raw: unknown): LowPrivFileConfig {
	if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return {};
	const obj = raw as Record<string, unknown>;
	return {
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
export function readLowPrivFile(
	file: string | undefined = findConfigFile(LOWPRIV_CONFIG_BASENAME),
	onError?: (error: Error) => void,
): LowPrivFileConfig {
	if (!file) return {};
	return loadJsonConfig(file, {}, normalizeLowPrivFile, onError);
}

const ENV_FIELDS = [
	"SUBAGENT_LOWPRIV_USER",
	"SUBAGENT_LOWPRIV_CRED",
	"SUBAGENT_LOWPRIV_HOME",
	"SUBAGENT_LOWPRIV_WORKER_USER",
	"SUBAGENT_LOWPRIV_WORKER_CRED",
	"SUBAGENT_LOWPRIV_WORKER_HOME",
	"SUBAGENT_LOWPRIV_BRIDGE",
	"SUBAGENT_LOWPRIV_TOOLING",
] as const;

/**
 * 解析最终配置：环境变量 > 文件 > 默认值。
 * 传 `opts.file` 只为测试/宿主显式指定，正常调用按 `configCandidates` 找。
 * 是否启用 ACL 由 `subagent.json.acl` 决定，本函数永远返回一份可用配置。
 */
export function lowPrivConfigFromEnv(
	env: NodeJS.ProcessEnv = process.env,
	opts: { file?: string; onError?: (error: Error) => void } = {},
): LowPrivRuntimeConfig {
	const fromFile = readLowPrivFile(opts.file ?? findConfigFile(LOWPRIV_CONFIG_BASENAME), opts.onError);
	const user = stringField(env.SUBAGENT_LOWPRIV_USER) ?? fromFile.user ?? "pi-reader";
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
	const fromEnv = ENV_FIELDS.some((key) => String(env[key] ?? "").trim().length > 0);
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
		source: fromEnv ? "env" : "file",
	};
}

/** 供 status 显示：当前引导文件（不读内容）。 */
export function lowPrivConfigSource(): string {
	return findConfigFile(LOWPRIV_CONFIG_BASENAME) ?? lowPrivConfigFile();
}
