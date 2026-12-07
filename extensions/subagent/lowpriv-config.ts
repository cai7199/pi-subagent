/**
 * 低权只读运行时的配置来源。
 *
 * 文件位置：`configFileForWrite(LOWPRIV_CONFIG_BASENAME)`，默认
 * `<agentDir>/subagent/subagent-lowpriv.json`；包仓库/源码 checkout 也可用
 * 包根的 `local.subagent-lowpriv.json`。读取时按 `configCandidates` 的第一个存在文件。
 *
 * ACL 开关不在这里：`subagent.json` 的 `acl` 决定开不开。本文件只回答
 * “如果开，bridge/tooling 怎么配”。所有字段可选，环境变量逐字段覆盖：
 *   SUBAGENT_LOWPRIV_BRIDGE / _TOOLING
 *
 * 文件形状（全部可选）：
 * {
 *   "bridge": "C:\\...\\native\\lowpriv-bridge.exe",
 *   "tooling": "C:\\pi-rp\\tooling"
 * }
 */
import { fileURLToPath } from "node:url";

import { loadJsonConfig } from "../lib/json-config.ts";
import {
	configFileForWrite,
	findConfigFile,
	LOWPRIV_CONFIG_BASENAME,
} from "./config.ts";

export interface LowPrivRuntimeConfig {
	bridgeExe: string;
	/** 覆盖 tooling 根；缺省用 plan.depsDir。VM 测试可指向 C:\pi-rp\tooling。 */
	tooling?: string;
}

export interface LowPrivFileConfig {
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
	const bridgeExe =
		stringField(env.SUBAGENT_LOWPRIV_BRIDGE) ??
		fromFile.bridge ??
		fileURLToPath(new URL("./native/lowpriv-bridge.exe", import.meta.url));
	const tooling = stringField(env.SUBAGENT_LOWPRIV_TOOLING) ?? fromFile.tooling;
	return { bridgeExe, tooling };
}

