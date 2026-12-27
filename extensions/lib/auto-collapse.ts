/**
 * auto-collapse.ts — 面板首屏短暂展开，到点自动收回
 *
 * todo 与 subagent 的常驻 widget 共用这套节奏：面板刚上屏（新建清单 / 新一批任务）先展开，
 * 让用户一眼看清这一轮要做什么，过了默认 5 秒收成一行，把屏幕还回去。
 * 用户手动切换过就不再自动收（调用方在按键路径上 cancel），用户意图优先。
 *
 * 计时器 unref：不让一个装饰性的收起拖住进程退出。
 */

import { readEnvInt } from "./env.ts";

export const DEFAULT_AUTO_COLLAPSE_MS = 5000;

/**
 * 展开后多久自动收起。默认 5 秒；`PI_WIDGET_AUTOCOLLAPSE_MS` 可覆盖，
 * 设成 0（或负数）表示关闭自动展开，面板仍按折叠态上屏；整数读法委托 lib/env.ts 的 `readEnvInt`
 *（与 todo.ts 的 foldDoneMs 共用同一份约定）。
 */
export function autoCollapseMs(env: Record<string, string | undefined> = process.env): number {
	return readEnvInt(env, "PI_WIDGET_AUTOCOLLAPSE_MS", DEFAULT_AUTO_COLLAPSE_MS);
}

export interface AutoCollapse {
	/** 开始保底计时；返回 false 表示已关闭（调用方别切到展开态）。重复调用会重置计时。 */
	start(): boolean;
	/** 取消尚未触发的收起（用户手动切换、面板被摘掉、会话重建时调用）。 */
	cancel(): void;
	/** 是否还在等收起。 */
	readonly pending: boolean;
}

/** 只做计时，不碰 UI：到点调 onCollapse，由调用方改状态并重画。 */
export function createAutoCollapse(delayMs: number, onCollapse: () => void): AutoCollapse {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const cancel = (): void => {
		if (timer === undefined) return;
		clearTimeout(timer);
		timer = undefined;
	};
	return {
		start(): boolean {
			if (!(delayMs > 0)) return false;
			cancel();
			timer = setTimeout(() => {
				timer = undefined;
				onCollapse();
			}, delayMs);
			(timer as unknown as { unref?: () => void }).unref?.();
			return true;
		},
		cancel,
		get pending(): boolean {
			return timer !== undefined;
		},
	};
}
