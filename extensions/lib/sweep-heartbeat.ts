/**
 * sweep-heartbeat.ts — 子代理清扫心跳的跨扩展契约文件
 *
 * 写方：subagent 启动清扫链跑完时 best-effort 写一份 `{ at }`（产物目录 / 孤儿目录 / worktree 分支都清过了）；
 * 读方：extension-doctor —— 「② 停滞」体检读它判巡检是否长期没再跑，「① 积压」判定前等本轮心跳
 *       （`at >= 会话开始时刻`）避免把正在清扫的目录误报成积压。
 *
 * 为什么留在 `lib/` 而不搬进 subagent 包：它有两个消费方，其中读方是另一个包（extension-doctor）。
 * 包内文件被隔壁包当库 import 会绕开「包 → lib」这条单向依赖，所以契约文件必须待在 lib。
 * （2026-11-28 之前这里按清扫范围分 `acp` / `subagent` 两份心跳，理由是两边清扫时长差一个量级；
 *  `acp-session-cleanup` 退休后 `acp` 那份再没有写方，只剩一个范围，于是收成单文件、去掉 scope 参数。
 *  子代理启动清扫链单次要摘 git worktree，可能跑几十秒，所以「等本轮心跳」这一层判断仍然必要。）
 *
 * 误报禁令由读方执行：文件缺失 = 从未巡检过（全新安装）= 健康，不是异常；
 * **解析失败（读到空串/半个 JSON）同样按健康处理**——写方用 tmp + rename 原子落盘后这种状态本就
 * 不该出现，真读到了也只说明撞上旧版本或外部手改，没必要在体检里报一条假问题。
 */
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { agentDir } from "./agent-dir.ts";

/** 心跳文件名（在 agentDir 下）。 */
export const SWEEP_HEARTBEAT_FILE = "subagent-sweep-heartbeat.json";

export interface SweepHeartbeat {
	/** 最近一次巡检跑完的 ISO 时间 */
	at: string;
}

/**
 * Best-effort 写心跳：任何失败（目录不可建、文件不可写）一律吞掉——
 * 调用方的删除行为绝不受心跳写入影响。
 *
 * 落盘走 tmp + rename（同 `artifacts.ts` 的 `rewriteIndex`）：直写 `writeFile` 会先把目标截成 0 字节
 * 再灌内容，读方（doctor 的停滞体检）恰好落在这个窗口里就会读到空串、把一个好心跳判成坏心跳。
 */
export async function writeSweepHeartbeat(agentDirPath?: string): Promise<void> {
	const dir = agentDirPath ?? agentDir();
	const file = join(dir, SWEEP_HEARTBEAT_FILE);
	const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
	try {
		await mkdir(dir, { recursive: true });
		await writeFile(tmp, JSON.stringify({ at: new Date().toISOString() } satisfies SweepHeartbeat), "utf8");
		await rename(tmp, file);
	} catch {
		/* 心跳写不进去不影响巡检结果 */
		await rm(tmp, { force: true }).catch(() => {});
	}
}

/**
 * 读心跳：`exists` 区分「从未巡检」与「有但是旧的」，`atMs` 在文件缺失/坏 JSON/没有 at 时为 null。
 * 读方按自己的规矩解释：缺失 = 健康，坏数据 = 跳过该项（都不报 finding）。
 */
export async function readSweepHeartbeat(
	agentDirPath?: string,
): Promise<{ exists: boolean; atMs: number | null }> {
	const dir = agentDirPath ?? agentDir();
	let raw: string;
	try {
		raw = await readFile(join(dir, SWEEP_HEARTBEAT_FILE), "utf8");
	} catch {
		return { exists: false, atMs: null };
	}
	try {
		const at = (JSON.parse(raw) as Partial<SweepHeartbeat> | null)?.at;
		let ms: number;
		if (typeof at === "number") ms = at;
		else if (typeof at === "string") ms = Date.parse(at);
		else ms = NaN;
		return { exists: true, atMs: Number.isFinite(ms) ? ms : null };
	} catch {
		return { exists: true, atMs: null };
	}
}
