/**
 * subagent_ops 的 drop 支（原 subagent_drop）：终止 + 删除。
 *
 * 要清的内存表都在 host 上（任务表、句柄、日志攒写器、运行时记账），
 * 搬出来只改持有者，回执与清理顺序保持原样。
 */
import { existsSync } from "node:fs";
import { stopReason } from "./contract.ts";
import { forgetTaskScratch, writeIndexGrouped } from "./state.ts";
import { TERMINAL_STATES, type TaskMeta, type TaskRuntime, type TaskState } from "./types.ts";
import { textResult } from "./task-utils.ts";
import { dropWorktree, removeDirRetried } from "./worktree.ts";
import type { StatusOps } from "./status-ops.ts";
import type { SessionScope } from "./context.ts";
import type { ChildHandle } from "./rpc.ts";
import type { LogSink } from "./logsink.ts";

export interface DropHost {
	statusOps: Pick<StatusOps, "opTaskId" | "locateTask" | "noTaskText" | "knownTaskIds">;
	queue: string[];
	tasks: Map<string, TaskRuntime>;
	order: string[];
	handles: Map<string, ChildHandle>;
	sinks: Map<string, { out: LogSink; err: LogSink }>;
	lastMetaWrite: Map<string, number>;
	fallbackNoticeShown: Map<string, boolean>;
	finalizing: Map<string, Promise<void>>;
	scope: () => SessionScope | undefined;
	finish: (rt: TaskRuntime, state: TaskState, reason: string, opts: { silent: true }) => Promise<void>;
	signalSettled: (rt: TaskRuntime) => void;
	persist: (rt: TaskRuntime) => void;
	emitBusy: () => void;
	knownRootsOf: (root: string) => string[];
}

export function createDropOp(host: DropHost) {
	/** subagent_ops 的 drop 支：终止 + 删除 */
	async function opDrop(rawId: string) {
		const out = textResult;
		const known = host.statusOps.knownTaskIds();
		const taskId = host.statusOps.opTaskId(rawId, known);
		const found = host.statusOps.locateTask(taskId);
		if (!found) return out(host.statusOps.noTaskText(rawId, known), true);
		// 内置终止：任意非终态先终结再删，不再要求调用方先走 subagent_ops(op:"interrupt")。
		// - 在队列：原位静默排队终止（不走 finalize，子进程从未生过，也产不出回执）；
		// - 运行中/reporting：await 静默 finish——finalize 先杀子进程再落账，不产回执/补丁/汇总；
		// - 盘上遗留、无内存 rt：进程已死，跳过终止直接进删除。
		if (!TERMINAL_STATES.has(found.meta.state) && found.rt) {
			const queuedAt = host.queue.indexOf(taskId);
			if (queuedAt >= 0) {
				host.queue.splice(queuedAt, 1);
				found.rt.closing = true;
				found.rt.meta.state = "aborted";
				found.rt.meta.reason = stopReason("queued");
				found.rt.meta.endedAt = new Date().toISOString();
				found.rt.meta.delivered = true;
				host.signalSettled(found.rt);
				host.persist(found.rt);
			} else {
				await host.finish(found.rt, "aborted", stopReason("running"), { silent: true });
			}
		}
		// 删除前先等在飞的收尾落账：finalize 还在 close/persist 时删目录，persist 会重建空壳
		const inflight = host.finalizing.get(taskId);
		if (inflight) await inflight;
		try {
			if (found.meta.worktree && found.meta.branch && found.meta.repo) {
				await dropWorktree({ repoCwd: found.meta.repo, worktree: found.meta.worktree, branch: found.meta.branch, taskDir: found.dir });
			} else {
				await removeDirRetried(found.dir);
			}
			if (found.rt) {
				found.rt.closing = true;
				host.handles.delete(taskId);
				host.tasks.delete(taskId);
				// 任务级家算表跟着任务一起清：sinks 里每个任务一对日志攒写器（未 flush 时各 64KB），
				// lastMetaWrite / fallbackNoticeShown 各一个 key，issued 是一条 id 串。
				// 只删 handles / tasks 的话，这几张表会随“派过多少任务”一路长下去。
				const scratch = host.sinks.get(taskId);
				if (scratch) {
					// 先丢弃未写内容：晚到的 flush 会把刚删的任务目录重新建出来。
					scratch.out.clear();
					scratch.err.clear();
				}
				forgetTaskScratch([host.sinks, host.lastMetaWrite, host.fallbackNoticeShown], taskId);
				const at = host.order.indexOf(taskId);
				if (at >= 0) host.order.splice(at, 1);
				host.emitBusy();
			}
			const current = host.scope();
			if (current) {
				// 被 drop 的任务已从 tasks/order 里摘掉，但它的根还得算进来：根空了要顺手收账本/收壳
				writeIndexGrouped(
					current.root,
					host.order.map((id) => host.tasks.get(id)?.meta).filter((m): m is TaskMeta => Boolean(m)),
					[...host.knownRootsOf(current.root), found.meta.root ?? current.root],
				);
			}
			// removeDir 吞错（Windows 句柄锁等）：别谎报成功，验一下路径真没了
			const leftovers: string[] = [];
			if (found.meta.worktree && existsSync(found.meta.worktree)) leftovers.push(found.meta.worktree);
			if (existsSync(found.dir)) leftovers.push(found.dir);
			if (leftovers.length > 0) return out(`Drop left behind: ${leftovers.join(", ")}`, true);
			return out(`${taskId} dropped`);
		} catch (err) {
			return out(`Drop failed: ${err instanceof Error ? err.message : String(err)}`, true);
		}
	}

	return { opDrop };
}
