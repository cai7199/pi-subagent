// Older Windows libuv opens child pipes outside the AppContainer's LOCAL namespace.
// Keep the kernel token on every child and supply connected LOCAL pipe handles to Node.
"use strict";
const cp = require("node:child_process");
const fs = require("node:fs");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const { randomUUID } = require("node:crypto");
const { syncBuiltinESMExports } = require("node:module");

if (process.platform === "win32" && process.env.PI_SUBAGENT_CAPABILITY_SID) {
	const [major, minor] = process.versions.uv.split(".").map(Number);
	if (major < 1 || (major === 1 && minor < 53)) install();
}

function install() {
	const realpath = fs.realpathSync;
	fs.realpathSync = Object.assign(function (file, options) {
		try { return realpath(file, options); }
		catch (error) {
			if (error.code !== "EPERM" && error.code !== "EACCES") throw error;
			return realpath.native(file, options);
		}
	}, { native: realpath.native });
	const probe = new cp.ChildProcess();
	const native = Object.getPrototypeOf(probe._handle);
	probe._handle.close();
	const nativeSpawn = native.spawn;
	native.spawn = function (...args) {
		const options = args[0];
		const positional = typeof options === "string";
		const inherited = [];
		try {
			const stdio = (positional ? args[4] : options.stdio).map(slot => {
				if (slot.type !== "pipe") return slot;
				const pair = localPair();
				inherited.push(pair.child);
				const rc = slot.handle.open(pair.parent);
				if (rc) { fs.closeSync(pair.parent); throw new Error("Cannot open AppContainer pipe: " + rc); }
				return { type: "fd", fd: pair.child };
			});
			if (positional) args[4] = stdio;
			else args[0] = { ...options, stdio };
			return nativeSpawn.apply(this, args);
		} finally { for (const fd of inherited) fs.closeSync(fd); }
	};
	for (const key of ["spawnSync", "execFileSync", "execSync"]) {
		const original = cp[key];
		cp[key] = function (command, argv, opts) {
			const hasArgs = key !== "execSync" && Array.isArray(argv);
			const options = { ...(hasArgs ? opts : argv) };
			const given = options.stdio;
			const slots = Array.isArray(given) ? [...given] : Array(3).fill(given);
			while (slots.length < 3) slots.push(undefined);
			const isPipe = (v, i) => v === "pipe" || v === "overlapped" || (i < 3 && v == null);
			if (!slots.some(isPipe)) return original.apply(this, arguments);
			const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-stdio-"));
			const files = [], handles = [];
			let result, error;
			try {
				options.stdio = slots.map((slot, i) => {
					if (!isPipe(slot, i)) return slot;
					const file = path.join(root, String(i)); files[i] = file;
					if (i === 0) fs.writeFileSync(file, options.input ?? "", { encoding: options.encoding === "buffer" ? undefined : options.encoding });
					const fd = fs.openSync(file, i === 0 ? "r" : "w"); handles.push(fd); return fd;
				});
				delete options.input;
				try { result = hasArgs ? original.call(this, command, argv, options) : original.call(this, command, options); }
				catch (e) { error = e; }
				for (const fd of handles.splice(0)) fs.closeSync(fd);
				const output = slots.map((_, i) => {
					if (i === 0 || !files[i]) return null;
					const limit = options.maxBuffer ?? 1024 * 1024;
					if (Number.isFinite(limit) && fs.statSync(files[i]).size > limit) {
						error ??= Object.assign(new Error("Child output exceeded maxBuffer"), { code: "ENOBUFS" });
						return null;
					}
					return fs.readFileSync(files[i], options.encoding === "buffer" ? undefined : options.encoding);
				});
				const streams = { output, stdout: output[1], stderr: output[2] };
				if (key === "spawnSync" && result) return Object.assign(result, streams, error && { error });
				if (error) throw Object.assign(error, streams);
				return output[1];
			} finally {
				for (const fd of handles) fs.closeSync(fd);
				fs.rmSync(root, { recursive: true, force: true });
			}
		};
	}
	syncBuiltinESMExports();
}

function localPair() {
	const sockets = [], servers = [], fds = [];
	try {
		for (let side = 0; side < 2; side++) {
			const name = "\\\\.\\pipe\\LOCAL\\pi-" + process.env.PI_SUBAGENT_CAPABILITY_SID + "-" + randomUUID();
			const server = net.createServer({ allowHalfOpen: true }, socket => {
				server.close();
				sockets[side] = socket;
				socket.on("error", () => { for (const peer of sockets) peer?.destroy(); });
				if (sockets[0] && sockets[1]) {
					sockets[0].pipe(sockets[1]); sockets[1].pipe(sockets[0]);
				}
			});
			servers.push(server);
			server.listen(name);
			fds.push(fs.openSync(name, "r+"));
		}
		return { parent: fds[0], child: fds[1] };
	} catch (error) {
		for (const fd of fds) fs.closeSync(fd);
		for (const server of servers) server.close();
		throw error;
	}
}
