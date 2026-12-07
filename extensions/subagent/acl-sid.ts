/**
 * ACL SID / owner 检测（SDD P1 preflight）：纯解析与判定，不真跑命令。
 *
 * - resolveUserSid / ownerOf 只构造 powershell 命令，执行走注入的 Runner
 *   （deps-guard 的 Runner）；单测用假 runner，绝不真跑 NTAccount.Translate / Get-Acl。
 * - 低权 PowerShell 在 VM 上起不来（0xC0000142）：这里只负责「父侧」拼命令与解析输出，
 *   在父侧同权进程里跑；命令失败/异常一律安静降级 undefined，不抛。
 * - SID 解析 locale 无关：只认 ASCII 的 SID 模式与两个知名 SID 的 ASCII 名形式，
 *   不假设本地化组名，也不做大小写假设（比较时统一小写，匹配结果原样返回）。
 */
import type { Runner } from "./deps-guard.ts";

/** 宽松 SID 模式：S-<段>-<段>…；大小写不敏感（whoami 输出、.NET 输出都按原样取回）。 */
const SID_RE = /S-\d+(?:-\d+)+/i;

/** 从 .NET NTAccount.Translate 的输出里取最后一个 SID（表输出先列 AccountDomainSid、再列 Value）；取不到返回 undefined。 */
export function parseTranslateSid(out: string): string | undefined {
	const all = (out ?? "").match(new RegExp(SID_RE.source, "gi"));
	return all && all.length > 0 ? all[all.length - 1] : undefined;
}

/** PowerShell 单引号字面量转义：`'` → `''`。 */
function psQuote(value: string): string {
	return value.replace(/'/g, "''");
}

/** 统一的父侧 powershell 调用参数（与 deps-guard 的卷探测兜底同一组开关）。 */
function psArgs(command: string): string[] {
	return ["-NoProfile", "-NonInteractive", "-Command", command];
}

/**
 * 解析 NTAccount.Translate 得到的用户 SID（S-1-5-… 形式）。
 * 构造 `powershell -NoProfile -Command` 的 NTAccount→SecurityIdentifier 调用，
 * 用户名按单引号字面量转义；非零退出或 runner 抛异常 → undefined。
 */
export function resolveUserSid(user: string, run: Runner): string | undefined {
	try {
		const q = psQuote(user.trim());
		const cmd =
			`([System.Security.Principal.NTAccount]'${q}')` +
			`.Translate([System.Security.Principal.SecurityIdentifier]).Value`;
		const res = run("powershell", psArgs(cmd));
		if (res.status !== 0) return undefined;
		return parseTranslateSid(res.stdout ?? "");
	} catch {
		return undefined;
	}
}

/** 从 whoami（/sid）输出里取本身份 SID：`(S-…)` 括注行或裸 SID 行；没有 → undefined。 */
export function selfSid(out: string): string | undefined {
	const m = SID_RE.exec(out ?? "");
	return m ? m[0] : undefined;
}

/**
 * 取路径 owner 的 SID：`(Get-Acl ...).GetOwner([SecurityIdentifier]).Value`，
 * 路径按单引号字面量转义；非零退出、空输出、显示名或异常 → undefined。
 * `.Owner` 是显示名（本地化），`.Owner.Value` 在 PowerShell 里为空，必须走 GetOwner。
 */
export function ownerOf(path: string, run: Runner): string | undefined {
	try {
		const q = psQuote(path);
		const cmd = `(Get-Acl -LiteralPath '${q}').GetOwner([System.Security.Principal.SecurityIdentifier]).Value`;
		const res = run("powershell", psArgs(cmd));
		if (res.status !== 0) return undefined;
		return parseTranslateSid(res.stdout ?? "");
	} catch {
		return undefined;
	}
}

/** owner 不合格时的 finding：owner 是低权身份（不能当 owner），或 Everyone / Authenticated Users 这类宽 owner。 */
export interface OwnerFinding {
	kind: "low-priv" | "everyone" | "authenticated-users";
	owner: string;
}

/** 知名宽 owner（locale 无关：只认 ASCII 的 SID 与规范名形式；比较统一小写，反斜杠归一成 /）。 */
const KNOWN_BAD_OWNERS: Array<{ sids: string[]; names: string[]; kind: "everyone" | "authenticated-users" }> = [
	{ sids: ["s-1-1-0"], names: ["builtin/everyone", "everyone"], kind: "everyone" },
	{ sids: ["s-1-5-114"], names: ["builtin/authenticated users", "authenticated users"], kind: "authenticated-users" },
];

/**
 * 纯判定：owner 是低权 SID、Everyone 或 Authenticated Users 时返回 finding，否则 undefined。
 * owner 为空无从判定 → undefined；lowPrivSid 为空只关掉 low-priv 一项，知名宽 owner 仍报。
 */
export function ownerFinding(owner: string, lowPrivSid: string): OwnerFinding | undefined {
	const raw = (owner ?? "").trim();
	if (!raw) return undefined;
	const low = raw.toLowerCase().replace(/\\/g, "/");
	const lsid = (lowPrivSid ?? "").trim().toLowerCase();
	if (lsid && low === lsid) return { kind: "low-priv", owner: raw };
	for (const bad of KNOWN_BAD_OWNERS) {
		if (bad.sids.includes(low) || bad.names.includes(low)) return { kind: bad.kind, owner: raw };
	}
	return undefined;
}
