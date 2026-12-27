/**
 * subagent_ops 的 merge 支（原 subagent_merge）：把 worker 的改动落到主检出，提交由主代理做。
 *
 * 只依赖 statusOps 的三个查找函数与纯 git/contract 工具，不碰任务队列、句柄和收尾状态机，
 * 所以整段从 index.ts 搬出来；回执文案与判定顺序保持原样。
 */
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { unpackParam } from "../lib/tool-params.ts";
import { baselineDriftNotice, seedInheritedNotice, upstreamConflicts, worktreeClashNotice } from "./contract.ts";
import { branchTipOf, deleteBranchAtTip } from "./git.ts";
import { resolveTaskId, taskPaths, writeMeta } from "./state.ts";
import { TERMINAL_STATES, type TaskMeta } from "./types.ts";
import { textResult } from "./task-utils.ts";
import type { StatusOps } from "./status-ops.ts";
import {
	changedFilesBetween,
	coversPath,
	detectWipedInBranch,
	dirtyFilesOf,
	exportPatch,
	exportPatchFromBranch,
	exportPatchScoped,
	exportPatchScopedWorktree,
	headCommitOf,
	mergeWorktree,
	patchChanges,
	readSeedSize,
	reclaimWorktree,
	selectPatchPaths,
} from "./worktree.ts";

export function createMergeOp(statusOps: Pick<StatusOps, "knownTaskIds" | "locateTask" | "noTaskText">) {
	function rowOf(found: { meta: TaskMeta }): string {
		const bits = [found.meta.taskId, found.meta.spec.agent, found.meta.state];
		if (found.meta.branch) bits.push(found.meta.branch);
		return bits.join(" · ");
	}

	/** subagent_ops 的 merge 支：把 worker 的改动落到主检出，提交由你做 */
	async function opMerge(params: { taskId?: string; paths?: unknown }) {
		const { taskId: rawId } = params as { taskId: string };
		// 双重编码兜底：string paths JSON.parse；解析失败 / 非数组 → 友好报错（先于任务查找，参数错不拿任务说事）
		const rawPaths = (params as unknown as { paths?: unknown }).paths;
		const unpackedPaths = unpackParam(rawPaths);
		if (typeof rawPaths === "string") {
			if (unpackedPaths === undefined)
				return textResult(
					`paths was sent as the string "${rawPaths.slice(0, 80)}${rawPaths.length > 80 ? "..." : ""}" that is not valid JSON — send a real array of paths instead`,
					true,
				);
			if (!Array.isArray(unpackedPaths))
				return textResult(
					`paths was sent as a string that parses to a ${typeof unpackedPaths}, not an array — send a real array of paths instead`,
					true,
				);
		}
		const known = statusOps.knownTaskIds();
		const hit = resolveTaskId(rawId, known);
		const out = textResult;
		const taskId = hit.id ?? rawId.trim();
		const found = statusOps.locateTask(taskId);
		if (!found) return out(statusOps.noTaskText(rawId, known), true);
		if (!found.meta.worktree || !found.meta.branch || !found.meta.base || !found.meta.repo)
			return out(`${taskId} (${found.meta.spec.agent}) has no worktree — nothing to merge`, true);
		if (!TERMINAL_STATES.has(found.meta.state))
			return out(`${taskId} is still ${found.meta.state}; wait for it or call subagent_ops(op:"interrupt") first`, true);
		try {
			const tip = found.meta.commit ? await branchTipOf(found.meta.branch, found.meta.repo) : undefined;
			if (found.meta.commit && !tip) return out(`branch is unavailable: ${found.meta.branch}`, true);
			const basis = found.meta.seedTree ?? found.meta.base;
			// 全量导出（第 1 条③）：按 meta.commit 分基准。done 收尾时 commitWorktree 已把全量提交到分支（meta.commit 有值），
			// 从分支算 diff（worktree 可能已被 finalize 摘除）；非 done 分支是空的，必须走 worktree。patch.diff 永远写全量。
			await (tip
				? exportPatchFromBranch(found.meta.repo, tip, found.dir, basis)
				: exportPatch(found.meta.worktree, found.dir, found.meta.seedTree));
			// paths 选填：省略 = 默认取任务声明的 spec.paths。未声明就**没有默认范围**——有改动却无范围直接报错，
			// 绝不静默“全取”（worker 的全部改动无声落进主检出正是要防的那件事）。空 diff 不做范围判定。
			// 全量文件清单；候选集 = 全量 − 已取（takenPaths）——已落进主检出的路径不再入候选，
			// 否则 git apply 会因内容已在工作区而失败（第 2 条口径 C）。
			const fullPatch = join(found.dir, "patch.diff");
			const all = patchChanges(fullPatch, { content: false });
			const taken = found.meta.takenPaths ?? [];
			const patchVersion = createHash("sha256").update(await readFile(fullPatch)).digest("hex");
			if (taken.length > 0 && found.meta.takenPatchSha256 !== patchVersion) {
				return out("Previous takes belong to a different or unverified patch. Review the current branch and existing checkout before taking more paths.", true);
			}
			const pkey = (p: string): string => p.replace(/\\/g, "/").toLowerCase();
			const takenKeys = new Set(taken.map(pkey));
			const changes = all.filter((c) => !takenKeys.has(pkey(c.path)));
			let takes: string[] = Array.isArray(unpackedPaths) ? (unpackedPaths as unknown[]).map(String) : [];
			if (takes.length === 0) takes = found.meta.spec.paths ?? [];
			// 候选集已空（全量非空说明都取完了）→ 分支被消耗完，没有可取的东西
			if (changes.length === 0 && all.length > 0)
				return out(
					`nothing left to take; branch already consumed (${found.meta.branch}: all ${all.length} files are already in this checkout)`,
					true,
				);
			if (takes.length === 0 && changes.length > 0)
				return out(
					`no scope to default to: task ${taskId} declared no paths — pass paths explicitly (copy them from the <files> section)`,
					true,
				);
			const { missing, dropped, droppedPaths } =
				changes.length > 0 ? selectPatchPaths(changes, takes) : { missing: [], dropped: 0, droppedPaths: [] };
			// missing：takes 里没命中候选集的条目。拆两类：已在 takenPaths 里（本轮已取过）→ 新回执；真不在 diff 里 → 旧回执
			const alreadyTaken: string[] = [];
			const notInDiff: string[] = [];
			for (const m of missing) {
				(taken.some((tp) => coversPath(m, tp)) ? alreadyTaken : notInDiff).push(m);
			}
			if (alreadyTaken.length > 0) return out(`Requested paths already taken: ${alreadyTaken.join(", ")}`, true);
			if (notInDiff.length > 0) {
				const available = changes.map((c) => c.path);
				const listed = available.map((p) => `• ${p}`);
				return out(
					`Requested paths not in the worker's diff: ${notInDiff.join(", ")}\nAvailable paths (${available.length}, in diff order):\n${listed.join("\n")}`,
					true,
				);
			}
			// 本轮真落的文件 = 候选集里未被 dropped 的那批（候选集上面已按 takenPaths 排除过）。这个值同时是收窄载荷的
			// pathspec、撞车判定的输入、takenPaths 累积的来源——只算一次，三处口径不会漂移。
			const taking = changes.filter((c) => !droppedPaths.includes(c.path)).map((c) => c.path);
			// 收窄载荷（第 2 条）：部分取（dropped>0）或已有取用历史（takenPaths 非空）→ 只导本轮要取的那批到 patch.apply.diff
			// （全量 patch.diff 不动，已取的路径不在候选里、不进 apply.diff）。全取（dropped=0 且无历史）直接用 patch.diff。
			const narrowed = dropped > 0 || taken.length > 0;
			if (narrowed) {
				// 收窄基准与全量一致：done（meta.commit 有值）从分支导（worktree 可能已摘）；非 done 分支没 commit，只能走 worktree
				if (tip) {
					await exportPatchScoped(found.meta.repo, tip, found.dir, taking, basis);
				} else if (found.meta.worktree) {
					await exportPatchScopedWorktree(found.meta.worktree, found.dir, taking, found.meta.seedTree);
				}
			}
			const applyFile = narrowed ? join(found.dir, "patch.apply.diff") : join(found.dir, "patch.diff");
			// HEAD 漂移：主检出 HEAD 相对派发基线（meta.base）前移过就出一行提示（否则空串，回执不加空行）
			const head = await headCommitOf(found.meta.repo);
			const drift = baselineDriftNotice(found.meta.base, head);
			const driftLine = drift ? `\n${drift}` : "";
			// 上游撞车：worker 改过、而 meta.base..HEAD 期间主检出也改过的文件（精确路径，无前缀包含）。
			// 文件清单一次 git diff 取好（head 复用上面那次探测），判定走纯函数；空交集不出空行。
			const upstream = head ? await changedFilesBetween(found.meta.repo, found.meta.base, head) : [];
			// 未提交那一半：subagent_ops(op:"merge") 用 git apply 落盘不提交，上一个任务刚合进来的文件在 HEAD 上看不见。
			// 必须在 mergeWorktree 之前取——合并本身会把主工作区弄脏，之后取就把本次要落的东西算成“已被修改”。
			const dirty = await dirtyFilesOf(found.meta.repo);
			// 参与比较的只有本次真落的文件（taking，见上）
			const clashed = [upstreamConflicts(taking, upstream).notice, worktreeClashNotice(taking, dirty)]
				.filter(Boolean)
				.join("\n");
			const clashLine = clashed ? `\n${clashed}` : "";
			// 种子交接：建树时从主检出带进来的未提交改动（seed.patch 落任务目录，worktree 回收后仍可重读）。
			// 提醒归主代理——worker 只看自己的任务书，不知道树里已有改动是种子；>0 才出，空串不加空行。
			const seedNotice = seedInheritedNotice(readSeedSize(found.dir));
			const seedLine = seedNotice ? `\n${seedNotice}` : "";
			// 写空对照（第 6 条的双保险，只报不拦）：闸门只卡在 commitWorktree 这个唯一入口，闸门上线前产生的分支
			// 里已经躺着空 blob（t3-020a）——合并时让它们显形，而不是等东西落进主检出才发现。
			const wipedInBranch = await detectWipedInBranch(found.meta.repo, found.meta.base, tip ?? found.meta.branch);
			const wipedLine =
				wipedInBranch.length > 0
					? `\nwiped-in-branch (0 bytes; baseline had content — pre-dates the commit gate): ${wipedInBranch.join(", ")}`
					: "";
			const res = await mergeWorktree({
				repoCwd: found.meta.repo,
				branch: found.meta.branch,
				branchTip: tip,
				base: found.meta.base,
				patchFile: applyFile,
				allowSquashFallback: !narrowed,
			});
			const how = res.mode === "squash" ? `merged --squash ${found.meta.branch}` : `applied ${applyFile}`;
			if (res.failed) {
				return out(`${rowOf(found)}\n${how} failed; this checkout is unchanged:\n${res.stderr.trim() || "(no stderr)"}${clashLine}${seedLine}${wipedLine}`, true);
			}
			if (res.empty) {
				found.meta.mergedAt = new Date().toISOString();
				found.meta.branchKept = true;
				writeMeta(taskPaths(found.dir), found.meta);
				if (found.meta.state === "done") await reclaimWorktree({ repoCwd: found.meta.repo, worktree: found.meta.worktree });
				return out(`${rowOf(found)}\nEmpty patch — the worker changed nothing${driftLine}${clashLine}${seedLine}${wipedLine}`);
			}
			if (res.conflicts.length > 0) {
				const stateLine = res.cleaned
					? "conflicts remain (checkout cleaned with abortMerge — nothing is half-merged; re-apply patch.diff if you want the worker's bytes):"
					: "conflicts remain (this checkout is stopped mid-merge):";
				return out(
					`${rowOf(found)}\n${how}, but ${stateLine}\n${res.conflicts.map((f) => `- ${f}`).join("\n")}${driftLine}${clashLine}${seedLine}${wipedLine}`,
				);
			}
			found.meta.mergedAt = new Date().toISOString();
			// 取用状态累积（第 2 条）：本轮落进主检出的路径（taking = 候选集中未被 dropped 的那批）并入 takenPaths（去重、累积）。
			{
				const seen = new Set(taken.map(pkey));
				const merged = [...taken];
				for (const p of taking) {
					const k = pkey(p);
					if (!seen.has(k)) {
						seen.add(k);
						merged.push(p);
					}
				}
				found.meta.takenPaths = merged;
				found.meta.takenPatchSha256 = patchVersion;
			}
			// 覆盖度重算：takenPaths 覆盖全量 ⇒ 分支取完（branchKept=false）；否则保留（branchKept=true，未取走的还要靠
			// `git show <branch>:<path>` 取回）。语义从「单向开关」变成取用完成度的物化结果，每次 merge 重算；
			// sweepTasksDir 的判据（mergedAt 有值 + worktree 不在 + branchKept !== true）一行不改，但第一次有了真正的终点。
			{
				const covered = new Set((found.meta.takenPaths ?? []).map(pkey));
				const allCovered = all.length > 0 && all.every((c) => covered.has(pkey(c.path)));
				found.meta.branchKept = !(found.meta.state === "done" && allCovered && !res.empty);
			}
			writeMeta(taskPaths(found.dir), found.meta);
			// worktree 回收兜底（第 1 条④）：finalize 已在 done 收尾摘 worktree；老任务（本变更前派发的）worktree 可能还在，此处再摘一次（幂等）。
			// 分支删除与覆盖度联动：取完即删（branchKept=false）；部分取保留（branchKept=true）。非 done 的 worktree 是 resume 载体，一律不摘。
			let branchDeleted = false;
			if (found.meta.worktree && found.meta.repo && found.meta.state === "done") {
				await reclaimWorktree({ repoCwd: found.meta.repo, worktree: found.meta.worktree });
				if (!found.meta.branchKept && tip) branchDeleted = await deleteBranchAtTip(found.meta.branch, tip, found.meta.repo);
				if (!branchDeleted && !found.meta.branchKept) {
					found.meta.branchKept = true;
					writeMeta(taskPaths(found.dir), found.meta);
				}
			}
			// 部分取：未取走的文件单独一段逐条列出（省略 paths 时即越出声明范围的那批），保留的数与 dropped 同集；
			// 取全了就回执一句「分支已删」（原来那句「除非全取，否则分支保留」写在参数描述里，每轮都在计费——
			// 模型真正需要它的时候就是拿到回执这一刻：找不回的东西得当场知道）
			let tail = "";
			if (dropped > 0) tail = `\ndropped ${dropped} files, branch kept: ${found.meta.branch}\nnot taken: ${droppedPaths.join(", ")}`;
			else if (branchDeleted) tail = `\nall paths taken — branch ${found.meta.branch} deleted`;
			else if (found.meta.branchKept && found.meta.state === "done") tail = `\nbranch kept: ${found.meta.branch}`;
			return out(
				`${rowOf(found)}\n${how}. Changes are in this checkout, uncommitted — review, then commit yourself.${tail}${driftLine}${clashLine}${seedLine}${wipedLine}`,
			);
		} catch (err) {
			return out(`Merge failed: ${err instanceof Error ? err.message : String(err)}`, true);
		}
	}

	return { opMerge };
}
