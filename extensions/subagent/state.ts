/**
 * 任务目录布局、taskId 生成、meta/index 原子读写。
 *
 *   <仓库>/.git/subagents/<parentSid>/            ← 任务目录（跟「被派活那个仓库」走，gitSubagentsBase）
 *   <agentDir>/subagents/<parentSid>/             ← 非 git 仓库时的回退（explorer 等）
 *     ├── index.json
 *     └── tasks/<taskId>/ …
 */

import { randomBytes } from "node:crypto";
import { appendFileSync, closeSync, copyFileSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, renameSync, rmSync, rmdirSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import { dirname, join, resolve } from "node:path";
import type { TaskMeta } from "./types.ts";
import { writeJsonAtomicInNewDir } from "../lib/atomic-write.ts";

// ── id ──────────────────────────────────────────────────────────────

let runCounter = 0;

/** 每次 `subagent` 工具调用一个 run；返回 `r1`、`r2`… */
export function nextRunId(): string {
	runCounter += 1;
	return `r${runCounter}`;
}

/** `t<run序号>-<4 hex>`；进程内保证不重复。
 * 台账只服务「本进程别发重号」：容量上限 ISSUED_CAP（5000），超限按插入顺序丢最旧的。
 * 最旧条目是本进程早期任务的 id，丢了只是账本不再防它重号——2 字节 hex 空间 65536，远大于容量，
 * 重撞概率可忽略，不值得无界持有。Map 保插入序，Set 做不到「丢最旧」。 */
const ISSUED_CAP = 5000;
const issued = new Map<string, null>();

export function makeTaskId(runId: string): string {
	const n = runId.replace(/^r/, "") || String(runCounter);
	for (let i = 0; i < 64; i += 1) {
		const id = `t${n}-${randomBytes(2).toString("hex")}`;
		if (!issued.has(id)) {
			issued.set(id, null);
			while (issued.size > ISSUED_CAP) {
				const oldest = issued.keys().next().value; // 插入序最旧；delete 最旧不影响后续迭代位置
				if (oldest === undefined) break;
				issued.delete(oldest);
			}
			return id;
		}
	}
	throw new Error(`taskId kept colliding; giving up (run=${runId})`);
}

/** 已发出的 taskId 快照（调试用：看这张表到底攒了多少条） */
export function issuedTaskIds(): string[] {
	return [...issued.keys()];
}

/** 调用方写的 id → 账本里的真实 id */
export interface TaskIdResolution {
	/** 命中的真实 id；没命中时 undefined */
	id?: string;
	/** 近似候选（账本顺序、已去重），给调用方照着改 */
	candidates: string[];
}

/** `t2-c939` → `2-c939`：只剥「t + 数字」这一层 run 前缀，hex 部分不动 */
const withoutRunT = (id: string): string => id.replace(/^t(?=\d)/i, "").toLowerCase();

/** `t2-c939` → `c939` */
const hexTailOf = (id: string): string => {
	const at = id.lastIndexOf("-");
	return at >= 0 ? id.slice(at + 1).toLowerCase() : "";
};

/**
 * 把调用方写的 id 归一到账本里的真实 id。容忍三种常见写法，**只在唯一命中时才改写**：
 *
 * 1. 精确（含仅大小写不同）；
 * 2. 丢了首字母 t 的 `2-c939` —— 实测主代理最容易掉的就是这个字母；
 * 3. 只给 hex 尾巴的 `c939`。
 *
 * 多命中一律不猜（返回 candidates 让调用方自己挑）：两个任务同 hex 不同 run 时，猜错就是操作到别人身上。
 */
export function resolveTaskId(input: string, known: readonly string[]): TaskIdResolution {
	const raw = input.trim();
	if (raw === "") return { candidates: [] };
	const exact = known.find((id) => id === raw) ?? known.find((id) => id.toLowerCase() === raw.toLowerCase());
	if (exact) return { id: exact, candidates: [] };
	const key = withoutRunT(raw);
	const byRun = known.filter((id) => withoutRunT(id) === key);
	if (byRun.length === 1) return { id: byRun[0], candidates: byRun };
	if (byRun.length > 1) return { candidates: byRun };
	const byHex = known.filter((id) => hexTailOf(id) === key);
	if (byHex.length === 1) return { id: byHex[0], candidates: byHex };
	return { candidates: byHex };
}

/**
 * 任务彻底删掉后的统一清账：把 taskId 从所有“每任务一条”的表里删掉，并归还 id。
 *
 * 这些表以前只增不减——会话里派过多少任务就留多少条，连日志攒写器
 * （未 flush 时各 64KB）都挂在里面。删任务时顺手清一次是最省事的收口。
 */
export function forgetTaskScratch(tables: ReadonlyArray<{ delete: (key: string) => boolean }>, taskId: string): void {
	for (const table of tables) table.delete(taskId);
	issued.delete(taskId);
}

/** 会话文件名 `<ts>_<id>.jsonl` → `<id>` */
export function sessionIdFromFile(file: string | null | undefined): string | undefined {
	if (!file) return undefined;
	const base = file.replace(/\\/g, "/").split("/").pop() ?? "";
	const stem = base.replace(/\.jsonl$/i, "");
	const idx = stem.lastIndexOf("_");
	if (stem.length === 0) return undefined;
	return idx >= 0 && idx < stem.length - 1 ? stem.slice(idx + 1) : stem;
}

// ── 目录 ────────────────────────────────────────────────────────────

export function ensureDir(dir: string): string {
	mkdirSync(dir, { recursive: true });
	return dir;
}

/**
 * 从 cwd 向上找 `.git`，返回 `<仓库>/.git/subagents`；找不到 git 返回 undefined。
 * `.git` 是文件时按 gitdir 指针定位 common dir（worktree 场景）。
 * 这是「任务根」的判定器：会话作用域（ensureScope）用它找会话 cwd 的仓库，
 * 任务落点（派发循环）用它找「被派活那个仓库」——同一规则，不同起点。
 */
export function gitSubagentsBase(cwd: string): string | undefined {
	let dir = resolve(cwd);
	for (;;) {
		const dotGit = join(dir, ".git");
		if (existsSync(dotGit)) {
			const st = statSync(dotGit);
			if (st.isDirectory()) return join(dotGit, "subagents");
			try {
				const text = readFileSync(dotGit, "utf8");
				const match = /^gitdir:\s*(.+)\s*$/im.exec(text);
				if (match) {
					const gitdir = resolve(dir, match[1].trim());
					const common = resolve(gitdir, "..", "..");
					return join(common, "subagents");
				}
			} catch {
				/* 读不到就退化 */
			}
			return undefined;
		}
		const parent = dirname(dir);
		if (parent === dir) return undefined;
		dir = parent;
	}
}

/**
 * 任务目录（含 worktree）：落在 meta/index 记录的 root（「被派活仓库」的 git 目录那一层）下；
 * 旧数据没有 root（undefined）→ 回退会话根。根与 taskId 都是落盘数据，不靠会话上下文。
 */
export function taskDirFor(root: string | undefined, sessionRoot: string, taskId: string): string {
	return join(root ?? sessionRoot, "tasks", taskId);
}

/**
 * 任务根（会话根一级，`<被派活仓库>/.git/subagents/<sid>` 或其非 git 回退）：
 * 用「被派活仓库」（任务 cwd 向上找 git 目录，gitSubagentsBase）而非会话 cwd 的仓库；
 * 任务 cwd 不在 git 仓库里（无仓的 explorer）→ 回退会话基，与旧「会话根」行为等价。
 * 派发循环唯一的根判定处，抽成纯函数以便单测钉住跨仓落点。
 */
export function taskRootOf(taskCwd: string, sessionBase: string, sessionSid: string): string {
	return join(gitSubagentsBase(taskCwd) ?? sessionBase, sessionSid);
}

/** 任务目录下的固定文件路径 */
export interface TaskPaths {
	dir: string;
	meta: string;
	worktree: string;
	sessions: string;
	seedPatch: string;
	patch: string;
	status: string;
	branch: string;
	reportJson: string;
	/** 子进程直写的 report 载荷；放在 scratch（M 目录），父侧结算时 rename 成 report.json。 */
	reportPayload: string;
	/** 子进程写的 report.md 草稿；同样放 scratch，父侧结算时 rename 成 report.md。 */
	reportDraft: string;
	reportMd: string;
	qa: string;
	pathsLog: string;
	/** 终态回执的持久化投递 claim（见 delivery-claim.ts） */
	deliveryClaim: string;
	tmp: string;
	/** rpc.ts 指给子进程的 npm 缓存（NPM_CONFIG_CACHE）：纯可重下产物，结束态回收时清 */
	npmCache: string;
	stdoutLog: string;
	stderrLog: string;
	output: string;
}

export function taskPaths(dir: string): TaskPaths {
	return {
		dir,
		meta: join(dir, "meta.json"),
		worktree: join(dir, "worktree"),
		sessions: join(dir, "sessions"),
		seedPatch: join(dir, "seed.patch"),
		patch: join(dir, "patch.diff"),
		status: join(dir, "status.txt"),
		branch: join(dir, "branch.txt"),
		reportJson: join(dir, "report.json"),
		reportPayload: join(dir, "scratch", "report-payload.json"),
		reportDraft: join(dir, "scratch", "report.md"),
		reportMd: join(dir, "report.md"),
		qa: join(dir, "qa.jsonl"),
		pathsLog: join(dir, "paths.log"),
		deliveryClaim: join(dir, "delivery.claim"),
		tmp: join(dir, "tmp"),
		npmCache: join(dir, ".npm-cache"),
		stdoutLog: join(dir, "stdout.log"),
		stderrLog: join(dir, "stderr.log"),
		output: join(dir, "output.md"),
	};
}

/**
 * 子进程只写 scratch/report-payload.json 与 scratch/report.md；父侧在 report 工具结束/结算时
 * 把它们改成 taskDir/report.json 与 taskDir/report.md。这样 taskDir 根不需要 M，也不会
 * 暴露 tmp+rename 的中间态。
 */
export function settleReportArtifacts(paths: TaskPaths): void {
	moveFile(paths.reportPayload, paths.reportJson);
	moveFile(paths.reportDraft, paths.reportMd);
}

function moveFile(from: string, to: string): void {
	if (!existsSync(from)) return;
	try {
		renameSync(from, to);
	} catch {
		try {
			copyFileSync(from, to);
			unlinkSync(from);
		} catch {
			/* 父侧对 taskDir 有整树 F；这里失败通常是磁盘/占用，留给调用方读 payload */
		}
	}
}

/**
 * 父侧判断：这条问题在子代理那儿是不是已经超时放行了。
 * 子代理等满 ASK_TIMEOUT_MS 会写 `status: "timeout"` 进 qa.jsonl 并自行继续，
 * 此后 answer-<n>.json 写得再对也没有读者——父侧不能再回 "Answered"。
 */
export function qaTimedOut(taskDir: string, n: number): boolean {
	let raw: string;
	try {
		raw = [join(taskDir, "qa", "qa.jsonl"), taskPaths(taskDir).qa]
			.filter((path) => existsSync(path)).map((path) => readFileSync(path, "utf8")).join("\n");
	} catch {
		return false;
	}
	for (const line of raw.split("\n")) {
		if (!line.trim()) continue;
		try {
			const entry = JSON.parse(line) as { n?: unknown; status?: unknown };
			if (entry.n === n && entry.status === "timeout") return true;
		} catch {
			/* 半截行（正在写入）跳过，后面的行照样看 */
		}
	}
	return false;
}

// ── 原子 JSON ───────────────────────────────────────────────────────

/**
 * 任务落终态时的唤醒信号。上游状态刷新是定时轮的（watch 800ms 一拍），
 * 想等收尾就别再叠一层轮询：`signal` 在置终态的同一步唤醒 `wait` 的人，
 * 超时只当兜底（例如那条路绕过了 signal）。
 */
export interface SettleBus {
	signal(key: string): void;
	wait(key: string, ms: number): Promise<void>;
}

export function createSettleBus(): SettleBus {
	const waiters = new Map<string, { resolve: () => void; timer: ReturnType<typeof setTimeout> }>();
	return {
		signal(key) {
			const waiter = waiters.get(key);
			if (!waiter) return;
			waiters.delete(key);
			clearTimeout(waiter.timer);
			waiter.resolve();
		},
		wait(key, ms) {
			return new Promise<void>((resolve) => {
				const timer = setTimeout(() => {
					if (waiters.get(key)?.resolve === resolve) waiters.delete(key);
					resolve();
				}, ms);
				waiters.set(key, { resolve, timer });
			});
		},
	};
}

export function writeJson(file: string, value: unknown): void {
	// 原子写收敛到 lib/atomic-write.ts（同 pid 同毫秒、两实例并发保存都不撞 tmp 名）。
	writeJsonAtomicInNewDir(file, value);
}

export function readJson<T>(file: string): T | undefined {
	try {
		if (!existsSync(file)) return undefined;
		return JSON.parse(readFileSync(file, "utf8")) as T;
	} catch {
		return undefined;
	}
}

export function removeDir(dir: string): void {
	try {
		rmSync(dir, { recursive: true, force: true });
	} catch {
		/* best-effort */
	}
}

// ── 中断判定：区分「被父会话打断」和「子进程自己崩了」 ───────────────
//
// 子进程被杀时的 exit code 分不出是谁动的手：Windows 上 taskkill /F 退 1，模型崩、
// 网络断、工具空转崩也退 1。所以不读 exit code，改看两个只由「父进程」写的文件：
//
//   owner.json        这个任务的属主身份。spawn 成功后写，正常收尾时删。
//   interrupted.json  杀之前的留言。只有父进程的终止路径会写它。
//
// 判定是三条互斥分支：有留言 → 确定被打断；没留言但属主已换人 → 上一任属主没清场
// 就没了（/reload 时 session_shutdown 没跑到的情况）；属主仍是本实例或压根没写 →
// 子进程死在这个活着的会话里，按真失败处理。
//
// 多任务天然隔离：两个文件都在各自 <taskDir> 下，批量 kill 逐个任务各写各的，
// 一个任务的标记不会牵连另外几个。

export interface OwnerLock {
	instanceId: string;
	parentPid: number;
	/** 子进程 pid：重启时用它探活，避免同一个 worktree 被两个进程写 */
	childPid?: number;
	startedAt: string;
}

export interface InterruptMark {
	at: string;
	/** 已是人类可读的整句，直接进注入文案 */
	reason: string;
	instanceId: string;
	/** 被杀的子进程 pid（事后对账用） */
	pid?: number;
}

export interface InterruptionVerdict {
	/** interrupted = 有证据指向父会话终止；unknown = 没证据，按真失败处理 */
	kind: "interrupted" | "unknown";
	reason: string;
	/** 仅 interrupted 有：命中的是留言还是属主残留 */
	source?: "mark" | "stale-owner";
}

export function ownerLockPath(dir: string): string {
	return join(dir, "owner.json");
}

export function interruptMarkPath(dir: string): string {
	return join(dir, "interrupted.json");
}

export function writeOwnerLock(dir: string, instanceId: string, childPid?: number): void {
	try {
		writeJson(ownerLockPath(dir), { instanceId, parentPid: process.pid, childPid, startedAt: new Date().toISOString() } satisfies OwnerLock);
	} catch {
		/* 写不进去不影响任务本身 */
	}
}

export function clearOwnerLock(dir: string): void {
	try {
		rmSync(ownerLockPath(dir), { force: true });
	} catch {
		/* best-effort */
	}
}

export function readOwnerLock(dir: string): OwnerLock | undefined {
	return readJson<OwnerLock>(ownerLockPath(dir));
}

export function writeInterruptMark(dir: string, instanceId: string, reason: string, pid?: number): void {
	try {
		writeJson(interruptMarkPath(dir), { at: new Date().toISOString(), reason, instanceId, pid } satisfies InterruptMark);
	} catch {
		/* best-effort：留档失败也得继续杀进程 */
	}
}

export function readInterruptMark(dir: string): InterruptMark | undefined {
	return readJson<InterruptMark>(interruptMarkPath(dir));
}

/** 新一轮开跑前清场，否则新 attempt 会继承上一轮的留言 */
export function clearInterruptionMarks(dir: string): void {
	for (const file of [ownerLockPath(dir), interruptMarkPath(dir)]) {
		try {
			rmSync(file, { force: true });
		} catch {
			/* best-effort */
		}
	}
}

/**
 * 判定一个「meta 说还在跑、进程已不在」的任务到底怎么断的。
 * instanceId 传当前扩展实例的 id；和 owner.json 里的不一致即说明属主换过人。
 */
export function classifyInterruption(dir: string, instanceId: string): InterruptionVerdict {
	const mark = readInterruptMark(dir);
	if (mark && typeof mark.reason === "string" && mark.reason.length > 0) {
		return { kind: "interrupted", reason: mark.reason, source: "mark" };
	}
	const lock = readOwnerLock(dir);
	if (lock && lock.instanceId !== instanceId) {
		return {
			kind: "interrupted",
			reason: `interrupted: parent session ended without cleanup (owner ${String(lock.instanceId).slice(0, 8)} is gone)`,
			source: "stale-owner",
		};
	}
	if (lock) {
		return { kind: "unknown", reason: "child process exited without a report (its owner was still live)" };
	}
	return { kind: "unknown", reason: "child process exited before the owner lock was written" };
}

/**
 * 进程创建时间（ms epoch）；拿不到（pid 已退、无权限、命令不可用）返回 null。
 *
 * 为什么需要它：pid 会被系统回收重用。owner.json 里的 childPid 重新“活”了，
 * 不一定是当初那个子代理，也可能是别人刚开始的进程。杀错别人比留一个孤儿更严重。
 *
 * 两条通道：`processStartTimeMs` 同步（teardown 路径必须同步杀完再退出，不能 await）；
 * `processStartTimeMsAsync` 异步（会话启动的孤儿回收路径用，不阻塞 TUI）。
 * 命令与判定逻辑只写一份，两边只差一个 runner。
 */
type ProbeRunner = (cmd: string, args: string[]) => string | null;

const runProbeSync: ProbeRunner = (cmd, args) => {
	try {
		return execFileSync(cmd, args, { encoding: "utf8", timeout: 10_000, windowsHide: true });
	} catch {
		return null;
	}
};

const execFileAsync = promisify(execFile) as (
	cmd: string,
	args: string[],
	opts: { encoding: "utf8"; timeout: number; windowsHide: boolean },
) => Promise<{ stdout: string }>;

function probeCommand(pid: number): { cmd: string; args: string[]; parse: (out: string) => number | null } {
	if (process.platform === "win32") {
		return {
			cmd: "powershell.exe",
			args: ["-NoProfile", "-NonInteractive", "-Command", `(Get-Process -Id ${pid} -ErrorAction Stop).StartTime.ToUniversalTime().ToString('o')`],
			parse: (out) => {
				const parsed = Date.parse(out.trim());
				return Number.isFinite(parsed) ? parsed : null;
			},
		};
	}
	// POSIX：etimes = 已运行秒数。比解析 lstart 稳（不受 locale 影响）。
	return {
		cmd: "ps",
		args: ["-o", "etimes=", "-p", String(pid)],
		parse: (out) => {
			const seconds = Number.parseInt(out.trim(), 10);
			return Number.isFinite(seconds) ? Date.now() - seconds * 1000 : null;
		},
	};
}

function validPid(pid: number): boolean {
	return typeof pid === "number" && Number.isInteger(pid) && pid > 0;
}

export function processStartTimeMs(pid: number): number | null {
	if (!validPid(pid)) return null;
	const probe = probeCommand(pid);
	const out = runProbeSync(probe.cmd, probe.args);
	return out === null ? null : probe.parse(out);
}

/** 异步版：会话启动时回收上一任孤儿走这条路，不让 PowerShell 启动阻塞首屏。 */
export async function processStartTimeMsAsync(pid: number): Promise<number | null> {
	if (!validPid(pid)) return null;
	const probe = probeCommand(pid);
	let out: string | null = null;
	try {
		out = (await execFileAsync(probe.cmd, probe.args, { encoding: "utf8", timeout: 10_000, windowsHide: true })).stdout;
	} catch {
		return null;
	}
	return out === null ? null : probe.parse(out);
}

/**
 * 异步杀进程树（async 路径用：close()/启动孤儿回收）；exit/session_shutdown 只能同步时仍走 rpc.killTreeByPid。
 * 与同步版同判据：给了 startedAtMs 就先异步复验 PID 归属；Win 用异步 taskkill，POSIX 杀进程组。
 */
export async function killTreeByPidAsync(
	pid: number,
	startedAtMs?: number,
	kill?: (pidToKill: number) => void,
): Promise<void> {
	if (!Number.isInteger(pid) || pid <= 0) return;
	if (
		typeof startedAtMs === "number" &&
		Number.isFinite(startedAtMs) &&
		looksLikeReusedPid(new Date(startedAtMs).toISOString(), await processStartTimeMsAsync(pid))
	) {
		return;
	}
	if (kill) {
		kill(pid);
		return;
	}
	if (process.platform === "win32") {
		await execFileAsync("taskkill", ["/PID", String(pid), "/T", "/F"], {
			encoding: "utf8",
			timeout: 10_000,
			windowsHide: true,
		}).catch(() => undefined);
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
}

/** 进程创建时间比 owner 锁晚得太多 → 这个 pid 已经被别的进程复用了。
 *  真孩子只会在锁写完之后（或同一秒）出生，所以给 2 分钟宽松窗口盖住时钟偏差与启动耗时。 */
export function looksLikeReusedPid(startedAt: string, bornMs: number | null): boolean {
	if (bornMs === null) return false; // 拿不到创建时间：保持旧行为（杀掉），不把防护变成漏洞
	const started = Date.parse(startedAt);
	if (!Number.isFinite(started)) return false;
	return bornMs > started + 120_000;
}

/**
 * pid 是否还活着。
 * Windows 上对已退的 pid 调 `process.kill(pid, 0)` 会抛 ESRCH；权限不足抛 EPERM 也当活着。
 */
export function isProcessAlive(pid: number | undefined): boolean {
	if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (err) {
		return (err as NodeJS.ErrnoException)?.code === "EPERM";
	}
}

/**
 * 追日日志，超限时把文件重写成「一句说明 + 尾部 keep 字节」。
 * 截断后体积落在 keep，要再长回 max 才会触发下一次，不是每次写都扫全文。
 * 为什么不删文件：尾部藏着崩溃前的最后几行，那才是排障要的东西。
 */
export function appendTailBounded(file: string, chunk: string, opts: { max: number; keep: number }): void {
	try {
		appendFileSync(file, chunk, "utf8");
		// 先写再量：首次写入时文件还不存在，把检查放在写之前会漏掉这一次
		const size = statSync(file).size;
		if (size <= opts.max) return;
		const skip = Math.max(0, size - opts.keep);
		const fd = openSync(file, "r");
		try {
			const buf = Buffer.alloc(size - skip);
			readSync(fd, buf, 0, buf.length, skip);
			writeFileSync(file, `...(log truncated, older output dropped)\n${buf.toString("utf8")}`, "utf8");
		} finally {
			closeSync(fd);
		}
	} catch {
		/* 日志写不进去不该影响任务 */
	}
}

// ── 索引 ────────────────────────────────────────────────────────────

/**
 * `<root>/index.json`：一个任务根一本账，条目全是目录落在本根下的任务。
 * 写方走 `writeIndexGrouped`（按 `meta.root` 分组）；这里是单根写入的实现。
 */
export function writeIndex(root: string, tasks: TaskMeta[]): void {
	writeJson(join(root, "index.json"), {
		updatedAt: new Date().toISOString(),
		tasks: tasks.map(indexRowOf),
	});
}

/** 账本行未变时不重写 index.json（ticker 的 token 变化不参与索引行，避免每秒空转 temp+rename）。 */
function writeIndexRowsIfChanged(root: string, rows: readonly unknown[]): void {
	const existing = readIndexRaw(root);
	if (existing.length === rows.length && JSON.stringify(existing) === JSON.stringify(rows)) return;
	writeJson(join(root, "index.json"), {
		updatedAt: new Date().toISOString(),
		tasks: rows,
	});
}

function indexRowOf(t: TaskMeta): Record<string, unknown> {
	return {
		taskId: t.taskId,
		runId: t.runId,
		agent: t.spec.agent,
		state: t.state,
		attempt: t.attempt,
		nudges: t.nudges,
		delivered: t.delivered,
		startedAt: t.startedAt,
		endedAt: t.endedAt,
		reason: t.reason,
		// 任务目录所在的任务根（「被派活仓库」的 git 目录一级）；跨仓派活时与本文件的根相同，旧数据可能是别的根
		root: t.root,
	};
}

/** 盘上这个根里还有没有任务目录（空根才能收账本与空壳） */
function hasTaskDirs(root: string): boolean {
	try {
		return readdirSync(join(root, "tasks")).length > 0;
	} catch {
		return false;
	}
}

/** 删掉某根的账本（任务清空后不留空账） */
export function deleteIndex(root: string): void {
	try {
		rmSync(join(root, "index.json"), { force: true });
	} catch {
		/* 删不掉就当没有 */
	}
}

/** 收空壳：只删空目录，绝不递归。根里还有任何产物（会话日志、report、tmp…）就停手 */
export function pruneEmptyRoot(root: string): void {
	for (const dir of [join(root, "tasks"), root]) {
		try {
			if (readdirSync(dir).length > 0) return;
			rmdirSync(dir);
		} catch {
			return;
		}
	}
}

/**
 * 按 `meta.root` 分组写账本：每个任务根各写一本。
 *
 * - 每本都先读出旧条目，把**本进程不认识的 taskId 原样留住**——旧会话（单本总账）迁移、
 *   或另一个 pi 进程同时写同一根时，不能因为“这次没见过它”就把它从账本上抹掉；
 * - 已知但这次一个任务都没有的根：盘上也没任务目录 → 删账本 + 收空壳。盘上还有目录就留着，
 *   那是上一轮/别的进程的事，不替它做主。
 * - 「指路牌」例外：根里没任务目录，但账上有行指着**别的根里还活着**的任务——这本账不能删，
 *   那是 cwd 换仓后 session_start 找回跳仓任务的唯一指针；行里的死任务顺手去掉。
 */
export function writeIndexGrouped(sessionRoot: string, tasks: TaskMeta[], knownRoots: readonly string[] = []): void {
	const groups = new Map<string, TaskMeta[]>();
	for (const t of tasks) {
		const root = t.root ?? sessionRoot;
		const list = groups.get(root);
		if (list) list.push(t);
		else groups.set(root, [t]);
	}
	for (const [root, list] of groups) {
		const known = new Set(list.map((t) => t.taskId));
		// 留住本进程不认识的条目（旧会话单本总账迁移、或另一个 pi 进程同时写同一根）——
		// 但只在任务目录还在盘上时留：drop / 回收删了目录之后，账上的鬼行得自己掉，不再凭「我不认识」无限期保命。
		const kept = readIndexRaw(root).filter((row) => {
			const id = (row as { taskId?: unknown }).taskId;
			if (typeof id !== "string" || known.has(id)) return false;
			// 行自带 root：那是别的根里的任务，本账是「指路牌」——探 root 而不是本根
			return pointsAtLiveTask(row, root);
		});
		writeIndexRowsIfChanged(root, [...list.map(indexRowOf), ...kept]);
	}
	for (const root of new Set([...knownRoots, sessionRoot, ...groups.keys()])) {
		if (groups.has(root) || hasTaskDirs(root)) continue;
		// 盘上没目录，但账上还指着别的根里活着的任务：这本账是「指路牌」，不能删——
		// cwd 换回本仓时，要靠 session_start 读它才能找到跳仓派出去的任务；死行顺手去掉。
		const alive = readIndexRaw(root).filter((row) => pointsAtLiveTask(row, root));
		if (alive.length > 0) {
			writeIndexRowsIfChanged(root, alive);
			continue;
		}
		deleteIndex(root);
		pruneEmptyRoot(root);
	}
}

/** 账上一行指向的任务目录是否还在盘上（有 root 就按 root 探，否则按本根） */
function pointsAtLiveTask(row: unknown, root: string): boolean {
	const item = (row ?? {}) as { taskId?: unknown; root?: unknown };
	if (typeof item.taskId !== "string") return false;
	const dir = typeof item.root === "string" && item.root.length > 0 ? item.root : root;
	return existsSync(join(dir, "tasks", item.taskId));
}

export function writeMeta(paths: TaskPaths, meta: TaskMeta): void {
	writeJson(paths.meta, meta);
}
export function readMeta(paths: TaskPaths): TaskMeta | undefined {
	return readJson<TaskMeta>(paths.meta);
}

/** 恢复用：只读任务清单（完整 meta 在各自 `meta.json` 里） */
export interface IndexEntry {
	taskId: string;
	state: string;
	/** 任务目录所在的会话根（「被派活仓库」的 git 目录一级）；旧数据没有 → 读方回退会话根 */
	root?: string;
}

export function readIndex(root: string): IndexEntry[] {
	const out: IndexEntry[] = [];
	for (const raw of readIndexRaw(root)) {
		const item = (raw ?? {}) as { taskId?: unknown; state?: unknown; root?: unknown };
		if (typeof item.taskId !== "string") continue;
		out.push({
			taskId: item.taskId,
			state: typeof item.state === "string" ? item.state : "",
			root: typeof item.root === "string" && item.root.length > 0 ? item.root : undefined,
		});
	}
	return out;
}

/** 原始条目（合并写回时原样保留不认识的条目）：整份文件坏了就当空账，坏行丢弃 */
function readIndexRaw(root: string): unknown[] {
	const parsed = readJson<{ tasks?: unknown }>(join(root, "index.json"));
	const list = Array.isArray(parsed?.tasks) ? (parsed.tasks as unknown[]) : [];
	return list.filter((row) => typeof (row as { taskId?: unknown })?.taskId === "string");
}
