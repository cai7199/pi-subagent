/**
 * 迟到回调里的安全读。
 *
 * 宿主会在会话结束、reload、切会话（newSession / fork / switchSession）之后把扩展拿到的 ctx 作废：
 * 此后读它的任何属性都会抛
 *   "This extension ctx is stale after session replacement or reload."
 * 见 dist/bundle/chunks/chunk-*.js 的 ExtensionRunner.assertActive / createContext 里的 getter。
 *
 * 子代理是异步派发的，它的收尾回调（每秒一拍刷新 widget、子进程序列化 exit、日志 flush）
 * 必然晚于 ctx 作废那一刻。这些回调要回答的问题只是「现在还画不画得出来」，
 * 读不到就当没有——不该让一次 UI 读数把整个进程带走（实测 `pi -p` 派发后崩在 setInterval 里）。
 */
export function safeRead<T>(read: () => T): T | undefined {
	try {
		return read();
	} catch {
		return undefined;
	}
}
