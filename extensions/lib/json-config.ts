/**
 * lib/json-config.ts — JSON 配置文件的统一读取与失败回落（本地扩展共用）。
 *
 * 同一份读法原先散在三处逐字重复：write-guard（`WRITE_GUARD_CONFIG`）、repo-ensure（`AUTO_GIT_CONFIG`）、
 * thinking-fold（无 env 覆盖）。三处都是「读文件 → JSON.parse → normalize 收窄 → 失败回 defaults 的展开副本」，
 * 收成这一份；各扩展的 env 变量名、默认路径与 normalize 规则仍留在调用方，本函数只收骨架。
 * 与 lib 其余模块同约定：不在顶层读盘，路径由调用方作参数传入。
 */
import { readFileSync } from "node:fs";

/**
 * 读取并解析 JSON 配置：成功时把原始值交 `normalize` 收窄（不传则原样回落，等价于只认 defaults）；
 * 任何失败（缺文件 / 坏 JSON / normalize 抛错）都返回 `defaults` 的展开副本——
 * 副本而非 defaults 本身，调用方改动返回值不会污染模块级默认值。
 *
 * `onError` 是给调用方的耳朵：缺文件是常态（第一次跑、根本不需要配置），不报；
 * 坏 JSON / normalize 抛错才是“你写的东西没生效”，必须能说出来——否则 deny 清单静默变空、
 * 守卫静默回到默认值，用户只看得到行为变了、看不到原因。
 */
export function loadJsonConfig<T extends object>(
	file: string,
	defaults: T,
	normalize?: (raw: unknown) => T,
	onError?: (error: Error) => void,
): T {
	try {
		const raw: unknown = JSON.parse(readFileSync(file, "utf8"));
		return normalize ? normalize(raw) : { ...defaults };
	} catch (error) {
		if (onError && (error as NodeJS.ErrnoException)?.code !== "ENOENT") {
			onError(error instanceof Error ? error : new Error(String(error)));
		}
		return { ...defaults };
	}
}
