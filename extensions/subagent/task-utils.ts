/**
 * subagent 的小型纯函数：限流值、状态行、回执判断、产物行、耗时格式。
 *
 * 不持有扩展状态；需要 runtime/meta 的只读字段，便于直接单测。
 */

import { statSync } from "node:fs";
import { resolveAgentSpec } from "./agents.ts";
import { taskPaths } from "./state.ts";
import type { AgentSpec, TaskMeta, TaskRuntime } from "./types.ts";

export function clampRunning(raw: string | undefined): number {
	const n = Number.parseInt(raw ?? "", 10);
	if (!Number.isFinite(n) || n < 1) return 6;
	return Math.min(n, 8);
}

/** 子进程 stderr 里已知的无害噪音 */
const NOISE_STDERR = /^Warning: No project session found with id /;

/** 供测试：该行 stderr 是否应当丢弃 */
export function isNoiseStderr(text: string): boolean {
	return NOISE_STDERR.test(text);
}

export type SubagentStructured = {
	ok: boolean;
	text: string;
	taskIds: string[];
	runId: string;
	accepted: string[];
	rejected: string[];
};

/** 工具返回：`details` 是 `AgentToolResult` 的必填字段（没人渲染细节，留 undefined 而非省略） */
export function textResult(
	text: string,
	isError = false,
	extra: Omit<Partial<SubagentStructured>, "ok" | "text"> = {},
): { content: Array<{ type: "text"; text: string }>; isError: boolean; details: undefined; structuredContent: SubagentStructured } {
	const structuredContent: SubagentStructured = {
		ok: !isError,
		text,
		taskIds: extra.taskIds ?? [],
		runId: extra.runId ?? "",
		accepted: extra.accepted ?? [],
		rejected: extra.rejected ?? [],
	};
	return { content: [{ type: "text" as const, text }], isError, details: undefined, structuredContent };
}

/**
 * 收尾期宽限时长（毫秒）：worker 120s（要写 summary + tests），其余（explorer / reviewer 等）90s（要写 summary + evidence / findings）。
 * 纯函数、按 agent 名分支，便于单测；enterFinal 用它挂兜底 timer。
 */
export function finalGraceMs(agent: string): number {
	return agent === "worker" ? 120_000 : 90_000;
}

/** 收尾窗口允许重置的上限：report 被拒（validateReport isError）给一次完整窗口重发，防反复拉扯 */
export const MAX_FINAL_RESETS = 1;

/** 是否还能再重置一次收尾窗口（纯函数，单测直接打表）；重发配额记在 meta.finalResets 上 */
export function canResetFinal(meta: TaskMeta): boolean {
	return (meta.finalResets ?? 0) < MAX_FINAL_RESETS;
}

/**
 * 收尾回执是否仍属于当前这一轮：`subagent_ops(op:"resume")` 会就地复活同一个 rt（attempt+1、reason 清空），
 * 旧一轮的 finalize 若还在飞，渲染出来就是「aborted + 新 attempt + reason=unknown」的假回执
 * （t1-013a 实测：主代理据此以为新一轮也被中断，用户只好再问「它现在还在跑」）。
 * 已经换代的一律不投；resume 的返回值已经把「停了又续上」说清。
 * `resuming`：主代理把 interrupt 与 resume 塞进同一个 codemode 脚本并发跑时，interrupt 那条 finalize
 * 赶在换代前投递，attempt 还没变 —— 这一类同样作废，否则前台把 aborted 当成「续跑的这轮也停了」。
 */
export function finishInjectionIsCurrent(currentAttempt: number, attemptAtFinish: number, resuming = false): boolean {
	return !resuming && currentAttempt === attemptAtFinish;
}

/**
 * 取任务本次该用的 agent 定义：派发时冻结的快照优先（排队期间名册/md 变了也不影响已接受的任务）；
 * 没有快照（recover/resume 新建的 runtime）再按当前名册解析，解析不到就是 undefined，由调用方 fail。
 */
export function runtimeAgentSpec(
	rt: Pick<TaskRuntime, "agentSpec" | "meta">,
	specs: readonly AgentSpec[],
	dir: string,
): AgentSpec | undefined {
	return rt.agentSpec ?? resolveAgentSpec(rt.meta.spec.agent, specs, dir);
}

/** 状态行的 reason 长度上限：掐停的 reason 是一整句话（说清不是失败、还能续），行里只留开头 */
const STATUS_REASON_CHARS = 60;

/** 状态行的 reason 片段：掐停的 reason 是一整句话，行里只留开头（全句在回执里） */
export function statusReasonSpan(reason: string | undefined): string {
	if (!reason) return "";
	return ` · ${reason.length > STATUS_REASON_CHARS ? `${reason.slice(0, STATUS_REASON_CHARS)}…` : reason}`;
}

/** interrupt 同步回执的产物行：dir 必有；branch 看任务是否用 worktree；patch 只在补丁非空时出现 */
export function stopArtifactLines(input: { dir: string; branch?: string }): string[] {
	const lines = [`dir: ${input.dir}`];
	if (input.branch) lines.push(`branch: ${input.branch}`);
	try {
		const bytes = statSync(taskPaths(input.dir).patch).size;
		if (bytes > 0) lines.push(`patch: ${bytes} bytes`);
	} catch {
		/* 没有补丁就不出这行 */
	}
	return lines;
}

export function formatElapsed(ms: number): string {
	return `${(ms / 1000).toFixed(1)}s`;
}
