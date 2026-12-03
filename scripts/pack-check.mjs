// 发布前自检：把**打出来的 tgz**装进干净目录，再用 pi 同款 jiti 加载装出来的那份。
//
// 开发树能跑不代表安装后的包能跑：`files` 白名单少一个文件、相对路径换了深度、
// 入口只在源码树里能解析，这些问题只有从 tgz 加载才暴露。
//
// 用法：node scripts/pack-check.mjs [--keep]
//   --keep  保留临时目录
// 退出码 0 = 打包产物可加载、工具/命令已注册、随包 agent 可解析。
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const packageDir = dirname(dirname(fileURLToPath(import.meta.url)));
const keep = process.argv.includes("--keep");

function npm(args, cwd) {
	const runtime = dirname(process.execPath);
	const portable = join(runtime, "node_modules", "npm", "bin", "npm-cli.js");
	const [exe, argv] = existsSync(portable) ? [process.execPath, [portable, ...args]] : ["npm", args];
	const result = spawnSync(exe, argv, { cwd, encoding: "utf8", shell: process.platform === "win32" && exe === "npm" });
	if (result.status !== 0) {
		process.stderr.write(result.stdout ?? "");
		process.stderr.write(result.stderr ?? "");
		throw new Error(`npm ${args.join(" ")} 失败（exit ${result.status}）`);
	}
	return result.stdout ?? "";
}

/** 找宿主的 node_modules：pack-check 用宿主那份 jiti / typebox，模拟 pi 的真实加载器。 */
function hostNodeModules() {
	const candidates = [];
	if (process.env.PI_HOST_NODE_MODULES) candidates.push(process.env.PI_HOST_NODE_MODULES);
	const releaseRoots = new Set([
		process.env.PI_RELEASES,
		process.env.PI_CODING_AGENT_DIR ? join(process.env.PI_CODING_AGENT_DIR, "install", "releases") : undefined,
		join(homedir(), ".pi", "agent", "install", "releases"),
		join(packageDir, "..", "..", "..", "pi-clean", "releases"),
	].filter(Boolean));
	for (const releases of releaseRoots) {
		if (!existsSync(releases)) continue;
		for (const name of readdirSync(releases).sort((a, b) => b.localeCompare(a, undefined, { numeric: true }))) {
			candidates.push(join(releases, name, "node_modules"));
		}
	}
	for (const candidate of candidates) {
		if (existsSync(join(candidate, "jiti", "lib", "jiti.mjs")) && existsSync(join(candidate, "typebox", "build", "index.mjs"))) {
			return candidate;
		}
	}
	throw new Error(`找不到带 jiti + typebox 的宿主 node_modules（试过：${candidates.join(", ") || "无"}；可设 PI_HOST_NODE_MODULES）`);
}

const tmp = mkdtempSync(join(tmpdir(), "pi-subagent-pack-"));
const step = (text) => console.log(`• ${text}`);

try {
	const hostNm = hostNodeModules();
	step(`打包到 ${tmp}`);
	const packed = npm(["pack", "--pack-destination", tmp, "--json"], packageDir);
	const meta = JSON.parse(packed)[0];
	console.log(`  ${meta.filename}  ${meta.entryCount} 文件  ${(meta.size / 1024).toFixed(1)} KB`);
	const required = [
		"extensions/subagent/index.ts",
		"extensions/subagent/agents.ts",
		"extensions/subagent/contract.ts",
		"extensions/subagent/net-gate.cjs",
		"extensions/lib/agent-dir.ts",
		"extensions/lib/repo-ensure.ts",
		"agents/reviewer.md",
		"LICENSE",
	];
	const missing = required.filter((path) => !meta.files.some((file) => file.path === path));
	if (missing.length > 0) throw new Error(`包里缺文件：${missing.join(", ")}`);

	step("装进干净目录");
	npm(["install", "--no-save", "--no-audit", "--no-fund", join(tmp, meta.filename)], tmp);
	const installed = join(tmp, "node_modules", "pi-subagent");
	if (!existsSync(join(installed, "extensions", "subagent", "index.ts"))) throw new Error(`装出来没有入口：${installed}`);

	const harness = `import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createJiti } from ${JSON.stringify(pathToFileURL(join(hostNm, "jiti", "lib", "jiti.mjs")).href)};

const jiti = createJiti(import.meta.url, {
  alias: { typebox: ${JSON.stringify(join(hostNm, "typebox", "build", "index.mjs"))} },
  interopDefault: true,
  moduleCache: false,
});

const agentDir = mkdtempSync(join(tmpdir(), "pi-subagent-agent-"));
mkdirSync(agentDir, { recursive: true });
process.env.PI_CODING_AGENT_DIR = agentDir;
delete process.env.PI_SUBAGENT_CHILD;

const mod = await jiti.import(${JSON.stringify(join(installed, "extensions", "subagent", "index.ts"))});
assert.equal(typeof mod.default, "function", "默认导出不是扩展函数");

const agents = await jiti.import(${JSON.stringify(join(installed, "extensions", "subagent", "agents.ts"))});
const roster = agents.loadAgentRoster(${JSON.stringify(join(installed, "agents"))});
assert.ok(roster.specs.some((spec) => spec.name === "reviewer"), "随包 reviewer.md 没被解析");
assert.deepEqual(roster.issues, [], "随包 agent 定义有解析错误");
assert.equal(agents.agentsDir(), ${JSON.stringify(join(installed, "agents"))}, "agentsDir 没落在包内 agents/");

const skills = agents.parsePiSkills('<skill><name>demo-skill</name><description>x</description><location>C:/skills/demo/SKILL.md</location></skill>');
assert.equal(skills.get("demo-skill"), "C:/skills/demo/SKILL.md", "技能表解析失败");

const handlers = new Map();
const tools = new Map();
const commands = new Map();
await mod.default({
  on(event, handler) {
    const list = handlers.get(event) ?? [];
    list.push(handler);
    handlers.set(event, list);
    return () => {};
  },
  registerTool(spec) {
    tools.set(spec.name, spec);
    return () => {};
  },
  registerCommand(name, definition) {
    commands.set(name, definition);
    return () => {};
  },
});

console.log("  hooks:", [...handlers.keys()].sort().join(","));
console.log("  tools:", [...tools.keys()].sort().join(","));
console.log("  commands:", [...commands.keys()].sort().join(","));
assert.ok(tools.has("subagent"), "subagent 工具没注册");
assert.ok(tools.has("subagent_ops"), "subagent_ops 工具没注册");
assert.ok(commands.has("subagents"), "subagents 命令没注册");
assert.ok(commands.has("subagent-prune"), "subagent-prune 命令没注册");
assert.ok(handlers.has("session_start") && handlers.has("turn_end"), "生命周期钩子没接上");

console.log("  reviewer:", roster.specs.find((spec) => spec.name === "reviewer").description.slice(0, 60));
rmSync(agentDir, { recursive: true, force: true });
`;
	writeFileSync(join(tmp, "pack-check-harness.mjs"), harness, "utf8");
	step("用宿主 jiti 加载装出来的这份");
	const run = spawnSync(process.execPath, [join(tmp, "pack-check-harness.mjs")], { cwd: tmp, encoding: "utf8" });
	process.stdout.write(run.stdout ?? "");
	process.stderr.write(run.stderr ?? "");
	if (run.status !== 0) throw new Error("加载冒烟失败（见上面的断言）");

	console.log(`PACK CHECK OK — ${meta.filename}`);
} catch (error) {
	console.error(`PACK CHECK FAILED — ${error.message}`);
	console.error(`临时目录保留在 ${tmp}（排查后确认可删；--keep 让成功时也保留）`);
	process.exitCode = 1;
} finally {
	if (!keep && process.exitCode !== 1) {
		spawnSync(process.execPath, ["-e", `require("node:fs").rmSync(${JSON.stringify(tmp)},{recursive:true,force:true,maxRetries:3})`], { encoding: "utf8" });
	} else if (keep) {
		console.log(`临时目录：${tmp}`);
	}
}
