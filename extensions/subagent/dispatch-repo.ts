import { commitOf, denyReason, ensureBaselineAsync, ensureRepoAsync, runRepoGit, toplevelOf, type AutoGitConfig } from "../lib/repo-ensure.ts";
import { repoProblem } from "./contract.ts";

type WorkerRepoPlan = { root: string; action: "ready" | "baseline" | "initialize" };

/** Read-only. Preserve the user's staged selection in an unborn repository. */
export async function planWorkerRepo(
	cwd: string,
	config: AutoGitConfig,
): Promise<WorkerRepoPlan | { problem: string }> {
	const probe = await runRepoGit(["rev-parse", "--show-toplevel"], cwd);
	const root = toplevelOf(probe);
	if (root) {
		const head = await runRepoGit(["rev-parse", "--verify", "HEAD^{commit}"], root);
		if (commitOf(head)) return { root, action: "ready" };
		if (config.enabled && !denyReason(root, config)) {
			const index = await runRepoGit(["ls-files", "--stage"], root);
			if (index.status === 0 && !index.stdout) return { root, action: "baseline" };
		}
		return { problem: `the repository at ${root} has no commit; make its first commit before dispatching a worker` };
	}
	const failure = probe.missing ? { action: "no-git" as const }
		: !config.enabled ? { action: "denied" as const }
		: probe.status !== 128 || !/not a git repository/i.test(probe.stderr)
			? { action: "failed" as const, detail: probe.stderr.trim() }
			: undefined;
	if (failure) return { problem: repoProblem({ dir: cwd, ...failure }, cwd, config.enabled) };
	const denied = denyReason(cwd, config);
	return denied
		? { problem: repoProblem({ dir: cwd, action: "denied", reason: denied }, cwd, true) }
		: { root: cwd, action: "initialize" };
}

/** Called only after the rest of the dispatch input has passed validation. */
export async function prepareWorkerRepo(plan: WorkerRepoPlan, config: AutoGitConfig) {
	if (plan.action === "ready") return { initialized: false };
	const cwd = plan.root;
	// Worker isolation needs an empty base, so a user's auto-git commit choice
	// only applies to the auto-git extension's own explicit initial-commit path.
	if (plan.action === "initialize") {
		const result = await ensureRepoAsync(cwd, { ...config, commit: false });
		if (result.action === "already") {
			const current = await planWorkerRepo(cwd, config);
			if ("problem" in current) return { initialized: false, problem: current.problem };
			if (current.action === "ready") return { initialized: false };
		} else if (result.action !== "initialized") {
			return { initialized: false, problem: repoProblem(result, cwd, config.enabled) };
		}
	}
	const baseline = await ensureBaselineAsync(cwd);
	if (!baseline.ok) {
		return { initialized: true, problem: `cannot establish a worktree baseline (${baseline.detail ?? "git commit --allow-empty failed"})` };
	}
	return { initialized: plan.action === "initialize" };
}
