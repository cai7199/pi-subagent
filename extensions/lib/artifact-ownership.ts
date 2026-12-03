import { lstat, readFile, readdir, realpath } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";

export const SESSION_OWNER_GRACE_MS = 24 * 60 * 60 * 1000;
export const ownerPathKey = (file: string): string =>
	process.platform === "win32" ? resolve(file).toLowerCase() : resolve(file);

export async function statIfPresent(file: string) {
	try {
		return await lstat(file);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
		throw error;
	}
}

export type TaskOwnership = {
	state?: unknown;
	sessionFile?: unknown;
	repo?: unknown;
	branch?: unknown;
	worktree?: unknown;
};

export async function readTaskOwnership(taskDir: string): Promise<TaskOwnership | null> {
	try {
		if (ownerPathKey(await realpath(taskDir)) !== ownerPathKey(taskDir)) return null;
		const file = join(taskDir, "meta.json");
		if (!(await lstat(file)).isFile()) return null;
		const meta: unknown = JSON.parse(await readFile(file, "utf8"));
		return meta && typeof meta === "object" && !Array.isArray(meta) ? meta : null;
	} catch {
		return null;
	}
}

export async function taskOwnerState(
	meta: TaskOwnership | null,
	options: { current?: string | null; parent?: string; allowMissingOwner?: boolean } = {},
): Promise<"orphan" | "live" | "unknown"> {
	if (!meta) return "unknown";
	if (meta.state !== "done" && meta.state !== "fail" && meta.state !== "timeout" && meta.state !== "aborted") {
		return typeof meta.state === "string" ? "live" : "unknown";
	}
	const owner = meta.sessionFile === undefined ? options.parent : meta.sessionFile;
	if (owner === undefined && options.allowMissingOwner) return "orphan";
	if (typeof owner !== "string" || !isAbsolute(owner)) return "unknown";
	try {
		if (options.current && ownerPathKey(owner) === ownerPathKey(options.current)) return "live";
		return (await statIfPresent(owner)) ? "live" : "orphan";
	} catch {
		return "unknown";
	}
}

/** A missing tasks directory is valid. An unreadable or linked task subtree
 *  leaves ownership unknown for the entire artifact directory. */
export async function artifactTaskDirs(dir: string): Promise<string[] | null> {
	const root = join(dir, "tasks");
	try {
		const stat = await statIfPresent(root);
		if (!stat) return [];
		if (!stat.isDirectory() || ownerPathKey(await realpath(root)) !== ownerPathKey(root)) return null;
		const entries = await readdir(root, { withFileTypes: true });
		if (entries.some((entry) => !entry.isDirectory())) return null;
		return entries.map((entry) => join(root, entry.name));
	} catch {
		return null;
	}
}
