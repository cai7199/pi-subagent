/**
 * 让 codemode-only 工具退出 active 工具表。
 *
 * Pi 1.10 的 `/reload` 会沿用 reload 前的 active 工具名（见 agent-session.js `reload()` 与
 * `_applyToolLoadout`：只过滤 `hidden`，不过滤 `codemode`/`deferred`）；因此把工具从 `direct`
 * 改成 `codemode` 后，老会话里它仍被当作已声明工具发给模型（工具描述 + parameters schema 继续占
 * system prompt），新会话才真正只剩 codemode catalog 行。这里在 `session_start` 把它从 active 表剔除。
 */
import type { ExtensionAPI } from "./host.ts";

export function dropCodemodeToolsOnSessionStart(pi: ExtensionAPI, names: readonly string[]): void {
	pi.on("session_start", () => {
		const active = typeof pi.getActiveTools === "function" ? pi.getActiveTools() : undefined;
		if (!active || typeof pi.setActiveTools !== "function") return;
		const next = active.filter((name) => !names.includes(name));
		if (next.length !== active.length) pi.setActiveTools(next);
	});
}
