/**
 * question-note — 用户消息带问号或明确提出回复要求时，在请求里附一条隐藏的一次性提醒。
 *
 * 收在 subagent 包内，由 index.ts 的 `installQuestionNote(pi)` 挂载，不单独成扩展。
 * 触发放在 input（拿原始输入，空闲与运行中 steer/followUp 都会经过），附着放在
 * context_with_system（Pi 定义排在所有 context 处理器之后）：只进当前这一拍模型请求，
 * 不写会话，不占据后续上下文；也避免在 context-manager 折叠前插入额外消息，破坏
 * 投影对齐导致整段原文被发给模型。扩展代写的消息（source === "extension"）不算用户
 * 提问，不触发。
 */
import type { ExtensionAPI } from "../lib/host.ts";

export const QUESTION_REMINDER =
	"User asks a question: answer directly if you know; if checking is needed, first say in one line that you're on it before any tool call, then check and answer. If the message is an instruction, state your understanding in one line and start.";
export const QUESTION_NOTE_CUSTOM_TYPE = "user-question-note";
export const PENDING_TTL_MS = 10 * 60 * 1000;

const QUESTION_RE = /[?？]/;
/** 明确要求回复的常见中文/英文说法；中文排除「通知我们」这类第一人称复数。 */
const REPLY_PHRASE_RE =
	/(?:告诉|通知|回复|答复|提醒)我(?!们)|让我知道|发给我|回我(?!们)(?:一声|一下|消息)?|(?:跟|给|对)我说(?!过|了)(?:一下|一声|下|说|清楚|明白)?|解释(?:一下|下|清楚|明白)|说明(?:一下|下)|描述(?:一下|下)|(?:讲|说)(?:一下|下)|说说|\b(?:tell|notify|inform|remind)\s+me\b|\blet\s+me\s+know\b|\b(?:get\s+back|reply\s+to|answer)\s+(?:to\s+)?me\b/i;

export type PendingQuestion = { text: string; at: number };

type MessageLike = {
	role?: unknown;
	content?: unknown;
	timestamp?: unknown;
};

/**
 * 去掉代码块、行内代码和 URL，只留自然语言正文。
 * 代码块支持 ``` / ~~~ 围栏（未闭合则吃到末尾）；URL 遇到空白、引号或中文标点就停，
 * 避免把紧跟在链接后的全角问号一起吞掉。
 */
export function stripNonProse(text: string): string {
	const kept: string[] = [];
	let fence: { char: string; length: number } | null = null;
	for (const line of text.split(/\r?\n/)) {
		const match = /^\s{0,3}(`{3,}|~{3,})(.*)$/.exec(line);
		if (fence === null) {
			if (match) {
				fence = { char: match[1]![0]!, length: match[1]!.length };
				continue;
			}
			kept.push(line);
			continue;
		}
		if (match && match[1]![0] === fence.char && match[1]!.length >= fence.length && match[2]!.trim() === "") {
			fence = null;
		}
	}
	let out = kept.join("\n");
	out = out.replace(/(`+)([\s\S]*?)\1/g, " ");
	out = out.replace(/\b(?:https?|ftp|file):\/\/[^\s<>"'`\u3000-\u303f\uff00-\uffef\u4e00-\u9fff]+/gi, " ");
	out = out.replace(/\bwww\.[^\s<>"'`\u3000-\u303f\uff00-\uffef\u4e00-\u9fff]+/gi, " ");
	return out;
}

export function hasQuestionMark(text: string): boolean {
	return QUESTION_RE.test(stripNonProse(text));
}

/** 正文里是否有问号或明确要求回复的话（告诉我/通知我/tell me 等）。 */
export function wantsReply(text: string): boolean {
	const prose = stripNonProse(text);
	return QUESTION_RE.test(prose) || REPLY_PHRASE_RE.test(prose);
}

/** 拼接消息里的文本块（context-manager 可能把正文拆成多块，不能只看第一块）。 */
export function messageTextOf(message: MessageLike): string {
	const content = message.content;
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (const part of content) {
		if (typeof part === "string") {
			parts.push(part);
			continue;
		}
		if (part !== null && typeof part === "object" && (part as { type?: unknown }).type === "text") {
			const text = (part as { text?: unknown }).text;
			if (typeof text === "string") parts.push(text);
		}
	}
	return parts.join("\n");
}

/** 从 input 事件生成本次待附着的提问；扩展代写、无问号/回复要求或空文本都不记。 */
export function pendingQuestionOf(
	event: { text?: unknown; source?: unknown },
	now: number = Date.now(),
): PendingQuestion | null {
	if (event.source === "extension") return null;
	const text = typeof event.text === "string" ? event.text : "";
	if (!wantsReply(text)) return null;
	return { text, at: now };
}

/**
 * 找这次 input 对应的最新 user 消息。
 *
 * timestamp 必须 >= 记账时间：防止 /resume 或重复文本把历史里的旧提问认成这一次。
 * 普通输入要求正文包含原文；`/skill:...`、prompt 模板会展开成另一段文本，退化为
 * 找记账之后带问号的新 user 消息。
 */
export function findTargetIndex(
	messages: readonly MessageLike[],
	pending: PendingQuestion,
	used?: ReadonlySet<number>,
): number {
	for (let i = messages.length - 1; i >= 0; i -= 1) {
		if (used?.has(i)) continue;
		const message = messages[i];
		if (!message || message.role !== "user") continue;
		const timestamp = message.timestamp;
		if (typeof timestamp !== "number" || !Number.isFinite(timestamp) || timestamp < pending.at) continue;
		const text = messageTextOf(message);
		if (text.includes(pending.text)) return i;
		if (pending.text.startsWith("/") && wantsReply(text)) return i;
	}
	return -1;
}

export function activePending(list: readonly PendingQuestion[], now: number = Date.now()): PendingQuestion[] {
	return list.filter((item) => now - item.at <= PENDING_TTL_MS);
}

export function createQuestionNote(now: number = Date.now()) {
	return {
		role: "custom" as const,
		customType: QUESTION_NOTE_CUSTOM_TYPE,
		content: [{ type: "text" as const, text: QUESTION_REMINDER }],
		display: false,
		timestamp: now,
	};
}

export function installQuestionNote(pi: ExtensionAPI): void {
	let pending: PendingQuestion[] = [];
	const reset = () => {
		pending = [];
	};
	pi.on("session_start", reset);
	pi.on("session_tree", reset);
	pi.on("session_shutdown", reset);

	pi.on("input", (event) => {
		const now = Date.now();
		pending = activePending(pending, now);
		const question = pendingQuestionOf(event, now);
		if (question) pending.push(question);
	});

	pi.on("context_with_system", (event) => {
		if (pending.length === 0) return undefined;
		const now = Date.now();
		pending = activePending(pending, now);
		if (pending.length === 0) return undefined;
		const messages = event.messages as unknown as MessageLike[];
		const remaining: PendingQuestion[] = [];
		const notes: ReturnType<typeof createQuestionNote>[] = [];
		const used = new Set<number>();
		for (const item of pending) {
			const index = findTargetIndex(messages, item, used);
			if (index < 0) {
				remaining.push(item);
				continue;
			}
			used.add(index);
			notes.push(createQuestionNote(now));
		}
		pending = remaining;
		if (notes.length === 0) return undefined;
		return {
			messages: [...event.messages, ...notes] as unknown as typeof event.messages,
		};
	});
}
