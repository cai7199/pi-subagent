/**
 * RPC 子进程句柄：spawn `node <cli> --mode rpc …`，逐行收发 JSON。
 *
 *   命令 {"id","type":"prompt","message"} / {"type":"abort"} / {"type":"get_state"}
 *   响应 {"id","type":"response","command","success","data"}
 *   事件与 `--mode json` 同形（agent_start / turn_start / message_* / tool_execution_* / agent_settled …）
 */

import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { checkDepsTree, depsDirOfCli, formatGuardLine, guardReport, releasesRootOf, resolveDepsDir, type GuardReport, type Runner } from "./deps-guard.ts";
import { releaseStaleLeases } from "./acl-lease.ts";
import { lowPrivRoleFor, type IsolationRole } from "./isolation-capability.ts";
import { isLowPrivFallback, lowPrivConfigFromEnv, prepareLowPrivSpawn, type LowPrivPrepared } from "./lowpriv-runtime.ts";
import { readSubagentConfig } from "./config.ts";
import { SUBAGENT_ENV_KEY } from "../lib/identity.ts";
import { NET_ENV } from "./net-policy.ts";
import { looksLikeReusedPid, processStartTimeMs } from "./state.ts";
import type { TaskIsolation } from "./types.ts";

/**
 * 子进程是 `--mode rpc`，`message_update` 是逐 token 发的：一个任务每秒几百行，
 * 八个任务就是每秒上千行。父进程和 TUI 在同一个 node 进程里，逐行 JSON.parse
 * 会直接把交互拖卡，所以先拿正则筛一道，只解析真正会用到的行。
 * auto_retry_start / auto_retry_end：pi 客户端的上游自动重试区间，父侧墙钟暂停（subagent-timeout-fix）；
 * 注意 agent_end 不在其中——handleLine 的 agent_end case 是历史残留，放进白名单会意外激活它。
 */
export const KEEP_LINE_RE =
	/"(?:type|command)"\s*:\s*"(?:message_end|tool_execution_start|tool_execution_end|agent_settled|response|get_state|auto_retry_start|auto_retry_end)"/;

/** 这行值不值得 JSON.parse（其余统一丢掉，只当日志噪声） */
export function shouldParseLine(line: string): boolean {
	return KEEP_LINE_RE.test(line);
}

export interface SpawnChildOptions {
	cli: string;
	args: string[];
	cwd: string;
	/** worker 的原仓库根：低权 worker 的只读 target；不是可写 worktree。 */
	repo?: string;
	env?: NodeJS.ProcessEnv;
}

/** 一次 spawn 的 argv/env 计划：spawnChild 只构造一次，重试与守卫报告共用。 */
function planFor(opts: SpawnChildOptions, nodePermission = true): WorkerSpawnPlan {
	return buildWorkerSpawn({
		args: [opts.cli, ...opts.args],
		env: opts.env ?? process.env,
		writeRoots: readSubagentConfig().writeRoots,
	}, { nodePermission });
}

/** 依赖树变化提示：每个 spawnChild 算一次（重试共用），首次只写快照不报。 */
function depsNoticeOf(plan: WorkerSpawnPlan): string | undefined {
	if (!plan.depsDir || String(plan.env.SUBAGENT_DEPS_GUARD ?? "on").trim().toLowerCase() === "off") return undefined;
	try {
		return checkDepsTree({ nodeModules: plan.depsDir }).notice;
	} catch {
		return undefined;
	}
}

/** 本次 spawn 的启动决策：低权可用性只在这里判一次，ChildHandle 只按结果启动。 */
export type LaunchDecision =
	| { kind: "acl"; role: IsolationRole; isolation: "os-readonly" | "os-write"; prepared: LowPrivPrepared }
	| { kind: "fallback"; role: IsolationRole; isolation: "command-guard" | "text-only"; reason: string }
	| { kind: "plain"; isolation: "write" };

export interface LaunchDecisionInput {
	plan: WorkerSpawnPlan;
	/** ACL 分支实际启动用的 plan；只读角色可传入不带 Node permission 的版本。 */
	aclPlan?: WorkerSpawnPlan;
	cwd: string;
	repo?: string;
	env: NodeJS.ProcessEnv;
	/** ACL 启动失败后的重试：直接走 fallback，不再试探低权。 */
	retryReason?: string;
}

/** 唯一的低权可用性判断：无角色 → plain；重试/无配置/权限类异常 → fallback；其余错误抛出。 */
export function decideLaunch(input: LaunchDecisionInput): LaunchDecision {
	const { plan, env, cwd } = input;
	const role = lowPrivRoleFor(String(env.SUBAGENT_SHELL ?? ""), String(env[SUBAGENT_ENV_KEY] ?? ""));
	if (!role) return { kind: "plain", isolation: "write" };
	if (role === "worker" && (!input.repo || !plan.taskDir || !env.SUBAGENT_WORKTREE
		|| resolve(env.SUBAGENT_WORKTREE).toLowerCase() !== resolve(plan.taskDir, "worktree").toLowerCase()
		|| resolve(cwd).toLowerCase() !== resolve(env.SUBAGENT_WORKTREE).toLowerCase()
		|| realpathSync.native(env.SUBAGENT_WORKTREE).toLowerCase() !== resolve(realpathSync.native(plan.taskDir), "worktree").toLowerCase())) {
		throw new Error("write agent requires its dispatched worktree");
	}
	const fallbackIsolation = role === "worker" ? "command-guard" as const : "text-only" as const;
	if (input.retryReason) return { kind: "fallback", role, isolation: fallbackIsolation, reason: input.retryReason };
	const config = readSubagentConfig();
	if (!config.acl) return { kind: "fallback", role, isolation: fallbackIsolation, reason: "ACL isolation is disabled in subagent.json" };
	if (process.platform !== "win32") return { kind: "fallback", role, isolation: fallbackIsolation, reason: "Windows ACL isolation is unavailable on this platform" };
	try {
		const prepared = prepareLowPrivSpawn({
			plan: input.aclPlan ?? plan, cwd, role, config: lowPrivConfigFromEnv({ ...process.env, ...env }), repo: input.repo,
			worktree: env.SUBAGENT_WORKTREE, writeRoots: config.writeRoots,
		});
		return { kind: "acl", role, isolation: role === "worker" ? "os-write" : "os-readonly", prepared };
	} catch (error) {
		if (!isLowPrivFallback(error)) throw error;
		return { kind: "fallback", role, isolation: fallbackIsolation, reason: error instanceof Error ? error.message : String(error) };
	}
}

export interface RpcResponse {
	id?: string;
	type: "response";
	command?: string;
	success?: boolean;
	data?: { disposition?: string; [k: string]: unknown };
	error?: string;
}

class ChildHandle extends EventEmitter {
	readonly pid: number | undefined;
	private readonly child: ChildProcess;
	private buffer = "";
	private seq = 0;
	private readonly pending = new Map<string, (res: RpcResponse | undefined) => void>();

	/** 本次 spawn 实际使用的隔离档；显示/审计用，不是安全判据。 */
	readonly isolation: TaskIsolation;
	readonly isolationReason?: string;
	readonly nativeStart?: Promise<string | undefined>;
	/** 本次 spawn 的守卫报告：构造时算一次，UI 提示直接读内存，不再回读 paths.log。 */
	readonly guardReport?: GuardReport;
	/** 依赖树变化提示：每个 spawnChild 算一次（重试共用），首次只写快照不报。 */
	readonly depsNotice?: string;
	lastText = "";
	outTokens = 0;
	/** 最后一轮的上下文大小（含 cacheRead），不是累加值 */
	ctxTokens = 0;
	toolCalls = 0;
	currentTool: string | undefined;
	/** 正在执行的工具摘要（`powershell: npm test` / `read: src/a.ts`），给 widget 显示 */
	currentToolDetail: string | undefined;
	/** 属主锁的 startedAt（ms epoch）：spawn 侧调用方（index.ts startCore）写入，killTree 杀树前用它复验 PID 归属 */
	ownerStartedAtMs?: number;
	settledCount = 0;
	agentEndCount = 0;
	exitCode: number | null = null;
	exitSignal: string | null = null;
	private lowPrivCleanup: ((abnormal?: boolean) => Promise<void>) | undefined;
	private stdinBroken = false;
	stderrTail = "";

	readonly exited: Promise<number | null>;
	/** 子进程回第一句 `get_state` = 已就绪 */
	readonly ready: Promise<boolean>;

	constructor(opts: SpawnChildOptions, fallbackReason?: string, plan = planFor(opts), depsNotice?: string) {
		super();
		// 03：argv/env 统一由 buildWorkerSpawn 构造（permission model 白名单 + PI_RELEASES），
		// 守卫报告行落 <taskDir>/paths.log 首行；两者失败都不影响 spawn 本身
		const env = opts.env ?? process.env;
		const role = lowPrivRoleFor(String(env.SUBAGENT_SHELL ?? ""), String(env[SUBAGENT_ENV_KEY] ?? ""));
		// 只读角色走 ACL 时，Node 权限模型与 ACL 的文件边界重叠；ACL 分支用不带
		// permission flags 的 plan，回退分支（text-only）仍保留 Node 白名单。
		const aclPlan = role === "explorer" || role === "reviewer" ? planFor(opts, false) : plan;
		const decision = decideLaunch({ plan, aclPlan, cwd: opts.cwd, repo: opts.repo, env, retryReason: fallbackReason });
		this.isolation = decision.isolation;
		if (decision.kind === "fallback") {
			plan.env.SUBAGENT_SHELL = decision.role === "worker" ? "write" : "readonly";
			this.isolationReason = decision.reason;
		}
		this.guardReport = writeGuardLine(decision.kind === "acl" ? aclPlan : plan, realRunner, decision.kind === "acl");
		this.depsNotice = depsNotice;
		if (decision.kind === "acl") {
			this.lowPrivCleanup = decision.prepared.cleanup;
			this.child = decision.prepared.child;
			this.nativeStart = this.awaitNativeStart(decision.prepared.startedFile);
		} else {
			this.child = spawn(process.execPath, plan.args, {
				cwd: opts.cwd,
				env: plan.env,
				stdio: ["pipe", "pipe", "pipe"],
				windowsHide: true,
			});
		}
		this.pid = this.child.pid;

		this.exited = new Promise<number | null>((resolveExit) => {
			const finishExit = async (code: number | null, signal: NodeJS.Signals | null) => {
				this.exitCode = code;
				this.exitSignal = signal;
				await this.releaseAcl(code !== 0);
				this.flushTail();
				this.failPending();
				this.emit("exit", code, signal);
				resolveExit(code);
			};
			this.child.once("exit", finishExit);
			// A failed Windows spawn emits error and close, without an exit event.
			if (this.child.pid === undefined) this.child.once("close", finishExit);
		});

		this.wire();
		// The RPC timeout begins when Pi can receive a command. Establishing an ACL
		// lease on a cold volume can take longer than the RPC round trip.
		this.ready = Promise.resolve(this.nativeStart).then(reason => {
			if (reason || this.child.exitCode !== null || this.child.signalCode !== null) return false;
			const reply = this.send({ type: "get_state" });
			return new Promise<boolean>(resolveReady => {
				const timer = setTimeout(() => resolveReady(false), 20_000);
				void reply.then(response => {
					clearTimeout(timer);
					resolveReady(response?.success === true);
				});
			});
		});
	}

	/** The bridge creates this parent-owned marker once the target starts.
	 * No task prompt has been sent while dispatch is waiting for this decision. */
	private awaitNativeStart(marker: string): Promise<string | undefined> {
		return new Promise((resolveStart) => {
			const child = this.child;
			const finish = (reason?: string) => {
				clearInterval(interval);
				clearTimeout(deadline);
				child.off("exit", stopped);
				child.off("error", failed);
				resolveStart(reason);
			};
			const stopped = (code: number | null) => {
				if (existsSync(marker)) finish();
				else finish(this.stderrTail.trim() || "ACL bridge stopped before launching Pi (exit " + code + ")");
			};
			const failed = (err: Error) => finish(err.message);
			const interval = setInterval(() => { if (existsSync(marker)) finish(); }, 35);
			const deadline = setTimeout(() => {
				if (existsSync(marker)) finish();
				else child.kill(); // wait for exit before selecting the command guard
			}, 90000);
			child.once("exit", stopped);
			child.once("error", failed);
		});
	}

	private wire(): void {
		const { stdout, stderr } = this.child;

		stderr?.setEncoding("utf8");
		stderr?.on("data", (chunk: string) => {
			this.stderrTail = (this.stderrTail + chunk).slice(-4000);
			this.emit("stderr", chunk);
		});

		// 子进程/bridge 先退出时，父进程随后写 stdin 会得到异步 EPIPE。
		// 这里必须挂 error 监听：try/catch 只能兜同步抛错，拦不住 stream 的 'error' 事件，
		// 否则一个已经死掉的子进程会把整个 Pi 主进程打崩。
		this.child.stdin?.on("error", (error: NodeJS.ErrnoException) => {
			if (error.code === "EPIPE" || error.code === "ERR_STREAM_DESTROYED") {
				this.stdinBroken = true;
				this.failPending();
				return;
			}
			this.stderrTail = `${this.stderrTail}${error.message}`.slice(-4000);
			this.emit("stderr", `${error.message}\n`);
		});

		stdout?.setEncoding("utf8");
		stdout?.on("data", (chunk: string) => {
			this.buffer += chunk;
			// 只扫一遍：每行都 slice 剩余缓冲区是 O(n²)，token 级事件流下会烧主线程
			let start = 0;
			let nl = this.buffer.indexOf("\n", start);
			while (nl >= 0) {
				const line = this.buffer.slice(start, nl).replace(/\r$/, "");
				start = nl + 1;
				nl = this.buffer.indexOf("\n", start);
				if (line.trim()) {
					// 先做字符串预筛再解析：逐 token 事件占了 stdout 的绝大多数体积
					if (!shouldParseLine(line)) continue;
					this.emit("line", line);
					this.handleLine(line);
				}
			}
			if (start > 0) this.buffer = this.buffer.slice(start);
		});

		this.child.on("error", (err) => {
			this.stderrTail = `${this.stderrTail}\n${err.message}`.slice(-4000);
			this.emit("stderr", `${err.message}\n`);
		});
	}

	private flushTail(): void {
		const tail = this.buffer.trim();
		this.buffer = "";
		if (tail) this.handleLine(tail);
	}

	/** 进程退出后回收本次任务的 ACL 租约与临时启动目录。 */
	private async releaseAcl(abnormal = false): Promise<void> {
		const lowPriv = this.lowPrivCleanup;
		this.lowPrivCleanup = undefined;
		if (lowPriv) {
			try {
				await lowPriv(abnormal);
			} catch (err) {
				const warning = "ACL lease cleanup: " + (err instanceof Error ? err.message : String(err));
				this.stderrTail = (this.stderrTail + "\n" + warning).slice(-4000);
				this.emit("stderr", warning + "\n");
				if (process.env.PI_SUBAGENT_BRIDGE_TRACE === "1") console.error(warning);
			}
		}
	}

	private handleLine(line: string): void {
		let parsed: unknown;
		try {
			parsed = JSON.parse(line);
		} catch {
			return;
		}
		if (!parsed || typeof parsed !== "object") return;
		const record = parsed as Record<string, unknown>;

		if (record.type === "response") {
			// SAFETY: record 已按 KEEP_LINE_RE 过滤为 type=response 行；后续字段访问均为
			// RpcResponse 的可选字段模式（res.id 先 typeof 守卫、res.data?.disposition 走可选链、
			// res.command 仅在 res.success 为真时才驱动 emit("ready")），缺字段只会让对应
			// 响应静默落到空 key 分支，与 RpcResponse 全字段可选的形状兼容。
			const res = record as unknown as RpcResponse;
			const key = typeof res.id === "string" ? res.id : "";
			const waiter = key ? this.pending.get(key) : undefined;
			if (key && waiter) {
				this.pending.delete(key);
				waiter(res);
			}
			if (res.command === "get_state" && res.success) this.emit("ready");
			this.emit("response", res);
			return;
		}

		switch (record.type) {
			case "message_end": {
				const message = record.message as
					| { role?: string; content?: unknown; usage?: Record<string, number> }
					| undefined;
				if (message?.role === "assistant") {
					const text = extractText(message.content);
					if (text.length > 0) this.lastText = text;
					// 累计的是“生成了多少”，上下文大小取最后一轮（历轮会把同一份上下文反复计入）
					this.outTokens += message.usage?.output ?? 0;
					const ctx = tokensOf(message.usage);
					if (ctx > 0) this.ctxTokens = ctx;
				}
				break;
			}
			case "tool_execution_start": {
				this.toolCalls += 1;
				this.currentTool = typeof record.toolName === "string" ? record.toolName : undefined;
				this.currentToolDetail = previewToolInput(this.currentTool, record.args);
				break;
			}
			case "tool_execution_end":
				this.currentTool = undefined;
				this.currentToolDetail = undefined;
				break;
			case "agent_end":
				this.agentEndCount += 1;
				break;
			case "agent_settled":
				this.settledCount += 1;
				this.emit("settled", record);
				break;
			default:
				break;
		}

		this.emit("event", record);
	}

	private failPending(): void {
		for (const [, waiter] of this.pending) waiter(undefined);
		this.pending.clear();
	}

	/** 发一条命令；返回响应（进程已死则 undefined） */
	send(command: Record<string, unknown> & { type: string }): Promise<RpcResponse | undefined> {
		if (this.exitCode !== null || this.stdinBroken) return Promise.resolve(undefined);
		const stdin = this.child.stdin;
		if (!stdin || stdin.destroyed) return Promise.resolve(undefined);
		this.seq += 1;
		const id = `s${this.seq}`;
		const payload = JSON.stringify({ id, ...command });
		return new Promise<RpcResponse | undefined>((resolveSend) => {
			// 30s 兑底计时器必须在每次结算时清掉：不清就每个命令挂一个存活 30s 的 timer + 闭包，
			// 而且它绑架了整张 pending 表（worker 进程活着就一直可以指向已完成的 promise 结算器）。
			let timer: ReturnType<typeof setTimeout> | undefined;
			const settle = (res: RpcResponse | undefined): void => {
				if (timer !== undefined) clearTimeout(timer);
				resolveSend(res);
			};
			this.pending.set(id, settle);
			try {
				stdin.write(`${payload}\n`);
			} catch {
				this.pending.delete(id);
				settle(undefined);
			}
			timer = setTimeout(() => {
				if (this.pending.delete(id)) settle(undefined);
			}, 30_000);
		});
	}

	/** 送回 initial / nudge prompt；返回 disposition（started / queued / handled / undefined） */
	async prompt(message: string): Promise<string | undefined> {
		const res = await this.send({ type: "prompt", message });
		return res?.data?.disposition;
	}

	/** 优雅中止：先 abort，由调用方决定何时 killTree */
	abort(): void {
		void this.send({ type: "abort" });
	}

	/** 关 stdin → 等退出 → 超时杀树 */
	async close(graceMs = 5_000): Promise<number | null> {
		if (this.exitCode !== null || this.exitSignal !== null) return this.exited;
		try {
			this.child.stdin?.end();
		} catch {
			/* 已关闭 */
		}
		const exited = await Promise.race([
			this.exited,
			new Promise<"timeout">((resolveTimeout) => setTimeout(() => resolveTimeout("timeout"), graceMs)),
		]);
		if (exited === "timeout") {
			this.killTree();
			await Promise.race([this.exited, new Promise((r) => setTimeout(r, 2_000))]);
		}
		return this.exitCode;
	}

	/** 同步杀进程树（父进程退出时也能用） */
	killTree(): void {
		if (!this.pid) {
			try {
				this.child.kill("SIGKILL");
			} catch {
				/* ignore */
			}
			return;
		}
		killTreeByPid(this.pid, this.ownerStartedAtMs);
	}
}

/**
 * 同步杀一整棵进程树。ChildHandle.killTree 与「重启后清理上一任留下的孤儿子进程」共用。
 * startedAtMs：属主锁（owner.json）的 startedAt（ms）。给了就先复验 PID 归属——出生时间晚于
 * 它 120s 以上（looksLikeReusedPid，与 index.ts killOrphanChild 同判据）说明 pid 已被新进程
 * 复用，杀错比不杀严重，宁可不杀；复验不可用（拿不到出生时间）保持旧行为照杀。
 * kill：可注入的 runner（测试断言陈旧 PID 零 taskkill 用），默认 win32 taskkill /T /F、POSIX 杀进程组。
 */
export function killTreeByPid(pid: number, startedAtMs?: number, kill?: (pidToKill: number) => void): void {
	if (!Number.isInteger(pid) || pid <= 0) return;
	if (
		typeof startedAtMs === "number" &&
		Number.isFinite(startedAtMs) &&
		looksLikeReusedPid(new Date(startedAtMs).toISOString(), processStartTimeMs(pid))
	) {
		return; // pid 已被新进程复用：拒杀（与 killOrphanChild 同一守卫）
	}
	if (!kill) {
		if (process.platform === "win32") {
			spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
			return;
		}
		try {
			process.kill(-pid, "SIGKILL");
		} catch {
			try {
				process.kill(pid, "SIGKILL");
			} catch {
				/* 已经没了 */
			}
		}
		return;
	}
	kill(pid);
}

// ── 小工具 ──────────────────────────────────────────────────────────

export function extractText(content: unknown): string {
	if (typeof content === "string") return content.trim();
	if (!Array.isArray(content)) return "";
	return content
		.flatMap((item) =>
			item !== null && typeof item === "object" && item.type === "text" && typeof item.text === "string"
				? [item.text]
				: [],
		)
		.join("\n")
		.trim();
}

/** 每个工具优先看哪个参数：搜索类先看 pattern，文件类先看 path */
const KEY_ORDER: Record<string, string[]> = {
	powershell: ["command"],
	bash: ["command"],
	grep: ["pattern", "path"],
	find: ["pattern", "path"],
	read: ["path"],
	edit: ["path"],
	write: ["path"],
	ls: ["path"],
	web_search: ["query"],
	fetch_content: ["url"],
};
const FALLBACK_KEYS = ["command", "path", "pattern", "query", "url", "file"];

/** `tool_execution_start.args` → `工具名: 摘要`（单行，超长用省略号） */
export function previewToolInput(toolName: string | undefined, args: unknown, limit = 60): string | undefined {
	const bag = (args ?? {}) as Record<string, unknown>;
	const keys = [...(toolName ? (KEY_ORDER[toolName] ?? []) : []), ...FALLBACK_KEYS];
	for (const key of keys) {
		const value = bag[key];
		if (typeof value !== "string") continue;
		const flat = value.replace(/\s+/g, " ").trim();
		if (flat.length === 0) continue;
		const cut = flat.length > limit ? `${flat.slice(0, limit - 1)}…` : flat;
		return toolName ? `${toolName}: ${cut}` : cut;
	}
	return toolName;
}

export function tokensOf(usage: Record<string, number> | undefined): number {
	if (!usage) return 0;
	if (typeof usage.totalTokens === "number") return usage.totalTokens;
	return (usage.input ?? 0) + (usage.output ?? 0) + (usage.cacheRead ?? 0) + (usage.cacheWrite ?? 0);
}

// ── worker spawn 的 argv/env 构造（03：进程级 permission model）────────

/**
 * `--allow-fs-write` 必须是**重复的 flag**，一项一个：
 * Node 22 会拒绝逗号列表（`Warning: The --allow-fs-write CLI flag has changed.
 * Passing a comma-separated list of paths is no longer valid.`），而用 `;` 拼起来的串
 * 不会被拆开，而是当成**一个字面路径**（实测：整串匹配不到任何文件 → 一项都放不开，
 * worker 连 settings.json 都写不了，启动即 exit=1）。
 *
 * 还要**祖先吃掉后代**：Node 22 里后代条目排在其祖先之前时，祖先的授权会失效
 * （实测 `--allow-fs-write=<taskDir>/worktree` 在前、`<taskDir>` 在后 → 写 taskDir 直接
 * `ERR_ACCESS_DENIED`，worker 启动即挂；同一对换个顺序就全好）。子树授权本来就覆盖下层，
 * 所以只留最上层：既绕开这个坑，条目也更少。
 * 空串与重复项去掉（TEMP/TMP 通常指向同一目录），其余按传入顺序。
 */
export function fsWriteFlags(dirs: string[]): string[] {
	// 只用于包含关系判定：去尾分隔符、统一成 "/"、忽略大小写；输出仍用调用方给的写法
	const key = (p: string): string => p.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
	const entries: { raw: string; k: string }[] = [];
	const seen = new Set<string>();
	for (const dir of dirs) {
		if (!dir) continue;
		const k = key(dir);
		if (!k || seen.has(k)) continue;
		seen.add(k);
		entries.push({ raw: dir, k });
	}
	const kept = entries.filter((e) => !entries.some((o) => o !== e && e.k !== o.k && e.k.startsWith(`${o.k}/`)));
	return kept.map((e) => `--allow-fs-write=${e.raw}`);
}

/**
 * pi-lens 自己的状态目录：`PI_LENS_HOME`，缺省 `%USERPROFILE%\\.pi-lens`。
 *
 * 它既不在仓库里，也不在 `PI_CODING_AGENT_DIR` 下，所以只要写白名单里没有它，
 * worker 里的 pi-lens 就写不了 project/session 状态与日志。实测对照：守卫生效
 * 之后（15:00:57）`~/.pi-lens/projects` 里再没生成过任何 `…-worktree-*` 目录，
 * 而在此之前每次 worker 都有；同时伴随 worker 偶发 `exit=7`——pi-lens 把这次
 * 失败的写当成普通异常重抛（`installCrashGuard` 只豁免 stream 类错误），宿主被杀。
 * 只放行这一个目录，不放行家目录整体。
 */
export function lensHomeDir(env: NodeJS.ProcessEnv): string | undefined {
	const explicit = String(env.PI_LENS_HOME ?? "").trim();
	if (explicit) return explicit;
	const home = String(env.USERPROFILE ?? "").trim();
	return home ? `${home}\\.pi-lens` : undefined;
}

/**
 * billion-context 的数据目录：`XDG_DATA_HOME`（缺省 `%USERPROFILE%/.local/share`）+ `billion-context`。
 *
 * 会话库已经由 `BILI_SESSIONS_DIR` 挪进 taskDir，但 MITM 的根证书不认那个变量：
 * `caDir()` = `dataDir()/ca`，worker 里没有写权限时 `ensureRootCA()` 直接
 * `ERR_ACCESS_DENIED`（FileSystemWrite, `…\.local\share\billion-context\ca`），proxy 起不来、
 * 只挂一张 startup-failure 页。与 pi-lens 同理，只放行这一个数据目录，不放行家目录。
 * 两个变量都没有时返回 undefined（不凭空造路径；与 agentStateDirOf 不同，这一项没有可证明的默认落点）。
 */
export function biliDataDir(env: NodeJS.ProcessEnv): string | undefined {
	const xdg = String(env.XDG_DATA_HOME ?? "").trim();
	if (xdg) return join(xdg, "billion-context");
	const home = String(env.USERPROFILE ?? env.HOME ?? "").trim();
	return home ? join(home, ".local", "share", "billion-context") : undefined;
}

/**
 * billion-context 的状态目录：`XDG_STATE_HOME`（缺省 `%USERPROFILE%/.local/state`）+ `billion-context`。
 *
 * 这里住着代理的握手与登记：`instances/`（launcher 靠它认出自己 spawn 的子进程）、`bili.log`、
 * 端口 zone 文件、starting marker。只放行数据目录（ca/）不够：子代理写不了 instances/，launcher
 * 每次都会报「port 18787 is held by a different process」，然后重新 spawn 一个代理、再等 20-60 秒。
 * 实测症状：一个只读 worker 里连续起 6 个 `bili start` 子进程（端口 18787-18790），每个都白等一轮。
 */
export function biliStateDir(env: NodeJS.ProcessEnv): string | undefined {
	const xdg = String(env.XDG_STATE_HOME ?? "").trim();
	if (xdg) return join(xdg, "billion-context");
	const home = String(env.USERPROFILE ?? env.HOME ?? "").trim();
	return home ? join(home, ".local", "state", "billion-context") : undefined;
}

export interface WorkerSpawnInput {
	/** 完整 spawn 参数（cli + agent args）；permission flag 插在这串的最前面 */
	args: string[];
	/** 子进程 env；缺省 taskDir/worktree 时从这里读 SUBAGENT_TASK_DIR / SUBAGENT_WORKTREE */
	env?: NodeJS.ProcessEnv;
	/** 任务目录；缺省读 env.SUBAGENT_TASK_DIR */
	taskDir?: string;
	/** worktree 目录；缺省读 env.SUBAGENT_WORKTREE */
	worktree?: string;
	/** SUBAGENT_DEPS_GUARD 覆盖；缺省读 env（只有显式 "off" 才关，缺省开） */
	guard?: string;
	/** 依赖树根（正斜杠绝对路径）；缺省由 resolveDepsDir(env, execPath) 反推 */
	depsDir?: string;
	/** 反推安装根的 execPath；缺省 process.execPath */
	execPath?: string;
	/** 额外可写目录（来自 subagent.json）；已包含子树的绝对路径。 */
	writeRoots?: string[];
}

/**
 * 子进程的 agent 状态目录（写白名单必含）：与 `lib/agent-dir.ts` 同一条解析规则，
 * 但基于传入的 env 而不是 process.env —— buildWorkerSpawn 是纯函数，不能读进程全局。
 * 空串回落 pi 的默认 `~/.pi/agent`：`pi install` / `npm i -g` 装的 pi 没有
 * PI_CODING_AGENT_DIR，白名单漏了这里就是启动即 exit=1。
 */
function agentStateDirOf(env: NodeJS.ProcessEnv): string {
	const raw = String(env.PI_CODING_AGENT_DIR ?? "").trim();
	if (raw === "") return join(homedir(), ".pi", "agent");
	if (raw === "~") return homedir();
	if (raw.startsWith("~/")) return join(homedir(), raw.slice(2));
	return raw;
}

export interface WorkerSpawnPlan {
	/** 最终 argv（permission flag 已插在最前；off 时与原 args 相同） */
	args: string[];
	/** 最终 env（on 时注入 PI_RELEASES 与带引号的权限 NODE_OPTIONS，不修改调用方对象） */
	env: NodeJS.ProcessEnv;
	/** permission model 是否启用（off = 不加任何 flag，行为与改动前一致） */
	permission: "on" | "off";
	/** 解析出的依赖树根（未解析出为 undefined，此时不注入 PI_RELEASES） */
	depsDir?: string;
	taskDir?: string;
}

/**
 * worker spawn 的 argv/env 构造（纯函数，单测可直接断言）。
 *
 * 缺省开：`SUBAGENT_DEPS_GUARD=off` 才不加（启动期崩溃已修——根因是嵌套 flag 顺序，见 fsWriteFlags）。
 * 在 argv 最前插：
 *   --permission --allow-child-process --allow-worker --allow-net --allow-fs-read=* --allow-fs-write=<一目录一项，可重复>
 * 白名单 = taskDir（子树授权，已经覆盖 worktree 与 taskDir 下的临时目录）、子进程 env 的 %TEMP%、
 * %TMP%、pi 自己的状态目录（`PI_CODING_AGENT_DIR`：settings.json / sessions / web-search-cache
 * 都落在那里，不给写则 pi 一启动就因 settings.json 写失败而 exit=1）；依赖目录绝不进白名单。
 * 顺序是祖先在前：Node 22 里嵌套条目排在祖先前面会让祖先授权失效（见 fsWriteFlags）。
 * `--allow-child-process` 必须有：否则 worker 里 powershell / node 子进程全部 spawn 失败。
 * 权限通过 NODE_OPTIONS 传播给保留该环境的普通 Node 后代；此处显式引用参数，避免 Node 22
 * 自动拼接拆坏带空格的路径。被 spawn 的非 Node 程序不受 permission model 约束，
 * 依赖树的 OS 权限由安装管理员配置，派发只记录 Node 权限模式。
 * `--allow-worker` 必须有：codemode 的 QuickJS sandbox 跑在 node:worker_threads 的 Worker 里，
 * 不加则 worker 内 new Worker() 直接 ERR_ACCESS_DENIED，codemode 完全不可用；不破坏写隔离——
 * Worker 继承父进程的 fs 写白名单（已实测：白名单内可写，写 %TEMP% 仍 ERR_ACCESS_DENIED）。
 * `--allow-net` 必须有：Node 26 的 permission model 把出站连接也纳管，不给则 worker 第一轮
 * 模型请求就 `connect ERR_ACCESS_DENIED ... Use --allow-net to manage permissions`，三次重试全灭、
 * 输出 0 token，父侧只看到「still no report after 2 nudges」，极难归因。放开的是 socket 权限，
 * host 面策略仍由 net-gate preload 负责。
 * env 注入 PI_RELEASES = releases 根（正斜杠；由依赖树根经 releasesRootOf 派生，见 deps-guard.ts），
 * 让 typecheck 在 worktree 内也能跑；派生不出就干脆不注入空值。off 时原样返回（args/env 不动，只是 env 拷一份）。
 */
/** `--allow-net` 只有 Node 24+ 认识；Node 22 上带它 spawn 直接 `bad option: --allow-net` 退出（exit 9）。 */
const NET_ALLOW_FLAG = process.allowedNodeEnvironmentFlags.has("--allow-net") ? ["--allow-net"] : [];

export function buildWorkerSpawn(input: WorkerSpawnInput, spawnOpts: { nodePermission?: boolean } = {}): WorkerSpawnPlan {
	const env: NodeJS.ProcessEnv = { ...input.env };
	const taskDir = (input.taskDir ?? env.SUBAGENT_TASK_DIR) || undefined;
	const worktree = (input.worktree ?? env.SUBAGENT_WORKTREE) || undefined;
	const guard = String(input.guard ?? env.SUBAGENT_DEPS_GUARD ?? "on").trim().toLowerCase();
	const nodePermission = spawnOpts.nodePermission ?? true;
	// worker 的 $env:TEMP 固定到 taskDir/tmp：prompt 让 scratch 落在 task dir，文本闸按这个目录放行。
	// ACL 档 lowpriv-runtime 会覆盖成同一值；这里补的是回退档（text-only / command-guard），否则
	// $env:TEMP 还指用户临时目录，沙箱会按“越界”拒掉——与 prompt / ACL 的 M 授权三套口径不一致。
	if (taskDir && env.SUBAGENT_SHELL === "write") {
		const tmp = join(taskDir, "tmp");
		env.TEMP = tmp;
		env.TMP = tmp;
		env.TMPDIR = tmp;
	}
	// npm 的默认缓存是 ~/.npm/_cacache，不在子代理的写白名单里——不指定就 ERR_ACCESS_DENIED
	// （`npm view` 直接失败，worker 只能自己清 NODE_OPTIONS 绕）。
	// 指到 taskDir 下：权限面不扩大，缓存随任务目录一起清掉。
	if (taskDir) env.NPM_CONFIG_CACHE = join(taskDir, ".npm-cache");
	// billion-context 的会话库默认落 %USERPROFILE%/.local/share，permission model 不允许写；
	// 指到 taskDir 下：子代理自己的 ACP 状态随任务目录清掉，也不与父会话的库抢锁。
	// 显式设置的 BILI_SESSIONS_DIR 优先（继承父进程 env）。
	if (taskDir && !env.BILI_SESSIONS_DIR) env.BILI_SESSIONS_DIR = join(taskDir, "bili-sessions");
	// net-gate：父进程 resolveNetSpawn 把闸门脚本绝对路径写进 env，这里只负责挂 preload。
	// 走 NODE_OPTIONS 是为了让 Node 后代（worker_threads / fork / node --test）一并继承；
	// 非 Node 子进程不认这个选项，也就拦不住（边界见 net-gate.cjs 头注释）。
	const netGate = String(env[NET_ENV.gate] ?? "").trim();
	const gateOption = netGate ? JSON.stringify(`--require=${netGate}`) : "";
	const inheritedOptions = String(env.NODE_OPTIONS ?? "").trim();
	const cli = input.args[0];
	const depsDir = input.depsDir ?? depsDirOfCli(cli) ??
		resolveDepsDir(env, cli && existsSync(cli) ? "" : input.execPath ?? process.execPath);
	if (depsDir) env.SUBAGENT_DEPS_DIR = depsDir;
	if (guard === "off") {
		if (gateOption) env.NODE_OPTIONS = inheritedOptions ? `${inheritedOptions} ${gateOption}` : gateOption;
		return { args: input.args, env, permission: "off", taskDir };
	}
	if (!nodePermission) {
		if (gateOption) env.NODE_OPTIONS = inheritedOptions ? `${inheritedOptions} ${gateOption}` : gateOption;
		// ACL 分支仍需要 PI_RELEASES 让子进程解析到同一发行版依赖树。
		const releasesRoot = depsDir ? releasesRootOf(depsDir) : undefined;
		if (releasesRoot) env.PI_RELEASES = releasesRoot;
		return { args: input.args, env, permission: "off", depsDir, taskDir };
	}
	const flags = [
		"--permission",
		"--allow-child-process",
		"--allow-worker", // codemode 的 QuickJS 跑在 node:worker_threads Worker 里，没有它 new Worker() 直接 ERR_ACCESS_DENIED；
						 // 不破坏写隔离：Worker 继承父进程的 fs 写白名单（已实测：白名单内 OK，写 %TEMP% 仍 ERR_ACCESS_DENIED）
		// LLM 请求全是出站连接：Node 24+ 的 permission model 连网络也管，漏了这条 worker 就
		// 只能空转到超时（0 token、no report，父侧看不出是权限问题）。Node 22 不认这个 flag，
		// 强行带上会让 spawn 直接 exit 9（`bad option: --allow-net`），故按运行时能力给。
		...NET_ALLOW_FLAG,
		"--allow-fs-read=*",
		...fsWriteFlags([
			// 祖先在前：taskDir 覆盖 worktree 与 taskDir 下的 TEMP，嵌套条目由 fsWriteFlags 吃掉
			taskDir ?? "",
			worktree ?? "",
			env.TEMP ?? "",
			env.TMP ?? "",
			// pi 自己的状态目录：settings.json / sessions / web-search-cache / trust store 都落在那里。
			// 不能只读 env.PI_CODING_AGENT_DIR —— 便携安装的 pi.cmd 会设它，但「通俗 pi 安装」
			// （install.ps1 / npm i -g）的默认落点是 ~/.pi/agent，此时变量为空串，旧代码等于
			// 不给写：worker 一启动就在 acquireTrustLockSync 撞 ERR_ACCESS_DENIED（FileSystemWrite），
			// 直接 exit=1，父侧只看到「child process exited」。用 agentStateDirOf 补上默认值。
			agentStateDirOf(env),
			// pi-lens 的状态目录：不给写就等于让它在 worker 里半瘫，且可能主动 exit=7（见 lensHomeDir）
			lensHomeDir(env) ?? "",
			// billion-context 的数据目录：MITM 根证书写在这里，缺了 proxy 起不来（见 biliDataDir）
			biliDataDir(env) ?? "",
			// bili 的实例登记/日志/端口 zone：写不了会被 launcher 当成陌生进程，反复 spawn（见 biliStateDir）
			biliStateDir(env) ?? "",
			// 用户在 subagent.json 里显式放开的目录（含子树）。只进进程级白名单；
			// sandbox 的 tool_call 写根仍由 worktree/taskDir 决定。
			...(input.writeRoots ?? []),
			// ACP decompress 自动落盘 0.1.216 起改 os.tmpdir()（acp-decompress-<id>-<uuid>.txt），已由上面 TEMP/TMP 覆盖；
			// 旧的 ~/.cache/pi/acp-decompress 已无写方（acp-session-cleanup 同时退休），2026-11-28 移除白名单
		]),
	];
	// Node 22 的自动继承直接用空格拼接 execArgv，会拆坏带空格的路径。
	// 显式给 NODE_OPTIONS 一份带引号的权限参数，供普通 Node 后代继承。
	// 这是 Node 的参数字符串（不是 shell 命令）；保留宿主原有运行选项（含网络闸门的 --require）。
	const permissionOptions = flags.map((flag) => JSON.stringify(flag)).join(" ");
	const options = [inheritedOptions, permissionOptions, gateOption].filter(Boolean).join(" ");
	env.NODE_OPTIONS = options;
	const releasesRoot = depsDir ? releasesRootOf(depsDir) : undefined;
	if (releasesRoot) env.PI_RELEASES = releasesRoot;
	return { args: [...flags, ...input.args], env, permission: "on", depsDir, taskDir };
}

/** 真实命令执行器：fsutil / icacls 都是瞬时命令，同步跑；任何异常都叹成非零状态，绝不抛。 */
const realRunner: Runner = (file, args) => {
	try {
		const res = spawnSync(file, args, { windowsHide: true, encoding: "utf8", timeout: 20_000 });
		return { status: res.status ?? 1, stdout: String(res.stdout ?? "") };
	} catch {
		return { status: 1, stdout: "" };
	}
};

// 回收早期版本可能遗留在父账户依赖目录上的 deny 租约。
releaseStaleLeases(realRunner);

/** 守卫报告（探测卷/租约，不改磁盘）；paths.log 只是它的持久化副本。 */
export function computeGuardReport(plan: WorkerSpawnPlan, run: Runner = realRunner, taskToken = false): GuardReport | undefined {
	const { taskDir, depsDir } = plan;
	if (!taskDir || !depsDir) return undefined;
	const report = guardReport({
		dir: depsDir,
		run,
		permission: plan.permission,
		depsDir,
		holdAcl: false,
		env: plan.env,
	});
	if (taskToken) report.acl = "task-token";
	else if (report.acl === "skipped:readonly-agent") report.acl = "skipped:command";
	return report;
}

/** 记录本次派发使用的守卫到 paths.log 首行；返回同一份内存报告（写失败返回 undefined）。 */
export function writeGuardLine(plan: WorkerSpawnPlan, run: Runner = realRunner, taskToken = false): GuardReport | undefined {
	try {
		const { taskDir } = plan;
		const report = computeGuardReport(plan, run, taskToken);
		if (!taskDir || !report) return undefined;
		const line = formatGuardLine(report);
		const file = join(taskDir, "paths.log");
		const existing = existsSync(file) ? readFileSync(file, "utf8") : "";
		mkdirSync(taskDir, { recursive: true });
		writeFileSync(file, line + "\n" + existing, "utf8");
		return report;
	} catch {
		/* 诊断日志失败不阻断派发。 */
		return undefined;
	}
}

export function spawnChild(opts: SpawnChildOptions & { verifyAcl: true }): Promise<ChildHandle>;
export function spawnChild(opts: SpawnChildOptions): ChildHandle;
export function spawnChild(opts: SpawnChildOptions & { verifyAcl?: boolean }): ChildHandle | Promise<ChildHandle> {
	const plan = planFor(opts);
	const depsNotice = depsNoticeOf(plan);
	const first = new ChildHandle(opts, undefined, plan, depsNotice);
	if (!opts.verifyAcl) return first;
	if (!first.nativeStart) return Promise.resolve(first);
	return first.nativeStart.then(async reason => {
		if (!reason) {
			if (await first.ready || (first.exitCode === null && first.exitSignal === null)) return first;
			// No task prompt has been sent. Windows may accept CreateProcess and then
			// reject a required runtime file during DLL or Node initialization.
			const status = (first.exitCode ?? 0) >>> 0;
			const detail = first.stderrTail.trim().slice(-1200);
			if (!permissionLikeExit(status, detail)) {
				throw new Error("Pi exited before get_state (exit " + first.exitCode + ")" + (detail ? ": " + detail : ""));
			}
			reason = "Pi exited before get_state (exit " + first.exitCode + ")" + (detail ? ": " + detail : "");
		}
		await first.exited;
		return new ChildHandle(opts, reason, plan, depsNotice);
	});
}

/** ACL 启动失败是否属于权限/运行时拒绝：只有这些才回退，其他错误直接 fail。 */
function permissionLikeExit(status: number, detail: string): boolean {
	return [0xc0000022, 0xc0000135, 0xc0000142].includes(status) || /EPERM|EACCES|ERR_ACCESS_DENIED|access is denied|拒绝访问/i.test(detail);
}

export type { ChildHandle };
