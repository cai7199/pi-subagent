/**
 * tool-path.ts — 把工具参数里的路径洗成内置 read/write 认的写法
 *
 * 内置工具的路径前缀处理在 core 内部，import 不到，只能按观察到的行为对齐：
 * @ 前缀、全角空格等非 ASCII 空格、win32 的 /c/... 与 file:// URI。
 *
 *   normalizeToolPath  只洗写法，不绝对化
 *   toolPath           洗完之后按 cwd 绝对化；非法输入抛错
 *   readPath           在 toolPath 之上试核心的文件名变体（AM/PM 窄空格、NFD、弯引号）
 */
import { lstatSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expandTilde } from "./paths.ts";

export function normalizeToolPath(input: string): string {
	let value = input.replace(/[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g, " ");
	if (value.startsWith("@")) value = value.slice(1);
	if (process.platform === "win32" && value.startsWith("/") && !value.startsWith("//") && !value.includes("\\")) {
		const drive = value.match(/^\/(?:mnt\/|cygdrive\/)?([a-z])(?:\/(.*))?$/i);
		if (drive) value = `${drive[1].toUpperCase()}:\\${drive[2]?.replaceAll("/", "\\") ?? ""}`;
	}
	if (/^file:\/\//.test(value)) return fileURLToPath(value);
	return expandTilde(value);
}

export function toolPath(input: unknown, cwd: string): string {
	if (typeof input !== "string" || !input || input.includes("\0")) throw new Error("Invalid file path");
	return resolve(normalizeToolPath(cwd), normalizeToolPath(input));
}

/** 核心在不命中时会尝试的文件名变体（AM/PM 窄空格、NFD、弯引号），读取侧要与它对齐。 */
export function readPath(input: unknown, cwd: string): string {
	const absolute = toolPath(input, cwd);
	const candidates = [
		absolute,
		absolute.replace(/ (AM|PM)\./gi, "\u202F$1."),
		absolute.normalize("NFD"),
		absolute.replace(/'/g, "\u2019"),
		absolute.replace(/'/g, "\u2019").normalize("NFD"),
	];
	for (const candidate of candidates) {
		try {
			lstatSync(candidate);
			return candidate;
		} catch {
			continue;
		}
	}
	return absolute;
}
