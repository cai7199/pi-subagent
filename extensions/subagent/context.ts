/**
 * subagent 扩展的共享上下文：从 `index.ts` 的闭包状态里抽出的显式契约。
 *
 * 逐步扩大：先给已搬出的模块用，后续 lifecycle/ops/dispatch 搬走时继续补字段。
 */

import type { TaskRuntime, TaskState } from "./types.ts";

/** 会话根与派生路径；由 `ensureScope` 计算，生命周期内稳定。 */
export interface SessionScope {
	/** `<cwd>/.git/subagents`，找不到 git 时用 `<agentsDir 的上级>/subagents`（如 local/subagents） */
	base: string;
	/** `<base>/<parentSid>`。惰性建：session_start 只算路径不 mkdir，首次派发落盘（ensureDir(taskRootOf(...)) + writeJson 自愈） */
	root: string;
	parentSid: string;
	legacyRoot?: string;
	sessionFile: string | null;
}

/**
 * 已搬出的模块通过这个接口读写扩展状态。
 * 函数型成员一律在调用时取当前值（箭头/lazy），避免与 `const` 初始化顺序耦合。
 */
export interface SubagentContext {
	tasks: Map<string, TaskRuntime>;
	order: string[];
	queue: string[];
	running(): number;
	finalizing: Map<string, Promise<void>>;
	scope(): SessionScope | undefined;
	/** 会话根扇出（indexRoots + legacyRoot） */
	rootsOf(scope: SessionScope): string[];
	persist(rt: TaskRuntime): void;
	finish(
		rt: TaskRuntime,
		state: TaskState,
		reason?: string,
		opts?: { silent?: boolean; deliver?: boolean },
	): Promise<void>;
	signalSettled(rt: TaskRuntime): void;
	budgetSpan(rt: TaskRuntime): string;
}
