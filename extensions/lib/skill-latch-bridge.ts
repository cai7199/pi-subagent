/**
 * skill-latch ↔ context-manager 的本地扩展联动桥。
 *
 * 两个方向：
 * 1. skill-latch → context-manager：skill-latch 钉住读进来的 SKILL.md 正文后，推荐候选不应把
 *    正文一起折走；但 skill-latch 运行在 `context_with_system`（晚于 context-manager 的
 *    `context`），当前请求还没算出边界。所以它发布一个定位函数，context-manager 生成推荐前
 *    传入当前可见消息，拿到技能正文下标作为「推荐候选的临时屏障」（只影响建议，不改校验）。
 * 2. context-manager → skill-latch：context-manager 启用后发布存在标记；skill-latch 发现它存在时，
 *    边界提示行只在当前请求带 context-manager nudge 时附加（没有 context-manager 时保持每轮
 *    常驻，供旧 ACP/其他方案兜底）。同时这里提供 nudge 标签识别，避免两边各写一份字面量。
 *
 * 宿主 jiti 为每个扩展分配独立模块图，状态必须挂 `globalThis` + `Symbol.for`。
 */
export interface SkillLatchProtectionProvider {
	/**
	 * 在当前消息数组中返回被钉住的技能正文（SKILL.md 的 read 结果）下标。
	 * 返回空数组表示当前没有可定位的正文；调用方只应把下标用于推荐候选避让。
	 */
	latchedBodyIndexes(messages: readonly unknown[]): readonly number[];
}

const KEY = Symbol.for("pi.skill-latch.protection/v1");

interface Holder {
	[KEY]?: SkillLatchProtectionProvider;
}

const holder = globalThis as unknown as Holder;

/** 发布当前 skill-latch 实例的定位函数；后来的实例覆盖旧实例。 */
export function publishSkillLatchProtection(provider: SkillLatchProtectionProvider): void {
	holder[KEY] = provider;
}

/**
 * 撤销定位函数。传 `provider` 时只在当前仍由它占位时撤销，避免旧实例的收尾
 * 误删重载后新实例发布的 provider；不传表示无条件清空（供未接管入口的分支清理旧代）。
 */
export function unpublishSkillLatchProtection(provider?: SkillLatchProtectionProvider): void {
	if (provider === undefined || holder[KEY] === provider) delete holder[KEY];
}

/** 读取当前生效的定位函数；未加载本地 skill-latch 或已撤销时返回 undefined。 */
export function skillLatchProtectionProvider(): SkillLatchProtectionProvider | undefined {
	const provider = holder[KEY];
	return provider !== undefined && typeof provider.latchedBodyIndexes === "function" ? provider : undefined;
}

/** context-manager nudge 的模型侧标签。context-manager prompt 与 skill-latch 检测共用这一份。 */
export const CONTEXT_MANAGER_NUDGE_TAG = "context-manager-nudge";

const PRESENCE_KEY = Symbol.for("pi.context-manager.presence/v1");

interface PresenceHolder {
	[PRESENCE_KEY]?: object;
}

const presenceHolder = globalThis as unknown as PresenceHolder;

/** context-manager 启用并完成接线后发布存在标记；返回 owner 供关闭时定向撤销。 */
export function publishContextManagerPresence(owner: object = {}): object {
	presenceHolder[PRESENCE_KEY] = owner;
	return owner;
}

/** 撤销存在标记：传 owner 时只撤销自己，避免旧实例关停误删新实例。 */
export function unpublishContextManagerPresence(owner?: object): void {
	if (owner === undefined || presenceHolder[PRESENCE_KEY] === owner) delete presenceHolder[PRESENCE_KEY];
}

/** 当前进程是否加载了启用的 context-manager。 */
export function isContextManagerPresent(): boolean {
	return presenceHolder[PRESENCE_KEY] !== undefined;
}

function contentTextOf(message: unknown): string {
	if (typeof message !== "object" || message === null) return "";
	const content = (message as { content?: unknown }).content;
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (const part of content) {
		if (typeof part !== "object" || part === null) continue;
		const { type, text } = part as { type?: unknown; text?: unknown };
		if (type === "text" && typeof text === "string") parts.push(text);
	}
	return parts.join("");
}

/** 判断一条消息是否是 context-manager 注入的临时 nudge（只认模型侧来源标签，不按长度猜）。 */
export function isContextManagerNudgeMessage(message: unknown): boolean {
	if (typeof message !== "object" || message === null) return false;
	if ((message as { role?: unknown }).role !== "user") return false;
	return contentTextOf(message).trimStart().startsWith(`<${CONTEXT_MANAGER_NUDGE_TAG}>`);
}
