/**
 * 隔离能力骨架（SDD P0）：只做纯判定与规格生成，不改任何默认派发行为。
 *
 * 这里回答“这台机器/这组路径能不能上 OS 级只读/写隔离”，不执行 ACL、
 * 不启动低权进程、不写审计。真正的探测/落地在后续阶段接。
 */

import type { FsKind } from "./deps-guard.ts";

export type IsolationRole = "explorer" | "reviewer" | "worker";
/** Reserved readers cannot opt into writes. All other named write agents use a worktree. */
export function lowPrivRoleFor(shell: string | undefined, agent: string): IsolationRole | undefined {
	const name = agent.trim().toLowerCase();
	if (!name) return undefined;
	if (name === "explorer" || name === "reviewer") return name;
	return shell === "readonly" ? "reviewer" : "worker";
}

export type IsolationMode = "os-readonly" | "os-write" | "best-effort" | "refuse";

export type PathKind = "drive" | "unc" | "relative" | "device" | "rooted";
export type ReparseKind = "none" | "junction" | "symlink" | "unknown";

export interface PathClassification {
	kind: PathKind;
	drive?: string;
}

/**
 * 只做路径形态分类；不访问文件系统。
 * UNC 单独一类，避免把 `\\server\share` 当成带盘符的本地路径。
 */
export function classifyPath(path: string): PathClassification {
	const raw = path.trim();
	if (!raw) return { kind: "relative" };

	// \\?\UNC\server\share\...
	if (/^\\\\\?\\UNC\\/i.test(raw)) return { kind: "unc" };
	// \\?\C:\...
	const extendedDrive = /^\\\\\?\\([A-Za-z]):(?:[\\/]|$)/.exec(raw);
	if (extendedDrive) return { kind: "drive", drive: `${extendedDrive[1].toUpperCase()}:` };
	// \\.\C:\... / \\.\pipe\...
	if (/^\\\\[.?]\\./.test(raw)) return { kind: "device" };
	// \\server\share\... 或 //server/share/...
	if (/^\\\\[^\\/?]+[\\/][^\\/]+/.test(raw) || /^\/\/(?!\?\/UNC\/)[^/]+\/[^/]+/i.test(raw)) {
		return { kind: "unc" };
	}

	const drive = /^([A-Za-z]):(?:[\\/]|$)/.exec(raw);
	if (drive) return { kind: "drive", drive: `${drive[1].toUpperCase()}:` };
	if (raw.startsWith("\\") || raw.startsWith("/")) return { kind: "rooted" };
	return { kind: "relative" };
}

export interface PathFacts {
	path: string;
	kind: PathKind;
	drive?: string;
	fs: FsKind;
	exists: boolean;
	directory: boolean;
	reparse: ReparseKind;
}

export interface IsolationFacts {
	target?: PathFacts;
	tooling?: PathFacts;
	scratch?: PathFacts;
}

export interface IsolationPolicy {
	/** 非 NTFS target 是否允许降级到文本闸；tooling 非 NTFS 永远拒绝。 */
	allowBestEffort: boolean;
}

export interface IsolationCheck {
	name: string;
	ok: boolean;
	detail?: string;
}

export interface IsolationDecision {
	mode: IsolationMode;
	role: IsolationRole;
	checks: IsolationCheck[];
	reasons: string[];
	/** 由调用方在真正落地时交给 icacls；这里只生成规格。 */
	aclDeny: string;
}

/** 与 vm-win11 实测一致：不能用泛型 (W,D)，否则会连读一起拒。 */
export const ACL_DENY_RIGHTS = ["WD", "AD", "DE", "DC", "WDAC", "WO"] as const;

export function formatAclDeny(user: string): string {
	const name = user.trim();
	if (!name) throw new Error("ACL deny 需要非空用户");
	return `${name}:(OI)(CI)(${ACL_DENY_RIGHTS.join(",")})`;
}

function check(
	checks: IsolationCheck[],
	name: string,
	ok: boolean,
	detail: string,
): void {
	checks.push({ name, ok, detail });
}

function aclUser(role: IsolationRole): string {
	return role === "worker" ? "pi-worker" : "pi-reader";
}

function isAclVolume(fs: FsKind): boolean {
	return fs === "ntfs" || fs === "refs";
}

/**
 * 判定隔离档位。纯函数：facts 由调用方探测后传入。
 *
 * - explorer/reviewer 全绿 → os-readonly
 * - worker 全绿且 scratch 可写 → os-write
 * - 只有 target 是非 ACL 卷且显式 allowBestEffort → best-effort
 * - tooling 非 NTFS/ReFS、UNC、junction、未知卷、缺目录 → refuse
 */
export function decideIsolation(
	role: IsolationRole,
	facts: IsolationFacts,
	policy: IsolationPolicy,
): IsolationDecision {
	const checks: IsolationCheck[] = [];
	const reasons: string[] = [];
	const { target, tooling, scratch } = facts;

	check(checks, "target-exists", !!target?.exists && !!target.directory, target ? target.path : "未提供 target");
	if (!target?.exists || !target.directory) reasons.push("target 不存在或不是目录");

	check(checks, "tooling-exists", !!tooling?.exists && !!tooling.directory, tooling ? tooling.path : "未提供 tooling");
	if (!tooling?.exists || !tooling.directory) reasons.push("tooling 不存在或不是目录");

	check(checks, "target-kind", target?.kind === "drive", target ? target.kind : "未提供 target");
	if (target && target.kind !== "drive") reasons.push(`target 路径不是本地盘符（${target.kind}）`);

	check(checks, "tooling-kind", tooling?.kind === "drive", tooling ? tooling.kind : "未提供 tooling");
	if (tooling && tooling.kind !== "drive") reasons.push(`tooling 路径不是本地盘符（${tooling.kind}）`);

	check(checks, "target-reparse", target?.reparse === "none", target ? target.reparse : "未提供 target");
	if (target && target.reparse !== "none") reasons.push(`target 是 ${target.reparse} 重解析点，不自动信任`);

	check(checks, "tooling-reparse", tooling?.reparse === "none", tooling ? tooling.reparse : "未提供 tooling");
	if (tooling && tooling.reparse !== "none") reasons.push(`tooling 是 ${tooling.reparse} 重解析点，不自动信任`);

	const targetFsOk = !!target && isAclVolume(target.fs);
	check(checks, "target-fs", targetFsOk, target ? target.fs : "未提供 target");
	if (target && target.fs === "other") reasons.push("target 卷不是 NTFS/ReFS（exFAT/FAT 没有 ACL）");
	else if (target && target.fs === "unknown") reasons.push("target 卷类型未知");

	const toolingFsOk = !!tooling && isAclVolume(tooling.fs);
	check(checks, "tooling-fs", toolingFsOk, tooling ? tooling.fs : "未提供 tooling");
	if (tooling && !toolingFsOk) reasons.push(`tooling 卷不是 NTFS/ReFS（${tooling.fs}），不能加 ACL`);

	let scratchOk = true;
	if (role === "worker") {
		scratchOk = !!scratch?.exists && !!scratch.directory && isAclVolume(scratch.fs);
		check(checks, "scratch-exists", !!scratch?.exists && !!scratch.directory, scratch ? scratch.path : "worker 未提供 scratch");
		if (!scratch?.exists || !scratch.directory) reasons.push("worker 的 scratch 不存在或不是目录");
		check(checks, "scratch-fs", !!scratch && isAclVolume(scratch.fs), scratch ? scratch.fs : "worker 未提供 scratch");
		if (scratch && !isAclVolume(scratch.fs)) reasons.push("worker 的 scratch 不是 NTFS/ReFS");
		check(checks, "scratch-reparse", scratch?.reparse === "none", scratch ? scratch.reparse : "worker 未提供 scratch");
		if (scratch && scratch.reparse !== "none") reasons.push(`worker 的 scratch 是 ${scratch.reparse} 重解析点`);
	}

	const hardFail =
		!target?.exists ||
		!target.directory ||
		!tooling?.exists ||
		!tooling.directory ||
		target.kind !== "drive" ||
		tooling.kind !== "drive" ||
		target.reparse !== "none" ||
		tooling.reparse !== "none" ||
		!toolingFsOk ||
		(role === "worker" && !scratchOk);

	let mode: IsolationMode;
	if (hardFail) {
		mode = "refuse";
	} else if (targetFsOk) {
		mode = role === "worker" ? "os-write" : "os-readonly";
	} else if (policy.allowBestEffort && target.fs === "other") {
		mode = "best-effort";
	} else {
		mode = "refuse";
	}

	return {
		mode,
		role,
		checks,
		reasons,
		aclDeny: formatAclDeny(aclUser(role)),
	};
}

/** 单行报告：不写文件，交给父侧/日志决定落点。 */
export function formatIsolationReport(decision: IsolationDecision): string {
	const failed = decision.checks.filter((c) => !c.ok).map((c) => c.name);
	const status = failed.length === 0 ? "checks=ok" : `checks=fail(${failed.join(",")})`;
	return `mode=${decision.mode} role=${decision.role} acl=${decision.aclDeny} ${status}`;
}
