/**
 * subagent 共享类型 · worker spawn 的 argv/env 计划（纯数据结构，叶子模块）。
 *
 * 原定义在 rpc.ts；lowpriv-runtime.ts 只反向 import 了该类型，与 rpc 的值依赖构成
 * 循环。挪到独立叶子模块后 lowpriv-runtime 不再指回 rpc，循环断开。
 * rpc.ts 保持原导出面（re-export），既有 import 方不用改。
 */

export interface WorkerSpawnPlan {
	/** 最终 argv（permission flag 已插在最前；off 时与原 args 相同） */
	args: string[];
	/** 最终 env（on 时注入 PI_RELEASES 与带引号的权限 NODE_OPTIONS，不修改调用方对象） */
	env: NodeJS.ProcessEnv;
	/** permission model 是否启用（off = 不加任何 flag，行为与改动前一致） */
	permission: "on" | "off";
	/** 解析出的依赖树根（未解析出为 undefined，此时不注入 PI_RELEASES） */
	depsDir?: string;
	taskDir?: string;
}
