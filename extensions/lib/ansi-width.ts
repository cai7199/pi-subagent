/**
 * ANSI 感知的列宽与截断（本地扩展共用：todo 行拼右文、subagent 摘要等）。
 *
 * 量宽：pi 进程内优先委托 pi-tui 的 `visibleWidth`（它自行剥离全部 ANSI、tab 记 3 列、
 * 零宽码点记 0、ZWJ 组合 emoji 整簇按 RGI 表计 2 列，与 UI 层渲染口径一致）；拿不到
 * pi-tui（脱离 pi 进程、本地单测）时静默退手写宽表——东亚宽/全角与常用 emoji 每字 2 列、
 * 零宽码点与组合标记 0 列、其余 1 列。
 * 截断：一律本地按 grapheme 聚类实现，**不**委托 pi 的 `truncateToWidth`——它无条件在
 * 结果里拼 `\x1b[0m…\x1b[0m`，无色的输入也会被注入 SGR 复位，且宽字符不整时结果短 1 列。
 * 剥转义序列的唯一事实源也在这里：`stripSgr`（只剥 SGR）与 `stripAnsi`（OSC + CSI，含 DEC 私有）。
 */

import { createRequire } from "node:module";

const ESC = String.fromCharCode(27);
const BEL = String.fromCharCode(7);
/** SGR 着色序列（`ESC [ 参数 m`）：行宽计算与只剥色的判断（status-row）一律走这层。 */
const SGR_SEQ = new RegExp(`${ESC}\\[[0-9;]*m`, "g");
/** OSC（超链接/标题/光标标记）：从 `ESC ]` 起，到 BEL 或 ST（`ESC \\`）终止。 */
const OSC_SEQ = new RegExp(`${ESC}\\][^${ESC}${BEL}]*(?:${BEL}|${ESC}\\\\)`, "g");
/** CSI（光标/模式/DEC 私有）：参数可含 `?`（如 `ESC [ ?25h` 光标显隐），终止符为任意字母。 */
const CSI_SEQ = new RegExp(`${ESC}\\[[0-9;?]*[A-Za-z]`, "g");

/**
 * 从 `at` 处的 ESC 起，量出一个完整转义序列的结束下标（不含）；认不出或未闭合返回 -1。
 *
 * 为什么要它：旧写法用 `indexOf("m")` 找结尾，只对 SGR 成立。遇到 `ESC [ 2K`（擦行）这类
 * 不以 `m` 结尾的序列，会一路吞到后面**正文里**的某个 `m`，把夹在中间的可见文本当成零宽转义
 * 删掉或漏算宽度（超长/丢字）。这里按 ECMA-48 的字节范围认：
 * - CSI（`ESC [`）：参数字节 0x30–0x3F，中间字节 0x20–0x2F 可省略，终止字节 0x40–0x7E；
 * - OSC（`ESC ]`）：到 BEL 或 ST（`ESC \\`）为止；
 * - 其余 `ESC x`：两字节。
 */
export function escapeEnd(text: string, at: number): number {
	const kind = text[at + 1];
	if (kind === undefined) return -1;
	if (kind === "[") {
		let i = at + 2;
		while (i < text.length && /[0-9;:?<=>]/.test(text[i])) i++;
		while (i < text.length && /[ -/]/.test(text[i])) i++; // 中间字节（0x20–0x2F）
		if (i >= text.length) return -1;
		return /[@-~]/.test(text[i]) ? i + 1 : -1; // 终止字节（0x40–0x7E）
	}
	if (kind === "]") {
		for (let i = at + 2; i < text.length; i++) {
			if (text[i] === BEL) return i + 1;
			if (text[i] === ESC && text[i + 1] === "\\") return i + 2;
		}
		return -1;
	}
	return at + 2;
}

/** 剥 SGR 着色序列（只认 `ESC [ 参数 m`）：plainWidth 的行宽口径与 status-row 的剥色判断都用这层，
 * 不动其它 CSI 与 OSC（要全剥用 `stripAnsi`）。 */
export function stripSgr(text: string): string {
	return text.replace(SGR_SEQ, "");
}

/**
 * 剥全部转义序列（先 OSC 后 CSI，含 `ESC [ ?…` 这类 DEC 私有序列）：只留可见文本，
 * sanitize 与宽度计算路径用它；只要剥颜色（不算全 CSI/OSC）用 `stripSgr`。
 */
export function stripAnsi(text: string): string {
	return text.replace(OSC_SEQ, "").replace(CSI_SEQ, "");
}

/** pi-tui 的量宽函数（只用 `visibleWidth`：截断不委托，理由见模块头注释） */
type PiWidthFn = (text: string) => number;
/** pi-tui 的折行函数（`wrapTextWithAnsi`：词级断行 + 行尾 trimEnd + ANSI 状态跨行继承） */
type PiWrapFn = (text: string, width: number) => string[];
/** undefined=还没试过，null=试过失败（本地单测 / pi-tui 没装） */
let piTuiCache: { visibleWidth?: PiWidthFn; wrapTextWithAnsi?: PiWrapFn } | null | undefined;

/**
 * 运行时用 pi 自己的入口解析 pi-tui（本地扩展目录不在 pi 的 node_modules 链上，静态 import 不可行）；
 * 任何一步失败都静默退手写实现，不让量宽/折行把扩展加载搞挂。
 */
function piTui(): { visibleWidth?: PiWidthFn; wrapTextWithAnsi?: PiWrapFn } | null {
	if (piTuiCache !== undefined) return piTuiCache;
	piTuiCache = null;
	try {
		const entry = process.argv[1];
		if (entry) {
			const requireFromPi = createRequire(entry);
			piTuiCache = requireFromPi(requireFromPi.resolve("@earendil-works/pi-tui")) as {
				visibleWidth?: PiWidthFn;
				wrapTextWithAnsi?: PiWrapFn;
			};
		}
	} catch {
		/* 没有 pi-tui：走手写实现 */
	}
	return piTuiCache;
}

function piWidth(): PiWidthFn | null {
	const fn = piTui()?.visibleWidth;
	return typeof fn === "function" ? fn : null;
}

function piWrap(): PiWrapFn | null {
	const fn = piTui()?.wrapTextWithAnsi;
	return typeof fn === "function" ? fn : null;
}

/**
 * 单码点列宽：pi-tui 可用时委托其 `visibleWidth`（与 UI 层同口径）；否则手写表——
 * 零宽（U+200B-200F 零宽空格/ZWJ/ZWNJ 等、U+FEFF、U+FE00-FE0F 变体选择符）与组合标记计 0，
 * 东亚宽/全角与常用 emoji 区间计 2（宽区间与 todo.ts 旧 WIDE 正则一致），其余计 1。
 */
export function charWidth(cp: number): number {
	const pi = piWidth();
	if (pi) return pi(String.fromCodePoint(cp));
	// 零宽码点：不占终端列（漏掉会让行宽多算、提前折行）
	if ((cp >= 0x200b && cp <= 0x200f) || cp === 0xfeff || (cp >= 0xfe00 && cp <= 0xfe0f)) return 0;
	// 组合标记：紧贴前一字符渲染，自身不占列
	if (cp >= 0x0300 && cp <= 0x036f) return 0;
	// 东亚宽 / 全角 / 常用 emoji：终端按 2 列渲染
	if (
		(cp >= 0x1100 && cp <= 0x115f) ||
		(cp >= 0x2e80 && cp <= 0xa4cf) ||
		(cp >= 0xa960 && cp <= 0xa97f) ||
		(cp >= 0xac00 && cp <= 0xd7a3) ||
		(cp >= 0xf900 && cp <= 0xfaff) ||
		(cp >= 0xfe10 && cp <= 0xfe19) ||
		(cp >= 0xfe30 && cp <= 0xfe6f) ||
		(cp >= 0xff00 && cp <= 0xff60) ||
		(cp >= 0xffe0 && cp <= 0xffe6) ||
		(cp >= 0x1f300 && cp <= 0x1faff) ||
		(cp >= 0x20000 && cp <= 0x3fffd)
	)
		return 2;
	return 1;
}

/** grapheme 粒度分段器（模块级单例）：ZWJ 家庭 emoji 与肤色修饰符必须整簇计宽，拆开会多算列 */
const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });
/** 词粒度：折行回退用；CJK 没有空格（word 粒度仍给出词界），纯空格则勉强仍切到分隔符上 */
const wordSegmenter = new Intl.Segmenter(undefined, { granularity: "word" });

/** 单 grapheme 列宽：pi-tui 可用即委托其 `visibleWidth`（整簇 RGI 口径），否则逐码点累加 `charWidth` */
function graphemeWidth(seg: string): number {
	const pi = piWidth();
	if (pi) return pi(seg);
	let width = 0;
	for (const ch of seg) width += charWidth(ch.codePointAt(0) as number);
	return width;
}

/**
 * 剥掉 ANSI 转义序列后的终端显示列宽：pi-tui 可用时直接委托其 `visibleWidth`
 * （ANSI 由它自行剥离）；否则先 `stripAnsi` 全剥（SGR/CSI/OSC，与 `visibleWidth` 同口径——
 * 旧写法只剥 SGR，`ESC [ 2K` 这类会被当成可见字符计宽），再逐码点累加 `charWidth`
 * （astral 区码点整点计宽），全 ASCII 串等价于 `.length`。
 */
export function plainWidth(text: string): number {
	const pi = piWidth();
	if (pi) return pi(text);
	const stripped = text.indexOf(ESC) === -1 ? text : stripAnsi(text); // 无转义的串免一次正则扫描（折行逐片调用它）
	let width = 0;
	for (let i = 0; i < stripped.length; i += 1) {
		const cp = stripped.codePointAt(i) as number;
		width += charWidth(cp);
		if (cp > 0xffff) i += 1; // astral 码点占 2 个 UTF-16 单元
	}
	return width;
}

/** 截断后补的省略号（本身 1 列，不进宽区间，不影响列宽） */
const ELLIPSIS = "\u2026";

/**
 * ANSI 感知截断：结果剥色后列宽**不超** maxPlain——内容最多 maxPlain-1 列，留 1 列给省略号；
 * 转义序列整体原样保留（绝不剪断），也绝不注入输入里没有的转义；grapheme 聚类判定，
 * 宽字符截断点不落半宽、ZWJ 簇不切半；未超限原样返回。
 * 宽字符落不整时结果可短 1 列（不补空格，补齐是 `padTo` 一类的职责）。
 * 转义识别走 `escapeEnd`：CSI（含 `ESC [ 2K` 这类不以 `m` 结尾的）、OSC（超链接）、
 * 两字节 ESC 序列一律整段保留、不计列宽，与 `stripAnsi`/pi-tui `visibleWidth` 的口径一致。
 */
export function truncateAnsiSafe(text: string, maxPlain: number): string {
	if (maxPlain <= 0) return ELLIPSIS;
	if (plainWidth(text) <= maxPlain) return text;
	const contentMax = maxPlain - 1; // 先留 1 列给省略号，整行才正好 maxPlain
	let out = "";
	let plain = 0;
	let i = 0;
	outer: while (i < text.length) {
		const escAt = text.indexOf(ESC, i);
		if (escAt === i) {
			const end = escapeEnd(text, i);
			if (end === -1) {
				out += text.slice(i); // 未闭合的转义：剩下的原样留着，不冒断序列的风险
				break;
			}
			out += text.slice(i, end); // 整个序列原样保留，不计列宽
			i = end;
			continue;
		}
		const seg = text.slice(i, escAt === -1 ? text.length : escAt);
		i = escAt === -1 ? text.length : escAt;
		for (const { segment } of segmenter.segment(seg)) {
			const step = graphemeWidth(segment);
			if (plain + step > contentMax) continue outer; // 内容已占满，剩下不再取（labeled loop 让逃逸分支 continue 回外层）
			out += segment;
			plain += step;
		}
	}
	return out + ELLIPSIS;
}

/**
 * 按显示列宽截断纯文本（grapheme 聚类 + `charWidth`，留 1 列给省略号）：
 * 放得下原样返回；超限时内容最多 max-1 列，末尾补 `…`，整行显示宽不超 max、宽字符落不整时可短 1 列。
 * ZWJ 组合 emoji 等 grapheme 整簇判定（放得下整簇保留、放不下整簇放弃，不切半）；
 * 这是纯文本截断，结果不会引入输入里没有的转义（带色串保留转义走 `truncateAnsiSafe`）。
 */
export function clipPlain(text: string, max: number): string {
	if (max <= 0) return "";
	if (plainWidth(text) <= max) return text;
	let out = "";
	let width = 0;
	for (const { segment } of segmenter.segment(text)) {
		const step = graphemeWidth(segment);
		if (width + step > max - 1) break; // 留 1 列给省略号
		out += segment;
		width += step;
	}
	return out + ELLIPSIS;
}

/**
 * 按显示列宽折行：**优先委托 pi-tui 的 `wrapTextWithAnsi`**（与宿主长文本同一套断行规则），
 * 拿不到时走手写回退（词边界优先、单个词超宽才逐 grapheme 硬切）。
 *
 * 为什么必须走 pi 的：只按列宽逐字切会把单词拦腰切断（`…/agents.ts` 掉到下一行只剩 `/agents.ts`，
 * 转录里的路径、命令、英文单词全都碎掉），这是窄面板下“文字分割不正常”的根因。
 * 返回的每一行显示列宽**不超** width（CJK/emoji 按 grapheme 整簇，不切半簇）；空串返回 `[""]`。
 * 入参应已删色；带 SGR 也能跑（pi 的实现会继承颜色状态，手写回退同样继承）。
 */
export function wrapAnsi(text: string, width: number): string[] {
	if (width <= 0) return [""];
	if (text.length === 0) return [""];
	const pi = piWrap();
	if (pi) {
		try {
			const lines = pi(text, width).filter((line) => typeof line === "string");
			if (lines.length > 0) return lines;
		} catch {
			/* 宿主实现抽风：退手写 */
		}
	}
	const out: string[] = [];
	for (const hard of text.split("\n")) out.push(...wrapLineLocal(hard.endsWith("\r") ? hard.slice(0, -1) : hard, width));
	return out.length > 0 ? out : [""];
}

/** 折行用的片段：`esc` 是零宽的 SGR 序列，`word` 是要计宽的可见文本 */
type WrapPiece = { esc: string } | { word: string };

/** 把一行切成 SGR 序列与词片段：SGR 不当可见字符参与计宽 */
function tokenizeForWrap(line: string): WrapPiece[] {
	const out: WrapPiece[] = [];
	let i = 0;
	while (i < line.length) {
		const escAt = line.indexOf(ESC, i);
		if (escAt === i) {
			const end = escapeEnd(line, i);
			if (end === -1) {
				out.push({ esc: line.slice(i) });
				break;
			}
			out.push({ esc: line.slice(i, end) }); // 整段原样保留，不切、不计宽
			i = end;
			continue;
		}
		const run = line.slice(i, escAt === -1 ? line.length : escAt);
		for (const { segment } of wordSegmenter.segment(run)) out.push({ word: segment });
		i = escAt === -1 ? line.length : escAt;
	}
	return out;
}

/** 复位序列（`ESC [0m` / `ESC [m`）：之后不再有生效的着色 */
const SGR_RESET = new RegExp(`^${ESC}\\[(?:0)?m$`);

/** `wrapAnsi` 的回退：按词边界累加显示宽度，一行放不下就换行；单词本身超宽才按 grapheme 硬切。
 *
 * - 宽度是**累加**的：每片只量一次。旧写法每次拿 `plainWidth(cur + segment)` 判行满，等于每添一
 *   片就把整行重扫一遍（行长二次方），400 行带色文本要 47ms——这是面板里“文字一多就顿”的来源。
 * - SGR 先摘出来（零宽），换行时把仍在生效的着色重放到下一行开头、行尾补复位，与 pi-tui
 *   `wrapTextWithAnsi` 的“ANSI 状态跨行继承”同口径。旧写法则把 `31m` 之类当可见字符计宽，
 *   带色行会被提前折断。
 */
function wrapLineLocal(line: string, width: number): string[] {
	if (line.length === 0) return [""];
	const out: string[] = [];
	let cur = "";
	let curW = 0;
	let active = ""; // 至今仍生效的 SGR 串：换行后在下一行开头重放
	const flush = () => {
		if (curW > 0) out.push(active.length > 0 ? `${cur}\x1b[0m` : cur);
		cur = active; // 新行继承当前着色
		curW = 0;
	};
	for (const piece of tokenizeForWrap(line)) {
		if ("esc" in piece) {
			cur += piece.esc;
			// 只有 SGR（CSI 以 `m` 结尾）跨行继承；`ESC [ 2K` 这类重放到下一行只会捣乱
			if (SGR_RESET.test(piece.esc)) active = "";
			else if (piece.esc.startsWith(`${ESC}[`) && piece.esc.endsWith("m")) active += piece.esc;
			continue;
		}
		const w = plainWidth(piece.word);
		if (curW + w <= width) {
			cur += piece.word;
			curW += w;
			continue;
		}
		flush();
		if (w > width) {
			for (const { segment: cell } of segmenter.segment(piece.word)) {
				const cw = graphemeWidth(cell);
				if (curW > 0 && curW + cw > width) flush();
				cur += cell;
				curW += cw;
			}
			continue;
		}
		cur += piece.word;
		curW = w;
	}
	flush();
	return out.length > 0 ? out : [""];
}
