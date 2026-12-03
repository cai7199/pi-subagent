// 陌生用户视角自检：空 agent 目录里 `pi install`，启动一次，确认扩展没有加载失败。
//
// pack-check 验的是“装出来的文件能被加载器吃下去”；本脚本验的是“用户真的敲 pi install 之后，
// Pi 自己的发现流程认它、启动不报 Failed to load extension”。默认不碰凭据；--auth 补一轮真启动。
//
// 用法：
//   node scripts/fresh-check.mjs
//   node scripts/fresh-check.mjs --source git:github.com/cai7199/pi-subagent
//   node scripts/fresh-check.mjs --auth <auth.json> [--pi <cli.js>]
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const packageDir = dirname(dirname(fileURLToPath(import.meta.url)));
const argv = process.argv.slice(2);
const flag = (name) => {
	const index = argv.indexOf(name);
	return index >= 0 ? argv[index + 1] : undefined;
};
const keep = argv.includes("--keep");
const authPath = flag("--auth");
const piCliArg = flag("--pi");
const source = flag("--source");

const step = (text) => console.log(`• ${text}`);
const fail = (message) => {
	throw new Error(message);
};

function npm(args, cwd) {
	const runtime = dirname(process.execPath);
	const portable = join(runtime, "node_modules", "npm", "bin", "npm-cli.js");
	const [exe, argv] = existsSync(portable) ? [process.execPath, [portable, ...args]] : ["npm", args];
	const result = spawnSync(exe, argv, { cwd, encoding: "utf8" });
	if (result.status !== 0) fail(`npm ${args.join(" ")} 失败（exit ${result.status}）\n${result.stderr ?? ""}`);
	return result.stdout ?? "";
}

function findHostPi() {
	const rel = join("node_modules", "@earendil-works", "pi-coding-agent", "dist", "cli.js");
	let dir = packageDir;
	for (let i = 0; i < 6; i++) {
		const candidate = join(dir, rel);
		if (existsSync(candidate)) return candidate;
		const parent = dirname(dir);
		if (parent === dir) break;
		dir = parent;
	}
	const releases = join(packageDir, "..", "..", "..", "pi-clean", "releases");
	if (existsSync(releases)) {
		const versions = readdirSync(releases)
			.filter((name) => existsSync(join(releases, name, rel)))
			.sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
		if (versions.length > 0) return join(releases, versions[0], rel);
	}
	return undefined;
}

const tmp = mkdtempSync(join(tmpdir(), "pi-subagent-fresh-"));
try {
	const project = join(tmp, "project");
	mkdirSync(project, { recursive: true });

	let expected;
	let installed;
	if (source) {
		step(`用已发布的源（不打包）：${source}`);
		expected = source;
	} else {
		step(`打包 → ${tmp}`);
		const meta = JSON.parse(npm(["pack", "--pack-destination", tmp, "--json"], packageDir))[0];
		step("装进一个假项目（模拟 npm 安装后的 node_modules）");
		npm(["install", "--no-save", "--no-audit", "--no-fund", join(tmp, meta.filename)], project);
		installed = join(project, "node_modules", "pi-subagent");
		expected = installed;
	}

	const piCli = piCliArg ?? findHostPi();
	if (!piCli || !existsSync(piCli)) fail(`找不到 pi 的 cli.js：${piCli ?? "(未找到)"}（用 --pi 指定）`);

	const agentDir = join(tmp, "agent");
	mkdirSync(agentDir, { recursive: true });
	const env = { ...process.env, PI_CODING_AGENT_DIR: agentDir };
	const run = (args) => spawnSync(process.execPath, [piCli, ...args], { cwd: project, env, encoding: "utf8" });

	step(`用户会敲的那条命令：pi install ${expected}`);
	const settingsPath = join(agentDir, "settings.json");
	const install = run(["install", expected]);
	if (install.status !== 0) fail(`pi install 失败（exit ${install.status}）\n${install.stdout ?? ""}${install.stderr ?? ""}`);
	if (!existsSync(settingsPath)) fail("pi install 没写出 settings.json");
	const settings = JSON.parse(readFileSync(settingsPath, "utf8"));
	const sameDir = (a) => resolve(agentDir, String(a)).toLowerCase();
	const matches = (p) => (source ? String(p) === source : sameDir(p) === sameDir(installed));
	if (!(settings.packages ?? []).some(matches)) fail(`settings.json 里没有刚装的包：${JSON.stringify(settings.packages)}`);
	console.log(`  settings.json packages: ${JSON.stringify(settings.packages)}`);

	step("pi 在自己的发现流程里认得这个包吗");
	const listed = run(["list"]);
	const listOut = `${listed.stdout ?? ""}${listed.stderr ?? ""}`;
	if (!listOut.includes(expected)) fail(`pi list 里没有 ${expected}\n${listOut}`);
	console.log("  pi list: 命中");

	step("空 profile 里启动一次");
	const version = run(["--version"]);
	if (version.status !== 0) fail(`pi --version 失败：${version.stderr ?? ""}`);
	console.log(`  pi --version: ${(version.stdout ?? "").trim()}`);

	if (!authPath) {
		console.log("FRESH CHECK OK（未验证真启动：加 --auth <凭据文件> 可补那一轮）");
	} else {
		if (!existsSync(authPath)) fail(`凭据文件不存在：${authPath}`);
		copyFileSync(authPath, join(agentDir, "auth.json"));
		step("真启动：只回 OK，不调用工具");
		const turn = run(["--no-context-files", "--no-session", "--mode", "json", "-p", "Reply with exactly OK. Do not call any tools."]);
		const out = `${turn.stdout ?? ""}${turn.stderr ?? ""}`;
		if (turn.status !== 0) fail(`pi -p 失败（exit ${turn.status}）：\n${out.slice(0, 2000)}`);
		if (/Failed to load extension/i.test(out)) fail(`有扩展加载失败：\n${out.slice(0, 2000)}`);
		if (!/OK/.test(out)) fail(`模型没有正常回话：\n${out.slice(0, 2000)}`);
		console.log("  pi -p: 启动成功，无扩展加载失败");
		console.log("FRESH CHECK OK（含真启动）");
	}
} catch (error) {
	console.error(`FRESH CHECK FAILED — ${error.message}`);
	console.error(`临时目录保留在 ${tmp}（排查后确认可删；--keep 让成功时也保留）`);
	process.exitCode = 1;
} finally {
	if (!keep && process.exitCode !== 1) {
		spawnSync(process.execPath, ["-e", `require("node:fs").rmSync(${JSON.stringify(tmp)},{recursive:true,force:true,maxRetries:3})`], { encoding: "utf8" });
	} else if (keep) {
		console.log(`临时目录：${tmp}`);
	}
}
