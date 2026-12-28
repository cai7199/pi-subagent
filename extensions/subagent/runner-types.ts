/**
 * subagent 共享类型 · 外部命令 runner 契约（叶子模块，无 import）。
 *
 * 原定义在 deps-guard.ts；acl-lease.ts 只反向 import 了这个类型，与 deps-guard 的
 * 值依赖（acquireAclLease）构成循环。挪到独立叶子模块后两边都指向这里，循环断开。
 * deps-guard.ts 保持原导出面（re-export），既有 import 方不用改。
 */

export type Runner = (file: string, args: string[]) => { status: number; stdout: string };
