/**
 * tool-path.ts — 把工具参数里的路径洗成内置 read/write 认的写法
 *
 * 内置文件工具的路径处理在 core 内部、import 不到，只能按观察到的行为对齐。Pi 1.11 的
 * dist/utils/paths.js 删掉了 stripAtPrefix 与 normalizeUnicodeSpaces：开头的 `@` 与
 * Unicode 空格（含全角 U+3000）原样保留，write 按写下的路径解析；read/edit/ls/grep/find
 * 按 readCandidates 顺序试（见 readPath），cwd 从不被改写。
 *
 *   normalizeToolPath  只洗写法，不绝对化（保留 @ 前缀与 Unicode 空格）
 *   toolPath           洗完按 cwd 绝对化；非法输入抛错
 *   readPath           按 1.11 readCandidates 顺序试候选，取第一个存在的路径
 */
import { lstatSync } from "node:fs";
import { lstat } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expandTilde } from "./paths.ts";

const UNICODE_SPACES = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g;

export function normalizeToolPath(input: string): string {
	let value = input;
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

/**
 * Pi 1.11 内置 read/edit/ls/grep/find 的 readCandidates 顺序：
 * 原样拼写 -> 变体（AM/PM 窄不换行空格 U+202F、NFD、弯引号 U+2019）
 * -> 再把 Unicode 空格（U+00A0、U+2000–U+200A、U+202F、U+205F、U+3000）换成 ASCII 空格后的同一组变体。
 */
function readPathCandidates(input: unknown, cwd: string): { fallback: string; candidates: string[] } {
	const fallback = toolPath(input, cwd);
	const raw = input as string;
	const baseDir = normalizeToolPath(cwd);
	const variants = (base: string) => [
		base,
		base.replace(/ (AM|PM)\./gi, "\u202F$1."),
		base.normalize("NFD"),
		base.replace(/'/g, "\u2019"),
		base.replace(/'/g, "\u2019").normalize("NFD"),
	];
	// 只变“模型写下的那段拼写”，不把 cwd 一起换空格（Pi 1.11 readCandidates 同样只变 given spelling）。
	const seed = raw.startsWith("file://") ? fileURLToPath(raw) : raw;
	const seen = new Set<string>();
	const candidates: string[] = [];
	for (const spelling of [...variants(seed), ...variants(seed.replace(UNICODE_SPACES, " "))]) {
		const candidate = resolve(baseDir, normalizeToolPath(spelling));
		if (seen.has(candidate)) continue;
		seen.add(candidate);
		candidates.push(candidate);
	}
	return { fallback, candidates };
}

export function readPath(input: unknown, cwd: string): string {
	const { fallback, candidates } = readPathCandidates(input, cwd);
	for (const candidate of candidates) {
		try {
			lstatSync(candidate);
			return candidate;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") return candidate;
		}
	}
	return fallback;
}

/** 异步版 readPath：语义与 readPath 一致，用于 tool_result 等异步钩子，避免同步 lstat。 */
export async function readPathAsync(input: unknown, cwd: string): Promise<string> {
	const { fallback, candidates } = readPathCandidates(input, cwd);
	for (const candidate of candidates) {
		try {
			await lstat(candidate);
			return candidate;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") return candidate;
		}
	}
	return fallback;
}
