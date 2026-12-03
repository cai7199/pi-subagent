import type { Dirent } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rename, rmdir, unlink, writeFile } from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import { dirname, join, resolve, toNamespacedPath } from "node:path";
import { setTimeout } from "node:timers/promises";

function isSharingError(error: unknown): boolean {
	const code = (error as NodeJS.ErrnoException)?.code;
	return process.platform === "win32" && (code === "EPERM" || code === "EACCES" || code === "EBUSY");
}

export async function retryIndexSharing<T>(task: () => Promise<T>): Promise<T> {
	for (let attempt = 0; ; attempt++) {
		try {
			return await task();
		} catch (error) {
			if (attempt >= 8 || !isSharingError(error)) throw error;
			await setTimeout(Math.min(100, 5 * (2 ** attempt)) + Math.random() * 10);
		}
	}
}

/** Publish a nonempty lock directory atomically. Its unique marker lets waiters
 *  reclaim an exited process's lock without removing a new owner's lock. */
export async function withIndexTransaction<T>(file: string, task: () => Promise<T>, timeoutMs = 10_000): Promise<T> {
	const directory = toNamespacedPath(dirname(resolve(file)));
	const key = process.platform === "win32" ? resolve(file).toLowerCase() : resolve(file);
	const digest = createHash("sha256").update(key).digest("hex").slice(0, 24);
	const target = join(directory, `.pi-lock-${digest}`);
	await mkdir(directory, { recursive: true });
	const stage = await mkdtemp(join(directory, ".pi-lock-pending-"));
	const owner = `${process.pid}-${randomUUID()}`;
	let locked = false;
	try {
		await writeFile(join(stage, owner), "");
		const deadline = Date.now() + timeoutMs;
		let missingAfterPermissionError = 0;
		while (!locked) {
			try {
				await rename(stage, target);
				locked = true;
			} catch (error) {
				const code = (error as NodeJS.ErrnoException).code;
				if (code !== "EEXIST" && code !== "ENOTEMPTY" && !isSharingError(error)) throw error;
				if (Date.now() >= deadline) throw error;
				const contended = await clearExitedOwner(target);
				if (isSharingError(error) && !contended) {
					if (++missingAfterPermissionError >= 8) throw error;
				} else missingAfterPermissionError = 0;
				await setTimeout(20 + Math.random() * 30);
			}
		}
		return await task();
	} finally {
		const dir = locked ? target : stage;
		await releaseIndexLock(dir, owner);
	}
}

async function releaseIndexLock(dir: string, owner: string): Promise<void> {
	await retryIndexSharing(() => unlink(join(dir, owner))).catch((error: NodeJS.ErrnoException) => {
		if (error.code !== "ENOENT") throw error;
	});
	await removeEmptyLockDirectory(dir);
}

async function removeEmptyLockDirectory(dir: string): Promise<void> {
	await retryIndexSharing(() => rmdir(dir)).catch((error: NodeJS.ErrnoException) => {
		if (error.code !== "ENOENT" && error.code !== "ENOTEMPTY" && error.code !== "EEXIST") throw error;
	});
}

/** Take this lock before an individual owner check or registration. The index
 *  lock is nested inside it only when committing short ledger updates. */
export function withIndexOwner<T>(index: string, owner: string, task: () => Promise<T>, timeoutMs?: number): Promise<T> {
	const key = createHash("sha256").update(owner).digest("hex");
	return withIndexTransaction(`${index}.owner-${key}`, task, timeoutMs);
}

async function clearExitedOwner(dir: string): Promise<boolean> {
	let entries: Dirent[];
	try {
		entries = await retryIndexSharing(() => readdir(dir, { withFileTypes: true }));
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
		throw error;
	}
	if (entries.length === 0) {
		await removeEmptyLockDirectory(dir);
		return true;
	}
	const owner = entries[0]!.name;
	const pid = Number(/^(\d+)-[a-f\d-]{36}$/.exec(owner)?.[1]);
	if (entries.length !== 1 || !entries[0]!.isFile() || !Number.isSafeInteger(pid) || pid <= 0) {
		throw new Error(`Invalid ownership marker in index lock ${dir}`);
	}
	try {
		process.kill(pid, 0);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ESRCH") return true;
		await releaseIndexLock(dir, owner);
	}
	return true;
}

/** Treat an absent index as empty. A failed read must never become a rewrite. */
export async function readIndexLines(file: string): Promise<string[]> {
	try {
		return (await retryIndexSharing(() => readFile(file, "utf8"))).split(/\r?\n/).filter((line) => line.trim().length > 0);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
		throw error;
	}
}
