import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { execCommand, resolveExecutable } from "../../src/agent/exec.ts";
import { canExecLaunch, type LaunchPlan } from "../../src/agent/launch.ts";
import { tempDir } from "./support.ts";

const dirs: string[] = [];
afterEach(() => {
	for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const basePlan = (overrides: Partial<LaunchPlan> = {}): LaunchPlan => ({
	agent: "Alpha",
	tool: "antigravity",
	command: "/bin/sh",
	args: [],
	cwd: "/",
	env: {},
	agentDir: "/d/Alpha",
	steps: [],
	...overrides,
});

describe("resolveExecutable and canExecLaunch", () => {
	it("resolves executable paths directly or via PATH and rejects missing or non-executable files", () => {
		const dir = tempDir("orrery-exec-");
		dirs.push(dir);
		const bin = join(dir, "tool-ok");
		const plain = join(dir, "not-exec");
		writeFileSync(bin, "#!/bin/sh\nexit 0\n");
		chmodSync(bin, 0o755);
		writeFileSync(plain, "data");
		chmodSync(plain, 0o644);

		expect(resolveExecutable(bin, "")).toBe(bin);
		expect(resolveExecutable("tool-ok", dir)).toBe(bin);
		expect(resolveExecutable("not-exec", dir)).toBeUndefined();
		expect(resolveExecutable("missing-tool", dir)).toBeUndefined();
		expect(resolveExecutable("", dir)).toBeUndefined();
	});

	it("allows exec for standard tools but keeps spawn for OpenCode (token file cleanup) and blocked plans", () => {
		expect(canExecLaunch(basePlan({ tool: "antigravity" }))).toBe(true);
		expect(canExecLaunch(basePlan({ tool: "codex" }))).toBe(true);
		expect(canExecLaunch(basePlan({ tool: "grok" }))).toBe(true);
		expect(canExecLaunch(basePlan({ command: undefined }))).toBe(false);
		expect(
			canExecLaunch(
				basePlan({
					tool: "opencode",
					opencode: { path: "/bin/opencode", version: "2", content: "{}", folder: "/d", token: "t", tokenFile: "/d/tok", plainArgs: [] },
				}),
			),
		).toBe(false);
	});
});

describe("execCommand", () => {
	it("returns false cleanly without changing cwd when exec is unavailable or the binary is missing", () => {
		const before = process.cwd();
		expect(execCommand("/no/such/binary/orrery-test", [], before, process.env)).toBe(false);
		expect(process.cwd()).toBe(before);
	});

	it.skipIf(!("Bun" in globalThis))("under Bun, replaces the process in-place preserving PID, cwd, args, and env", () => {
		const dir = tempDir("orrery-exec-bun-");
		dirs.push(dir);
		const work = join(dir, "work");
		mkdirSync(work);
		const execModule = join(process.cwd(), "src/agent/exec.ts");
		const script = `
			import { execCommand } from ${JSON.stringify(execModule)};
			console.log("BEFORE=" + process.pid);
			const ok = execCommand("/bin/sh", ["-c", "printf 'AFTER=%s CWD=%s KEEP=%s DROP=%s\\n' \\"$$\\" \\"$(pwd)\\" \\"$KEEP\\" \\"$DROP\\""], ${JSON.stringify(work)}, { PATH: "/usr/bin:/bin", KEEP: "yes" });
			console.log("RETURNED=" + ok);
		`;
		const res = spawnSync(process.execPath, ["-e", script], {
			encoding: "utf8",
			env: { ...process.env, DROP: "should-not-leak" },
		});
		expect(res.status, res.stderr).toBe(0);
		const lines = res.stdout.trim().split("\n");
		const beforePid = lines[0]?.replace("BEFORE=", "");
		expect(beforePid).toMatch(/^\d+$/);
		expect(lines[1]).toBe(`AFTER=${beforePid} CWD=${realpathSync(work)} KEEP=yes DROP=`);
		expect(res.stdout).not.toContain("RETURNED=");
	});
});
