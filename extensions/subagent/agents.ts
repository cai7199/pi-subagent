/**
 * agent 定义加载、模型/thinking 解析、子进程 argv 拼装。
 *
 * 从旧的 `extensions/subagent.ts` 移植，改动：
 * - 进程入口从 `-p --mode json` 改为 `--mode rpc --session-id/--session-dir`
 * - prompt 不再进 argv（走 stdin）
 * - 本地扩展与 agents 目录按新层级（`extensions/subagent/`）上跳一级定位
 */

import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { agentDir } from "../lib/agent-dir.ts";
import { readSubagentConfig } from "./config.ts";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionContext } from "../lib/host.ts";
import type { AgentLoadIssue, AgentSpec } from "./types.ts";
import { lowPrivRoleFor } from "./isolation-capability.ts";
import { BUILTIN_AGENT_SOURCES } from "./contract.ts";
import { SOFT_NUDGE_RATIO as DEFAULT_SOFT_NUDGE_RATIO } from "./monitor.ts";

// ── 常量 ────────────────────────────────────────────────────────────

const DEFAULT_TIMEOUT_MS = 600_000;
const DEFAULT_MAX_OUTPUT = 12_000;

export const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type ThinkingLevelName = (typeof THINKING_LEVELS)[number];

/** 本地扩展名 → `extensions/<name>.ts`（本文件在 extensions/subagent/ 下，上跳一级） */
/**
 * 已收进 subagent 包内的子进程扩展：**名字不变**（agent md 的 `extensions:` 与日志里写的就是这个名字），
 * 只把落点从 `extensions/<name>.ts` 换成包内文件。它们不在 package.json 的装载清单里，
 * 只由父扩展 `-e` 注入子进程，所以放包内不会被主进程加载。
 */
const NESTED_LOCAL_EXTENSIONS: Record<string, string> = {
	"subagent-child": "child.ts",
	"subagent-sandbox": "sandbox.ts",
};

const LOCAL_EXTENSIONS = [
	"prompt-diet",
	"write-guard",
	"todo",
	"auto-git",
	"skill-latch",
	"subagent",
	"subagent-child",
	"subagent-sandbox",
	"office",
	"screenshot",
	"context-manager",
	"mcp-lazy",
];

const SKILLS_ALL = new Set(["all", "*"]);
const SKILLS_NONE = new Set(["", "none", "off", "false"]);
const CONTEXT_ON = new Set(["all", "inherit", "files", "auto", "on", "true"]);
const CONTEXT_OFF = new Set(["", "none", "off", "false", "no"]);
const WORKTREE_VALUES = new Set(["true", "false", "on", "off", "yes", "no"]);
const ON_VALUES = new Set(["true", "on", "yes"]);
const OFF_VALUES = new Set(["false", "off", "no"]);

// ── 路径 ────────────────────────────────────────────────────────────

/**
 * 当前模块所在目录。
 *
 * jiti 2.7.0（pi-clean/releases/1.7.0）按 CJS 包装加载本地扩展，`__dirname` 是真实目录。
 * 2026-02 实测纠正旧注释：`import.meta.url` **也是**真实 `file://` URL（jiti 探针模块打印出
 * `file:///C:/.../probe.ts`，同模块的 `__dirname` 是同一目录），原先“会被合成成 data: URL、不能用”
 * 的说法不成立——各包的 `CONFIG_PATH` 一直能用就是反证。保留这里的 `__dirname` 优先，是因为它
 * 在 CJS 包装下最直接；真 ESM 宿主下返回 undefined，交给调用方回落。
 */
export function moduleDir(): string | undefined {
	try {
		if (typeof __dirname === "string" && __dirname.length > 0) return __dirname;
	} catch {
		/* 真 ESM 环境 */
	}
	try {
		if (typeof import.meta.url === "string" && import.meta.url.startsWith("file:")) {
			return dirname(fileURLToPath(import.meta.url));
		}
	} catch {
		/* 无 import.meta（CJS 包装） */
	}
	return undefined;
}

export { agentDir };

/** 目录存在且真的能列出来才算可用；没权限 / 路径是文件都走回落。 */
function readableDir(dir: string): boolean {
	try {
		return statSync(dir).isDirectory() && Array.isArray(readdirSync(dir));
	} catch {
		return false;
	}
}

/** 随包 `agents/`：包里的 reviewer 与以后可能加的默认定义。 */
export function bundledAgentsDir(): string {
	const here = moduleDir();
	return here ? resolve(here, "..", "..", "agents") : resolve(process.cwd(), "agents");
}

/**
 * agent 目录解析顺序：
 * 1. `subagent.json` 的 `agentsDir`（相对路径按配置文件目录解析）
 * 2. `<agentDir>/agents`（存在且可读）
 * 3. 随包 `agents/`（默认配置，含 reviewer）
 *
 * 显式目录不可读时继续回落：一个拼错的路径不该让整个名册只剩内置项。
 */
export function agentsDir(): string {
	const config = readSubagentConfig();
	if (config.agentsDir) {
		const resolved = isAbsolute(config.agentsDir) ? config.agentsDir : resolve(config.dir, config.agentsDir);
		if (readableDir(resolved)) return resolved;
	}
	const user = join(agentDir(), "agents");
	if (readableDir(user)) return user;
	return bundledAgentsDir();
}

/** 绑定父进程实际入口。嵌入式宿主可显式提供同一安装的 CLI。 */
export function piCliPath(argv1 = process.argv[1], supplied = process.env.PI_SUBAGENT_CLI): string {
	const entry = supplied || argv1;
	if (entry) {
		try {
			const cli = realpathSync(entry);
			if (statSync(cli).isFile() && (supplied || /(?:^|[\\/])cli\.(?:js|ts|mjs|cjs)$/i.test(cli))) return cli;
		} catch {
			/* Report the unusable launcher below. */
		}
	}
	throw new Error("cannot locate the parent Pi CLI; set PI_SUBAGENT_CLI to this installation’s cli.js");
}

// ── frontmatter / 定义 ──────────────────────────────────────────────

type Frontmatter = Record<string, string | undefined>;

function parseFrontmatter(source: string): { data: Frontmatter; body: string } {
	if (!source.startsWith("---")) return { data: {}, body: source.trim() };
	const end = source.indexOf("\n---", 3);
	// 开头有 --- 却没有闭合：不是「没有 frontmatter」，是写坏了。放过去等于让一个
	// 丢掉全部字段的文件静默生效（默认 600s、无 tools、无 worktree），比报错难查得多。
	if (end < 0) throw new Error('frontmatter is not closed (missing the second "---")');
	const head = source.slice(3, end);
	const body = source.slice(source.indexOf("\n", end + 1) + 1).trim();
	const data: Frontmatter = {};
	for (const raw of head.split(/\r?\n/)) {
		const line = raw.trim();
		if (!line || line.startsWith("#")) continue;
		const sep = line.indexOf(":");
		if (sep <= 0) continue;
		const key = line.slice(0, sep).trim().toLowerCase();
		let value = line.slice(sep + 1).trim();
		if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
			value = value.slice(1, -1);
		}
		data[key] = value;
	}
	return { data, body };
}

function splitList(value: string | undefined): string[] {
	if (!value) return [];
	return value
		.split(/[,\s]+/)
		.map((s) => s.trim())
		.filter((s) => s.length > 0);
}

/**
 * frontmatter 里认识的键；拼错的键必须报错，不能静默丢弃。
 * 有序数组是唯一真源：白名单 Set、`allowed` 列表、逐键「合法值 / 默认值」说明都由它派生，
 * 改一处不漂移；默认值从既有常量插值，不硬抄字面量。
 */
const AGENT_FRONTMATTER_KEY_DOCS: ReadonlyArray<{ key: string; doc: string }> = [
	{ key: "description", doc: "free text; unset = empty" },
	{ key: "model", doc: "provider/model-id or model-id; unset = the parent session's model" },
	{ key: "thinking", doc: `${THINKING_LEVELS.join("/")}; unset = the agent's own thinking level` },
	{ key: "tools", doc: "comma/space separated tool names; unset = only the tools the harness injects. Extension tools (e.g. office__*) must also be named here, or they are dropped before registration and nothing — codemode scripts included — can call them." },
	{ key: "extensions", doc: "comma/space separated extension names; unset = only the security extensions the harness injects. Naming an extension alone is not installing it: its tools register only when also named in tools (exposure=codemode only decides whether the model sees them directly)." },
	{ key: "skills", doc: "comma/space separated skill names, or all / none; unset = none" },
	{ key: "context", doc: "none / all; unset = none" },
	{ key: "timeout", doc: `seconds; unset = ${DEFAULT_TIMEOUT_MS / 1000}` },
	{ key: "maxoutput", doc: `positive number; unset = ${DEFAULT_MAX_OUTPUT}` },
	{ key: "worktree", doc: "true / false; mandatory for write agents" },
	{ key: "shell", doc: "readonly / write; unset = write" },
	{ key: "soft-nudge", doc: `on/off words, or a decimal in (0,1); off/0 disables; unset = ${DEFAULT_SOFT_NUDGE_RATIO}` },
];
const AGENT_FRONTMATTER_KEYS: ReadonlySet<string> = new Set(AGENT_FRONTMATTER_KEY_DOCS.map(({ key }) => key));

export function loadAgentSpec(name: string, dir: string): AgentSpec {
	if (!/^[A-Za-z0-9._-]+$/.test(name)) throw new Error(`invalid agent name "${name}"`);
	const file = join(dir, `${name}.md`);
	if (!existsSync(file)) throw new Error(`agent "${name}" does not exist (${file})`);
	return parseAgentSpec(name, readFileSync(file, "utf8"), file, "local");
}

/**
 * 按名字取 spec：**先查名册，再回退磁盘**。
 * 内置 agent 只有 contract.ts §10 的定义、没有 md 文件，回读磁盘只会报 does not exist（旧版就是这样把 explorer/worker
 * 派不出去的）；回退只对「会话中点开后才加的本地 md」有意义。
 */
export function resolveAgentSpec(name: string, specs: readonly AgentSpec[], dir: string): AgentSpec | undefined {
	const known = specs.find((spec) => spec.name === name);
	if (known) return known;
	try {
		return loadAgentSpec(name, dir);
	} catch {
		return undefined;
	}
}

/**
 * md 原文 → spec。内置定义（contract.ts §10）与本地 md 走同一套解析与校验：
 * 否则「同名覆盖」会变成「有的字段能改、有的字段被静默忽略」。
 * `file` 只用于 skill 相对路径与报错；内置项指向「要覆盖就落在这儿」。
 */
export function parseAgentSpec(name: string, source: string, file: string, origin: AgentSpec["source"]): AgentSpec {
	if (!/^[A-Za-z0-9._-]+$/.test(name)) throw new Error(`invalid agent name "${name}"`);
	const { data, body } = parseFrontmatter(source);
	if (body.length === 0) throw new Error(`agent "${name}" has an empty body (${file})`);
	// 拼错一个键（timeoutt / skill）以前被静默忽略，等于那个字段掉了却不报错；
	// 首行报键名，随后按固定顺序逐键列出合法值 / 默认值（文档就在报错里，不在别处）
	const unknown = Object.keys(data).filter((key) => !AGENT_FRONTMATTER_KEYS.has(key));
	if (unknown.length > 0) {
		const nameHint = unknown.some((key) => key === "name" || key === "agent")
			? "; the agent name comes from the filename"
			: "";
		throw new Error(
			`agent "${name}" has unknown frontmatter key(s): ${unknown.join(", ")}; allowed: ${AGENT_FRONTMATTER_KEY_DOCS.map(({ key }) => key).join(", ")}${nameHint}`,
		);
	}

	const thinking = data.thinking?.trim();
	if (thinking && !THINKING_LEVELS.includes(thinking as ThinkingLevelName)) {
		throw new Error(`agent "${name}" has an invalid thinking=${thinking} (allowed: ${THINKING_LEVELS.join("/")}; unset = the agent's own thinking level)`);
	}
	const timeoutRaw = data.timeout?.trim();
	const timeoutMs = timeoutRaw ? Number(timeoutRaw) * 1000 : DEFAULT_TIMEOUT_MS;
	if (timeoutRaw && (!Number.isFinite(timeoutMs) || timeoutMs <= 0)) {
		throw new Error(`agent "${name}" has an invalid timeout=${timeoutRaw} (unit: seconds; unset = ${DEFAULT_TIMEOUT_MS / 1000})`);
	}

	const skillsRaw = (data.skills ?? "").trim();
	const skillsLower = skillsRaw.toLowerCase();
	const skillsAll = SKILLS_ALL.has(skillsLower);
	const skills =
		skillsAll || SKILLS_NONE.has(skillsLower)
			? []
			: skillsRaw
					.split(/[,\s]+/)
					.map((s) => s.trim())
					.filter((s) => s.length > 0 && !SKILLS_NONE.has(s.toLowerCase()));

	const contextRaw = (data.context ?? "none").trim().toLowerCase();
	if (!CONTEXT_ON.has(contextRaw) && !CONTEXT_OFF.has(contextRaw)) {
		throw new Error(`agent "${name}" has an invalid context=${contextRaw} (allowed: none / all; unset = none)`);
	}

	const maxOutputRaw = data.maxoutput ? Number(data.maxoutput) : DEFAULT_MAX_OUTPUT;
	const worktreeRaw = (data.worktree ?? "false").trim().toLowerCase();
	if (!WORKTREE_VALUES.has(worktreeRaw)) {
		throw new Error(`agent "${name}" has an invalid worktree=${worktreeRaw} (allowed: true / false; unset = false)`);
	}
	// shell 模式：readonly 时子进程沙箱只放行只读命令；不写等价于 write。严格小写匹配，拼错就报错
	const shellRaw = String(data.shell ?? "").trim(); // 非字符串（YAML 的 true/1）也走同一条 invalid 文案，不抛 TypeError
	if (shellRaw && shellRaw !== "readonly" && shellRaw !== "write") {
		throw new Error(`agent "${name}" has an invalid shell=${shellRaw} (allowed: readonly/write; unset = write)`);
	}
	const readOnly = lowPrivRoleFor(shellRaw, name) !== "worker";
	// 缺省 50%：不写也催。要关就显式写 off / false / no / 0
	const softNudgeRaw = (data["soft-nudge"] ?? "").trim().toLowerCase();
	let softNudgeRatio: number | undefined = DEFAULT_SOFT_NUDGE_RATIO;
	if (softNudgeRaw === "0" || OFF_VALUES.has(softNudgeRaw)) {
		softNudgeRatio = undefined;
	} else if (softNudgeRaw !== "" && !ON_VALUES.has(softNudgeRaw)) {
		const ratio = Number(softNudgeRaw);
		if (!Number.isFinite(ratio) || ratio <= 0 || ratio >= 1) {
			throw new Error(
				`agent "${name}" has an invalid soft-nudge=${softNudgeRaw}: default ${DEFAULT_SOFT_NUDGE_RATIO}; write off/0 to disable, or a decimal between 0 and 1 (e.g. 0.7)`,
			);
		}
		softNudgeRatio = ratio;
	}

	return {
		name,
		file,
		source: origin,
		description: data.description?.trim() ?? "",
		body,
		model: data.model?.trim() || undefined,
		thinking: thinking || undefined,
		shell: readOnly ? "readonly" : shellRaw === "write" ? "write" : undefined,
		tools: splitList(data.tools),
		extensions: splitList(data.extensions),
		skills,
		skillsAll,
		contextFiles: CONTEXT_ON.has(contextRaw),
		timeoutMs,
		worktree: !readOnly || worktreeRaw === "true" || worktreeRaw === "on" || worktreeRaw === "yes",
		softNudgeRatio,
		maxOutput: Number.isFinite(maxOutputRaw) && maxOutputRaw > 0 ? maxOutputRaw : DEFAULT_MAX_OUTPUT,
	};
}

/**
 * 内置定义打底，`agents/` 下的同名 md 整体覆盖（不逐字段合并）。
 * 目录不存在不是错（内置项照常可用）；同名 md 写坏了也不会把内置版弄丢，只记一条 issue。
 */
export function loadAgentRoster(dir: string): { specs: AgentSpec[]; issues: AgentLoadIssue[] } {
	const issues: AgentLoadIssue[] = [];
	const byName = new Map<string, AgentSpec>();

	for (const [name, source] of Object.entries(BUILTIN_AGENT_SOURCES)) {
		try {
			byName.set(name, parseAgentSpec(name, source, join(dir, `${name}.md`), "builtin"));
		} catch (err) {
			const message = err instanceof Error ? err.message : String(err);
			issues.push({ name, message: `builtin definition is broken: ${message}` });
		}
	}

	let names: string[] = [];
	try {
		names = readdirSync(dir)
			.flatMap((n) => (n.endsWith(".md") && !n.startsWith("_") ? [n.slice(0, -3)] : []))
			.sort((a, b) => {
				if (a < b) return -1;
				if (a > b) return 1;
				return 0;
			});
	} catch {
		if (existsSync(dir)) {
			issues.push({ name: "(agents dir)", message: `agents directory is not readable: ${dir}` });
		}
	}
	for (const name of names) {
		try {
			byName.set(name, loadAgentSpec(name, dir));
		} catch (err) {
			issues.push({ name, message: err instanceof Error ? err.message : String(err) });
		}
	}

	const specs = [...byName.values()].sort((a, b) => {
		if (a.name < b.name) return -1;
		if (a.name > b.name) return 1;
		return 0;
	});
	return { specs, issues };
}

// ── 模型 / thinking ─────────────────────────────────────────────────

export interface ResolvedModel {
	modelArg: string;
	thinkingArg?: ThinkingLevelName;
	/** agent md 声明的模型不可用：已回退父会话模型（model = 回退后实际生效值，reason = 校验失败原因）；有效时为 undefined */
	fallback?: { model: string; reason: string };
}

function splitModel(spec: string): { provider?: string; id: string } {
	const idx = spec.indexOf("/");
	if (idx < 0) return { id: spec };
	return { provider: spec.slice(0, idx), id: spec.slice(idx + 1) };
}

function validateModel(ctx: ExtensionContext, spec: string): { arg: string; warning?: string } {
	const { provider, id } = splitModel(spec);
	if (provider) {
		const model = ctx.modelRegistry.find(provider, id);
		if (!model) throw new Error(`unknown model "${spec}" (provider/id do not match)`);
		const available = ctx.modelRegistry.getAvailable();
		if (!available.some((m) => m.provider === model.provider && m.id === model.id)) {
			throw new Error(`model "${spec}" is defined but has no usable credentials`);
		}
		return { arg: `${model.provider}/${model.id}` };
	}
	const matches = ctx.modelRegistry.getAvailable().filter((m) => m.id === id);
	if (matches.length === 0) throw new Error(`unknown model "${spec}" (no model with that id has usable credentials)`);
	const first = matches[0];
	const warning =
		matches.length > 1 ? `model "${spec}" is available from ${matches.length} providers; using ${first.provider}` : undefined;
	return { arg: `${first.provider}/${first.id}`, warning };
}

function parentModelArg(ctx: ExtensionContext): string | undefined {
	return ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined;
}

function validThinking(value: string): ThinkingLevelName | undefined {
	return THINKING_LEVELS.includes(value as ThinkingLevelName) ? (value as ThinkingLevelName) : undefined;
}

/**
 * 优先级：agent md > 父会话；agent md 无效 → 回退父会话，只记进结构化 fallback 字段，不进 <warning> 注入。
 */
export function resolveModel(
	ctx: ExtensionContext,
	spec: AgentSpec,
	taskThinking: string | undefined,
): ResolvedModel {
	let modelArg: string | undefined;
	let fallbackReason: string | undefined;
	if (spec.model) {
		try {
			modelArg = validateModel(ctx, spec.model).arg;
		} catch (err) {
			fallbackReason = err instanceof Error ? err.message : String(err);
		}
	}
	modelArg = modelArg ?? parentModelArg(ctx);
	if (!modelArg) {
		throw new Error(`no model available: the parent session has none selected and agent "${spec.name}" does not set model`);
	}
	const fallback = fallbackReason === undefined ? undefined : { model: modelArg, reason: fallbackReason };

	let thinkingArg: ThinkingLevelName | undefined;
	if (taskThinking) {
		const level = validThinking(taskThinking);
		if (!level) throw new Error(`invalid thinking=${taskThinking} (allowed: ${THINKING_LEVELS.join("/")})`);
		thinkingArg = level;
	} else if (spec.thinking) {
		thinkingArg = validThinking(spec.thinking);
	} else {
		thinkingArg = ctx.thinkingLevel as ThinkingLevelName | undefined;
	}

	return { modelArg, thinkingArg, fallback };
}

// ── 扩展 / skills 解析 ──────────────────────────────────────────────

interface InstalledPackage {
	name: string;
	entries: string[];
}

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
function packageInstallDir(entry: string): string | undefined {
	if (entry.startsWith("npm:")) {
		const spec = entry.slice(4).trim();
		if (spec.length === 0) return undefined;
		// 去掉版本后缀，但保留 scope 的前导 @：@scope/name@1.2.3 → @scope/name；name@1.2.3 → name
		const at = spec.lastIndexOf("@");
		const name = at > 0 ? spec.slice(0, at) : spec;
		return join(agentDir(), "npm", "node_modules", name);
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
		return join(agentDir(), "git", bare.slice(0, slash), bare.slice(slash + 1));
	}
	return isAbsolute(entry) ? entry : resolve(agentDir(), entry);
}

function loadInstalledPackages(): Map<string, InstalledPackage> {
	const map = new Map<string, InstalledPackage>();
	const settingsFile = join(agentDir(), "settings.json");
	if (!existsSync(settingsFile)) return map;
	let raw: { packages?: unknown };
	try {
		raw = JSON.parse(readFileSync(settingsFile, "utf8"));
	} catch {
		return map;
	}
	const list = Array.isArray(raw.packages) ? raw.packages : [];
	for (const item of list) {
		// 对象形式 { source, skills, ... } 是 pi 的「按资源类型收窄」写法（docs/packages.md:120-143）。
		// 只取 source：过滤器只影响 pi 自己加载哪些资源，不影响本函数「这个包在哪」的解析。
		const entry =
			typeof item === "string"
				? item
				: item && typeof item === "object" && typeof (item as { source?: unknown }).source === "string"
					? (item as { source: string }).source
					: undefined;
		if (!entry) continue;
		const dir = packageInstallDir(entry);
		if (!dir) continue;
		const pkgFile = join(dir, "package.json");
		if (!existsSync(pkgFile)) continue;
		try {
			const pkg = JSON.parse(readFileSync(pkgFile, "utf8")) as {
				name?: string;
				pi?: { extensions?: string | string[] };
			};
			if (!pkg.name) continue;
			const declared = pkg.pi?.extensions;
			let source: string[] = [];
			if (Array.isArray(declared)) source = declared;
			else if (declared) source = [declared];
			const entries = source
				.map((rel) => {
					const abs = resolve(dir, rel);
					if (!existsSync(abs)) return undefined;
					if (!statSync(abs).isDirectory()) return abs;
					for (const index of ["index.js", "index.mjs", "index.cjs"]) {
						const candidate = join(abs, index);
						if (existsSync(candidate)) return candidate;
					}
					return undefined;
				})
				.filter((p): p is string => p !== undefined);
			if (entries.length > 0) map.set(pkg.name, { name: pkg.name, entries });
		} catch {
			/* 坏包跳过 */
		}
	}
	return map;
}

let installedCache: { key: string; map: Map<string, InstalledPackage> } | undefined;

/**
 * 以 settings.json 的 mtime+size 为键缓存：会话中途装/启/停/卸扩展后，下一个子代理
 * 就能看见新登记，不必重启 Pi。文件读不到时用 "missing" 键，出现后自动重建。
 */
function installedPackages(): Map<string, InstalledPackage> {
	let key = "missing";
	try {
		const st = statSync(join(agentDir(), "settings.json"));
		key = `${st.mtimeMs}:${st.size}`;
	} catch {
		/* 文件暂不存在：沿用 missing 键 */
	}
	if (installedCache?.key !== key) installedCache = { key, map: loadInstalledPackages() };
	return installedCache.map;
}

/** 本地扩展名 → 绝对路径；包内扩展用 `NESTED_LOCAL_EXTENSIONS` 换落点，自携文件夹的扩展先找 `<name>.ts`、再回退 `<name>/index.ts` */
function localExtensionPath(name: string): string | undefined {
	const here = moduleDir();
	if (!here) return undefined;
	const nested = NESTED_LOCAL_EXTENSIONS[name];
	if (nested) return resolve(here, nested);
	for (const candidate of [resolve(here, "..", `${name}.ts`), resolve(here, "..", name, "index.ts")]) {
		if (existsSync(candidate)) return candidate;
	}
	return undefined;
}

export function resolveExtensionArgs(name: string, warnings: string[]): string[] {
	// builtin: 前缀直传：pi 自己认 `-e builtin:codemode`，子进程带 --no-extensions，不传就等于这个内建没装
	if (name.startsWith("builtin:")) return [name];
	if (name.includes("/") || name.includes("\\") || /\.(?:ts|js|mjs|cjs)$/i.test(name)) {
		if (existsSync(name)) return [name];
		warnings.push(`extension path does not exist, skipped: ${name}`);
		return [];
	}
	if (LOCAL_EXTENSIONS.includes(name)) {
		const candidate = localExtensionPath(name);
		if (candidate && existsSync(candidate)) return [candidate];
		// 本地没有兄弟文件时继续查已装包：公开包里没有这些文件，但用户装好的
		// pi-write-guard / pi-prompt-diet 仍然要能被派发到子进程。
	}
	const pkg = installedPackages().get(name);
	if (pkg) return pkg.entries;
	for (const candidate of installedPackages().values()) {
		if (candidate.name === `pi-${name}` || candidate.name.endsWith(`-${name}`)) return candidate.entries;
	}
	// 裸名字是可选依赖：缺了就静默跳过，装不装由用户自己的 Pi 环境决定。
	return [];
}

/**
 * 父会话系统提示里的技能表 → name : SKILL.md 绝对路径。
 *
 * 子进程带 `--no-extensions` 与 `--no-skills`，不会自己发现技能；父侧只能把
 * 「Pi 当前真的能加载的技能」按名字换成 `--skill <path>` 传下去。解析系统提示
 * 的 `<available_skills>` 是唯一不经宿主内部 API 的读法：用户从 npm/git 装了
 * 什么、项目里放了什么，父会话看到的就是这些。
 */
export function parsePiSkills(systemPrompt: string): Map<string, string> {
	const map = new Map<string, string>();
	const block = /<skill>\s*<name>([\s\S]*?)<\/name>[\s\S]*?<location>([\s\S]*?)<\/location>\s*<\/skill>/g;
	const unescape = (text: string) =>
		text.replace(/&(amp|lt|gt|quot|apos);/g, (_, name: string) =>
			name === "amp" ? "&" : name === "lt" ? "<" : name === "gt" ? ">" : name === "quot" ? '"' : "'",
		);
	for (const match of systemPrompt.matchAll(block)) {
		const name = unescape(match[1]).trim();
		const location = unescape(match[2]).trim();
		if (name && location && !map.has(name)) map.set(name, location);
	}
	return map;
}

/**
 * skills 字段 → `--skill` 的绝对路径。
 *
 * 裸名字按「agent 相对 skills/ → 父会话公布的技能表 → 跳过」解析：公开包不自带技能，
 * 用户装了哪个技能就用哪个；缺了是常态，不刷 warning。显式路径写错仍报一行，
 * 那是用户自己写死的配置，不该静默。
 */
export function resolveSkillPaths(spec: AgentSpec, warnings: string[], piSkills?: ReadonlyMap<string, string>): string[] {
	const localRoot = resolve(dirname(spec.file), "..");
	const out: string[] = [];
	for (const raw of spec.skills) {
		const explicit = isAbsolute(raw) || raw.includes("/") || raw.includes("\\");
		let path: string | undefined;
		if (isAbsolute(raw)) path = raw;
		else if (explicit) path = resolve(localRoot, raw);
		else {
			const local = resolve(localRoot, "skills", raw);
			path = existsSync(local) ? local : piSkills?.get(raw);
		}
		if (!path || !existsSync(path)) {
			if (explicit) warnings.push(`agent "${spec.name}" declares skill path "${raw}" which does not exist, skipped`);
			continue;
		}
		out.push(path);
	}
	return out;
}

// ── argv ────────────────────────────────────────────────────────────

export interface BuildArgsOptions {
	spec: AgentSpec;
	modelArg: string;
	thinkingArg?: ThinkingLevelName;
	sessionId: string;
	sessionDir: string;
	/** 强制加入的工具（03 起：report / ask_parent） */
	extraTools?: string[];
	/** 强制加入的扩展（03 起：subagent-child） */
	extraExtensions?: string[];
	/** 父会话系统提示里公布的技能表（name → SKILL.md 绝对路径）；未传时只认 agent 相对的 skills/。 */
	piSkills?: ReadonlyMap<string, string>;
	warnings: string[];
}

/**
 * 子进程必须携带的安全扩展（代码侧强制注入，效果等同 extraExtensions，但写在代码里、关不掉）：
 * agent md 不声明也必须存在，md 想删也删不掉——write-guard / subagent-sandbox / cc-safety-net
 * 是 harness 层拦截器，缺了等于裸奔，不能依赖 md 自觉。
 * 解析沿用 resolveExtensionArgs / localExtensionPath / extraExtensions 的同一条链路（包内落点、
 * 第三方包、缺文件记 warning，不硬编码绝对路径）；解析失败的 warning 随 warnings 进父会话注入文本。
 * 角色无关：explorer 这类只读角色也会挂着 write-guard，这个副作用刻意接受，不加条件分支。
 */
const FORCED_SECURITY_EXTENSIONS = ["write-guard", "subagent-sandbox", "cc-safety-net"];

/** 拼装 RPC 子进程 argv（不含 prompt：prompt 走 stdin） */
export function buildChildArgs(opts: BuildArgsOptions): string[] {
	const { spec } = opts;
	const args = ["--mode", "rpc", "--session-id", opts.sessionId, "--session-dir", opts.sessionDir];
	if (!spec.contextFiles) args.push("--no-context-files");

	const tools = [...spec.tools, ...(opts.extraTools ?? [])].filter((t, i, all) => all.indexOf(t) === i);
	if (tools.length > 0) args.push("--tools", tools.join(","));

	args.push("--system-prompt", spec.body);
	args.push("--model", opts.modelArg);
	if (opts.thinkingArg) args.push("--thinking", opts.thinkingArg);

	if (!spec.skillsAll) {
		args.push("--no-skills");
		for (const path of resolveSkillPaths(spec, opts.warnings, opts.piSkills)) args.push("--skill", path);
	}

	const extensions = [...spec.extensions];
	for (const extra of opts.extraExtensions ?? []) if (!extensions.includes(extra)) extensions.push(extra);
	// 强制注入安全扩展：md 不写也存在、md 想关也关不掉（与 extraExtensions 同一条解析链路）
	const declaredCount = extensions.length; // 强制注入不算「有扩展声明」：--no-tools 的判定仍只看 md + extra 的声明面
	for (const forced of FORCED_SECURITY_EXTENSIONS) if (!extensions.includes(forced)) extensions.push(forced);
	// 永远 --no-extensions：子进程只加载 md 里声明的扩展，从不继承包默认扩展
	// （默认里就有 subagent 自身；继承了就变成子代理能再派子代理）
	args.push("--no-extensions");
	// mcp-lazy 与 builtin:mcp 同时声明是为了公开包兜底；本地能解析 mcp-lazy 时只注入
	// mcp-lazy，否则内置 mcp 会被宿主判定为被替换并往子进程日志打一条替代警告。
	const resolvedExtensions = extensions.map((name) => ({ name, resolved: resolveExtensionArgs(name, opts.warnings) }));
	const hasMcpLazy = resolvedExtensions.some(({ name, resolved }) => name === "mcp-lazy" && resolved.length > 0);
	for (const { name, resolved } of resolvedExtensions) {
		if (name === "builtin:mcp" && hasMcpLazy) continue;
		for (const resolvedArg of resolved) args.push("-e", resolvedArg);
	}
	if (tools.length === 0 && declaredCount === 0) args.push("--no-tools");
	return args;
}
