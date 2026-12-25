/**
 * paths.ts — 路径比较键、包含关系、用户路径展开
 *
 * 比较键只留一份实现：以前 repo-ensure 与 write-guard 各有一份 pathKey，
 * 尾部斜杠与大小写的规则并不一致，谁先改谁先出错。
 *
 *   pathKey         比较用键：绝对化 + realpath + 去尾斜杠 + win32 小写
 *   inside          child 是否就是 ancestor 或落在它里面
 *   expandUserPath  用户给的配置路径：去引号、展开 ~、相对 cwd 绝对化
 *   expandTilde     只做 ~ 展开，供 normalizeToolPath 复用
 */
import { existsSync, realpathSync } from "node:fs";
import { access, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, parse, resolve, sep } from "node:path";

/** 比较用键：绝对化、解析符号链接、去掉尾部斜杠、Windows 下统一小写。 */
export function pathKey(input: string): string {
	const absolute = resolve(input);
	let value: string;
	try {
		value = realpathSync.native(absolute);
	} catch {
		// 路径（尾部）尚不存在时：realpath 会整条失败、留下表面路径，
		// 预建的 junction 就能借此绕开 inside()。改走缺失尾段的锚定解析。
		value = resolveMissingTail(absolute);
	}
	const root = parse(value).root;
	const trimmed = value.length > root.length ? value.replace(/[\\/]+$/, "") : value;
	return process.platform === "win32" ? trimmed.toLowerCase() : trimmed;
}

/** 异步版 pathKey：语义与 pathKey 一致，用于异步工具钩子的热路径，避免同步 realpath/access。 */
export async function pathKeyAsync(input: string): Promise<string> {
	const absolute = resolve(input);
	let value: string;
	try {
		value = await realpath(absolute);
	} catch {
		value = await resolveMissingTailAsync(absolute);
	}
	const root = parse(value).root;
	const trimmed = value.length > root.length ? value.replace(/[\\/]+$/, "") : value;
	return process.platform === "win32" ? trimmed.toLowerCase() : trimmed;
}

/**
 * absolute 的 realpath 失败时（最常见：尾段尚不存在）：
 * 沿 dirname 上溯到最深的已存在祖先，解析它的 junction/symlink，
 * 再把缺失的尾段逐段拼回去。祖先解析也失败时退回表面路径，不劣于旧行为。
 */
function resolveMissingTail(absolute: string): string {
	const root = parse(absolute).root;
	const missing: string[] = [];
	let cursor = absolute;
	while (cursor.length > root.length && !existsSync(cursor)) {
		missing.unshift(basename(cursor));
		cursor = dirname(cursor);
	}
	let anchored = cursor;
	try {
		anchored = realpathSync.native(cursor);
	} catch {
		/* 祖先解析也失败（权限等）时退回表面路径，不劣于旧行为 */
	}
	return missing.length > 0 ? join(anchored, ...missing) : anchored;
}

async function resolveMissingTailAsync(absolute: string): Promise<string> {
	const root = parse(absolute).root;
	const missing: string[] = [];
	let cursor = absolute;
	while (cursor.length > root.length) {
		try {
			await access(cursor);
			break;
		} catch {
			missing.unshift(basename(cursor));
			cursor = dirname(cursor);
		}
	}
	let anchored = cursor;
	try {
		anchored = await realpath(cursor);
	} catch {
		/* 祖先解析也失败（权限等）时退回表面路径，不劣于旧行为 */
	}
	return missing.length > 0 ? join(anchored, ...missing) : anchored;
}

/**
 * child 是否就是 ancestor 或落在它里面。
 * 两边都先取比较键，已经 realpath 过：junction/symlink 指向外面时判否。
 */
export function inside(child: string, ancestor: string): boolean {
	const a = pathKey(ancestor);
	const c = pathKey(child);
	return c === a || c.startsWith(a.endsWith(sep) ? a : a + sep);
}

/** 只展开开头的 ~：返回路径写法，不做绝对化，不碰引号和空格。 */
export function expandTilde(input: string): string {
	const value = input;
	if (value === "~") return homedir();
	if (value.startsWith("~/") || value.startsWith("~\\")) return join(homedir(), value.slice(2));
	return value;
}

/** 用户给的路径：去成对引号、展开 ~、相对路径按 cwd 绝对化。 */
export function expandUserPath(input: string, cwd = process.cwd()): string {
	const raw = String(input ?? "").trim().replace(/^"(.*)"$/s, "$1").replace(/^'(.*)'$/s, "$1");
	const value = expandTilde(raw);
	return isAbsolute(value) ? resolve(value) : resolve(cwd, value);
}
