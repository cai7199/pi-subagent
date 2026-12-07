/**
 * Build the AppContainer bridge invocation, serialize the child environment, and attach RPC streams.
 */

import { spawn, type ChildProcess, type SpawnOptionsWithoutStdio } from "node:child_process";

/** Bridge input for a task-scoped AppContainer process. */
export interface LowPrivSpawnInput {
	/** Compiled Windows AppContainer bridge. */
	bridgeExe: string;
	/** Accepted for compatibility with older configuration callers. */
	user?: string;
	credTarget?: string;
	/** 子进程工作目录 */
	cwd: string;
	/** bridge 之后要启动的程序 */
	app: string;
	/** app 之后的参数 */
	args: string[];
	/** env 文件（serializeBridgeEnv 的产物）；bridge 读它构造 Windows env 块 */
	envFile: string;
	leaseFile?: string;
	/** 父进程 pid；bridge 用它做父进程死亡监视（launchLowPrivChild 默认填 process.pid） */
	parentPid?: number;
}

export interface BridgeInvocation {
	file: string;
	args: string[];
}

/** bridge argv：`--cwd W --env-file E -- app ...args`；`--` 之后整段交给目标命令。 */
export function buildBridgeInvocation(input: LowPrivSpawnInput): BridgeInvocation {
	const args = [
		"--cwd",
		input.cwd,
		"--env-file",
		input.envFile,
	];
	if (input.leaseFile) args.push("--lease-file", input.leaseFile);
	if (input.parentPid !== undefined) {
		args.push("--parent-pid", String(input.parentPid));
	}
	args.push("--", input.app, ...input.args);
	return {
		file: input.bridgeExe,
		args,
	};
}

/**
 * 把 env 序列化成行式 `K=V` 文件内容（bridge 读它构造 Windows env 块）。
 * 按键的 UTF-16 排序逐行输出，末尾单个换行；空 env 得空串。
 * 键或值含换行（\n / \r）或 NUL 一律拒绝：行式格式对多行值没有转义，宁拒绝不猜。
 */
export function serializeBridgeEnv(env: NodeJS.ProcessEnv): string {
	const lines: string[] = [];
	for (const key of Object.keys(env).sort()) {
		const value = env[key];
		if (value === undefined) continue;
		if (/[\r\n\0]/.test(key)) {
			throw new Error(`serializeBridgeEnv: key ${JSON.stringify(key)} contains newline/NUL; refusing line-based env file`);
		}
		if (/[\r\n\0]/.test(value)) {
			throw new Error(`serializeBridgeEnv: value of ${key} contains newline/NUL; refusing line-based env file`);
		}
		lines.push(`${key}=${value}`);
	}
	return lines.length === 0 ? "" : `${lines.join("\n")}\n`;
}

/** spawn options the bridge launch passes through; the options type node's 3-arg spawn overload accepts (stdio: `"pipe"[]` 合法). */
export type LowPrivSpawnOptions = SpawnOptionsWithoutStdio;

/** 最小 spawn 契约：测试只需断言 file/args/options → 子进程；真 spawn 也符合此签名。 */
export type LowPrivSpawnFn = (file: string, args: readonly string[], options?: LowPrivSpawnOptions) => ChildProcess;

const realSpawn: LowPrivSpawnFn = (file, args, options) => spawn(file, args, options);

/**
 * 启动原生 bridge（bridge 再以低权用户拉起 RPC 子进程）。
 * stdio 全 pipe：RPC 流的收发归父侧，本函数不挂任何流监听、不读写；
 * windowsHide：bridge 与目标都不弹控制台窗口。spawnFn 可注入（缺省 node:child_process 的
 * spawn），测试据此不启动任何真实进程。
 */
export function launchLowPrivChild(input: LowPrivSpawnInput, spawnFn: LowPrivSpawnFn = realSpawn): ChildProcess {
	const { file, args } = buildBridgeInvocation({ ...input, parentPid: input.parentPid ?? process.pid });
	return spawnFn(file, args, {
		cwd: input.cwd,
		stdio: ["pipe", "pipe", "pipe"],
		windowsHide: true,
	});
}
