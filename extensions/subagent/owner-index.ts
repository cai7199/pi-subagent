/**
 * owner-index.ts — 以「归属路径」为键的 JSONL 索引分组与删除（仅 subagent 自己用）
 *
 * 只服务一件事：`subagent-artifacts.jsonl` 产物账本的回收——判“这条登记还能不能单独归给某个会话”、
 * 删行时只删本组的行。2026-11-28 前还与 acp-session-cleanup 共用（侧车/decompress 索引也走同一套
 * 事务语义），该包退休后只剩本包一个消费方，于是从 `lib/` 搬回包内（lib 的规矩：出现第二个消费方才下沉）。
 *
 * 约定：
 *   - 归属键一律走 `ownerPathKey`（大小写、分隔符、尾斜杠折叠后的比较键）；
 *   - 「唯一归属」= 同组每条记录的 `sessionFile` 都存在且折叠后相同，否则不可判、一律保留；
 *   - 删行必须持 `withIndexOwner` 锁重读，只删本组的行，坏行与其它归属的行原样保留。
 */
import type { Stats } from "node:fs";
import { ownerPathKey } from "../lib/artifact-ownership.ts";
import { readIndexLines, withIndexTransaction } from "../lib/index-transaction.ts";
import { rewriteIndex } from "../lib/artifacts.ts";

/** 索引记录里参与归属判定的最小形状：只有会话文件路径。 */
export type OwnerRecord = { sessionFile?: string };

/** 把索引行按归属键分组；解析不出的行直接丢弃（调用方只处理能判定的记录）。 */
export function ownerGroups<T extends OwnerRecord>(
	lines: string[],
	parse: (line: string) => T | null,
	keyOf: (entry: T) => string,
): Map<string, T[]> {
	const groups = new Map<string, T[]>();
	for (const line of lines) {
		const entry = parse(line);
		if (!entry) continue;
		const key = keyOf(entry);
		const group = groups.get(key);
		if (group) group.push(entry);
		else groups.set(key, [entry]);
	}
	return groups;
}

/** 同组唯一归属的会话文件；组内出现第二个归属（或版本升级前后混写）就判不可判。 */
export function exactOwner(group: OwnerRecord[] | undefined): string | undefined {
	const owner = group?.[0]?.sessionFile;
	return owner && group?.every((entry) => entry.sessionFile && ownerPathKey(entry.sessionFile) === ownerPathKey(owner)) ? owner : undefined;
}

/** 盘上现状：重读索引里某个键的当前记录（持锁之后用它复核归属没变）。 */
export async function exactIndexGroup<T>(
	indexFile: string,
	key: string,
	parse: (line: string) => T | null,
	keyOf: (entry: T) => string,
): Promise<T[]> {
	return (await readIndexLines(indexFile)).flatMap((line) => {
		const record = parse(line);
		return record && keyOf(record) === key ? [record] : [];
	});
}

/** 删掉某个归属键下的全部记录：整份索引的锁内重读 → 过滤 → 原子重写。 */
export async function dropIndexGroup<T>(
	indexFile: string,
	key: string,
	parse: (line: string) => T | null,
	keyOf: (entry: T) => string,
): Promise<void> {
	await withIndexTransaction(indexFile, async () => {
		const lines = await readIndexLines(indexFile);
		const kept = lines.filter((line) => {
			const record = parse(line);
			return !record || keyOf(record) !== key;
		});
		if (kept.length !== lines.length) await rewriteIndex(indexFile, kept);
	});
}

/** 两次 stat 是否指向「同一个没变过的文件/目录」：删除前用它挡住并发写入。 */
export const sameFile = (a: Stats, b: Stats): boolean =>
	a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs;
