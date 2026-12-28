/**
 * 依赖树 ACL 的「租约」。
 *
 * deny 按用户 SID 施加，pi 自己（同一个用户）也在覆盖面里——`pi install`、版本升级
 * 写不进 node_modules，人只会觉得 pi 坏了。所以 deny 不该常驻，只覆盖「有 worker 活着」
 * 这一段时间：spawn 时 acquire，worker 退出时 release，最后一个持有者离开就 /remove:d。
 *
 * 计数落在 <tmp>/pi-acl-lease/<hash>.json——不能放 depsDir 下，那里正被 deny 着。
 * 进程崩溃留下的陈旧持有者靠 pid 存活判定回收；acquire 首次持有总是先 /remove:d 再 /deny，
 * 所以残留 deny 不会永久卡住升级。
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Runner } from "./runner-types.ts";

interface Lease {
	depsDir: string;
	user: string;
	holders: number[];
}

export const leaseDir = (): string => join(tmpdir(), "pi-acl-lease");
/** 依赖树 deny 只拒写/删除/改 ACL/夺所有权；泛型 (W,D) 会连读一起拒，见 os-acl.ts 的 VM 证据。 */
const DEPS_DENY_RIGHTS = "(OI)(CI)(WD,AD,DE,DC,WDAC,WO)";

const leaseFile = (depsDir: string): string =>
	join(leaseDir(), `${createHash("sha1").update(depsDir.toLowerCase()).digest("hex").slice(0, 16)}.json`);

/** pid 还活着吗。僵尸/已退出一律 false，用来回收崩溃留下的持有者。 */
function alive(pid: number): boolean {
	if (!Number.isInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

function read(file: string): Lease | undefined {
	try {
		const parsed = JSON.parse(readFileSync(file, "utf8")) as Lease;
		return Array.isArray(parsed?.holders) ? parsed : undefined;
	} catch {
		return undefined;
	}
}

function write(file: string, lease: Lease): void {
	try {
		mkdirSync(leaseDir(), { recursive: true });
		writeFileSync(file, JSON.stringify(lease), "utf8");
	} catch {
		/* 记账失败不阻断派发：最坏情况是 deny 多留一会儿，下次 acquire 会纠正 */
	}
}

/**
 * 拿一份租约。首个持有者才真的加 deny；后续持有者只加计数（并发 worker 不会互相撤销）。
 * 返回 deny 是否生效，供守卫报告行使用。
 */
export function acquireAclLease(opts: { depsDir: string; user: string; run: Runner; pid?: number }): boolean {
	const pid = opts.pid ?? process.pid;
	const file = leaseFile(opts.depsDir);
	const prev = read(file);
	const holders = (prev?.holders ?? []).filter(alive).filter((p) => p !== pid);
	const first = holders.length === 0;
	holders.push(pid);
	let ok = true;
	if (first) {
		try {
			opts.run("icacls", [opts.depsDir, "/remove:d", opts.user]);
		} catch {
			/* 清理旧条目失败不阻断：下一条 /deny 仍会尝试 */
		}
		try {
			ok = opts.run("icacls", [opts.depsDir, "/deny", `${opts.user}:${DEPS_DENY_RIGHTS}`]).status === 0;
		} catch {
			ok = false;
		}
	}
	write(file, { depsDir: opts.depsDir, user: opts.user, holders });
	return ok;
}

/** 归还租约。最后一个持有者离开时撤掉 deny，把依赖树还给 pi 自己和升级流程。 */
export function releaseAclLease(opts: { depsDir: string; user: string; run: Runner; pid?: number }): void {
	const pid = opts.pid ?? process.pid;
	const file = leaseFile(opts.depsDir);
	const prev = read(file);
	const holders = (prev?.holders ?? []).filter(alive).filter((p) => p !== pid);
	if (holders.length === 0) {
		try {
			opts.run("icacls", [opts.depsDir, "/remove:d", opts.user]);
		} catch {
			/* 撤不掉就留给下次 acquire 或启动清理 */
		}
		try {
			rmSync(file, { force: true });
		} catch {
			/* ignore */
		}
		return;
	}
	write(file, { depsDir: prev?.depsDir ?? opts.depsDir, user: prev?.user ?? opts.user, holders });
}

/**
 * 进程启动时的兜底：租约文件的持有者全都已死 → 撤掉残留 deny。
 * 覆盖「上次 pi 崩在 worker 中间」这种情况，否则用户下次 `pi install` 会莫名其妙被拒。
 */
export function releaseStaleLeases(run: Runner): number {
	const dir = leaseDir();
	if (!existsSync(dir)) return 0;
	let cleared = 0;
	let names: string[] = [];
	try {
		names = readdirSync(dir);
	} catch {
		return 0;
	}
	for (const name of names) {
		if (!name.endsWith(".json")) continue;
		const file = join(dir, name);
		const lease = read(file);
		if (!lease) {
			try {
				rmSync(file, { force: true });
			} catch {
				/* ignore */
			}
			continue;
		}
		if (lease.holders.some(alive)) continue;
		try {
			run("icacls", [lease.depsDir, "/remove:d", lease.user]);
			cleared += 1;
		} catch {
			/* ignore */
		}
		try {
			rmSync(file, { force: true });
		} catch {
			/* ignore */
		}
	}
	return cleared;
}

/** 本进程是否已执行过惰性兜底清理（测试/诊断用）。 */
let staleLeaseCleanupDone = false;

/**
 * 进程级一次性的惰性兜底：把 releaseStaleLeases 推迟到首次真正需要 ACL 的时刻
 * （rpc.ts 的 writeGuardLine，即首次实际派发）再执行，每个进程至多清一次；
 * 重复调用是 no-op，import 本模块本身无任何副作用。
 */
export function releaseStaleLeasesOnce(run: Runner): number {
	if (staleLeaseCleanupDone) return 0;
	const cleared = releaseStaleLeases(run);
	// 成功跑完才落一次性格：若极端情况下读取临时目录本身抛错，下次派发还能重试。
	staleLeaseCleanupDone = true;
	return cleared;
}
