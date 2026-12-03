/**
 * session-limits.ts — 本地扩展共享的会话数上限常量
 *
 * 单一事实源：subagent 与 extension-doctor 的待处理会话（积压巡检）都从这里读。
 */
/** 待处理会话上限：subagent 跨会话巡检与 extension-doctor 积压判定共用的同一数值 */
export const PENDING_SESSIONS_MAX = 8;
