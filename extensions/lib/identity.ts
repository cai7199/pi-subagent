/**
 * identity.ts — 主代理 / 子代理的身份判断。
 *
 * 判据只有一个：`SUBAGENT_AGENT` 环境变量。它由 subagent 扩展在派发子进程时写入
 * （见 `subagent/index.ts` 的 spawn env），值是 explorer / worker / reviewer。
 * 变量缺失就是主代理。
 *
 * 为什么不看 UI 能力：pi 的 `ExtensionContext.hasUI` 在 RPC 模式下也是 true
 * （`core/extensions/types.d.ts` 原话 "true in TUI and RPC modes"），而子代理正是
 * RPC 模式；反过来，print 模式的主代理没有 TUI。UI 能力回答的是「我现在能不能画」，
 * 不是「我是谁」——两件事必须分开判。
 *
 * 用法：
 *   - 要决定「画不画」→ 查 `ctx.ui` / `ctx.hasUI` / `ctx.mode`，别用这里的函数。
 *   - 要决定「我该扮演什么角色」→ 用 `isSubagent()` / `subagentName()`。
 */

/** 派发子进程时写进 env 的键；父侧写入与子侧读取共用这一份常量。 */
export const SUBAGENT_ENV_KEY = "SUBAGENT_AGENT";

/** 当前进程是不是子代理。 */
export function isSubagent(): boolean {
	return subagentName() !== undefined;
}

/** 子代理名（explorer / worker / reviewer…）；主代理返回 undefined。 */
export function subagentName(env: NodeJS.ProcessEnv = process.env): string | undefined {
	const raw = env[SUBAGENT_ENV_KEY];
	if (typeof raw !== "string") return undefined;
	const name = raw.trim();
	return name.length > 0 ? name : undefined;
}
