/**
 * lib/env.ts — 整数型环境变量的统一读法（本地扩展共用）。
 *
 * 同一份读法原先在 lib/auto-collapse.ts 的 autoCollapseMs 与 todo.ts 的 foldDoneMs 各写一遍
 *（两边注释还互指「写法一致」）。收成这一份：trim → 空/缺省回落 fallback → 只认十进制整数
 *（/^\-?\d+$/，十六进制 0x10、下划线 1_000、科学计数 1e2 一律回落 fallback，不再靠 Number 兜底）；
 * 0 与负整数都如实返回（调用方拿它们表示「关闭」），非十进制整数的写法一律回落。
 * 与 lib 其余模块同约定：不在顶层读 process.env，env 由调用方作参数传入（单测注入也靠它）。
 */

/** 读整数型环境变量：规则见文件头。`name` 是 env 键名（如 `PI_WIDGET_AUTOCOLLAPSE_MS`）。 */
export function readEnvInt(env: Record<string, string | undefined>, name: string, fallback: number): number {
	const raw = env[name]?.trim();
	if (raw === undefined || raw === "") return fallback;
	if (!/^-?\d+$/.test(raw)) return fallback;
	return Number(raw);
}
