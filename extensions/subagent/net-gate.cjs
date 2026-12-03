/**
 * net-gate.cjs — 子进程网络闸门（Node preload，由父进程用 `--require=` 注入）
 *
 * 定位：**应用层门禁，不是安全沙箱**。父进程派发时写好策略快照（<taskDir>/net/policy.json），
 * 本文件在子进程启动瞬间读快照、补三处 Node 请求入口，拒绝时写 JSONL 日志：
 *
 *   1. net.Socket.prototype.connect —— 所有 TCP/TLS 的最后一跳（undici 内部、net.connect 裸 socket、
 *      http2、tls.connect 都经过这里）。直连模式按连接校验，天然覆盖重定向的每一跳。
 *   2. http/https request/get —— 官方客户端；含代理的绝对 URI 与 CONNECT 目标。
 *   3. globalThis.fetch —— 强制 manual 重定向并逐跳校验 Location。必须用访问器（getter/setter）安装：
 *      pi 启动时会 undici.install() 直接覆盖 globalThis.fetch，普通赋值补丁会被冲掉。
 *
 * 约定（与 net-policy.ts 共享，改动必须两边同步）：
 *   env  SUBAGENT_NET_MODE=allow|proxy      非 allow/proxy 时本文件立即空转
 *        SUBAGENT_NET_POLICY=<绝对路径>      策略快照
 *        SUBAGENT_NET_LOG=<绝对路径>         拒绝日志（JSONL）
 *        SUBAGENT_NET_ALLOWED_LOG=<绝对路径>  放行日志（可选，logAllowed=true 时才有）
 *   snapshot { mode, allow:[{scheme,host,port|"*"}], proxy:{urls:[...]}, redirectLimit, logAllowed, allowUnixSockets }
 *
 * 边界（写进文档，别当承诺）：拦不住非 Node 子进程（curl/PowerShell/python）；proxy 模式下
 * 客户端拿裸 socket 往代理里灌任意 CONNECT 时只看到代理地址；不覆盖 UDP/dgram、DNS 本身；
 * 恶意代码可清 env 或自带运行时。Node 官方 permission model 同样只定位为“防误操作”。
 */
"use strict";

const fs = require("node:fs");
const path = require("node:path");

const DENY_CODE = "ERR_NET_GATE_DENIED";
const MODE = String(process.env.SUBAGENT_NET_MODE || "").trim().toLowerCase();
const POLICY_PATH = String(process.env.SUBAGENT_NET_POLICY || "").trim();
const DENY_LOG = String(process.env.SUBAGENT_NET_LOG || "").trim();
const ALLOW_LOG = String(process.env.SUBAGENT_NET_ALLOWED_LOG || "").trim();

const ACTIVE = MODE === "allow" || MODE === "proxy";
if (ACTIVE) install();

// ── 策略加载 ────────────────────────────────────────────────────────

function stripBrackets(host) {
	return String(host || "")
		.trim()
		.replace(/^\[|\]$/g, "")
		.toLowerCase();
}

/** 回环：127.0.0.0/8、::1、localhost。仅当配置显式写 "allowLoopback": true 时放行——
 * 本机模型代理/本地 MCP 被拦时打开它，或者把那个 host:port 写进 allow。默认 false：
 * 回环同样要过白名单（本地服务不该因为“是本机”就绕过）。 */
function isLoopbackHost(host) {
	const h = stripBrackets(host);
	if (!h) return false;
	if (h === "localhost" || h === "::1" || h === "0:0:0:0:0:0:0:1") return true;
	return /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h);
}

function toPort(value) {
	const n = Number(value);
	return Number.isInteger(n) && n > 0 && n <= 65535 ? n : 0;
}

function normalizePolicy(raw) {
	const mode = String(raw && raw.mode ? raw.mode : "").trim().toLowerCase();
	const allow = Array.isArray(raw && raw.allow)
		? raw.allow
				.map((entry) => ({
					scheme: String(entry && entry.scheme ? entry.scheme : "").trim().toLowerCase(),
					host: stripBrackets(entry && entry.host),
					port: entry && entry.port === "*" ? "*" : toPort(entry && entry.port),
				}))
				.filter((entry) => entry.host && (entry.port === "*" || entry.port > 0))
		: [];
	const proxyUrls = Array.isArray(raw && raw.proxy && raw.proxy.urls)
		? raw.proxy.urls.map(String).filter(Boolean)
		: [];
	const proxy = proxyUrls.map(proxyEndpoint).filter(Boolean);
	const redirectLimitRaw = Number(raw && raw.redirectLimit);
	return {
		mode,
		allow,
		proxy,
		redirectLimit: Number.isInteger(redirectLimitRaw) && redirectLimitRaw >= 0 ? redirectLimitRaw : 5,
		logAllowed: Boolean(raw && raw.logAllowed),
		allowUnixSockets: Boolean(raw && raw.allowUnixSockets),
		allowLoopback: Boolean(raw && raw.allowLoopback === true),
	};
}

function proxyEndpoint(url) {
	try {
		const parsed = new URL(url);
		if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
		const port = toPort(parsed.port || (parsed.protocol === "https:" ? 443 : 80));
		return port ? { host: stripBrackets(parsed.hostname), port } : null;
	} catch {
		return null;
	}
}

let policy = null;
let loadError = "";
if (ACTIVE) {
	try {
		policy = normalizePolicy(JSON.parse(fs.readFileSync(POLICY_PATH, "utf8")));
	} catch (err) {
		// 读不到 / 解不开 = 无法判定：失败关闭（宁可任务起不来，也不静默放行）
		loadError = `policy unavailable (${err && err.message ? err.message : String(err)})`;
	}
}

// ── 判定 ────────────────────────────────────────────────────────────

function ruleMatches(rule, dest, schemeStrict) {
	if (schemeStrict && rule.scheme && rule.scheme !== dest.scheme) return false;
	if (rule.host !== dest.host) return false;
	return rule.port === "*" || rule.port === dest.port;
}

/** 目的地是否在允许清单内（schemeStrict=false 用于 socket 层：那层拿不到 scheme） */
function destinationAllowed(dest, schemeStrict) {
	if (!policy) return false;
	return policy.allow.some((rule) => ruleMatches(rule, dest, schemeStrict));
}

function isProxyEndpoint(host, port) {
	if (!policy) return false;
	return policy.proxy.some((entry) => entry.host === host && entry.port === port);
}

/**
 * 返回拒绝原因；通过则返回 undefined。
 * kind: "destination"（知道 scheme 的 HTTP 层）| "socket"（只知道 host:port）
 */
function checkDestination(dest, kind) {
	if (loadError) return loadError;
	if (!policy) return "policy unavailable";
	if (dest.unix) return policy.allowUnixSockets ? undefined : "unix-socket";
	const host = stripBrackets(dest.host);
	if (!host) return "no-host";
	const port = toPort(dest.port);
	if (!port) return "no-port";
	// 回环放行是显式开关（allowLoopback: true），默认仍要过白名单；放行日志由各层 patch 负责。
	if (policy.allowLoopback && isLoopbackHost(host)) return undefined;
	if (kind === "socket") {
		if (MODE === "proxy") return isProxyEndpoint(host, port) ? undefined : "direct-connection-in-proxy-mode";
		return destinationAllowed({ host, port, scheme: "" }, false) ? undefined : "not-in-allowlist";
	}
	const scheme = String(dest.scheme || "").trim().toLowerCase();
	if (!scheme) return "no-scheme";
	// proxy 模式下 HTTP 层校验目的地：连接会打到代理，只有这一层看得到真实去处
	if (MODE === "proxy" && !destinationAllowed({ host, port, scheme }, true)) return "not-in-allowlist";
	if (MODE === "allow" && !destinationAllowed({ host, port, scheme }, true)) return "not-in-allowlist";
	return undefined;
}

function destOfUrl(parsed, fallbackScheme) {
	const scheme = String(parsed.protocol || "").replace(/:$/, "").toLowerCase() || fallbackScheme || "";
	const port = toPort(parsed.port || (scheme === "https" ? 443 : scheme === "http" ? 80 : 0));
	return { scheme, host: stripBrackets(parsed.hostname), port };
}

// ── 日志（只记任务/目的地/策略/原因，不记 token、正文、查询串与凭据）──

const ensured = new Set();
function ensureDir(file) {
	const dir = path.dirname(file);
	if (ensured.has(dir)) return;
	try {
		fs.mkdirSync(dir, { recursive: true });
	} catch {
		/* 写不进日志不影响判定 */
	}
	ensured.add(dir);
}

function appendLog(file, record) {
	if (!file) return;
	ensureDir(file);
	try {
		fs.appendFileSync(file, `${JSON.stringify(record)}\n`, "utf8");
	} catch {
		/* 日志失败安静放弃 */
	}
}

function baseRecord(kind, dest, decision, reason) {
	return {
		ts: new Date().toISOString(),
		pid: process.pid,
		mode: MODE,
		kind,
		decision,
		scheme: dest && dest.scheme ? dest.scheme : undefined,
		host: dest ? stripBrackets(dest.host) : undefined,
		port: dest ? (dest.port === "*" ? "*" : toPort(dest.port) || undefined) : undefined,
		reason: reason || undefined,
	};
}

function logDeny(kind, dest, reason) {
	appendLog(DENY_LOG, baseRecord(kind, dest, "deny", reason));
}

function logAllow(kind, dest) {
	if (policy && policy.logAllowed) appendLog(ALLOW_LOG, baseRecord(kind, dest, "allow"));
}

function gateError(dest, reason) {
	const where = dest && dest.unix ? `unix:${dest.path}` : `${dest && dest.scheme ? `${dest.scheme}://` : ""}${stripBrackets(dest && dest.host)}:${dest.port}`;
	const err = new Error(`net-gate: blocked ${where} (${reason})`);
	err.code = DENY_CODE;
	err.permission = "net";
	err.resource = where;
	return err;
}

// ── 入口 1：socket（覆盖最广）──────────────────────────────────────

function socketTarget(args) {
	let first = args[0];
	if (Array.isArray(first)) first = first[0];
	if (first && typeof first === "object") {
		const host = first.host || first.hostname;
		const port = Number(first.port || first.remotePort || 0);
		if (host && port) return { host, port };
		if (first.path) return { unix: true, path: String(first.path) };
		return null;
	}
	if (typeof first === "number") {
		const host = typeof args[1] === "string" ? args[1] : "localhost";
		return { host, port: first };
	}
	if (typeof first === "string") return { unix: true, path: first };
	return null;
}

// ── 入口 2：node:http / node:https ─────────────────────────────────

function splitHostPort(value) {
	const raw = String(value || "");
	const idx = raw.lastIndexOf(":");
	if (idx > 0 && raw.indexOf("]") < idx) {
		return { host: stripBrackets(raw.slice(0, idx)), port: toPort(raw.slice(idx + 1)) };
	}
	return { host: stripBrackets(raw), port: 0 };
}

function destinationOfHttpCall(first, second, scheme) {
	if (typeof first === "string" || first instanceof URL) {
		if (/^[a-z][a-z0-9+.-]*:\/\//i.test(String(first))) {
			try {
				return destOfUrl(new URL(String(first)), scheme);
			} catch {
				return null;
			}
		}
		first = second;
	}
	if (!first || typeof first !== "object") return null;
	// 代理形态：options.path 是绝对 URI（http 代理转发）
	if (typeof first.path === "string" && /^[a-z][a-z0-9+.-]*:\/\//i.test(first.path)) {
		try {
			return destOfUrl(new URL(first.path), scheme);
		} catch {
			/* 落到下面的常规字段 */
		}
	}
	const method = String(first.method || "").toUpperCase();
	if (method === "CONNECT" && typeof first.path === "string") {
		const target = splitHostPort(first.path);
		if (target.host) return { scheme: "https", host: target.host, port: target.port || 443 };
	}
	let host = first.hostname || first.host || "";
	let port = toPort(first.port);
	if (!port && typeof host === "string" && host.includes(":")) {
		const target = splitHostPort(host);
		host = target.host;
		port = target.port;
	}
	const protocol = String(first.protocol || "").toLowerCase();
	const effective = protocol === "https:" ? "https" : protocol === "http:" ? "http" : scheme;
	if (!port) port = effective === "https" ? 443 : 80;
	if (!host) return null;
	return { scheme: effective, host: stripBrackets(host), port };
}

// ── 安装 ────────────────────────────────────────────────────────────

function install() {
	try {
		patchSockets();
	} catch {
		/* 入口缺失不影响其它入口 */
	}
	try {
		patchHttp();
	} catch {
		/* 同上 */
	}
	try {
		patchFetch();
	} catch {
		/* 同上 */
	}
}

function patchSockets() {
	const net = require("node:net");
	const original = net.Socket.prototype.connect;
	if (typeof original !== "function") return;
	net.Socket.prototype.connect = function connect(...args) {
		const target = socketTarget(args);
		if (!target) return original.apply(this, args);
		const reason = checkDestination(target, "socket");
		if (!reason) {
			logAllow("socket", target);
			return original.apply(this, args);
		}
		logDeny("socket", target, reason);
		// 不能同步 throw：http.get 路径上会把整个进程带崩（实测）。异步 destroy 让调用方
		// 走正常的 'error' 事件 / fetch reject。
		const self = this;
		process.nextTick(() => {
			try {
				self.destroy(gateError(target, reason));
			} catch {
				/* 已经销毁 */
			}
		});
		return this;
	};
}

function patchHttp() {
	const http = require("node:http");
	const https = require("node:https");
	for (const [mod, scheme] of [
		[http, "http"],
		[https, "https"],
	]) {
		for (const name of ["request", "get"]) {
			const original = mod[name];
			if (typeof original !== "function") continue;
			mod[name] = function guardedHttp(...args) {
				const req = original.apply(this, args);
				let dest = null;
				try {
					dest = destinationOfHttpCall(args[0], args[1], scheme);
				} catch {
					dest = null;
				}
				const reason = dest ? checkDestination(dest, "destination") : undefined;
				if (reason) {
					logDeny(`http-${name}`, dest, reason);
					process.nextTick(() => {
						try {
							req.destroy(gateError(dest, reason));
						} catch {
							/* 已结束 */
						}
					});
				} else if (dest) {
					logAllow(`http-${name}`, dest);
				}
				return req;
			};
		}
	}
}

const REDIRECT_STATUS = new Set([301, 302, 303, 307, 308]);

function patchFetch() {
	if (typeof globalThis.fetch !== "function") return;
	let base = globalThis.fetch.bind(globalThis);
	let guarded = makeGuardedFetch(base);
	Object.defineProperty(globalThis, "fetch", {
		configurable: true,
		enumerable: true,
		get() {
			return guarded;
		},
		set(value) {
			// pi 会 undici.install() 覆盖 fetch；第三方扩展也可能替换。重新包一层，保持门禁在位。
			if (typeof value === "function") {
				base = value;
				guarded = makeGuardedFetch(base);
			}
		},
	});
}

function makeGuardedFetch(base) {
	return async function guardedFetch(input, init) {
		let url = null;
		try {
			const raw = typeof input === "string" ? input : input && input.url ? input.url : "";
			url = new URL(raw);
		} catch {
			// 解析不了（相对路径等）：Node 里本来就会抛，交给原实现
			return base(input, init);
		}
		const scheme = url.protocol.replace(/:$/, "").toLowerCase();
		if (scheme !== "http" && scheme !== "https") return base(input, init);

		const dest = destOfUrl(url, scheme);
		const reason = checkDestination(dest, "destination");
		if (reason) {
			logDeny("fetch", dest, reason);
			throw gateError(dest, reason);
		}
		logAllow("fetch", dest);

		let options = { ...(init || {}), redirect: "manual" };
		let current = url;
		let currentInput = input;
		let hops = 0;
		for (;;) {
			const res = await base(currentInput, options);
			if (!REDIRECT_STATUS.has(res.status)) return res;
			const location = res.headers.get("location");
			if (!location) return res;
			let next;
			try {
				next = new URL(location, current);
			} catch {
				return res;
			}
			const nextScheme = next.protocol.replace(/:$/, "").toLowerCase();
			if (nextScheme !== "http" && nextScheme !== "https") return res;
			const nextDest = destOfUrl(next, nextScheme);
			const nextReason = checkDestination(nextDest, "destination");
			if (nextReason) {
				logDeny("redirect", nextDest, nextReason);
				try {
					res.body?.cancel?.();
				} catch {
					/* ignore */
				}
				throw gateError(nextDest, nextReason);
			}
			if (hops >= (policy ? policy.redirectLimit : 5)) {
				logDeny("redirect", nextDest, "redirect-limit");
				try {
					res.body?.cancel?.();
				} catch {
					/* ignore */
				}
				throw gateError(nextDest, "redirect-limit");
			}
			hops += 1;
			logAllow("redirect", nextDest);
			try {
				res.body?.cancel?.();
			} catch {
				/* ignore */
			}
			const method = String(options.method || "GET").toUpperCase();
			if (res.status === 303 || ((res.status === 301 || res.status === 302) && method === "POST")) {
				options = { ...options, method: "GET", body: undefined };
			}
			// 跨源重定向丢凭据头（与 fetch 规范一致），避免把 Authorization 捎给白名单里的另一台主机
			const headers = new Headers(options.headers || undefined);
			if (next.origin !== current.origin) {
				for (const name of ["authorization", "cookie", "proxy-authorization"]) headers.delete(name);
			}
			options = { ...options, headers };
			// body 若是流，307/308 已经消费过，原样重发会失败——与不接管 redirect 时行为一致
			current = next;
			currentInput = next.href;
		}
	};
}
