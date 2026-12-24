/**
 * host.ts — 宿主类型再出口：各扩展从这里导入 Pi 的类型，不再直接 import 宿主包。
 *
 * 为什么集中：pi 升级时类型名/签名一变，改动只落在这一处，tsc 立刻指出受影响的包；
 * 想查「我们依赖了宿主哪些东西」，读这一个文件就够。
 *
 * 类型部分只有 `import type`：×除后不产生运行时依赖边。运行时归一函数只有一个例外——
 * `componentPrototype()`，它必须运行时读寢主包（见下）。
 * 其余归一函数（notify/repaint/sessionFile）等到第一个消费方搬进来时才加，不预先写。
 *
 * 当前对齐：@earendil-works/pi-coding-agent 1.11.0（pi-clean/releases/1.11.0）。
 * 升级检查单：先 `node local/scripts/host-api.mjs <旧版本> <新版本>` 看成员级增删改（标了「本仓在用」的逐条复核），
 * 再读安装目录 docs/extensions.md 的「扩展 API」「事件」两节，对照 types.d.ts 的 ExtensionAPI 与 ExtensionContext，
 * 改下面的再出口名与上面「当前对齐」的版本号（`local/test/host-api.test.ts` 会钉住版本号，忘了改就红）。
 */

export type {
	AgentToolResult,
	AgentToolUpdateCallback,
	ExtensionAPI,
	ExtensionContext,
	ExtensionToolContext,
	ExtensionUIContext,
	Theme,
	ToolDefinition,
	ToolInfo,
	ToolLoadout,
	ToolLoadoutChanges,
	ToolNamespace,
} from "@earendil-works/pi-coding-agent";

/** 本文件内部只用到这一个：`repaint` 的 ui 参数类型。 */
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

/**
 * Pi 的 `AssistantMessageComponent` 原型（thinking-fold 用它装渲染补丁）。
 *
 * 本文件唯一的**运行时** import：组件类没走扩展 API，只能从寢主包根取；包根不再导出时抛错，
 * 让调用方看到「Pi 内部结构已变更」而不是静默不装补丁。
 */
export async function componentPrototype(): Promise<object> {
	const sdk = (await import("@earendil-works/pi-coding-agent")) as {
		AssistantMessageComponent?: { prototype: object };
	};
	const component = sdk.AssistantMessageComponent;
	if (component === undefined) throw new Error("SDK 未导出 AssistantMessageComponent");
	return component.prototype;
}

/** Pi 的通知等级（`ExtensionUIContext.notify` 的第二参）。 */
export type NotifyLevel = "info" | "warning" | "error";

/**
 * 扩展 ui 对象上「不是每个宿主都有」的几项能力。集中一处放寛，而不是每个调用点各自强转。
 */
type UiExtras = {
	notify?: (message: string, level?: NotifyLevel) => void;
	setStatus?: (key: string, text?: string) => void;
	requestRender?: () => void;
};

/** 同一个对象的孪生视图：强转后 `this` 仍绑在 ui 上（它们都是对象字面量上的方法）。 */
const uiExtras = (ui: ExtensionContext["ui"] | undefined): UiExtras | undefined =>
	ui as unknown as UiExtras | undefined;

/**
 * 发一条通知；返回是否真的发出去了。
 *
 * 为什么不在调用点写 `ctx.ui.notify(...)`：headless（rpc/print/子进程）宿主给的是 `noOpUIContext`
 * 或根本没有 ui，裸调会抛；每个调用点各套一层 try/catch 谁也说不清在防什么。统一成“发不出去就算了”——
 * 通知丢一条不该影响体检、折叠这些正事。
 */
export function notify(ui: ExtensionContext["ui"] | undefined, message: string, level?: NotifyLevel): boolean {
	const extras = uiExtras(ui);
	if (typeof extras?.notify !== "function") return false;
	try {
		extras.notify(message, level);
		return true;
	} catch {
		return false; // 会话已关闭/被替换：ui 还在，但写进去就抛
	}
}

/**
 * 写（或清）一条常驻状态；返回是否真的写进去了。
 *
 * 与 `notify` 同理，Headless 下落成 false 而不是抛——很多调用点要靠这个布尔值维护
 * “本进程留没留过状态位”，旧写法是 try 成功后再置 true，语义一样但多一层缩进。
 */
export function setStatus(
	ui: ExtensionContext["ui"] | undefined,
	key: string,
	text?: string,
): boolean {
	const extras = uiExtras(ui);
	if (typeof extras?.setStatus !== "function") return false;
	try {
		extras.setStatus(key, text);
		return true;
	} catch {
		return false;
	}
}

/**
 * 让 TUI 立即重绘当前帧。
 *
 * 首选 `ui.requestRender()`；不支持时回退到清掉一个不存在的扩展状态位 `setStatus(key, undefined)`——
 * 依据 pi-tui dist/modes/interactive/interactive-mode.js:1774：setExtensionStatus 末尾会调 requestRender，
 * 清不存在的 key 不留可见痕迹，副作用只有刷帧。
 * 注意给扩展用的 ui 对象上叫 `setStatus`（dist/core/extensions/types.d.ts:84），
 * `setExtensionStatus` 是 InteractiveMode 的内部方法，在 ui 上调不到（曾误写成它导致回退静默失效）。
 * 部分运行时的 `ExtensionUIContext` 类型未声明 requestRender，所以这里集中一处对 ui 的强转。
 * 只在该帧真可能变了之后调（折叠切换/定稿/命令改配置/秒级 tick），不用它替代秒级 reflow。
 */
export function repaint(ui: ExtensionContext["ui"] | undefined, key: string): void {
	const extras = uiExtras(ui);
	if (typeof extras?.requestRender === "function") {
		extras.requestRender();
		return;
	}
	// 回退通道走 setStatus：它自带 try/catch，headless 下静默落空而不是把切换键弄崩。
	setStatus(ui, key, undefined);
}

/**
 * 当前会话文件路径（subagent 用它算产物根目录）。
 *
 * `sessionManager.getSessionFile` 在旧宿主/无会话（`--no-session`）下可能缺失或抛错，
 * 一律当"没有会话文件"，不要让取不到路径打断工具调用。
 */
export function sessionFileOf(ctx: ExtensionContext): string | null {
	try {
		const file = (ctx.sessionManager as { getSessionFile?: () => string | null } | undefined)?.getSessionFile?.();
		return typeof file === "string" && file.length > 0 ? file : null;
	} catch {
		return null;
	}
}
