/**
 * 任务日志接收器：RPC 子进程的 stdout 是 token 级事件流（每秒几十到上百行），
 * 逐行 `appendFileSync` 会让主进程端占满一个核（实测）。这里按文件攒行，
 * 攒到阈值或到点再一次性交出，把「每行一次系统调用」压成「每 0.5 秒一次」。
 *
 * 纯逻辑（不碰 fs）：调用方给 `write`，单测直接断言写了几次、写了什么。
 */

export interface LogSinkOptions {
	/** 收到一段攒好的文本；由调用方决定同步/异步落盘 */
	write: (chunk: string) => void;
	/** 攒到这个字节数就提前 flush（默认 64KB） */
	maxBytes?: number;
}

export interface LogSink {
	/** 加一行（自动补换行） */
	push(line: string): void;
	/** 把攒下的内容交出去；没有内容时什么都不做 */
	flush(): void;
	/** 待写字节数（调试/测试用） */
	pending(): number;
	/** 丢弃未写内容（取消任务时用，避免晚到的 flush 再写一次） */
	clear(): void;
}

const DEFAULT_MAX_BYTES = 64 * 1024;

export function createLogSink(opts: LogSinkOptions): LogSink {
	const maxBytes = opts.maxBytes ?? DEFAULT_MAX_BYTES;
	const lines: string[] = [];
	let bytes = 0;

	return {
		push(line: string): void {
			const text = `${line}\n`;
			lines.push(text);
			bytes += text.length;
			if (bytes >= maxBytes) this.flush();
		},
		flush(): void {
			if (lines.length === 0) return;
			const text = lines.join("");
			lines.length = 0;
			bytes = 0;
			try {
				opts.write(text);
			} catch {
				/* 日志写不进去不该影响任务 */
			}
		},
		pending(): number {
			return bytes;
		},
		clear(): void {
			lines.length = 0;
			bytes = 0;
		},
	};
}
