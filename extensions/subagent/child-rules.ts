/**
 * child-rules.ts — 给子会话补回 `<rules>` 段。
 *
 * 起因（实测，不是推测）：pi 的 `buildRules()` 只在「默认系统提示词」分支里调用
 * （`dist/core/system-prompt.js:87`，`if (customPrompt) … else …` 的 else 内）。子进程永远带
 * `--system-prompt <agent md 正文>`（`agents.ts:613`），于是整段 else 被跳过：
 * `<tools>`、`<rules>`、`<docs>` 三段都不生成。结果是**两种规则一起丢**：
 *   - 工具级 `promptGuidelines`（`report` / `ask_parent` / `powershell` / `read` …）
 *   - 扩展级 `registerPromptGuidelines` 注册的行（`todo` 的行为规范、`skill-latch` 的提示）
 *
 * 补法：在子进程自己的 `before_agent_start` 里按**本会话真实声明的工具**算一遍，写进
 * `systemPromptOptions.sections.rules`。选 `sections` 而不是 `promptGuidelines`，因为
 * `sections` 的渲染在 `if (customPrompt)` 之外（`system-prompt.js:128-139`），自定义提示词的
 * 会话照样生成；`promptGuidelines` 那条路仍然要经过 `buildRules()`，等于没修。
 *
 * 为什么在子进程里算而不是在父进程里拼好传下来：扩展级规则是**运行时**由各扩展自己注册的，
 * 父进程只知道自己传了哪些 `-e`，不知道那些扩展会注册什么文本。只有子进程手里的
 * `systemPromptOptions` 是完整的（`toolGuidelines` 含宿主内建工具），按它算才不会漏、也不会把父会话的
 * 主控规则带进来——`selectedTools` 就是本会话声明的工具，父会话的 `subagent`/`compress` 那些不在里面。
 *
 * 扩展级那半要额外读一次注册表：`before_agent_start` 处理器按**扩展加载顺序**跑，本扩展是父侧
 * `-e` 列表里最后追加的，但 md 声明的扩展仍可能排在它后面（实测：先加载 child、后加载 todo 时，
 * 事件里的 `promptGuidelines` 还是空的，`todo` 那条要等它的处理器跑才 push 进来）。
 * 注册表在 **模块加载时**就写好了（`registerPromptGuidelines` 一调就进 catalogue），而所有 `-e`
 * 扩展的模块体在运行开始前都跑完了，所以读注册表与处理器顺序无关。
 */

import { registeredPromptGuidelines } from "../lib/prompt-guidelines.ts";

export type ChildRuleOptions = {
	/** 非空即表示本会话走的是自定义系统提示词（子进程恒为真）。 */
	customPrompt?: string;
	/** 本会话实际声明的工具名，顺序即 `<rules>` 里的顺序。 */
	selectedTools?: readonly string[];
	/** 工具名 → 该工具的 `promptGuidelines`。 */
	toolGuidelines?: Record<string, readonly string[]>;
	/** 扩展级 `registerPromptGuidelines` 已注册的行。 */
	promptGuidelines?: readonly string[];
	/** 别的扩展写过的自定义段，必须原样保留。 */
	sections?: Record<string, string>;
};

/** 子代理正文不写工具路由（保持通用）；按本会话实际声明的工具补效果事实，工具缺失时自动消失。 */
const CAPABILITY_GUIDELINES: ReadonlyArray<{ tool: string; line: string }> = [
	{ tool: "codemode", line: "`codemode` calls run in parallel; a throw costs only that call's result." },
];

/** 按 selectedTools 过滤出的能力说明行。 */
export function capabilityGuidelines(selectedTools: readonly string[] | undefined): string[] {
	const present = new Set(selectedTools ?? []);
	return CAPABILITY_GUIDELINES.filter(({ tool }) => present.has(tool)).map(({ line }) => line);
}

/**
 * 收集本会话应出现的规则行：先按 `selectedTools` 的顺序取工具级规则，再收扩展级规则
 * （事件里已有的在前，注册表揭底的后上）。
 *
 * 去重是**逐字**的（`trim()` 后比较，先到先得），与 pi 的 `buildRules()` 同语义——
 * 同一个 lib 文件被两个扩展各加载一份时，同一行会出现两次，不去重就是重复计费。
 */
export function collectRules(
	options: ChildRuleOptions,
	extraGuidelines: readonly string[] = [],
): string[] {
	const seen = new Set<string>();
	const out: string[] = [];
	const add = (line: unknown): void => {
		const text = String(line ?? "").trim();
		if (text.length === 0 || seen.has(text)) return;
		seen.add(text);
		out.push(text);
	};
	for (const name of options.selectedTools ?? []) {
		for (const line of options.toolGuidelines?.[name] ?? []) add(line);
	};
	for (const line of capabilityGuidelines(options.selectedTools)) add(line);
	for (const line of options.promptGuidelines ?? []) add(line);
	for (const line of extraGuidelines) add(line);
	return out;
}

/** 规则行 → `<rules>` 段的正文（每行一个 `- ` 前缀，与 pi 自建的那段同格式）。 */
export function renderRulesSection(lines: readonly string[]): string {
	return lines.map((line) => `- ${line}`).join("\n");
}

/**
 * 把 `<rules>` 写进 `systemPromptOptions.sections`。返回写入了多少行（0 = 没写）。
 *
 * 只在 `customPrompt` 非空时动手：默认系统提示词分支里 pi 自己会建这一段，此时再写会把
 * 它算出来的内容（含两条内置规则）换成 ours，属于倒退。
 */
export function applyChildRules(options: ChildRuleOptions | undefined, extraGuidelines: readonly string[] = []): number {
	if (!options || !options.customPrompt || options.customPrompt.trim().length === 0) return 0;
	const lines = collectRules(options, extraGuidelines);
	if (lines.length === 0) return 0;
	options.sections = { ...(options.sections ?? {}), rules: renderRulesSection(lines) };
	return lines.length;
}

type BeforeAgentStartEvent = { systemPromptOptions?: ChildRuleOptions };

/** 注册表里已注册的全部扩展级规则（与处理器顺序无关，模块加载时就写好了）。 */
export function registeredRuleLines(): string[] {
	return registeredPromptGuidelines().flatMap(({ lines }) => [...lines]);
}

/** 挂到子进程扩展上；没有 `on`（单测的假 pi）就静默跳过。 */
export function installChildRules(pi: {
	on?(event: string, handler: (event: BeforeAgentStartEvent) => unknown): unknown;
}): void {
	if (!pi.on) return;
	pi.on("before_agent_start", (event) => {
		applyChildRules(event?.systemPromptOptions, registeredRuleLines());
	});
}
