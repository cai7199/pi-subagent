// 包内核心测试：不依赖宿主 CLI，直接跑 agent 解析、技能解析、扩展解析与 argv 拼装。
// 跑法：node --experimental-transform-types --test test/*.test.ts
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";

import {
	agentsDir,
	buildChildArgs,
	loadAgentRoster,
	loadAgentSpec,
	parseAgentSpec,
	parsePiSkills,
	resolveExtensionArgs,
	resolveSkillPaths,
} from "../extensions/subagent/agents.ts";
import { validateTaskBrief } from "../extensions/subagent/contract.ts";
import { formatSetupStatus, lowPrivSupported } from "../extensions/subagent/lowpriv-setup.ts";
import { bindStatusRowChange, claimStatusRow, hasStatusRowConsumer, notifyStatusRowChange } from "../extensions/lib/status-row.ts";

const originalAgentDir = process.env.PI_CODING_AGENT_DIR;
const home = mkdtempSync(join(tmpdir(), "pi-subagent-test-"));
process.env.PI_CODING_AGENT_DIR = home;
after(() => {
	if (originalAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = originalAgentDir;
	rmSync(home, { recursive: true, force: true });
});

function tempDir(prefix: string): string {
	return mkdtempSync(join(tmpdir(), prefix));
}

function writeAgent(root: string, name: string, frontmatter: string, body = "Do the task."): string {
	const dir = join(root, "agents");
	mkdirSync(dir, { recursive: true });
	const file = join(dir, `${name}.md`);
	writeFileSync(file, `---\n${frontmatter.trim()}\n---\n\n${body}\n`, "utf8");
	return file;
}

function writeSkill(root: string, name: string): string {
	const dir = join(root, "skills", name);
	mkdirSync(dir, { recursive: true });
	const file = join(dir, "SKILL.md");
	writeFileSync(file, `---\nname: ${name}\ndescription: test\n---\n\nbody\n`, "utf8");
	return file;
}

function installPackage(root: string, name: string, entry = "index.js"): string {
	const dir = join(root, "packages", name);
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, entry), "export default function () {}\n", "utf8");
	writeFileSync(join(dir, "package.json"), JSON.stringify({ name, pi: { extensions: [entry] } }), "utf8");
	return dir;
}

test("parsePiSkills：解析 Pi 公布的技能表，反转义并保留第一个同名项", () => {
	const prompt = `
<available_skills>
  <skill>
    <name>demo-skill</name>
    <description>Simulate &amp; check</description>
    <location>C:/skills/demo/SKILL.md</location>
  </skill>
  <skill>
    <name>demo-skill</name>
    <location>C:/skills/other/SKILL.md</location>
  </skill>
  <skill>
    <name>quoted</name>
    <location>C:/skills/a&amp;b/SKILL.md</location>
  </skill>
</available_skills>`;
	const skills = parsePiSkills(prompt);
	assert.equal(skills.get("demo-skill"), "C:/skills/demo/SKILL.md");
	assert.equal(skills.get("quoted"), "C:/skills/a&b/SKILL.md");
	assert.equal(skills.size, 2);
});

test("resolveSkillPaths：agent 相对 skills/ 优先，其次父会话技能表，缺裸名字静默", () => {
	const root = tempDir("pi-subagent-skills-");
	const externalRoot = tempDir("pi-subagent-skills-external-");
	const localSkill = writeSkill(root, "local-skill");
	const externalSkill = writeSkill(externalRoot, "external-skill");
	writeAgent(root, "probe", "skills: local-skill, external-skill, absent-skill");
	const spec = loadAgentSpec("probe", join(root, "agents"));
	const warnings: string[] = [];
	const piSkills = new Map([["external-skill", externalSkill]]);
	const paths = resolveSkillPaths(spec, warnings, piSkills);
	assert.deepEqual(paths, [dirname(localSkill), externalSkill]);
	assert.deepEqual(warnings, []);
});

test("resolveSkillPaths：显式路径写错仍报一行，绝对路径原样保留", () => {
	const root = tempDir("pi-subagent-skill-path-");
	const spec = parseAgentSpec("probe", `---\nskills: ./missing/SKILL.md\n---\n\nbody\n`, join(root, "agents", "probe.md"), "local");
	const warnings: string[] = [];
	assert.deepEqual(resolveSkillPaths(spec, warnings), []);
	assert.match(warnings[0], /declares skill path/);
});

test("resolveExtensionArgs：已装包按精确名/pi- 前缀解析，未知裸名字静默", () => {
	const root = tempDir("pi-subagent-ext-");
	const safety = installPackage(root, "cc-safety-net");
	const guard = installPackage(root, "pi-write-guard");
	process.env.PI_CODING_AGENT_DIR = root;
	writeFileSync(join(root, "settings.json"), JSON.stringify({ packages: [safety, guard] }), "utf8");

	const warnings: string[] = [];
	assert.deepEqual(resolveExtensionArgs("cc-safety-net", warnings), [join(safety, "index.js")]);
	assert.deepEqual(resolveExtensionArgs("write-guard", warnings), [join(guard, "index.js")]);
	assert.deepEqual(resolveExtensionArgs("missing-ext", warnings), []);
	assert.deepEqual(warnings, []);
});

test("resolveExtensionArgs：builtin 直传，显式缺失路径报一行", () => {
	const warnings: string[] = [];
	assert.deepEqual(resolveExtensionArgs("builtin:codemode", warnings), ["builtin:codemode"]);
	assert.deepEqual(resolveExtensionArgs("./does-not-exist.ts", warnings), []);
	assert.match(warnings[0], /extension path does not exist/);
});

test("buildChildArgs：技能从 Pi 表解析，强制安全扩展去重，始终 --no-extensions", () => {
	const root = tempDir("pi-subagent-args-");
	const skillRoot = tempDir("pi-subagent-args-skill-");
	const skillDir = join(skillRoot, "skills", "demo-skill");
	mkdirSync(skillDir, { recursive: true });
	const skill = join(skillDir, "SKILL.md");
	writeFileSync(skill, "---\nname: demo-skill\ndescription: test\n---\n\nbody\n", "utf8");
	writeAgent(
		root,
		"probe",
		"description: probe\nskills: demo-skill\nextensions: subagent-sandbox\nworktree: true\nshell: readonly\n",
	);
	const spec = loadAgentSpec("probe", join(root, "agents"));
	const warnings: string[] = [];
	const args = buildChildArgs({
		spec,
		modelArg: "test/model",
		sessionId: "t1",
		sessionDir: join(root, "sessions"),
		piSkills: new Map([["demo-skill", skill]]),
		warnings,
	});
	assert.ok(args.includes("--no-extensions"));
	assert.ok(args.includes("--skill"));
	assert.ok(args.includes(skill));
	assert.equal(args.filter((arg) => /sandbox\.ts$/.test(arg)).length, 1, "强制扩展不应重复");
	assert.ok(args.some((arg) => /subagent[\\/]sandbox\.ts$/.test(arg)));
	assert.equal(args[args.indexOf("--system-prompt") + 1], spec.body);
	assert.deepEqual(warnings, []);
});

test("loadAgentRoster：随包 reviewer 可解析，agentsDir 落在包根 agents/", () => {
	const roster = loadAgentRoster(agentsDir());
	assert.ok(roster.specs.some((spec) => spec.name === "reviewer"));
	assert.deepEqual(roster.issues, []);
	assert.ok(agentsDir().replace(/\\/g, "/").endsWith("/agents"));
});

test("agentsDir：<agentDir>/agents 优先，subagent.json 覆盖，缺失回落包内", () => {
	const saved = process.env.PI_CODING_AGENT_DIR;
	const root = tempDir("pi-subagent-home-");
	process.env.PI_CODING_AGENT_DIR = root;
	try {
		const fallback = agentsDir();
		assert.ok(fallback.replace(/\\/g, "/").endsWith("/agents"), "空用户目录回落包内 agents");
		const user = join(root, "agents");
		mkdirSync(user);
		assert.equal(agentsDir(), user, "用户目录存在时优先");
		const custom = join(root, "subagent", "custom");
		const legacy = join(root, "subagent", "legacy");
		mkdirSync(root + "/subagent", { recursive: true });
		mkdirSync(custom, { recursive: true });
		mkdirSync(legacy, { recursive: true });
		writeFileSync(join(root, "99extensions.json"), JSON.stringify({ subagent: { agentsDir: legacy } }));
		assert.equal(agentsDir(), user, "旧 99extensions.json 不再读取");
		writeFileSync(join(root, "subagent", "subagent.json"), JSON.stringify({ agentsDir: "custom" }));
		assert.equal(agentsDir(), custom, "subagent.json 的 agentsDir 生效");
		rmSync(custom, { recursive: true, force: true });
		assert.equal(agentsDir(), user, "覆盖目录不可读时回落到用户目录");
	} finally {
		if (saved === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = saved;
		rmSync(root, { recursive: true, force: true });
	}
});

test("parseAgentSpec：未知 frontmatter 键与非法 thinking 都会报错", () => {
	const base = join(tempDir("pi-subagent-invalid-"), "probe.md");
	assert.throws(() => parseAgentSpec("probe", "---\ntimeoutt: 10\n---\n\nbody\n", base, "local"), /unknown frontmatter key/);
	assert.throws(() => parseAgentSpec("probe", "---\nthinking: turbo\n---\n\nbody\n", base, "local"), /invalid thinking/);
});

test("validateTaskBrief：四段必填，start/paths 必须是数组", () => {
	const brief = { context: ["ctx"], goal: ["goal"], downstream: ["next"], scope: ["s"] };
	assert.equal(validateTaskBrief(brief), undefined);
	assert.match(validateTaskBrief({ ...brief, goal: [] }) ?? "", /brief.goal is empty/);
	assert.match(validateTaskBrief({ ...brief, start: "README.md" } as never) ?? "", /brief.start must be an array/);
});

test("低权隔离只在 Windows 提供；其他平台不提示 /subagent-setup", () => {
	assert.equal(lowPrivSupported("win32"), true);
	assert.equal(lowPrivSupported("darwin"), false);
	assert.equal(lowPrivSupported("linux"), false);
	assert.equal(
		formatSetupStatus({ status: "unsupported", configFile: "x", bridge: "" }),
		"低权隔离仅 Windows 可用",
	);
});

test("状态行消费方：没有 todo 时子代理会走自挂 widget 的分支", () => {
	assert.equal(hasStatusRowConsumer(), false);
	const release = claimStatusRow();
	try {
		assert.equal(hasStatusRowConsumer(), true);
	} finally {
		release();
	}
	assert.equal(hasStatusRowConsumer(), false);
});

test("状态行变化通知：显示端挂/摘时触发，解绑后停止", () => {
	let hits = 0;
	const release = bindStatusRowChange(() => {
		hits += 1;
	});
	try {
		notifyStatusRowChange();
		assert.equal(hits, 1);
	} finally {
		release();
	}
	notifyStatusRowChange();
	assert.equal(hits, 1);
});

test("状态行消费方：空表暂时不显示时保留登记，运行期死后才清掉", () => {
	let mounted = false;
	const release = claimStatusRow(() => mounted);
	try {
		assert.equal(hasStatusRowConsumer(), false, "空表不算显示端");
		mounted = true;
		assert.equal(hasStatusRowConsumer(), true, "重新挂载后同一登记继续生效");
		mounted = false;
		assert.equal(hasStatusRowConsumer(), false);
	} finally {
		release();
	}

	let alive = false;
	const releaseDead = claimStatusRow(() => (alive ? true : undefined));
	try {
		assert.equal(hasStatusRowConsumer(), false, "dead probe 视为不存在");
		alive = true;
		assert.equal(hasStatusRowConsumer(), false, "死登记被清掉后不会复活");
	} finally {
		releaseDead();
	}
});
