/**
 * 终态收尾：杀子进程 → 校验 worktree 指针 → 导出补丁 → done 自动提交/摘除 →
 * 写 output/report → 落盘 → 注入回执。
 *
 * 只通过 `FinalizeHost` 触碰扩展状态；`finish` 仍留在入口里负责置终态与登记在飞收尾。
 */

import { appendFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { renderReportMarkdown } from "./contract.ts";
import { customTypeOf } from "./inject.ts";
import { renderInjection } from "./subagent-panel.ts";
import type { ChildHandle } from "./rpc.ts";
import { readJson as readJsonFile, settleReportArtifacts, type TaskPaths } from "./state.ts";
import { finishInjectionIsCurrent } from "./task-utils.ts";
import type { Injector } from "./inject.ts";
import type { TaskRuntime, TaskState } from "./types.ts";
import { commitWorktree, exportPatch, ignoredFiles, patchChanges, reclaimWorktree, validateWorktreeGitPointer } from "./worktree.ts";

export interface FinalizeHost {
	handles: Map<string, ChildHandle>;
	injector: Injector;
	resuming: Set<string>;
	injectionQueuedTaskIds: Set<string>;
	shuttingDown(): boolean;
	claimInjection(rt: TaskRuntime, attempt: number): string | undefined;
	releaseInjection(rt: TaskRuntime, token: string): void;
	markDeliveryQueued(rt: TaskRuntime): void;
	recordDeliveryFailure(rt: TaskRuntime, error: unknown): void;
	persist(rt: TaskRuntime): void;
	/** 让出一个并发槽位并尝试拉起队列里的下一个任务 */
	releaseSlot(): void;
}

export function createFinalize(h: FinalizeHost) {
	function writeOutput(rt: TaskRuntime, paths: TaskPaths, state: TaskState, elapsed: number): void {
		const lines = [
			`task: ${rt.meta.taskId}`,
			`agent: ${rt.meta.spec.agent}`,
			`state: ${state}${rt.meta.reason ? ` (${rt.meta.reason})` : ""}`,
			`elapsed: ${(elapsed / 1000).toFixed(1)}s`,
			`tokens: ${rt.outTokens} out`,
			`cwd: ${rt.meta.spec.cwd}`,
			"",
			...rt.transcript,
		];
		appendFileSync(paths.output, `${lines.join("\n")}\n`, "utf8");
	}

	function settleReportPayload(paths: TaskPaths): void {
		settleReportArtifacts(paths);
	}

	async function finalize(
		rt: TaskRuntime,
		state: TaskState,
		elapsed: number,
		paths: TaskPaths,
		opts?: { silent?: boolean; deliver?: boolean },
	): Promise<void> {
		// 快照必须在这里（第一个 await 之前）取：复活会就地改写同一个 rt 的 attempt / reason，
		// 跨代之后这条回执就不再描述它自己那一轮，投出去只会误导调用方
		const attemptAtFinish = rt.meta.attempt;
		// 先杀子进程：abort 关 stdin → 等 exit 宽限 → 杀树。顺序放在导出/写产物之前，
		// 否则 exportPatch 导出期间子进程还活着，既慢又跟 git 抢句柄；await 保证
		// finalize 完成时进程已死。silent（subagent_ops(op:"drop") 的内置终止）只落账，跳过三件白活
		const handle = h.handles.get(rt.meta.taskId);
		h.handles.delete(rt.meta.taskId);
		try {
			if (handle) {
				if (state === "aborted" || state === "timeout") handle.abort();
				await handle.close(state === "done" ? 3_000 : 1_000);
			}
			if (opts?.silent) {
				// 静默收尾只落账；槽位释放在 finally，收尾中途抛错也不会漏掉
				h.persist(rt);
				return;
			}

			// worker 可以改 worktree 里的 .git 文件；父侧在跑任何 git 之前先校验指针，
			// 否则 export/commit 可能被引到别的 gitdir/分支。失败只跳过 git 产物并留 warning。
			let worktreeGitOk = true;
			if (rt.meta.worktree && rt.meta.repo) {
				const pointer = await validateWorktreeGitPointer(rt.meta.worktree, rt.meta.repo, rt.meta.branch);
				if (!pointer.ok) {
					worktreeGitOk = false;
					rt.meta.warnings = [...(rt.meta.warnings ?? []), `worktree .git pointer rejected: ${pointer.reason ?? "unknown"}`];
				}
			}
			if (worktreeGitOk && rt.meta.worktree) {
				try {
					const ignored = await ignoredFiles(rt.meta.worktree);
					if (ignored.length > 0) {
						writeFileSync(join(rt.dir, "ignored.txt"), `${ignored.join("\n")}\n`, "utf8");
						rt.meta.warnings = [
							...(rt.meta.warnings ?? []),
							`ignored files not included in patch: ${ignored.length} (see ignored.txt)`,
						];
					}
				} catch {
					/* 清单失败不阻断收尾；add -A 本来也不会收 ignored */
				}
			}
			let patch: { patchFile: string; patchBytes: number } | undefined;
			if (worktreeGitOk && rt.meta.worktree) {
				try {
					patch = await exportPatch(rt.meta.worktree, rt.dir, rt.meta.seedTree);
				} catch {
					/* 导出失败不该拖死收尾 */
				}
			}
			// 只 done 自动提交：非 done（fail/timeout/aborted）的空提交只是分支噪音，读日志会误以为有产出（t3-d5c0 教训）
			// 第 1 条④：done 一进终态就摘 worktree（reclaimWorktree 不带 --force，commitWorktree 的 add -A 已把非忽略产出全提交进分支，
			// 工作区干净 → 摘除自带安全网；commit 失败时残留会拒绝摘除，正好留档）。分支保留作「待取」载体——
			// worktree 是可重建的检出副本；非 done 的 worktree 是 resume 的载体，一律不动
			const wiped: string[] = [];
			if (worktreeGitOk && rt.meta.worktree && state === "done") {
				rt.meta.commit = await commitWorktree(
					rt.meta.worktree,
					`task ${rt.meta.taskId}: ${rt.meta.spec.agent} ${state}`,
					{ wiped },
					rt.meta.repo ? { repo: rt.meta.repo, branch: rt.meta.branch } : undefined,
				);
				if (wiped.length > 0) rt.meta.wiped = wiped;
				if (rt.meta.repo) await reclaimWorktree({ repoCwd: rt.meta.repo, worktree: rt.meta.worktree });
			}
			try {
				writeOutput(rt, paths, state, elapsed);
			} catch {
				/* ignore */
			}
			h.persist(rt);

			const report = (() => {
				settleReportPayload(paths);
				return readJsonFile<Record<string, unknown>>(paths.reportJson);
			})();
			// 同一轮 patch.diff 只解析一次：report.md 重写与随后的回执（files/prompts/outside）共用这份结果。
			let changes: ReturnType<typeof patchChanges> | undefined;
			const changesForReport = (): ReturnType<typeof patchChanges> => {
				if (changes === undefined) changes = patch?.patchFile ? patchChanges(patch.patchFile) : [];
				return changes;
			};
			// 子侧写 report.md 时 patch.diff 尚未导出（## Changes 只能写 (none)）；补丁导出后按机械解析结果重写，
			// 档案用途全量不截断。重写失败不拖收尾（report.json 已是权威落盘）
			if (report) {
				try {
					writeFileSync(paths.reportMd, renderReportMarkdown(rt.meta.spec.agent, report, changesForReport()), "utf8");
				} catch {
					/* ignore */
				}
			}
			if (
				opts?.deliver !== false &&
				!h.shuttingDown() &&
				finishInjectionIsCurrent(rt.meta.attempt, attemptAtFinish, h.resuming.has(rt.meta.taskId)) &&
				!h.injectionQueuedTaskIds.has(rt.meta.taskId)
			) {
				const token = h.claimInjection(rt, attemptAtFinish);
				if (token) {
					try {
						const queued = h.injector.queue(
							customTypeOf(rt.meta.spec.agent),
							renderInjection(rt, state, elapsed, paths, patch, report, changes),
							{ onFailure: (error) => h.recordDeliveryFailure(rt, error), delivery: rt.meta.spec.delivery },
						);
						void queued
							.then(() => {
								h.markDeliveryQueued(rt);
							})
							.catch(() => {
								/* 发送失败时 Injector 会把消息放回 pending；真 reject 也不留 claim，交给后续补投 */
							})
							.finally(() => {
								h.releaseInjection(rt, token);
							});
					} catch {
						h.releaseInjection(rt, token);
					}
				}
			}
		} finally {
			h.releaseSlot();
		}
	}

	return { finalize };
}
