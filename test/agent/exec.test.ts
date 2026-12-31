import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { execCommand, execWithReturn, resolveExecutable } from "../../src/agent/exec.ts";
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

	it("allows exec for standard tools but keeps spawn for OpenCode, blocked plans, or extra env keys", () => {
		expect(canExecLaunch(basePlan({ tool: "antigravity", env: { ORRERY_AGENT: "Alpha", ORRERY_AGENT_TOKEN: "a".repeat(32) } }))).toBe(true);
		expect(canExecLaunch(basePlan({ tool: "codex" }))).toBe(true);
		expect(canExecLaunch(basePlan({ tool: "grok" }))).toBe(true);
		expect(canExecLaunch(basePlan({ command: undefined }))).toBe(false);
		expect(canExecLaunch(basePlan({ env: { ORRERY_AGENT: "Alpha", EXTRA_SECRET: "1" } }))).toBe(false);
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

describe("execWithReturn", () => {
	it("returns false without side effects when paths or returnCommand are invalid", () => {
		const dir = tempDir("orrery-trampoline-check-");
		dirs.push(dir);
		expect(
			execWithReturn({
				toolCommand: "/no/such/tool",
				toolArgs: [],
				toolCwd: dir,
				toolEnv: process.env,
				returnCommand: ["/bin/sh"],
				returnCwd: dir,
				agent: "Alpha",
				label: "pi",
			}),
		).toBe(false);
		expect(
			execWithReturn({
				toolCommand: "/bin/sh",
				toolArgs: [],
				toolCwd: join(dir, "missing"),
				toolEnv: process.env,
				returnCommand: ["/bin/sh"],
				returnCwd: dir,
				agent: "Alpha",
				label: "pi",
			}),
		).toBe(false);
		expect(
			execWithReturn({
				toolCommand: "/bin/sh",
				toolArgs: [],
				toolCwd: dir,
				toolEnv: process.env,
				returnCommand: ["/bin/sh", "a", "b"],
				returnCwd: dir,
				agent: "Alpha",
				label: "pi",
			}),
		).toBe(false);
	});

	it.skipIf(!("Bun" in globalThis))("under Bun, runs tool in toolCwd via /bin/sh, removes claim, clears agent env, and execs returnCommand in returnCwd", () => {
		const dir = tempDir("orrery-trampoline-bun-");
		dirs.push(dir);
		const toolCwd = join(dir, "agent 'folder' $1");
		const returnCwd = join(dir, "tui home");
		const claimDir = join(dir, "claims");
		mkdirSync(toolCwd);
		mkdirSync(returnCwd);
		mkdirSync(claimDir);
		const token = "0123456789abcdef0123456789abcdef";
		const claimFile = join(claimDir, token);
		writeFileSync(claimFile, "12345\n");

		const fakeTool = join(dir, "fake-tool");
		writeFileSync(
			fakeTool,
			[
				"#!/bin/sh",
				'printf "TOOL ppid=%s cwd=%s agent=%s token=%s arg=%s\\n" "$PPID" "$(pwd -P)" "$ORRERY_AGENT" "$ORRERY_AGENT_TOKEN" "$1"',
				"exit 0",
			].join("\n"),
		);
		chmodSync(fakeTool, 0o755);

		const fakeReturn = join(dir, "fake-orrery");
		writeFileSync(
			fakeReturn,
			[
				"#!/bin/sh",
				'printf "RETURN pid=%s cwd=%s agent=%s token=%s r_agent=%s r_label=%s r_exit=%s r_plain=%s\\n" "$$" "$(pwd -P)" "$ORRERY_AGENT" "$ORRERY_AGENT_TOKEN" "$ORRERY_TUI_RETURN_AGENT" "$ORRERY_TUI_RETURN_LABEL" "$ORRERY_TUI_RETURN_EXIT" "$ORRERY_TUI_RETURN_PLAIN"',
			].join("\n"),
		);
		chmodSync(fakeReturn, 0o755);

		const execModule = join(process.cwd(), "src/agent/exec.ts");
		const script = `
			import { execWithReturn } from ${JSON.stringify(execModule)};
			console.log("BEFORE=" + process.pid);
			const ok = execWithReturn({
				toolCommand: ${JSON.stringify(fakeTool)},
				toolArgs: ["hello 'world' $HOME"],
				toolCwd: ${JSON.stringify(toolCwd)},
				toolEnv: { PATH: "/usr/bin:/bin", ORRERY_AGENT: "Alpha", ORRERY_AGENT_TOKEN: ${JSON.stringify(token)} },
				claimDir: ${JSON.stringify(claimDir)},
				returnCommand: [${JSON.stringify(fakeReturn)}],
				returnCwd: ${JSON.stringify(returnCwd)},
				agent: "Alpha",
				label: "Antigravity",
				requireTty: false,
			});
			console.log("FALLBACK=" + ok);
		`;
		const res = spawnSync(process.execPath, ["-e", script], { encoding: "utf8" });
		expect(res.status, res.stderr).toBe(0);
		const lines = res.stdout.trim().split("\n");
		const beforePid = lines[0]?.replace("BEFORE=", "");
		expect(beforePid).toMatch(/^\d+$/);
		expect(lines[1]).toBe(`TOOL ppid=${beforePid} cwd=${realpathSync(toolCwd)} agent=Alpha token=${token} arg=hello 'world' $HOME`);
		expect(lines[2]).toBe(`RETURN pid=${beforePid} cwd=${realpathSync(returnCwd)} agent= token= r_agent=Alpha r_label=Antigravity r_exit=0 r_plain=`);
		expect(existsSync(claimFile)).toBe(false);
		expect(res.stdout).not.toContain("FALLBACK=");
	});

	it.skipIf(!("Bun" in globalThis))("under Bun, exits with the tool exit code without relaunching when stdin/stdout is not a TTY", () => {
		const dir = tempDir("orrery-trampoline-notty-");
		dirs.push(dir);
		const claimDir = join(dir, "claims");
		mkdirSync(claimDir);
		const token = "fedcba9876543210fedcba9876543210";
		const claimFile = join(claimDir, token);
		writeFileSync(claimFile, "999\n");

		const fakeTool = join(dir, "fake-tool");
		writeFileSync(fakeTool, "#!/bin/sh\necho RAN_TOOL\nexit 7\n");
		chmodSync(fakeTool, 0o755);

		const fakeReturn = join(dir, "fake-orrery");
		writeFileSync(fakeReturn, "#!/bin/sh\necho SHOULD_NOT_RUN\n");
		chmodSync(fakeReturn, 0o755);

		const execModule = join(process.cwd(), "src/agent/exec.ts");
		const script = `
			import { execWithReturn } from ${JSON.stringify(execModule)};
			execWithReturn({
				toolCommand: ${JSON.stringify(fakeTool)},
				toolArgs: [],
				toolCwd: ${JSON.stringify(dir)},
				toolEnv: { PATH: "/usr/bin:/bin", ORRERY_AGENT: "Alpha", ORRERY_AGENT_TOKEN: ${JSON.stringify(token)} },
				claimDir: ${JSON.stringify(claimDir)},
				returnCommand: [${JSON.stringify(fakeReturn)}],
				returnCwd: ${JSON.stringify(dir)},
				agent: "Alpha",
				label: "Codex",
			});
		`;
		const res = spawnSync(process.execPath, ["-e", script], { encoding: "utf8" });
		expect(res.status, res.stderr).toBe(7);
		expect(res.stdout.trim()).toBe("RAN_TOOL");
		expect(existsSync(claimFile)).toBe(false);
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
