/**
 * agent-dir.ts — pi 的 agent 目录（配置、会话、扩展数据都放这儿）
 *
 * 以前 subagent/agents.ts、acp-session-cleanup.ts、prompt-diet.ts 各写一遍，
 * 取法还不完全一致（空字符串一个放行一个不放行）。现在 subagent/agents.ts 与
 * acp-session-cleanup.ts 统一到这一处；prompt-diet.ts 刻意不 import 本文件——
 * 它是单文件可独立加载的扩展（测试与回滚都拷单文件走），保留自用的 agentDir。
 */
import { homedir } from "node:os";
import { join } from "node:path";

export function agentDir(): string {
	// 环境变量去首尾空白；开头的 ~ / ~/ 展开到 home，避免拿裸串去拼路径
	const dir = process.env.PI_CODING_AGENT_DIR?.trim() ?? "";
	if (dir === "") return join(homedir(), ".pi", "agent");
	if (dir === "~") return homedir();
	if (dir.startsWith("~/")) return join(homedir(), dir.slice(2));
	return dir;
}
