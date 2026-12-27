/**
 * subagent-namespace.ts — codemode "subagent" 命名空间常量（subagent 与 intercom-bridge 共用）。
 *
 * description/instructions 必须是常量——不随 roster、任务数或状态变，否则每轮重写前缀；
 * 动态的 roster/issue 仍留在 subagentToolDescription（api 时才取）。
 */
export const SUBAGENT_NAMESPACE = {
	name: "subagent",
	description: "Dispatch background subagents (each its own context window) and manage their tasks.",
	instructions:
		"Call with tools.subagent {tasks} — dispatch directly: an unknown agent name is rejected with the available list. Manage with tools.subagent_ops {op}; chat with live sessions via tools.intercom {action}. `return await api('subagent')` (a codemode script global) opens the live roster and docs. Brief is frozen at dispatch — inline interfaces; `paths` = task write boundary + merge default scope.",
};
