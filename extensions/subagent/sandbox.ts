/**
 * subagent-sandbox：**只注入子代理进程**（worker.md 的 extensions 里挂它）。
 *
 * 定位：防手滑，不是安全边界。Windows 上没有便宜的内核级沙箱，这里只是把“手一滑写到
 * C:\ 或主仓库”的路径挡下来，并留下审计。刻意不做的事：`codemode` 的 `code` 参数本身不审
 * （它能在进程内跑任意 JS），但它的一切外伸手段（`tools.powershell` / `tools.write` …）都经
 * `ctx.executeTool` → `_executeNestedToolCall` → `tool_call` 钩子，与直接调用同等约束；
 * 不做路径白名单之外的内核隔离，不防蓄意绕过。
 * 边界、已知逃逸面与验证入口见 docs/subagent-sandbox-boundary.md；这里只列实现，不重复威胁模型。
 *
 * 允许根：
 *   - `SUBAGENT_WORKTREE`（worker 的 worktree）
 *   - `SUBAGENT_TASK_DIR`（任务目录：会话、报告、tmp）
 * 两者取并集；环境变量缺失时（不该发生）本扩展直接放行并记一条审计。
 *
 * 闸门：
 *   1. `write`/`edit`（写模式）的路径参数必须落在允许根内；读类工具（read 模式）全局放开；
 *   2. `powershell`/`bash` 命令里的绝对路径、`~`、`$env:XXX` 展开后越界即拒；
 *      安装类命令一律否决（理由为防止下载执行与供应链污染，不再是「junction 写穿」）；
 *      发布/凭据/全局 shim/改包配置类（publish、token、corepack、config set…）单独否决，理由文案区分开；
 *   3. 写命令碰到运行时安装树（releases/<版本>/、runtime/node_modules/ 与依赖树）一律拒绝；
 *      只读命令与 icacls 权限操作豁免——B1/B2 是尽力而为的文本检查，不是安全边界；
 *   4. 每次工具调用追加 `<taskDir>/paths.log`：`ISO<TAB>ALLOW|BLOCK<TAB>tool<TAB>详情`；
 *   5. 残余缺口：`write`/`edit` 只查路径不查内容，`node <file>` 内容盲；兜底是 Node permission model
 *      的 fs 写白名单（rpc.ts:462-480，依赖树不进白名单，但 worktree 内的 node_modules 在白名单内）。
 */
import { appendFileSync, mkdirSync, realpathSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { inside, pathKey } from "../lib/paths.ts";
import { toolPath } from "../lib/tool-path.ts";
import { resolveDepsDir } from "./deps-guard.ts";
import {
	SANDBOX_DOWNLOAD_EXEC_REASON,
	SANDBOX_ENV_REWRITE_REASON,
	SANDBOX_GIT_EXEC_REASON,
	SANDBOX_GIT_DIR_REASON,
	SANDBOX_GIT_WRITE_REASON,
	SANDBOX_INSTALL_REASON,
	SANDBOX_NODE_MODULES_REASON,
	SANDBOX_READONLY_SHELL_TEXT,
	SANDBOX_RELEASE_MUTATION_REASON,
	sandboxInlineEvalText,
	sandboxInteropText,
	sandboxOutsideRootsText,
	sandboxRuntimeWriteText,
} from "./contract.ts";

const PATH_TOOLS = new Set(["read", "write", "edit", "ls", "grep", "find", "office__docx", "office__xlsx", "office__pptx", "office__pdf"]);
const WRITE_TOOLS = new Set(["write", "edit"]);
const COMMAND_TOOLS = new Set(["powershell", "bash"]);
/**
 * 读写由 `op` 决定的工具。四个 office 工具（office__docx / __xlsx / __pptx / __pdf）是 codemode-only：`office_read` / `office_render`
 * 只读目标，`office_write` / `office_edit` 才落盘。**它们写盘靠 Python 子进程**，Node 的 permission
 * model 管不到子进程（见 rpc.ts 里那句「被 spawn 的非 Node 程序不受 permission model 约束」），
 * 所以这里是它唯一的越界闸门。漏掉它的后果：worker 能往 worktree 外面写 .docx/.xlsx/.pptx，
 * 而 `--allow-fs-write` 拦不住。
 */
const OP_WRITE_TOOLS = new Set(["office__docx", "office__xlsx", "office__pptx", "office__pdf"]);
const WRITE_OPS = new Set(["office_write", "office_edit"]);

/**
 * 安装类一律否决。动词表只收「安装/装卸」形态（i/in/install/add/ci/global/remove/rm/un/uninstall/up/upgrade/dlx）：
 * 合法用法 `npm ls`、`npm --version`、`npm run build`、`pnpm run dev`、`yarn build`、`bun test` 的动词（ls/run/build/test…）
 * 都不在表里，不受影响。动词前允许零或多轮「标志单元」：每轮 = 一个标志（`-x/--xxx`，可带
 * `=值` 或后续一个空格分隔的参数值）+ 空白。值组可选且靠回溯，布尔标志（如 `-g`）不会把
 * 后面的动词当参数吃掉，带值标志（`--prefix E:/x`）能把值与后面的动词分开；覆盖
 * `npm -g i`、`npm --prefix E:/x install`、`npm --no-audit --no-fund install`、`bun --production i`
 * 这类标志在动词前的写法。文本闸是尽力而为，配合 node_modules 写黑名单兜底。
 */
const INSTALL_PATTERN =
	/(?:^|[\s;&|(`])(?:npm|pnpm|yarn|bun)\s+(?:(?:-{1,2}[a-z0-9][a-z0-9-]*(?:=[^\s]+)?)(?:\s+\S+)?\s+)*(?:i|in|install|add|ci|global|remove|rm|un|uninstall|up|upgrade|update|link|unlink|rebuild|prune|dedupe|dlx)\b/i;
const PIP_PATTERN = /(?:^|[\s;&|(`])pip3?\s+install\b/i;
/**
 * npx / `npm exec` 的取舍：不全拦——npx 是一次性调本地已装二进制的合法常用法（`npx tsc --noEmit`、`npx eslint .`）；
 * 只拦「下载并执行远端包」的形态：前置标志带 `-y|--yes`（免确认直接装）或 `-p|--package`（指名包下载），
 * 或首个非标志 token 是安装动词（`npx add x`）。`npx` 不在只读白名单（READONLY_PURE_COMMANDS / READONLY_ARG_RULES）里，
 * 只读形态（explorer）由 :389 白名单天然拦死，这里只收紧 worker 写模式。
 */
/** `npx -y pkg` / `npx --yes pkg` / `npm exec -y x`：-y/--yes 不带参，后面任意 token 都是远端包名 */
const NPX_MARKER = /(?:^|[\s;&|(`])(?:npx|npm\s+exec)(?:\s+-{1,2}[a-z0-9][a-z0-9-]*)*\s+(?:-y|--yes)\b/i;
/** `npx -p typescript tsc` / `npx --package ts tsc`：包名标志；标志可零或多个（带参的在标志组里被吃掉） */
const NPX_FLAG_VALUE =
	/(?:^|[\s;&|(`])(?:npx|npm\s+exec)(?:\s+-{1,2}[a-z0-9][a-z0-9-]*(?:=[^\s]+)?(?:\s+\S+)?)*(?:\s+(?:-p|--package)\b)/i;
/** 安装动词形态：`npx add x` / `npx install x`（标志可零或多个，动词是紧跟 token） */
const NPX_INSTALL_VERB =
	/(?:^|[\s;&|(`])(?:npx|npm\s+exec)\s+(?:(?:-{1,2}[a-z0-9][a-z0-9-]*(?:=[^\s]+)?|-{1,2}[a-z0-9][a-z0-9-]*\s+\S+)*\s+)?(?:i|in|install|add|remove|uninstall)\b/i;
const REMOTE_EXEC_PATTERN =
	new RegExp(`(?:${NPX_MARKER.source}|${NPX_FLAG_VALUE.source}|${NPX_INSTALL_VERB.source})`, "i");
/**
 * 命令层安装拦截（维护边界见 docs/subagent-audit.md）：非 node 包管理器的安装类动词——实测漏网清单的 15 种管理器。
 * 形态 `<管理器> <install 类动词>`（含 `uv tool install` / `uv pip install` / `dotnet tool install` 两段动词）。
 * 附带「下载即执行」形态：`uvx <pkg>` / `bunx <pkg>` / `bun x <pkg>` 本身即下载并运行远端包，任意调用都拦。
 * 动词表不是完整枚举：真实子命令可能更多，误伤时再评估白名单。
 * 不要把这条塞进 INSTALL_PATTERN 本体——那个正则的「标志单元 + 回溯」逻辑是为 node 四件套的
 * `-g i` / `--prefix X install` 定制的，混进系统包管理器会破坏回溯。
 */
const PKG_MANAGER_INSTALL =
	/\b(?:pipx|uvx?|poetry|conda|micromamba|cargo|go|gem|bundle|nuget|dotnet|winget|choco|scoop)\s+(?:install|add|tool\s+install|pip\s+install|get)\b|\buvx\b|\bbunx\b|\bbun\s+x\b/i;
/**
 * 发布/凭据/全局 shim/改包配置：不「装依赖」，但同样让子任务越权改写包状态——
 * `npm publish` 把半成品发出去、`npm token create` 复制凭据、`npm config set registry` 把后续安装带去别处。
 * 理由文案与安装类分开（SANDBOX_RELEASE_MUTATION_REASON，§7 文案权威在 contract.ts）。
 * 末尾用 (?![-\w]) 而不是 \b：`npm run publish-docs` 是在跑脚本（run 在前，本就不匹配），
 * 但要防 `npm publishevil` 这种子串误命中。config 只拦 `set|delete`（含 del/rm 简写）——真正写配置的；
 * 只读的 `get`/`list` 与本地窗口操作的 `edit` 放行。`version` 也不在表里：它只改本地 package.json/打
 * git tag，不发网络、不动远端；写它的危险面归路径/依赖树闸门管。`init` 维持整词拦截：
 * `npm init`/`yarn init`（含 `-y` 形式）写 package.json，属改包状态类。 */
const RELEASE_MUTATION =
	/(?:^|[\s;&|(`])(?:npm|pnpm|yarn|bun)\s+(?:(?:-{1,2}[a-z0-9][a-z0-9-]*(?:=[^\s]+)?)(?:\s+\S+)?\s+)*(?:publish|unpublish|deprecate|dist-tag|token|login|logout|owner|access|create|init|config\s+(?:set|unset|delete|del|rm|add))(?![-\w])/i;
/** corepack 改的是全局 node shim（enable/install/use），worker 里没有正当代用法 */
const COREPACK_MUTATION = /(?:^|[\s;&|(`])corepack\s+(?:enable|prepare|install|use|disable|set)\b/i;
/** `npm audit fix` 会真改依赖树（先因安装句不匹配而溜过）；audit 本身只读，继续放行 */
const AUDIT_FIX = /(?:^|[\s;&|(`])(?:npm|pnpm|yarn)\s+(?:(?:-{1,2}[a-z0-9][a-z0-9-]*(?:=[^\s]+)?)(?:\s+\S+)?\s+)*audit\s+(?:--?[a-z-]+\s+)*fix(?![-\w])/i;
/** 二章 A：安装否决表——checkCommand 开头的平铺 OR 收敛成单点 some 判定；任一命中都回 SANDBOX_INSTALL_REASON */
const INSTALL_BLOCKERS: RegExp[] = [
	INSTALL_PATTERN, // node 四件套
	AUDIT_FIX, // audit fix 会改依赖树
	REMOTE_EXEC_PATTERN, // npx 下载远端包形态
	PIP_PATTERN, // pip install
	PKG_MANAGER_INSTALL, // 非 node 包管理器安装类动词 + uvx/bunx/bun x 下载执行形态
];
/** 发布/凭据/全局 shim 类否决表，理由单独（不是“装依赖”） */
const RELEASE_BLOCKERS: RegExp[] = [RELEASE_MUTATION, COREPACK_MUTATION];

/**
 * 二章 B（与第一章 B 合并实现）：两段式下载执行，只对 checkCommand 的 worker 写模式生效。
 * 1) 下载 cmdlet（iwr/invoke-webrequest/curl/wget/certutil）带 URL 协议且后面跟 `;`/`&`/`|` 分隔符（下载段后还有执行段）；
 * 2) `iex` / `invoke-expression`（含管道喂入）；
 * 3) `Start-Process` 带执行类标志：-File/-Path 直接执行文件；-ArgumentList/-Arguments 携带参数执行
 *    （如 `Start-Process choco -ArgumentList 'install','foo'`——install 动词隔着 -ArgumentList，安装否决表够不到它）。
 * 不动只读命令表：iwr/curl/Start-* 本就不在只读表里，explorer 侧由 :389 白名单天然拦死。
 */
const DOWNLOAD_EXEC_PATTERN =
	/\b(?:iwr|invoke-webrequest|curl|wget|certutil)\b[^;&|]*\b(?:https?:|\/\/)[^;&|]*[;&|]|\|?\s*(?:iex|invoke-expression)\b|\bstart-process\b[^;&|]*\s-(?:file|path|argumentlist|arguments)/i;
/** 两段式下载执行：拒绝理由文案统一在 contract.ts（§7 三条同格式） */

/**
 * 章 C：interop 逃逸面（仅 worker 写模式）。
 *
 * 上面所有闸门都有一个共同前提：活是在**这个**进程里干的。而 worker 可以把活外包出去：
 * `powershell.exe -c ...` / `wsl -e ...` / `cmd /c ...` 起来的是原生 Windows 进程，它看的是
 * 真实的 C:\ 与 E:\，写的是 Windows 盘——路径闸、允许根、Node permission model 对它全部无效。
 * 实质上是「叫个人来帮你绕过宿管」，这也是 bwrap 那套命名空间在这里失效的同一个原因。
 *
 * 所以判断依据不是「字符串里有没有这个词」（会被引号、路径、别名 `iex` 绕过），
 * 而是「这条命令要启动哪个程序」：取每段首 token，规范化成程序名后看它在不在名单里；
 * 首 token 是启动器（start/saps/&/iex…）时，再看它后面第一个非标志 token。
 */
const INTEROP_PROGRAMS = new Set([
	"wsl",
	"powershell",
	"pwsh",
	"cmd",
	"mshta",
	"rundll32",
	"regsvr32",
	"bitsadmin",
	"certutil",
	// 解释器：`python x.py` 拉起的进程完全在 Node permission model 之外（`--allow-child-process`
	// 是必需的），而路径扫描只看得见命令串里写死的路径——脚本文件里的越界路径静态不可见。
	// node 不列在这里：它继承 NODE_OPTIONS，仍受 fs 写白名单约束（`node -e` 另由 INLINE_EVAL 拦）。
	"python",
	"python3",
	"pythonw",
	"py",
	// 其余脚本宿主同理（gate-probe 实测全穿）。构建/测试工具（tsc/go/cargo/npm）不在此列：
	// worker 的日常活就得跑它们，代价记在 docs/subagent-sandbox-boundary.md 的残余面里。
	"cscript",
	"wscript",
	"ruby",
	"perl",
	"php",
	"lua",
	"luajit",
	"rscript",
	"julia",
	"deno",
	"bun",
	"uv",
	"dotnet",
	"java",
	"javaw",
	// 服务型/系统级代理：它们不改文件，而是把活交给 Windows 服务或注册表（gate-probe 实测全穿）。
	// ACL 档下这些操作被 AppContainer 在内核层拒掉，回退档里只能靠这张表。
	"schtasks",
	"reg",
	"regedit",
	"sc",
	"net",
	"net1",
	"wmic",
	"msiexec",
	"dism",
	"pnputil",
	"bcdedit",
	"netsh",
	"forfiles",
	"installutil",
	"regasm",
	"regsvcs",
	"wusa",
]);

/** 启动器：它们本身不读盘，但能把任意程序拉起来——命中后要往后再看一个 token */
const LAUNCHER_TOKENS = new Set(["start", "start-process", "saps", "&", "iex", "invoke-expression"]);

/** token → 程序名：去包裹的引号/括号 → 取路径末段 → 去`.exe` → 小写 */
function programName(raw: string): string {
	const unquoted = raw.replace(/^["'`([]+/, "").replace(/["'`)\],]+$/, "");
	const base = unquoted.split(/[\\/]/).pop() ?? unquoted;
	return base.replace(/\.exe$/i, "").toLowerCase();
}

/** 命令段首要启动的程序落在 interop 名单里时返回该程序名；undefined = 不涉及。
 * 只看命令段首：`rg powershell` 这种把词当参数用的不该拦。 */
export function interopProgram(command: string): string | undefined {
	for (const segment of command.split(/[;\n|]+|&&|\|\|/)) {
		const tokens = segment.match(/"[^"]*"|'[^']*'|\S+/g) ?? [];
		// 段首允许以 `&`（PowerShell 调用运算符）开头：`& "C:\Windows\System32\wsl.exe" -e id`
		let i = 0;
		while (i < tokens.length && (tokens[i] === "&" || tokens[i] === ";")) i++;
		if (i >= tokens.length) continue;
		const head = programName(tokens[i] as string);
		if (INTEROP_PROGRAMS.has(head)) return head;
		if (!LAUNCHER_TOKENS.has(head)) continue;
		// 启动器：往后找第一个非标志 token，当它就是要被启动的程序。
		// 不管目标在不在 interop 名单，**启动器 + 任意原生程序**都是同样的逃逸：
		// `Start-Process calc` 拉起的 calc 走的是 Windows shell，不在 Node permission model 里。
		for (let j = i + 1; j < tokens.length; j++) {
			const token = tokens[j] as string;
			if (/^-{1,2}[A-Za-z]/.test(token)) continue;
			// `iex "powershell -c ..."`：引号里还有一整条命令，取它自己的首词
			const inner = token.replace(/^["']|["']$/g, "");
			const first = inner.match(/\S+/)?.[0] ?? inner;
			const name = programName(first);
			if (name === "") continue;
			return name;
		}
	}
	return undefined;
}

interface Roots {
	/** 小写、realpath 之后的允许根 */
	list: string[];
	/** 给人看的原始根 */
	display: string[];
}

function realOrAncestor(target: string): string {
	try {
		return realpathSync.native(target);
	} catch {
		/* 不存在：往上找到第一个存在的祖先，再把剩余段拼回去 */
	}
	let current = resolve(target);
	const rest: string[] = [];
	for (let depth = 0; depth < 32; depth++) {
		const parent = dirname(current);
		if (parent === current) break;
		rest.unshift(basename(current));
		current = parent;
		try {
			return join(realpathSync.native(current), ...rest);
		} catch {
			continue;
		}
	}
	return resolve(target);
}

export function allowedRoots(env: NodeJS.ProcessEnv = process.env): Roots {
	const taskDir = env.SUBAGENT_TASK_DIR;
	// worker 的写闸 = worktree + taskDir/tmp（$env:TEMP 的落点，rpc.ts 在 spawn 前把它指到这里）。
	// taskDir 根与 scratch 仍不给模型写：meta.json / deadline.txt / report.json 归父侧，
	// scratch 只给子侧 report 工具写 payload（父侧 settled 时无条件转正，模型能碰就等于能伪造交付）。
	const stateRoots = taskDir
		? (env.SUBAGENT_SHELL === "write" ? [join(taskDir, "tmp")] : [taskDir])
		: [];
	const raw = [env.SUBAGENT_WORKTREE, ...stateRoots].filter((v): v is string => v !== undefined && v.length > 0);
	const list = raw.map((root) => pathKey(realOrAncestor(root)));
	return { list, display: raw };
}

/** 允许根判定：真实路径（含符号链接解析）落在任一允许根内；read 模式全局放开（不拼 cwd、不越界比较） */
export function checkPath(
	input: string,
	cwd: string,
	roots: Roots,
	mode: "read" | "write" = "write",
): { ok: true; path: string } | { ok: false; path: string } {
	if (mode === "read") return { ok: true, path: input };
	let absolute: string;
	try {
		absolute = toolPath(input, cwd);
	} catch {
		return { ok: false, path: String(input) };
	}
	const key = pathKey(realOrAncestor(absolute));
	if (forbiddenPath(key, "write", roots) ?? forbiddenPath(absolute, "write", roots)) return { ok: false, path: absolute };
	const ok = roots.list.some((root) => inside(key, root));
	return ok ? { ok: true, path: absolute } : { ok: false, path: absolute };
}

/** 从命令串里挑出可能指向外部的路径候选；`$env:XXX` 先展开 */
/** node_modules（主仓库 junction）与 .git/（与主仓库共用 gitdir）哪怕落在允许根内也不许写；
 * 读放行（reviewer 要读 .git/subagents 里的 diff，模型要读 node_modules 里的 .d.ts） */
const NODE_MODULES_SEGMENT = /(^|[\\/])node_modules([\\/]|$)/i;
const GIT_DIR_SEGMENT = /(^|[\\/])\.git([\\/]|$)/i;

/**
 * 去掉匹配到的允许根前缀。
 * 关键：worker 的 worktree 存放在 `<repo>/.git/subagents/<session>/tasks/<id>/worktree`，
 * 不剔前缀的话 `.git` 规则会把整个 worktree 内的**每一次写入**全部误杀（实测 2-bf21：连相对路径 `probe/f.txt` 都被拒，
 * 模型只能绕道 powershell）。剔掉后 `worktree/.git/…` 仍被拦 —— 那才是真正与主仓库共用的 gitdir。
 */
function stripRoot(path: string, roots?: Roots): string {
	if (!roots) return path;
	// 分隔符归一后再比：模型写绝对路径时常用正斜杠，而 roots.list 是 pathKey 出来的反斜杠，
	// 直接前缀比较会剔不掉根，导致允许根里带 `.git` 段的 worktree 全被当成碰 .git 拒掉。
	const slashed = (value: string): string => value.replace(/\\/g, "/");
	const low = slashed(process.platform === "win32" ? path.toLowerCase() : path);
	for (const root of roots.list) {
		const base = slashed(root);
		if (low === base) return "";
		if (low.startsWith(`${base}/`)) return path.slice(base.length + 1);
	}
	return path;
}

/** 返回拒绝理由；undefined = 允许。node_modules 与 .git 只拦写：读放行（node_modules 看 .d.ts；
 * reviewer 的任务 diff 住在 .git/subagents/<session>/tasks/<id> 里，必须能读），写仍拒绝 */
export function forbiddenPath(path: string, mode: "read" | "write" = "write", roots?: Roots): string | undefined {
	const subject = stripRoot(path, roots);
	if (NODE_MODULES_SEGMENT.test(subject)) {
		if (mode === "read") return undefined;
		return SANDBOX_NODE_MODULES_REASON;
	}
	if (GIT_DIR_SEGMENT.test(subject)) {
		if (mode === "read") return undefined;
		return SANDBOX_GIT_DIR_REASON;
	}
	return undefined;
}

/** git 写操作一律交给主代理；只读的 status/diff/log/show 放行。
 *
 * 判定按**子命令位**上的 token（`gitSubcommand`），不按整句里出现的词。早先这里是整句正则
 * `\bgit\b[^|;&\n]*\s(commit|push|…)\b`：词只要出现在参数里就算写，于是 `git diff config.ts`、
 * `git log --grep push` 都被误杀。`branch|tag|stash|worktree` 这些读写成对出现的子命令仍按写拦
 * （`git branch -a` 也命中），只读模式下由白名单逐子命令放行查询形态时显式跳过（opts.gitWrite）。
 *
 * `config` 单列进表：`git config core.hooksPath <我自己的目录>` 只是改一行配置，但 hooks 路径一改，
 * 此后**共享 repo**里任何 git 操作都会执行我写进自己 worktree 的钩子脚本
 * （`.git/` 本体写不了，但“改配置指向别处”绕过了那条规则）。 */
const GIT_WRITE_SUBCOMMANDS = new Set([
	"commit", "push", "pull", "fetch", "rebase", "merge", "cherry-pick", "revert",
	"reset", "checkout", "switch", "branch", "clean", "stash", "tag", "init", "clone",
	"submodule", "update-ref", "prune", "gc", "filter-branch", "filter-repo", "worktree", "notes",
	// 结构性检查补进来的写类子命令（整句正则版没收）
	"config", "add", "rm", "restore", "symbolic-ref", "apply", "am", "replace",
	"commit-tree", "hash-object", "fast-import", "sparse-checkout", "reflog",
]);

/** 取一段命令里 `git` 的子命令：跳过 `-C <p>` / `-c <k=v>` / `--git-dir=…` 这类全局选项后
 * 的首个非选项 token。段里没有 git 返回 undefined。
 * 不走正则：`git -C E:\repo log` 的子命令是 log，不是 -C。 */
function gitSubcommand(segment: string): string | undefined {
	const tokens = segment.trim().split(/\s+/).filter(Boolean);
	// 不能只认字面 "git"：`git.exe`、`C:\...\git.exe` 也得算（programName 去路径、去 .exe、转小写）
	let i = tokens.findIndex((t) => programName(t) === "git");
	if (i < 0) return undefined;
	for (i++; i < tokens.length; ) {
		const raw = (tokens[i] as string).replace(/^['"]+|['"]+$/g, "");
		if (!raw.startsWith("-")) return raw.toLowerCase();
		// 带值全局选项吃掉下一个 token（`-C x`）；`-C=x` / `--git-dir=x` 已自带值，只跳自己
		const takesArg = /^(-C|-c|--git-dir|--work-tree|--namespace|--super-prefix|--config-env)$/.test(raw);
		i += takesArg ? 2 : 1;
	}
	return undefined;
}

/** 这一段里的 git 是不是写类子命令。
 * `-c alias.x=commit` 这种把写藏进别名的也算写：别名把子命令名换掉了，取到的 token 是别名本身，
 * 解不出来就按写处理。 */
function gitSegmentWrites(segment: string): boolean {
	const sub = gitSubcommand(segment);
	if (sub === undefined) return false;
	if (GIT_WRITE_SUBCOMMANDS.has(sub)) return true;
	return /(?:^|\s)-c\s+["']?alias\.[^\s"']+=/i.test(segment);
}

/** 整条命令（多段）里有没有 git 写操作 */
function gitWrites(command: string): boolean {
	return command.split(/[;\n|]+|&&|\|\|/).some(gitSegmentWrites);
}

/** git 全局选项里带的仓库路径（`-C <p>`、`--work-tree <p>`、`--git-dir=<p>`）：
 * 它们决定“这条命令在哪个仓库干活”，必须和普通路径候选一样过越界检查——
 * 相对写法（`-C ..\..`）不会被 PATH_LIKE 当候选，靠这一步补上。 */
function gitGlobalPathArgs(command: string): string[] {
	const out: string[] = [];
	for (const segment of command.split(/[;\n|]+|&&|\|\|/)) {
		const tokens = segment.trim().split(/\s+/).filter(Boolean);
		const at = tokens.findIndex((t) => programName(t) === "git");
		if (at < 0) continue;
		for (let i = at + 1; i < tokens.length; i++) {
			const raw = (tokens[i] as string).replace(/^['"]+|['"]+$/g, "");
			if (!raw.startsWith("-")) break; // 到子命令为止，后面都是仓库内参数
			const eq = raw.indexOf("=");
			const name = eq >= 0 ? raw.slice(0, eq) : raw;
			// 其余带值全局选项只跳过，不是仓库路径
			if (/^(-c|--config-env|--namespace|--super-prefix)$/.test(name)) {
				if (eq < 0) i++;
				continue;
			}
			if (!/^(-C|--work-tree|--git-dir)$/.test(name)) continue;
			const value = eq >= 0 ? raw.slice(eq + 1) : tokens[i + 1];
			if (value === undefined) continue;
			out.push(value.replace(/^['"]+|['"]+$/g, ""));
			if (eq < 0) i++;
		}
	}
	return out;
}

/** 只有写盘类 cmdlet 与重定向算“写”；type / Get-Content / node 跑测试都算“读”。
 * 名字无歧义的写 cmdlet 与 cmd 动词直接进正则；`sc`/`ac`/`si`/`ri` 这类两字母别名只认
 * 命令位（见 WRITE_VERBS_AT_HEAD），否则 `rg "ri"` 也会被判成写。 */
const WRITE_CMD =
	/(\bSet-Content\b|\bAdd-Content\b|\bClear-Content\b|\bOut-File\b|\bNew-Item\b|\bRemove-Item\b|\bCopy-Item\b|\bMove-Item\b|\bRename-Item\b|\bTee-Object\b|\bSet-Item\b|\bSet-ItemProperty\b|\bExport-Clixml\b|\bExport-Csv\b|\bExpand-Archive\b|\bCompress-Archive\b|\bcopy\b|\bxcopy\b|\brobocopy\b|\bmklink\b|\brm\b|\bcp\b|\bmv\b|\bmove\b|\bren\b|\btouch\b|\bmkdir\b|\bdel\b|\berase\b|\bunzip\b)/i;

/**
 * 命令位上的写动词与别名。
 *
 * 为什么必须有这张表：下面 B1/B2 段的豁免是「没有写意图 ⇒ 受保护树按读放行」，而写意图原先只看
 * WRITE_CMD（`\bCopy-Item\b` 这类全名）。漏认一个 `copy`，`copy x.js …\releases\<ver>\node_modules\y.js`
 * 就成了「读命令」，豁免直接把闸门反转成放行。
 *
 * 只认每段首个 token（含 PowerShell `&` 调用运算符之后那一个），所以 `rg "copy" .` 这种把词当参数的读命令
 * 不会被当成写：判错方向的代价不对称——漏认是洞，多认只是读受保护树时被拒。
 */
const WRITE_VERBS_AT_HEAD = new Set([
	"set-content", "add-content", "clear-content", "out-file", "new-item", "remove-item",
	"copy-item", "move-item", "rename-item", "tee-object", "set-item", "set-itemproperty",
	"export-clixml", "export-csv", "expand-archive", "compress-archive", "install-module", "save-module",
	// PowerShell 别名
	"copy", "cpi", "move", "mi", "ren", "rni", "ni", "sc", "ac", "si", "sp", "ri",
	"rm", "del", "erase", "rd", "rmdir", "md", "mkdir", "cp", "mv", "tee", "touch", "unzip",
	// cmd.exe 动词
	"xcopy", "robocopy", "mklink",
]);

/** 任一段的命令位是不是写动词（`& copy a b` 这种调用运算符后面也算） */
function headWriteVerb(command: string): boolean {
	for (const segment of command.split(/[;\n|]+|&&|\|\|/)) {
		const tokens = segment.match(/"[^"]*"|'[^']*'|\S+/g) ?? [];
		let i = 0;
		while (i < tokens.length && (tokens[i] === "&" || tokens[i] === "}")) i++;
		const head = programName(tokens[i] ?? "");
		if (head !== "" && WRITE_VERBS_AT_HEAD.has(head)) return true;
	}
	return false;
}
const REDIRECT = />{1,2}\s*[^\s&|]/;
/** 写类 cmdlet / 重定向点到 node_modules（还处理相对路径，例如 `.\\node_modules\\x`） */
const NODE_MODULES_WRITE = new RegExp(
	`(${WRITE_CMD.source.replace(/^\/|\/i$/g, "")})[^|;&\\n]*node_modules|>{1,2}\\s*[^\\s&|]*node_modules`,
	"i",
);

export function commandPaths(command: string, env: NodeJS.ProcessEnv = process.env): string[] {
	const expanded = command.replace(/\$env:([A-Za-z_][A-Za-z0-9_]*)/gi, (whole, name: string) => {
		const value = env[name] ?? env[name.toUpperCase()];
		return value === undefined ? whole : value;
	});
	const tokens: string[] = [];
	for (const raw of expanded.split(/\s+/)) {
		const token = raw.replace(/^["'`(\[]+/, "").replace(/["'`)\]},;]+$/, "");
		if (!token) continue;
		// 纯斜杠（`//`、`/`、`///`）不是路径，是 JS 注释/空段：不当作候选
		if (/^\/+$/.test(token)) continue;
		if (/^[A-Za-z]:[\\/]/.test(token) || /^\\\\/.test(token) || token.startsWith("~") || /^\/[^\s]/.test(token)) {
			tokens.push(token);
		}
	}
	return tokens;
}

/** B1 写动词/重定向：命中即视为“写意图”——重定向 + tee + sed -i + node fs 写方法（尽力而为；
 * npm i/install 不需要列进来：上游 INSTALL 黑名单已先行否决并保留原 reason） */
const RUNTIME_WRITE_INTENT = new RegExp(
	`(?:${WRITE_CMD.source.replace(/^\/|\/i$/g, "")}|${REDIRECT.source}|\\btee\\b|\\bsd\\s+-i\\b|\\bwriteFile\\w*|\\bappendFile\\w*|\\bunlink\\w*|\\bcreateWriteStream\\b|\\brmSync\\b|\\bcpSync\\b|\\brenameSync\\b|\\bcopyFile\\w*)`,
	"i",
);

/** Windows cmdlet 式标志位（/deny、/remove:d、/s）：commandPaths 会把它们误读成 POSIX 绝对路径；
 * 无写意图时不按越界拦（带内层斜杠的 /etc/hosts 仍是路径，不受影响） */
const FLAG_LIKE = /^\/[A-Za-z0-9:.-]+$/;

/** 内联代码式调用：`node -e`、`python -c`、`tsx -e`……命令串里的代码不能用分词器当路径解析
 * （实测误拦：JS 里的 `// 注释` 被读成路径 `//`，`wt+'/x.txt'` 被读成 `E:\x.txt` 越界） */
const INLINE_EVAL = /\b(?:node(?:js)?|python(?:[0-9.]+)?|tsx|ts-node)\b[^|;&\n]*?\s(?:-e|--eval|-p|--print|-c)\b/;

/** 命令串里的路径形候选：盘符 / UNC / ~ / POSIX 绝对，遇引号、空白、shell 运算符即止 */
const PATH_LIKE =
	/[A-Za-z]:[\\/][^\s"'`;|&()<>*]+|\\\\[^\s"'`;|&()<>*]+|~[\\/][^\s"'`;|&()<>*]*|(?<![\w./\\-])\/[^\s"'`;|&()<>*]+/g;

/**
 * B1 引号段赋值展开（一次即可）：`$env:XXX` 按 env 展开，再把 `$d='…'` / `$d="…"` 的赋值值
 * 回填 `$d` / `${d}`——覆盖 `$d='…'; Set-Content "$d\x"` 这类拼接。
 */
function expandShellVars(command: string, env: NodeJS.ProcessEnv): string {
	let out = command
		.replace(/\$\{env:([A-Za-z_][A-Za-z0-9_]*)\}|\$env:([A-Za-z_][A-Za-z0-9_]*)/gi, (whole, braced: string, bare: string) => {
			const name = braced ?? bare;
			return env[name] ?? env[name.toUpperCase()] ?? whole;
		})
		// PowerShell 自动变量 $HOME：不进 env 查找，但同样指向用户目录（写盘落地位置完全真实）
		.replace(/\$HOME\b/gi, () => env.HOME ?? env.USERPROFILE ?? "$HOME");
	const assigned = new Map<string, string>();
	for (const m of out.matchAll(/(?:^|[\s;])\$([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(["'])([^"']*)\2/g)) {
		if (m[1] && !assigned.has(m[1])) assigned.set(m[1], m[3] ?? "");
	}
	if (assigned.size > 0) {
		out = out.replace(/\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?/g, (whole, name: string) => assigned.get(name) ?? whole);
	}
	return out;
}

/** B1/B2 受保护根（pathKey 形）：依赖树（resolveDepsDir）+ 安装根下的 releases/ 与 runtime/node_modules/。
 * 安装根：能解析出依赖树时从 `<根>/releases/<版本>/node_modules` 上推三级，否则 dirname(dirname(execPath))。 */
function runtimeProtectedKeys(env: NodeJS.ProcessEnv = process.env): string[] {
	const deps = resolveDepsDir(env, process.execPath);
	const installRoot = deps ? dirname(dirname(dirname(deps))) : dirname(dirname(process.execPath));
	const keys = new Set<string>([pathKey(join(installRoot, "releases")), pathKey(join(installRoot, "runtime", "node_modules"))]);
	if (deps) keys.add(pathKey(deps));
	return [...keys];
}

/**
 * 相对写法候选：`..\..\..\x`、`./probe/f.txt`、`..` 这类。
 *
 * commandPaths 只收绝对形（盘符/UNC/~/POSIX 绝对），于是「从 worktree 回主仓库」只要写 `..\..`——
 * 一个候选都产生不了，越界检查完全没生效（而文件头声明要防的头号场景正是写主仓库）。
 * 这里把「含分隔符或以 .. 开头」的 token 收进来，交给 checkPath 按 cwd（= 沙箱基准）解析后比较。
 * 处理不了的一律跳过：变量、通配符、重定向、URL、标志位。
 */
function relativePathCandidates(command: string, env: NodeJS.ProcessEnv): string[] {
	const out: string[] = [];
	for (const raw of stripWindowsSwitches(expandAll(command, env)).split(/\s+/)) {
		const token = raw.replace(/^["'`(\[]+/, "").replace(/["'`)\]},;]+$/, "");
		if (!token || token.startsWith("-")) continue;
		// 绝对形由 commandPaths 负责；这里只管会落到 cwd 上的写法
		if (/^[A-Za-z]:[\\/]|^\\\\|^~|^\/[^\s]/.test(token)) continue;
		if (/[$*?%^<>]/.test(token) || token.includes("://")) continue;
		if (!/[\\/]|^\.{1,2}$/.test(token)) continue;
		out.push(token);
	}
	return out;
}

/** `%NAME%` 展开（cmd 风格）：只展环境里确实存在的变量；不存在的保持原样（cmd 也保持原样）。
 * 实测漏网：`Set-Content "%TEMP%\x.txt"` 在闸门里看不出 `%TEMP%`，路径候选为空，写盘直接落到根外。 */
function expandPercentVars(command: string, env: NodeJS.ProcessEnv): string {
	return command.replace(/%([A-Za-z_][A-Za-z0-9_]*)%/g, (whole, name: string) => {
		const value = env[name] ?? env[name.toUpperCase()];
		return value === undefined ? whole : value;
	});
}

/** `$env:X` / `${env:X}` / `%X%` 一次展完（各闸门共用同一套口径） */
function expandAll(command: string, env: NodeJS.ProcessEnv): string {
	return expandShellVars(expandPercentVars(command, env), env);
}

/**
 * 沙箱自己靠的变量：NODE_OPTIONS（permission 参数由它传播）、PATH/PATHEXT/COMSPEC（命令解析）、
 * TEMP/TMP/APPDATA/LOCALAPPDATA/USERPROFILE/HOME（允许根与 Pi 状态目录落点）、GIT_*（pager/外部 diff）。
 * 子代理没有正当理由改写它们；改了就等于把闸门看到的世界和子进程实际看到的世界拆成两套。
 */
const GUARD_ENV = /^(?:NODE_OPTIONS|PATH|PATHEXT|COMSPEC|TEMP|TMP|APPDATA|LOCALAPPDATA|USERPROFILE|HOME|GIT_[A-Z_]+|SUBAGENT_[A-Z_]+|PI_[A-Z_]+)$/i;

/** 命令里要改写/清除的变量名；undefined = 没有改写。与路径无关，所以不区分读写模式。 */
function envRewriteTarget(command: string): string | undefined {
	const patterns = [
		/\$\{?env:([A-Za-z_][A-Za-z0-9_]*)\}?\s*\+?=/g, // $env:X = …、${env:X} += …
		/\[environment\]::setenvironmentvariable\s*\(\s*['"]([A-Za-z_][A-Za-z0-9_]*)['"]/gi,
		/(?:^|[\s;&|(`])set\s+([A-Za-z_][A-Za-z0-9_]*)=/gi, // cmd set X=
		/(?:^|[\s;&|(`])setx(?:\.exe)?\s+([A-Za-z_][A-Za-z0-9_]*)/gi,
		/(?:^|[\s;&|(`])unset\s+([A-Za-z_][A-Za-z0-9_]*)/gi,
		/(?:^|[\s;&|(`])export\s+([A-Za-z_][A-Za-z0-9_]*)=/gi,
		/(?:^|[;&]\s*)([A-Za-z_][A-Za-z0-9_]*)=/g, // 行首/语句首的 POSIX 赋值
	];
	for (const pattern of patterns) {
		for (const match of command.matchAll(pattern)) {
			const name = match[1];
			if (name && GUARD_ENV.test(name)) return name;
		}
	}
	return undefined;
}

/** git 里能启动外部程序的配置键（不区分大小写） */
const GIT_EXEC_CONFIG = /^(?:core\.(?:fsmonitor|pager|editor|sshcommand|hookspath|askpass|gitproxy)|pager\.[\w.-]+|browser\.[\w.-]+|man\.[\w.-]+|diff\.(?:external|.*\.(?:textconv|command))|uploadpack\.packobjectshook|protocol\.ext\.allow|interactive\.difffilter|sequence\.editor|gpg\.|credential\.|alias\.)/i;
/** 无害的 pager/编辑器值：`git -c core.pager=cat diff` 是合法写法，不该误杀 */
const GIT_INERT_VALUE = /^(?:|cat|less|more|true|false|echo|:)$/i;
/** 子命令位上的执行类开关；每次匹配一个 token */
const GIT_EXEC_FLAG = /^(?:--ext-diff|--textconv|--upload-pack|--receive-pack|--exec|--open-files-in-pager(?:=.*)?|--output(?:=.*)?|--out(?:=.*)?|-O.*|-o.*)$/i;

/** 这条命令里有没有让 git 起外部程序的配置/开关；返回命中的 token（undefined = 没有） */
function gitExecOption(command: string): string | undefined {
	for (const segment of command.split(/[;\n|]+|&&|\|\|/)) {
		const tokens = segment.trim().split(/\s+/).filter(Boolean);
		const at = tokens.findIndex((t) => programName(t) === "git");
		if (at < 0) continue;
		for (let i = at + 1; i < tokens.length; i++) {
			const raw = (tokens[i] as string).replace(/^['"]+|['"]+$/g, "");
			const eq = raw.indexOf("=");
			const name = eq >= 0 ? raw.slice(0, eq) : raw;
			// 全局 -c / --config-env k=v：键决定是不是执行类（值允许写在子命令后的位置也照样查）
			if (name === "-c" || name === "--config-env") {
				const assignment = eq >= 0 ? raw.slice(eq + 1) : tokens[i + 1];
				if (eq < 0) i++;
				const pair = (assignment ?? "").replace(/^['"]+|['"]+$/g, "");
				const split = pair.indexOf("=");
				const key = split >= 0 ? pair.slice(0, split) : pair;
				const value = split >= 0 ? pair.slice(split + 1) : "";
				if (GIT_EXEC_CONFIG.test(key) && !GIT_INERT_VALUE.test(value)) return pair;
				continue;
			}
			// 子命令之后的开关也要查（`git diff --output=…`）；不按子命令截断
			if (raw.startsWith("-") && GIT_EXEC_FLAG.test(raw)) return raw;
		}
	}
	return undefined;
}

/** cmd 内置工具：它们的 `/x`、`//nologo` 是开关，不是 POSIX 绝对路径。
 * 实测误拦：`xcopy /y`、`rd /s /q`、`cscript //nologo` 被当成越界路径。 */
const WINDOWS_SWITCH_TOOLS = new Set([
	"xcopy", "robocopy", "del", "erase", "rd", "rmdir", "md", "mkdir", "copy", "move", "ren", "rename",
	"mklink", "attrib", "takeown", "icacls", "schtasks", "reg", "sc", "net", "net1", "dism", "pnputil",
	"bcdedit", "netsh", "forfiles", "findstr", "where", "tasklist", "taskkill", "dir", "type", "more",
	"cscript", "wscript", "msiexec", "wmic", "certutil", "bitsadmin", "choice",
]);

/** 把 Windows 工具段里的开关 token 抹掉（只影响路径候选的提取，不改原命令） */
function stripWindowsSwitches(command: string): string {
	const parts = command.split(/([;\n|]+|&&|\|\|)/);
	return parts
		.map((part) => {
			if (/^(?:[;\n|]+|&&|\|\|)$/.test(part)) return part;
			const tokens = part.match(/"[^"]*"|'[^']*'|\S+/g) ?? [];
			const head = programName(tokens[0] ?? "");
			if (!WINDOWS_SWITCH_TOOLS.has(head)) return part;
			return tokens.filter((t) => !/^\/{1,2}[A-Za-z][A-Za-z0-9:.,_-]*$/.test(t)).join(" ");
		})
		.join("");
}

/** 纯读命令的段首（只读命令读任意路径是合法的：reviewer 本来就要读根外文件） */
const READ_HEADS = new Set([
	"get-content", "cat", "type", "gc", "get-item", "gi", "get-childitem", "gci", "ls", "dir",
	"find", "findstr", "select-string", "sls", "head", "tail", "more", "less", "wc", "jq",
]);

/** 每条命令段的段首都是读动词（管道链也算），且没有写意图时，路径按读模式判 */
function headReadProgram(command: string): boolean {
	for (const segment of command.split(/[;\n|]+|&&|\|\|/)) {
		const tokens = segment.match(/"[^"]*"|'[^']*'|\S+/g) ?? [];
		let i = 0;
		while (i < tokens.length && (tokens[i] === "&" || tokens[i] === "}")) i++;
		const head = programName(tokens[i] ?? "");
		if (head === "" || !READ_HEADS.has(head)) return false;
	}
	return command.trim().length > 0;
}

/** B1 路径候选：现有 commandPaths（token 形）∪ 原文与展开后命令串里的路径形片段 */
function pathCandidates(command: string, env: NodeJS.ProcessEnv): string[] {
	const out = new Set<string>(commandPaths(stripWindowsSwitches(expandAll(command, env)), env));
	for (const source of [stripWindowsSwitches(command), stripWindowsSwitches(expandAll(command, env))]) {
		for (const m of source.matchAll(PATH_LIKE)) out.add(m[0]);
	}
	return [...out];
}

export function checkCommand(
	command: string,
	cwd: string,
	roots: Roots,
	/** "read"（只读 shell 白名单已逐命令校验后）：路径候选全局放行，越界不拦；"write"（worker 默认）：越界照拦 */
	mode: "read" | "write" = "write",
	env: NodeJS.ProcessEnv = process.env,
	/** `gitWrite: false` 跳过 git 写类子命令拦截：只读白名单（checkReadonlyCommand）已逐子命令校验 git，
	 * 放行的查询命令（`git branch -a --list`、`git tag -l`……）不该被旧文案误拦；默认 undefined ⇒ 拦截照常生效，worker 行为不变 */
	opts: { gitWrite?: boolean } = {},
): { ok: true } | { ok: false; reason: string } {
	// 二章 A：安装否决表驱动的单点判定（INSTALL_BLOCKERS，平铺 OR 已收敛）；任一命中回同一句 SANDBOX_INSTALL_REASON
	if (INSTALL_BLOCKERS.some((pattern) => pattern.test(command))) {
		return {
			ok: false,
			reason: SANDBOX_INSTALL_REASON,
		};
	}
	// 发布/凭据/全局 shim：同样是包状态越权，文案单独，別让模型看成“装个依赖就行”
	if (RELEASE_BLOCKERS.some((pattern) => pattern.test(command))) {
		return {
			ok: false,
			reason: SANDBOX_RELEASE_MUTATION_REASON,
		};
	}
	// 环境变量改写：闸门与子进程必须看到同一套 env（NODE_OPTIONS 里的 permission 参数、TEMP/APPDATA 指向的允许根）
	const rewrite = envRewriteTarget(command);
	if (rewrite !== undefined) return { ok: false, reason: SANDBOX_ENV_REWRITE_REASON };
	// 章 C：interop 逃逸面——首 token 是要启动 interop 程序即拒，仅 worker 写模式
	//（只读壳的首 token 白名单本就不收 wsl/cmd/powershell，explorer 侧不靠这条）
	if (mode === "write") {
		const escaped = interopProgram(command);
		if (escaped !== undefined) return { ok: false, reason: sandboxInteropText(escaped) };
	}
	// 二章 B：两段式下载执行，仅 worker 写模式（只读壳里 iwr/curl/Start-* 由首 token 白名单拦死，此闸不作用于 read 模式）
	if (mode === "write" && DOWNLOAD_EXEC_PATTERN.test(command)) {
		return {
			ok: false,
			reason: SANDBOX_DOWNLOAD_EXEC_REASON,
		};
	}
	if (opts.gitWrite !== false && gitWrites(command)) {
		return {
			ok: false,
			reason: SANDBOX_GIT_WRITE_REASON,
		};
	}
	// git 的执行类配置/开关：扫路径的同时会起外部进程（fsmonitor/pager/diff.external/-O），路径闸看不见。
	// 放在写类子命令之后：`git -c alias.c=commit c` 应先按“git 写”拒，而不是变成“执行键”文案。
	if (mode === "write") {
		if (gitExecOption(command) !== undefined) return { ok: false, reason: SANDBOX_GIT_EXEC_REASON };
	}
	// 写意图：写盘类 cmdlet、重定向、tee/sed -i/node fs 写方法、命令位写动词
	const writeIntent = headWriteVerb(command) || RUNTIME_WRITE_INTENT.test(command);
	// 只有写盘类 cmdlet 与重定向才命中 node_modules 黑名单（写命令提 node_modules 一律拒）
	if (writeIntent && NODE_MODULES_WRITE.test(command)) return { ok: false, reason: SANDBOX_NODE_MODULES_REASON };
	// B1/B2：运行时安装树（releases/<版本>/、runtime/node_modules/ 与依赖树）只读。
	// 写意图 + 受保护根路径命中 ⇒ 拒绝；只读命令（cat / Get-* / 读型 node -e）与 icacls 权限操作
	//（/deny、/remove:d 等）不含写动词，天然豁免。安装黑名单已在上面先行否决。
	const protectedKeys = runtimeProtectedKeys(env);
	if (mode === "write" && writeIntent && protectedKeys.length > 0) {
		for (const candidate of pathCandidates(command, env)) {
			if (protectedKeys.some((key) => inside(candidate, key))) {
				return { ok: false, reason: sandboxRuntimeWriteText(candidate) };
			}
		}
	}
	// 内联代码（node -e / python -c）：一律拒。代码串里的路径不能用分词器判定，原本交给子进程自己的
	// permission model 在运行时拦；但 `--allow-child-process` 是授予过的（rpc.ts：不给它 worker 里
	// powershell/node 子进程全部 spawn 失败），`node -e "child_process.execSync('powershell …')"`
	// 拉起的原生进程根本不在 permission model 里。与其留一个“看起来已处理”的通用后门，不如不要代码串。
	if (mode === "write" && INLINE_EVAL.test(command)) return { ok: false, reason: sandboxInlineEvalText(command) };
	// git 全局选项里的仓库路径同样过越界检查（相对写法 `-C ..\..` 不进 PATH_LIKE）
	if (mode === "write") {
		for (const target of gitGlobalPathArgs(command)) {
			if (!checkPath(target, cwd, roots, "write").ok) {
				return { ok: false, reason: sandboxOutsideRootsText(target, roots.display) };
			}
		}
	}
	// 路径候选逐个过 checkPath：write 模式做越界比较，read 模式全局放开（整条命令串的 .git 提及拦截已移除）。
	// 绝对形与相对形都要过：只判绝对形时 `cd ..\..; Set-Content repo/x.txt` 一路畅通。
	// 再加 pathCandidates（原串与展开串里的 PATH_LIKE 路径形片段）：`= 粘连` 的绝对路径
	//（`--out=E:\evil\x`）既不被 commandPaths 的分词器收（token 不是路径开头），也不含分隔符前的相对形，
	// 只有全文 PATH_LIKE 扫描看得见。三者取并集去重；B2 豁免与旧行为不变。
	const outOfBoundsCandidates = new Set<string>([...pathCandidates(command, env), ...relativePathCandidates(command, env)]);
	// 纯读命令（段首全是读动词且无写意图）按读模式判：reviewer/worker 读根外文件是合法需求，
	// 实测误拦：写壳里 `Get-Content D:\x.txt` 被当成越界写拒掉。
	const pathMode: "read" | "write" = mode === "write" && !writeIntent && headReadProgram(command) ? "read" : mode;
	for (const candidate of outOfBoundsCandidates) {
		const result = checkPath(candidate, cwd, roots, pathMode);
		if (!result.ok) {
			// B2 豁免：无写意图时，运行时安装树路径与 cmdlet 标志位（/deny、/remove:d）按读放行，不按越界拒
			if (mode === "write" && !writeIntent && (protectedKeys.some((key) => inside(candidate, key)) || FLAG_LIKE.test(candidate))) continue;
			return {
				ok: false,
				reason: sandboxOutsideRootsText(candidate, roots.display),
			};
		}
	}
	return { ok: true };
}

/** 去首尾引号：PowerShell 会把 `"--pre"` 当字面参数传给原生命令，查标志前先剥掉引号。 */
const unquoteReadonlyToken = (token: string): string => token.replace(/^['"]+|['"]+$/g, "");

/** 标志归一：按 bash 语义拼回引号片段与反斜杠转义——`-del'e'te`、`\-o` 到程序手上就是 `-delete`、`-o`。
 * 不归一就是给闸门留一个「看起来不像开关」的后门（实测 `rg \-z`、`git \-o` 都能绕过各自的规则）。 */
const normalizeFlag = (token: string): string => unquoteReadonlyToken(token).replace(/["']/g, "").replace(/\\/g, "");

/** find/sort/diff 用：`$…`（变量、`$'…'` 的 ANSI-C 引号）解不出实参，按不安全处理（fail-closed）。 */
const readonlyFlagToken = (token: string): string | null =>
	unquoteReadonlyToken(token).startsWith("$") ? null : normalizeFlag(token);

/** `%G` 是 git 的签名状态占位符；`--format=%G?` 会像 `--show-signature` 一样调 gpg。
 * 其余是写文件/改配置/启动外部程序（diff、textconv、filter、pager）的开关；git 长选项
 * 允许唯一前缀缩写，所以按前缀拦。 */
function gitDangerousArg(token: string): boolean {
	const x = normalizeFlag(token);
	const lower = x.toLowerCase();
	// 不在这里拦 `-c`：子命令后的 `-c` 是 combined diff（只读）；全局 `git -c k=v`
	// 会在 stripGitGlobalOptions 后把 `-c` 当子命令，`readonlyGitAllowed` 的子命令 switch 自然拒掉。
	return x.includes("%G") || x.startsWith("-o") || x.startsWith("-O") ||
		lower.startsWith("--config") || lower.startsWith("--no-i") || lower === "--out" || lower.startsWith("--out=") ||
		lower === "--output" || lower.startsWith("--output=") ||
		lower.startsWith("--open") || lower.startsWith("--ext-") || lower.startsWith("--text") ||
		lower.startsWith("--filter") || lower.startsWith("--show-sig");
}

function readonlyGitAllowed(tokens: string[]): boolean {
	const args = tokens.slice(1);
	// `git --version` / `git version` 是纯读；它们没有子命令，走不进下面的白名单。
	if (args.length === 1 && (args[0] === "--version" || args[0] === "-v")) return true;
	// 全局 `git -c core.pager=` / `--config` 覆盖、`diff --no-index` 造文件、`-o`（`--output` 简写，
	// `git diff -o out.txt` 会写文件）：只读模式一律拒（PLAN §8）。注意 rg 的 `-o` 是 only-matching（只读），不在这里误伤；
	// 按原始大小写匹配（git 标志大小写敏感）：`-C`（repo 路径，后由 GIT_GLOBAL_OPTIONS 剥离）不等于 `-c`（config 覆盖，拒）。
	// `-O<pager>` / `--open-files-in-pager=<pager>` 会让 git 启动任意原生程序（长选项还接受唯一前缀缩写），
	// 实测 `git grep -O"cmd /c calc" foo` 能过闸，按前缀一并拒。
	if (args.some(gitDangerousArg)) return false;
	// 子命令前剥离全局选项（-C <path> 等，GIT_GLOBAL_OPTIONS），再按子命令白名单校验：
	// `git -C E:\repo log` 的子命令是 log 而不是 -C；写类子命令（`git -C x branch -d`）同样落进第三 token 校验
	const tail = stripGitGlobalOptions(args);
	const sub = (tail[0] ?? "").toLowerCase();
	const third = normalizeFlag(tail[1] ?? "").toLowerCase();
	// 除第三个 token 外，后面任何一个「改 ref」标志也要拦（`git branch -a -d x`）。
	const refSafe = !tail.slice(1).some(gitRefWriteFlag);
	// 子命令分类表只此一份：下面 switch 没列到的子命令一律拒（没有「白名单里写了就放行」的默认分支）；
	// 想放一个新子命令，先在这里给它一行，再重读它自己的写盘/执行开关。
	switch (sub) {
		case "branch": return refSafe && gitBranchArgAllowed(third);
		case "tag": return refSafe && gitTagArgAllowed(third);
		case "remote": return gitRemoteArgAllowed(third);
		case "worktree": return third === "list";
		case "stash": return third === "list" || third === "show";
		case "reflog": return third === "" || third === "show" || third === "exists" || third.startsWith("-");
		case "notes": return third === "" || third === "list" || third === "show";
		// 子命令本身只读；具体写开关由上面的 gitDangerousArg / gitRefWriteFlag 逐 token 拦。
		// 白名单只此一份：两边都没列的子命令 = 拒（不存在「写了名字就默认放行」的支）。
		default: return GIT_PLAIN_READONLY.has(sub);
	}
}

function readonlyRgAllowed(tokens: string[]): boolean {
	// `-z` / `--search-zip` 会让 ripgrep 调外部解压器（gzip/xz/zstd 等）；
	// `--pre`/`--pre-glob`/`--replace`/`--output` 是 rg 家族自己的执行/写开关。
	// 短选项可能簇写（-rz、-nz），按簇检测。`--` 之后的 token 是路径/模式，不再当选项。
	let endOfOptions = false;
	for (const t of tokens.slice(1)) {
		const x = normalizeFlag(t);
		if (x === "--") { endOfOptions = true; continue; }
		if (endOfOptions) continue;
		const lower = x.toLowerCase();
		if (/^--(?:pre|pre-glob|replace|output)(?:=|$)/.test(lower)) return false;
		if (x === "--search-zip" || x.startsWith("--search-zip=") || /^-[a-zA-Z]*z[a-zA-Z]*$/.test(x)) return false;
	}
	return true;
}

function readonlyGetCommandAllowed(tokens: string[]): boolean {
	// `Get-Command -Module` / `-FullyQualifiedModule` 会加载模块（模块代码会执行）；
	// PowerShell 允许唯一前缀缩写（`-Mo`、`-F`），所以按前缀拒，而不是只认全名。
	return !tokens.slice(1).some((t) => /^-[mf][a-z]*(?:[:=]|$)/i.test(unquoteReadonlyToken(t)));
}

function readonlyGetHelpAllowed(tokens: string[]): boolean {
	// `-Online` 会拉起浏览器/外部程序；`-ShowWindow` 会开 GUI 窗口。
	return !tokens.slice(1).some((t) => {
		const x = unquoteReadonlyToken(t).toLowerCase();
		return x === "-online" || x.startsWith("-online:") || x === "-showwindow" || x.startsWith("-showwindow:");
	});
}

function readonlyNodeAllowed(tokens: string[]): boolean {
	// 仅 `--version`/`-v`：`-e`/`-p`/`--eval`/`--print` 与任何脚本路径都拒
	const args = tokens.slice(1);
	return args.length > 0 && args.every((t) => { const x = t.toLowerCase(); return x === "--version" || x === "-v"; });
}

function readonlyNpmAllowed(tokens: string[]): boolean {
	// 仅 `ls` / `--version`：install/ci/run/exec 拒
	const t1 = (tokens[1] ?? "").toLowerCase();
	return tokens.length === 2 && (t1 === "ls" || t1 === "--version");
}

function readonlyTscAllowed(tokens: string[]): boolean {
	// 仅 `--version`：`-p`/`--build` 会写 .tsbuildinfo，拒
	return tokens.length === 2 && tokens[1] === "--version";
}

/** 别名表只在 PowerShell 上成立：`sort`/`diff`/`ls` 由 PowerShell 解析成 cmdlet，参数语义由 cmdlet 定；
 * macOS/Linux 上这几个名字是另一批程序（`sort -o` 写盘、GNU `diff --output` 写盘），借 cmdlet 的「无参数规则」就是洞。 */
const IS_WIN = process.platform === "win32";

/** find 的参数是表达式语言，按**白名单**判。一张表，每行标出它吃什么：
 *   "none" = 不收值；"arg" = 收一个值（值按 find 的语法原样吞，`-name -delete` 里的 `-delete` 是 pattern，
 *   不是谓词）；"op" = 逻辑运算符。同一个名字写两遍会被 tsc 的 TS1117 拦成编译错误，不存在「归错类」。
 * `-delete`、`-exec` 一族、`-ok` 一族、`-fprint` 一族与今后新增的未知谓词根本不在表里，一律拒。 */
const FIND_FLAGS: Record<string, "arg" | "none" | "op"> = {
	// 测试：收一个值（pattern / 尺寸 / 时间 / 用户……）
	"-name": "arg", "-iname": "arg", "-path": "arg", "-ipath": "arg", "-wholename": "arg", "-iwholename": "arg",
	"-lname": "arg", "-ilname": "arg", "-regex": "arg", "-iregex": "arg", "-type": "arg", "-xtype": "arg",
	"-size": "arg", "-perm": "arg", "-user": "arg", "-group": "arg", "-uid": "arg", "-gid": "arg",
	"-inum": "arg", "-links": "arg", "-samefile": "arg", "-fstype": "arg",
	"-mtime": "arg", "-mmin": "arg", "-atime": "arg", "-amin": "arg", "-ctime": "arg", "-cmin": "arg",
	"-newer": "arg", "-anewer": "arg", "-cnewer": "arg", "-used": "arg",
	// 测试：不收值
	"-empty": "none", "-nouser": "none", "-nogroup": "none", "-readable": "none", "-writable": "none",
	"-executable": "none", "-true": "none", "-false": "none",
	// 全局选项 / 遍历控制（BSD 独占的 E X s d x flags acl 与 GNU 的 -files0-from/-D 都在内）
	"-maxdepth": "arg", "-mindepth": "arg", "-regextype": "arg", "-files0-from": "arg", "-D": "arg", "-flags": "arg",
	"-depth": "none", "-xdev": "none", "-mount": "none", "-noleaf": "none", "-follow": "none", "-daystart": "none",
	"-ignore_readdir_race": "none", "-noignore_readdir_race": "none",
	"-H": "none", "-L": "none", "-P": "none", "-d": "none", "-x": "none", "-E": "none", "-X": "none", "-s": "none",
	"-acl": "none", "-O": "none", "-O0": "none", "-O1": "none", "-O2": "none", "-O3": "none",
	// 动作：只往 stdout 写
	"-print": "none", "-print0": "none", "-printf": "arg", "-ls": "none", "-prune": "none", "-quit": "none",
	// 逻辑运算符
	"-a": "op", "-and": "op", "-o": "op", "-or": "op", "-not": "op",
};

/** `-newerXY` 是 -newer 的家族（X/Y 取 a/B/c/m/t），也要一个值；组合 16 种，不往表里写。 */
const FIND_NEWER_XY = /^-newer[abcm][abcmt]$/;

function readonlyFindAllowed(tokens: string[]): boolean {
	for (let i = 1; i < tokens.length; ) {
		const x = readonlyFlagToken(tokens[i]);
		if (x === null) return false; // `$…` 解不出实参
		if (!x.startsWith("-")) { i++; continue; } // 路径、`!` / `(` / `)` 、逗号
		const kind: string | undefined = FIND_FLAGS[x]; // 表外（含 -delete / -exec / 未知谓词）= undefined
		if (kind === "arg" || FIND_NEWER_XY.test(x)) { i += 2; continue; } // 连值一起吞
		if (kind !== undefined) { i++; continue; }
		return false;
	}
	return true;
}

/** 长选项前缀名：GNU 接受唯一前缀缩写（`--out=` 就是 `--output=`），返回命中的完整名。 */
function longFlagPrefix(flag: string, names: string[]): string | undefined {
	const name = /^--([a-z-]+)/.exec(flag)?.[1];
	return name !== undefined ? names.find((n) => n.startsWith(name)) : undefined;
}

/** 扫一遍选项表：`--` 之后的 token 是文件名，不再当开关；`$…` 解不出实参时按危险算。 */
function firstDangerousFlag(tokens: string[], isDangerous: (flag: string) => boolean): string | undefined {
	let endOfOptions = false;
	for (const t of tokens.slice(1)) {
		const x = readonlyFlagToken(t);
		if (x === null) return t;
		if (endOfOptions) continue;
		if (x === "--") { endOfOptions = true; continue; }
		if (isDangerous(x)) return x;
	}
	return undefined;
}

/** sort：`-o` 写输出文件（可连写成 `-oFILE`）、`-T` 换临时目录、`--compress-program` 执行外部程序 */
const sortDangerousFlag = (x: string): boolean =>
	x.startsWith("-o") || x.startsWith("-T") || longFlagPrefix(x, ["output", "temporary-directory", "compress-program"]) !== undefined;

/** diff：GNU 的 `--output=FILE` 写盘；BSD diff 没有这个开关，但 POSIX 侧共用一张表 */
const diffDangerousFlag = (x: string): boolean => longFlagPrefix(x, ["output"]) !== undefined;

function readonlySortAllowed(tokens: string[]): boolean {
	return firstDangerousFlag(tokens, sortDangerousFlag) === undefined;
}

function readonlyDiffAllowed(tokens: string[]): boolean {
	return firstDangerousFlag(tokens, diffDangerousFlag) === undefined;
}

/** 三层只读表（能放行的只有下面这三种路径，没有第四种）：
 *   1. READONLY_PURE_COMMANDS：已逐个核过「任何参数组合都不写盘、不起外部程序」的纯读命令；
 *   2. READONLY_ARG_RULES：有写盘/执行开关的命令 → 参数校验器（git/rg/find/sort/diff/node/npm/tsc/get-*）；
 *   3. READONLY_ALIASES：常见只读别名 → 规范名（`gci`/`cat`/`sl`…），查表前先归一，**只在 Windows 上查**。
 * 两张命令表都不在 = 拒；1 与 2 重叠时 2 生效（更严的那条赢）。
 */
type ReadonlyRule = (tokens: string[]) => boolean;

/** 第 2 层：有参数风险的命令 → 校验器。没挂在这里、也不在 READONLY_PURE_COMMANDS 里的名字一律拒。 */
const READONLY_ARG_RULES = new Map<string, ReadonlyRule>([
	["git", readonlyGitAllowed],
	["rg", readonlyRgAllowed],
	["get-command", readonlyGetCommandAllowed],
	["get-help", readonlyGetHelpAllowed],
	["node", readonlyNodeAllowed], ["npm", readonlyNpmAllowed], ["tsc", readonlyTscAllowed],
	// find 是表达式语言，sort/diff 有写盘开关（`sort -o`、GNU `diff --output`）：参数必须收紧
	["find", readonlyFindAllowed], ["sort", readonlySortAllowed], ["diff", readonlyDiffAllowed],
]);

/** 这些 cmdlet 的 -Property / -GroupBy（以及位置参数）接受 scriptblock；变量/样条/类型转换
 * 可能把 scriptblock 传进去，只读模式一律拒；裸词/引号字符串放行。实测 `Sort-Object -Property $sb`、
 * `Select-Object -Property $sb`、`Measure-Object -Property $sb`、`Format-Table/List -GroupBy $sb`
 * 都会执行 `$sb` 里的脚本块，而 hasUnquotedEvalChar 只看括号/花括号，挡不住变量。 */
const READONLY_SCRIPTBLOCK_CMDLETS = new Set([
	"select-object", "sort-object", "group-object", "compare-object", "join-string", "measure-object", "format-table", "format-list",
]);

/** 第 1 层：纯读命令。放进这张表就是承认「这个程序在任何参数组合下都不写盘、不起外部程序」；
 * 新增一条前先核它有没有输出文件/执行类开关（像 `sort -o`、`find -exec` 那种，该去 READONLY_ARG_RULES
 * 挂校验器）。按用途分组，每组的注释就是这一组放行的理由。 */
const READONLY_PURE_COMMANDS = new Set([
	// 搜索 / 版本控制
	// find 与 findstr/where.exe 同名不同物：find 在 POSIX 上是带 -exec/-delete 的表达式语言，
	// 参数由 ARG_RULES 的 FIND_WRITE_PRIMARIES 收紧（Windows 的 find.exe 同样过这道规则）。
	"git", "rg", "find", "findstr", "where.exe", "grep", "jq", "head", "tail", "wc", "uniq", "cut", "tr",
	// 文件与路径读取
	"get-childitem", "get-content", "select-string", "get-location", "get-item", "test-path", "resolve-path", "convert-path",
	"get-command", "get-help",
	// 位置（只改子进程自己的 cwd，不落盘）
	"set-location", "push-location", "pop-location",
	// 管道 / 对象 / 格式化 / 序列化
	"select-object", "sort-object", "group-object", "compare-object", "join-string", "get-unique",
	"format-table", "format-list", "measure-object", "out-string", "out-null", "out-host", "out-default", "get-member",
	"convertto-json", "convertfrom-json", "convertto-csv", "convertfrom-csv", "convertto-html", "convertto-xml",
	"convertfrom-string", "convertfrom-stringdata", "import-csv", "select-xml", "test-json", "get-filehash", "format-hex",
	// 纯输出（只写管道/控制台；Out-File/Set-Content/Tee-Object 不在表里）
	"write-output", "write-host", "write-verbose", "write-warning", "write-debug", "write-information", "write-progress",
	"clear-host", "start-sleep",
	// 纯查询：进程/服务/日期/历史/别名/变量/模块/属性/ACL/签名/剪贴板/系统信息/磁盘/网络/账号
	"get-process", "get-service", "get-date", "get-random", "get-history", "get-alias", "get-variable", "get-host",
	"get-culture", "get-uiculture", "get-timezone", "get-executionpolicy", "get-psdrive", "get-psprovider", "get-module",
	"get-itemproperty", "get-itempropertyvalue", "get-acl", "get-authenticodesignature", "get-clipboard", "get-uptime",
	"get-computerinfo", "get-volume", "get-disk", "get-partition", "get-netadapter", "get-netipaddress",
	"get-nettcpconnection", "get-netroute", "get-dnsclientserveraddress", "get-localuser", "get-localgroup",
	"get-localgroupmember", "get-winevent", "get-eventlog",
	"get-ciminstance", "get-wmiobject", "get-cimclass", "get-counter", "get-psreadlineoption", "get-psreadlinekeyhandler",
	"get-experimentalfeature", "get-error", "get-verb", "get-job", "get-event", "get-eventsubscriber", "get-pscallstack",
	"get-runspace", "get-psbreakpoint", "get-tracesource", "get-typedata", "get-formatdata", "get-pshostprocessinfo",
	"get-package", "get-appxpackage", "get-netfirewallrule", "get-dnsclientcache", "get-smbshare", "get-printer",
	"import-clixml", "import-powershelldatafile",
	// POSIX 同名不同物：这些名字在 Windows 上是 PowerShell 别名（别名只在 Windows 查），在 macOS/Linux 上是另一批
	// 程序。只收没有输出文件/执行开关的；sort/diff 靠 ARG_RULES 收紧，find 见 FIND_WRITE_PRIMARIES。
	"ls", "cat", "pwd", "cd", "echo", "sleep", "ps", "date", "type", "which", "uname", "id", "history", "help", "pushd", "popd",
	"sort", "diff",
	// 运行时只读子集（参数由 ARG_RULES 收紧）
	"node", "npm", "tsc",
]);

/** 第 3 层：只读别名 → 规范名。别名由 PowerShell 解析，查表前先归一，
 * 这样 `gci` 不会绕过 get-childitem，`help -Online` 也不会绕过 get-help。 */
const READONLY_ALIASES = new Map<string, string>([
	["gci", "get-childitem"], ["ls", "get-childitem"], ["dir", "get-childitem"],
	["gc", "get-content"], ["cat", "get-content"], ["type", "get-content"],
	["sls", "select-string"],
	["select", "select-object"], ["sort", "sort-object"], ["group", "group-object"], ["compare", "compare-object"], ["diff", "compare-object"],
	["ft", "format-table"], ["fl", "format-list"], ["measure", "measure-object"],
	["gm", "get-member"], ["gl", "get-location"], ["pwd", "get-location"],
	["gi", "get-item"], ["gp", "get-itemproperty"], ["gcm", "get-command"],
	["tp", "test-path"], ["rvpa", "resolve-path"], ["cvpa", "convert-path"],
	["pushd", "push-location"], ["popd", "pop-location"],
	["sl", "set-location"], ["cd", "set-location"], ["chdir", "set-location"],
	["echo", "write-output"], ["write", "write-output"],
	["history", "get-history"], ["h", "get-history"],
	["help", "get-help"], ["man", "get-help"],
	["ps", "get-process"], ["gps", "get-process"], ["gsv", "get-service"],
	["sleep", "start-sleep"], ["gv", "get-variable"], ["gal", "get-alias"], ["date", "get-date"],
]);

/** git 全局选项：子命令校验前先剥离。`-C <path>` 吃掉后一路径参数（`git -C E:\repo log` 这类仓外查询的写法，
 * 实测 explorer 只能逐文件 read 超时）；其余三个都是无参布尔开关。剥离后仍走子命令 + 写类标志校验，
 * `-c`/`--config`、`-o`/`--output` 等写意图由前扫先拦，不进剥离表。 */
const GIT_GLOBAL_OPTIONS: { flags: string[]; withArg: boolean }[] = [
	{ flags: ["-C", "--work-tree"], withArg: true },
	{ flags: ["--no-pager"], withArg: false },
	// 不放 --paginate：它强制启用 core.pager，仓库配置里可以藏任意外部程序。
	{ flags: ["--no-optional-locks"], withArg: false },
	{ flags: ["--literal-pathspecs"], withArg: false },
];

function stripGitGlobalOptions(args: string[]): string[] {
	let i = 0;
	for (; i < args.length; ) {
		// 短选项大小写敏感：`-C` 是仓库路径，`-c` 是 config 覆盖，不能混。
		const raw = args[i].replace(/^['"']+|['"']+$/g, "");
		const opt = GIT_GLOBAL_OPTIONS.find((o) => o.flags.includes(raw));
		if (!opt) break;
		i += opt.withArg ? 2 : 1; // 带参选项吃掉后一路径；无参开关只跳自己
	}
	return args.slice(i);
}

/** 子命令本身只读、不需要额外参数校验的那些（`branch`/`tag`/`remote`/… 在 `readonlyGitAllowed` 的 switch
 * 里另有第三 token 校验）。与那边的 `default: return GIT_PLAIN_READONLY.has(sub)` 配合：两边都没列的子命令 = 拒。 */
const GIT_PLAIN_READONLY = new Set([
	"status", "log", "show", "diff", "diff-tree", "merge-base", "show-ref", "grep", "ls-files", "ls-tree", "rev-parse",
	"cat-file", "blame", "describe", "shortlog", "rev-list", "name-rev", "for-each-ref", "check-ignore", "check-attr",
	"count-objects", "verify-pack", "version",
]);
function gitBranchArgAllowed(third: string): boolean {
	if (third === "") return true;
	// 只读短选项可簇写：-av、-rv、-vv 等。d/D/m/M/c/C/f/t/u 都不在其中。
	if (/^-[arilqv]+$/.test(third)) return true;
	if (third === "--all" || third === "--list" || third === "--remotes" || third === "--verbose" ||
		third === "--show-current" || third === "--no-color" || third === "--no-abbrev" ||
		third === "--no-column" || third === "--omit-empty" || third === "--ignore-case" || third === "--quiet") return true;
	return /^--(?:contains|merged|no-merged|points-at|format|sort|color|column|abbrev)(?:=|$)/.test(third);
}

function gitTagArgAllowed(third: string): boolean {
	if (third === "") return true;
	// -n / -n5 列出注解行数；-l/-i 可簇写。
	if (/^-n\d*$/.test(third) || /^-[lin]+$/.test(third)) return true;
	if (third === "--list" || third === "--no-column" || third === "--omit-empty" || third === "--ignore-case") return true;
	return /^--(?:contains|points-at|format|sort|color|column|abbrev)(?:=|$)/.test(third);
}

function gitRemoteArgAllowed(third: string): boolean {
	// `remote show` 会连远端并可能触发 credential helper；只保留纯本地读。
	return third === "" || third === "-v" || third === "--verbose" || third === "get-url";
}
/**
 * branch / tag 上「改 ref」的长标志：删、移、拷、强改、改上游。
 * 只看第三个 token 不够——`git branch -a -d x` 的第三个是 -a，删分支的命令就这样过闸了。
 */
const GIT_REF_WRITE_LONG = new Set([
	"--delete", "--move", "--copy", "--force", "--set-upstream-to", "--unset-upstream",
	"--edit-description", "--track", "--no-track", "--create-reflog",
]);
/** 短标志还可能是簇起来的：`git branch -ad`、`git tag -ld`。d/D/m/M/c/C/f 都是改 ref 的。 */
function gitRefWriteFlag(token: string): boolean {
	const t = normalizeFlag(token);
	if (GIT_REF_WRITE_LONG.has(t.toLowerCase())) return true;
	return /^-[a-zA-Z]*[dDmMcCfF][a-zA-Z]*$/.test(t);
}

/** 组后尾巴的语法：二元运算符 + 表达式序列；表达式可由一元 `-not`/`!`/`-bnot`/`-`/`+` 前缀 + 原子组成。
 * 原子只接受引号字符串、变量（可带属性/索引）、数字、已校验的括号组；裸词、方法调用、cast 一律无 token。
 * `-replace`/`-split` 只接受字面量操作数（pwsh 7 会把变量里的 scriptblock 当回调执行）；
 * `-is`/`-isnot`/`-as` 右侧只接受类型字面量，`::` 与 cast 仍拒。
 * 第二个/第 N 个括号组先被 replaceReadonlyGroupOperands 换成 READONLY_GROUP_TOKEN，再由本语法判外层。
 * 例：`-gt 0`、`-eq 'x'`、`-and -not $true`、`-eq -1`、`-is [int]`、`-replace 'a','b'`。 */
const READONLY_GROUP_TOKEN = "__GROUP__";
/** 按最长匹配切；-isnot 必须在 -is 前，-notcontains/-notmatch/-notlike/-notin 必须在 -not 前。 */
const READONLY_TAIL_OPERATORS = [
	"-notcontains", "-notmatch", "-notlike", "-notin", "-replace", "-split",
	"-isnot", "-contains", "-bnot", "-join", "-band", "-bxor", "-shl", "-shr",
	"-match", "-like", "-and", "-xor", "-bor", "-not", "-f",
	"-eq", "-ne", "-gt", "-ge", "-lt", "-le", "-in", "-is", "-as",
	"..", "-", "+", "*", "/", "%", "!",
];
/** 只出现在操作数前的一元运算符；`-`/`+` 既可作一元也可作二元（上下文决定）。 */
const READONLY_TAIL_UNARY = new Set(["-not", "!", "-bnot", "-", "+"]);
/** 二元运算符；-replace/-split 与 -is/-isnot/-as 的操作数另判。 */
const READONLY_TAIL_BINARY = new Set([
	"-eq", "-ne", "-gt", "-ge", "-lt", "-le", "-like", "-notlike", "-match", "-notmatch",
	"-contains", "-notcontains", "-in", "-notin", "-join", "-and", "-or", "-xor",
	"-band", "-bor", "-bxor", "-shl", "-shr", "-f", "-is", "-isnot", "-as",
	"-replace", "-split", "+", "-", "*", "/", "%", "..",
]);
type ReadonlyTailToken =
	| { kind: "atom"; atom: "string" | "variable" | "number" | "group"; value: string }
	| { kind: "type"; value: string }
	| { kind: "operator"; value: string }
	| { kind: "comma"; value: "," };

/** 只读参数切分：按空白切，引号内的空白不切；引号字符保留在 token 里，
 * 供后续 `unquoteReadonlyToken` / 引号字符串判断使用。PowerShell 的 `''` 转义不特殊处理：
 * 它不会引入空白，token 边界仍正确。 */
function splitReadonlyArgs(body: string): string[] {
	const tokens: string[] = [];
	let current = "";
	let quote: '"' | "'" | undefined;
	for (const ch of body) {
		if (quote) {
			current += ch;
			if (ch === quote) quote = undefined;
		} else if (ch === '"' || ch === "'") {
			quote = ch;
			current += ch;
		} else if (/\s/.test(ch)) {
			if (current) { tokens.push(current); current = ""; }
		} else current += ch;
	}
	if (current) tokens.push(current);
	return tokens;
}

/** 单段判定：前置 & 只接字面量命令名；段首 `(...)` / `@(...)` 只放行白名单命令 +
 * 属性/索引/比较算术尾巴；普通命令的首 token 在表内 + git 子命令校验 + node/npm/tsc 的只读参数表 */
function readonlySegmentAllowed(segment: string): boolean {
	const trimmed = segment.trim();
	if (!trimmed) return true;
	// PowerShell 调用运算符：`& rg …` 可以；`& (Get-Content x)` / `& $cmd` 是执行求值结果，拒
	let body = trimmed;
	if (trimmed.startsWith("&")) {
		body = trimmed.slice(1).trimStart();
		if (!body) return false;
		const first = body[0];
		if (first === "(" || first === "$" || first === "@" || first === "{" || first === "[") return false;
	}
	// 段首子表达式：`(Get-Content x).Count` 放行；方法调用与参数位括号由
	// readonlyGroupAllowed / hasUnquotedEvalChar 分别拒
	if (body.startsWith("(")) {
		if (body !== trimmed) return false; // 带 & 的组表达式：& (expr) 是执行表达式结果
		return readonlyGroupAllowed(body);
	}
	if (body.startsWith("@(")) {
		if (body !== trimmed) return false; // & @(...) 同样是执行求值结果
		return readonlyGroupAllowed(body.slice(1)); // 去掉 @，按普通组判
	}
	// 普通命令：先取首 token 查表；不在表里直接拒，连 split/filter 都不做。
	// 剥首 token 的引导引号：`'Get-Content' x` 按去掉引号后的名字判。
	const firstSep = body.search(/\s/);
	const rawExe = (firstSep === -1 ? body : body.slice(0, firstSep)).replace(/^['"]+/g, "").replace(/['"]+$/g, "").toLowerCase();
	// 别名只对 PowerShell 成立：POSIX 上 `sort -o x` 归一成 sort-object 就会绕过 sort 自己的参数规则
	const exe = IS_WIN ? (READONLY_ALIASES.get(rawExe) ?? rawExe) : rawExe;
	// 白名单 = 挂了参数规则的名字 ∪ 已核过纯读的名字；两者都不是直接拒——没有「没写规则就默认放行」这种分支。
	const rule = READONLY_ARG_RULES.get(exe);
	if (!rule && !READONLY_PURE_COMMANDS.has(exe)) return false;
	// 参数位出现未加引号的 ( ) { } 一律拒（引号内的正则/路径不误伤）。
	if (hasUnquotedEvalChar(body)) return false;
	const tokens = splitReadonlyArgs(body);
	// 这五个 cmdlet 的 -Property / -GroupBy（以及位置参数）接受 scriptblock；变量/样条/类型转换
	// 可能把 scriptblock 传进去，只读模式一律拒。普通命令参数位的 hasUnquotedEvalChar 只看括号/花括号，
	// 挡不住 `Select-Object -Property $sb`；实测 Sort/Select/Measure -Property $sb、Format-* -GroupBy $sb 会执行脚本块。
	if (READONLY_SCRIPTBLOCK_CMDLETS.has(exe)) {
		for (const token of tokens.slice(1)) {
			if (/^["']/.test(token)) continue;
			if (/[$@]|scriptblock/i.test(token)) return false;
		}
	}
	return rule ? rule(tokens) : READONLY_PURE_COMMANDS.has(exe); // 没规则时，放行的理由只能是「已核过纯读」
}

/** 引号感知切段：`|` / `;` / `&&` / 单个 `&` / 换行 在引号外且括号深度 0 时切段；
 * 括号内的这些字符不切，交给 readonlyGroupAllowed 递归判。引号内的这些字符不切
 * （PowerShell 不会在引号内执行它们，`Select-String -Pattern "a|b"` 是带分支的检索正则，不是管道）。
 * 换行必须切：`Get-Content a\nRemove-Item x` 是两条语句，旧实现只看第一行，实测能删文件。
 * - 双引号：下一个 `"` 闭合；双引号里的反引号转义不用处理——反引号整条命令在 READONLY_REDIRECT
 *   （/>{1,2}|<|\$\(|`/）已被先行拒掉，走不到这里。
 * - 单引号：`''` 是转义单引号（PowerShell 语义），不闭合；`"` 在单引号串里是普通字符。
 * - 括号深度：`(` 加、`)` 减；深度为负或结束时不为 0 返回 null（保守拒）。
 * - 前置 `&`（段首调用运算符）保留，`& (Get-Content x)` 要能在段内识别并拒；
 *   中缀 `&` 是语句分隔（5.1）/ 后台运算符（pwsh 7），切段。
 * - 未闭合引号：返回 null，调用方整条拒（保守路径：未闭合之后不再切分任何运算符，不放过
 *   后面可能被漏掉的真实管道命令）。
 * 纯函数，不读 env、不读文件。
 */
export function splitReadonlySegments(command: string): string[] | null {
	const segments: string[] = [];
	let current = "";
	let quote: '"' | "'" | undefined;
	let depth = 0;
	for (let i = 0; i < command.length; i++) {
		const ch = command[i];
		if (quote === '"') {
			if (ch === '"') quote = undefined;
			current += ch;
		} else if (quote === "'") {
			if (ch === "'") {
				if (command[i + 1] === "'") {
					current += "''"; // 转义对：吞掉，引号保持打开
					i++;
				} else {
					quote = undefined;
					current += ch;
				}
			} else {
				current += ch;
			}
		} else if (ch === '"' || ch === "'") {
			quote = ch;
			current += ch;
		} else if (ch === "(") {
			depth++;
			current += ch;
		} else if (ch === ")") {
			depth--;
			if (depth < 0) return null; // 多余的右括号：保守拒
			current += ch;
		} else if (depth === 0 && (ch === ';' || ch === '|' || ch === '\n' || ch === '\r')) {
			segments.push(current);
			current = "";
		} else if (depth === 0 && ch === "&") {
			// 段首 `&` 是调用运算符，保留给 readonlySegmentAllowed 判「后面必须是字面量命令名」；
			// 中缀 `&` 是语句分隔（5.1）/ 后台运算符（pwsh 7），切段。
			if (current.trim() === "") {
				current += ch;
			} else {
				segments.push(current);
				current = "";
				if (command[i + 1] === "&") i++;
			}
		} else {
			current += ch;
		}
	}
	if (quote !== undefined || depth !== 0) return null; // 未闭合引号 / 括号不配对：保守拒
	segments.push(current);
	return segments;
}

/** 普通命令的参数位：引号外的 `(` / `)` / `{` / `}` 一律拒。段首子表达式不走这里。 */
function hasUnquotedEvalChar(command: string): boolean {
	let quote: '"' | "'" | undefined;
	for (let i = 0; i < command.length; i++) {
		const ch = command[i];
		if (quote === '"') {
			if (ch === '"') quote = undefined;
		} else if (quote === "'") {
			if (ch === "'") {
				if (command[i + 1] === "'") i++;
				else quote = undefined;
			}
		} else if (ch === '"' || ch === "'") {
			quote = ch;
		} else if (ch === "(" || ch === ")" || ch === "{" || ch === "}") {
			return true;
		}
	}
	return false;
}

/** 找与开头 `(` 配对的 `)`，引号感知、嵌套计数；找不到返回 -1 */
function findGroupClose(expression: string): number {
	let quote: '"' | "'" | undefined;
	let depth = 0;
	for (let i = 0; i < expression.length; i++) {
		const ch = expression[i];
		if (quote === '"') {
			if (ch === '"') quote = undefined;
		} else if (quote === "'") {
			if (ch === "'") {
				if (expression[i + 1] === "'") i++;
				else quote = undefined;
			}
		} else if (ch === '"' || ch === "'") {
			quote = ch;
		} else if (ch === "(") {
			depth++;
		} else if (ch === ")") {
			depth--;
			if (depth === 0) return i;
			if (depth < 0) return -1;
		}
	}
	return -1;
}

/** 纯方法白名单：只按方法名和参数个数判，不推断接收者类型；`Replace` 故意不在表里
 * （`FileInfo.Replace` 会改文件），`Delete`/`Remove`/`Add`/`Clear`/`Invoke`/`Call` 等有副作用的方法也不收。 */
const READONLY_PURE_METHODS: Record<string, readonly [number, number]> = {
	tostring: [0, 1],
	trim: [0, 0],
	trimstart: [0, 0],
	trimend: [0, 0],
	toupper: [0, 0],
	toupperinvariant: [0, 0],
	tolower: [0, 0],
	tolowerinvariant: [0, 0],
	contains: [1, 1],
	startswith: [1, 2],
	endswith: [1, 2],
	indexof: [1, 2],
	lastindexof: [1, 2],
	substring: [1, 2],
	padleft: [1, 2],
	padright: [1, 2],
	gettype: [0, 0],
};

/** 方法实参只收引号字符串、数字、带属性/索引的变量；不接括号组、scriptblock、方法调用、裸词。 */
function isSafeMethodArg(arg: string): boolean {
	return /^(?:"(?:[^"]|"")*"|'(?:[^']|'')*'|[+-]?(?:0x[0-9a-f]+|(?:\d+(?:\.\d+)?|\.\d+)(?:e[+-]?\d+)?(?:[kmgt]b)?)|\$[A-Za-z0-9_]+(?::[A-Za-z0-9_]+)?(?:(?:\.[A-Za-z_]\w*)|(?:\[-?\d+\]))*)$/i.test(arg);
}

/** 拆方法实参：引号感知地按逗号切；括号/花括号/分号/管道/`::`/反引号一律拒。 */
function parseMethodArgs(text: string): string[] | null {
	if (text.trim() === "") return [];
	const args: string[] = [];
	let start = 0;
	let quote: '"' | "'" | undefined;
	for (let i = 0; i < text.length; i++) {
		const ch = text[i];
		if (quote === '"') {
			if (ch === '"') {
				if (text[i + 1] === '"') i++;
				else quote = undefined;
			}
			continue;
		}
		if (quote === "'") {
			if (ch === "'") {
				if (text[i + 1] === "'") i++;
				else quote = undefined;
			}
			continue;
		}
		if (ch === '"' || ch === "'") {
			quote = ch;
			continue;
		}
		if (ch === ",") {
			args.push(text.slice(start, i).trim());
			start = i + 1;
			continue;
		}
		if (ch === "(" || ch === ")" || ch === "{" || ch === "}" || ch === ";" || ch === "|" || ch === "&" || ch === "`" || (ch === "$" && text[i + 1] === "(")) return null;
	}
	if (quote) return null;
	args.push(text.slice(start).trim());
	if (args.some((arg) => arg === "" || !isSafeMethodArg(arg))) return null;
	return args;
}

/** 从 start 起吃属性 `.Name`、索引 `[0]`、白名单方法 `.Trim()`；遇到其他字符返回链尾，
 * 非法方法/实参返回 null。调用方用它切出「组后缀链」或「变量/字面量原子」。 */
function readPostfixChain(text: string, start: number): number | null {
	let i = start;
	for (;;) {
		let j = i;
		while (j < text.length && /\s/.test(text[j])) j++;
		if (text[j] === ".") {
			if (text[j + 1] === ".") return i; // `..` 是范围运算符，不是属性链
			const name = /^[A-Za-z_]\w*/.exec(text.slice(j + 1))?.[0];
			if (!name) return null;
			let k = j + 1 + name.length;
			if (text[k] === "(") {
				const close = findGroupClose(text.slice(k));
				if (close < 0) return null;
				const spec = READONLY_PURE_METHODS[name.toLowerCase()];
				if (!spec) return null;
				const args = parseMethodArgs(text.slice(k + 1, k + close));
				if (args === null || args.length < spec[0] || args.length > spec[1]) return null;
				i = k + close + 1;
			} else {
				i = k;
			}
			continue;
		}
		if (text[j] === "[") {
			const index = /^-?\d+\]/.exec(text.slice(j + 1));
			if (!index) return null;
			i = j + 1 + index[0].length;
			continue;
		}
		return i;
	}
}

/** 段首子表达式的收窄语法：`( <安全的管道/命令> )` 后允许属性/索引/纯方法链，
 * 再往后允许比较/算术尾巴（`-gt 0`、`-eq 'x'`、`-eq (Get-Content b).Count`）。
 * 组内先按命令组判；不是命令组时按值表达式判（`(1)`、`($x)`、`(1 + 1)`）。
 * 第二个/第 N 个括号组由 replaceReadonlyGroupOperands 按同样规则递归校验。 */
function readonlyGroupAllowed(expression: string): boolean {
	const close = findGroupClose(expression);
	if (close < 0) return false;
	const suffix = expression.slice(close + 1);
	// 先吃掉属性/索引/纯方法链，剩下的必须是「操作符 + 值」尾巴
	const chainEnd = readPostfixChain(suffix, 0);
	if (chainEnd === null) return false;
	const tail = suffix.slice(chainEnd);
	if (!readonlyTailAllowed(tail)) return false;
	const inner = expression.slice(1, close);
	if (!inner.trim()) return false;
	const segments = splitReadonlySegments(inner);
	if (segments === null) return false;
	if (segments.every(readonlySegmentAllowed)) return true;
	return readonlyValueExpressionAllowed(inner);
}

/** 把尾巴里的第二个/第 N 个括号组（含属性/索引链）换成内部占位符，交给 tokenizeReadonlyTail /
 * parseReadonlyTail 判外层运算符；每个组用 readonlyGroupAllowed 递归校验（组内命令、后缀方法调用、写命令都拦）。
 * 引号内的括号不碰；未闭合引号/括号返回 null。 */
function replaceReadonlyGroupOperands(tail: string): string | null {
	let out = "";
	let i = 0;
	while (i < tail.length) {
		const ch = tail[i];
		if (ch === '"' || ch === "'") {
			const quote = ch;
			let j = i + 1;
			let closed = false;
			while (j < tail.length) {
				if (tail[j] === quote) {
					if (tail[j + 1] === quote) {
						j += 2;
						continue;
					}
					j++;
					closed = true;
					break;
				}
				j++;
			}
			if (!closed) return null;
			// 字符串后面可能接 .Trim() 等纯方法；把方法括号一起吃掉，别当成组
			const end = readPostfixChain(tail, j);
			if (end === null) return null;
			out += tail.slice(i, end);
			i = end;
			continue;
		}
		if (ch === "(" || (ch === "@" && tail[i + 1] === "(")) {
			const parenStart = ch === "(" ? i : i + 1;
			const closeRel = findGroupClose(tail.slice(parenStart));
			if (closeRel < 0) return null;
			const close = parenStart + closeRel;
			let j = close + 1;
			// 组后缀的属性/索引/纯方法链；`.Delete()` 这类不在白名单的方法在 readPostfixChain 里就拒
			const chainEnd = readPostfixChain(tail, j);
			if (chainEnd === null) return null;
			j = chainEnd;
			const groupText = tail.slice(i, j);
			const groupExpr = ch === "@" ? groupText.slice(1) : groupText;
			if (!readonlyGroupAllowed(groupExpr)) return null;
			out += ` ${READONLY_GROUP_TOKEN} `;
			i = j;
			continue;
		}
		// 变量/数字原子连同属性、索引、纯方法一起跳过；方法括号不能被当成组
		const rest = tail.slice(i);
		const variable = /^\$[A-Za-z0-9_]+(?::[A-Za-z0-9_]+)?/.exec(rest);
		if (variable) {
			const end = readPostfixChain(rest, variable[0].length);
			if (end === null) return null;
			out += rest.slice(0, end);
			i += end;
			continue;
		}
		const number = /^(?:0x[0-9a-f]+|(?:\d+(?:\.\d+)?|\.\d+)(?:e[+-]?\d+)?(?:[kmgt]b)?)/i.exec(rest);
		if (number) {
			const end = readPostfixChain(rest, number[0].length);
			if (end === null) return null;
			out += rest.slice(0, end);
			i += end;
			continue;
		}
		out += ch;
		i++;
	}
	return out;
}

/** 把尾巴切成运算符/原子/类型/逗号；裸词、方法调用、`::`、cast 都没有对应 token，直接返回 null。
 * 数字不带正负号：`-1` 切成 `-` + `1`，让一元/二元由上下文决定。 */
function tokenizeReadonlyTail(tail: string): ReadonlyTailToken[] | null {
	const tokens: ReadonlyTailToken[] = [];
	let i = 0;
	while (i < tail.length) {
		const ch = tail[i];
		if (!ch) return null;
		if (/\s/.test(ch)) {
			i++;
			continue;
		}
		if (ch === '"' || ch === "'") {
			const quote = ch;
			let j = i + 1;
			let closed = false;
			while (j < tail.length) {
				if (tail[j] === quote) {
					if (tail[j + 1] === quote) {
						j += 2;
						continue;
					}
					j++;
					closed = true;
					break;
				}
				j++;
			}
			if (!closed) return null;
			const end = readPostfixChain(tail, j);
			if (end === null) return null;
			tokens.push({ kind: "atom", atom: "string", value: tail.slice(i, end) });
			i = end;
			continue;
		}
		const rest = tail.slice(i);
		// 变量名最多一个作用域冒号（$env:FOO / $script:x）；`::` 静态成员不属于变量，留给后面报错
		const base = /^\$[A-Za-z0-9_]+(?::[A-Za-z0-9_]+)?/.exec(rest);
		if (base) {
			const end = readPostfixChain(rest, base[0].length);
			if (end === null) return null;
			tokens.push({ kind: "atom", atom: "variable", value: rest.slice(0, end) });
			i += end;
			continue;
		}
		// 无符号数字：负号由一元 `-` 处理；指数里的符号仍属于数字（1e-3）
		const number = /^(?:0x[0-9a-f]+|(?:\d+(?:\.\d+)?|\.\d+)(?:e[+-]?\d+)?(?:[kmgt]b)?)/i.exec(rest);
		if (number) {
			const end = readPostfixChain(rest, number[0].length);
			if (end === null) return null;
			tokens.push({ kind: "atom", atom: "number", value: rest.slice(0, end) });
			i += end;
			continue;
		}
		// 类型字面量只在 -is/-isnot/-as 右侧接受；`[IO.File]::x` 的 :: 后面没有 token
		const type = /^\[[A-Za-z_][\w.]*(?:\[\])?\]/.exec(rest);
		if (type) {
			tokens.push({ kind: "type", value: type[0] });
			i += type[0].length;
			continue;
		}
		if (rest.startsWith(READONLY_GROUP_TOKEN)) {
			tokens.push({ kind: "atom", atom: "group", value: READONLY_GROUP_TOKEN });
			i += READONLY_GROUP_TOKEN.length;
			continue;
		}
		const lower = rest.toLowerCase();
		const op = READONLY_TAIL_OPERATORS.find((candidate) => lower.startsWith(candidate));
		if (op) {
			tokens.push({ kind: "operator", value: op });
			i += op.length;
			continue;
		}
		if (ch === ",") {
			tokens.push({ kind: "comma", value: "," });
			i++;
			continue;
		}
		return null;
	}
	return tokens;
}

/** 尾巴语法：`二元运算符 表达式` 重复；表达式 = 一元前缀* + 原子。
 * -replace/-split 后只吃字面量（逗号后也必须是字面量）；-is/-isnot/-as 后只吃类型字面量。 */
function parseReadonlyTail(tokens: ReadonlyTailToken[]): boolean {
	let i = 0;
	const isLiteral = (token: ReadonlyTailToken | undefined): boolean => {
		if (!token || token.kind !== "atom") return false;
		return token.atom === "string" || token.atom === "number";
	};
	const parseExpression = (): boolean => {
		while (i < tokens.length) {
			const token = tokens[i];
			if (!token || token.kind !== "operator" || !READONLY_TAIL_UNARY.has(token.value)) break;
			i++;
		}
		const token = tokens[i];
		if (!token || token.kind !== "atom") return false;
		i++;
		return true;
	};
	while (i < tokens.length) {
		const token = tokens[i];
		if (!token) return false;
		if (token.kind === "comma") {
			i++;
			if (!parseExpression()) return false;
			continue;
		}
		if (token.kind !== "operator" || !READONLY_TAIL_BINARY.has(token.value)) return false;
		const op = token.value;
		i++;
		if (op === "-replace" || op === "-split") {
			if (!isLiteral(tokens[i])) return false;
			i++;
			while (i < tokens.length && tokens[i]?.kind === "comma") {
				i++;
				if (!isLiteral(tokens[i])) return false;
				i++;
			}
			continue;
		}
		if (op === "-is" || op === "-isnot" || op === "-as") {
			if (tokens[i]?.kind !== "type") return false;
			i++;
			continue;
		}
		if (!parseExpression()) return false;
	}
	return true;
}

/** 组后尾巴：空串（只有属性/索引）或「二元运算符 + 表达式」序列；第二个/第 N 个括号组先递归校验并换成
 * 占位符；不接方法调用、赋值、命令调用 */
function readonlyTailAllowed(tail: string): boolean {
	if (tail.trim() === "") return true;
	const withGroups = replaceReadonlyGroupOperands(tail);
	if (withGroups === null) return false;
	const tokens = tokenizeReadonlyTail(withGroups);
	return tokens !== null && parseReadonlyTail(tokens);
}

/** 值组：`(1)`、`($x)`、`(1 + 1)`。复用组后尾巴语法，用 `-eq` 把整段当右操作数；
 * 命令组仍走 readonlySegmentAllowed，两条路都失败才拒。 */
function readonlyValueExpressionAllowed(inner: string): boolean {
	return readonlyTailAllowed("-eq " + inner);
}

/** D4：重定向 / 命令替换 / 内联执行——“一条只读命令顺手写出一个文件”的经典口子。
 * 引号内不算：`rg '=>' src/`、`grep 'List<T>' src`、`find . -name 'a<b'` 都是普通模式（bash 与 PowerShell
 * 都把引号里的 `>` / `<` 当字面量）；双引号里只有 `$(…)` 与反引号会展开（PowerShell 的反引号是转义符，保守仍拒）。 */
function hasReadonlyShellSyntax(command: string): boolean {
	let quote: '"' | "'" | undefined;
	for (let i = 0; i < command.length; i++) {
		const ch = command[i];
		if (ch === "`") return true; // 两个 shell 的只读命令都不需要反引号
		if (ch === '"' || ch === "'") {
			if (quote === ch) quote = undefined;
			else if (quote === undefined) quote = ch;
			continue;
		}
		if (quote === "'") continue; // 单引号里全是字面量
		if (ch === "$" && command[i + 1] === "(") return true; // 双引号里也会展开
		if (quote === undefined && (ch === ">" || ch === "<")) return true;
	}
	return false;
}

/** 只读模式命令判定：引号外的重定向/命令替换/反引号即拒；引号外（括号深度 0）按 | && ; & 换行
 * 切段逐段判白名单（splitReadonlySegments）。段首子表达式只放行「白名单命令 + 属性/索引」，
 * 方法调用/参数位括号/脚本块一律拒。引号未闭合或括号不配对整条拒（保守）。
 * 纯函数，不读 env、不读文件 */
export function checkReadonlyCommand(command: string): { ok: true } | { ok: false; reason: string } {
	if (hasReadonlyShellSyntax(command)) return { ok: false, reason: SANDBOX_READONLY_SHELL_TEXT };
	const segments = splitReadonlySegments(command);
	if (segments === null) return { ok: false, reason: SANDBOX_READONLY_SHELL_TEXT };
	for (const segment of segments) {
		if (!readonlySegmentAllowed(segment)) return { ok: false, reason: SANDBOX_READONLY_SHELL_TEXT };
	}
	return { ok: true };
}

function writeAudit(taskDir: string | undefined, verdict: "ALLOW" | "BLOCK", tool: string, detail: string): void {
	if (!taskDir) return;
	try {
		mkdirSync(taskDir, { recursive: true });
		appendFileSync(join(taskDir, process.env.SUBAGENT_PRIVATE_STATE === "1" ? "scratch/paths.log" : "paths.log"), `${new Date().toISOString()}\t${verdict}\t${tool}\t${detail.replace(/\s+/g, " ")}\n`, "utf8");
	} catch {
		/* 审计失败不影响任务 */
	}
}

const pathOf = (input: unknown): string | undefined => {
	if (!input || typeof input !== "object") return undefined;
	const record = input as Record<string, unknown>;
	// `target` 是 office__* 的键名（它有意不叫 path：pi-lens 会把带 path 的外来写工具学成 mutation）。
	const value = record.path ?? record.file_path ?? record.filePath ?? record.dir ?? record.target;
	return value === undefined ? undefined : String(value);
};

/** 一次工具调用的读写模式：office__* 看 `op`，其余按工具名。 */
const pathModeOf = (toolName: string, input: unknown): "read" | "write" => {
	if (WRITE_TOOLS.has(toolName)) return "write";
	if (!OP_WRITE_TOOLS.has(toolName)) return "read";
	const record = (input && typeof input === "object" ? input : {}) as Record<string, unknown>;
	return WRITE_OPS.has(String(record.op ?? "")) ? "write" : "read";
};

/** 要过闸的路径清单：主目标按 op 的读写模式；office__* 的 `out_dir` 恒按写（render 往那里写 PNG）。 */
const pathChecks = (toolName: string, input: unknown): Array<{ raw: string; mode: "read" | "write" }> => {
	const checks: Array<{ raw: string; mode: "read" | "write" }> = [];
	const raw = pathOf(input);
	if (raw !== undefined) checks.push({ raw, mode: pathModeOf(toolName, input) });
	if (OP_WRITE_TOOLS.has(toolName)) {
		const record = (input && typeof input === "object" ? input : {}) as Record<string, unknown>;
		const outDir = record.out_dir;
		if (typeof outDir === "string" && outDir.trim()) checks.push({ raw: outDir, mode: "write" });
	}
	return checks;
};

const commandOf = (input: unknown): string | undefined => {
	if (!input || typeof input !== "object") return undefined;
	const record = input as Record<string, unknown>;
	const value = record.command ?? record.cmd ?? record.script;
	return typeof value === "string" ? value : undefined;
};

export default function (pi: { on: (name: string, fn: (event: any, ctx: any) => unknown) => void }) {
	const roots = allowedRoots();
	const taskDir = process.env.SUBAGENT_TASK_DIR;
	// PLAN §4.2：父侧在 spawn 处显式写 SUBAGENT_SHELL（继承的 SUBAGENT_ 键会被过滤）；缺省/其它值一律按 write
	const readonlyShell = process.env.SUBAGENT_SHELL === "readonly";
	// 相对路径要相对 **worktree** 解析：ctx.cwd 在子会话里可能是主仓库，拿它当基准会把 `probe/f.txt` 解析到仓根
	const sandboxCwd = process.env.SUBAGENT_WORKTREE ?? "";

	pi.on("tool_call", (event, ctx) => {
		const toolName = String(event?.toolName ?? "?");
		const input = event?.input;
		// Runtime state belongs to Pi. A model-driven write/edit/render from a reader
		// is refused even when its destination happens to be in that state directory.
		if (readonlyShell && PATH_TOOLS.has(toolName) && pathChecks(toolName, input).some((p) => p.mode === "write")) {
			writeAudit(taskDir, "BLOCK", toolName, "readonly");
			return { block: true, reason: SANDBOX_READONLY_SHELL_TEXT };
		}
		if (roots.list.length === 0) {
			if (readonlyShell) {
				// 第二个洞：没有 SUBAGENT_TASK_DIR 派生的 reviewer 允许根为空，连要评审的 diff 都读不到——
				// 读类工具（read/ls/grep/find）放行并记一条 ALLOW；写类（write/edit）与命令工具仍一律拒（PLAN §4.5：缺根 ≠ 沙箱失活）
				if (PATH_TOOLS.has(toolName) && pathModeOf(toolName, input) === "read") {
					writeAudit(taskDir, "ALLOW", toolName, "no allowed roots in env (read-only agent, read-class tool)");
					return;
				}
				writeAudit(taskDir, "BLOCK", toolName, "no allowed roots in env (read-only agent)");
				return { block: true, reason: SANDBOX_READONLY_SHELL_TEXT };
			}
			writeAudit(taskDir, "ALLOW", toolName, "no allowed roots in env (sandbox inert)");
			return;
		}

		if (PATH_TOOLS.has(toolName)) {
			const checks = pathChecks(toolName, input);
			if (checks.length === 0) return;
			// 写类按 write 模式判，读类按 read 模式全局放开；office__* 各工具都两种模式，逐条路径分别判
			for (const { raw, mode } of checks) {
				const forbidden = forbiddenPath(raw, mode, roots);
				if (forbidden) {
					writeAudit(taskDir, "BLOCK", toolName, raw);
					return { block: true, reason: forbidden };
				}
				const result = checkPath(raw, sandboxCwd || ctx.cwd, roots, mode);
				writeAudit(taskDir, result.ok ? "ALLOW" : "BLOCK", toolName, result.ok && mode === "read" ? `read-global: ${raw}` : raw);
				if (!result.ok) {
					return {
						block: true,
						reason: sandboxOutsideRootsText(raw, roots.display),
					};
				}
			}
			return;
		}

		if (COMMAND_TOOLS.has(toolName)) {
			const command = commandOf(input);
			if (!command) return;
			if (readonlyShell) {
				// PLAN §4.3：只读白名单前置闸门；block 时审计 readonly:<被拒段首 token>，便于事后查“到底拒在哪段”
				// （多段管道时取真正被拒那段的首 token——`Get-Content x | Where-Object …` 拒的是 where-object，
				// 旧写法记全命令首 token 会记成 readonly:get-content，误导排查；重定向/未闭合引号整条拒时退回命令首 token）
				const readonlyVerdict = checkReadonlyCommand(command);
				if (!readonlyVerdict.ok) {
					const rejectedSegment = splitReadonlySegments(command)?.find((s) => !readonlySegmentAllowed(s));
					const firstToken = ((rejectedSegment ?? command).trim().split(/\s+/)[0] ?? "").toLowerCase();
					writeAudit(taskDir, "BLOCK", toolName, `readonly:${firstToken}`);
					return { block: true, reason: readonlyVerdict.reason };
				}
				// 白名单通过仍走下面的现有路径检查：只读模式按 read 模式放行（纯读绝对路径可访问，写路径由白名单拦），
				// worker 模式保持 write 路径语义（越界照拦）
			}
			// readonly 模式额外跳过 git 写类子命令拦截：白名单已把写类 git 子命令（`branch -d` / `tag v1.0.0`）拒掉，
			// 若再跑一遍，`git branch -a --list` 这类已放行查询会被旧文案误拦（实测 1-cf4f paths.log）；
			// worker 模式（无 SUBAGENT_SHELL）不传 opts，拦截保持原样生效
			const cmdMode: "read" | "write" = readonlyShell ? "read" : "write";
			const verdict = checkCommand(
				command,
				sandboxCwd || ctx.cwd,
				roots,
				cmdMode,
				process.env,
				readonlyShell ? { gitWrite: false } : undefined,
			);
			writeAudit(taskDir, verdict.ok ? "ALLOW" : "BLOCK", toolName, command.slice(0, 400));
			if (!verdict.ok) return { block: true, reason: verdict.reason };
			return;
		}
	});
}
