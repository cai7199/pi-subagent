/**
 * F2 浮层 / /subagents 的列表数据与打开逻辑。
 *
 * 只读任务表与任务目录，写操作（通知、开浮层）走 ctx；
 * `rev` 由工厂的 watchRev 提供，浮层据此判断是否需要重绘。
 */
import { join } from "node:path";
import type { ExtensionContext } from "../lib/host.ts";
import { INJECT_TAIL_LINES } from "./subagent-panel.ts";
import { readTailLines } from "./tail-read.ts";
import { pendingDeliveryOf, pendingDeliveryToolLabel, TERMINAL_STATES, type TaskRuntime } from "./types.ts";
import { WatchOverlay, panelWidth, type WatchSource, type WatchTask } from "./watch.ts";
import type { StatusOps } from "./status-ops.ts";

export interface WatchHost {
	tasks: Map<string, TaskRuntime>;
	order: string[];
	statusOps: Pick<StatusOps, "locateTask">;
	rev: () => number;
	/** 任务模型（provider/id）的上下文窗口 token：查不到/未配置给 undefined，占用列不渲染 */
	contextWindowOf?: (model: string | undefined) => number | undefined;
}

export function createWatchOps(host: WatchHost) {
	/**
	 * 列表数据：正在跑的任务，以及终态但回执仍在等父代理消费/投递重试的任务。
	 * 已结束且回执已消费的不再占列表——浮层是“现在在干什么”的窗口，历史结果看报告或 output.md。
	 */
	function watchTasks(): WatchTask[] {
		const live: WatchTask[] = [];
		const now = Date.now();
		for (const id of host.order) {
			const rt = host.tasks.get(id);
			if (!rt) continue;
			const terminal = TERMINAL_STATES.has(rt.meta.state);
			const delivery = pendingDeliveryOf(rt.meta);
			if (terminal && !delivery) continue;
			live.push({
				taskId: rt.meta.taskId,
				agent: rt.meta.spec.agent,
				state: rt.meta.state,
				model: rt.meta.model,
				effort: rt.meta.thinking,
				// 与 subagent_ops(status) 同一 startedAt > 0 守卫：坏 meta（startedAt=0）时 elapsed 记 0，防 now-0 出几十亿秒
				elapsedMs: rt.startedAt > 0 ? (rt.endedAt ?? now) - rt.startedAt : 0,
				tool: terminal ? pendingDeliveryToolLabel(rt.meta, delivery === "retry" ? "retry" : "awaiting") : (rt.currentToolDetail ?? rt.currentTool),
				asking: rt.meta.pending?.question,
				isolation: rt.meta.isolation,
				// 占用列数据：ctxTokens 每 ~500ms 随 tick 刷新；窗口查不到（旧 meta / 注册表没有）
				// 时给 undefined，watch.ts 整列不渲染，不画 `?/0K`
				ctxTokens: rt.ctxTokens,
				contextWindow: host.contextWindowOf?.(rt.meta.model),
			});
		}
		return live;
	}

	const watchSource: WatchSource = {
		tasks: watchTasks,
		transcript: (taskId) => {
			const rt = host.tasks.get(taskId);
			if (rt && rt.transcript.length > 0) return rt.transcript;
			// 重启恢复的任务没有内存转录，退回 output.md
			const found = host.statusOps.locateTask(taskId);
			if (!found) return [];
			// 恢复型任务的 output.md 会随长跑长到 MB 级：只读尾部字节（口径同 tailOfFile 的 tailLines）
			const tail = readTailLines(join(found.dir, "output.md"), INJECT_TAIL_LINES);
			if (!tail) return [];
			return tail.truncated ? ["…", ...tail.lines] : tail.lines;
		},
		brief: (taskId) => {
			// 任务书：发出去的原文就是 spec.prompt，不截断
			const live = host.tasks.get(taskId)?.meta.spec.prompt;
			if (typeof live === "string" && live.trim().length > 0) return live.split(/\r?\n/);
			// 重启恢复的任务：回读 meta.json
			const saved = host.statusOps.locateTask(taskId)?.meta?.spec?.prompt;
			return typeof saved === "string" && saved.trim().length > 0 ? saved.split(/\r?\n/) : [];
		},
		rev: () => host.rev(),
	};

	/** 浮层开没开：重复按 F2 会叠出多层，每层 400ms 定时器——画面重复又卡，还关不干净 */
	let watchOpen = false;

	/** 文本/ACP 模式没有浮层，退化为一条列表通知 */
	async function openWatch(ctx: ExtensionContext): Promise<void> {
		const rows = watchTasks();
		// 空浮层没有任何信息，只会让人以为按键失灵：没有子代理就直说，不铺面板。
		if (rows.length === 0) {
			ctx.ui.notify?.("No subagents yet", "info");
			return;
		}
		if (ctx.mode !== "tui") {
			ctx.ui?.notify?.(rows.map((t) => `${t.taskId} ${t.agent} ${t.state} ${t.tool ?? ""}`.trimEnd()).join("\n"), "info");
			return;
		}
		if (watchOpen) return;
		watchOpen = true;
		try {
			// 尺寸交给 pi 定：width/maxHeight 固定后，覆盖层高度不再随我们返回的行数变化，
			// 切换列表/详情也不会因为高度跳变留残影。
			// 宽度必须自己算好再交给 pi：pi 按 overlayOptions.width 摆面板与底板，
			// 按 render(width) 要内容；之前给 "84%" 而 render 里又夹到 94 列，
			// 结果面板比边框宽一截，看上去就是「框在左、黑底伸到右边」。
			const cols = process.stdout.columns ?? 120;
			const width = panelWidth(cols);
			await ctx.ui.custom<void>(
				(tui, theme, _keybindings, done) => new WatchOverlay(tui, theme, watchSource, done),
				{
					overlay: true,
					overlayOptions: { width, maxHeight: "95%", anchor: "center" },
				},
			);
		} finally {
			watchOpen = false;
		}
	}

	return { watchTasks, openWatch };
}
