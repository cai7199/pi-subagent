/**
 * ledger.ts — 巡检账本（JSONL）的封顶
 *
 * 两类巡检各写自己的账本：
 *   - `acp-cleanup.jsonl` / `acp-decompress-trace.jsonl`（acp-session-cleanup）；
 *   - `subagent-sweep.jsonl`（subagent 的孤儿回收）。
 * 都是「事后核对证据」而不是流水，所以不设 TTL，只封顶行数：每次巡检正常结束时留末 N 行。
 * 以前这份逻辑长在 acp-session-cleanup/sweep.ts 里，subagent 也开始记删除结果后有了第二个消费方。
 */
import { readFile } from "node:fs/promises";
import { rewriteIndex } from "./artifacts.ts";

/** 单份巡检账本保留的末行数。 */
export const LEDGER_CAP_LINES = 2000;

/**
 * 把一份 JSONL 账本封顶到末 keepLines 行：超过才同目录 tmp→rename 原子重写（rewriteIndex 的
 * 同一范式），缺失或超限以内一律原样不动。读失败、重写失败都吞掉（best-effort）：
 * 截断失败绝不波及巡检的删除结果与心跳。调用方只对巡检账本用，不要拿它处理其它文件。
 */
export async function capLedgerLines(file: string, keepLines: number = LEDGER_CAP_LINES): Promise<void> {
	let lines: string[];
	try {
		lines = (await readFile(file, "utf8")).split("\n");
	} catch {
		return; // 账本还没写过：无可封顶
	}
	if (lines.length > 0 && lines[lines.length - 1].length === 0) lines.pop(); // 末尾换行产生的空段不是行
	if (lines.length <= keepLines) return;
	try {
		await rewriteIndex(file, lines.slice(-keepLines));
	} catch {
		/* best-effort：rewriteIndex 失败时已尽力清掉残留 tmp；截断失败不抛 */
	}
}
