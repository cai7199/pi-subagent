/** 居中浮层的终端按键、宽度和边框。 */
import type { Theme } from "./host.ts";
import { plainWidth, truncateAnsiSafe } from "./ansi-width.ts";

/** 常见按键的 legacy 编码：终端没进扩展键盘模式时，一个键就是一个字节或一段固定序列 */
const KEY_SEQUENCES: Record<string, readonly string[]> = {
	escape: ["\x1b"],
	return: ["\r", "\n"],
	up: ["\x1b[A", "\x1bOA"],
	down: ["\x1b[B", "\x1bOB"],
	left: ["\x1b[D", "\x1bOD"],
	right: ["\x1b[C", "\x1bOC"],
	home: ["\x1b[H", "\x1bOH", "\x1b[1~", "\x1b[7~"],
	end: ["\x1b[F", "\x1bOF", "\x1b[4~", "\x1b[8~"],
	pageUp: ["\x1b[5~"],
	pageDown: ["\x1b[6~"],
};

/**
 * 扩展键盘模式下有歧义的键不再发 legacy 序列，只认上面那张表就会整片失聪——最刺眼的是 esc 关不掉面板。
 *
 * pi 启动时先问终端「支不支持 kitty 键盘协议」：支持就推 flags=7（消歧义 + 事件类型 + 备用键），
 * 有歧义的键改发 CSI-u（`\x1b[27u` = esc、`\x1b[13u` = 回车、`\x1b[57414u` = 小键盘回车）；
 * 不支持则退回 xterm modifyOtherKeys=2，改发 `\x1b[27;1;27~` 这种带修饰位的写法。两条路都得认。
 *
 * 码位取自 kitty 规范的私有保留区（57344 起是功能键），这里只列面板用到、且不带修饰的键。
 */
const KEY_CODEPOINTS: Record<string, readonly number[]> = {
	escape: [27],
	return: [13, 57414],
	up: [57352],
	down: [57353],
	left: [57350],
	right: [57351],
	home: [57356],
	end: [57357],
	pageUp: [57354],
	pageDown: [57355],
};

/**
 * 把扩展编码拆成「码位 + 修饰位 + 事件类型」，不是扩展编码返回 undefined。
 * 修饰位按 1 起算（没按修饰键是 1），所以减 1 才是「有没有修饰」（锁定位见 MODIFIER_MASK）；
 * 事件类型 1 按下、2 重复、3 松开（kitty flag 2），松开不算按键，由调用方过滤。
 */
function parseExtendedKey(data: string): { codepoint: number; modifier: number; event: number } | undefined {
	// kitty CSI-u：\x1b[27u ｜ \x1b[27;1u ｜ \x1b[27;1:3u ｜ \x1b[27:27;1u（冒号后依次是备用键位、基准键位、事件类型）
	const kitty = /^\x1b\[(\d+)(?::\d*)?(?::\d+)?(?:;(\d+))?(?::(\d+))?u$/.exec(data);
	if (kitty) {
		return { codepoint: Number(kitty[1]), modifier: Number(kitty[2] ?? 1) - 1, event: Number(kitty[3] ?? 1) };
	}
	// xterm modifyOtherKeys：\x1b[27;<修饰>;<码位>~
	const other = /^\x1b\[27;(\d+);(\d+)~$/.exec(data);
	if (other) return { codepoint: Number(other[2]), modifier: Number(other[1]) - 1, event: 1 };
	return undefined;
}

/**
 * kitty 的修饰位里还塞了「锁定键状态」：64 = CapsLock、128 = NumLock。它们不是用户按下的修饰键，
 * 却是实打实会出现的位——开着 NumLock 时单独的 esc 会发成 `\x1b[27;129u`（129-1=128）。
 * 按「修饰位必须为 0」判，整片按键就会失聪：面板明明收到 esc 却当带修饰的键丢掉，看上去就是 esc 关不掉。
 * 只认低 6 位（shift 1 / alt 2 / ctrl 4 / super 8 / hyper 16 / meta 32），锁定位一律忽略。
 */
const MODIFIER_MASK = 0b111111;

/** `CSI 1 ; 修饰 : 事件 A/B/C/D` 里的方向字母 */
const CSI_ARROW_KEYS: Record<string, string> = { A: "up", B: "down", C: "right", D: "left" };
/** `CSI n ~` / `CSI n ; 修饰 : 事件 ~` 里面板用到的几个编号（同 pi-tui 的 FUNCTIONAL_CODEPOINTS） */
const CSI_TILDE_KEYS: Record<string, string> = { "1": "home", "4": "end", "5": "pageUp", "6": "pageDown", "7": "home", "8": "end" };

/**
 * 解出「带修饰位/事件号的 legacy CSI」——**长按失效的正主**。
 *
 * kitty 推 flags=7（消歧义 + 事件类型 + 备用键）后，方向键不会改走 CSI-u，
 * 而是在 legacy 形式上补两个参数：`CSI 1 ; 修饰 : 事件 A/B/C/D`。
 * 于是同一个下方向键会发三种写法：按下 `\x1b[B`、连发 `\x1b[1;1:2B`、松开 `\x1b[1;1:3B`。
 *
 * 下面两张旧表（KEY_SEQUENCES 的 legacy 序列、KEY_CODEPOINTS 的 CSI-u 码位）只盖住“按下”：
 * 按住不放的每一个连发事件都落不到任何一张表里——表现就是“短按能滚、长按一动不动”。
 * 形状与 pi-tui/dist/keys.js:470-519 保持一致（它的箭头/HomeEnd/功能键三条正则），
 * 因为那是编辑器和其它面板长期在用的口径；形状对不上就是整片失聪。
 */
function parseCsiKey(data: string): { key: string; modifier: number; event: number } | undefined {
	const arrow = /^\x1b\[1;(\d+)(?::(\d+))?([ABCD])$/.exec(data);
	if (arrow) return { key: CSI_ARROW_KEYS[arrow[3]], modifier: Number(arrow[1]) - 1, event: Number(arrow[2] ?? 1) };
	const homeEnd = /^\x1b\[1;(\d+)(?::(\d+))?([HF])$/.exec(data);
	if (homeEnd) return { key: homeEnd[3] === "H" ? "home" : "end", modifier: Number(homeEnd[1]) - 1, event: Number(homeEnd[2] ?? 1) };
	// `\x1b[27;1;27~`（xterm modifyOtherKeys）到这里不匹配：它多一段 `;27`，由 parseExtendedKey 负责。
	const tilde = /^\x1b\[(\d+)(?:;(\d+))?(?::(\d+))?~$/.exec(data);
	if (tilde) {
		const key = CSI_TILDE_KEYS[tilde[1]];
		if (key !== undefined) return { key, modifier: Number(tilde[2] ?? 1) - 1, event: Number(tilde[3] ?? 1) };
	}
	return undefined;
}

/** 面板的键都不带修饰；松开（事件 3）不算按键。锁定位在修饰位里，先过掉。 */
const isPlainPress = (modifier: number, event: number): boolean => (modifier & MODIFIER_MASK) === 0 && event !== 3;

/** 一条终端输入是否等于某个键名。导出供用例锁住各种终端编码（legacy / CSI-u / 带事件位的 legacy）。 */
export function matchesKey(data: string, key: string): boolean {
	const seq = KEY_SEQUENCES[key];
	if (seq !== undefined) {
		if (seq.includes(data)) return true;
	} else if (data === key) {
		return true;
	}
	const codepoints = KEY_CODEPOINTS[key];
	if (codepoints !== undefined) {
		const ext = parseExtendedKey(data);
		if (ext !== undefined && isPlainPress(ext.modifier, ext.event) && codepoints.includes(ext.codepoint)) return true;
	}
	const csi = parseCsiKey(data);
	return csi !== undefined && csi.key === key && isPlainPress(csi.modifier, csi.event);
}

// 浮层宽度：把最终显示宽度交给 overlayOptions.width，render() 按收到的宽度画框。
// 两处必须是同一个数（pi 按前者摆面板、按后者要内容，不一致就会出现「边框在左、面板伸到右边」）
export const PANEL_MAX_WIDTH = 94;
export const PANEL_MIN_WIDTH = 40;
/** 面板占终端列数的比例：留出两侧余量，不做全宽 */
const PANEL_WIDTH_RATIO = 0.84;

/** 终端列数 → 浮层宽度，超窄终端由调用方按可用列数再收窄。 */
export function panelWidth(cols: number): number {
	return Math.max(PANEL_MIN_WIDTH, Math.min(PANEL_MAX_WIDTH, Math.floor(cols * PANEL_WIDTH_RATIO)));
}

/** 夹紧到 [PANEL_MIN_WIDTH, PANEL_MAX_WIDTH]：render() 拿到的宽度未必是 panelWidth 算出来的 */
export function clampPanelWidth(width: number): number {
	return Math.max(PANEL_MIN_WIDTH, Math.min(width, PANEL_MAX_WIDTH));
}

/** 裁/补到正好 width 列：画框的每一行都必须过这一关，否则 pi 会自己折行把框撑变形 */
export function fitLine(text: string, width: number): string {
	if (width <= 0) return "";
	// 超限才截断（truncateAnsiSafe 留 1 列给省略号，宽字符边界处可能只裁到 width-1），不够宽就补空格兜满
	const w = plainWidth(text);
	const cut = w >= width ? truncateAnsiSafe(text, width) : text;
	const cw = plainWidth(cut);
	return cw >= width ? cut : cut + " ".repeat(width - cw);
}

export function panelFrame(th: Theme, width: number, lines: string[], title: string, hint: string): string[] {
	if (width < 3) return [fitLine(title, width)];
	const inner = width - 2;
	const border = (s: string) => th.fg("border", s);
	const out: string[] = [];
	out.push(border(`╭${"─".repeat(inner)}╮`));
	out.push(border("│") + fitLine(` ${title}`, inner) + border("│"));
	// 先定宽再拼边框：fitLine 对带颜色的串走 ANSI 感知截断，转义序列不会被剪断
	for (const line of lines) out.push(border("│") + fitLine(line, inner) + border("│"));
	out.push(border("│") + fitLine(` ${th.fg("dim", hint)}`, inner) + border("│"));
	out.push(border(`╰${"─".repeat(inner)}╯`));
	return out;
}
