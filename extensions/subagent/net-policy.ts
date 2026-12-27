/**
 * net-policy.ts — 子代理网络策略：父进程侧的解析、校验、快照与 env 收敛。
 *
 * 分工（A 档实现，设计见 docs/subagent-network-design.md）：
 * - 这里只做**纯决定**：读配置 → 校验（失败关闭）→ 往 <taskDir>/net/ 写快照 →
 *   产出要注入子进程的 env 补丁（含代理变量的大小写收敛）与要删除的键；
 * - 真正的拦截在 net-gate.cjs（Node preload，见那里的边界注释）；
 * - 进程管理（argv 里 `--require=` 的挂载）在 rpc.ts 的 buildWorkerSpawn。
 *
 * 便携约定：配置路径由本模块位置推导（不写盘符/用户名），快照与日志都在任务目录内，
 * 任务目录随会话生命周期清理；配置本身用相对路径 + env 覆盖（SUBAGENT_NET_CONFIG）。
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { readTailLines } from "./tail-read.ts";

// ── 与 net-gate.cjs 共享的 env 契约（改动必须两边同步）──────────────

export const NET_ENV = {
	mode: "SUBAGENT_NET_MODE",
	policy: "SUBAGENT_NET_POLICY",
	gate: "SUBAGENT_NET_GATE",
	log: "SUBAGENT_NET_LOG",
	allowedLog: "SUBAGENT_NET_ALLOWED_LOG",
} as const;

/** 子进程里要收敛的代理变量：两种大小写都写，避免客户端各读各的 */
export const PROXY_ENV_KEYS = [
	"HTTP_PROXY",
	"http_proxy",
	"HTTPS_PROXY",
	"https_proxy",
	"ALL_PROXY",
	"all_proxy",
	"NO_PROXY",
	"no_proxy",
] as const;

/** 默认配置：<repo>/local/config/subagent-network.json（从本文件位置推导，可整体迁移） */
export function defaultNetConfigPath(): string {
	return resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "config", "subagent-network.json");
}

/** 配置路径：SUBAGENT_NET_CONFIG（绝对路径，或按 process.cwd() 解析）优先，否则默认位置 */
function configPathOf(env: NodeJS.ProcessEnv): string {
	const configured = asString(env.SUBAGENT_NET_CONFIG);
	return configured
		? (isAbsolute(configured) ? configured : resolve(process.cwd(), configured))
		: defaultNetConfigPath();
}

/**
 * 派发时预检：只解析配置、不写快照。配置坏了在创建任务目录之前就拒绝，
 * 不让任务先进队列、再异步 fail。写快照仍由 resolveNetSpawn 在启动时做（它需要 taskDir）。
 */
export function preflightNetPolicy(env: NodeJS.ProcessEnv = process.env): { mode: NetMode; error?: string } {
	const policy = loadNetPolicy(configPathOf(env));
	return policy.error ? { mode: policy.mode, error: `网络策略配置无效：${policy.error}` } : { mode: policy.mode };
}

/** 闸门脚本位置（交给 rpc.ts 拼进 NODE_OPTIONS） */
export function netGatePath(): string {
	return fileURLToPath(new URL("./net-gate.cjs", import.meta.url));
}

// ── 配置形状 ────────────────────────────────────────────────────────

export type NetMode = "inherit" | "allow" | "proxy";
export type NetScheme = "http" | "https";

export interface NetAllowRule {
	/** 与端口一起构成 origin 白名单；socket 层拿不到 scheme，只按 host+port 匹配 */
	scheme: NetScheme;
	host: string;
	/** 数字端口；`"*"` 表示该主机任意端口（本机测试服务器用） */
	port: number | "*";
}

export interface NetSnapshot {
	version: 1;
	mode: "allow" | "proxy";
	allow: NetAllowRule[];
	proxy: { urls: string[]; noProxy: string[] } | null;
	redirectLimit: number;
	logAllowed: boolean;
	allowUnixSockets: boolean;
	/** 回环（127.0.0.0/8、::1、localhost）是否绕过白名单；默认 false */
	allowLoopback: boolean;
	/** 配置来源，仅为了日志可追溯 */
	source: string;
}

export interface NetPolicyRead {
	path: string;
	exists: boolean;
	mode: NetMode;
	snapshot?: NetSnapshot;
	error?: string;
}

const DEFAULT_REDIRECT_LIMIT = 5;

/** 回环判定（与 net-gate.cjs 的 isLoopbackHost 同一套规则，改动要两边同步） */
function isLoopbackHost(host: unknown): boolean {
	const h = asString(host).toLowerCase().replace(/^\[|\]$/g, "");
	if (!h) return false;
	if (h === "localhost" || h === "::1" || h === "0:0:0:0:0:0:0:1") return true;
	return /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h);
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asString(value: unknown): string {
	return typeof value === "string" ? value.trim() : "";
}

function normalizeHost(value: unknown): string {
	const host = asString(value).toLowerCase().replace(/^\[|\]$/g, "");
	if (!host) return "";
	if (/[\s/\\?#@*]/.test(host)) return "";
	if (host.includes("://")) return "";
	return host;
}

function normalizePort(value: unknown): number | "*" | 0 {
	if (value === "*") return "*";
	const n = typeof value === "number" ? value : Number(asString(value));
	return Number.isInteger(n) && n > 0 && n <= 65535 ? n : 0;
}

function normalizeProxyUrl(value: unknown): string {
	const raw = asString(value);
	if (!raw) return "";
	try {
		const url = new URL(raw);
		if (url.protocol !== "http:" && url.protocol !== "https:") return "";
		if (!url.hostname) return "";
		// 统一成 origin 形式：凭据不进快照（闸门只比 host:port，日志也不记凭据）
		const port = url.port ? `:${url.port}` : "";
		return `${url.protocol}//${url.hostname}${port}`;
	} catch {
		return "";
	}
}

function parseMode(raw: unknown): NetMode | "" {
	const mode = asString(raw).toLowerCase();
	return mode === "inherit" || mode === "allow" || mode === "proxy" ? mode : "";
}

/**
 * 严格校验配置。宁可整份拒绝（派发失败、原因可见），也不猜用户意图后静默放宽——
 * 一旦放宽，用户以为开着闸门，其实网已经通了。
 */
export function parseNetPolicy(raw: unknown, source = "<inline>"): { mode: NetMode; snapshot?: NetSnapshot; error?: string } {
	if (!isRecord(raw)) return { mode: "inherit", error: "配置根节点必须是对象" };
	const mode = parseMode(raw.mode);
	if (!mode) return { mode: "inherit", error: `mode 必须是 inherit / allow / proxy，收到 ${JSON.stringify(raw.mode)}` };
	if (mode === "inherit") return { mode };

	const problems: string[] = [];
	const allowRaw = raw.allow;
	if (!Array.isArray(allowRaw) || allowRaw.length === 0) {
		problems.push(`${mode} 模式必须给出非空 allow 数组`);
	}
	const allow: NetAllowRule[] = [];
	if (Array.isArray(allowRaw)) {
		allowRaw.forEach((entry, index) => {
			const label = `allow[${index}]`;
			if (!isRecord(entry)) {
				problems.push(`${label} 必须是对象`);
				return;
			}
			const host = normalizeHost(entry.host);
			if (!host) {
				problems.push(`${label}.host 必须是纯主机名（不带 scheme/路径/通配符），收到 ${JSON.stringify(entry.host)}`);
			}
			const port = normalizePort(entry.port);
			if (port === 0) problems.push(`${label}.port 必须是 1–65535 或 "*"，收到 ${JSON.stringify(entry.port)}`);
			const schemeRaw = asString(entry.scheme).toLowerCase();
			const scheme: NetScheme | "" = schemeRaw === "" ? "https" : schemeRaw === "http" || schemeRaw === "https" ? schemeRaw : "";
			if (!scheme) problems.push(`${label}.scheme 只能是 http / https，收到 ${JSON.stringify(entry.scheme)}`);
			if (host && port !== 0 && scheme) allow.push({ scheme, host, port });
		});
	}

	let proxy: NetSnapshot["proxy"] = null;
	if (mode === "proxy") {
		const proxyRaw = isRecord(raw.proxy) ? raw.proxy : {};
		const urlsRaw = Array.isArray(proxyRaw.urls) ? proxyRaw.urls : typeof proxyRaw.url === "string" ? [proxyRaw.url] : [];
		const urls: string[] = [];
		urlsRaw.forEach((value, index) => {
			const url = normalizeProxyUrl(value);
			if (!url) problems.push(`proxy.urls[${index}] 必须是 http(s) 代理地址，收到 ${JSON.stringify(value)}`);
			else if (!urls.includes(url)) urls.push(url);
		});
		if (urls.length === 0) problems.push("proxy 模式必须给出至少一个 proxy.urls");
		const noProxyRaw = Array.isArray(proxyRaw.noProxy) ? proxyRaw.noProxy : [];
		const noProxy = noProxyRaw.map((value) => asString(value)).filter(Boolean);
		proxy = { urls, noProxy };
	}

	if (problems.length > 0) return { mode, error: `${source}: ${problems.join("；")}` };

	const redirectLimitRaw = raw.redirectLimit === undefined ? DEFAULT_REDIRECT_LIMIT : Number(raw.redirectLimit);
	if (!Number.isInteger(redirectLimitRaw) || redirectLimitRaw < 0 || redirectLimitRaw > 20) {
		return { mode, error: `${source}: redirectLimit 必须是 0–20 的整数，收到 ${JSON.stringify(raw.redirectLimit)}` };
	}
	const logAllowed = raw.logAllowed === undefined ? false : raw.logAllowed;
	if (typeof logAllowed !== "boolean") return { mode, error: `${source}: logAllowed 必须是布尔值` };
	const allowUnixSockets = raw.allowUnixSockets === undefined ? false : raw.allowUnixSockets;
	if (typeof allowUnixSockets !== "boolean") return { mode, error: `${source}: allowUnixSockets 必须是布尔值` };
	const allowLoopback = raw.allowLoopback === undefined ? false : raw.allowLoopback;
	if (typeof allowLoopback !== "boolean") return { mode, error: `${source}: allowLoopback 必须是布尔值` };

	return {
		mode,
		snapshot: {
			version: 1,
			mode,
			allow,
			proxy,
			redirectLimit: redirectLimitRaw,
			logAllowed,
			allowUnixSockets,
			allowLoopback,
			source,
		},
	};
}

/** 读配置文件；文件不存在按 inherit 处理（默认不开闸门），存在但坏了就算错误 */
export function loadNetPolicy(file: string): NetPolicyRead {
	let text: string;
	try {
		text = readFileSync(file, "utf8");
	} catch (error) {
		const code = (error as { code?: string }).code;
		if (code === "ENOENT") return { path: file, exists: false, mode: "inherit" };
		return { path: file, exists: true, mode: "inherit", error: `${file}: 读取失败（${code ?? String(error)}）` };
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch (error) {
		return { path: file, exists: true, mode: "inherit", error: `${file}: JSON 解析失败（${(error as Error).message}）` };
	}
	const verdict = parseNetPolicy(parsed, file);
	return {
		path: file,
		exists: true,
		mode: verdict.mode,
		snapshot: verdict.snapshot,
		error: verdict.error,
	};
}

// ── 派发时的落盘与 env 补丁 ────────────────────────────────────────

export interface NetSpawnInput {
	/** 任务目录（<taskDir>/net/ 下放快照与日志） */
	taskDir: string;
	/** 父进程 env（读 SUBAGENT_NET_CONFIG；代理变量以子进程 env 为基） */
	env?: NodeJS.ProcessEnv;
}

export type NetSpawnResult =
	| { mode: "inherit" }
	| {
			mode: "allow" | "proxy";
			/** 要写进子进程 env 的键值 */
			env: Record<string, string>;
			/** 要从继承来的 env 里删掉的键（代理变量收敛用） */
			drop: string[];
			snapshotPath: string;
			logPath: string;
			allowedLogPath?: string;
	  }
	| { mode: "error"; error: string };

function proxyEnvFrom(urls: readonly string[], noProxy: readonly string[]): Record<string, string> {
	const httpUrl = urls.find((url) => url.startsWith("http:")) ?? urls[0] ?? "";
	const httpsUrl = urls.find((url) => url.startsWith("https:")) ?? urls[0] ?? "";
	const allUrl = urls[0] ?? "";
	const noProxyValue = noProxy.join(",");
	return {
		HTTP_PROXY: httpUrl,
		http_proxy: httpUrl,
		HTTPS_PROXY: httpsUrl,
		https_proxy: httpsUrl,
		ALL_PROXY: allUrl,
		all_proxy: allUrl,
		NO_PROXY: noProxyValue,
		no_proxy: noProxyValue,
	};
}

/**
 * 解析配置 → 写快照 → 产出 env 补丁。任何一步不成立都返回 error（调用方据此让派发失败）。
 * 注意：此处**不修改** process.env，也不碰父进程的全局 dispatcher——多个任务可以各用各的策略。
 */
export function resolveNetSpawn(input: NetSpawnInput): NetSpawnResult {
	const env = input.env ?? process.env;
	const policy = loadNetPolicy(configPathOf(env));
	if (policy.error) return { mode: "error", error: `网络策略配置无效：${policy.error}` };
	if (policy.mode === "inherit" || !policy.snapshot) return { mode: "inherit" };

	const taskDir = asString(input.taskDir);
	if (!taskDir) return { mode: "error", error: "网络策略需要 taskDir 才能写策略快照" };

	const netDir = join(taskDir, "net");
	const snapshotPath = join(netDir, "policy.json");
	const logPath = join(netDir, "denials.jsonl");
	const allowedLogPath = policy.snapshot.logAllowed ? join(netDir, "allowed.jsonl") : undefined;
	try {
		mkdirSync(netDir, { recursive: true });
		writeFileSync(snapshotPath, `${JSON.stringify(policy.snapshot, null, 2)}\n`, "utf8");
	} catch (error) {
		return { mode: "error", error: `网络策略快照写入失败（${snapshotPath}）：${(error as Error).message}` };
	}

	const patch: Record<string, string> = {
		[NET_ENV.mode]: policy.snapshot.mode,
		[NET_ENV.policy]: snapshotPath,
		[NET_ENV.log]: logPath,
		[NET_ENV.gate]: netGatePath(),
	};
	if (allowedLogPath) patch[NET_ENV.allowedLog] = allowedLogPath;

	// 代理变量收敛：allow 模式清掉继承来的代理（否则用户 shell 里一个 HTTPS_PROXY 就把“直连白名单”变成“全走代理”）；
	// proxy 模式写全两种大小写，并把 NO_PROXY 对齐配置（默认空 = 所有目的地都过代理，闸门才看得到真实去处）。
	const drop = [...PROXY_ENV_KEYS];
	const proxyUrls = policy.snapshot.proxy?.urls ?? [];
	const noProxy = policy.snapshot.proxy?.noProxy ?? [];
	if (policy.snapshot.mode === "proxy" && proxyUrls.length > 0) Object.assign(patch, proxyEnvFrom(proxyUrls, noProxy));

	return { mode: policy.snapshot.mode, env: patch, drop, snapshotPath, logPath, allowedLogPath };
}

/** 把补丁应用到（已复制过的）子进程 env 上：先删要收敛的键，再写新值 */
export function applyNetEnvPatch(target: Record<string, string | undefined>, result: NetSpawnResult): void {
	if (result.mode !== "allow" && result.mode !== "proxy") return;
	for (const key of result.drop) delete target[key];
	Object.assign(target, result.env);
}

/**
 * 任务结束后给用户看的拒绝摘要（0 条返回 undefined，不打扰）。
 * 尾部读：拒绝日志随任务长跑增长，旧路径整文件 readFileSync 只为取样例——改为只读尾部的
 * 最新 `limit` 行（复用 tail-read 的 readTailLines），样例取最新而非最老；尾部截断时总量
 * 只报「≥N」，不假装知道全量。行序保持日志原序（窗口内从旧到新）。
 */
export function netDenialNotice(logPath: string, limit = 3): string | undefined {
	const tail = readTailLines(logPath, limit);
	const lines = tail?.lines.filter((line) => line.trim().length > 0) ?? [];
	if (lines.length === 0) return undefined;
	const samples: string[] = [];
	let loopbackDenied = false;
	for (const line of lines) {
		try {
			const record = JSON.parse(line) as { kind?: string; host?: string; port?: number | string; reason?: string };
			const where = `${record.host ?? "?"}:${record.port ?? "?"}`;
			if (isLoopbackHost(record.host)) loopbackDenied = true;
			samples.push(`${record.kind ?? "net"} ${where} (${record.reason ?? "denied"})`);
		} catch {
			samples.push(line.slice(0, 80));
		}
	}
	const total = tail?.truncated ? `≥${samples.length}` : String(samples.length);
	const hint = loopbackDenied
		? "；本机地址被拦：若这是模型端点或本地 MCP，加 \"allowLoopback\": true 或把该 host:port 写进 allow"
		: "";
	return `net-gate 拦截 ${total} 个请求：${samples.join("；")}；完整日志 ${logPath}${hint}`;
}
