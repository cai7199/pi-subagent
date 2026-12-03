/**
 * artifacts.ts — 子代理产物目录的登记格式（subagent-artifacts.jsonl）
 *
 * 登记与回收都在 subagent 扩展（`subagent/sweep-artifacts.ts`）；extension-doctor 只读不写。
 * 格式留在 lib/ 是因为观察方不该 import 扩展的入口模块（那会把整个扩展一起加载）。
 *
 *   ArtifactEntry      一行一条：root + sessionId + sessionFile
 *   registerArtifacts  追加一行；best-effort，调用方决定是否等
 *   rewriteIndex       原子重写索引，保住无法解析的行与其它 root 的条目
 */
import { appendFile, rename, unlink, writeFile } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { agentDir } from "./agent-dir.ts";
import { retryIndexSharing, withIndexOwner, withIndexTransaction } from "./index-transaction.ts";
import { ownerPathKey } from "./artifact-ownership.ts";

export const ARTIFACT_INDEX = "subagent-artifacts.jsonl";

export type ArtifactEntry = {
	/** `<cwd>/.git/subagents` */
	root: string;
	/** 主会话 id，同时是 root 下的目录名 */
	sessionId: string;
	/** 主会话文件绝对路径；与任务状态、扫描结果和宽限期一起核对 */
	sessionFile: string;
	at?: string;
};

/** 追加一行登记；subagent 扩展派发时调用。best-effort，由调用方决定是否等。 */
export async function registerArtifacts(entry: Omit<ArtifactEntry, "at">): Promise<void> {
	// A leading newline also separates this record from an interrupted append.
	const line = `\n${JSON.stringify({ ...entry, at: new Date().toISOString() })}\n`;
	const file = join(agentDir(), ARTIFACT_INDEX);
	await withIndexOwner(file, ownerPathKey(join(entry.root, entry.sessionId)),
		() => withIndexTransaction(file, () => appendFile(file, line, "utf8"), Infinity), Infinity);
}

/** 原子重写索引，保住无法解析的行与其它 root 的条目。 */
export async function rewriteIndex(file: string, lines: string[]): Promise<void> {
	const body = `${lines.filter((line) => line.trim().length > 0).join("\n")}\n`;
	// 随机段防同毫秒撞名（同进程两次重写落在同一 Date.now() 时会互相截断对方的 tmp）
	const tmp = `${file}.tmp-${process.pid}-${Date.now()}-${randomBytes(6).toString("hex")}`;
	try {
		await writeFile(tmp, body, "utf8");
		await retryIndexSharing(() => rename(tmp, file));
	} catch (err) {
		// 任一失败先清掉残留 tmp；清理失败不盖掉原始错误，直接重抛原错
		try {
			await unlink(tmp);
		} catch {
			// tmp 不存在或删不动都照抛原错
		}
		throw err;
	}
}
