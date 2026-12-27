/**
 * subagent watch：TUI 浮层，边跑边看子代理在干什么。
 *
 * 两屏：
 *   列表  ↑↓ 选任务 · Enter 看详情 · Esc 关闭
 *   详情  ↑↓ 滚动 · ←→ 换任务 · Esc 回列表
 *
 * 列表不翻页：同时最多 8 个代理，一屏放得下；左右键只在详情页用于换任务。
 *
 * 只在这里做「怎么画 + 怎么响应按键」；数据由 `index.ts` 通过 `WatchSource` 注进来，
 * 所以本文件不认识 TaskRuntime，便于单测与后续换数据源。
 *
 * 刷新靠 800ms 定时器整屏重算（数据只在子代理一条消息完成、换工具时才变，不需要流式刷新）。
 * 详情视图默认贴底跟随，用户一旦往上滚就停住，回到最底部自动恢复跟随。
 *
 * 自动退场：子代理全部进入终态（数据源 tasks() 由非空变空）后，面板在下一个刷新 tick
 * 主动关闭——done() 恰好调用一次、clearInterval 掉 800ms 定时器、之后不再请求重绘，
 * 不再留着「No running subagents.」让用户手动 esc。构造时就是空态（从来没有过任务）
 * 不自动退场，避免没有任务可看时误开面板被秒关。
 */

import type { Theme } from "../lib/host.ts";

/** `th.fg()` 接受的色名：从 Theme 反推，避免直接依赖 pi-tui 的导出路径 */
type ThemeColor = Parameters<Theme["fg"]>[0];

import { MODEL_MIN, formatElapsed, modelTag } from "./widget.ts";
import { ISOLATION_META, type TaskIsolation } from "./types.ts";
import { plainWidth, stripAnsi, truncateAnsiSafe, wrapAnsi } from "../lib/ansi-width.ts";
import { clampPanelWidth, matchesKey, panelFrame } from "../lib/overlay.ts";
export { PANEL_MAX_WIDTH, PANEL_MIN_WIDTH, panelWidth, clampPanelWidth, fitLine, matchesKey } from "../lib/overlay.ts";

// ── 终端小工具 ────────────────────────────────────────────
// 浮层是 pi 画的，「这行占几列」两边口径必须一致，不一致就会出现「我们算刚好、pi 折行」——框被撑高、字漏到框外。
// 宽度/截断/转义剥离统一走 lib/ansi-width.ts（剥转义序列的唯一实现：OSC + CSI，含 DEC 私有序列），
// 本文件不再自持第二份宽度表。对着带颜色的串逐字裁剪会把转义序列剪断，半截 `[38;5` 直接印在屏幕上，
// 所以截断一律走 lib 的 ANSI 感知实现（truncateAnsiSafe），量宽走 plainWidth。

/** 终端显示列宽：统一走 lib 的 plainWidth（grapheme + East Asian Width），与宿主 pi 的口径一致 */
export function widthOf(text: string): number {
	return plainWidth(text);
}

/** 列表里的一行；字段是 widget 那套的超集 */
export interface WatchTask {
	taskId: string;
	agent: string;
	state: string;
	/** 实际使用的模型（provider/id）与 thinking 等级 */
	model?: string;
	effort?: string;
	elapsedMs: number;
	tool?: string;
	asking?: string;
	/** 实际隔离档；queued/恢复前可能没有 */
	isolation?: TaskIsolation;
	/** 上一轮的上下文 token（含缓存读，内存每 ~500ms 刷新）；0 = 尚未测得（rpc 只在 message_end 写入） */
	ctxTokens?: number;
	/** 任务模型的上下文窗口（provider/id 经 modelRegistry 查得）；缺失/0 = 未知（旧 meta / 注册表查不到），此时不渲染占用列 */
	contextWindow?: number;
}

/** 数据源：由 index.ts 注入，避免 watch.ts 依赖任务表 */
export interface WatchSource {
	/** 正在跑的任务（已结束的不再占列表），每次调用返回新数组 */
	tasks(): WatchTask[];
	/** 转录行（assistant 文本 + 工具调用），拿不到就给空数组 */
	transcript(taskId: string): string[];
	/** 发给子代理的任务书全文（按行拆分），不截断；拿不到给空数组 */
	brief(taskId: string): string[];
	/** 单调递增的版本号：任何会改变画面的事件都自增，浮层拿它判“要不要重画” */
	rev?(): number;
}

const REFRESH_MS = 800;
/** 详情最多回看多少行，防止长任务把内存撑大 */
const MAX_TIMELINE = 600;
/**
 * 内容行数固定：列表与详情用同一个值。
 * 两屏行数不同会让浮层高度在切换时跳变，pi 的覆盖层只重画新帧高度内的行，
 * 多出来/少出来的行就留在屏幕上成了残影。
 */
const PANEL_ROWS = 20;
const LIST_ROWS = PANEL_ROWS;
const DETAIL_ROWS = PANEL_ROWS;
/** 详情页 brief 参与折行的行数上界：任务书可能上千行，全文词级折行是面板卡顿的主要来源 */
const MAX_BRIEF_LINES = 400;
/** 列表里模型列的最大宽度；再长就截，不能把“正在干什么”挤没 */
const TAG_WIDTH = 40;
/** 上下文占用告警线：≥80% 用 warning 色（接近原生压缩阈值），其余用 dim。 */
const CTX_WARN_RATIO = 0.8;

// 用 new RegExp 而不用正则字面量：控制字符区间以 \uXXXX 转义明写（字面量里是 \x 写法），源码不落真实控制字符
const CONTROL_CHARS = new RegExp("[\\u0000-\\u0008\\u000b\\u000c\\u000e-\\u001f\\u007f]", "g");

/** 子代理文本要上屏前先洗干净：制表符、控制字符、残留的转义序列都会让宽度算错，导致顶破边框 */
function sanitize(text: string): string {
	return stripAnsi(text)
		.replace(/\t/g, "    ")
		.replace(CONTROL_CHARS, "");
}

/** 转录行的语义着色：工具调用/提问/警告各一色，assistant 正文保持默认色 */
function lineColor(raw: string): ThemeColor | undefined {
	if (raw.startsWith("─ ")) return "dim";
	if (raw.startsWith("[tool]")) return "accent";
	if (raw.startsWith("[ask]")) return "warning";
	if (raw.startsWith("[warn]")) return "error";
	if (raw.startsWith("[nudge]") || raw.startsWith("[report]")) return "muted";
	return undefined;
}

/** 裁到 width 列以内（不补齐）：带 ANSI 的串走 lib 的 truncateAnsiSafe，转义序列不会被剪断 */
export function clipTo(text: string, width: number): string {
	// 宽度<=0 给空串：负数或 0 列的裁剪没有意义
	if (width <= 0) return "";
	return truncateAnsiSafe(text, width);
}

/** 按显示列补空格到固定列宽：中文/全角一字占 2 列，`padEnd` 按字符数补会错位。 */
export function padTo(text: string, cols: number): string {
	// 截断（clipTo）可能因宽字符边界只给到 cols-1，裁完还得把剩下的空格补齐
	const body = widthOf(text) > cols ? clipTo(text, cols) : text;
	const w = widthOf(body);
	return w >= cols ? body : body + " ".repeat(cols - w);
}

/**
 * 紧凑 token 数：<1000 原样，<100K 保留一位小数（.0 抹掉），≥100K 取整 K：
 * 950→"950"、1000→"1K"、4500→"4.5K"、45000→"45K"、230000→"230K"。
 * 非有限或 ≤0 一律 "0"（调用方已把这类值挡在渲染外，这里是兜底）。
 */
export function compactTokens(n: number): string {
	if (!Number.isFinite(n) || n <= 0) return "0";
	if (n < 1000) return String(Math.round(n));
	const k = n / 1000;
	if (k < 100) {
		const s = k.toFixed(1);
		return `${s.endsWith(".0") ? s.slice(0, -2) : s}K`;
	}
	return `${Math.round(k)}K`;
}

/**
 * 占用列：tokens 与窗口都已知（且 >0）时给出 `ctx 4.5K/230K · 2%` 与颜色。
 * tokens 0 = 尚未测得（rpc 只在 message_end 写入）、窗口缺失/0（旧 meta / 注册表查不到）= 未知——
 * 任一情形返回 undefined，整行跳过这一列，不渲染 `?/0K` 这类残缺占位。
 */
function ctxOccupancy(task: WatchTask): { text: string; color: ThemeColor } | undefined {
	const tokens = task.ctxTokens ?? 0;
	const contextWindow = task.contextWindow ?? 0;
	if (!Number.isFinite(tokens) || !Number.isFinite(contextWindow) || tokens <= 0 || contextWindow <= 0) return undefined;
	const ratio = tokens / contextWindow;
	return {
		text: `ctx ${compactTokens(tokens)}/${compactTokens(contextWindow)} · ${Math.round(ratio * 100)}%`,
		color: ratio >= CTX_WARN_RATIO ? "warning" : "dim",
	};
}

/** 任务状态 → 颜色：done 绿、running/asking/nudging 黄、queued 灰，未知状态一律红 */
function stateColorFor(state: string): ThemeColor {
	if (state === "done") return "success";
	if (state === "running" || state === "asking" || state === "nudging") return "warning";
	if (state === "queued") return "muted";
	return "error";
}

export class WatchOverlay {
	focused = false;

	private mode: "list" | "detail" = "list";
	private selected = 0;
	private scroll = 0;
	private follow = true;
	private tasks: WatchTask[] = [];
	private timeline: string[] = [];
	private briefLines: string[] = [];
	/** 最近一次渲染用的内宽：滚动上限必须在同一宽度下重算折行，否则长行一折行就滚不到底 */
	private lastInner = 0;
	/** 任务全部终态（数据源返回空）后主动退场：done() 在 closed 保护下恰好调用一次，
	 *  并清掉 800ms 定时器——之后不会再有 tick 请求重绘。
	 *  done() resolve ctx.ui.custom() 的 promise 后 pi 侧会自行 dispose 组件（docs/tui.md），
	 *  所以这里不需要也不应该调 dispose() */
	private close(): void {
		if (this.closed) return;
		this.closed = true;
		clearInterval(this.timer);
		this.done(undefined as void);
	}
	private lastSig = -1;
	/** 上次重画时的整秒值：耗时列靠它按秒刷新，不靠模式匹配 */
	private lastBucket = "";
	/** 上次取数所在的整秒（wall clock）：同一整秒内耗时列不可能变，整拍跳过不取数
	 *  （详情态的取数含 transcript/brief 同步读文件，800ms 一取纯浪费） */
	private lastTickSec = 0;
	private readonly timer: ReturnType<typeof setInterval>;
	private readonly tui: { requestRender?: () => void };
	private readonly theme: Theme;
	private readonly source: WatchSource;
	private readonly done: (result: void) => void;
	/** 是否曾经有过任务（数据源返回过非空列表）：区分「全结束」（曾有 → 现在空 = 该关了）
	 * 与「构造即空态」（从未有过 → 不关，避免误开面板时被秒关） */
	private everHadTasks = false;
	/** 是否已关闭（esc 或自动退场）：保证 done() 恰好一次；关闭后定时器与按键都不再产生副作用 */
	private closed = false;

	constructor(
		tui: { requestRender?: () => void },
		theme: Theme,
		source: WatchSource,
		done: (result: void) => void,
	) {
		this.tui = tui;
		this.theme = theme;
		this.source = source;
		this.done = done;
		this.reload();
		// 初值对齐当前版本号：否则首个 tick 会把「没变化」当成「变了」多画一帧
		this.lastSig = this.source.rev ? this.source.rev() : -1;
		this.lastBucket = this.elapsedBucket();
		this.lastTickSec = Math.floor(Date.now() / 1000);
		this.timer = setInterval(() => {
			// 判据优先用数据源的单调版本号：数组长度在 MAX_TIMELINE 截断后会饱和，
			// 那时内容变了长度不变，旧判据会让浮层彻底冻住
			// reload() 内含自动退场检查：任务由非空变空时 close()（done() 恰好一次 + clearInterval）；
			// 本轮已关闭就直接 return，不再请求重绘——面板已经没了，重绘没有意义
			const rev = this.source.rev?.();
			if (rev !== undefined) {
				if (rev !== this.lastSig) {
					this.lastSig = rev;
					this.reload();
					if (this.closed) return;
					this.lastBucket = this.elapsedBucket();
					this.lastTickSec = Math.floor(Date.now() / 1000);
					this.tui.requestRender?.();
					return;
				}
				// 内容没变：耗时是取一次才更新的，但它的整秒值只会在整秒边界变 ——
				// 同一个整秒里整拍跳过：不 reload（详情态会重读 transcript/brief）、不重折行、不重绘。
				const nowSec = Math.floor(Date.now() / 1000);
				if (nowSec === this.lastTickSec) return;
				this.lastTickSec = nowSec;
				this.reload();
				if (this.closed) return;
				const bucket = this.elapsedBucket();
				if (bucket === this.lastBucket) return;
				this.lastBucket = bucket;
				this.tui.requestRender?.();
				return;
			}
			const before = this.tasks.length + this.timeline.length + this.briefLines.length;
			this.reload();
			if (this.closed) return;
			this.lastTickSec = Math.floor(Date.now() / 1000);
			// 没有版本号时退回长度判据（兼容旧数据源）
			if (before !== this.tasks.length + this.timeline.length + this.briefLines.length) this.tui.requestRender?.();
		}, REFRESH_MS);
		this.timer.unref?.();
	}

	dispose(): void {
		clearInterval(this.timer);
	}

	invalidate(): void {
		/* 每帧重算，无缓存可失效 */
	}

	private reload(): void {
		this.tasks = this.source.tasks();
		if (this.tasks.length === 0) {
			this.selected = 0;
			this.timeline = [];
			this.briefLines = [];
			// 曾经有任务、现在数据源返回空 → 全部终态，主动退场：面板没有可看内容了，
			// 好过挂着「No running subagents.」让用户自己按 esc。
			// 构造时的初值空态（everHadTasks 仍为 false）不关——面板可能是刚打开、还没有任务在跑。
			if (this.everHadTasks) this.close();
			return;
		}
		this.everHadTasks = true;
		if (this.selected > this.tasks.length - 1) this.selected = this.tasks.length - 1;
		if (this.mode !== "detail") return;
		const task = this.tasks[this.selected];
		if (!task) return;
		this.timeline = this.source.transcript(task.taskId).slice(-MAX_TIMELINE);
		// 任务书不做 MAX_TIMELINE 截断：用户就是来看全文的
		this.briefLines = this.source.brief(task.taskId);
		if (this.follow) this.scrollToBottom();
	}

	/** 正在跑的任务的整秒值：它变了就说明耗时列该动了（不靠字符串比较历法） */
	private elapsedBucket(): string {
		return this.tasks.map((task) => Math.floor(task.elapsedMs / 1000)).join(",");
	}

	/** 详情页当前显示的全部行：任务书全文在上，转录在下（不加键，向上滚就能看到） */
	private detailLines(): string[] {
		// 空行转成单个空格，否则会被 wrap 里的空行过滤吃掉、段落挤成一团
		if (this.briefLines.length === 0) return [...this.timeline];
		// brief 可能上千行（大任务书）：封顶后折行，否则每次折行都要把整段词级切一遍
		const brief =
			this.briefLines.length > MAX_BRIEF_LINES
				? [
						...this.briefLines.slice(0, MAX_BRIEF_LINES).map((line) => (line.trim().length === 0 ? " " : line)),
						`（brief 共 ${this.briefLines.length} 行，已截断显示前 ${MAX_BRIEF_LINES} 行）`,
					]
				: this.briefLines.map((line) => (line.trim().length === 0 ? " " : line));
		// “from caller”描述的是这行字的来源：面板是你（caller 的上游）在看，brief 是 caller 写下来的，
		// 不是子代理自己产出的。
		return ["─ task brief (from caller) ─", ...brief, "─ transcript ─", ...this.timeline];
	}

	/** 折行后的视图行：render 与滚动上限必须共用同一份，否则长行折行后滚不到底 */
	private wrapCache: { key: string; lines: { text: string; color?: ThemeColor }[] } | undefined;

	/** brief 内容签名（FNV-1a）：长度不变内容变时（会话切换）旧键只看 length 会复用过期折行；
	 *  同一份 briefLines 在相邻帧/按键间复用签名结果（每轮 reload 会换新数组）。 */
	private briefSigCache?: { lines: string[]; length: number; sig: number };
	private briefSig(): number {
		if (this.briefSigCache && this.briefSigCache.lines === this.briefLines && this.briefSigCache.length === this.briefLines.length) {
			return this.briefSigCache.sig;
		}
		let hash = 0x811c9dc5;
		for (const line of this.briefLines) {
			for (let i = 0; i < line.length; i += 1) {
				hash ^= line.charCodeAt(i);
				hash = Math.imul(hash, 0x01000193);
			}
			hash ^= 0x0a; // 换行也参与签名，避免隔行拼接的碰撞
			hash = Math.imul(hash, 0x01000193);
		}
		const sig = hash >>> 0;
		this.briefSigCache = { lines: this.briefLines, length: this.briefLines.length, sig };
		return sig;
	}

	private wrappedDetail(inner: number): { text: string; color?: ThemeColor }[] {
		// 每按一次方向键都会要一次总行数；缓存按「宽度 + 选中项 + 内容形状 + brief 内容签名」失效
		const key = `${inner}|${this.selected}|${this.timeline.length}|${this.timeline.at(-1)?.length ?? -1}|${this.briefLines.length}|${this.briefSig()}`;
		if (this.wrapCache?.key === key) return this.wrapCache.lines;
		// 先按语义行分成 {文本, 颜色}，折行后再切窗口。
		// 必须先切行再上色：ANSI 编码会被 slice 从中间剪断，导致后面整屏串色。
		const wrapped: { text: string; color?: ThemeColor }[] = [];
		let blank = false;
		for (const raw of this.detailLines()) {
			if (!raw.trim()) {
				// 连续空行只留一个，否则 assistant 的分段空白会把屏占满
				if (!blank) wrapped.push({ text: "" });
				blank = true;
				continue;
			}
			blank = false;
			const color = lineColor(raw);
			for (const part of wrapAnsi(sanitize(raw), inner - 1)) wrapped.push({ text: ` ${part}`, color });
		}
		this.wrapCache = { key, lines: wrapped };
		return wrapped;
	}

	private maxScroll(): number {
		if (this.lastInner <= 0) return Math.max(0, this.detailLines().length - DETAIL_ROWS);
		return Math.max(0, this.wrappedDetail(this.lastInner).length - DETAIL_ROWS);
	}

	private scrollToBottom(): void {
		this.scroll = this.maxScroll();
	}

	handleInput(data: string): void {
		if (this.closed) return; // 已关闭（esc 或自动退场）：按键不再响应，done() 不会被第二次调用
		if (matchesKey(data, "escape")) {
			// 任务已结束时列表会清空，此时不该“返回列表”，直接关闭
			if (this.mode === "detail" && this.tasks.length > 0) {
				this.mode = "list";
				this.scroll = 0;
				this.follow = true;
				return;
			}
			// 走 close() 而不是裸 done()：手动关闭也顺手清掉 800ms 定时器，
			// 避免 done() 到 pi dispose 之间的 tick 还在请求重绘一个已不存在的面板
			this.close();
			return;
		}

		if (this.mode === "list") {
			if (this.tasks.length === 0) return;
			if (matchesKey(data, "up")) {
				this.selected = Math.max(0, this.selected - 1);
			} else if (matchesKey(data, "down")) {
				this.selected = Math.min(this.tasks.length - 1, this.selected + 1);
			} else if (matchesKey(data, "home")) {
				this.selected = 0;
			} else if (matchesKey(data, "end")) {
				this.selected = this.tasks.length - 1;
			} else if (matchesKey(data, "return")) {
				this.mode = "detail";
				// 进详情默认贴底：先看最新，往上滚才离开跟随
				this.follow = true;
				this.reload();
				this.scrollToBottom();
			}
			this.tui.requestRender?.();
			return;
		}

		const maxScroll = this.maxScroll();
		if (matchesKey(data, "up")) {
			this.scroll = Math.max(0, this.scroll - 1);
			this.follow = false;
		} else if (matchesKey(data, "down")) {
			this.scroll = Math.min(maxScroll, this.scroll + 1);
			this.follow = this.scroll >= maxScroll;
		} else if ((matchesKey(data, "left") || matchesKey(data, "right")) && this.tasks.length > 1) {
			// 左右在详情页只用来换子代理，不再兼翻页；只有一个任务时按下无反应
			const step = matchesKey(data, "left") ? -1 : 1;
			this.selected = (this.selected + step + this.tasks.length) % this.tasks.length;
			this.timeline = [];
			this.briefLines = [];
			this.follow = true;
			this.reload();
			this.scrollToBottom();
		} else if (matchesKey(data, "home")) {
			this.scroll = 0;
			this.follow = false;
		} else if (matchesKey(data, "end")) {
			this.follow = true;
			this.scrollToBottom();
		}
		if (this.follow) this.scrollToBottom();
		// 按键后必须自己请求重绘：定时器只在内容变化时刷新，滚动位置变了不算内容变化
		this.tui.requestRender?.();
	}

	// ── 画面 ────────────────────────────────────────────────────

	private frame(width: number, lines: string[], title: string, hint: string): string[] {
		return panelFrame(this.theme, clampPanelWidth(width), lines, title, hint);
	}

	render(width: number): string[] {
		const th = this.theme;
		const w = clampPanelWidth(width);
		const inner = Math.max(1, w - 2);

		if (this.tasks.length === 0) {
			return this.frame(
				width,
				[` ${th.fg("dim", "No running subagents.")}`, ""],
				th.fg("accent", "subagents"),
				"esc close",
			);
		}

		if (this.mode === "list") {
			// 面板高度贴合实际任务数：只有 1 个任务时就 1 行，不再补满 20 行空行
			const rows = Math.max(1, Math.min(LIST_ROWS, this.tasks.length));
			const start = Math.max(0, Math.min(this.selected - Math.floor(rows / 2), this.tasks.length - rows));
			const visible = this.tasks.slice(start, start + rows);
			const lines: string[] = [];
			// 固定列：前导空格+标记 3 + agent 10 + state 8 + 耗时 6 + 隔离档 4 = 31
			// taskId 是内部键（cancel/resume 用），屏幕上一律不出现：用户认的是名字与状态。
			const HEAD = 3 + 10 + 8 + 6 + 4;
			visible.forEach((task, i) => {
				const index = start + i;
				const marker = index === this.selected ? th.fg("accent", "▶ ") : "  ";
				const stateColor = stateColorFor(task.state);
				const state = th.fg(stateColor, task.state.padEnd(8));
				const time = th.fg("dim", formatElapsed(task.elapsedMs).padStart(6));
				// 固定 4 列：os=低权 ACL，txt=纯文本闸，rw=可写，- = 尚未 spawn/恢复前未知。
				const modeLabel = task.isolation ? ISOLATION_META[task.isolation].short : "-";
				const mode = ` ${th.fg("dim", padTo(modeLabel, 3))}`;
				// 占用列排在模型列之后、详情之前：空间紧时模型列先让位（tagRoom 先扣掉占用列宽度），
				// 保证占用列要么完整显示、要么整列不出现，不会被裁成半截。
				const occ = ctxOccupancy(task);
				const occCell = occ ? `  ${th.fg(occ.color, occ.text)}` : "";
				const occRoom = occ ? widthOf(occ.text) + 2 : 0;
				// 模型列：detail 与占用列先留足位置，模型再长也只截自己
				const tag = modelTag(task);
				const tagRoom = tag ? Math.min(TAG_WIDTH, inner - HEAD - 16 - occRoom) : 0;
				const tagText = tagRoom >= MODEL_MIN ? clipTo(tag, tagRoom) : "";
				const tagCell = tagText ? `  ${th.fg("dim", tagText)}` : "";
				const used = HEAD + (tagText ? widthOf(tagText) + 2 : 0) + occRoom + 2;
				const detail = task.asking ? `awaiting answer: ${task.asking}` : (task.tool ?? "");
				const body = ` ${marker}${th.fg("accent", padTo(task.agent, 10))}${state}${time}${mode}${tagCell}${occCell}`;
				// 只剩一两个字符的位置就不给 detail：一个孤零零的省略号比空白更像故障
				const room = inner - used;
				lines.push(room >= 6 ? `${body}  ${clipTo(detail, room)}` : body);
			});
			while (lines.length < rows) lines.push("");
			// 最多 8 个代理，一屏放得下：列表不提供左右翻页
			const hint = `↑↓ select · enter open · esc close`;
			return this.frame(width, lines, th.fg("accent", `subagents · ${this.tasks.length}`), hint);
		}

		const task = this.tasks[this.selected];
		if (!task) return this.frame(width, [` ${th.fg("dim", "Task ended.")}`, ""], th.fg("accent", "subagents"), "esc back");

		// 详情：折行结果与 maxScroll 共用 wrappedDetail，否则输入侧的滚动上限会少算折行行数
		this.lastInner = inner;
		const wrapped = this.wrappedDetail(inner);
		// 同理：内容短就收短面板，长就封顶。rows 只由 wrapped.length 决定，不会自我循环
		const rows = Math.max(1, Math.min(DETAIL_ROWS, wrapped.length));
		const maxScroll = Math.max(0, wrapped.length - rows);
		// 贴底时在知道真实行数后再对齐：输入阶段用到的 maxScroll 可能还是上一帧的宽度
		if (this.follow) this.scroll = maxScroll;
		const start = Math.max(0, Math.min(this.scroll, maxScroll));
		const slice = wrapped.slice(start, start + rows);
		const lines = slice.map((l) => (l.color ? th.fg(l.color, l.text) : l.text));
		while (lines.length < rows) lines.push("");
		// 标题只留人能用的信息：任务序号（多任务时）、名字、状态、模型、耗时。
		// taskId 与滚动区间（`1-20/42`）都是内部键，用户既读不懂也操作不了。
		const pos = this.follow && wrapped.length > rows ? " following" : "";
		// 标题带模型：窄面板放不下时先舍模型；following 描述的是自动贴底，必须留住
		const tag = modelTag(task);
		const where = this.tasks.length > 1 ? `${this.selected + 1}/${this.tasks.length} ` : "";
		const modeLabel = task.isolation ? ISOLATION_META[task.isolation].long : "";
		const plain = (withTag: boolean) =>
			`${where}${task.agent} ${task.state}${withTag && tag ? ` ${tag}` : ""} ${formatElapsed(task.elapsedMs)}${modeLabel ? ` ${modeLabel}` : ""}${pos}`;
		const showTag = Boolean(tag) && widthOf(` ${plain(true)}`) <= inner;
		const title = `${where ? th.fg("dim", where) : ""}${task.agent} ${th.fg(task.state === "done" ? "success" : "warning", task.state)}${showTag ? ` ${th.fg("dim", tag)}` : ""} ${th.fg("dim", formatElapsed(task.elapsedMs))}${modeLabel ? ` ${th.fg("dim", modeLabel)}` : ""}${pos}`;
		// 左右键换任务只在详情页：列表一屏就放得下
		const hint = this.tasks.length > 1 ? "↑↓ scroll · ←→ switch · esc back" : "↑↓ scroll · esc back";
		return this.frame(width, lines, title, hint);
	}
}

