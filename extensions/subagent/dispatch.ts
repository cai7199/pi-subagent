/**
 * subagent 派发工具的执行体：解析参数 → 预检 → 建任务 → 入队。
 *
 * 纯检查与 git 规划直接 import；任务表、队列、运行时创建与账本登记经 DispatchHost 注入。
 */
import { existsSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { ExtensionContext } from "../lib/host.ts";
import { gitEnabledOverride, loadConfig } from "../lib/repo-ensure.ts";
import { unpackParam } from "../lib/tool-params.ts";
import {
	briefPathsOf,
	checkBriefPaths,
	composeTaskBrief,
	cwdRequiredProblem,
	dirtySeedWarning,
	foldTaskBrief,
	MAX_TASKS_PER_CALL,
	NO_POLL_TEXT,
	overlapNotice,
	readOnlyPathsProblem,
	taskKeyProblem,
	validateTaskBrief,
	type TaskBrief,
} from "./contract.ts";
import { planWorkerRepo, prepareWorkerRepo } from "./dispatch-repo.ts";
import { preflightNetPolicy } from "./net-policy.ts";
import { ensureDir, makeTaskId, taskPaths, taskRootOf, type TaskPaths } from "./state.ts";
import { textResult } from "./task-utils.ts";
import { TERMINAL_STATES, type AgentSpec, type TaskMeta, type TaskRuntime } from "./types.ts";
import { declarationsConflict, dirtyFilesOf, repoKeyOf, resolveDeclaredPaths } from "./worktree.ts";
import type { SessionScope } from "./context.ts";

export interface DispatchHost {
	specs: AgentSpec[];
	tasks: Map<string, TaskRuntime>;
	order: string[];
	queue: string[];
	running: () => number;
	setDispatchCtx: (ctx: ExtensionContext) => void;
	refreshWidget: (ui: ExtensionContext["ui"]) => void;
	ensureScope: (ctx: ExtensionContext) => SessionScope;
	nextRunId: () => string;
	makeRuntime: (meta: TaskMeta, paths: TaskPaths, spec: AgentSpec) => TaskRuntime;
	persist: (rt: TaskRuntime) => void;
	pump: () => void;
	registerArtifactOnce: (current: SessionScope) => void;
	registerBaseOnce: (base: string, current: SessionScope) => void;
}

export function createDispatch(host: DispatchHost) {
	async function dispatch(params: unknown, ctx: ExtensionContext) {
			const raw = (params as unknown as { tasks?: unknown }).tasks;
			// 双重编码兜底（lib/tool-params.ts）：string 入参 JSON.parse；解析失败 / 非数组 → 友好报错
			// （原生层拒收只说“形状不对”，不说成因；正常路径零成本）。
			const unpacked = unpackParam(raw);
			if (typeof raw === "string") {
				if (unpacked === undefined)
					return textResult(
						`tasks was sent as the string "${raw.slice(0, 80)}${raw.length > 80 ? "..." : ""}" that is not valid JSON — send a real array of tasks instead`,
						true,
					);
				if (!Array.isArray(unpacked))
					return textResult(
						`tasks was sent as a string that parses to a ${typeof unpacked}, not an array — send a real array of tasks instead`,
						true,
					);
			}
			const list: Array<{
				agent: string;
				brief?: Partial<TaskBrief>;
				cwd?: string;
				thinking?: string;
				delivery?: unknown;
			}> = Array.isArray(unpacked) ? unpacked : [];
			if (list.length === 0) {
				return textResult("No tasks", true);
			}
			if (list.length > MAX_TASKS_PER_CALL) {
				return textResult(`At most ${MAX_TASKS_PER_CALL} tasks per call, got ${list.length}`, true);
			}

				host.setDispatchCtx(ctx);
			host.refreshWidget(ctx.ui);
			const current = host.ensureScope(ctx);

			// 预检：worker 必须先给到真仓库，explorer 有哪个目录就扫哪个。
			// 拒绝文案集中在 repoProblem：ensureRepo 的各种结局各给一句能照着改的话。
			// 单个任务发现的多个独立问题一次性全报（problems 按检查顺序累加，报废时每个任务一行），
			// 只有依赖链在它的阶段停：无可用 cwd → 没有仓根，2 / 2.5 / 4 不跑；2.5 outOfRoot → 4 不跑。
			const runId = host.nextRunId();
			const accepted: string[] = [];
			const acceptedDirs: string[] = [];
			const rejected: string[] = [];

			let gitConfig: ReturnType<typeof loadConfig> | undefined;
			const approved: Array<{
				task: typeof list[number]; spec: AgentSpec; taskBrief: Partial<TaskBrief> | undefined;
				baseCwd: string; declaredPaths: string[] | undefined; repoKey: string | undefined;
				repoPlan: Exclude<Awaited<ReturnType<typeof planWorkerRepo>>, { problem: string }> | undefined;
			}> = [];
			for (const task of list) {
				const spec = host.specs.find((s) => s.name === task.agent);
				if (!spec) {
					rejected.push(`${task.agent}: not in roster (available: ${host.specs.map((s) => s.name).join(", ") || "none"})`);
					continue;
				}
				// 本任务的独立问题都进 problems（按检查顺序累加），报废时一次报完、每任务一行；
				// 只有依赖关系决定某类检查是否还能跑（见下方 cwdUsable）。
				const problems: string[] = [];
				// 宽容归一化：任务级 paths/start 与 brief 内同名字段等价（同现以 brief 为准，仅任务级则折进 brief）；
				// 先折后检，后续预检 / 注入 / 提示词看到的都是同一形状。
				const taskBrief = foldTaskBrief(task as unknown as Record<string, unknown>).brief as Partial<TaskBrief> | undefined;
				const briefError = validateTaskBrief(taskBrief);
				if (briefError) problems.push(briefError);
				// 预检 0：派发对象的键集——真未知键（拼错、乱加）会被 schema 放过然后就静默失效，比没有防护更糟
				//（调用方以为划了范围），所以当场拒派并指出正确位置。任务级 paths/start 是宽容例外（上面已折进 taskBrief）；
				// 键集判定仍按原始对象，拒派文案不变。与 briefError 独立，一起判一起报。
				const keyError = taskKeyProblem(task as unknown as Record<string, unknown>);
				if (keyError) problems.push(keyError);
				const deliveryError = task.delivery === undefined || task.delivery === "steer" || task.delivery === "followUp"
					? undefined
					: 'delivery must be "steer" or "followUp"';
				if (deliveryError) problems.push(deliveryError);

				const rawPaths = briefPathsOf(taskBrief);


				const baseCwd = task.cwd ? resolve(ctx.cwd, task.cwd) : ctx.cwd;
				const cwdMissing = !(existsSync(baseCwd) && statSync(baseCwd).isDirectory());
				if (cwdMissing) {
					problems.push(
						`cwd does not exist (${baseCwd}); create it first (dispatch does not create it)`,
					);
				}
				// 预检 1：worker 必须自己点名仓库 —— diff 最终归到那个仓库的 HEAD，
				// 给错仓库等于把改动落到错的树上，且要到最后 merge 才发现。
				// 声明了 paths 时把因果写明：没有 cwd 就没有仓根，paths 没被检查（cwdRequiredProblem）。
				const noCwd = spec.worktree && !task.cwd?.trim();
				if (noCwd) problems.push(cwdRequiredProblem(rawPaths));
				// 仓库相关的检查（2 / 2.5 / 4）与预检 3（brief.start 存在性）都要可用 cwd，
				// 缺了就停在这一段——但上面已报的独立问题不受影响。
				const cwdUsable = !cwdMissing && !noCwd;
				// 预检 2.5 / 4 的中间量：声明范围（归一化后）与仓库根 key，meta 构建时落进 spec
				let repoKey: string | undefined;
				let declaredPaths: string[] | undefined;
				let repoPlan: Awaited<ReturnType<typeof planWorkerRepo>> | undefined;
				if (spec.worktree && cwdUsable) {
					if (!gitConfig) {
						const loaded = loadConfig();
						const enabled = gitEnabledOverride(ctx.sessionManager);
						gitConfig = { ...loaded, enabled: enabled ?? loaded.enabled };
					}
					repoPlan = await planWorkerRepo(baseCwd, gitConfig);
					if ("problem" in repoPlan) problems.push(repoPlan.problem);
					else if (rawPaths.length > 0) {
						repoKey = repoKeyOf(repoPlan.root);
						const checked = resolveDeclaredPaths(repoKey, rawPaths);
						if (checked.outOfRoot.length > 0) {
							problems.push(
								`declared paths outside repository ${repoKey}: ${checked.outOfRoot.join(", ")}; rewrite relative to the repo root (not the task cwd)`,
							);
						} else {
							declaredPaths = checked.paths;
						}
					}
				}
				// 预检 3a：只读 agent 声明 brief.paths = 空头支票（它没有写盘），静默放过会让调用方误以为划了范围。
				// 与 cwd 无关，和上面的问题一起报。
				if (!spec.worktree) {
					const claimedPaths = readOnlyPathsProblem(task.agent, taskBrief);
					if (claimedPaths) problems.push(claimedPaths);
				}
				// 预检 3：brief.start 的相对基准是 cwd 而非仓库根，全军覆没通常是基准搞错了。
				// 只对不建 worktree 的 agent（explorer）生效：worker 的 goal 可能就是要新建文件，路径现在不存在是正常的。
				// 依赖 cwd：cwd 不可用时不跑（跑了只会误报「路径不存在」）。
				const pathsError = cwdUsable && !spec.worktree ? checkBriefPaths(taskBrief as TaskBrief, baseCwd) : undefined;
				if (pathsError) problems.push(pathsError);
				// 报废：本任务发现的独立问题全部进一行（"; " 分隔），全过才入表派发。
				if (problems.length > 0) {
					rejected.push(`${task.agent}: ${problems.join("; ")}`);
					continue;
				}

				approved.push({ task, spec, taskBrief, baseCwd, declaredPaths, repoKey,
					repoPlan: repoPlan && "root" in repoPlan ? repoPlan : undefined });
			}

			if (approved.length > 0) host.registerArtifactOnce(current);
			// 网络策略配置坏：在创建任务目录之前就拒掉，不留下半成品，也不用等异步 fail。
			// 启动时的 resolveNetSpawn 仍是最终 fail-closed 检查（配置可能在派发后被改坏，或快照写盘失败）。
			const netPreflight = preflightNetPolicy();
			for (const { task, spec, taskBrief, baseCwd, declaredPaths, repoKey, repoPlan } of approved) {
				if (netPreflight.error) {
					rejected.push(`${task.agent}: ${netPreflight.error}`);
					continue;
				}
				const taskId = makeTaskId(runId);
				// 预检 4（降级为告警）：同仓两个存活任务声明了重叠范围——不再拒派，只在派发成功回执里点名与谁重叠。
				// 声明范围是目录前缀语义（一个目录 = 独占整棵子树），两张各改各的文件的票会被它误判成撞车；
				// 真正的文件级撞车在合并期由 upstreamConflicts 按精确路径报出（worker 改了、基线之后上游也改过的文件）。
				// 同批逐对：tasks 已含本循环前面验收过的任务（每项收尾才入表），与「所有非终态且声明了 paths 的
				// 既有任务」一次遍历兼顾；纯内存比较、全同步、零 git 调用，绝不阻塞派发。
				let overlapWith: { taskId: string; pairs: [string, string][] } | undefined;
				// 预检 4.x 中间量：脏仓库种子告警行（与 overlapWith 同位、进 accepted 行；不进 problems 清单）
				let dirtySeed: string | undefined;
				if (declaredPaths && repoKey) {
					for (const rt of host.tasks.values()) {
						const theirs = rt.meta.spec.paths;
						if (!theirs || theirs.length === 0) continue;
						if (TERMINAL_STATES.has(rt.meta.state)) continue;
						if (rt.meta.spec.repoKey !== repoKey) continue; // 跨仓不冲突
						const pairs = declarationsConflict(repoKey, declaredPaths, rt.meta.spec.repoKey ?? "", theirs);
						if (pairs.length > 0) {
							overlapWith = { taskId: rt.meta.taskId, pairs };
							break;
						}
					}
				}
				// 预检 4.x（只告警，不阻断派发）：仓库脏（有未提交改动）且本任务声明了 paths → 声明范围可能与
				// 主代理的未提交改动重叠，种子会一并带进 worktree（seed 只带 tracked 改动，未跟踪文件只算「脏」）。
				// 告警挂 accepted 行（dirtySeedWarning），不进 problems 清单——真撞车在合并期按精确路径报出。
				// 只对需要检查的任务跑（worktree + 有 repoKey + 有声明），一次 dirtyFilesOf；其余任务零 git 成本。
				if (repoPlan?.action === "ready" && repoKey && declaredPaths && declaredPaths.length > 0) {
					const n = (await dirtyFilesOf(repoKey)).length;
					if (n > 0) dirtySeed = dirtySeedWarning(n);
				}

				if (gitConfig && repoPlan) {
					const prepared = await prepareWorkerRepo(repoPlan, gitConfig);
					if (prepared.problem) {
						rejected.push(`${task.agent}: ${prepared.problem}`);
						continue;
					}
					if (prepared.initialized) {
						try {
							ctx.ui?.notify?.(`auto-git: initialized a git repository in ${repoPlan.root}`, "info");
						} catch {
							/* Optional UI. */
						}
					}
				}

				// 任务目录跟「被派活那个仓库」走（baseCwd 所在的 git 目录），不是会话 cwd 的仓库：
				// worktree 登记项（.git/worktrees/）与任务产物留在被改的那个仓里；meta.root 记下事实，
				// 回放/唤醒/分支清扫都从落盘数据读，不再从会话根推导。非 git（explorer 无仓）回退会话基，行为不变。
				const taskRoot = ensureDir(taskRootOf(baseCwd, current.base, current.parentSid));
				// 跳仓派活：被改的那个 repo 的 base 也得进产物账本，否则下次启动（cwd 可能变了）就找不到这个任务
				host.registerBaseOnce(dirname(taskRoot), current);
				const taskDir = ensureDir(join(taskRoot, "tasks", taskId));
				const paths = taskPaths(taskDir);
				ensureDir(paths.sessions);

				const meta: TaskMeta = {
					taskId,
					runId,
					spec: {
						agent: task.agent,
						prompt: composeTaskBrief(taskBrief as TaskBrief),
						cwd: baseCwd,
						thinking: task.thinking,
						delivery: task.delivery === "followUp" ? "followUp" : "steer",
						worktree: spec.worktree,
						paths: declaredPaths,
						repoKey,
					},
					state: "queued",
					attempt: 1,
					nudges: 0,
					delivered: false,
					sessionFile: current.sessionFile ?? undefined,
					root: taskRoot,
				};
				const rt = host.makeRuntime(meta, paths, spec);

				// worktree 在 start() 里建：建树要跑 4~5 条 git（~1s），放这里会把派发卡住。
				host.tasks.set(taskId, rt);
				host.order.push(taskId);
				host.queue.push(taskId);
				host.persist(rt);
				const acceptedTail = [overlapWith ? overlapNotice(overlapWith.taskId, overlapWith.pairs) : "", dirtySeed].filter(Boolean);
				accepted.push(
					acceptedTail.length > 0
						? `${taskId} · ${task.agent} · ${acceptedTail.join(" · ")}`
						: `${taskId} · ${task.agent}`,
				);
				acceptedDirs.push(taskDir);
			}

			host.pump();

			let firstLine = `Dispatched ${accepted.length} task(s) (${runId})`;
			if (accepted.length > 0) {
				const summary = [`running ${host.running()}`];
				if (host.queue.length > 0) summary.push(`queued ${host.queue.length}`);
				firstLine += ` · ${summary.join(", ")}`;
			}
			const lines = [firstLine];
			if (accepted.length > 0) lines.push(...accepted.map((a) => `- ${a}`));
			if (rejected.length > 0) lines.push("", "Rejected:", ...rejected.map((r) => `- ${r}`));
			if (accepted.length > 0) {
				// 每个任务的目录跟「被派活仓库」走（meta.root 的同款落点），不再统一定指会话根
				lines.push("", `${NO_POLL_TEXT}.`, ...acceptedDirs.map((d) => `dir: ${d}`));
			}
			const taskIds = accepted.map((line) => line.split(" · ")[0]).filter(Boolean);
			return textResult(lines.join("\n"), rejected.length > 0 && accepted.length === 0, {
				taskIds,
				runId,
				accepted,
				rejected,
			});

	}

	return { dispatch };
}