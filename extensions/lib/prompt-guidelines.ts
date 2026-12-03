/**
 * prompt-guidelines.ts — 全局提示词规则的共享注册点。
 *
 * pi 的全局规则面是 `BuildSystemPromptOptions.promptGuidelines`（pi 的
 * dist/core/system-prompt.d.ts:22）。它的基础值恒为空：agent-session 构造基础选项时
 * 不传这个键，所以唯一的写入口是 `before_agent_start` 处理器里的
 * `event.systemPromptOptions.promptGuidelines`（可变 string[]）。
 *
 * 每个扩展各自调用 registerPromptGuidelines() 追加自己的规则，互不知道对方存在；
 * 追加是叠加语义，不会互相覆盖。**不要**改用 prompt-diet 的 set/replace —— 那是替换
 * 语义，会抹掉别人已经 push 的内容。
 *
 * 注册表挂在 globalThis 上，**不能**放模块作用域。
 *
 * pi 的扩展加载器（dist/core/extensions/loader.js:481
 * `createJitiImpl(import.meta.url, { moduleCache: false, ... })`）给每个扩展一份独立的
 * 模块图，同一个 lib 文件在两个扩展里就是两个实例——模块级变量不共享。globalThis 是
 * 进程级的，prompt-diet 才能看见别的包注册了什么。
 */

export type PromptGuidelineSource = {
	/** 注册方名字，用于汇总展示。 */
	source: string;
	/** 该方注册的规则原文，按注册顺序。 */
	lines: readonly string[];
};

type Registry = Map<string, readonly string[]>;

const REGISTRY_KEY = Symbol.for("pi-manager.prompt-guidelines");
const INSTANCES_KEY = Symbol.for("pi-manager.prompt-guidelines.instances");
const OPTIONS_KEY = Symbol.for("pi-manager.prompt-guidelines.options");
const holder = globalThis as unknown as Record<symbol, unknown>;

// The no-argument export remains a catalogue for older consumers. Runtime
// injection and diagnostics use separate weak indexes.
const catalogue = (holder[REGISTRY_KEY] ??= new Map()) as Registry;
const instances = (holder[INSTANCES_KEY] ??= new WeakMap()) as WeakMap<object, Registry>;
const optionsSources = (holder[OPTIONS_KEY] ??= new WeakMap()) as WeakMap<object, Registry>;

/** Registered catalogue, or the sources applied to one specific prompt. */
export function registeredPromptGuidelines(options?: object): PromptGuidelineSource[] {
	const sources = options ? optionsSources.get(options) : catalogue;
	return Array.from(sources ?? [], ([source, lines]) => ({ source, lines }));
}

type GuidelineEvent = { systemPromptOptions?: { promptGuidelines?: string[] } };

/** Attach one handler per source and ExtensionAPI instance, with stable order. */
export function registerPromptGuidelines(
	pi: { on(event: "before_agent_start", handler: (event: GuidelineEvent) => void): unknown },
	source: string,
	lines: readonly string[],
): void {
	let local = instances.get(pi);
	if (!local) {
		local = new Map();
		instances.set(pi, local);
	}
	const attached = local.has(source);
	const registered = [...lines];
	local.set(source, registered);
	catalogue.set(source, registered);
	if (attached) return;
	pi.on("before_agent_start", (event) => {
		const options = event.systemPromptOptions;
		const target = options?.promptGuidelines;
		if (!options || !Array.isArray(target)) return;
		const current = local.get(source) ?? [];
		for (const line of current) {
			if (!target.includes(line)) target.push(line);
		}
		let sources = optionsSources.get(options);
		if (!sources) {
			sources = new Map();
			optionsSources.set(options, sources);
		}
		sources.set(source, current);
	});
}
