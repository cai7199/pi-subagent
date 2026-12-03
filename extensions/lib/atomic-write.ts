/**
 * lib/atomic-write.ts — 「先写同目录 tmp 再 rename」的原子落盘（本地扩展共用）。
 *
 * 同一套写法原先散在三处：prompt-diet 的 `writeFileAtomic`、thinking-fold 的 `saveConfig`、
 * subagent 的 `writeJson`。三处的坑是一样的：裸 `writeFileSync` 是「先截断再写」，
 * 共享目录里另一个进程（父会话 / 子代理 / 另一个实例）读到一半就会解析失败，
 * 而读侧普遍把解析失败吞成「文件不存在」——半截内容于是被当成「没有」。
 * rename 在同一分区上是原子的，所以「要么旧内容，要么新内容」，不会出现半截。
 *
 * tmp 名里带 pid + 时间 + 随机段：同 pid 同毫秒的两次写、或两个实例同时保存，不会撞同一个 tmp。
 * 与 lib 其余模块同约定：不落盘到固定路径、不读 env，路径一律由调用方传入。
 */
import { mkdirSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

/** 写同目录 tmp 再 rename 覆盖；失败清掉 tmp 残骸后把原错误抛出去（吞不吞由调用方决定）。 */
export function writeFileAtomic(file: string, data: string | Uint8Array, encoding: BufferEncoding = "utf8"): void {
	const tmp = `${file}.${process.pid}.${Date.now().toString(36)}.${Math.random().toString(16).slice(2)}.tmp`;
	try {
		writeFileSync(tmp, data, encoding);
		renameSync(tmp, file);
	} catch (error) {
		try {
			unlinkSync(tmp);
		} catch {
			/* tmp 可能压根没建出来，或已经 rename 掉；清理失败不该盖住原错误 */
		}
		throw error;
	}
}

/** JSON 落盘：两空格缩进 + 结尾换行（仓库里所有 `*.json` 的统一外观）。 */
export function writeJsonAtomic(file: string, value: unknown, indent = 2): void {
	writeFileAtomic(file, `${JSON.stringify(value, null, indent)}\n`);
}

/** 先确保父目录存在（`mkdir -p` 语义，已存在不报错）再原子写 JSON。 */
export function writeJsonAtomicInNewDir(file: string, value: unknown, indent = 2): void {
	const dir = dirname(file);
	if (dir !== "" && dir !== ".") mkdirSync(dir, { recursive: true });
	writeJsonAtomic(file, value, indent);
}
