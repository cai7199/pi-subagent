/**
 * 让 codemode-only 工具退出 active 工具表。
 *
 * Pi 1.10 的 `/reload` 会沿用 reload 前的 active 工具名（见 agent-session.js `reload()` 与
 * `_applyToolLoadout`：只过滤 `hidden`，不过滤 `codemode`/`deferred`）；因此把工具从 `direct`
 * 改成 `codemode` 后，老会话里它仍被当作已声明工具发给模型（工具描述 + parameters schema 继续占
 * system prompt），新会话才真正只剩 codemode catalog 行。这里在 `session_start` 把它从 active 表剔除。
 *
 * `/tree`（`session_tree`）后宿主还会从 transcript 恢复 active 工具表（agent-session.js），老会话
 * 里旧的 direct 声明（subagent/subagent_ops、ask_user 等）会被重新激活，形成双声明面；因此
 * `session_tree` 也走同一套剔除逻辑。
 */
import type { ExtensionAPI } from "./host.ts";

/**
 * 在 `session_start` 与 `session_tree` 时把 `names` 从 active 工具表剔除。
 *
 * 导出函数名沿用 `dropCodemodeToolsOnSessionStart` 保持调用方（subagent/ask）不变。
 * 无实际变化时不调用 `setActiveTools`（避免无意义的系统提示重写）；
 * 宿主缺 `getActiveTools`/`setActiveTools`（旧宿主）时静默跳过。
 */
export function dropCodemodeToolsOnSessionStart(pi: ExtensionAPI, names: readonly string[]): void {
	const drop = new Set<string>(names);
	const dropFromActiveTable = (): void => {
		const active = typeof pi.getActiveTools === "function" ? pi.getActiveTools() : undefined;
		if (!active || typeof pi.setActiveTools !== "function") return;
		const next = active.filter((name) => !drop.has(name));
		if (next.length !== active.length) pi.setActiveTools(next);
	};
	pi.on("session_start", () => dropFromActiveTable());
	pi.on("session_tree", () => dropFromActiveTable());
}
