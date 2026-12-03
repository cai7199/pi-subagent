/**
 * subagent-fallback：崩溃自动重跑的纯函数。
 *
 * 定位：子进程异常退出（非超时、非取消、非正常收工）且本轮已有输出时，
 * 自动重启同一任务——第 1 次沿用原模型，第 2 次换成父会话模型；
 * 另收唤醒首句的拼装（同为「给子代理的一段字」的纯函数；基线文案已归 contract.ts §6）。
 * 这里只放判定与文案，进程管理留在 index.ts。
 */

/** 最多重跑次数：每轮都是全上下文重新 spawn，预算是有限的 */
export const MAX_FALLBACKS = 2;

/** 超时取消的退出码：硬超时路径用它收口，重跑判定要跳过 */
export const TIMEOUT_EXIT_CODE = 124;

export type FallbackMode = "same-model" | "parent-model";

export interface CrashRetryInput {
	/** 子进程退出码；null = 被信号杀 */
	exitCode: number | null;
	/** 同一 task 的第几次进程；只重跑第一次 */
	attempt?: number;
	/** 已重跑次数 */
	fallbacks?: number;
	/** 本轮是否已有输出（transcript 或 token）——没有输出说明进程没跑起来 */
	hasOutput: boolean;
	/** 子进程是否答过 get_state（通信正常） */
	ready: boolean;
}

/**
 * 该不该重跑：
 * - 只重跑 attempt 1（复活出来的进程不再自动重跑，防 loop）
 * - 预算内（< MAX_FALLBACKS）
 * - 通信正常且有输出（打不开进程的重跑只会再失败一次）
 * - 退出码非 0、非超时、非信号
 */
export function shouldRetryAfterCrash(input: CrashRetryInput): boolean {
	if (!input.ready) return false;
	if (!input.hasOutput) return false;
	if ((input.attempt ?? 1) > 1) return false;
	if ((input.fallbacks ?? 0) >= MAX_FALLBACKS) return false;
	const code = input.exitCode;
	if (code === null || code === 0 || code === TIMEOUT_EXIT_CODE) return false;
	return true;
}

/** 第 n 次重跑换哪个模型：1 → 原模型；2 → 父会话模型 */
export function fallbackModeOf(fallbacks: number): FallbackMode {
	return fallbacks >= 2 ? "parent-model" : "same-model";
}

/** stderr.log 里的分界行：一眼看出“这一段是重跑，退出码是多少” */
export function fallbackSeparatorLine(n: number, exitCode: number | null, mode: FallbackMode): string {
	const code = exitCode === null ? "?" : String(exitCode);
	const model = mode === "parent-model" ? "the parent model" : "the same model";
	return `--- fallback #${n}: exit=${code}, retrying with ${model} ---`;
}

/** 注入 <fallback> 段的每行记录：`#1 exit=7 → same model` */
export function fallbackNotes(exitCodes: readonly number[]): string[] {
	return exitCodes.map((code, i) => {
		const n = i + 1;
		const mode = fallbackModeOf(n);
		const model = mode === "parent-model" ? "parent model" : "same model";
		return `#${n} exit=${code} → ${model}`;
	});
}

/**
 * 模型回退的 UI 提示文案（index.ts 在 modelArg 最终确定后调用，用 notify 弹一行 warning；
 * 纯函数只出文案，不读 env——静音开关 SUBAGENT_QUIET_MODEL_FALLBACK 由调用方判）：
 * - forcedModelApplied：崩溃重跑已切父会话模型（文案带 fallback 序号）
 * - specFallback 有值：agent 声明的模型不可用、resolveModel 已回退父模型（文案用 reason）
 * - 两者都没有 → undefined（正常派发不提示）
 */
export interface ModelFallbackNoticeInput {
	/** agent 名 */
	agent: string;
	/** taskId */
	taskId: string;
	/** 实际生效的 modelArg（undefined = 拿不到具体值，不写进文案） */
	modelArg?: string;
	/** 当前重跑轮数（meta.fallbacks，0/1/2） */
	fallbacks: number;
	/** 本次 startCore 是否应用了崩溃重跑的父模型覆盖 */
	forcedModelApplied: boolean;
	/** resolveModel 返回的模型回退结构化字段（有值 ⇒ agent 声明模型不可用、已回退父模型） */
	specFallback?: { model: string; reason: string };
}

export function modelFallbackNotice(input: ModelFallbackNoticeInput): string | undefined {
	const head = `agent "${input.agent}" (${input.taskId})`;
	const model = input.modelArg === undefined ? "" : ` (${input.modelArg})`;
	if (input.forcedModelApplied) return `${head}: crash retry #${input.fallbacks} — using the parent model${model}`;
	if (input.specFallback) {
		return `subagent ${input.taskId}: model fallback → ${input.specFallback.model} (agent "${input.agent}" model unusable: ${input.specFallback.reason})`;
	}
	return undefined;
}

/**
 * ask_parent 问答文件名：父侧（index.ts）扫最新 question、子侧（child.ts）续号，
 * 字面量只留这一份，避免两处各写一份漂移。
 */
export const QUESTION_FILE_RE = /^question-(\d+)\.json$/;

/**
 * 首句拼装：非空段按实参顺序用空行连接，空段 / 纯空白不占行。
 * 顺序由调用方定（revive.ts：REVIVE_PROMPT → 基线 → 转向说明），这里只管怎么接。
 */
export function composePromptSections(...sections: Array<string | undefined>): string {
	return sections
		.filter((section): section is string => typeof section === "string" && section.trim() !== "")
		.join("\n\n");
}
