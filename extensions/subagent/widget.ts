/**
 * subagent 状态摘要：拼进 todo widget 标题行右侧（lib/status-row.ts 注册表）；任务详情走 F2 浮层（watch.ts）。
 * 宿主没有 todo 时（如只装发布包 pi-subagent）由 index.ts 用 renderWidget 自己挂一行，显示不依赖可选扩展。
 *
 * 只在这里做「怎么画」；把摘要推进 todo 行由 `index.ts` 负责（setRightText）。
 * 纯函数便于单测。文本模式（print / ACP）下 todo widget 不挂载，注册表只存不显示。
 *
 * 版式（拼进 todo 标题行右侧，右对齐；宽度不足时由 composeRow 降级提示/截标题）：
 *   … left …  ◆ subagents · 4 tasks · 3 running · 1 done  F2 open
 */
import { plainWidth, truncateAnsiSafe } from "../lib/ansi-width.ts";
import type { TaskIsolation } from "./types.ts";

/** 状态行只使用 Pi 主题支持的这组颜色。 */
export interface Paint {
	fg: (color: "accent" | "muted" | "warning" | "success" | "error" | "dim", text: string) => string;
	bold: (text: string) => string;
}

export const WIDGET_KEY = "subagent";
/** 与 todo widget 同一个橙（256 色 208）：标题行的非展开标记 `◆` 用它 */
export const ORANGE = "\x1b[38;5;208m";
export const RESET = "\x1b[0m";
/** 标题行开头的非展开标记：widget 不再折叠，详情走 F2 浮层 */
export const MARKER = "◆";

export interface WidgetRow {
	agent: string;
	state: string;
	/** 实际使用的模型（provider/id）；不吃模型的事件没有这一列 */
	model?: string;
	/** 实际生效的 thinking 等级 */
	effort?: string;
	/** 正在使用的命令（已含工具名，如 `powershell: npm test`）；空闲时缺省 */
	tool?: string;
	elapsedMs: number;
	/** 等答复中的问题（已截断） */
	asking?: string;
	/** 收尾后仍在等父模型消费回执（awaiting）或投递失败重试中（retry） */
	delivery?: "awaiting" | "retry";
	/** 本任务实际使用的隔离档；queued/恢复前可能没有 */
	isolation?: TaskIsolation;
}

/** `12s` / `1m02s` / `1h05m`：只在秒级变化，不做十分之一秒（那会每 100ms 重画一次） */
export function formatElapsed(ms: number): string {
	if (!Number.isFinite(ms) || ms <= 0) return "-";
	const total = Math.floor(ms / 1000);
	if (total < 60) return `${total}s`;
	const minutes = Math.floor(total / 60);
	if (minutes < 60) return `${minutes}m${String(total % 60).padStart(2, "0")}s`;
	return `${Math.floor(minutes / 60)}h${String(minutes % 60).padStart(2, "0")}m`;
}

/** 模型列最少占多少列；少于这个宽度就不给模型，半个 `anthropic/clau…` 比没有更干扰（浮层渲染复用） */
export const MODEL_MIN = 12;

/**
 * 模型列文本：`provider/model effort`。
 * 模型是三级降级（任务 → agent 定义 → 父会话）后的结果，显示的是**实际生效**的那一个。
 */
export function modelTag(row: { model?: string; effort?: string }): string {
	const model = row.model?.trim();
	const effort = row.effort?.trim();
	if (!model) return effort ?? "";
	return effort ? `${model} ${effort}` : model;
}

/** 标题行：`◆ subagents · 4 tasks · 3 running`，拼进 todo 行右侧后不再需要自留边界 */
export function widgetHeader(rows: WidgetRow[], paint: Paint): string {
	const running = rows.filter((r) => r.state === "running" || r.state === "asking" || r.state === "nudging").length;
	const done = rows.filter((r) => r.state === "done").length;
	const failed = rows.filter((r) => r.state === "fail" || r.state === "timeout" || r.state === "aborted").length;
	const osReadonly = rows.filter((r) => r.isolation === "os-readonly").length;
	const osWrite = rows.filter((r) => r.isolation === "os-write").length;
	const textOnly = rows.filter((r) => r.isolation === "text-only").length;
	const sep = paint.fg("muted", " · ");
	const parts = [
		`${ORANGE}${MARKER}${RESET} ${paint.fg("accent", paint.bold("subagents"))}`,
		paint.fg("muted", `${rows.length} task${rows.length === 1 ? "" : "s"}`),
	];
	if (running > 0) parts.push(paint.fg("warning", `${running} running`));
	if (done > 0) parts.push(paint.fg("success", `${done} done`));
	const awaiting = rows.filter((r) => r.delivery === "awaiting").length;
	const retrying = rows.filter((r) => r.delivery === "retry").length;
	if (awaiting > 0) parts.push(paint.fg("warning", `${awaiting} awaiting parent`));
	if (retrying > 0) parts.push(paint.fg("error", `${retrying} delivery retry`));
	if (failed > 0) parts.push(paint.fg("error", `${failed} failed`));
	// 只报非可写档：全 write 时不额外占位；两种只读混跑时都报，避免把 ACL 档误看成纯文本闸。
	if (osReadonly > 0) parts.push(paint.fg("success", `${osReadonly} os-ro`));
	if (osWrite > 0) parts.push(paint.fg("success", `${osWrite} os-rw`));
	if (textOnly > 0) parts.push(paint.fg("muted", `${textOnly} text-only`));
	return parts.join(sep);
}

/** 标题末尾的浮层呼出键提示：宽度不够就逐级降级，最窄也留住键名 */
export const WATCH_HINT = "F2 open";
/** 降级序列：键名+动词 → 只剩键名（与 todo 标题行同款排法） */
const WATCH_HINT_STEPS = [WATCH_HINT, "F2"] as const;

/**
 * 拼进 todo 行右侧的摘要串：标题（着色）+ 两格空白 + 满提示。
 * 提示降级/左侧截断由 composeRow（lib/status-row.ts）按实际行宽决定，这里始终给满提示。
 */
export function rightText(rows: WidgetRow[], paint: Paint): string {
	return `${widgetHeader(rows, paint)}${paint.fg("muted", "  ")}${paint.fg("dim", WATCH_HINT)}`;
}

function withWatchHint(header: string, paint: Paint, width: number): string {
	const headerPlain = plainWidth(header);
	const room = width - headerPlain - 2;
	for (const step of WATCH_HINT_STEPS) {
		// 与 todo 的标题行一致：两格空白后直接跟文字，不拉到最右缘
		if (plainWidth(step) > room) continue;
		return `${header}${paint.fg("muted", "  ")}${paint.fg("dim", step)}`;
	}
	// 宽紧降级：键名提示不能丢——标题 ANSI 安全截断后让出 2 格空白 + "F2"；
	// 只有 width 连 "F2" + 2 都放不下时，才退回整段不显示提示（再截标题也没意义）
	const mini = WATCH_HINT_STEPS.at(-1) ?? WATCH_HINT_STEPS[0]; // 非空元组：at(-1) 必非空，?? 只是类型兜底，无运行时行为
	if (width - plainWidth(mini) - 2 >= 0) {
		const head = truncateAnsiSafe(header, width - 2 - plainWidth(mini));
		return `${head}${paint.fg("muted", "  ")}${paint.fg("dim", mini)}`;
	}
	return header;
}

/**
 * 摘要自成一行时的渲染：空行 + 右对齐摘要行（末尾挂浮层呼出键提示，按宽逐级降级）。
 * 宿主没有 todo 时 index.ts 用它自挂一行；有 todo 时摘要仍拼进 todo 标题行右侧。
 * 任务不再逐行渲染：详情走 F2 浮层（`watch.ts`）。
 */
export function renderWidget(rows: WidgetRow[], paint: Paint, width: number): string[] {
	if (rows.length === 0) return [];
	const line = withWatchHint(widgetHeader(rows, paint), paint, width);
	// 右对齐：左侧补空格让末行正好占满 width 列（剥 ANSI 后算宽）；width 不够时补 0，不截断
	const pad = Math.max(0, width - plainWidth(line));
	return ["", `${" ".repeat(pad)}${line}`];
}
