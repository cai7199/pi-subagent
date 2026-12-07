/**
 * 状态巡检与任务寻址：`subagent_ops` 的 status / interrupt 以及共用的 id 解析。
 *
 * 只通过 `SubagentContext` 触碰扩展状态，便于从 `index.ts` 的闭包里搬出。
 */

import { readdirSync } from "node:fs";
import { join } from "node:path";
import { stopReason } from "./contract.ts";
import type { SubagentContext } from "./context.ts";
import { formatTokens, stateLabel } from "./inject.ts";
import { readIndex, readJson as readJsonFile, readMeta, resolveTaskId, taskDirFor, taskPaths } from "./state.ts";
import { formatElapsed, statusReasonSpan, stopArtifactLines, textResult } from "./task-utils.ts";
import { TERMINAL_STATES, type TaskMeta, type TaskRuntime } from "./types.ts";
import { STATUS_ROWS } from "./contract.ts";

export function createStatusOps(ctx: SubagentContext) {
	async function opStatus() {
		if (ctx.order.length === 0) {
			return textResult("No subagent tasks.");
		}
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
			return `${id} · ${rt.meta.spec.agent} · ${stateLabel(rt.meta.state)}${report} · ${elapsed}${ctx.budgetSpan(rt)} · ${formatTokens(rt.outTokens)} out${tail}${reason}${asking}${wrapUp}`;
		});
		const head = ctx.queue.length > 0 ? `running ${ctx.running()}, queued ${ctx.queue.length}` : `running ${ctx.running()}`;
		const hidden = ctx.order.length - shown.length;
		// 退场不等于丢失：这些任务还在，能按 id 续跑或丢弃，所以这行要说清去哪找
		const footer = hidden > 0 ? [`+${hidden} older task(s) not listed — still reachable by id via subagent_ops(op:"resume") / subagent_ops(op:"drop")`] : [];
		return textResult([head, ...rows, ...footer].join("\n"));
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
		const taskId = opTaskId(rawId);
		const rt = ctx.tasks.get(taskId);
		if (!rt) {
			return textResult(noTaskText(taskId), true);
		}
		if (TERMINAL_STATES.has(rt.meta.state)) {
			return textResult(`${taskId} is already ${stateLabel(rt.meta.state)}`);
		}
		return textResult(await stopTask(rt, { wait: true, deliver: false }));
	}

	function locateTask(taskId: string): { rt?: TaskRuntime; meta: TaskMeta; dir: string } | undefined {
		const rt = ctx.tasks.get(taskId);
		if (rt) return { rt, meta: rt.meta, dir: rt.dir };
		const current = ctx.scope();
		if (!current) return undefined;
		// 落盘任务的目录可能不在会话根，而在「被派活仓库」的 git 目录下（index.json 的 root 字段，或产物账本指出的根）；
		// 逐根找，第一个能读到 meta.json 的就是它（旧数据无 root → 退回该根自己）
		for (const root of ctx.rootsOf(current)) {
			const entry = readIndex(root).find((e) => e.taskId === taskId);
			const dir = taskDirFor(entry?.root, root, taskId);
			const meta = readMeta(taskPaths(dir));
			if (meta) return { meta, dir };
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
	 *  由 locateTask / tasks 表裁决——落盘任务可能既不在账本也不在 index，不能在这里提前判死 */
	function opTaskId(raw: string): string {
		return resolveTaskId(raw, knownTaskIds()).id ?? raw.trim();
	}

	/**
	 * 找不到任务时的回执：解析得出来的名字直接点名，多命中列候选，全不中列本会话现有 id。
	 * `No task 2-c939` 这种回执让调用方只能猜（实机就这样绕去手接 git apply），所以这里必须能照着改。
	 */
	function noTaskText(input: string): string {
		const known = knownTaskIds();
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

	return { opStatus, stopTask, opInterrupt, locateTask, knownTaskIds, opTaskId, noTaskText, deliveryFlagOf };
}

export type StatusOps = ReturnType<typeof createStatusOps>;
