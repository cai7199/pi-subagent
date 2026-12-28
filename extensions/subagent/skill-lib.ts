/**
 * skill-lib.ts — 技能库根目录与 spawn env 的计算。
 *
 * 为什么单独一个文件（而不是留在 agents.ts）：lowpriv-runtime 也要 `skillLibraryRoots`
 * （给整库授只读 ACL），而 lowpriv-runtime 在裸 node 测试（`local/test/subagent-*.test.ts`）
 * 的 import 图里——agents.ts / contract.ts 会拖进 typebox 与内置名册，裸 node 解析不到
 * （ERR_MODULE_NOT_FOUND），必须绕开。本文件只依赖 node:fs / node:path / node:os / lib/agent-dir，
 * 谁 import 都安全。agents.ts 原样 re-export `skillLibraryRoots` / `skillDiscoveryEnv`，
 * 对外表面不变。
 */
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";

import { agentDir } from "../lib/agent-dir.ts";

/**
 * settings.json 的 `packages` 条目 → 包目录。
 *
 * 三种写法都在用，且都能出现：
 * - 文件系统路径（仓库内置、third-party 哈希目录、`/abs/path`）—— 直接用；
 * - `npm:<name>[@version]` —— `pi install npm:x` 写进 settings 的就是这个字符串，不是路径；
 *   pi 自己把它装在 `<agentDir>/npm/node_modules/<name>`（`core/package-manager.js:1945`）；
 * - `git:<host>/<path>[#ref]` —— 落在 `<agentDir>/git/<host>/<path>`（`package-manager.js:1982`）。
 *
 * 不解析这两种前缀，用 npm/git 装的第三方包在子代理眼里就是「settings.json 里没有」，
 * 于是每个子代理都少一份被强制注入的安全拦截器。
 */
export function packageInstallDir(entry: string, baseDir: string = agentDir()): string | undefined {
	if (entry.startsWith("npm:")) {
		const spec = entry.slice(4).trim();
		if (spec.length === 0) return undefined;
		// 去掉版本后缀，但保留 scope 的前导 @：@scope/name@1.2.3 → @scope/name；name@1.2.3 → name
		const at = spec.lastIndexOf("@");
		const name = at > 0 ? spec.slice(0, at) : spec;
		return join(baseDir, "npm", "node_modules", name);
	}
	if (entry.startsWith("git:")) {
		const spec = entry
			.slice(4)
			.trim()
			.replace(/^[a-z]+:\/\//i, "")
			.replace(/\.git$/i, "");
		const hashAt = spec.indexOf("#");
		const bare = hashAt >= 0 ? spec.slice(0, hashAt) : spec;
		const slash = bare.indexOf("/");
		if (slash <= 0) return undefined;
		return join(baseDir, "git", bare.slice(0, slash), bare.slice(slash + 1));
	}
	return isAbsolute(entry) ? entry : resolve(baseDir, entry);
}

/**
 * 技能库的一个根。`skills` 是 settings.json 该包条目自带的过滤模式
 * （pi 风格 `!`/`+`/`-`/裸 include，如 `"!pi-lens-write-*"`），缺省 = 无过滤；
 * 子代理侧 skill_search 按 pi package-manager 的口径在枚举时作用它（见 skill-latch/lib/skill-search.ts）。
 */
export interface SkillLibraryRoot {
	path: string;
	skills?: string[];
}

export interface SkillLibraryRootsOptions {
	/** 项目目录：决定 `<cwd>/.pi/skills` 与 `.agents/skills` 祖先链（受信项目才列）。默认 `process.cwd()` */
	cwd?: string;
	/** home 目录：决定 `~/.agents/skills`。跟 pi 的 getHomeDir 同口径（`process.env.HOME || homedir()`） */
	home?: string;
}

interface AgentSettings {
	packages?: unknown;
	defaultProjectTrust?: unknown;
}

function readAgentSettings(baseDir: string): AgentSettings {
	try {
		const parsed: unknown = JSON.parse(readFileSync(join(baseDir, "settings.json"), "utf8"));
		return parsed && typeof parsed === "object" ? (parsed as AgentSettings) : {};
	} catch {
		return {};
	}
}

/** 过滤模式收集：非字符串条目滤掉；空数组/全滤光 = 无过滤（undefined）。 */
function filterPatterns(value: unknown): string[] | undefined {
	if (!Array.isArray(value)) return undefined;
	const patterns = value.filter((entry): entry is string => typeof entry === "string" && entry.length > 0);
	return patterns.length > 0 ? patterns : undefined;
}

/**
 * 主代理技能库的根目录（绝对路径、去重、跳过不存在的目录），与 pi 1.12 的默认 roots 对齐
 * （loadSkills includeDefaults + package-manager 的 autoload 根）：
 * - `<baseDir>/skills`：用户库（与 pi 原生 loadSkills 的 includeDefaults 同源）；
 * - settings.json `packages` 各包目录下的 `skills/`：包管理器的约定（collectSkillEntries 口径），
 *   条目自带 `skills` 过滤模式时随根一起带出（父侧排除的技能子代理也不得发现）；
 * - `~/.agents/skills`：用户级（package-manager 的 userAgentsSkillsDir），存在即列，不受信任闸；
 * - `<cwd>/.pi/skills` 与 cwd 的 `.agents/skills` 祖先链（走到 git 仓根为止，含仓根）：项目级，
 *   仅当 settings 的 `defaultProjectTrust: "always"` 才列——pi 还查 per-project 信任 store，
 *   这里不读它：未受信项目按「没有这些根」处理（与旧实现一致，不算回退）；受信项目则补齐了
 *   旧实现漏掉的项目根，「子代理库 = 主代理库」的语义以此为准。
 */
export function skillLibraryRootEntries(baseDir: string = agentDir(), options: SkillLibraryRootsOptions = {}): SkillLibraryRoot[] {
	const entries: SkillLibraryRoot[] = [];
	const seen = new Set<string>();
	const add = (dir: string, skills?: string[]): void => {
		if (seen.has(dir) || !existsSync(dir)) return;
		seen.add(dir);
		entries.push(skills ? { path: dir, skills } : { path: dir });
	};
	add(join(baseDir, "skills"));
	const settings = readAgentSettings(baseDir);
	for (const item of Array.isArray(settings.packages) ? settings.packages : []) {
		const entry =
			typeof item === "string"
				? item
				: item && typeof item === "object" && typeof (item as { source?: unknown }).source === "string"
					? (item as { source: string }).source
					: undefined;
		if (!entry) continue;
		const dir = packageInstallDir(entry, baseDir);
		if (!dir) continue;
		const skills = item && typeof item === "object" ? filterPatterns((item as { skills?: unknown }).skills) : undefined;
		add(join(dir, "skills"), skills);
	}
	const home = options.home ?? (process.env.HOME || homedir());
	add(join(home, ".agents", "skills"));
	if (settings.defaultProjectTrust === "always") {
		const cwd = resolve(options.cwd ?? process.cwd());
		add(join(cwd, ".pi", "skills"));
		// 祖先链：pi collectAncestorAgentsSkillDirs 同口径——从 cwd 向上走到 git 仓根（含）；
		// 没有 .git 就走到文件系统根（pi 同款，靠存在性检查收敛，零命中无感）。
		let gitRoot: string | null = null;
		for (let dir = cwd; ; dir = dirname(dir)) {
			if (existsSync(join(dir, ".git"))) {
				gitRoot = dir;
				break;
			}
			if (dirname(dir) === dir) break;
		}
		for (let dir = cwd; ; dir = dirname(dir)) {
			add(join(dir, ".agents", "skills"));
			if (gitRoot && dir === gitRoot) break;
			if (dirname(dir) === dir) break;
		}
	}
	return entries;
}

/** 根目录路径清单（lowpriv-runtime 的整库 ACL 授权与旧调用方用这个形状；过滤模式在 entries 形状里）。 */
export function skillLibraryRoots(baseDir: string = agentDir(), options: SkillLibraryRootsOptions = {}): string[] {
	return skillLibraryRootEntries(baseDir, options).map((entry) => entry.path);
}

/**
 * 子代理技能按需发现通道（spawn 侧写进子进程 env，必须在 convergedEnv 之后）：
 * - `SUBAGENT=1`：marker。skill-latch 见到才注册 skill_search（主代理侧零影响、零提示词变化）。
 * - `SUBAGENT_SKILL_LIB`：技能库根目录的 JSON 数组（单行；lowpriv-launcher 的 serializeBridgeEnv
 *   拒绝带换行的值，JSON.stringify 的数组恰好不含换行）。条目两种形状：
 *   裸字符串 = 无过滤的根目录；`{ path, skills }` = 根目录 + 该包条目的过滤模式（子侧枚举时作用）。
 */
export function skillDiscoveryEnv(baseDir: string = agentDir(), options: SkillLibraryRootsOptions = {}): Record<string, string> {
	const serialized = skillLibraryRootEntries(baseDir, options).map((entry) =>
		entry.skills ? { path: entry.path, skills: entry.skills } : entry.path,
	);
	return { SUBAGENT: "1", SUBAGENT_SKILL_LIB: JSON.stringify(serialized) };
}