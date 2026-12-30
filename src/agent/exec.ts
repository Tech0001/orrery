/**
 * POSIX process replacement (`execve`) through `bun:ffi` on Linux and macOS. Used by the TUI when launching an agent
 * so the 70–120 MB TUI process does not sit idle in RAM behind every open coding tool. Returns `false` whenever exec
 * is unavailable (Node.js runtime, unsupported OS, unresolvable command, or `execve` error), so callers fall back
 * cleanly to spawning a child process.
 */

import { accessSync, constants } from "node:fs";
import { createRequire } from "node:module";
import { delimiter, join } from "node:path";

const LIBC: Partial<Record<NodeJS.Platform, string>> = {
	linux: "libc.so.6",
	darwin: "/usr/lib/libSystem.B.dylib",
};

interface ExecLibc {
	readonly execve: (path: Uint8Array, argv: number, envp: number) => number;
}

interface BunFfi {
	dlopen(path: string, symbols: Record<string, { args: string[]; returns: string }>): { symbols: ExecLibc };
	ptr(buffer: ArrayBufferView): number;
}

let cachedFfi: { readonly ffi: BunFfi; readonly execve: ExecLibc["execve"] } | null | undefined;

function loadExecve(): { readonly ffi: BunFfi; readonly execve: ExecLibc["execve"] } | undefined {
	if (cachedFfi !== undefined) return cachedFfi ?? undefined;
	if (!("Bun" in globalThis)) {
		cachedFfi = null;
		return undefined;
	}
	const lib = LIBC[process.platform];
	if (lib === undefined) {
		cachedFfi = null;
		return undefined;
	}
	try {
		const ffi = createRequire(import.meta.url)("bun:ffi") as BunFfi;
		const { symbols } = ffi.dlopen(lib, {
			execve: { args: ["ptr", "ptr", "ptr"], returns: "i32" },
		});
		cachedFfi = { ffi, execve: symbols.execve };
		return cachedFfi;
	} catch {
		cachedFfi = null;
		return undefined;
	}
}

/** Resolves `command` to an executable path using `pathEnv` when it contains no slash. */
export function resolveExecutable(command: string, pathEnv: string | undefined): string | undefined {
	if (command === "") return undefined;
	if (command.includes("/")) {
		try {
			accessSync(command, constants.X_OK);
			return command;
		} catch {
			return undefined;
		}
	}
	for (const dir of (pathEnv ?? "").split(delimiter)) {
		if (dir === "") continue;
		const candidate = join(dir, command);
		try {
			accessSync(candidate, constants.X_OK);
			return candidate;
		} catch {
			// keep looking
		}
	}
	return undefined;
}

const cstr = (text: string): Uint8Array => Buffer.from(`${text}\0`, "utf8");

function pointerArray(ffi: BunFfi, strings: readonly string[]): { readonly bufs: Uint8Array[]; readonly table: BigUint64Array } {
	const bufs = strings.map(cstr);
	const table = new BigUint64Array(bufs.length + 1);
	for (let i = 0; i < bufs.length; i++) table[i] = BigInt(ffi.ptr(bufs[i] as Uint8Array));
	table[bufs.length] = 0n;
	return { bufs, table };
}

/**
 * Replaces the current process in-place with `command` in `cwd` using `env`. Never returns on success; returns `false`
 * without disturbing cwd or the current process environment when exec is unavailable or fails.
 */
export function execCommand(command: string, args: readonly string[], cwd: string, env: NodeJS.ProcessEnv): boolean {
	const loaded = loadExecve();
	if (loaded === undefined) return false;
	const resolved = resolveExecutable(command, env.PATH);
	if (resolved === undefined) return false;
	const prevCwd = process.cwd();
	try {
		process.chdir(cwd);
	} catch {
		return false;
	}
	// Keep all backing buffers referenced across the native call so GC cannot move or collect them.
	const pathBuf = cstr(resolved);
	const argv = pointerArray(loaded.ffi, [command, ...args]);
	const envStrings = Object.entries(env)
		.filter((entry): entry is [string, string] => typeof entry[1] === "string")
		.map(([k, v]) => `${k}=${v}`);
	const envp = pointerArray(loaded.ffi, envStrings);
	loaded.execve(pathBuf, loaded.ffi.ptr(argv.table), loaded.ffi.ptr(envp.table));
	// Only reached if execve failed (returned -1). Restore cwd and let the caller fall back to spawn.
	void argv.bufs;
	void envp.bufs;
	try {
		process.chdir(prevCwd);
	} catch {
		// best effort
	}
	return false;
}
