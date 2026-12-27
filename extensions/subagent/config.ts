/**
 * subagent 的两份配置：`subagent.json`（名册/ACL/额外写根）与
 * `subagent-lowpriv.json`（ACL 细节）。
 *
 * 位置按顺序找，第一个存在的文件生效：
 *   1. `SUBAGENT_CONFIG_DIR`（显式覆盖，测试/临时用）
 *   2. `<agentDir>/subagent/`（用户配置，默认 `~/.pi/agent/subagent`）
 *   3. `<package>/local.<name>`（包内本地配置，例：`local.subagent.json`）
 *
 * 包内本地配置只用于源码/包仓库自己的开发机；它必须在 `.gitignore` 里，
 * 且不能进 npm 包。包里随包发布的是 `*.example.json`，示例不会被读取。
 *
 * 相对路径（`agentsDir`、`writeRoots`）一律相对**配置文件所在目录**，
 * 这样换盘符/换机器时不用改配置。
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, parse, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { agentDir } from "../lib/agent-dir.ts";

export const SUBAGENT_CONFIG_BASENAME = "subagent.json";
export const LOWPRIV_CONFIG_BASENAME = "subagent-lowpriv.json";

function hereDir(): string | undefined {
	try {
		if (typeof __dirname === "string" && __dirname.length > 0) return __dirname;
	} catch {
		/* real ESM */
	}
	try {
		if (typeof import.meta.url === "string" && import.meta.url.startsWith("file:")) {
			return dirname(fileURLToPath(import.meta.url));
		}
	} catch {
		/* CJS wrapper */
	}
	return undefined;
}

/** 包根：`extensions/subagent` 向上两级（源码 checkout 时是 `local/`）。 */
export function packageRoot(): string | undefined {
	const here = hereDir();
	return here ? resolve(here, "..", "..") : undefined;
}

/** 包内本地配置名：`subagent.json` → `local.subagent.json`。 */
export function packageLocalName(name: string): string {
	return `local.${name}`;
}

export function packageLocalFile(name: string): string | undefined {
	const root = packageRoot();
	return root ? join(root, packageLocalName(name)) : undefined;
}

export function expandHome(value: string): string {
	if (value === "~") return homedir();
	if (value.startsWith("~/") || value.startsWith("~\\")) return join(homedir(), value.slice(2));
	return value;
}

export function defaultConfigDir(): string {
	return join(agentDir(), "subagent");
}

/** 读取顺序：显式覆盖 → 用户 → 包内本地配置。 */
export function configCandidates(name: string): string[] {
	const explicit = String(process.env.SUBAGENT_CONFIG_DIR ?? "").trim();
	// 显式覆盖是“只看这里”，避免测试/临时环境又混入用户配置。
	if (explicit) return [join(resolve(expandHome(explicit)), name)];
	const out = [join(defaultConfigDir(), name)];
	const local = packageLocalFile(name);
	if (local) out.push(local);
	return [...new Set(out.map((p) => resolve(p)))];
}

export function findConfigFile(name: string): string | undefined {
	return configCandidates(name).find((file) => existsSync(file));
}

/**
 * 写入位置：显式覆盖 → 已存在的用户文件 → 已存在的包内本地文件 → 用户目录。
 * 包内本地文件存在时 setup 更新它；不存在时写用户目录，避免在安装包里生成配置。
 */
export function configFileForWrite(name: string): string {
	const explicit = String(process.env.SUBAGENT_CONFIG_DIR ?? "").trim();
	if (explicit) return join(resolve(expandHome(explicit)), name);
	const user = join(defaultConfigDir(), name);
	if (existsSync(user)) return user;
	const local = packageLocalFile(name);
	if (local && existsSync(local)) return local;
	return user;
}

export interface SubagentFileConfig {
	/** agent md 目录；相对路径按配置文件目录解析。 */
	agentsDir?: string;
	/** Windows ACL 隔离总开关；默认 false。 */
	acl?: boolean;
	/** 额外可写目录；每项包含子树。相对路径按配置文件目录解析。 */
	writeRoots?: string[];
	/** 同时跑的子代理上限（1~8 的整数）；缺失或非法时回落 env PI_SUBAGENT_MAX_RUNNING。 */
	maxRunning?: number;
}

export interface SubagentConfig {
	agentsDir?: string;
	acl: boolean;
	writeRoots: string[];
	/** 同时跑的子代理上限；文件缺失/非法时 undefined，由调用方回落 env/默认。 */
	maxRunning?: number;
	/** 实际读到/将要写入的配置文件；没有文件时 undefined。 */
	file?: string;
	/** 相对路径的基准目录（配置文件目录）。 */
	dir: string;
}

function stringField(value: unknown): string | undefined {
	return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

/** 并发上限的唯一钳制出处：非法/越界回落 6，上限 8；文件 maxRunning 与 env PI_SUBAGENT_MAX_RUNNING 两条路都走它。 */
export function clampRunning(raw: string | undefined): number {
	const n = Number.parseInt(raw ?? "", 10);
	if (!Number.isFinite(n) || n < 1) return 6;
	return Math.min(n, 8);
}

/** 只认 clampRunning 认可的整数（钳制结果等于原值，即在 1~8 内）；非整数、越界、错类型一律归一为 undefined。 */
function maxRunningField(value: unknown): number | undefined {
	if (typeof value !== "number" || !Number.isInteger(value)) return undefined;
	return clampRunning(String(value)) === value ? value : undefined;
}

export function normalizeSubagentFile(raw: unknown): SubagentFileConfig {
	if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return {};
	const obj = raw as Record<string, unknown>;
	return {
		agentsDir: stringField(obj.agentsDir),
		acl: typeof obj.acl === "boolean" ? obj.acl : undefined,
		writeRoots: Array.isArray(obj.writeRoots)
			? obj.writeRoots.filter((item): item is string => typeof item === "string" && item.trim().length > 0)
			: undefined,
		maxRunning: maxRunningField(obj.maxRunning),
	};
}

function readJson(file: string, onError?: (error: Error) => void): Record<string, unknown> {
	try {
		const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
		return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
	} catch (error) {
		onError?.(error instanceof Error ? error : new Error(String(error)));
		return {};
	}
}

function normalizeRoots(values: string[] | undefined, base: string): string[] {
	if (!values) return [];
	const seen = new Set<string>();
	const out: string[] = [];
	for (const value of values) {
		const resolved = resolve(base, expandHome(value));
		const key = process.platform === "win32" ? resolved.toLowerCase() : resolved;
		if (seen.has(key)) continue;
		// 盘符根 / 家目录整体太宽，显式写错时也不该把整块盘放开。
		if (parse(resolved).root === resolved) continue;
		if (resolved === resolve(homedir())) continue;
		seen.add(key);
		out.push(resolved);
	}
	return out;
}

export function readSubagentConfig(onError?: (error: Error) => void): SubagentConfig {
	const file = findConfigFile(SUBAGENT_CONFIG_BASENAME);
	const raw = file ? readJson(file, onError) : {};
	const normalized = normalizeSubagentFile(raw);
	const dir = file ? dirname(file) : dirname(configFileForWrite(SUBAGENT_CONFIG_BASENAME));
	return {
		agentsDir: normalized.agentsDir,
		acl: normalized.acl === true,
		writeRoots: normalizeRoots(normalized.writeRoots, dir),
		maxRunning: normalized.maxRunning,
		file,
		dir,
	};
}

/**
 * `/subagent-setup` 成功后把 `acl` 打开。只改一个字段，保留文件里的其它配置；
 * 解析失败时宁可不写，避免把用户手写的 JSON 覆盖掉。
 */
export function enableSubagentAcl(): string | undefined {
	const target = configFileForWrite(SUBAGENT_CONFIG_BASENAME);
	let data: Record<string, unknown> = {};
	if (existsSync(target)) {
		try {
			const parsed: unknown = JSON.parse(readFileSync(target, "utf8"));
			if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
			data = parsed as Record<string, unknown>;
		} catch {
			return undefined;
		}
	}
	if (data.acl === true) return target;
	data.acl = true;
	mkdirSync(dirname(target), { recursive: true });
	writeFileSync(target, `${JSON.stringify(data, null, 2)}\n`, "utf8");
	return target;
}

/** `/subagent-setup off`：只把 `acl` 关掉，保留名册和写根配置。 */
export function disableSubagentAcl(): string | undefined {
	const target = configFileForWrite(SUBAGENT_CONFIG_BASENAME);
	if (!existsSync(target)) return undefined;
	try {
		const parsed: unknown = JSON.parse(readFileSync(target, "utf8"));
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
		const data = parsed as Record<string, unknown>;
		if (data.acl === false) return target;
		data.acl = false;
		writeFileSync(target, `${JSON.stringify(data, null, 2)}\n`, "utf8");
		return target;
	} catch {
		return undefined;
	}
}

/** 测试/诊断用：不读进程配置，直接解析一份 JSON 文本。 */
export function parseSubagentConfig(text: string, base = process.cwd()): SubagentConfig {
	const normalized = normalizeSubagentFile(readJsonText(text));
	return {
		agentsDir: normalized.agentsDir,
		acl: normalized.acl === true,
		writeRoots: normalizeRoots(normalized.writeRoots, base),
		maxRunning: normalized.maxRunning,
		dir: base,
	};
}

function readJsonText(text: string): unknown {
	try {
		return JSON.parse(text);
	} catch {
		return {};
	}
}
