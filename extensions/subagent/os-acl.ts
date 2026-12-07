/**
 * P1 reviewer OS 级 ACL 层（NTFS，task capability）：精确规格构造 + icacls 经注入 Runner 执行/回收。
 *
 * P0 的 isolation-capability.ts 做模式门（不动）；本模块只做门后的 ACL 落地：
 * buildReviewerAclPlan 发 VM（vm-win11）验证过的 icacls 序列——保护根先 clean（清掉本 SID
 * 旧 deny/grant，重放不叠加）→ deny 精确位 → grant RX；taskDir 根 RX；scratch/qa 目录与
 * 预创建输出文件显式 M；taskDir 内已存在的控制文件 deny 精确写位。applyAcl/rollbackAcl/
 * releaseAcl 执行与回收。单测用假 Runner，绝不真跑 icacls；模块不碰 fs、不跑 PowerShell。
 *
 * VM 证据：泛型 (W,D) 的 deny 会连读一起拒（带 Synchronize/READ_CONTROL），deny 只用精确位
 * WD,AD,DE,DC,WDAC,WO（复用 P0 的 ACL_DENY_RIGHTS，单一事实源）。目录 ACE 带 (OI)(CI)，
 * 文件 ACE 不带继承标志。主体一律 SID，绝不拼接用户名；/grant:r 只替换该 SID 自己的 grant。
 */
import { ACL_DENY_RIGHTS } from "./isolation-capability.ts";
import type { Runner } from "./deps-guard.ts";

export type AclOp = "remove-d" | "remove-g" | "deny" | "grant-r";

export interface AclStep {
	op: AclOp;
	path: string;
	/** deny/grant-r：`SID[:flags](rights)` 完整 ACE；remove-d/remove-g：主体（SID）。 */
	spec: string;
}

export interface AclPlan {
	role: "reviewer" | "explorer" | "worker";
	user: string;
	sid: string;
	apply: AclStep[];
	/** release 序列：apply 根序的逆序，每根 /remove:d + /remove:g（只动本 SID，绝不 /restore）。 */
	release: AclStep[];
	/** applyAcl 之前调用方必须已存在的对象（ACL 只能授予已存在对象：目录预建 + 输出文件占位）。 */
	precreated: string[];
}

export interface ReviewerAclPlanInput {
	/** 只读/低权写角色；explorer/reviewer 共用 os-readonly，worker 用 os-write，默认 reviewer。 */
	role?: "reviewer" | "explorer" | "worker";
	/** 保护根：被评审仓库。 */
	target: string;
	/** 保护根：工具链（node_modules/CLI），必须保持全量只读。 */
	tooling: string;
	taskDir: string;
	/** <taskDir>\scratch 与 <taskDir>\qa：低权可写的两个显式 M 目录。 */
	scratchDir: string;
	qaDir: string;
	/** 预创建占位输出文件（内容仍由子代理生成，这里只为 M 授权已存在对象）。 */
	reportJson: string;
	reportMd: string;
	qaJsonl: string;
	probeResult: string;
	/** taskDir 内已存在的控制文件（meta.json / deadline.txt / paths.log / owner.json / interrupted.json / net\policy.json …）。 */
	controls: string[];
	/** 额外的低权可写目录（sessions/tmp/低权 profile/agent/lens 等）；不存在时由调用方先创建。 */
	extraWritableDirs?: string[];
	/** 额外只读的父目录（例如父 agent 根/.pi-lens 的 traverse 点）；只给本目录 (RX)，不继承到子目录。 */
	extraReadOnlyDirs?: string[];
	/** 额外只读的目录树（扩展/技能包）；给 (OI)(CI)(RX)，只读不写。 */
	extraReadOnlyTrees?: string[];
	/** 额外只读的单个文件（扩展入口/技能文件）；给文件 (RX)。 */
	extraReadOnlyFiles?: string[];
	/** 额外的低权可写文件（例如 env 文件）；不存在时由调用方先创建。 */
	extraWritableFiles?: string[];
	user: string;
	sid: string;
}

/** op → icacls 旗标。 */
const FLAG: Record<AclOp, string> = {
	"remove-d": "/remove:d",
	"remove-g": "/remove:g",
	deny: "/deny",
	"grant-r": "/grant:r",
};

const DENY_BITS = ACL_DENY_RIGHTS.join(",");

/** icacls 对部分路径失败时可能仍 exit 0（逐路径错误在 stdout 里）——exit ≠ 0 或输出含失败标记都算失败。 */
function icaclsFailed(res: { status: number; stdout: string }): boolean {
	return res.status !== 0 || /Access is denied\./.test(res.stdout) || /cannot be processed/.test(res.stdout);
}

/**
 * clean 步（remove-d/remove-g）的幂等 no-op：对象上没有本 SID 的显式 ACE 时，
 * icacls 会报 “Successfully processed 0 files; Failed processing 1 files” 并 exit≠0。
 * 这不是权限失败；后续 deny/grant 会补上，不能让整个 spawn 因此失败。
 * 只认“0 files”本地化输出，真正的 Access denied 仍按失败处理。
 */
function cleanStepNoop(res: { status: number; stdout: string }, op: AclOp): boolean {
	if (op !== "remove-d" && op !== "remove-g") return false;
	if (res.status === 0) return false;
	// icacls 按控制台代码页输出；Node 用 UTF-8 解码中文系统时会是 mojibake，
	// 所以除英文/中文原文外，还要认“0 个成功、1 个失败”的数字形态。
	if (/Access is denied|cannot be processed|拒绝访问|无法处理/i.test(res.stdout)) return false;
	if (/Successfully processed\s*0\s*files|已成功处理\s*0\s*个文件/i.test(res.stdout)) return true;
	return /(?:^|\D)0\D{0,80}1(?:\D|$)|(?:^|\D)1\D{0,80}0(?:\D|$)/.test(res.stdout);
}

/** 路径规范化（包含判断用）：小写、反斜杠、去尾斜杠。 */
function norm(p: string): string {
	return p.trim().toLowerCase().replace(/\//g, "\\").replace(/\\+$/, "");
}

/** child 是否等于或位于 root 之下（大小写不敏感，Windows 分隔符）。 */
function containsPath(root: string, child: string): boolean {
	const r = norm(root);
	const c = norm(child);
	return c === r || c.startsWith(`${r}\\`);
}

/**
 * 构造 reviewer 的 icacls 计划（纯构造，不执行）。
 *
 * 包含保护：显式授权会击穿包含树的继承 deny——taskDir/scratch/qa/输出/controls 落在 tooling
 * 内，或 target 与 tooling 互相包含（同 SID 两根的 ACE 顺序宿主相关）→ 直接抛错拒绝。
 */
export function buildReviewerAclPlan(input: ReviewerAclPlanInput): AclPlan {
	const { target, tooling, taskDir, scratchDir, qaDir, reportJson, reportMd, qaJsonl, probeResult, controls, user, sid } = input;
	const role = input.role ?? "reviewer";

	if (containsPath(target, tooling) || containsPath(tooling, target))
		throw new Error(`target/tooling overlap: ${target} <-> ${tooling}`);
	for (const p of [taskDir, scratchDir, qaDir, reportJson, reportMd, qaJsonl, probeResult, ...controls]) {
		if (containsPath(tooling, p))
			throw new Error(`task territory under tooling: ${p} — tooling must stay read-only`);
	}

	// icacls 的 SID 主体必须带 `*` 前缀，否则会被当成账户名（实测 exit 1332）；
	// 文件/目录的“主体:权限”冒号也不能省。
	const owner = `*${sid}`;
	const dirDeny = `${owner}:(OI)(CI)(${DENY_BITS})`;
	const dirRx = `${owner}:(OI)(CI)(RX)`;
	const dirM = `${owner}:(OI)(CI)(M)`;
	const dirTraverse = `${owner}:(RX)`;
	const fileRx = `${owner}:(RX)`;
	const fileDeny = `${owner}:(${DENY_BITS})`;
	const fileM = `${owner}:(M)`;

	const apply: AclStep[] = [
		// 保护根：clean（防重复叠加）→ deny 精确位 → grant RX（只加 RX 不够：继承的写 allow 仍在，必须显式 deny）
		{ op: "remove-d", path: target, spec: owner },
		{ op: "remove-g", path: target, spec: owner },
		{ op: "deny", path: target, spec: dirDeny },
		{ op: "grant-r", path: target, spec: dirRx },
		{ op: "remove-d", path: tooling, spec: owner },
		{ op: "remove-g", path: tooling, spec: owner },
		{ op: "deny", path: tooling, spec: dirDeny },
		{ op: "grant-r", path: tooling, spec: dirRx },
		// taskDir 根 RX（不根 M）；scratch/qa 显式目录 M
		{ op: "grant-r", path: taskDir, spec: dirRx },
		{ op: "grant-r", path: scratchDir, spec: dirM },
		{ op: "grant-r", path: qaDir, spec: dirM },
		// 预创建输出文件：文件 M（无继承标志）
		{ op: "grant-r", path: reportJson, spec: fileM },
		{ op: "grant-r", path: reportMd, spec: fileM },
		{ op: "grant-r", path: qaJsonl, spec: fileM },
		{ op: "grant-r", path: probeResult, spec: fileM },
	];
	for (const c of controls) apply.push({ op: "deny", path: c, spec: fileDeny });
	for (const dir of input.extraWritableDirs ?? []) apply.push({ op: "grant-r", path: dir, spec: dirM });
	for (const dir of input.extraReadOnlyDirs ?? []) apply.push({ op: "grant-r", path: dir, spec: dirTraverse });
	for (const dir of input.extraReadOnlyTrees ?? []) apply.push({ op: "grant-r", path: dir, spec: dirRx });
	for (const file of input.extraReadOnlyFiles ?? []) apply.push({ op: "grant-r", path: file, spec: fileRx });
	for (const file of input.extraWritableFiles ?? []) apply.push({ op: "grant-r", path: file, spec: fileM });

	// release：apply 根序逆序，每根 /remove:d + /remove:g（只动本 SID；icacls 对不存在的 ACE 也 exit 0，双跑幂等）
	const roots: string[] = [];
	for (const s of apply) {
		if ((s.op === "deny" || s.op === "grant-r") && !roots.includes(s.path)) roots.push(s.path);
	}
	const release: AclStep[] = [];
	for (const p of [...roots].reverse()) {
		release.push({ op: "remove-d", path: p, spec: owner }, { op: "remove-g", path: p, spec: owner });
	}

	return {
		role,
		user,
		sid,
		apply,
		release,
		precreated: [
			scratchDir,
			qaDir,
			reportJson,
			reportMd,
			qaJsonl,
			probeResult,
			...(input.extraWritableDirs ?? []),
			...(input.extraReadOnlyDirs ?? []),
			...(input.extraReadOnlyTrees ?? []),
			...(input.extraReadOnlyFiles ?? []),
			...(input.extraWritableFiles ?? []),
		],
	};
}

export interface ApplyAclResult {
	ok: boolean;
	/** 成功执行的步数（失败步之前的全部步骤）。 */
	applied: number;
	failed?: AclStep & { status: number; stdout: string };
}

/** 按序执行 apply；首败即停（exit ≠ 0 或 stdout 含 'Access is denied.'/'cannot be processed'）。 */
export function applyAcl(plan: AclPlan, run: Runner): ApplyAclResult {
	for (let i = 0; i < plan.apply.length; i += 1) {
		const step = plan.apply[i];
		const res = run("icacls", [step.path, FLAG[step.op], step.spec]);
		if (icaclsFailed(res) && !cleanStepNoop(res, step.op))
			return { ok: false, applied: i, failed: { ...step, status: res.status, stdout: res.stdout } };
	}
	return { ok: true, applied: plan.apply.length };
}

/**
 * 部分应用后的回收：只逆做已应用的 deny/grant-r（remove-d / remove:g，逆序），
 * clean 步（remove-d/remove-g）没有可逆对象。Runner 异常向上传，由调用方（崩溃路径）决定吞法。
 */
export function rollbackAcl(plan: AclPlan, applied: number, run: Runner): void {
	const owner = `*${plan.sid}`;
	for (let i = applied - 1; i >= 0; i -= 1) {
		const step = plan.apply[i];
		if (step.op === "deny") run("icacls", [step.path, "/remove:d", owner]);
		else if (step.op === "grant-r") run("icacls", [step.path, "/remove:g", owner]);
	}
}

/** 执行 plan.release（幂等：二次调用全是 no-op）；首败即停 → false，残留 ACE 交 sweepStaleOsAclLeases 下次纠正。 */
export function releaseAcl(plan: AclPlan, run: Runner): boolean {
	for (const step of plan.release) {
		const res = run("icacls", [step.path, FLAG[step.op], step.spec]);
		if (icaclsFailed(res)) return false;
	}
	return true;
}

const SID_RE = /^S-\d+(?:-\d+)*$/;
const DENY_SET = new Set<string>(ACL_DENY_RIGHTS);
/** grant 里的写类权限（RX/R/X 是读类，deny 根下无害）。 */
const WRITE_RIGHTS = new Set(["M", "W", "F", "D", "WD", "DW"]);

/** 从规格抠主体：先取首个 ":" 前缀（带 flags 的 ACE），否则取尾部 "(…)" 权限组之前的裸前缀。 */
function principalOf(spec: string): string {
	const i = spec.indexOf(":");
	const raw = i !== -1 ? spec.slice(0, i) : (/\([^()]*\)$/.exec(spec) ? spec.slice(0, /\([^()]*\)$/.exec(spec)!.index) : spec);
	return raw.replace(/^\*/, "");
}

/** 尾部 "(…)" 权限组；没有返回 undefined。 */
function rightsOf(spec: string): string[] | undefined {
	const m = /\(([^()]*)\)$/.exec(spec);
	return m ? m[1].split(",").map((r) => r.trim()).filter((r) => r.length > 0) : undefined;
}

/**
 * 计划体检（对计划对象本身的第二道闸，覆盖未来手搓/worker 计划）：
 * - deny 权限组必须全是精确位，泛型 W/D/M 标记（VM 证据：会连读一起拒）；
 * - 规格主体必须全 SID（绝不拼接用户名）；
 * - 同对象 deny + 写授权重叠（deny 胜出，grant 是死 ACE）；
 * - 写授权落在 deny 根下且无包含它的 grant-r 罩住（在只读树上打写洞）。
 */
export function planFindings(plan: AclPlan): string[] {
	const findings: string[] = [];
	const denyNorms = new Set<string>();
	const writeGrantNorms = new Set<string>();
	const grantNorms = new Set<string>();
	for (const step of [...plan.apply, ...plan.release]) {
		const principal = principalOf(step.spec);
		if (!SID_RE.test(principal))
			findings.push(`non-SID principal '${principal}' in ${step.op} on '${step.path}'`);
		if (step.op === "deny") {
			const rights = rightsOf(step.spec);
			if (rights === undefined) {
				findings.push(`deny spec without a rights group on '${step.path}': '${step.spec}'`);
			} else {
				const bad = rights.filter((r) => !DENY_SET.has(r));
				if (bad.length > 0)
					findings.push(`generic deny rights (${bad.join(",")}) on '${step.path}' — VM evidence: generic bits block reads, only WD,AD,DE,DC,WDAC,WO are usable`);
				denyNorms.add(norm(step.path));
			}
		} else if (step.op === "grant-r") {
			const p = norm(step.path);
			grantNorms.add(p);
			const rights = rightsOf(step.spec);
			if (rights?.some((r) => WRITE_RIGHTS.has(r))) writeGrantNorms.add(p);
		}
	}
	for (const p of writeGrantNorms) {
		if (denyNorms.has(p))
			findings.push(`overlap: deny and write grant both on '${p}' — deny wins, the grant is dead`);
		const under = [...denyNorms].filter((d) => p.startsWith(`${d}\\`));
		if (under.length > 0) {
			const shielded = [...grantNorms].some((g) => g !== p && p.startsWith(`${g}\\`));
			if (!shielded)
				findings.push(`unsafe containment: write grant on '${p}' under denied root '${under[0]}' with no shielding grant`);
		}
	}
	return findings;
}
