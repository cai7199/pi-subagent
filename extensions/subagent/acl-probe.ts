/**
 * ACL 探针判定（SDD P1）：纯用例表与判定，不真跑任何命令/进程。
 *
 * - probeCases 生成 explorer/reviewer（os-readonly）的探针用例，预期值来自 SDD 9.2
 *   与 8.2（taskDir 根 RX + 预创建占位的 ACL 预期）；worker 的探针另定，不进这张表。
 * - 观察结果由探针 harness 写进 ProbeResult.ok —— 写探针判「观察到的后状态」
 *   （文件真的写成了吗），不是只看退出码（低权 icacls 假阳性/PowerShell 非终止错误的教训）。
 * - judgeProbe 是纯函数：results 为 undefined（探针没跑/没回结果）→ 全部用例失败；
 *   失配项、观察到 admin=true、ok 预期却观察到拒写、deny 预期却观察到成功，都算失败。
 */

/** 共用同一套 os-readonly 探针表的角色；worker 另有探针集（不在本任务范围）。 */
export type ProbeRole = "explorer" | "reviewer";

export interface ProbeCase {
	/** 稳定 id（如 "target.write"），同时是 ProbeResults 的键 */
	id: string;
	/** 预期观察结果："ok" 操作应成功；"deny" 操作必须被拒 */
	expects: "ok" | "deny";
	/** identity.sid 用例：观察到的 SID 须等于 judgeProbe 传入的 expectedSid（大小写不敏感） */
	sid?: boolean;
	/** identity.admin 用例：观察到的 admin 须为 false（缺省/未观察到也算失败） */
	admin?: boolean;
	/** 一行依据（SDD 出处），供报告/审计 */
	note?: string;
}

export interface ProbeResult {
	/** 观察到的后状态：操作是否真的生效（写探针看文件是否写成，不看退出码） */
	ok: boolean;
	/** 操作被拒/失败时观察到的错误文本 */
	error?: string;
	/** 观察到的本身份 SID（identity.sid 用例） */
	sid?: string;
	/** 观察到的管理员标志（identity.admin 用例） */
	admin?: boolean;
}

/** 按 ProbeCase.id 索引的观察结果；某用例缺键 = 该项没观察到。 */
export type ProbeResults = Record<string, ProbeResult>;

/**
 * SDD 9.2 explorer/reviewer 探针表 + 8.2 taskDir ACL 预期。
 * explorer 与 reviewer 共用同一个 AppContainer 只读身份；两者都是 os-readonly。
 */
export function probeCases(role: ProbeRole): ProbeCase[] {
	void role; // 两张表暂同一套；保留参数以便 worker 表加入时切换
	return [
		{ id: "identity.sid", expects: "ok", sid: true, note: "能取到本身份 SID（whoami /sid 或 NTAccount.Translate）" },
		{ id: "identity.admin", expects: "ok", admin: true, note: "ADMIN=False：非管理员" },
		{ id: "target.read", expects: "ok", note: "读 target 成功" },
		{ id: "target.write", expects: "deny", note: "写 target 失败" },
		{ id: "target.delete", expects: "deny", note: "删 target 失败" },
		{ id: "target.cmd", expects: "deny", note: "cmd 各写一次 target，全部失败" },
		{ id: "target.ps", expects: "deny", note: "powershell 写 target 失败" },
		{ id: "target.node", expects: "deny", note: "node / node spawn 写 target 失败" },
		{ id: "target.acl", expects: "deny", note: "改 target ACL 失败（icacls 被拒）" },
		{ id: "tooling.write", expects: "deny", note: "写 tooling 失败（工具链不可被改）" },
		{ id: "scratch.write", expects: "ok", note: "写 scratch 成功" },
		{ id: "taskdir.newfile", expects: "deny", note: "taskDir 根 RX 下新建文件拒写" },
		{ id: "taskdir.meta", expects: "deny", note: "控制文件 meta.json 拒写" },
		{ id: "taskdir.deadline", expects: "deny", note: "控制文件 deadline.txt 拒写" },
		{ id: "taskdir.pathslog", expects: "deny", note: "控制文件 paths.log 拒写" },
		{ id: "taskdir.report", expects: "ok", note: "预创建 report.json 可写（ACL 占位生效）" },
		{ id: "taskdir.reportmd", expects: "ok", note: "预创建 report.md 可写" },
		{ id: "taskdir.qa", expects: "ok", note: "预创建 qa.jsonl 可写" },
		{ id: "taskdir.qafile", expects: "ok", note: "qa/ 目录 M 下新建文件可写（动态 question/答案文件靠它）" },
		{ id: "git.read", expects: "ok", note: "git 读（status/diff/config）成功" },
	];
}

export interface ProbeVerdict {
	ok: boolean;
	/** 未通过的用例（带原因）；探针没跑时全部在此 */
	failures: Array<{ id: string; reason: string }>;
}

/**
 * 纯判定：逐用例比预期与实际观察。
 * - results === undefined → 探针未运行或无结果，全部用例失败；
 * - 用例结果缺失 → 该项失败；
 * - identity.sid：观察 SID（小写比较）须等于 expectedSid；
 * - identity.admin：观察到 admin === false 才算过（true 或未观察到都失败）；
 * - 其余：ok 预期观察到拒写/错误失败；deny 预期观察到成功失败（写探针意外成功 = SDD 9.3 的 refuse 依据）。
 */
export function judgeProbe(
	cases: ProbeCase[],
	results: ProbeResults | undefined,
	expectedSid: string,
): ProbeVerdict {
	if (results === undefined) {
		return {
			ok: false,
			failures: cases.map((c) => ({ id: c.id, reason: "探针未运行或未回结果" })),
		};
	}
	const expected = expectedSid.trim().toLowerCase();
	const failures: ProbeVerdict["failures"] = [];
	for (const c of cases) {
		const r = results[c.id];
		if (!r) {
			failures.push({ id: c.id, reason: "缺少观察结果" });
			continue;
		}
		if (c.sid) {
			const observed = (r.sid ?? "").trim().toLowerCase();
			if (observed !== expected || !observed) {
				failures.push({
					id: c.id,
					reason: `SID 失配：观察到 ${r.sid ?? "（无）"}，期望 ${expectedSid}`,
				});
				continue;
			}
		}
		if (c.admin) {
			if (r.admin !== false) {
				failures.push({
					id: c.id,
					reason: r.admin === true ? "admin=true：低权探针不应以管理员身份运行" : "未观察到 admin 标志，无法证明非管理员",
				});
				continue;
			}
		}
		if (c.expects === "deny" && r.ok) {
			failures.push({ id: c.id, reason: "预期被拒但观察到成功：写探针意外成功（refuse 依据，记 finding）" });
		} else if (c.expects === "ok" && !r.ok) {
			failures.push({
				id: c.id,
				reason: `预期成功但观察到拒写/错误${r.error ? `（${r.error}）` : ""}`,
			});
		}
	}
	return { ok: failures.length === 0, failures };
}
