/**
 * subagent-deps-guard：依赖树（releases/<版本>/node_modules）的跨文件系统只读守卫。
 *
 * 背景：便携安装里 node_modules 挂在安装根下（releases/<版本>/node_modules），
 * worker 写穿它就是写穿整个发布区。NTFS/ReFS 卷可以用 icacls /deny 上 OS 级只读；
 * exFAT/FAT 卷没有 ACL，icacls 只会打印 "No permissions are set. All users have full control"，
 * 所以必须先探测卷类型再决定要不要加 ACL，探测不到就安静跳过。
 *
 * 已知边界（不验证，只记录）：当前用户可被 icacls /deny 生效，但以管理员身份运行时
 * 组权限（Administrators 全控）可能绕过该 deny——这是 Windows ACL 的固有行为。
 *
 * 结构铁律：本文件只依赖 node:builtin；所有外部命令（fsutil / powershell / icacls）都通过
 * 注入的 Runner 执行，单测用假 runner，绝不真跑 icacls 改系统状态。
 *
 * 语义注：依赖树变化提示是给人看的 notice（UI 通道），不是安全边界——快照跨进程的对账以
 * 磁盘文件为准，进程内只做 5 分钟 TTL 缓存省掉重复扫盘（见 checkDepsTree）：盲点内错过
 * 外部对依赖树的写入是可接受的，崩溃重试等高频路径也因此不再每次全量 stat 139+ 个包。
 */
import { existsSync, readdirSync, readFileSync, realpathSync, statSync, unlinkSync } from "node:fs";
import { basename, dirname, join, sep } from "node:path";
import { acquireAclLease } from "./acl-lease.ts";
import { writeJson } from "./state.ts";

/** 可注入的命令执行器：返回退出码与 stdout，异常可向上抛（由调用方决定是否吞）。 */
import type { Runner } from "./runner-types.ts";
export type { Runner } from "./runner-types.ts";

/** 卷文件系统类别：ntfs / refs 可加 ACL，other（exFAT/FAT*）不可，unknown 是探测失败。 */
export type FsKind = "ntfs" | "refs" | "other" | "unknown";

export interface GuardReport {
	fs: FsKind;
	acl: "task-token" | "enforced" | `skipped:${string}` | "failed";
	permission: "on" | "off";
	deps: string | undefined;
}

/** Windows 盘符统一成正斜杠（POSIX 上是恒等）。 */
function fwd(p: string): string {
	return p.split(sep).join("/");
}

function isDir(p: string): boolean {
	try {
		return statSync(p).isDirectory();
	} catch {
		return false;
	}
}

/** 版本目录按点分数字比较；比较结果 >0 表示 a 版本更高。缺失段按 0 补。 */
function cmpVersions(a: number[], b: number[]): number {
	const len = Math.max(a.length, b.length);
	for (let i = 0; i < len; i++) {
		const d = (b[i] ?? 0) - (a[i] ?? 0);
		if (d !== 0) return -d;
	}
	return 0;
}

/** 从实际 CLI 的安装路径定位本次加载的依赖树。 */
export function depsDirOfCli(cli: string | undefined): string | undefined {
	if (!cli) return undefined;
	try {
		let dir = dirname(realpathSync(cli));
		while (dir !== dirname(dir)) {
			if (basename(dir).toLowerCase() === "node_modules") return fwd(dir);
			dir = dirname(dir);
		}
	} catch { /* path unavailable */ }
	return undefined;
}

/**
 * 定位依赖树根（node_modules 绝对路径，正斜杠）：
 *   1. env.SUBAGENT_DEPS_DIR 存在且是目录 → 用它；
 *   2. 否则从 execPath 反推：dirname(dirname(execPath)) 是安装根（runtime/node.exe → 根），
 *      join(root, "releases") 下选版本最高且 node_modules/@types/node 存在的目录；
 *   3. 都不行 → undefined（安静降级，绝不抛错；下游 03 任务经 releasesRootOf 派生 releases 根注入 PI_RELEASES）。
 *
 * execPath 做成可选参数保证可测（不依赖真实 process.execPath）。
 */
export function resolveDepsDir(
	env: NodeJS.ProcessEnv = process.env,
	execPath: string = process.execPath,
): string | undefined {
	try {
		const pinned = env?.SUBAGENT_DEPS_DIR;
		if (pinned && isDir(pinned)) return fwd(pinned);
		if (!execPath) return undefined;
		const releases = join(dirname(dirname(execPath)), "releases");
		let best: { dir: string; version: number[] } | undefined;
		for (const name of readdirSync(releases)) {
			const dir = join(releases, name);
			if (!isDir(dir)) continue;
			const version = name.split(".").map(Number);
			if (version.length === 0 || version.some((n: number) => Number.isNaN(n))) continue;
			if (!isDir(join(dir, "node_modules", "@types", "node"))) continue;
			if (!best || cmpVersions(version, best.version) > 0) best = { dir, version };
		}
		return best ? fwd(join(best.dir, "node_modules")) : undefined;
	} catch {
		return undefined;
	}
}

/**
 * 从依赖树根（node_modules）派生 releases 根：`<releases>/<版本>/node_modules` → `<releases>`（正斜杠）。
 * 规则只说一次：PI_RELEASES 的消费契约是 releases 根（含版本子目录的父目录），node_modules 是它的派生。
 * 仅当祖父目录确有版本目录（node_modules/@types/node 齐全）才返回——独立钉住的 node_modules
 * （祖父不是 releases 根）返回 undefined，由调用方决定不注入。任何异常安静返回 undefined（同 resolveDepsDir）。
 */
export function releasesRootOf(depsDir: string): string | undefined {
	try {
		if (!depsDir) return undefined;
		const root = dirname(dirname(depsDir));
		if (!isDir(root)) return undefined;
		for (const name of readdirSync(root)) {
			const version = name.split(".").map(Number);
			if (version.length === 0 || version.some((n: number) => Number.isNaN(n))) continue;
			if (isDir(join(root, name, "node_modules", "@types", "node"))) return fwd(root);
		}
		return undefined;
	} catch {
		return undefined;
	}
}

/** 从 Windows 路径里抠出 "X:" 盘符；不是盘符路径（含 UNC/POSIX）返回 undefined。 */
export function driveOf(dir: string): string | undefined {
	const m = dir.match(/^[A-Za-z]:/);
	return m ? `${m[0][0].toUpperCase()}:` : undefined;
}

/** 在命令输出里找已知卷名：优先 "File System(s):" 行，兜底扫关键词（本地化输出里卷名仍是 ASCII）。 */
function fsNameIn(out: string): string | undefined {
	const line = out.match(/File System\(s\):\s*([A-Za-z0-9]+)/i);
	if (line) return line[1];
	const upper = out.toUpperCase();
	for (const known of ["NTFS", "ReFS", "exFAT", "FAT32", "FAT16", "FAT12", "FAT"]) {
		if (upper.includes(known.toUpperCase())) return known;
	}
	return undefined;
}

/**
 * 免提权的兜底探针：fsutil 查系统卷（如 C:）在非提权进程里会 `Error 5: Access is denied`，
 * 而普通用户跑的 pi 默认就装在系统卷上——不兜底的话 ACL 层等于永远不生效。
 * 走 BCL 的 DriveInfo.DriveFormat（GetVolumeInformationW，不需要管理员），实测约 0.15s；
 * 卷名是 ASCII，PowerShell 输出按 utf8 解码不受系统代码页影响。任何异常/非零退出 → undefined。
 */
function probeFsViaPowershell(drive: string, run: Runner): string | undefined {
	try {
		const res = run("powershell", [
			"-NoProfile",
			"-NonInteractive",
			"-Command",
			`[System.IO.DriveInfo]::new('${drive}').DriveFormat`,
		]);
		if (res.status !== 0) return undefined;
		return fsNameIn(res.stdout ?? "");
	} catch {
		return undefined;
	}
}

/**
 * 读卷类型原始名（"NTFS" / "ReFS" / "exFAT" ……），取不到返回 undefined。
 * 先跑快的原生探针（fsutil，20–130ms）；失败或输出认不出时再走 PowerShell 兜底（约 0.15s）：
 * 非提权进程查系统卷只有兜底这条路能拿到卷名。两条都失败 → undefined（安静降级）。
 */
export function probeVolumeFs(dir: string, run: Runner): string | undefined {
	const drive = driveOf(dir);
	if (!drive) return undefined;
	try {
		const res = run("fsutil", ["fsinfo", "volumeinfo", drive]);
		if (res.status === 0) {
			const name = fsNameIn(res.stdout ?? "");
			if (name) return name;
		}
	} catch { /* fsutil 不存在/被拒 → 走兜底 */ }
	return probeFsViaPowershell(drive, run);
}

/**
 * 带进程内缓存的探测：卷类型运行期不变，按「盘符 + runner 身份」缓存——
 * runner 稳定（生产里是模块级 realRunner）才有缓存效果；单测每个用例新建假 runner，
 * 天然互不串味。缓存也存 undefined：慢兜底（~0.15s）失败一次后不再每次派发都重付。
 */
const volumeFsCache = new WeakMap<Runner, Map<string, string | undefined>>();

export function probeVolumeFsCached(dir: string, run: Runner): string | undefined {
	const drive = driveOf(dir);
	if (!drive) return undefined;
	let perDrive = volumeFsCache.get(run);
	if (!perDrive) {
		perDrive = new Map();
		volumeFsCache.set(run, perDrive);
	}
	if (perDrive.has(drive)) return perDrive.get(drive);
	const name = probeVolumeFs(dir, run);
	perDrive.set(drive, name);
	return name;
}

/** 卷名 → 类别：NTFS/ReFS 可挂 ACL；exFAT/FAT* 已知无 ACL；其余（含探测失败）unknown。 */
export function classifyVolumeFs(name: string | undefined): FsKind {
	const n = name?.toLowerCase();
	if (n === "ntfs") return "ntfs";
	if (n === "refs") return "refs";
	if (n === "exfat" || n === "fat32" || n === "fat16" || n === "fat12" || n === "fat") return "other";
	return "unknown";
}

/**
 * 卷类别：输出含 NTFS → "ntfs"，ReFS → "refs"，已知无 ACL 的 exFAT/FAT* → "other"，
 * 命令失败或无法识别 → "unknown"。run 是注入的命令执行器，测试用假 runner。
 */
export function detectVolumeFs(dir: string, run: Runner): FsKind {
	return classifyVolumeFs(probeVolumeFs(dir, run));
}

/**
 * 依赖树 deny 只拒写/删除/改 ACL/夺所有权，不拒读。
 * 不能用泛型 (W,D)：VM 实测它会带上 Synchronize/READ_CONTROL，连父用户读 package.json 都 EPERM。
 */
const DEPS_DENY_RIGHTS = "(OI)(CI)(WD,AD,DE,DC,WDAC,WO)";

/**
 * icacls 施加 OS 级只读：先清掉 target 上的既有 deny（/remove:d，防重复叠加），
 * 再加 /deny (OI)(CI)(WD,AD,DE,DC,WDAC,WO)——只拒写/删除/改 ACL，读不受影响。
 * 第一条无论成败都继续；第二条 status===0 才返回 true。任何异常吞掉返回 false，不抛。
 *
 * 已知边界：以管理员身份运行时，Administrators 组的全控权限可能绕过对当前用户的
 * 这条 deny。此处不验证该行为（需要 UAC 提权环境），调用方按"非管理员生效"设计。
 */
export function applyAclDeny(dir: string, user: string, run: Runner): boolean {
	try {
		run("icacls", [dir, "/remove:d", user]);
		const res = run("icacls", [dir, "/deny", `${user}:${DEPS_DENY_RIGHTS}`]);
		return res.status === 0;
	} catch {
		return false;
	}
}

export interface GuardReportOpts {
	/** 要守卫的目录（依赖树根），用于卷探测 */
	dir: string;
	/** 注入的命令执行器，单测里必须是假的 */
	run: Runner;
	/** deny 目标用户；缺省取 env.USERNAME（当前用户，非管理员时最紧的可用粒度） */
	user?: string;
	/** 调用方传入的 permission model 状态，映射到 "on" / "off" */
	permission: string;
	/** 读 SUBAGENT_DEPS_GUARD / SUBAGENT_DEPS_DIR / USERNAME；缺省 process.env */
	env?: NodeJS.ProcessEnv;
	/** 依赖目录注入；缺省 resolveDepsDir(env) */
	depsDir?: string;
	/** 是否真的拿 ACL 租约（缺省 true）。只读型 agent（explorer/reviewer）传 false：它们本来就写不了，没必要占着 deny 阻挡 pi 自己升级。 */
	holdAcl?: boolean;
}

/**
 * 汇总一条守卫报告：
 *   acl === "enforced"      卷是 ntfs/refs 且 icacls /deny 成功；
 *   acl === "failed"        卷是 ntfs/refs 但 icacls 失败；
 *   acl === "skipped:xxx"   卷是 other（如 exFAT）→ 小写卷名；unknown → "unsupported"；
 *                            SUBAGENT_DEPS_GUARD=off → "disabled"（此时绝不调 applyAclDeny）。
 */
export function guardReport(opts: GuardReportOpts): GuardReport {
	const env = opts.env ?? process.env;
	// 一次探测同时给出类别与卷名：other 分支的 skipped:<卷名> 不必二次探测（旧版会重复跑一遍 fsutil）。
	const volumeName = probeVolumeFsCached(opts.dir, opts.run);
	const fs = classifyVolumeFs(volumeName);
	let acl: GuardReport["acl"];
	if ((env?.SUBAGENT_DEPS_GUARD ?? "").toLowerCase() === "off") {
		acl = "skipped:disabled";
	} else if (fs === "ntfs" || fs === "refs") {
		const user = opts.user ?? env?.USERNAME ?? "Everyone";
		// 租约而不是常驻 deny：只在 worker 活着时持有，worker 退出由 rpc.ts 调 releaseAclLease 归还。
		// 常驻会连 pi 自己的 `pi install` / 升级一起拦，人只会觉得“装坏了吗”。
		// 只读型 agent（explorer/reviewer）不拿租约：它们的 shell 白名单本来就没写动词，
		// 占着 deny 只会让 pi 在它们跑着的时候装不了东西。
		if (opts.holdAcl === false) {
			acl = "skipped:readonly-agent";
		} else {
			const held = acquireAclLease({ depsDir: opts.dir, user, run: opts.run });
			acl = held ? "enforced" : "failed";
		}
	} else {
		const name = fs === "other" ? volumeName : undefined;
		acl = name ? `skipped:${name.toLowerCase()}` : "skipped:unsupported";
	}
	const permission: GuardReport["permission"] = opts.permission?.toLowerCase() === "on" ? "on" : "off";
	return { fs, acl, permission, deps: opts.depsDir ?? resolveDepsDir(env) };
}

/** 单行报告，供写进 paths.log 首行：`deps-guard fs=<fs> acl=<acl> permission=<permission>`。 */
export function formatGuardLine(report: GuardReport): string {
	return `deps-guard fs=${report.fs} acl=${report.acl} permission=${report.permission}`;
}

/**
 * 把 formatGuardLine 写进 paths.log 首行的那条守卫报告行解析回 GuardReport：
 * 取全文首行，不是守卫行或任一字段不认识 → undefined（调用方按「无从提示」处理，不抛错）。
 * deps 字段不在行内（formatGuardLine 不带），解析结果固定 undefined。
 */
export function parseGuardLine(text: string): GuardReport | undefined {
	const first = (text.split(/\r?\n/)[0] ?? "").trim();
	const m = first.match(
		/^deps-guard\s+fs=(ntfs|refs|other|unknown)\s+acl=(task-token|enforced|failed|skipped:[a-z0-9]+)\s+permission=(on|off)$/,
	);
	if (!m) return undefined;
	return {
		fs: m[1] as GuardReport["fs"],
		acl: m[2] as GuardReport["acl"],
		permission: m[3] as GuardReport["permission"],
		deps: undefined,
	};
}

/**
 * 已提示过 ACL 缺席的父会话（模块级去重；进程内有效——/reload 或父进程重启后，
 * 同一会话再派子任务时会再提示一次；但不刷屏的边界不变：每次 spawn 至多查一次，
 * 同会话后续任务直接短路）。
 */
const noticedAclSessions = new Set<string>();

/**
 * 每个父会话一次的 ACL 缺席提示（sessionKey 取父会话 id）：
 *   - 只有 ACL 因文件系统不可用被跳过才提示：skipped:<卷名>（exFAT/FAT*）或
 *     skipped:unsupported（探测不到卷类型）；skipped:disabled（守卫显式关闭）与
 *     enforced / failed 一律不提示；
 *   - 同一 sessionKey 首次返回文案，之后一律 undefined；
 *   - 文案不带盘符等环境值（不硬编码哪块卷）：哪层在兜、哪层缺席由固定句式说明，
 *     具体卷名由 acl 令牌（与 paths.log 首行同一值）自证。
 */
export function aclUnavailableNotice(report: GuardReport, sessionKey: string): string | undefined {
	const token = report.acl;
	if (token === "skipped:disabled" || token === "skipped:managed" || token === "skipped:command" || token === "skipped:readonly-agent" || !token.startsWith("skipped:")) return undefined;
	if (noticedAclSessions.has(sessionKey)) return undefined;
	noticedAclSessions.add(sessionKey);
	return `deps-guard：本卷 ACL 兜底不可用（${token}），仅文本闸 + fs 白名单生效`;
}

// ── 依赖树清单快照（沙箱三章 B：exFAT 上 icacls 失效后的「检测型」兜底） ────
//
// exFAT/FAT 卷没有 ACL，icacls 整段跳过（见上），所以写穿无法阻止、只能「发现」：
// 首次对依赖树生成清单，之后每次比对，新增/修改/删除就写一行提示（UI 通道，不进模型上下文）。
// 指纹用包目录里的 package.json（版本号的权威处）：读它一次比走一遍子目录便宜得多，
// 而升版/换装必然重写它——因此能盖住真实的供应链污染；只刷 mtime 的同版本重装不报（噪声）。

const SNAPSHOT_NAME = ".deps-snapshot.json";
const SNAPSHOT_VERSION = 1;
/** 快照目录（pi 根下的 state/）：发布根受管理器整目录校验守护，本地快照不能落在那里。 */
const SNAPSHOT_DIR = "deps-snapshots";
/** 单个包条目的指纹：版本 + package.json 大小；mtime 只记不参与比对。 */
export interface DepsEntry {
	version: string;
	bytes: number;
	mtimeMs: number;
}

export type DepsSnapshot = Record<string, DepsEntry>;

interface SnapshotFile {
	version: number;
	takenAt: string;
	nodeModules: string;
	entries: DepsSnapshot;
}

/**
 * 进程级扫描 TTL：同一依赖树 5 分钟内再进 checkDepsTree 直接复用上次快照（当 prev，diff 恒空），
 * 跳过 readdirSync + 逐包 stat/read 的全量扫描与快照回写。依据：提示是给人看的 notice 而非
 * 安全边界（文件头语义注），盲点可接受；跨进程正确性仍由磁盘快照兜住。崩溃重试（retryAfterCrash
 * 每放一次 3 倍放大）吃的主要就是这条快路径。
 */
const DEPS_SCAN_TTL_MS = 5 * 60_000;
const depsScanCache = new Map<string, { snapshot: DepsSnapshot; at: number }>();

/** 清进程级扫描缓存：单测跨用例隔离用；生产调用等价于「下次 check 强制重扫」。 */
export function clearDepsScanCache(): void {
	depsScanCache.clear();
}

/**
 * `<root>/releases/<版本>/node_modules` → `{ releases: <root>/releases, snapshots: <root>/state/deps-snapshots }`；
 * 非标准布局（测试或自定义安装下 `<任意>/node_modules`）返回 undefined。
 */
function releaseLayout(nodeModules: string): { releases: string; snapshots: string } | undefined {
	const releases = dirname(dirname(nodeModules));
	if (basename(releases) !== "releases") return undefined;
	return { releases, snapshots: join(dirname(releases), "state", SNAPSHOT_DIR) };
}

/**
 * 快照路径：标准布局下落在 `<pi 根>/state/deps-snapshots/<版本>.json`。
 * 为什么不写发布根：manage.mjs 的 verify 把 releases/<版本> 整棵树与安装基线逐文件比对，
 * 多出任何本地文件都判「原版文件被修改」→ verify/doctor/use/rollback 全红。
 * 非标准布局退回 node_modules 上一级，保持旧行为（单测与自定义安装仍可用）。
 */
export function snapshotFileFor(nodeModules: string): string {
	const layout = releaseLayout(nodeModules);
	if (!layout) return join(dirname(nodeModules), SNAPSHOT_NAME);
	return join(layout.snapshots, `${basename(dirname(nodeModules))}.json`);
}

/**
 * 回收：删掉已不存在发布版本留下的快照（版本目录没了，快照就是垃圾）。
 * 只删状态目录里对应版本已消失的 `<版本>.json`，当前版本（keep）与存活版本的快照一律保留；
 * 尽力而为：读不到目录或删不掉都安静跳过，绝不影响 spawn。
 */
export function pruneStaleSnapshots(nodeModules: string, keep: string): void {
	const layout = releaseLayout(nodeModules);
	if (!layout) return;
	let names: string[];
	try {
		names = readdirSync(layout.snapshots);
	} catch {
		return;
	}
	for (const name of names) {
		if (!name.endsWith(".json")) continue;
		const file = join(layout.snapshots, name);
		if (file === keep) continue;
		if (existsSync(join(layout.releases, name.slice(0, -".json".length)))) continue;
		try {
			unlinkSync(file);
		} catch {
			/* 回收尽力而为 */
		}
	}
}

/**
 * 扫依赖树：只下两层（`@scope/*` 展开一层），条目上限 `limit` 防病态目录拖死 spawn。
 * 无 package.json / 读不动的目录不入清单；返回按包名（`pkg.name ?? 目录名`）索引。
 */
export function scanDepsTree(nodeModules: string, limit = 20_000): DepsSnapshot {
	const out: DepsSnapshot = {};
	let names: string[];
	try {
		names = readdirSync(nodeModules);
	} catch {
		return out;
	}
	let count = 0;
	const push = (key: string, dir: string): void => {
		if (count >= limit) return;
		const manifest = join(dir, "package.json");
		try {
			const st = statSync(manifest);
			const pkg = JSON.parse(readFileSync(manifest, "utf8")) as { name?: string; version?: string };
			out[pkg.name ?? key] = { version: pkg.version ?? "?", bytes: st.size, mtimeMs: st.mtimeMs };
			count += 1;
		} catch {
			/* 无清单或读不动：不入快照（.bin 之外的悬挂目录也不报） */
		}
	};
	for (const name of names) {
		if (name === ".bin" || name === SNAPSHOT_NAME) continue;
		const dir = join(nodeModules, name);
		if (name.startsWith("@")) {
			let inner: string[] = [];
			try {
				inner = readdirSync(dir);
			} catch {
				continue;
			}
			for (const sub of inner) push(`${name}/${sub}`, join(dir, sub));
		} else {
			push(name, dir);
		}
	}
	return out;
}

export interface DepsDiff {
	added: string[];
	modified: string[];
	removed: string[];
}

/** 两次清单的差集（包名 → `name@version` 描述，修改项带 `旧→新`）；首次（prev 为 undefined）恒为空。 */
export function diffDepsSnapshot(prev: DepsSnapshot | undefined, next: DepsSnapshot): DepsDiff {
	const added: string[] = [];
	const modified: string[] = [];
	const removed: string[] = [];
	if (!prev) return { added, modified, removed };
	for (const [name, entry] of Object.entries(next)) {
		const before = prev[name];
		if (!before) added.push(`${name}@${entry.version}`);
		else if (before.version !== entry.version || before.bytes !== entry.bytes)
			modified.push(`${name}@${before.version}→${entry.version}`);
	}
	for (const [name, before] of Object.entries(prev)) {
		if (!(name in next)) removed.push(`${name}@${before.version}`);
	}
	return { added, modified, removed };
}

/** 每类最多列 5 条，超出只报总数。 */
const DIFF_CAP = 5;
function list(names: string[]): string {
	return names.length <= DIFF_CAP ? names.join("、") : `${names.slice(0, DIFF_CAP).join("、")} 等 ${names.length} 个`;
}

/** 差集 → 一行提示；无变化返回 undefined。文案走 UI 通道，不进模型上下文。 */
export function formatDepsChange(diff: DepsDiff): string | undefined {
	if (diff.added.length + diff.modified.length + diff.removed.length === 0) return undefined;
	const parts: string[] = [];
	if (diff.added.length > 0) parts.push(`新增 ${list(diff.added)}`);
	if (diff.modified.length > 0) parts.push(`修改 ${list(diff.modified)}`);
	if (diff.removed.length > 0) parts.push(`删除 ${list(diff.removed)}`);
	return `deps-guard：依赖树有变化 — ${parts.join("；")}`;
}

/**
 * 比对并刷新快照：首次（无快照/坏快照）只写不报；之后有差异返回一行提示，并把新清单写回去。
 * 永向调用方抛错：写不进快照只返回 `written: false`，下次 spawn 再试。
 */
export function checkDepsTree(opts: { nodeModules: string; snapshotFile?: string; limit?: number; nowMs?: number }): {
	notice?: string;
	written: boolean;
} {
	const file = opts.snapshotFile ?? snapshotFileFor(opts.nodeModules);
	const limit = opts.limit ?? 20_000;
	// TTL 快路径：显式 snapshotFile（自定义布局/单测）不走缓存，只缓存默认布局的生产路径。
	const nowMs = opts.nowMs ?? Date.now();
	if (!opts.snapshotFile) {
		const hit = depsScanCache.get(`${fwd(opts.nodeModules)}\u0000${limit}`);
		if (hit && nowMs - hit.at < DEPS_SCAN_TTL_MS) return { written: false };
	}
	const next = scanDepsTree(opts.nodeModules, limit);
	if (!opts.snapshotFile) depsScanCache.set(`${fwd(opts.nodeModules)}\u0000${limit}`, { snapshot: next, at: nowMs });
	// 旧位置（发布根）遗留的快照读一次当基线，写进新位置后再删掉：跨升级不丢「依赖树变过」这条信息。
	const legacy = opts.snapshotFile || file === join(dirname(opts.nodeModules), SNAPSHOT_NAME)
		? undefined
		: join(dirname(opts.nodeModules), SNAPSHOT_NAME);
	let prev: DepsSnapshot | undefined;
	for (const candidate of [file, legacy]) {
		if (!candidate) continue;
		try {
			const raw = JSON.parse(readFileSync(candidate, "utf8")) as SnapshotFile;
			if (raw && raw.version === SNAPSHOT_VERSION && raw.entries) {
				prev = raw.entries;
				break;
			}
		} catch {
			/* 缺文件 / 坏 JSON 一律当首次 */
		}
	}
	const notice = prev ? formatDepsChange(diffDepsSnapshot(prev, next)) : undefined;
	let written = false;
	try {
		// 原子写（临时文件 + rename）：快照是 JSON 存储，走仓库的唯一写入缝 state.ts:writeJson
		writeJson(file, {
			version: SNAPSHOT_VERSION,
			takenAt: new Date().toISOString(),
			nodeModules: fwd(opts.nodeModules),
			entries: next,
		});
		written = true;
		if (legacy && existsSync(legacy)) {
			try {
				unlinkSync(legacy);
			} catch {
				/* 旧位置清不掉不影响检测 */
			}
		}
	} catch {
		/* 快照写不进不影响 spawn */
	}
	if (!opts.snapshotFile) pruneStaleSnapshots(opts.nodeModules, file);
	return { notice, written };
}

