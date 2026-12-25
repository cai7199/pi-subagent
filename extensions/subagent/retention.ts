/**
 * 任务 runtime 的内存保留策略（纯函数，不碰盘）。
 *
 * 终态且回执已投递的老任务按 order 从旧到新淘汰；任务目录、meta.json 与 index 行仍在盘上，
 * subagent_ops(resume/drop) 和按 id 查询仍从盘上找回。活跃、未投递、收尾中、注入中、
 * resume 接手中的任务永不淘汰。
 */

import { TERMINAL_STATES, type TaskMeta } from "./types.ts";

/** 内存里最多保留多少条任务 runtime（含活跃与最近终态）。 */
export const MAX_RETAINED_TASKS = 128;

export interface RetainableTask {
	meta: Pick<TaskMeta, "state" | "delivered">;
}

/** 选出超上限时该从内存淘汰的终态任务 id（新→旧在 order 尾部，从头部挑最老的可淘汰项）。 */
export function pickEvictableTaskIds(
	order: readonly string[],
	tasks: ReadonlyMap<string, RetainableTask>,
	opts: { maxRetained?: number; protectedIds?: ReadonlySet<string> } = {},
): string[] {
	const maxRetained = Math.max(0, opts.maxRetained ?? MAX_RETAINED_TASKS);
	let excess = order.length - maxRetained;
	if (excess <= 0) return [];
	const out: string[] = [];
	for (const id of order) {
		if (excess <= 0) break;
		const rt = tasks.get(id);
		if (!rt || !TERMINAL_STATES.has(rt.meta.state) || rt.meta.delivered !== true) continue;
		if (opts.protectedIds?.has(id)) continue;
		out.push(id);
		excess -= 1;
	}
	return out;
}
