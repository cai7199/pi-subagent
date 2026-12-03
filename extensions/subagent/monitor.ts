/**
 * nudge 监视器：一轮结束却没交报告怎么办。
 *
 * 纯决策函数，不碰进程、不读盘——可单测。
 */

import type { TaskState } from "./types.ts";

/** 每个 task 的催缴预算（跨 attempt 累计，记在 `meta.nudges`） */
import { NUDGE_PROMPT, REVIVE_PROMPT, SOFT_NUDGE_PROMPT, settleFailedText } from "./contract.ts";

export const MAX_NUDGES = 2;

/** 软墙钟：跑到 timeout 的这个比例、仍未交报告 → 提前催一次收尾，而不是等到硬超时清零 */
export const SOFT_NUDGE_RATIO = 0.5;

// 三句催缴文案住在 `contract.ts` §8；这里转出去只为让旧测试继续可读，S7 把测试改成直接从
// contract 取后，本行删掉。
export { NUDGE_PROMPT, REVIVE_PROMPT, SOFT_NUDGE_PROMPT };

export type SettleAction = "none" | "nudge" | "fail";

export interface SettleInput {
	state: TaskState;
	/** 本 attempt 内是否已有验收通过、落盘的报告 */
	sawReport: boolean;
	/** 已催缴次数 */
	nudges: number;
	/** 已开始收尾（含抢跑）时不重复决策 */
	closing?: boolean;
}

export interface SettleDecision {
	action: SettleAction;
	reason?: string;
}

/**
 * 一轮 settle 之后该干什么：
 * - 交过报告 / 正在等答复 / 已在收尾 → 什么都不做
 * - 催缴预算未尽 → 再催一次
 * - 预算用尽 → 判失败（带 stdout 尾部注入）
 */
export function decideSettle(input: SettleInput): SettleDecision {
	if (input.closing) return { action: "none" };
	if (input.sawReport) return { action: "none" };
	if (input.state === "asking") return { action: "none" };
	if (input.nudges < MAX_NUDGES) return { action: "nudge" };
	// final 可催交但不得降级回运行态；催交耗尽后由独立收尾窗口判超时。
	if (input.state === "final") return { action: "none" };
	return { action: "fail", reason: settleFailedText(MAX_NUDGES) };
}

/** 催缴注入的固定一句话（供测试引用同一份字面量） */
export function nudgePrompt(): string {
	return NUDGE_PROMPT;
}

/** 连续「无工具调用且未交 report」回合的上限：到点进收尾期（enterFinal），不再 NUDGE_PROMPT */
export const MAX_EMPTY_TURNS = 2;

export type EmptyTurnAction = "none" | "enter-final";

export interface EmptyTurnInput {
	/** 连续空回合计数（内存态，重启清零） */
	emptyTurns: number;
	/** 本回合出现过工具调用（有 → 计数清零） */
	hadToolCall: boolean;
	/** 本回合以上游报错结束：不计数也不清零（计数原样保持） */
	hadError?: boolean;
	/** 已交过验收通过的 report */
	sawReport: boolean;
	/** 正在等答复 / 已在收尾期：有自己的节奏，空回合不计入 */
	state: TaskState;
	/** 已在收尾 / 终态 */
	closing?: boolean;
}

export interface EmptyTurnDecision {
	action: EmptyTurnAction;
	/** 更新后的连续空回合计数 */
	emptyTurns: number;
}

/**
 * settle 时「无工具调用且未交 report」的回合怎么办（t6-d537 实测：12 个只有 thinking 的回合
 * 烧掉 ~580s 后撞超时、零交付）：
 * - 交过 report / 等答复（asking）/ 已在收尾（final）/ 已终态（closing） → 不计入、不触发，计数保持
 * - 本回合有工具调用 → 不是「空回合」，计数清零，照旧节奏走（decideSettle 继续管 nudge/fail）
 * - 其余累加；到 MAX_EMPTY_TURNS → enter-final（settled 分支改调 enterFinal）
 */
export function decideEmptyTurns(input: EmptyTurnInput): EmptyTurnDecision {
	if (input.closing || input.sawReport || input.state === "asking" || input.state === "final") {
		return { action: "none", emptyTurns: input.emptyTurns };
	}
	// 上游报错结束的本回合既不是「空回合」也不是「动过手」：计数不累加也不清零（父侧的墙钟已按报错暂停）
	if (input.hadError) return { action: "none", emptyTurns: input.emptyTurns };
	if (input.hadToolCall) return { action: "none", emptyTurns: 0 };
	const next = input.emptyTurns + 1;
	if (next >= MAX_EMPTY_TURNS) return { action: "enter-final", emptyTurns: next };
	return { action: "none", emptyTurns: next };
}

export interface SoftNudgeInput {
	elapsedMs: number;
	timeoutMs: number;
	/** 本 attempt 内是否已交过 `report` */
	sawReport: boolean;
	/** 已在收尾 / 终态 */
	closing?: boolean;
	/** 本轮是否已软催过（只催一次） */
	softNudged?: boolean;
	/** 触发比例（agent md 的 `soft-nudge`）；缺省用 SOFT_NUDGE_RATIO */
	ratio?: number;
}

/** 软墙钟只催一次，不占 `meta.nudges`（那是 settle 后催缴的预算） */
export function decideSoftNudge(input: SoftNudgeInput): boolean {
	if (input.closing || input.sawReport || input.softNudged) return false;
	if (!(input.timeoutMs > 0)) return false;
	const ratio = input.ratio ?? SOFT_NUDGE_RATIO;
	if (!(ratio > 0 && ratio < 1)) return false;
	return input.elapsedMs >= input.timeoutMs * ratio;
}

/**
 * 软墙钟的截止点计算（纯函数，显式入参不读 Date.now，单测直接打表）：
 * 绝对截止 = 起点 + 预算 + 累计的上游重试暂停。硬定时器（budget = timeout）与
 * 软催点（budget = timeout × ratio）共用同一个锚，父侧 auto_retry 暂停期间两者一起后移。
 */
export function deadlineAt(startedAt: number, timeoutMs: number, pausedMs: number): number {
	return startedAt + timeoutMs + pausedMs;
}

/** 自任务起点以来的净耗时（ms，已扣除累计的上游重试暂停）；供软墙钟判据 elapsed >= timeout×ratio */
export function elapsedOf(startedAt: number, pausedMs: number, now: number): number {
	return now - startedAt - pausedMs;
}

export function softNudgePrompt(): string {
	return SOFT_NUDGE_PROMPT;
}

export function revivePrompt(): string {
	return REVIVE_PROMPT;
}
