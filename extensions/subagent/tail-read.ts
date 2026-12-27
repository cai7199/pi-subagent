/**
 * 文件尾部字节读取：F2 面板对「重启恢复型任务」的转录预览只要 output.md 末尾十几行，
 * 而 output.md 会随任务长跑长到 MB 级；旧路径（tailOfFile → readFileSync）每次把整文件
 * 同步读进内存，纯浪费。
 *
 * 口径：
 * - 只读最后 `maxBytes` 字节（更小的文件读全量）；切点不对齐换行时窗口首行是半行，
 *   直接丢弃（半切的多字节字符也落在被丢的这行里，不留 U+FFFD）。
 * - 返回末 `n` 行 + `truncated` 标志；「截断时前缀一个 …」由调用方按注入的 tailLines
 *   口径自行拼接，本模块不做文本装饰。
 * - size/read 实现可注入（单测用构造数据断言「只读了尾部字节」）；缺省是 fs 同步实现
 *   （open/fstat/readSync 只碰尾部区间，读完即关）。
 */

import { closeSync, fstatSync, openSync, readSync } from "node:fs";

/** 尾部读的字节上限：15 行预览宽裕（output 正文单行可到几十 KB，整段粘贴也装得下） */
export const TAIL_PREVIEW_MAX_BYTES = 128 * 1024;

/** 尾部区间读取器：同步返回 [offset, offset + length) 的文本，失败返回 undefined */
export type TailByteReader = (file: string, offset: number, length: number) => string | undefined;
/** 文件大小读取器：返回字节数，失败返回 undefined */
export type FileSizeReader = (file: string) => number | undefined;

/** 缺省 fs 实现：文件大小 */
function fsSize(file: string): number | undefined {
	try {
		const fd = openSync(file, "r");
		try {
			return fstatSync(fd).size;
		} finally {
			closeSync(fd);
		}
	} catch {
		return undefined;
	}
}

/** 缺省 fs 实现：只读 [offset, offset + actual)，绝不整文件 */
function fsTail(file: string, offset: number, length: number): string | undefined {
	let fd: number | undefined;
	try {
		fd = openSync(file, "r");
		const actual = Math.min(length, Math.max(0, fstatSync(fd).size - offset));
		if (actual <= 0) return "";
		const buf = Buffer.alloc(actual);
		const n = readSync(fd, buf, 0, actual, offset);
		return n <= 0 ? "" : buf.subarray(0, n).toString("utf8");
	} catch {
		return undefined;
	} finally {
		if (fd !== undefined) {
			try {
				closeSync(fd);
			} catch {
				/* 句柄已关/失效，忽略 */
			}
		}
	}
}

export interface ReadTailOptions {
	/** 字节上限（缺省 TAIL_PREVIEW_MAX_BYTES） */
	maxBytes?: number;
	/** 注入大小读取（单测用） */
	sizeOf?: FileSizeReader;
	/** 注入尾部区间读取（单测用） */
	read?: TailByteReader;
}

export interface TailLinesResult {
	/** 末 `n` 行（不足 `n` 行给全量；首尾空行被剥掉，与 tailLines 的 trim 口径一致） */
	lines: string[];
	/** 文件总行数大于 `n`（或只读得到尾部、且切点把上行截断）：调用方自行前缀 "…" */
	truncated: boolean;
}

/**
 * 读文件尾部，返回末 `n` 行；只读最后 maxBytes 字节，不整文件读入。
 * - 文件不存在/不可读 → undefined（与 tailOfFile 的「拿不到给空」口径一致）；
 * - 切点不在换行上时，窗口首行是半行：丢弃，只取完整行；
 * - 完整行超过 `n` 行保留末 `n` 行并 truncated = true。
 */
export function readTailLines(file: string, n: number, opts?: ReadTailOptions): TailLinesResult | undefined {
	const maxBytes = opts?.maxBytes ?? TAIL_PREVIEW_MAX_BYTES;
	const sizeOf = opts?.sizeOf ?? fsSize;
	const read = opts?.read ?? fsTail;
	const size = sizeOf(file);
	if (size === undefined) return undefined;
	const offset = Math.max(0, size - maxBytes);
	const text = read(file, offset, size - offset);
	if (text === undefined) return undefined;
	const headCut = offset > 0;
	let window = text.split(/\r?\n/);
	if (headCut) window = window.slice(1); // 首行是半行：整行不完整（且多字节字符可能被切半），直接丢
	// 文件以换行结尾时 split 会多出一个末尾空串：它不是一行内容，不占 n 行名额。
	while (window.length > 0 && window[window.length - 1] === "") window.pop();
	// 切了头就一定是截断：窗口外的内容没读到，跟剩几行无关（旧判据只看 window.length===n，
	// 剩余行数少于 n 时会错报“未截断”，调用方就不加省略号，读者误以为看到了全部输出）
	const truncated = headCut || window.length > n;
	const complete = window.length > n ? window.slice(-n) : window;
	// tailLines 的 trim 口径：块首尾空白行剥掉
	const body = complete.join("\n").trim();
	return { lines: body ? body.split(/\r?\n/) : [], truncated };
}
