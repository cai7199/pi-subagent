/**
 * lib/tool-params.ts — 工具参数的双重编码兜底（本地扩展共享）。
 *
 * 部分 provider 会把数组 / 对象参数整体 JSON.stringify 成字符串再发（双重编码）：
 * 现场 todo 扩展的 `ids` 被发成 "[1, 2]"、subagent 的 `tasks` 同病。pi 原生层在执行扩展代码前
 * 按扩展注册的 TypeBox schema 校验参数——schema 不收 string 时参数在原生层直接被拒
 * （"Validation failed for tool … shape 不对"，连双重编码的字眼都没有），扩展 execute 根本见不到。
 *
 * 约定（对齐 compress 工具 content 参数「JSON 字符串自动解析」的先例；compress 实现在宿主 ACP 层、
 * 本仓库 import 不到，这里把本地套件的同一语义收成一份）：
 * 1. schema 层：参数 Union 加一个**裸** `Type.String()` 分支（不带 description——提示只会鼓励
 *    模型发字符串；保障在 harness，不在提示词）；
 * 2. execute 层：参数先用 `unpackParam` 过一遍再使用；解包后是数组 / 对象 / 数字、形状不符的
 *    友好报错文案（各工具措辞不同）都留在调用方。
 */

/**
 * 解包可能双重编码的工具参数。
 * - 非字符串（真数组 / 对象 / 数字 / undefined）原样返回——正常路径零成本；
 * - 字符串：`JSON.parse`——成功返回解析结果（"[1, 2]" → [1, 2]，"3" → 3），失败返回 undefined；
 * - 调用方拿结果做形状判定与友好报错（undefined ≠ 参数缺失：参数缺失时 raw 本来就是 undefined，
 *   只有 raw 是字符串而解包失败才出 undefined）。
 */
export function unpackParam(raw: unknown): unknown {
	if (typeof raw !== "string") return raw;
	try {
		return JSON.parse(raw);
	} catch {
		return undefined;
	}
}
