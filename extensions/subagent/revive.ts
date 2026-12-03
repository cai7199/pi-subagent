/**
 * revive：进程死了但任务没完，怎么接着干。
 *
 * 只负责「能不能唤、旧账归档、账本重置」三件事；起进程仍然走 index.ts 的 start()。
 */

import { existsSync, readdirSync, renameSync } from "node:fs";
import { join } from "node:path";

import {
	REVIVE_PROMPT,
	REVIVE_DONE_TEXT,
	REVIVE_NO_SESSION_TEXT,
	REVIVE_STARTING_TEXT,
	REVIVE_STARTING_WINDOW_MS,
	crashStreakRedispatchText,
	reviveStillActiveText,
} from "./contract.ts";
import { composePromptSections } from "./shared.ts";
import { ensureDir } from "./state.ts";
import type { TaskMeta, TaskState } from "./types.ts";
import { TERMINAL_STATES } from "./types.ts";

/** 可唤醒集合 = 被打断的终态；`done` 是正常完成，再接活应该派新子代理 */
export const INTERRUPTED_STATES: ReadonlySet<TaskState> = new Set<TaskState>(["fail", "timeout", "aborted"]);

/** `<taskDir>/sessions` 下的会话文件（排除 acp sidecar） */
export function sessionFileFor(taskDir: string): string | undefined {
	const dir = join(taskDir, "sessions");
	try {
		const hit = readdirSync(dir).find((name) => /\.jsonl$/i.test(name) && !/\.acp\.json$/i.test(name));
		return hit ? join(dir, hit) : undefined;
	} catch {
		return undefined;
	}
}

export interface ReviveCheck {
	ok: boolean;
	why?: string;
}

/** 可唤醒集合：被打断且会话文件在人；活着的要先停下，已完成的该新派 */
export function canRevive(meta: TaskMeta, taskDir: string): ReviveCheck {
	const blocked = stopThenReviveBlocker(meta, taskDir);
	if (blocked) return { ok: false, why: blocked };
	if (!INTERRUPTED_STATES.has(meta.state)) {
		return { ok: false, why: reviveStillActiveText(meta.state) };
	}
	return { ok: true };
}

/**
 * 内联掐停前能问的那半问题：与当前状态无关（跑着的也一样），只问“掐完还救不救得回来”。
 * 先查再动手：唤不回来的任务绝不能先杀掉，否则一次 resume 就把活任务变成尸体。
 */
export function canReviveAfterStop(meta: TaskMeta, taskDir: string): ReviveCheck {
	const blocked = stopThenReviveBlocker(meta, taskDir);
	return blocked ? { ok: false, why: blocked } : { ok: true };
}

function stopThenReviveBlocker(meta: TaskMeta, taskDir: string): string | undefined {	if (meta.state === "done") return REVIVE_DONE_TEXT;
	// 自己崩过两次的，续跑基本是重演同一份坏上下文（实测：空名工具调用导致的 400 会固定复现）
	if ((meta.crashStreak ?? 0) >= 2) return crashStreakRedispatchText(meta.crashStreak ?? 0);
	if (!sessionFileFor(taskDir)) return REVIVE_NO_SESSION_TEXT;
	return undefined;
}

/**
 * 掐停前的拒绝口径：本进程里还活着、只是会话文件还没落盘（子进程正在启动）→ 报「正在启动」
 * 并指向两条出路（稍后重试 / 直接 interrupt）。其余情况照旧报 why：文件真没了 = 上一轮已经死了，
 * 那时「重派」才是对的；done 与连崩两次各有各的出口。
 * 「正在启动」只在开工后 REVIVE_STARTING_WINDOW_MS 内成立——过了窗口还缺文件就不是在起而是真异常；
 * 开工时间未知时调用方传 Infinity，按老口径报（不静默乐观）。
 */
export function reviveRefusal(check: ReviveCheck, opts: { liveInProcess: boolean; state: TaskState; ageMs: number }): string {
	if (
		check.why === REVIVE_NO_SESSION_TEXT &&
		opts.liveInProcess &&
		opts.ageMs < REVIVE_STARTING_WINDOW_MS &&
		!TERMINAL_STATES.has(opts.state)
	)
		return REVIVE_STARTING_TEXT;
	return check.why ?? "";
}

/** 把上一轮的交付物挪进 `attempt-<n>/`，别被新一轮覆盖 */
export function archiveAttempt(taskDir: string, attempt: number): string[] {
	const box = ensureDir(join(taskDir, `attempt-${attempt}`));
	const moved: string[] = [];
	for (const name of ["report.json", "report.md", "patch.diff"]) {
		const from = join(taskDir, name);
		if (!existsSync(from)) continue;
		try {
			renameSync(from, join(box, name));
			moved.push(name);
		} catch {
			/* 挪不动就算了，不能因此拦下续跑 */
		}
	}
	return moved;
}

/** 账本重置：attempt+1、清收尾痕迹、回到排队
 *  `resetNudges`：手动唤醒时给新进程新预算；崩溃恢复沿用旧计数（不让人靠重启刷预算）。
 */
export function prepareRevive(meta: TaskMeta, opts: { resetNudges?: boolean } = {}): TaskMeta {
	meta.attempt += 1;
	meta.state = "queued";
	meta.delivered = false;
	meta.reason = undefined;
	meta.pending = undefined;
	meta.startedAt = undefined;
	meta.endedAt = undefined;
	meta.pid = undefined;
	meta.crashStreak = 0;
	if (opts.resetNudges) meta.nudges = 0;
	return meta;
}

/** 转向说明上限：注入的每个字都要从子代理上下文里扣，长文拒收 */
export const MAX_NOTE_CHARS = 2_000;

/** 唤醒时附带的转向说明：去空白、空视为未传、超长拒收 */
export function normalizeNote(note?: string): { ok: true; note?: string } | { ok: false; why: string } {
	const text = note?.trim();
	if (!text) return { ok: true };
	if (text.length > MAX_NOTE_CHARS) {
		return { ok: false, why: `note too long (${text.length} > ${MAX_NOTE_CHARS} chars)` };
	}
	return { ok: true, note: text };
}

/** 唤醒时喂的第一句：上一轮被掐断，别重做已完成的活；`baseline`（漂移一行）与 `note`（转向说明）依次追加，空段不占行 */
export function revivePrompt(note?: string, baseline?: string): string {
	return composePromptSections(REVIVE_PROMPT, baseline, note);
}
