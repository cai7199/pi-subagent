/**
 * `session_start` 后的崩溃恢复：重建任务表 → 未投递的补一条 → 没跑完的只记账并上报。
 *
 * 恢复要碰任务表、注入租约与索引写入，经 `RecoverHost` 注入；
 * 判定顺序与回执文案保持原样。
 */
import { readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import type { SessionScope } from "./context.ts";
import { resumeNote } from "./contract.ts";
import { customTypeOf, type Injector } from "./inject.ts";
import { renderRecovered } from "./subagent-panel.ts";
import { classifyInterruption, readIndex, readMeta, taskDirFor, taskPaths, writeIndexGrouped, writeMeta, type IndexEntry } from "./state.ts";
import type { TaskPaths } from "./state.ts";
import { TERMINAL_STATES, type TaskMeta, type TaskRuntime } from "./types.ts";
import { killOrphanChild } from "./sweep.ts";

export interface RecoverHost {
	tasks: Map<string, TaskRuntime>;
	order: string[];
	injectionQueuedTaskIds: Set<string>;
	injector: Injector;
	instanceId: string;
	scopeRoots: (current: SessionScope) => string[];
	knownRootsOf: (root: string) => string[];
	makeRuntime: (meta: TaskMeta, paths: TaskPaths) => TaskRuntime;
	claimInjection: (rt: TaskRuntime, attempt: number) => string | undefined;
	releaseInjection: (rt: TaskRuntime, token: string) => void;
	markDeliveryQueued: (rt: TaskRuntime) => void;
	recordDeliveryFailure: (rt: TaskRuntime, error: unknown) => void;
}

export function createRecover(host: RecoverHost) {
	async function recover(current: SessionScope): Promise<void> {
		// 逐根恢复：会话根 + index 记的 root + 产物账本登记的根（cwd 换过仓库时只有账本能指出去）。
		// 每根两路取任务：index.json 条目，以及 tasks/ 里真实存在的任务目录——
		// 旧数据可能根本没写过 index（或曾经写在本次 cwd 的那个根里），目录才是事实源。
		const seen = new Set<string>();
		const pending: { root: string; entry: IndexEntry }[] = [];
		for (const root of host.scopeRoots(current)) {
			for (const entry of readIndex(root)) {
				const key = `${resolve(entry.root ?? root)}\u0000${entry.taskId}`;
				if (seen.has(key)) continue;
				seen.add(key);
				pending.push({ root, entry });
			}
			try {
				for (const name of readdirSync(join(root, "tasks"))) {
					const key = `${resolve(root)}\u0000${name}`;
					if (seen.has(key)) continue;
					seen.add(key);
					pending.push({ root, entry: { taskId: name, state: "", root: undefined } });
				}
			} catch {
				// 该根没有 tasks/：没派过任务
			}
		}
		if (pending.length === 0) return;
		let changed = false;

		for (const { root, entry } of pending) {
			// 同 locateTask：目录跟任务记录的根走，旧数据退回所在的那个根
			const dir = taskDirFor(entry.root, root, entry.taskId);
			const meta = readMeta(taskPaths(dir));
			if (!meta) continue;

			if (!host.tasks.has(meta.taskId)) {
				const rt = host.makeRuntime(meta, taskPaths(dir));
				if (TERMINAL_STATES.has(meta.state)) rt.closing = true;
				host.tasks.set(meta.taskId, rt);
				host.order.push(meta.taskId);
				changed = true;
			}
			const rt = host.tasks.get(meta.taskId);
			if (!rt) continue;

			if (TERMINAL_STATES.has(meta.state)) {
				if (!meta.delivered && !host.injectionQueuedTaskIds.has(meta.taskId)) {
					const token = host.claimInjection(rt, meta.attempt);
					if (token) {
						try {
							const queued = host.injector.queue(customTypeOf(meta.spec.agent), renderRecovered(rt, dir), {
								onFailure: (error) => host.recordDeliveryFailure(rt, error),
								delivery: meta.spec.delivery,
							});
							void queued
								.then(() => {
									host.markDeliveryQueued(rt);
								})
								.catch(() => {
									/* 发送失败由 Injector 重排；真 reject 释放 claim 后由下一轮补投 */
								})
								.finally(() => {
									host.releaseInjection(rt, token);
								});
							changed = true;
						} catch {
							host.releaseInjection(rt, token);
						}
					}
				}
				continue;
			}

			// 上一轮进程没走完：只记账并上报，续不续由父代理决定——不自动复活
			// （判定看 owner.json / interrupted.json，由父进程的终止路径写入）
			const verdict = classifyInterruption(dir, host.instanceId);

			// 上一任属主没来得及杀的子进程可能还活着：同一个 worktree 不能被两个进程双写
			const orphanNote = await killOrphanChild(dir);
			if (orphanNote) meta.warnings = [...(meta.warnings ?? []), orphanNote];

			meta.state = "aborted";
			meta.reason = verdict.reason;
			if (verdict.kind === "unknown") meta.crashStreak = (meta.crashStreak ?? 0) + 1;
			rt.closing = true;
			// delivered 不在这里乐观置位：注入真正送出后才落盘
			try {
				writeMeta(taskPaths(dir), meta);
			} catch {
				/* ignore */
			}
			const token = host.claimInjection(rt, meta.attempt);
			if (token) {
				try {
					const queued = host.injector.queue(customTypeOf(meta.spec.agent), renderRecovered(rt, dir, resumeNote(meta)), {
						onFailure: (error) => host.recordDeliveryFailure(rt, error),
						delivery: meta.spec.delivery,
					});
					void queued
						.then(() => {
							host.markDeliveryQueued(rt);
						})
						.catch(() => {
							/* 发送失败由 Injector 重排 */
						})
						.finally(() => {
							host.releaseInjection(rt, token);
						});
				} catch {
					host.releaseInjection(rt, token);
				}
			}
			changed = true;
		}

		if (changed) {
			try {
				writeIndexGrouped(
					current.root,
					host.order.map((id) => host.tasks.get(id)?.meta).filter((m): m is TaskMeta => Boolean(m)),
					host.knownRootsOf(current.root),
				);
			} catch {
				/* 索引写不进去不影响恢复本身 */
			}
		}
	}

	return { recover };
}
