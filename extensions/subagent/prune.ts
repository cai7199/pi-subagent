/**
 * 残留分支分类与提示词：安全集静默删，需决断的分支交给模型。
 *
 * 本模块不持有扩展状态：根列表与“本会话可定位的根”由调用方传入。
 */

import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import type { ExtensionContext } from "../lib/host.ts";
import { deleteBranchInHead } from "./git.ts";
import { readMeta, taskPaths } from "./state.ts";
import { repoBasesOf } from "./sweep.ts";
import { TERMINAL_STATES, type TaskState } from "./types.ts";
import {
	branchLogVsHead,
	branchUniqueCommits,
	classifyPruneTask,
	cleanupHasActiveOwner,
	listSubagentBranches,
	patchAlreadyInHead,
	patchChanges,
	patchContentInHead,
	type PruneTaskVerdict,
} from "./worktree.ts";

export interface PruneKeptBranch {
	branch: string;
	repo: string;
	/** 本会话可定位的任务 id（drop 用）；外会话根的任务为 undefined */
	taskId?: string;
	state: TaskState;
	verdict: PruneTaskVerdict;
	endedAt?: string;
	evidence?: string;
}

export interface PruneOrphanBranch {
	branch: string;
	repo: string;
	/** 分支上别的 ref 都到不了的提交数；undefined = 判不出来 */
	commits?: number;
	/** HEAD..branch 的最近提交（verbose 才算）；只作提示，不参与删除判据 */
	log?: string[];
}

export interface PruneResult {
	deleted: { orphan: number; merged: number };
	kept: PruneKeptBranch[];
	orphanKept: PruneOrphanBranch[];
}

/** 只用于提示词的相对时间；解析不出来的不写 */
function pruneAgeText(iso?: string): string {
	const parsed = iso ? Date.parse(iso) : Number.NaN;
	if (!Number.isFinite(parsed)) return "";
	const delta = Math.max(0, Date.now() - parsed);
	if (delta < 60_000) return "just now";
	if (delta < 3_600_000) return `${Math.floor(delta / 60_000)}m ago`;
	if (delta < 86_400_000) return `${Math.floor(delta / 3_600_000)}h ago`;
	return `${Math.floor(delta / 86_400_000)}d ago`;
}

/** 开机摘要：只报数、不点名；明细交给 /subagent-prune 现场拼给模型 */
export function renderPruneSummary(res: PruneResult): string {
	const count = res.kept.length + res.orphanKept.length;
	return `subagent: ${count} branch(es) need a decision — run /subagent-prune to have the model resolve them`;
}

/**
 * 手动入口的模型提示词：每条分支一行事实 + 取证命令 + 处置规则。
 * 无待决断分支返回 undefined（调用方只回一句 nothing needs a decision，不注入、不开轮）。
 */
export function renderPrunePrompt(res: PruneResult, opts: { cwd?: string } = {}): string | undefined {
	const total = res.kept.length + res.orphanKept.length;
	if (total === 0) return undefined;
	const lines: string[] = [
		`<subagent-prune count="${total}" reason="branches left by finished subagent tasks; each needs a decision">`,
		"These branches were left behind by finished subagent tasks. Each entry says why it was kept.",
		"Resolve every branch: keep what is worth keeping; discard the rest only when confirmed or approved by the user. Do not guess.",
		"",
		"Check each branch before acting (run the commands in the branch's repo):",
		"  git log --oneline HEAD..<branch>     # commits not in HEAD",
		"  git diff --stat HEAD...<branch>      # files this branch changes",
		"  git show <branch>:<path>             # a file's content (the task dir may be gone)",
		"",
		"Disposition:",
		"- worth keeping -> merge (or cherry-pick) into the current branch, then git branch -d <branch>",
		"- confirmed not needed (verified worthless or already in HEAD, or the user agreed) -> discard it:",
		"  - line shows task=<id> -> subagent_ops(op:\"drop\", taskId:\"<id>\") deletes the worktree, branch and task dir",
		"  - no task id -> git branch -d <branch>; a refused -d means unmerged — leave it and report",
		"- not sure -> ask_user first; delete only with the user's agreement",
		"git branch -D is blocked by the safety net; use -d only. Never force or bypass a refused delete.",
		"Running tasks and their worktrees are not listed here and must not be touched.",
		"",
		"Branches:",
	];
	// 外仓库的分支只在本会话 cwd 之外时标出 repo：模型要 cd 对地方才能取证
	const foreignRepo = (repo: string): void => {
		if (!opts.cwd) return;
		try {
			if (resolve(repo) !== resolve(opts.cwd)) lines.push(`   repo: ${repo}`);
		} catch {
			/* 路径异常就不写 repo 行，宁可少一行 */
		}
	};
	let index = 0;
	for (const kept of res.kept) {
		index++;
		const bits = [`state=${kept.state}`];
		if (kept.taskId) bits.push(`task=${kept.taskId}`);
		const ranges: string[] = [];
		if (kept.verdict.leftover > 0) ranges.push(`${kept.verdict.leftover} in declared paths`);
		if (kept.verdict.outside > 0) ranges.push(`${kept.verdict.outside} outside`);
		bits.push(`remaining ${kept.verdict.remaining}${ranges.length > 0 ? ` (${ranges.join(", ")})` : ""}`);
		bits.push(`patch ${kept.verdict.files} files, ${kept.verdict.taken} taken`);
		if (kept.evidence) bits.push(`evidence: ${kept.evidence}`);
		const age = pruneAgeText(kept.endedAt);
		if (age) bits.push(`ended ${age}`);
		lines.push(`${index}. ${kept.branch}  ${bits.join(" · ")}`);
		foreignRepo(kept.repo);
	}
	for (const orphan of res.orphanKept) {
		index++;
		const commits =
			orphan.commits === undefined
				? "commit count unknown"
				: `${orphan.commits} commit${orphan.commits === 1 ? "" : "s"} not reachable from any other ref`;
		lines.push(`${index}. ${orphan.branch}  task dir gone · ${commits}`);
		if (orphan.log && orphan.log.length > 0) lines.push(`   log: ${orphan.log.join(" | ")}`);
		foreignRepo(orphan.repo);
	}
	lines.push(
		"",
		"When done: git branch --list 'subagents/*' — report any branch above still listed as left.",
		"Report one line per branch: merged+deleted / deleted / left (with why).",
		"</subagent-prune>",
	);
	return lines.join("\n");
}

/**
 * 分类 `roots` 下的 subagent 分支：安全集（orphan 零提交 / merged / empty / taken）静默删，
 * 其余按 `opts.notify` 报摘要、明细，或什么都不说只返回结果。
 * `ownRoots` 是本会话自己的根：只有这些根里的任务才给 taskId（drop 只查本会话根）。
 */
export async function pruneTaskBranches(
	ui: ExtensionContext["ui"],
	rootsInput: readonly string[],
	ownRoots: ReadonlySet<string>,
	opts: { verbose?: boolean; notify?: "detail" | "summary" | "none" } = {},
): Promise<PruneResult> {
	const roots = [...new Set(rootsInput)];
	const deleted = { orphan: 0, merged: 0 };
	const kept: PruneKeptBranch[] = [];
	/** 任务目录没了但分支上还有提交（未取走改动的唯一副本）：只列不删 */
	const orphanKept: PruneOrphanBranch[] = [];
	for (const r of roots) {
		// sid = root 末级（<repo>/.git/subagents/<sid>，结构性的，不是猜父会话 id）：分支枚举限定本会话，
		// 免得把同一仓库里别的会话的分支误判成 orphan 删掉
		const sid = r.split(/[\\/]/).filter(Boolean).pop() ?? "";
		for (const branch of sid ? await listSubagentBranches(r, `subagents/${sid}/*`) : []) {
			try {
				// 分支名 subagents/<sid>/<taskId>：任务目录按 taskId 找（判据链第一步：任务目录不存在 → orphan）
				const taskId = branch.split("/").pop() ?? "";
				const taskDir = join(r, "tasks", taskId);
				if (!existsSync(taskDir)) {
					// orphan：任务目录没了。但分支上若还有「别的 ref 都到不了的提交」，它就是某份改动的**唯一副本**
					// （第 2 条：leftover 只能 `git show <branch>:<path>` 取），静默删掉就是不可逆的丢失 → 只列不删。
					// 判不出来（undefined）同样不动：宁可留残留，也不赌着删。
					if (await deleteBranchInHead(branch, r)) deleted.orphan++;
					else
						orphanKept.push({
							branch,
							repo: r,
							commits: opts.verbose ? await branchUniqueCommits(branch, r) : undefined,
							log: opts.verbose ? await branchLogVsHead(branch, r) : undefined,
						});
					continue;
				}
				const meta = readMeta(taskPaths(taskDir));
				if (!meta || !meta.branch) continue; // 判不了就不动；外会话根 parentSid 不可知：以 meta.branch 为准，缺失跳过（不猜分支名）
				if (meta.branch.replace(/^refs\/heads\//, "") !== branch) continue; // 分支与任务目录不对应：不动
				if (!TERMINAL_STATES.has(meta.state) || meta.branchKept || cleanupHasActiveOwner(taskDir, meta.pid)) continue;
				// patch 从未导出（文件不存在）→ 判不了「分支上有没有产出」，不动：
				// 四象限的「empty」只对**存在**的空 patch 成立；未导出过的分支指针与 worktree 是 resume 唯一载体，不赌着删
				const patchFile = taskPaths(taskDir).patch;
				if (!existsSync(patchFile)) continue;
				if (await deleteBranchInHead(branch, meta.repo ?? r)) {
					deleted.merged++;
					continue;
				}
				const verdict = classifyPruneTask({
					exists: true,
					changes: patchChanges(patchFile, { content: false }),
					takenPaths: meta.takenPaths ?? [],
					declared: meta.spec?.paths ?? [],
				});
				// 补丁及路径记录用于人工核对，分支 tip 可能已有更新。
				let evidence: string | undefined;
				if (opts.verbose) {
					if (await patchAlreadyInHead(patchFile, meta.repo ?? r)) evidence = "patch reverses on HEAD";
					else if (await patchContentInHead(patchFile, meta.repo ?? r)) evidence = "added lines match elsewhere in HEAD";
				}
				kept.push({ branch, repo: meta.repo ?? r, taskId: ownRoots.has(r) ? taskId : undefined, state: meta.state, verdict, endedAt: meta.endedAt, evidence });
			} catch {
				/* 单分支失败只留残留，不影响其余分支，也不外抛 */
			}
		}
	}
	// 第二遍：按**仓库**枚举全部 `subagents/*/*`，补上「会话根整个消失」这一层。
	// 上面按 root 枚举——root 目录一旦被删（旧会话目录清理、换机搬迁），那些分支就再也扫不到，
	// 而 orphan 的典型形态恰恰是 root 消失（任务目录随 root 一起没）。实测踩过：两个 UUID 会话根
	// 已不在磁盘，两条带未取走提交的分支就这样隐形了。
	for (const repo of repoBasesOf(roots)) {
		for (const branch of await listSubagentBranches(repo, "subagents/*/*")) {
			const sid = branch.split("/")[1] ?? "";
			if (!sid) continue;
			if (existsSync(join(repo, ".git", "subagents", sid))) continue; // root 还在：第一遍已按任务目录判过
			try {
				// 与第一遍同一道闸：判不出来或还有唯一提交 → 只列不删
				if (await deleteBranchInHead(branch, repo)) deleted.orphan++;
				else
					orphanKept.push({
						branch,
						repo,
						commits: opts.verbose ? await branchUniqueCommits(branch, repo) : undefined,
						log: opts.verbose ? await branchLogVsHead(branch, repo) : undefined,
					});
			} catch {
				/* 单分支失败只留残留，不影响其余分支 */
			}
		}
	}
	const res: PruneResult = { deleted, kept, orphanKept };
	if (kept.length === 0 && orphanKept.length === 0) return res; // leftover / outside 都为空：不推通知（不刷屏）
	// 时间只用来排序（最久挂着的排前），不作判据
	const msOf = (iso?: string): number => {
		const parsed = iso ? Date.parse(iso) : Number.NaN;
		return Number.isFinite(parsed) ? parsed : Number.POSITIVE_INFINITY;
	};
	kept.sort((a, b) => msOf(a.endedAt) - msOf(b.endedAt));
	// 两个新入口：开机只报一句摘要；手动命令不给人列明细（明细改为注入给模型）
	if (opts.notify === "none") return res;
	if (opts.notify === "summary") {
		ui?.notify?.(renderPruneSummary(res), "warning");
		return res;
	}
	// 两个入口的显示策略不同：`/subagent-prune`（verbose）给全量明细；session_start（默认）只给摘要——
	// 25 条 orphan 每次开机刷一遍屏幕，人也不会去处置（任务目录早没了，连合并入口都不存在）。
	const verbose = opts.verbose === true;
	const cap = verbose ? Number.POSITIVE_INFINITY : 8;
	const deletedTotal = deleted.orphan + deleted.merged;
	const total = deletedTotal + kept.length + orphanKept.length;
	// 标签列对齐：最长的标签是「needs a decision」，其余标签补到同宽
	const row = (label: string): string => `  ${label.padEnd(16)} `;
	const lines: string[] = [`prune: ${total} branches`, ""];
	if (deleted.orphan > 0) lines.push(`${row("orphan")}${deleted.orphan}  → deleted   task dir gone (branch outlived its task)`);
	if (deleted.merged > 0)
		lines.push(`${row("merged")}${deleted.merged}  → deleted   branch tip is reachable from HEAD`);
	if (orphanKept.length > 0) {
		const why = verbose
			? "task dir gone, but the branch still holds commits"
			: "task dir gone, commits still in git — run /subagent-prune to list";
		lines.push(`${row("orphan")}${orphanKept.length}  → kept      ${why}`);
		if (verbose) {
			for (const k of orphanKept) {
				const count = k.commits === undefined ? "commit count unknown" : `${k.commits} commit${k.commits === 1 ? "" : "s"}`;
				lines.push(`      ${k.branch}   ${count}`);
			}
		}
	}
	// 只列不删的这一类：**一个分支一行**。同一分支可以同时有 leftover（声明面里没取走）与 outside
	// （改动越出声明面）两种文件——那是一个待决断，不是两个分支。早先按 kinds 分两段各印一次，
	// 同一分支就出现两遍、两遍还各缺一半字段（实测报警：`prune: 2 branches` 下面同一条分支既在
	// leftover 又在 outside，数字还互相矛盾）。段头仍叫 leftover/outside 的那两个词就降为行内标签。
	if (kept.length > 0) {
		const why = "branch tip is not verified in HEAD";
		lines.push(`${row("needs a decision")}${kept.length}  → kept      ${why}`);
		for (const k of kept.slice(0, cap)) {
			const split = [
				k.verdict.leftover > 0 ? `${k.verdict.leftover} in declared paths` : "",
				k.verdict.outside > 0 ? `${k.verdict.outside} outside` : "",
			]
				.filter(Boolean)
				.join(" · ");
			const age = pruneAgeText(k.endedAt);
			const tail = age ? `   ${age}` : "";
			lines.push(
				`      ${k.branch}   ${k.state}   ${k.verdict.files} files, ${k.verdict.declared} declared, ${k.verdict.taken} taken, ${k.verdict.remaining} remaining   ${split}${k.evidence ? ` · ${k.evidence}` : ""}${tail}`,
			);
		}
		if (kept.length > cap) lines.push(`      …and ${kept.length - cap} more (run /subagent-prune to list)`);
	}
	// 开机路径上只要没有待决断分支（kept 为空）就不推：删三类本来就被设计成静默，
	// 剩下的带提交 orphan 没人能处置——25 条逐行刷屏只会让人关掉通知。
	if (!verbose && kept.length === 0) return res;
	ui?.notify?.(lines.join("\n"), "warning");
	return res;
}
