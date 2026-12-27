/**
 * workspace-presence — 同仓主会话的活跃感知
 *
 * 只做显式登记与加入提醒，不做锁、不阻断写入、不碰文件内容、不存任务账本：
 * - 每个活跃顶层会话在 `<agentDir>/workspace-presence/<sessionId>.json` 写一条心跳记录；
 * - 工作区 key = 规范化仓库顶层目录（非 git 仓退回规范化 cwd）；
 * - 会话启动时列出同仓其他活跃会话；之后每次开轮前发现新加入的会话时再提醒一次。
 *   提醒只作为一次性 `workspace-peer-note` custom message 交给模型，不弹 UI 气泡。
 * - 同文件写入冲突属于 write-guard 的职责，不在这里重复实现。
 *
 * 记录和子代理任务 / 产物账本完全分开，避免 sweep / extension-doctor 把主会话当成任务。
 */
import { randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "../lib/host.ts";
import { sessionFileOf } from "../lib/host.ts";
import { agentDir } from "../lib/agent-dir.ts";
import { pathKey } from "../lib/paths.ts";
import { tryGit } from "./git.ts";
import { isProcessAlive, sessionIdFromFile } from "./state.ts";

export const PRESENCE_DIR_NAME = "workspace-presence";
export const PRESENCE_TTL_MS = 5 * 60 * 1000;
export const PRESENCE_HEARTBEAT_MS = 30 * 1000;
export const PRESENCE_NOTE_CUSTOM_TYPE = "workspace-peer-note";

export interface PresenceEntry {
	version: 1;
	instanceId: string;
	sessionId: string;
	pid: number;
	workspaceKey: string;
	cwd: string;
	startedAt: number;
	updatedAt: number;
}

export interface PresenceQueryOptions {
	now?: number;
	ttlMs?: number;
	alive?: (pid: number) => boolean;
}

export interface InstallPresenceOptions {
	agentDirPath?: () => string;
	now?: () => number;
	alive?: (pid: number) => boolean;
	heartbeatMs?: number;
	ttlMs?: number;
	/** 生成 peer 提示时求值；有可调用 intercom 工具时追加一句通信提示，缺省不追加。 */
	communicationHint?: () => string | undefined;
}

function sessionIdOf(ctx: ExtensionContext): string {
	try {
		const id = ctx.sessionManager?.getSessionId?.();
		if (typeof id === "string" && /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(id)) return id;
	} catch {
		/* legacy host */
	}
	const file = sessionFileOf(ctx);
	const fromFile = file ? sessionIdFromFile(file) : undefined;
	return fromFile || `local-${process.pid}`;
}

function sanitizeId(id: string): string {
	return id.replace(/[^a-zA-Z0-9_.-]/g, "_") || `local-${process.pid}`;
}

export function presenceDir(agentDirPath: string): string {
	return join(agentDirPath, PRESENCE_DIR_NAME);
}

export function presenceFileFor(agentDirPath: string, sessionId: string): string {
	return join(presenceDir(agentDirPath), `${sanitizeId(sessionId)}.json`);
}

export function parsePresenceEntry(raw: unknown): PresenceEntry | null {
	if (!raw || typeof raw !== "object") return null;
	const o = raw as Record<string, unknown>;
	if (o.version !== 1) return null;
	if (typeof o.instanceId !== "string" || !o.instanceId) return null;
	if (typeof o.sessionId !== "string" || !o.sessionId) return null;
	if (typeof o.pid !== "number" || !Number.isInteger(o.pid) || o.pid <= 0) return null;
	if (typeof o.workspaceKey !== "string" || !o.workspaceKey) return null;
	if (typeof o.cwd !== "string" || !o.cwd) return null;
	if (typeof o.startedAt !== "number" || !Number.isFinite(o.startedAt)) return null;
	if (typeof o.updatedAt !== "number" || !Number.isFinite(o.updatedAt)) return null;
	return {
		version: 1,
		instanceId: o.instanceId,
		sessionId: o.sessionId,
		pid: o.pid,
		workspaceKey: o.workspaceKey,
		cwd: o.cwd,
		startedAt: o.startedAt,
		updatedAt: o.updatedAt,
	};
}

async function readPresenceFile(file: string): Promise<PresenceEntry | null> {
	try {
		return parsePresenceEntry(JSON.parse(await readFile(file, "utf8")));
	} catch {
		return null;
	}
}

async function presenceFiles(dir: string): Promise<string[]> {
	try {
		const names = await readdir(dir);
		return names.filter((name) => name.endsWith(".json")).map((name) => join(dir, name));
	} catch {
		return [];
	}
}

export async function readPresenceEntries(dir: string): Promise<PresenceEntry[]> {
	const entries: PresenceEntry[] = [];
	for (const file of await presenceFiles(dir)) {
		const entry = await readPresenceFile(file);
		if (entry) entries.push(entry);
	}
	return entries;
}

/** 异步原子写存在（心跳热路径不阻塞事件循环）；旧同步版已删（生产零调用，仅测试用过）。 */
export async function writePresenceEntry(dir: string, entry: PresenceEntry): Promise<void> {
	const file = join(dir, `${sanitizeId(entry.sessionId)}.json`);
	const tmp = `${file}.${process.pid}.${Date.now().toString(36)}.${Math.random().toString(16).slice(2)}.tmp`;
	try {
		await mkdir(dir, { recursive: true });
		await writeFile(tmp, `${JSON.stringify(entry, null, 2)}\n`, "utf8");
		await rename(tmp, file);
	} catch (error) {
		try {
			await unlink(tmp);
		} catch {
			/* tmp 可能已 rename 掉 */
		}
		throw error;
	}
}

function isEntryLive(entry: PresenceEntry, now: number, ttlMs: number, alive: (pid: number) => boolean): boolean {
	if (now - entry.updatedAt > ttlMs) return false;
	try {
		return alive(entry.pid);
	} catch {
		return false;
	}
}

export async function listWorkspacePeers(
	dir: string,
	opts: { workspaceKey: string; sessionId: string } & PresenceQueryOptions,
): Promise<PresenceEntry[]> {
	const now = opts.now ?? Date.now();
	const ttlMs = opts.ttlMs ?? PRESENCE_TTL_MS;
	const alive = opts.alive ?? isProcessAlive;
	const bySession = new Map<string, PresenceEntry>();
	for (const entry of await readPresenceEntries(dir)) {
		if (!isEntryLive(entry, now, ttlMs, alive)) continue;
		if (entry.workspaceKey !== opts.workspaceKey || entry.sessionId === opts.sessionId) continue;
		const prev = bySession.get(entry.sessionId);
		if (!prev || entry.updatedAt > prev.updatedAt) bySession.set(entry.sessionId, entry);
	}
	return [...bySession.values()].sort((a, b) => b.updatedAt - a.updatedAt);
}

/** 清理已退出或心跳过期的遗留记录（仅删除无法证明活着的条目，best-effort）。 */
export async function pruneStalePresenceFiles(dir: string, now: number, opts: PresenceQueryOptions = {}): Promise<void> {
	const ttlMs = opts.ttlMs ?? PRESENCE_TTL_MS;
	const alive = opts.alive ?? isProcessAlive;
	for (const file of await presenceFiles(dir)) {
		const entry = await readPresenceFile(file);
		if (entry && isEntryLive(entry, now, ttlMs, alive)) continue;
		try {
			await unlink(file);
		} catch {
			/* best-effort */
		}
	}
}

/** 规范化工作区 key：仓库顶层目录（git）否则规范化 cwd；Windows 路径统一大小写/斜杠。 */
export async function workspaceKeyOf(cwd: string): Promise<string> {
	const dir = cwd || process.cwd();
	try {
		const result = await tryGit(["rev-parse", "--show-toplevel"], dir, { timeoutMs: 5_000 });
		if (result.ok && result.stdout) return pathKey(result.stdout);
	} catch {
		/* 非 git / git 不可用：退回 cwd */
	}
	try {
		return pathKey(dir);
	} catch {
		return dir.replace(/\\/g, "/");
	}
}

function shortSessionId(sessionId: string): string {
	const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
	return uuid.test(sessionId) ? sessionId.slice(0, 8) : sessionId.length > 12 ? sessionId.slice(0, 12) : sessionId;
}

function formatAge(ms: number): string {
	const seconds = Math.max(0, Math.round(ms / 1000));
	if (seconds < 60) return `${seconds}s`;
	const minutes = Math.round(seconds / 60);
	if (minutes < 60) return `${minutes}m`;
	return `${Math.round(minutes / 60)}h`;
}

export function formatPeerNotice(peers: readonly PresenceEntry[], now = Date.now()): string {
	const list = peers
		.slice(0, 3)
		.map((peer) => `${shortSessionId(peer.sessionId)} (${formatAge(now - peer.updatedAt)} ago)`)
		.join(", ");
	const more = peers.length > 3 ? ` (+${peers.length - 3} more)` : "";
	return `[workspace] Other session(s): ${list}${more}.`;
}

export function formatPeerJoinedNotice(peers: readonly PresenceEntry[], now = Date.now()): string {
	const list = peers
		.slice(0, 3)
		.map((peer) => `${shortSessionId(peer.sessionId)} (${formatAge(now - peer.startedAt)} ago)`)
		.join(", ");
	const more = peers.length > 3 ? ` (+${peers.length - 3} more)` : "";
	return `[workspace] New session(s): ${list}${more}.`;
}

export interface PeerCommunicationTool {
	name?: string;
	exposure?: string;
}

/** 有同仓活跃 peer 时的条件通信提示；只在 intercom 工具实际可调用时追加，避免指向不存在的工具。 */
export function formatIntercomPeerHint(exposure: string | undefined): string | undefined {
	if (exposure === "codemode" || exposure === "deferred") {
		return "Coordinate with them via tools.intercom in codemode (action: list, send, ask).";
	}
	if (exposure === "direct") return "Coordinate with them via the intercom tool.";
	return undefined;
}

export function presenceCommunicationHint(tools: readonly PeerCommunicationTool[] | undefined): string | undefined {
	const intercom = tools?.find((tool) => tool.name === "intercom");
	return intercom ? formatIntercomPeerHint(intercom.exposure) : undefined;
}

type PresenceTextContent = { type: "text"; text: string };

export interface WorkspacePresence {
	sessionStart(ctx: ExtensionContext): Promise<void>;
	sessionShutdown(): Promise<void>;
	beforeAgentStart(): Promise<{ message: { customType: string; content: PresenceTextContent[]; display: boolean } } | undefined>;
}

/**
 * 创建工作区感知控制器。入口把它挂进已有的 session_start / session_shutdown 钩子，
 * 避免在 fake 宿主只保留单个同名处理器时覆盖扩展原有的启动/闸门逻辑；
 * `installWorkspacePresence` 供独立使用/测试，等价于注册全部钩子。
 */
export function createWorkspacePresence(opts: InstallPresenceOptions = {}): WorkspacePresence {
	const getAgentDir = opts.agentDirPath ?? agentDir;
	const now = opts.now ?? (() => Date.now());
	const alive = opts.alive ?? isProcessAlive;
	const heartbeatMs = opts.heartbeatMs ?? PRESENCE_HEARTBEAT_MS;
	const ttlMs = opts.ttlMs ?? PRESENCE_TTL_MS;

	function communicationHintText(): string | undefined {
		try {
			const hint = opts.communicationHint?.()?.trim();
			return hint ? hint : undefined;
		} catch {
			return undefined;
		}
	}

	let active: PresenceEntry | null = null;
	let activeDir: string | null = null;
	let heartbeat: ReturnType<typeof setInterval> | undefined;
	let pendingNotice: string | null = null;
	const knownPeerIds = new Set<string>();
	let writeChain: Promise<void> = Promise.resolve();

	/** 串行异步写自己的记录；写入时若会话已切换/关闭则放弃，防止晚到写盘复活已删文件。 */
	function queueWrite(dir: string, entry: PresenceEntry): Promise<void> {
		const snapshot: PresenceEntry = { ...entry };
		const run = writeChain
			.then(async () => {
				if (active !== entry) return;
				await writePresenceEntry(dir, snapshot);
			})
			.catch(() => {
				/* best-effort */
			});
		writeChain = run;
		return run;
	}

	async function stopActive(): Promise<void> {
		if (heartbeat) {
			clearInterval(heartbeat);
			heartbeat = undefined;
		}
		const current = active;
		const dir = activeDir;
		active = null;
		activeDir = null;
		pendingNotice = null;
		knownPeerIds.clear();
		if (!current || !dir) return;
		try {
			await writeChain;
			const file = join(dir, `${sanitizeId(current.sessionId)}.json`);
			const onDisk = await readPresenceFile(file);
			// 用每次 session_start 独立的 token 校验，避免旧实例/旧会话的清理晚到后误删新登记文件。
			if (onDisk?.instanceId === current.instanceId) await unlink(file);
		} catch {
			/* best-effort */
		}
	}

	async function sessionStart(ctx: ExtensionContext): Promise<void> {
		try {
			await stopActive();
			const cwd = ctx.cwd || process.cwd();
			const sessionId = sessionIdOf(ctx);
			const workspaceKey = await workspaceKeyOf(cwd);
			const startedAt = now();
			active = {
				version: 1,
				instanceId: randomUUID(),
				sessionId,
				pid: process.pid,
				workspaceKey,
				cwd,
				startedAt,
				updatedAt: startedAt,
			};
			const dir = presenceDir(getAgentDir());
			activeDir = dir;
			await queueWrite(dir, active);
			try {
				await pruneStalePresenceFiles(dir, startedAt, { ttlMs, alive });
			} catch {
				/* best-effort */
			}
			const peers = await listWorkspacePeers(dir, {
				workspaceKey,
				sessionId,
				now: startedAt,
				ttlMs,
				alive,
			});
			for (const peer of peers) knownPeerIds.add(peer.sessionId);
			if (peers.length > 0) pendingNotice = formatPeerNotice(peers, startedAt);
			heartbeat = setInterval(() => {
				const current = active;
				if (!current || activeDir !== dir) return;
				current.updatedAt = now();
				void queueWrite(dir, current);
			}, heartbeatMs);
			heartbeat.unref?.();
		} catch {
			/* 工作区感知是旁路，任何错误都不得影响会话启动 */
		}
	}

	/** 在该会话下一次开轮前发现新加入的同仓会话；新会话启动时已看到的 peer 不重复提醒。 */
	async function beforeAgentStart() {
		const current = active;
		const dir = activeDir;
		if (current && dir) {
			const at = now();
			try {
				const peers = await listWorkspacePeers(dir, {
					workspaceKey: current.workspaceKey,
					sessionId: current.sessionId,
					now: at,
					ttlMs,
					alive,
				});
				const joined = peers.filter((peer) => !knownPeerIds.has(peer.sessionId));
				for (const peer of peers) knownPeerIds.add(peer.sessionId);
				if (joined.length > 0) {
					const note = formatPeerJoinedNotice(joined, at);
					pendingNotice = pendingNotice ? `${pendingNotice}\n${note}` : note;
				}
			} catch {
				/* best-effort */
			}
		}
		if (!pendingNotice) return undefined;
		const hint = communicationHintText();
		const text = hint ? `${pendingNotice}\n${hint}` : pendingNotice;
		pendingNotice = null;
		return {
			message: {
				customType: PRESENCE_NOTE_CUSTOM_TYPE,
				content: [{ type: "text" as const, text }],
				display: true,
			},
		};
	}

	return {
		sessionStart,
		sessionShutdown: stopActive,
		beforeAgentStart,
	};
}

/** 独立安装全部钩子（供测试/单独使用；主入口把控制器挂到已有钩子上）。 */
export function installWorkspacePresence(pi: ExtensionAPI, opts: InstallPresenceOptions = {}): void {
	const presence = createWorkspacePresence(opts);
	pi.on("session_start", async (_event, ctx) => {
		await presence.sessionStart(ctx);
	});
	pi.on("session_shutdown", async () => {
		await presence.sessionShutdown();
	});
	pi.on("before_agent_start", () => presence.beforeAgentStart());
}
