/**
 * 状态行的右侧文本注册表 + 一行两侧拼合（本地扩展共用）。
 *
 * 右侧文本不再单独占一行：注册方（subagent）把着色好的摘要串推进来，
 * 显示方（todo widget）用 `composeRow` 把它拼到自己标题行的右侧。
 * 注册与显示分属两个扩展，靠这个注册表传值，不经过第三方、不碰 pi 页脚。
 *
 * 注册表必须挂在 globalThis 上（键 Symbol.for("pi-local:status-row")）：宿主为每个扩展加载
 * 独立的模块副本（实测两个扩展拿到的 status-row 模块实例不同），模块级变量在跨扩展时各自一份。
 * 用 globalThis 让同一进程内所有副本共享同一个对象；print/ACP 下注册表只存不显示
 * （没有 TUI 时 todo widget 不挂载），没有跨进程问题。
 */
import { plainWidth, stripSgr, truncateAnsiSafe } from "./ansi-width.ts";

type ConsumerProbe = () => boolean | undefined;
type Registry = {
	rightText?: string;
	redraws: Set<() => void>;
	consumers: Set<ConsumerProbe>;
	changes: Set<() => void>;
};

const REG_KEY = Symbol.for("pi-local:status-row");
const globalRegRecord = globalThis as unknown as Record<symbol, Registry>;
if (globalRegRecord[REG_KEY] === undefined) {
	globalRegRecord[REG_KEY] = { redraws: new Set(), consumers: new Set(), changes: new Set() };
}
const REG: Registry = globalRegRecord[REG_KEY];
// 旧版本运行时可能留下没有 consumers/changes 字段的注册表；补齐而不是整块替换，保留已有的 rightText / redraws。
REG.consumers ??= new Set();
REG.changes ??= new Set();

/** 推一行右侧文本（着色 ANSI 串，可带提示后缀）；undefined = 清空。存后即通知所有重画回调。 */
export function setRightText(text: string | undefined): void {
	REG.rightText = text;
	for (const fn of [...REG.redraws]) {
		try {
			fn();
		} catch (err) {
			// 单个订阅者抛错只记一条，不截断后续通知
			console.error("[status-row] 重画回调失败", err);
		}
	}
}

/** 当前右侧文本；没有（或已清空）为 undefined。 */
export function getRightText(): string | undefined {
	return REG.rightText;
}

/**
 * 显示端（todo widget）登记“我会消费右侧文本”，返回注销函数。
 *
 * subagent 用 `hasStatusRowConsumer()` 判断把摘要推进注册表，还是自己挂一行
 * （只装发布包 pi-subagent、没装 todo 时显示不能跟着消失）。
 *
 * probe 返回三态：true = 正在显示；false = 运行期还活着但暂时不显示（例如 todo 空表把 widget 摘了）；
 * undefined（或抛错）= 运行期已死。暂时不显示的登记要保留，等它重新挂载后继续生效；
 * 只有死登记才清掉——`/reload` 换掉扩展运行期而 shutdown 钩子没跑到时靠这条兜底。
 */
export function claimStatusRow(probe: ConsumerProbe = () => true): () => void {
	REG.consumers.add(probe);
	return () => {
		REG.consumers.delete(probe);
	};
}

/**
 * 订阅“显示端挂载状态变了”（todo 挂上/摘下 widget 时通知）。
 * 推送方据此立刻在右侧文本与自挂 widget 之间切换，不必等下一次 tick。返回解绑函数。
 */
export function bindStatusRowChange(fn: () => void): () => void {
	REG.changes.add(fn);
	return () => {
		REG.changes.delete(fn);
	};
}

/** 通知显示端状态变化；单个回调抛错只记日志，不截断后续。 */
export function notifyStatusRowChange(): void {
	for (const fn of [...REG.changes]) {
		try {
			fn();
		} catch (err) {
			console.error("[status-row] 状态变化回调失败", err);
		}
	}
}

/** 是否至少有一个正在显示的右侧文本消费方。死登记在这里顺手清掉，暂时不显示的保留。 */
export function hasStatusRowConsumer(): boolean {
	for (const probe of [...REG.consumers]) {
		let state: boolean | undefined;
		try {
			state = probe();
		} catch {
			state = undefined;
		}
		if (state === undefined) {
			REG.consumers.delete(probe);
			continue;
		}
		if (state) return true;
	}
	return false;
}

/**
 * 绑一个重画回调（显示方在 TUI 里拿到 requestRender 时调）。
 * 返回注销函数；重复绑定同一函数是幂等的。
 */
export function bindRedraw(fn?: () => void): () => void {
	if (fn) REG.redraws.add(fn);
	return (): void => {
		if (fn) REG.redraws.delete(fn);
	};
}

const HINT_FULL = "F2 open";
const HINT_MINI = "F2";
/** mini 提示 + 两格空白 = 4 列：整行剥色宽比这还窄时提示整段丢弃，截标题没有意义 */
const HINT_MINI_FLOOR = 4;
/** 右侧留白：右段末列落在 width-1-RIGHT_INSET；全部布局按扣掉留白后的有效宽度计算 */
const RIGHT_INSET = 3;

/**
 * 替换尾部提示：保留提示后面的 ANSI 收尾（主题着色会在 `F2 open` 后带 `ESC[22;39m` 等 reset），
 * 不能要求原文以裸 `F2 open` 结尾，否则会把整串当基串再追加降级提示，显示成 `F2 openF2`。
 */
function swapHint(text: string, step: string): string {
	const i = text.lastIndexOf(HINT_FULL);
	if (i < 0) return text;
	return `${text.slice(0, i)}${step}${text.slice(i + HINT_FULL.length)}`;
}

/**
 * 把左右两段拼成一行（右侧优先保留，行尾留固定右侧留白 RIGHT_INSET）：
 * - 右侧自带 `F2 open` 提示后缀：放得下左侧就保全文，放不下降成 `F2`；
 *   剥色宽比 mini+空白（HINT_MINI_FLOOR）还窄才丢提示。
 * - 左侧先做 ANSI 安全截断腾位；截完仍放不下（右侧比有效宽度还宽）就整段去掉，右侧继续右对齐。
 * - 只留右侧时左补空格右对齐到有效宽度（剥色算宽），补不满补 0 不截断。
 * - 布局（可用宽度/降级阈值/左侧截断/两段间距）全部按扣掉右侧留白后的有效宽度计算：
 *   右段末列落在 width-1-RIGHT_INSET，尾部再补 RIGHT_INSET 列空格，整行剥色宽固定 width
 *   （右侧自身溢出有效宽度时例外，不补留白）。只有左侧时仍按整行 width 尾部补空格（无右段不留白）。
 * - 两边都空返回 []。
 *
 * paint 只收不用：两侧文本都由各自扩展着色好再进来，拼合层不再重新着色。
 */
export function composeRow(left: string, right: string, width: number, _paint?: unknown): string[] {
	if (plainWidth(left) === 0 && plainWidth(right) === 0) return [];
	// 行尾保留固定右侧留白：可用宽度/降级阈值/截断/间距都按有效宽度算
	const effective = width - RIGHT_INSET;
	let rightOut = right;
	if (stripSgr(right).endsWith(HINT_FULL)) {
		if (plainWidth(left) + plainWidth(right) <= effective) {
			rightOut = right; // 左侧放得下：提示保全文
		} else if (effective >= HINT_MINI_FLOOR) {
			rightOut = swapHint(right, HINT_MINI); // 降级键名
		} else {
			rightOut = swapHint(right, ""); // 太窄：丢提示
		}
	}
	const hasRight = plainWidth(rightOut) > 0;
	// 左段贴第 0 列、右段末列到 effective-1（= width-1-RIGHT_INSET）、中间空格填满；
	// 右优先保留：右侧自身比有效宽度还宽（available < 0）时整段去掉左侧，让右侧左溢出。
	const available = effective - plainWidth(rightOut);
	let leftOut = "";
	if (available > 0) leftOut = plainWidth(left) <= available ? left : truncateAnsiSafe(left, available);
	// pad 是两段之间的中段填充：截断后为 0（中间不留空）、右对齐时为前导、纯左时按整行 width
	// 尾部补满（无右段不留白），绝不把左段推到右边缘；整行剥色宽固定为 width（右侧自身溢出除外）。
	const pad = hasRight
		? Math.max(0, effective - plainWidth(leftOut) - plainWidth(rightOut))
		: Math.max(0, width - plainWidth(leftOut));
	let body = `${leftOut}${" ".repeat(pad)}${rightOut}`;
	// 右侧留白：右段放得进有效宽度（available >= 0）时尾部补 RIGHT_INSET 列空格；
	// 右侧自身溢出（available < 0）时已整段去掉左侧，不补留白，溢出多少算多少。
	if (hasRight && available >= 0) body += " ".repeat(RIGHT_INSET);
	return [body];
}
