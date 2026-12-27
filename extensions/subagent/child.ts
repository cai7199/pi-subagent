/**
 * subagent 子进程侧扩展：给三角色（explorer / worker / reviewer）的 `report` 与 `ask_parent`。
 *
 * `ask_parent` 不再按角色分叉：沙箱拒绝、请求歧义、brief 与仓不再匹配是任何角色都会撞上的阻断情况；
 * reviewer 另由 reportPromptGuidelines 约束不拿提问当逃避裁决的捷径（缺 diff/分支仍是 blocked）。
 *
 * 只由父扩展在派发时 `-e` 注入，靠环境变量拿上下文：
 *   SUBAGENT_TASK_DIR  任务目录（report.json / qa.jsonl 都落这里）
 *   SUBAGENT_AGENT     explorer | worker | reviewer（决定用哪套 report schema；名册区其它名字回退 worker）
 *
 * 边界：本文件不碰 meta.json，不改状态机——父侧从事件流与落盘文件推断状态。
 */

import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { Type } from "typebox";
import { subagentName } from "../lib/identity.ts";
import { installChildRules } from "./child-rules.ts";
import { renderReportMarkdown, reportParametersFor, unpackReportParams, validateReport } from "./contract.ts";
import { QUESTION_FILE_RE } from "./shared.ts";
import { writeJson } from "./state.ts";
import {
	ASK_EMPTY_QUESTION,
	ASK_PARENT_PROMPT_GUIDELINES,
	ASK_PARENT_PROMPT_SNIPPET,
	ASK_PARENT_TOOL_DESCRIPTION,
	askTimeoutText,
	PARAM_ASK_QUESTION,
	REPORT_ACCEPTED,
	REPORT_ALREADY_SUBMITTED,
	REPORT_ONLY_DENIAL,
	REPORT_STOP_GUARD_REASON,
	REPORT_TOOL_PROMPT_SNIPPET,
	askAnsweredText,
	reportPromptGuidelines,
	reportRejectedText,
	reportToolDescription,
} from "./contract.ts";

/**
 * 父侧默认 150s 不答复就放行；与计划 §7 一致。SUBAGENT_ASK_TIMEOUT_MS 仅在父侧 spawn env 显式转发时生效
 * （convergedEnv 的 ^SUBAGENT_ 过滤器会清掉继承键，测试由父侧显式传入 env——见 index.ts spawnChild 的 env 对象）。
 * 显式解析：空串 / 不可解析 / ≤0 一律回退 150_000——"0" 不再依赖 || 的副作用，
 * 负数 / NaN 也绝不允许流入下方 ask() 的 deadline 计算（while Date.now() < deadline）。
 */
const ASK_TIMEOUT_RAW = Number(process.env.SUBAGENT_ASK_TIMEOUT_MS ?? "");
const ASK_TIMEOUT_MS = Number.isFinite(ASK_TIMEOUT_RAW) && ASK_TIMEOUT_RAW > 0 ? ASK_TIMEOUT_RAW : 150_000;
const ASK_POLL_MS = 100;

/** 解析 SUBAGENT_DEADLINE（ISO 时间戳，父侧 spawn 时注入）。缺失 / 解析失败 → 0 = 门不生效，一律放行（绝不能默认成 now） */
export function deadlineMsOf(raw: string | undefined): number {
	if (raw === undefined || raw.trim() === "") return 0;
	const t = Date.parse(raw);
	return Number.isFinite(t) ? t : 0;
}

/**
 * deadline 门的单次判定（纯函数，单测直接打表）；与 installStopGuard 并列，多个 tool_call handler 任一 block 即生效：
 * - now < deadline → 放行
 * - now >= deadline 且 toolName === "report" → 放行（deadline 后 report 仍可调、且可反复调）
 * - 其余（含 ask_parent）→ block 并返回 REPORT_ONLY_DENIAL
 */
export function deadlineGateDecision(
	now: number,
	deadlineMs: number,
	toolName: string,
): { block: true; reason: string } | undefined {
	if (deadlineMs <= 0) return undefined;
	if (now < deadlineMs) return undefined;
	if (toolName === "report") return undefined;
	return { block: true, reason: REPORT_ONLY_DENIAL };
}

/**
 * 子侧当前生效的 deadline（epoch ms）：先读 `<taskDir>/deadline.txt`（父侧会在上游自动重试延长墙钟后覆写它，
 * 所以门能随会话重读而不必重启）；文件缺失 / 不可解析回落 envRaw（SUBAGENT_DEADLINE）；
 * env 也解析不出 → 0 = 门不生效，一律放行（deadlineGateDecision 对 0 返回 undefined，天然放行）。
 */
export function currentDeadlineMs(taskDir: string, envRaw: string | undefined): number {
	try {
		const t = Date.parse(readFileSync(join(taskDir, "deadline.txt"), "utf8").trim());
		if (Number.isFinite(t)) return t;
	} catch {
		/* 文件缺失或半写 → 回落 env */
	}
	return deadlineMsOf(envRaw);
}

/** 热路径（每次 tool_call）用的异步版本：语义同 currentDeadlineMs，不阻塞主事件循环。 */
export async function currentDeadlineMsAsync(taskDir: string, envRaw: string | undefined): Promise<number> {
	try {
		const t = Date.parse((await readFile(join(taskDir, "deadline.txt"), "utf8")).trim());
		if (Number.isFinite(t)) return t;
	} catch {
		/* 文件缺失或半写 → 回落 env */
	}
	return deadlineMsOf(envRaw);
}

const CHILD_OUTPUT_SCHEMA = Type.Object({
	ok: Type.Boolean(),
	text: Type.String(),
});

type ToolResult = {
	content: Array<{ type: "text"; text: string }>;
	isError?: boolean;
	structuredContent: { ok: boolean; text: string };
};

function ok(text: string): ToolResult {
	return { content: [{ type: "text", text }], structuredContent: { ok: true, text } };
}

function bad(text: string): ToolResult {
	return { content: [{ type: "text", text }], isError: true, structuredContent: { ok: false, text } };
}

function sleep(ms: number): Promise<void> {
	return new Promise((done) => setTimeout(done, ms));
}

export default function subagentChildExtension(pi: {
	registerTool(tool: Record<string, unknown>): void;
	on?(event: string, handler: (event: any, ctx?: unknown) => unknown): unknown;
}): void {
	const taskDir = process.env.SUBAGENT_TASK_DIR ?? "";
	// 三套回执 schema：explorer / reviewer 是只读侧；名册区自定义 agent 统一回退 worker 套
	const rawAgent = subagentName() ?? "";
	const agent = rawAgent === "explorer" || rawAgent === "reviewer" ? rawAgent : "worker";

	if (!taskDir) {
		// 没有任务目录就说明不是子进程，什么都别注册，免得污染正常会话
		return;
	}
	mkdirSync(taskDir, { recursive: true });

	// 补回 `<rules>`：子进程走 `--system-prompt`（customPrompt），pi 的 buildRules 整段不跑，
	// 工具级与扩展级的规则都不进提示词。按本会话真实工具集算一遍写进 sections，详见 child-rules.ts。
	installChildRules(pi);

	const reportDir = join(taskDir, "scratch");
	const qaDir = process.env.SUBAGENT_PRIVATE_STATE === "1" ? join(taskDir, "qa") : taskDir;
	const reportPayload = join(reportDir, "report-payload.json");
	const reportDraft = join(reportDir, "report.md");
	let reported = false;
	let stopGuard = false;
	let questionSeq = 0;

	// deadline 门：deadline 一到就只放行 `report`。挂在独立的 tool_call 钩子上，
	// 与 installStopGuard 并列（stop guard 在 report 接受后才装；deadline 门在 report 接受前也必须生效）。
	// 父侧会在会话中延长截止时刻（上游自动重试 → deadline.txt 覆写），所以钩子每次触发时重读，
	// 不在安装时闭包捕获。只有确实存在截止时刻才装（env 解析得出，或父侧已落 deadline.txt）：
	// 两者都没有 = 门本就不生效，装了只是每次 tool_call 空转一次，还会把 tool_call 钩子的注册计数搅乱。
	if (pi.on && (deadlineMsOf(process.env.SUBAGENT_DEADLINE) > 0 || existsSync(join(taskDir, "deadline.txt")))) {
		pi.on("tool_call", async (event) => {
			const deadlineMs = await currentDeadlineMsAsync(taskDir, process.env.SUBAGENT_DEADLINE);
			return deadlineGateDecision(Date.now(), deadlineMs, String(event?.toolName ?? ""));
		});
	}

	/**
	 * report 一旦被接受就真的结束了：之后除 report（会被 reported 挡掉）以外的任何工具都拦下。
	 * 只注册一次；没有 on() 的环境（单测的假 pi）就只靠话语约束。
	 */
	function installStopGuard(): void {
		if (stopGuard || !pi.on) return;
		stopGuard = true;
		pi.on("tool_call", (event) => {
			if (String(event?.toolName ?? "") === "report") return;
			return { block: true, reason: REPORT_STOP_GUARD_REASON };
		});
	}

	pi.registerTool({
		name: "report",
		label: "Report",
		description: reportToolDescription(),
		promptSnippet: REPORT_TOOL_PROMPT_SNIPPET,
		promptGuidelines: reportPromptGuidelines(agent),
		outputSchema: CHILD_OUTPUT_SCHEMA,
		parameters: reportParametersFor(agent),

		async execute(_toolCallId: string, params: unknown): Promise<ToolResult> {
			if (reported) {
				return bad(REPORT_ALREADY_SUBMITTED);
			}

			// 双重编码兜底（lib/tool-params.ts）：provider 发成 JSON 字符串的数组参数（tests / caveats / …）统一解包；
			// 解析失败 → 友好报错（原生层拒收只说“形状不对”，不说双重编码成因）。
			const { value, error } = unpackReportParams(agent, params);
			if (error) return bad(error);

			const issues = validateReport(agent, value);
			if (issues.length > 0) {
				return bad(reportRejectedText(issues));
			}

			const report = value;
			const payload = { ...report, agent, at: new Date().toISOString() };
			// 载荷和草稿都写 scratch（低权 M 目录）；父侧结算时再 rename 到 taskDir，
			// 避免 taskDir 继承 deny 导致子进程 EPERM。
			mkdirSync(reportDir, { recursive: true });
			writeFileSync(reportPayload, JSON.stringify(payload, null, 2), "utf8");
			writeFileSync(reportDraft, renderReportMarkdown(agent, report), "utf8");
			reported = true;
			installStopGuard();
			return ok(REPORT_ACCEPTED);
		},
	});

	// 三角色一律给调用方提问渠道（不再按角色分叉）
	pi.registerTool({
		name: "ask_parent",
		label: "Ask caller",
		description: ASK_PARENT_TOOL_DESCRIPTION,
		promptSnippet: ASK_PARENT_PROMPT_SNIPPET,
		promptGuidelines: ASK_PARENT_PROMPT_GUIDELINES,
		outputSchema: CHILD_OUTPUT_SCHEMA,
		parameters: Type.Object({
			question: Type.String({
				minLength: 1,
				description: PARAM_ASK_QUESTION,
			}),
		}),

		async execute(_toolCallId: string, params: unknown): Promise<ToolResult> {
			const question = String((params as { question?: string }).question ?? "").trim();
			if (question.length === 0) return bad(ASK_EMPTY_QUESTION);

			questionSeq += 1;
			const n = nextQuestionNumber(qaDir, nextQuestionNumber(taskDir, questionSeq));
			questionSeq = n;
			const at = new Date().toISOString();
			const questionFile = join(qaDir, `question-${n}.json`);
			const answerFile = join(taskDir, `answer-${n}.json`);
			writeJson(questionFile, { n, question, at });

			const startedAt = Date.now();
			const deadline = startedAt + ASK_TIMEOUT_MS;
			while (Date.now() < deadline) {
				await sleep(ASK_POLL_MS);
				let raw: string;
				try {
					raw = await readFile(answerFile, "utf8");
				} catch {
					continue; // 还没写/读不到
				}
				let answer = "";
				try {
					const parsed = JSON.parse(raw) as { answer?: unknown };
					answer = typeof parsed.answer === "string" ? parsed.answer : JSON.stringify(parsed.answer ?? "");
				} catch {
					continue; // 半截文件，下一轮再读
				}
				appendQa(qaDir, { n, question, answer, status: "answered", waitedMs: Date.now() - startedAt, at: new Date().toISOString() });
				return ok(askAnsweredText(answer));
			}

			appendQa(qaDir, { n, question, answer: null, status: "timeout", waitedMs: Date.now() - startedAt, at: new Date().toISOString() });
			return ok(askTimeoutText(agent));
		},
	});
}

/** 续号：重启（revive）后接着已有编号往下走，避免覆盖旧问答 */
function nextQuestionNumber(taskDir: string, fallback: number): number {
	let max = 0;
	try {
		for (const name of readdirSync(taskDir)) {
			const hit = QUESTION_FILE_RE.exec(name);
			if (hit) max = Math.max(max, Number(hit[1]));
		}
	} catch {
		/* 目录刚建、读不到就当从 1 开始 */
	}
	return Math.max(max + 1, fallback);
}

function appendQa(taskDir: string, entry: Record<string, unknown>): void {
	try {
		appendFileSync(join(taskDir, "qa.jsonl"), `${JSON.stringify(entry)}\n`, "utf8");
	} catch {
		/* 记录失败不影响回答 */
	}
}
