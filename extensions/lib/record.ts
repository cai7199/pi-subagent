/**
 * lib/record.ts — 「是不是纯对象」判定（本地扩展共享）。
 *
 * 同一函数曾在 mcp-lazy 的 policy/cache/manager、subagent/net-policy、prompt-diet/validate
 * 各存一份（五处逐字相近、均未导出）。mcp-lazy 与 subagent 的四处收成这一份
 * （两者基线就静态 import ../lib/*，不碰边界）；prompt-diet 的副本保留——该目录
 * 约定「整体拷出去可加载、除惰性动态 import 外不得静态 import ../lib/」（见其 AGENTS.md），
 * 硬 import 会让无 lib/ 的独立拷副本直接崩（“copied dir without lib/”测试已证）。
 */

export function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
