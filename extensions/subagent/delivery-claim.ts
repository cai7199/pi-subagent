/**
 * 终态回执的持久化投递 claim。
 *
 * `meta.delivered` 是“已经送出”的账，但落盘发生在异步发送之后；扩展 reload / 父会话重启时，
 * 旧实例的 finalize 与新实例的 recover 可能在 delivered 落盘前各发一次。内存 Set 只在一个
 * 扩展实例内有效，挡不住这种跨实例重复。
 *
 * 这里在 queue 之前原子创建 `<taskDir>/delivery.claim`：赢家才发送。发送成功写 delivered 后删除；
 * 发送失败/进程崩溃留下的 claim，在确认 pid 已死后由下一次 claim 清掉。claim 带 attempt，
 * 旧 attempt 的 claim 不会阻塞新 attempt。
 */
import { randomUUID } from "node:crypto";
import { readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { isProcessAlive, type TaskPaths } from "./state.ts";

export interface DeliveryClaim {
	token: string;
	taskId: string;
	attempt: number;
	pid: number;
	instanceId: string;
	at: number;
}

export interface ClaimResult {
	claimed: boolean;
	token?: string;
	reason?: "held" | "error";
	holder?: DeliveryClaim;
}

/** 半截 claim（进程在 open 后、write 前崩）的宽限：这段时间里第二个实例先不动它。 */
const MALFORMED_CLAIM_GRACE_MS = 10_000;

function parseClaim(raw: string): DeliveryClaim | undefined {
	try {
		const data = JSON.parse(raw) as Partial<DeliveryClaim>;
		if (
			typeof data.token !== "string" ||
			typeof data.taskId !== "string" ||
			typeof data.attempt !== "number" ||
			typeof data.pid !== "number" ||
			typeof data.instanceId !== "string" ||
			typeof data.at !== "number"
		) {
			return undefined;
		}
		return data as DeliveryClaim;
	} catch {
		return undefined;
	}
}

export function readDeliveryClaim(paths: TaskPaths): DeliveryClaim | undefined {
	try {
		return parseClaim(readFileSync(paths.deliveryClaim, "utf8"));
	} catch {
		return undefined;
	}
}

function removeClaim(paths: TaskPaths): boolean {
	try {
		rmSync(paths.deliveryClaim, { force: true });
		return true;
	} catch {
		return false;
	}
}

function claimAgeMs(paths: TaskPaths, now: number): number | undefined {
	try {
		return now - statSync(paths.deliveryClaim).mtimeMs;
	} catch {
		return undefined;
	}
}

/**
 * 尝试取得投递权。返回 claimed=true 才允许 queue；同一 task/attempt 同一时刻只有一个赢家。
 * `opts` 只为单测注入 pid/时钟/存活判断，生产路径全部走默认值。
 */
export function claimDelivery(
	paths: TaskPaths,
	taskId: string,
	attempt: number,
	instanceId: string,
	opts: { pid?: number; now?: number; isAlive?: (pid: number) => boolean } = {},
): ClaimResult {
	const pid = opts.pid ?? process.pid;
	const now = opts.now ?? Date.now();
	const isAlive = opts.isAlive ?? isProcessAlive;

	// 只重试一次：第一次 EEXIST 后若判定为 stale，删掉再抢；第二次仍被抢走就认输。
	for (let i = 0; i < 2; i += 1) {
		const token = randomUUID();
		const claim: DeliveryClaim = { token, taskId, attempt, pid, instanceId, at: now };
		try {
			writeFileSync(paths.deliveryClaim, JSON.stringify(claim), { encoding: "utf8", flag: "wx" });
			return { claimed: true, token };
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code !== "EEXIST") {
				return { claimed: false, reason: "error" };
			}
		}

		const holder = readDeliveryClaim(paths);
		if (!holder) {
			// 空文件/半截 JSON：可能是另一个实例刚 open 还没写完。过宽限期再清，别把正在写的 claim 抢掉。
			const age = claimAgeMs(paths, now);
			if (age !== undefined && age > MALFORMED_CLAIM_GRACE_MS) {
				if (!removeClaim(paths)) return { claimed: false, reason: "error" };
				continue;
			}
			return { claimed: false, reason: "held" };
		}

		const stale =
			holder.taskId !== taskId ||
			holder.attempt !== attempt ||
			(holder.pid !== pid && !isAlive(holder.pid));
		if (stale) {
			if (!removeClaim(paths)) return { claimed: false, reason: "error" };
			continue;
		}
		return { claimed: false, reason: "held", holder };
	}

	return { claimed: false, reason: "held" };
}

/** 只释放自己持有的 claim；被别的实例接管后，旧 token 不能误删新 claim。 */
export function releaseDeliveryClaim(paths: TaskPaths, token: string): boolean {
	const holder = readDeliveryClaim(paths);
	if (!holder || holder.token !== token) return false;
	return removeClaim(paths);
}
