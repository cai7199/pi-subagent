/**
 * subagent_ops 的 resume 支与 revive 流程。
 *
 * 复活要动任务表、队列、在飞收尾和 widget，所以经 `ResumeHost` 注入；
 * 对外行为、文案与判定顺序保持原样。
 */
import type { ExtensionContext } from "../lib/host.ts";
import { join } from "node:path";
import { FINISHED_OPEN_PART_TEXT, reviveBaselineNotice, stopReason, timedOutReply as lateReplyText } from "./contract.ts";
import { reviveSlotStatus, truncateForInjection } from "./inject.ts";
import {
	archiveAttempt,
	canRevive,
	canReviveAfterStop,
	normalizeNote,
	prepareRevive,
	revivePrompt,
	reviveRefusal,
} from "./revive.ts";
import { taskPaths, qaTimedOut, writeJson as writeJsonFile, type TaskPaths } from "./state.ts";
import { textResult } from "./task-utils.ts";
import { TERMINAL_STATES, canTransition, type TaskMeta, type TaskRuntime } from "./types.ts";
import { headCommitOf } from "./worktree.ts";
import type { StatusOps } from "./status-ops.ts";

export interface ResumeHost {
	tasks: Map<string, TaskRuntime>;
	order: string[];
	queue: string[];
	finalizing: Map<string, Promise<void>>;
	resuming: Set<string>;
	statusOps: Pick<StatusOps, "opTaskId" | "locateTask" | "noTaskText" | "knownTaskIds" | "deliveryFlagOf" | "stopTask">;
	makeRuntime: (meta: TaskMeta, paths: TaskPaths) => TaskRuntime;
	persist: (rt: TaskRuntime) => void;
	pump: () => void;
	refreshWidget: (ui: ExtensionContext["ui"], force?: boolean) => void;
	newestQuestion: (dir: string) => Promise<{ n: number; question: string; at: string } | undefined>;
}

export function createResumeOps(host: ResumeHost) {
	/** 唤醒一个已死任务：归档旧账 → attempt+1 → 重新入队（同会话、同 worktree）
	 *  `steerNote`：附在 REVIVE_PROMPT 之后的新指令；取消后转向就走这里
	 *  树是旧的（`meta.base`），唤醒时把主检出的现 HEAD 一并告诉它——否则它只能照着上一轮记住的接口往下写 */
	async function reviveTask(
		found: { rt?: TaskRuntime; meta: TaskMeta; dir: string },
		why: string,
		steerNote?: string,
	): Promise<{ ok: boolean; text: string }> {
		const check = canRevive(found.meta, found.dir);
		if (!check.ok) return { ok: false, text: `${found.meta.taskId}：${check.why}` };
		const steerCheck = normalizeNote(steerNote);
		if (!steerCheck.ok) return { ok: false, text: `${found.meta.taskId}：${steerCheck.why}` };
		const extra = steerCheck.note;

		const moved = archiveAttempt(found.dir, found.meta.attempt);
		const rt = found.rt ?? host.makeRuntime(found.meta, taskPaths(found.dir));
		if (!found.rt) {
			host.tasks.set(found.meta.taskId, rt);
			host.order.push(found.meta.taskId);
		}

		prepareRevive(found.meta, { resetNudges: true });
		rt.closing = false;
		rt.endedAt = undefined;
		rt.sawReport = false;
		rt.emptyTurns = 0;
		rt.turnHadTool = false;
		rt.transcript = [];
		rt.stderrTail = "";
		rt.currentTool = undefined;
		rt.outTokens = 0;
		rt.ctxTokens = 0;
		// 漂移只看这一处：主检出取不到 HEAD（非仓 / 无提交）就不提，不让提示词多一行空话
		const current = found.meta.repo ? await headCommitOf(found.meta.repo) : undefined;
		rt.promptOverride = revivePrompt(extra, reviveBaselineNotice(found.meta.base, current));
		host.persist(rt);

		host.queue.push(found.meta.taskId);
		host.pump();

		const tail = moved.length > 0 ? `; previous deliverables archived to attempt-${found.meta.attempt - 1}/ (${moved.join(", ")})` : "";
		const steerTail = extra ? "; note delivered" : "";
		// pump 同步决定它是否立刻占槽位：没占到就是 queued。回执照实报，别让「resumed」被读成「已在跑」
		const slot = reviveSlotStatus(rt.meta.state === "queued");
		return { ok: true, text: `${found.meta.taskId} resumed: attempt ${found.meta.attempt} (${why}; ${slot})${tail}${steerTail}` };
	}

	/** subagent_ops 的 resume 支（原 subagent_resume）：taskId 可省 = 列可续任务；活着的先停掉再复活，仍走队列 */
	async function opResume(params: { taskId?: string; note?: string }, ctx: ExtensionContext) {
		const out = textResult;
		const rawId = params.taskId;
		const note = params.note;
		if (!rawId) {
			const rows: string[] = [];
			for (const id of host.order) {
				const rt = host.tasks.get(id);
				if (!rt) continue;
				// 能掐能续的都算：活着的也在列（resume 自己会先掐停）
				if (!canReviveAfterStop(rt.meta, rt.dir).ok) continue;
				rows.push(`${id} · ${rt.meta.spec.agent} · ${rt.meta.state} · attempt ${rt.meta.attempt}`);
			}
			return out(rows.length > 0 ? ["Resumable:", ...rows].join("\n") : "Nothing to resume (finished tasks cannot be resumed — dispatch a new one).");
		}
		const known = host.statusOps.knownTaskIds();
		const taskId = host.statusOps.opTaskId(rawId, known);
		const found = host.statusOps.locateTask(taskId);
		if (!found) return out(host.statusOps.noTaskText(rawId, known), true);
		// 完成态：没有可续的历史，指路派新单（不拿“临时故障”的口径让人白试）。
		// blocked 交卷的 done 得分开说：它交了一半，能取的是分支产出、缺的那块是新单——只丢一句“不能续”等于把调用方堵死。
		if (found.meta.state === "done") {
			const flag = host.statusOps.deliveryFlagOf(found.dir);
			const label = `${taskId} is finished${flag ? ` (report: ${flag})` : ""}`;
			// 与 blocked 结果块同一句（FINISHED_OPEN_PART_TEXT）：能取的是分支产出，缺的那块是新单
			return out(
				flag === "blocked"
					? `${label} — ${FINISHED_OPEN_PART_TEXT}; a finished task cannot be resumed`
					: `${label} — a finished task cannot be resumed; dispatch a new task for the work that is left`,
				true,
			);
		}

		// 排队中且进程还没起：没有可掐的东西。note 直接追加到待发提示词上——同一单、同一 attempt、队列位置不变
		if (found.rt && host.queue.includes(taskId)) {
			const steer = normalizeNote(note);
			if (!steer.ok) return out(`${taskId}：${steer.why}`, true);
			if (steer.note) found.rt.promptOverride = [found.rt.promptOverride ?? found.meta.spec.prompt, steer.note].join("\n\n");
			host.persist(found.rt);
			return out(`${taskId} is still queued (not started) — ${steer.note ? "note attached" : "nothing to resume"}; it runs when a slot frees`);
		}

		// 先查后掐：唤不回来的任务绝不能先杀，否则一次 resume 就把活任务变成尸体
		const afterStop = canReviveAfterStop(found.meta, found.dir);
		// 本进程有它的运行时 = 它确实活着，只是子进程刚起、会话文件还没落盘（实机 t1-bcc3：约 10s 才落盘）。
		// ageMs 用运行时自己的开工时刻（start() 每轮重写）：过了 REVIVE_STARTING_WINDOW_MS 还缺文件就不是「在起」，
		// 退回老口径；拿不到开工时刻传 Infinity —— 未知就不冒乐观。
		if (!afterStop.ok) {
			const ageMs = typeof found.rt?.startedAt === "number" ? Date.now() - found.rt.startedAt : Number.POSITIVE_INFINITY;
			return out(`${taskId}：${reviveRefusal(afterStop, { liveInProcess: !!found.rt, state: found.meta.state, ageMs })}`, true);
		}
		// 非终态 = 账本上还活着（跑着 / 等槽位 / 等答复）：就地掐停，等 finalize 走完再复活；复活仍走队列
		const alive = !TERMINAL_STATES.has(found.meta.state);
		// 从掐停到复活完成，这个任务上的停止回执一律作废：resume 自己那条已经 silent，
		// 剩下的是主代理并发塞进来的 interrupt 的回执 —— 前台读了只会以为续跑的这轮也停了（t1-013a 实测）。
		// 并发脚本里 interrupt 往往已经把账本改成 aborted，所以看「有没有在飞收尾」而不只看 alive。
		if (alive || host.finalizing.has(taskId)) host.resuming.add(taskId);
		try {
			if (alive && found.rt) await host.statusOps.stopTask(found.rt, { wait: true, silent: true });
			else if (alive) {
				// 本进程没有它的运行时（上一轮会话没了）：没有进程可掐，只把账本按 interrupt 的口径收尾。
				// 不这样收尾它就成了一条谁都够不着的死账：interrupt 只认本进程的任务表，canRevive 又拒非终态。
				const wasQueued = found.meta.state === "queued";
				found.meta.state = "aborted";
				found.meta.reason = stopReason(wasQueued ? "queued" : "running");
				found.meta.endedAt = new Date().toISOString();
				found.meta.delivered = true;
			}
			// interrupt 现在会 wait，但 resume 也可能接到别处（或 suppress 路径）留下的在飞收尾：
			// 先等它落账再复活，否则旧 finalize 会带着已经换代的账本渲染回执，也在复活前误减 running 槽位
			const inflight = host.finalizing.get(taskId);
			if (inflight) await inflight;
			const res = await reviveTask(
				found,
				alive ? "interrupted and resumed by the caller, same worktree and history" : "resumed by caller",
				note,
			);
			// 续跑的任务没有经过 subagent 派发，拿不到那边的 ctx.ui；不在这里补，widget 不回来
			host.refreshWidget(ctx.ui, true);
			return out(res.text, !res.ok);
		} finally {
			host.resuming.delete(taskId);
		}
	}

	/** 迟到的答复：子代理已按自己的判断往下走，写 answer 文件没有读者，只能讲清真相与下一步 */
	function timedOutReply(taskId: string, n: number, question: string): string {
		// 截断留在本地（inject.ts 的 truncateForInjection）；正文在 contract 的 timedOutReply，contract 不反向依赖 inject
		const asked = truncateForInjection(question, 120).replace(/\s+/g, " ").trim();
		return lateReplyText(taskId, n, asked);
	}

	/** subagent_ops 的 reply 支（原 subagent_reply）：把答案写给提问的子代理 */
	async function opReply(params: { taskId?: string; answer?: string }) {
		const out = textResult;
		const { taskId: rawId, answer } = params as { taskId: string; answer: string };
		if (typeof answer !== "string" || answer.trim().length === 0) return out("answer is empty", true);
		const known = host.statusOps.knownTaskIds();
		const taskId = host.statusOps.opTaskId(rawId, known);
		const found = host.statusOps.locateTask(taskId);
		if (!found) return out(host.statusOps.noTaskText(rawId, known), true);
		if (!found.rt) return out(`${taskId} is not live in this process (left over from an earlier session) — it cannot be answered`, true);
		const pending = found.meta.pending;
		if (!pending) {
			// 子代理超时后会继续干活，父侧在那时就清了 pending（clearAsking）——迟到的答复正好落在这一支上，
			// 仍要说清「没送到」和之后怎么转向，不能只回一句「没有待答问题」。
			const last = await host.newestQuestion(found.dir);
			if (last && qaTimedOut(found.dir, last.n)) return out(timedOutReply(taskId, last.n, last.question), true);
			return out(`${taskId} has no pending question (state=${found.meta.state})`, true);
		}
		// 子代理等满 150s 就带着最佳判断自己往下走了，此后写 answer 文件没有读者。
		// 回 "Answered" 会让调用方以为干预成功——那是最坏的一种谎。
		if (qaTimedOut(found.dir, pending.n)) {
			found.rt.meta.pending = undefined;
			host.persist(found.rt);
			return out(timedOutReply(taskId, pending.n, pending.question), true);
		}

		writeJsonFile(join(found.dir, `answer-${pending.n}.json`), {
			n: pending.n,
			answer,
			at: new Date().toISOString(),
		});
		found.rt.meta.pending = undefined;
		if (canTransition(found.rt.meta.state, "running")) {
			found.rt.meta.state = "running";
			host.persist(found.rt);
		}
		return out(`Answered ${taskId} (question ${pending.n}); the subagent continues and its result is still pushed.`);
	}

	return { reviveTask, opResume, opReply };
}
