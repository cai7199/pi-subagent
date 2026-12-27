/**
 * 状态巡检与任务寻址：`subagent_ops` 的 status / interrupt 以及共用的 id 解析。
 *
 * 只通过 `SubagentContext` 触碰扩展状态，便于从 `index.ts` 的闭包里搬出。
 */

import { readdirSync } from "node:fs";
import { join } from "node:path";
import { NO_POLL_TEXT, STATUS_ROWS, stopReason } from "./contract.ts";
import type { SubagentContext } from "./context.ts";
import { formatTokens, stateLabel } from "./inject.ts";
import { readIndex, readJson as readJsonFile, readMeta, resolveTaskId, taskDirFor, taskPaths } from "./state.ts";
import { formatElapsed, statusReasonSpan, stopArtifactLines, textResult } from "./task-utils.ts";
import { deliveryModeOf, TERMINAL_STATES, type TaskMeta, type TaskRuntime } from "./types.ts";

/** 窗口内状态没变时，第二次起的 status 不再重排整张表，只回一句「没变，别轮询」。
 *  结果由 inject.ts 的 triggerTurn 推送；盯着 status 连查拿不到新信息，只会烧掉回合。
 *  超过窗口再查（例如用户回来问进度）照样给全表。 */
export const STATUS_REPEAT_WINDOW_MS = 30_000;

/** 连续（中间没有任何别的工具调用、也没换 agent run）第几次 status 直接拒绝。
 *  放行：第 1 次给全表，第 2 次无变化给警告，第 3 次起 `isError` 报错——
 *  拒绝不是失败，是告诉模型「别查了，结果会自己推回来」。计数清零在 index.ts 的
 *  tool_call / agent_start / input 钩子里；本模块的 resetPollGuard 负责清账。 */
export const STATUS_POLL_LIMIT = 3;

/** 完成回执投递阶段（与 report 的 blocked/request_changes 交付状态是两回事）：
 *  accepted(终态但未交宿主) → awaiting(已交宿主、父模型尚未消费) → consumed；失败重试单独标 retry。 */
function deliveryTraceOf(meta: TaskMeta): "" | "pending" | "retry" | "awaiting" | "sent" | "consumed" {
	if (meta.deliveryConsumedAt) return "consumed";
	if (meta.deliveryError) return "retry";
	if (meta.delivered) return meta.deliveryQueuedAt ? "awaiting" : "sent";
	return TERMINAL_STATES.has(meta.state) ? "pending" : "";
}

function deliveryTraceLabel(meta: TaskMeta): string {
	const trace = deliveryTraceOf(meta);
	if (!trace) return "";
	const followUp = deliveryModeOf(meta) === "followUp" ? " (followUp)" : "";
	if (trace === "retry") {
		const raw = (meta.deliveryError ?? "send failed").replace(/\s+/g, " ").trim();
		return ` · delivery: retry (${raw.length > 60 ? `${raw.slice(0, 59)}…` : raw})${followUp}`;
	}
	if (trace === "awaiting") return ` · delivery: awaiting parent${followUp}`;
	if (trace === "sent") return ` · delivery: sent${followUp}`;
	if (trace === "consumed") return ` · delivery: consumed${followUp}`;
	return ` · delivery: pending${followUp}`;
}

/** 决定「状态是否真的变了」的指纹：只认任务集合 + 运行时状态 + 待回答提问 + 软催收尾 + 投递阶段。
 *  currentTool / 已耗时 / token 数的变化不算——那正是轮询会盯上的噪声。 */
function statusSignature(ctx: SubagentContext): string {
	return ctx.order
		.map((id) => {
			const rt = ctx.tasks.get(id);
			if (!rt) return id;
			const pending = rt.meta.pending ? `q${rt.meta.pending.n}` : "";
			return `${id}:${rt.meta.state}:${pending}:${rt.meta.softAt ? "s" : ""}:${deliveryTraceOf(rt.meta)}:${deliveryModeOf(rt.meta)}`;
		})
		.join("|");
}

export function createStatusOps(ctx: SubagentContext) {
	/** calls：自上次清零以来连续 status 次数；sig/at：上一次 status 看到的状态指纹与时刻 */
	let poll = { calls: 0, sig: "", at: 0 };

	/** 清零连续计数（别的工具调用 / 新 agent run / 新用户输入）——下一次 status 重新给全表 */
	function resetPollGuard() {
		poll = { calls: 0, sig: "", at: 0 };
	}

	async function opStatus() {
		if (ctx.order.length === 0) {
			return textResult("No subagent tasks.");
		}
		const now = Date.now();
		const sig = statusSignature(ctx);
		const head = ctx.queue.length > 0 ? `running ${ctx.running()}, queued ${ctx.queue.length}` : `running ${ctx.running()}`;
		const unchanged = poll.calls > 0 && poll.sig === sig && now - poll.at < STATUS_REPEAT_WINDOW_MS;
		poll.calls += 1;
		if (poll.calls >= STATUS_POLL_LIMIT) {
			poll.sig = sig;
			poll.at = now;
			// 拒绝必须带 isError：codemode 会把 isError 的工具结果抛成 Error，
			// 模型不能把它当成一份新鲜的 status 快照继续读；文案第一句就说清不是工具失败。
			return textResult(
				`status refused: call #${poll.calls} in a row with no other tool call in between — ${head}.\n` +
					`This is not a tool failure — stop calling subagent_ops(status).\n${NO_POLL_TEXT}.`,
				true,
			);
		}
		if (unchanged) {
			const since = now - poll.at;
			poll.at = now;
			return textResult(
				`No change since last status ${formatElapsed(since)} ago — ${head}; the next status call will be refused.\n${NO_POLL_TEXT}.`,
			);
		}
		poll.sig = sig;
		poll.at = now;
		// 新派发的排前面；超过上限只列最近的 STATUS_ROWS 条，更老的从这张清单里退场
		const shown = ctx.order.slice(-STATUS_ROWS).toReversed();
		const rows = shown.map((id) => {
			const rt = ctx.tasks.get(id);
			if (!rt) return id;
			const elapsed = rt.startedAt > 0 ? formatElapsed((rt.endedAt ?? Date.now()) - rt.startedAt) : "-";
			const tail = rt.currentTool ? ` · ${rt.currentTool}` : "";
			const reason = statusReasonSpan(rt.meta.reason);
			const q = rt.meta.pending;
			let qText = "";
			if (q) qText = q.question.length > 60 ? `${q.question.slice(0, 60)}…` : q.question;
			const asking = q ? ` · awaiting answer #${q.n}: ${qText}` : "";
			const wrapUp = rt.meta.softAt ? " · wrap-up requested" : "";
			// 交付状态与运行时状态是两件事：done 是“交卷了”，blocked 是“卷子上写着缺件”。
			// 不带这一格，唯一能巡检的那一面就看不出两者差别（实机 t2-c939 就这样被读成“已经交齐”）。
			const delivery = deliveryFlagOf(rt.dir);
			const report = delivery ? ` · report: ${delivery}` : "";
			const trace = deliveryTraceLabel(rt.meta);
			return `${id} · ${rt.meta.spec.agent} · ${stateLabel(rt.meta.state)}${report}${trace} · ${elapsed}${ctx.budgetSpan(rt)} · ${formatTokens(rt.outTokens)} out${tail}${reason}${asking}${wrapUp}`;
		});
		const hidden = ctx.order.length - shown.length;
		// 退场不等于丢失：这些任务还在，能按 id 续跑或丢弃，所以这行要说清去哪找
		const footer = hidden > 0 ? [`+${hidden} older task(s) not listed — still reachable by id via subagent_ops(op:"resume") / subagent_ops(op:"drop")`] : [];
		// 第 2 次连续 status 即使赶上状态变化也先预告：下一次不换别的工具调用就会被拒
		const warning = poll.calls === STATUS_POLL_LIMIT - 1 ? ["", "status call 2 in a row with no other tool call — the next one will be refused."] : [];
		return textResult([head, ...rows, ...footer, ...warning].join("\n"));
	}

	/**
	 * 掐停的收尾（subagent_ops 的 interrupt / resume 支 的内联掐停共用这一份账本，不另外写一套）：
	 * 排队中的直接出队，跑着的走 finish 的终止路径。`wait` 必须等 finalize 走完才能重派——
	 * 同一 taskId 的旧句柄还在表里、running 槽位也还占着，赶在收尾前起新进程会跟它抢同一个句柄键和槽位。
	 * `silent`：只落账不投回执（内联掐停马上重派，中间那条 abort 回执只是噪音）。
	 * `deliver:false`：正常走完导出/提交/产物，但不注入异步回执——interrupt 的同步回执替代它。
	 */
	async function stopTask(rt: TaskRuntime, opts: { wait?: boolean; silent?: boolean; deliver?: boolean } = {}): Promise<string> {
		const taskId = rt.meta.taskId;
		const queuedAt = ctx.queue.indexOf(taskId);
		if (queuedAt >= 0) {
			ctx.queue.splice(queuedAt, 1);
			rt.closing = true;
			rt.meta.state = "aborted";
			rt.meta.reason = stopReason("queued");
			rt.meta.endedAt = new Date().toISOString();
			rt.meta.delivered = true; // 终态已投递（cancel 回执就是它），重启时 recover 不再补投 re-delivered
			ctx.signalSettled(rt); // 排队中被取消也是一条落终态的路，不走 finish
			ctx.persist(rt);
			return `${taskId} removed from the queue — it never started`;
		}
		const reason = stopReason("running");
		rt.meta.reason = reason;
		const base = `${taskId} stopped, not failed — resumable with subagent_ops(op:"resume")`;
		if (opts.silent) {
			const done = ctx.finish(rt, "aborted", reason, { silent: true });
			if (opts.wait) await done;
			return base;
		}
		// deliver:false 的同步回执就是这次投递：先记上，重启后 recover 不再补投一条 aborted
		if (opts.deliver === false) rt.meta.delivered = true;
		const done = ctx.finish(rt, "aborted", reason, { deliver: opts.deliver !== false });
		// 收尾可能已经在飞（finish 因 closing 提前返回）：等它落账，别把半成品回执递给调用方
		if (opts.wait) await (ctx.finalizing.get(taskId) ?? done);
		return opts.wait ? `${base}\n${stopArtifactLines({ dir: rt.dir, branch: rt.meta.branch }).join("\n")}` : base;
	}

	/** subagent_ops 的 interrupt 支（原 subagent_interrupt）：只认本进程任务表 */
	async function opInterrupt(rawId: string) {
		const known = knownTaskIds();
		const taskId = opTaskId(rawId, known);
		const rt = ctx.tasks.get(taskId);
		if (!rt) {
			return textResult(noTaskText(taskId, known), true);
		}
		if (TERMINAL_STATES.has(rt.meta.state)) {
			return textResult(`${taskId} is already ${stateLabel(rt.meta.state)}`);
		}
		return textResult(await stopTask(rt, { wait: true, deliver: false }));
	}

	/** taskId → 上次找到的目录（index 扫根的结果缓存；命中先确认 meta 仍可读，任务被删/搬家时自动失效重扫） */
	const taskDirCache = new Map<string, string>();
	function locateTask(taskId: string): { rt?: TaskRuntime; meta: TaskMeta; dir: string } | undefined {
		const rt = ctx.tasks.get(taskId);
		if (rt) return { rt, meta: rt.meta, dir: rt.dir };
		const cachedDir = taskDirCache.get(taskId);
		if (cachedDir !== undefined) {
			const cachedMeta = readMeta(taskPaths(cachedDir));
			if (cachedMeta) return { meta: cachedMeta, dir: cachedDir };
			taskDirCache.delete(taskId);
		}
		const current = ctx.scope();
		if (!current) return undefined;
		// 落盘任务的目录可能不在会话根，而在「被派活仓库」的 git 目录下（index.json 的 root 字段，或产物账本指出的根）；
		// 逐根找，第一个能读到 meta.json 的就是它（旧数据无 root → 退回该根自己）
		for (const root of ctx.rootsOf(current)) {
			const entry = readIndex(root).find((e) => e.taskId === taskId);
			const dir = taskDirFor(entry?.root, root, taskId);
			const meta = readMeta(taskPaths(dir));
			if (meta) {
				taskDirCache.set(taskId, dir);
				return { meta, dir };
			}
		}
		return undefined;
	}

	/** 本会话已知的 taskId：本进程账本优先，补上落盘 index（重启后仍有据可查） */
	function knownTaskIds(): string[] {
		const ids = new Set(ctx.order);
		const current = ctx.scope();
		if (!current) return [...ids];
		// 只存在目录里的旧账（重启后、或测试直接摆的目录）也要能点名：index 不是唯一事实源；
		// 所有可能的根一起扫（会话根 + index 记的 root + 产物账本登记的根）
		for (const root of ctx.rootsOf(current)) {
			for (const entry of readIndex(root)) ids.add(entry.taskId);
			try {
				for (const name of readdirSync(join(root, "tasks"))) ids.add(name);
			} catch {
				// 该根没有 tasks 目录：没派过任务
			}
		}
		return [...ids];
	}

	/** 调用方写的 id → 真实 id：唯一近似照收（`2-c939` → `t2-c939`）；解析不出就原样交回，
	 *  由 locateTask / tasks 表裁决——落盘任务可能既不在账本也不在 index，不能在这里提前判死。
	 *  known 可由调用方预先算一次传入（同一 handler 里 opTaskId/noTaskText 共用，免重复扫根）。 */
	function opTaskId(raw: string, known: string[] = knownTaskIds()): string {
		return resolveTaskId(raw, known).id ?? raw.trim();
	}

	/**
	 * 找不到任务时的回执：解析得出来的名字直接点名，多命中列候选，全不中列本会话现有 id。
	 * `No task 2-c939` 这种回执让调用方只能猜（实机就这样绕去手接 git apply），所以这里必须能照着改。
	 */
	function noTaskText(input: string, known: string[] = knownTaskIds()): string {
		const { id, candidates } = resolveTaskId(input, known);
		// 名字本身是账本里的，但它的任务目录没了（回收链整删过）：不说“你是不是想找它”，直接说事实
		const listedButGone = known.includes(input.trim()) || (id !== undefined && known.includes(id));
		if (listedButGone) {
			return `${id ?? input.trim()} is listed in this session's index but its task dir is gone (pruned) — nothing left to act on`;
		}
		if (id) return `No task ${input} — did you mean ${id}?`;
		if (candidates.length > 1) return `No task ${input} — several tasks match: ${candidates.join(", ")}; pass the full id`;
		if (known.length === 0) return `No task ${input} — this session has no subagent tasks`;
		const listed = known.slice(0, 8).join(", ");
		return `No task ${input} — this session's tasks: ${listed}${known.length > 8 ? `, … (${known.length} total)` : ""}`;
	}

	/** 交付状态（report.json 的 status / verdict）：只拎出「没交齐」的两种，done/approve 是常态不占字 */
	function deliveryFlagOf(dir: string): "blocked" | "request_changes" | undefined {
		const report = readJsonFile<Record<string, unknown>>(taskPaths(dir).reportJson);
		const raw = typeof report?.status === "string" ? report.status : report?.verdict;
		return raw === "blocked" || raw === "request_changes" ? raw : undefined;
	}

	return { opStatus, resetPollGuard, stopTask, opInterrupt, locateTask, knownTaskIds, opTaskId, noTaskText, deliveryFlagOf };
}

export type StatusOps = ReturnType<typeof createStatusOps>;
