/**
 * bus.ts — 跨包信号的类型化信道表。底层是官方的 `pi.events`，不是自造框架。
 *
 * `pi.events` 是公开 API：`types.d.ts:1459` 的 `events: EventBus`，`event-bus.d.ts` 定义
 * `emit(channel, data)` 与 `on(channel, handler) => 解绑函数`。它按**进程**走，所以 13 个入口
 * 或单入口装载都成立——loader 的 `moduleCache:false` 只让模块实例各有一份，不影响这条总线。
 *
 * 这里只做两件事：给信道加类型、对旧宿主容错。**不改协议、不改信道名**（`subagent_busy` 是
 * 既有的跨包契约，改动要同时动测试与 `lib/README.md`）。
 *
 * 什么不该进这里：带初值/需要重放的状态（状态行、提示词规则）、跨进程的账本与心跳文件。
 * 那些留在各自实现里，只在本目录 README 的「跨包协议」表登记。
 */

import type { ExtensionAPI } from "./host.ts";

/** 信道 → 载荷。新增信道先想清楚是不是真的只是「即时通知」。 */
export interface Channels {
	/** subagent 正在跑的任务数；todo 据此推迟 settle 提醒（0 表示都停了）。 */
	subagent_busy: { running: number };
}

/** 宿主 EventBus 的最小形状：旧版本宿主可能连 `events` 都没有，所以成员全是可选的。 */
type RawBus = {
	emit?: (channel: string, data?: unknown) => void;
	on?: (channel: string, handler: (data: unknown) => void) => (() => void) | void;
};

function rawBus(pi: ExtensionAPI): RawBus | undefined {
	return (pi as unknown as { events?: RawBus }).events;
}

/** 广播。总线故障不参与业务正确性：信号只影响别的扩展的提醒时机，不该弄坏发送方。 */
export function emitChannel<K extends keyof Channels>(pi: ExtensionAPI, channel: K, payload: Channels[K]): void {
	try {
		rawBus(pi)?.emit?.(channel, payload);
	} catch {
		/* 宿主没有事件总线时忽略 */
	}
}

/** 订阅。返回解绑函数（宿主没提供时给个空函数，调用方不必判空）。 */
export function onChannel<K extends keyof Channels>(
	pi: ExtensionAPI,
	channel: K,
	handler: (payload: Channels[K]) => void,
): () => void {
	try {
		const off = rawBus(pi)?.on?.(channel, (data) => handler(data as Channels[K]));
		return typeof off === "function" ? off : () => {};
	} catch {
		return () => {};
	}
}
