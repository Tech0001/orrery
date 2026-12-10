import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { afterEach, describe, expect, it } from "vitest";
import { type AgentGuardMode, parseConfig } from "../../src/agent/config.ts";
import { checkResolvedPath } from "../../src/agent/guard.ts";
import { claimText, newToken } from "../../src/agent/pick.ts";
import { runAgyGuard } from "../../src/antigravity/guard.ts";
import { addAgyEntry } from "../../src/antigravity/install.ts";
import { preToolUse } from "../../src/claude/hooks.ts";
import { claudeSession } from "../../src/claude/pick.ts";
import { runCodexGuard } from "../../src/codex/guard.ts";
import { runGrokGuard } from "../../src/grok/guard.ts";
import { openCodeGuard, OpenCodeGuardHook, openCodeGuardOptions, openCodePermission } from "../../src/opencode/guard.ts";
import { createOrrery } from "../../src/pi/index.ts";
import { ctx as durableCtx } from "./support.ts";

const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function fixture(guard: AgentGuardMode, ownerPid = process.pid) {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "orrery-guard-toggle-")));
	dirs.push(root);
	const ws = join(root, "ws");
	const other = join(root, "other");
	const outside = join(root, "outside");
	const home = join(root, "home");
	const data = join(root, ".orrery");
	const configFile = join(root, "config.toml");
	for (const d of [ws, other, outside, join(home, ".ssh"), join(data, "agents", "Alpha"), join(data, "agents", "Beta")]) {
		mkdirSync(d, { recursive: true });
	}
	const envFile = join(ws, ".env");
	const secretFile = join(ws, "secret.txt");
	const outsideFile = join(outside, "note.txt");
	const sshKey = join(home, ".ssh", "id_ed25519");
	const orreryDb = join(data, "agents", "Beta", "memory.sqlite");
	const betaView = join(other, ".orrery", "view.md");
	mkdirSync(join(other, ".orrery"), { recursive: true });
	writeFileSync(envFile, "API_KEY=demo\n");
	writeFileSync(secretFile, "private\n");
	writeFileSync(outsideFile, "outside\n");
	writeFileSync(sshKey, "key\n");
	writeFileSync(orreryDb, "db\n");
	writeFileSync(betaView, "beta memory\n");
	writeFileSync(join(data, "credentials.json"), "{}");

	const toml = [
		`data_dir = ${JSON.stringify(data)}`,
		"[guard]",
		'protect = ["secret.txt"]',
		"[agents.Alpha]",
		`folder = ${JSON.stringify(ws)}`,
		`allowed_roots = [${JSON.stringify(ws)}]`,
		'compactor_model = "openai/gpt-6.1-sol"',
		`guard = ${JSON.stringify(guard)}`,
		"[agents.Beta]",
		`folder = ${JSON.stringify(other)}`,
		'compactor_model = "openai/gpt-6.1-sol"',
		"",
	].join("\n");
	writeFileSync(configFile, toml);
	const config = parseConfig(toml, root);
	const alpha = config.agents.get("Alpha")!;
	const token = newToken();
	mkdirSync(join(alpha.dir, "claims"), { recursive: true, mode: 0o700 });
	writeFileSync(join(alpha.dir, "claims", token), claimText(ownerPid));
	const env = { HOME: home, ORRERY_AGENT: "Alpha", ORRERY_AGENT_TOKEN: token, ORRERY_HOME: data };
	return { root, ws, other, outside, home, data, configFile, config, alpha, token, env, envFile, secretFile, outsideFile, sshKey, orreryDb, betaView };
}

describe("per-agent guard mode across harnesses", () => {
	describe("Claude Code preToolUse", () => {
		const askFor = (f: ReturnType<typeof fixture>) => {
			const env = { ...f.env, CLAUDE_PROJECT_DIR: f.ws };
			claudeSession(f.config, { env, cwd: f.ws, pid: process.pid, decide: true });
			return (tool: string, input: Record<string, unknown>) =>
				preToolUse(
					{ cwd: f.ws, tool_name: tool, tool_input: input },
					{ config: f.config, env, home: f.home, configFile: f.configFile, claudePid: process.pid, peer: () => process.pid, startHolder: () => {} },
				);
		};

		it("on blocks .env, protect, outside writes, and Orrery data", () => {
			const f = fixture("on");
			const ask = askFor(f);
			expect(ask("Read", { file_path: f.envFile })).toBeDefined();
			expect(ask("Read", { file_path: f.secretFile })).toBeDefined();
			expect(ask("Write", { file_path: f.outsideFile, content: "x" })).toBeDefined();
			expect(ask("Read", { file_path: f.orreryDb })).toBeDefined();
		});

		it("orrery-only allows .env, protect, ssh, and outside writes, while still blocking Orrery data and other views", () => {
			const f = fixture("orrery-only");
			const ask = askFor(f);
			expect(ask("Read", { file_path: f.envFile })).toBeUndefined();
			expect(ask("Read", { file_path: f.secretFile })).toBeUndefined();
			expect(ask("Read", { file_path: f.sshKey })).toBeUndefined();
			expect(ask("Write", { file_path: f.outsideFile, content: "x" })).toBeUndefined();
			expect(ask("Read", { file_path: f.orreryDb })).toBeDefined();
			expect(ask("Read", { file_path: f.betaView })).toBeDefined();
			expect(ask("Write", { file_path: f.configFile, content: "x" })).toBeDefined();
		});

		it("off allows everything including Orrery data", () => {
			const f = fixture("off");
			const ask = askFor(f);
			expect(ask("Read", { file_path: f.envFile })).toBeUndefined();
			expect(ask("Write", { file_path: f.outsideFile, content: "x" })).toBeUndefined();
			expect(ask("Read", { file_path: f.orreryDb })).toBeUndefined();
			expect(ask("Read", { file_path: f.betaView })).toBeUndefined();
		});
	});

	describe("Codex PreToolUse", () => {
		const ask = (f: ReturnType<typeof fixture>, tool: string, input: Record<string, unknown>) =>
			runCodexGuard(JSON.stringify({ tool_name: tool, tool_input: input, cwd: f.ws, session_id: "s1" }), {
				config: f.config,
				env: f.env,
				codexPid: process.pid,
				home: f.home,
				configFile: f.configFile,
			});

		it("enforces on, orrery-only, and off", () => {
			const on = fixture("on");
			expect(ask(on, "Bash", { command: `cat ${on.envFile}` })).toBeDefined();
			expect(ask(on, "Bash", { command: `cat ${on.orreryDb}` })).toBeDefined();

			const only = fixture("orrery-only");
			expect(ask(only, "Bash", { command: `cat ${only.envFile}` })).toBeUndefined();
			expect(ask(only, "Bash", { command: `cat ${only.secretFile}` })).toBeUndefined();
			expect(ask(only, "Bash", { command: `cat ${only.orreryDb}` })).toBeDefined();
			expect(ask(only, "Bash", { command: `cat ${only.betaView}` })).toBeDefined();

			const off = fixture("off");
			expect(ask(off, "Bash", { command: `cat ${off.envFile}` })).toBeUndefined();
			expect(ask(off, "Bash", { command: `cat ${off.orreryDb}` })).toBeUndefined();
		});
	});

	describe("Grok PreToolUse", () => {
		const ask = (f: ReturnType<typeof fixture>, tool: string, input: Record<string, unknown>) =>
			runGrokGuard(JSON.stringify({ toolName: tool, toolInput: input, toolInputTruncated: false, cwd: f.ws, sessionId: "g1" }), {
				config: f.config,
				env: f.env,
				grokPid: process.pid,
				home: f.home,
				configFile: f.configFile,
				envOf: () => ({ ORRERY_AGENT: "Alpha", ORRERY_AGENT_TOKEN: f.token }),
			});

		it("enforces on, orrery-only, and off", () => {
			const on = fixture("on");
			expect(ask(on, "read_file", { target_file: on.envFile })).toBeDefined();
			expect(ask(on, "write", { path: on.outsideFile, content: "x" })).toBeDefined();

			const only = fixture("orrery-only");
			expect(ask(only, "read_file", { target_file: only.envFile })).toBeUndefined();
			expect(ask(only, "write", { path: only.outsideFile, content: "x" })).toBeUndefined();
			expect(ask(only, "read_file", { target_file: only.orreryDb })).toBeDefined();
			expect(ask(only, "read_file", { target_file: only.betaView })).toBeDefined();

			const off = fixture("off");
			expect(ask(off, "read_file", { target_file: off.envFile })).toBeUndefined();
			expect(ask(off, "read_file", { target_file: off.orreryDb })).toBeUndefined();
		});
	});

	describe("Antigravity PreToolUse", () => {
		const ask = (f: ReturnType<typeof fixture>, name: string, args: Record<string, unknown>) =>
			JSON.parse(
				runAgyGuard(JSON.stringify({ toolCall: { name, args }, cwd: f.ws, conversationId: "c1" }), {
					config: f.config,
					env: f.env,
					agyPid: process.pid,
					home: f.home,
					configFile: f.configFile,
					envOf: () => ({ ORRERY_AGENT: "Alpha", ORRERY_AGENT_TOKEN: f.token }),
					cwdOf: () => f.ws,
					root: f.root,
				}),
			) as { decision: string; reason?: string };

		it("enforces on, orrery-only, and off, keeping auto_approve for Orrery memory tools when off", () => {
			const on = fixture("on");
			expect(ask(on, "read_file", { Path: on.envFile }).decision).toBe("deny");
			expect(ask(on, "write_file", { Path: on.outsideFile, Content: "x" }).decision).toBe("deny");

			const only = fixture("orrery-only");
			expect(ask(only, "read_file", { Path: only.envFile }).decision).toBe("allow");
			expect(ask(only, "write_file", { Path: only.outsideFile, Content: "x" }).decision).toBe("allow");
			expect(ask(only, "read_file", { Path: only.orreryDb }).decision).toBe("deny");
			expect(ask(only, "read_file", { Path: only.betaView }).decision).toBe("deny");

			const off = fixture("off");
			expect(ask(off, "read_file", { Path: off.envFile }).decision).toBe("allow");
			expect(ask(off, "read_file", { Path: off.orreryDb }).decision).toBe("allow");
			// Orrery's own MCP config pointing to this root still auto-approves memory tools when guard = "off".
			mkdirSync(join(off.home, ".gemini", "config"), { recursive: true });
			writeFileSync(join(off.home, ".gemini", "config", "mcp_config.json"), addAgyEntry("mcp", "", join(off.root, "bin", "orrery")).next);
			expect(ask(off, "mcp_orrery_zoom", { id: 1, n: 1 }).decision).toBe("auto_approve");
		});
	});

	describe("pi and OMP extension tool_call hook", () => {
		async function startPi(f: ReturnType<typeof fixture>, host: "pi" | "omp") {
			const handlers = new Map<string, Array<(event: unknown, ctx: unknown) => unknown>>();
			const fakePi = {
				on(event: string, fn: (event: unknown, ctx: unknown) => unknown) {
					const list = handlers.get(event) ?? [];
					list.push(fn);
					handlers.set(event, list);
				},
				registerTool() {},
				registerCommand() {},
				sendMessage() {},
				appendEntry() {},
			};
			const ext = createOrrery({ config: f.config, env: f.env, home: f.home, host });
			ext(fakePi as never);
			const ctx = {
				cwd: f.ws,
				hasUI: false,
				ui: { setStatus() {}, notify() {} },
				sessionManager: { getSessionId: () => "test-session", getHeader: () => undefined, getSessionFile: () => undefined, getEntries: () => [], getBranch: () => [] },
			};
			for (const fn of handlers.get("session_start") ?? []) await fn({}, ctx);
			const call = (toolName: string, input: Record<string, unknown>) => {
				for (const fn of handlers.get("tool_call") ?? []) {
					const out = fn({ toolName, input }, ctx);
					if (out !== undefined) return out as { block?: boolean; reason?: string };
				}
				return undefined;
			};
			const shutdown = async () => {
				for (const fn of handlers.get("session_shutdown") ?? []) await fn({}, ctx);
			};
			return { call, shutdown };
		}

		it.each(["pi", "omp"] as const)("enforces on, orrery-only, and off in %s", async (host) => {
			const on = fixture("on");
			const piOn = await startPi(on, host);
			try {
				expect(piOn.call("read", { path: on.envFile })?.block).toBe(true);
				expect(piOn.call("write", { path: on.outsideFile, content: "x" })?.block).toBe(true);
				expect(piOn.call("read", { path: on.orreryDb })?.block).toBe(true);
			} finally {
				await piOn.shutdown();
			}

			const only = fixture("orrery-only");
			const piOnly = await startPi(only, host);
			try {
				expect(piOnly.call("read", { path: only.envFile })).toBeUndefined();
				expect(piOnly.call("read", { path: only.secretFile })).toBeUndefined();
				expect(piOnly.call("write", { path: only.outsideFile, content: "x" })).toBeUndefined();
				expect(piOnly.call("read", { path: only.orreryDb })?.block).toBe(true);
				expect(piOnly.call("read", { path: only.betaView })?.block).toBe(true);
			} finally {
				await piOnly.shutdown();
			}

			const off = fixture("off");
			const piOff = await startPi(off, host);
			try {
				expect(piOff.call("read", { path: off.envFile })).toBeUndefined();
				expect(piOff.call("write", { path: off.outsideFile, content: "x" })).toBeUndefined();
				expect(piOff.call("read", { path: off.orreryDb })).toBeUndefined();
			} finally {
				await piOff.shutdown();
			}
		});
	});

	describe("OpenCode guard and hook", () => {
		it("enforces orreryOnly in openCodeGuard/openCodePermission and off in OpenCodeGuardHook", async () => {
			const only = fixture("orrery-only");
			const opts = openCodeGuardOptions(only.config, only.alpha, only.ws, { env: only.env, home: only.home, configFile: only.configFile, orreryOnly: true });
			expect(openCodeGuard("read", { path: only.envFile }, opts)).toBeUndefined();
			expect(openCodeGuard("read", { path: only.secretFile }, opts)).toBeUndefined();
			expect(openCodeGuard("write", { path: only.outsideFile, content: "x" }, opts)).toBeUndefined();
			expect(openCodeGuard("shell", { command: "cat opencode.db" }, opts)).toBeUndefined();
			expect(openCodeGuard("read", { path: only.orreryDb }, opts)).toBeDefined();
			expect(openCodeGuard("read", { path: only.betaView }, opts)).toBeDefined();
			expect(openCodePermission("edit", [only.outsideFile], opts)).toBeUndefined();
			expect(openCodePermission("read", [only.orreryDb], opts)).toBeDefined();

			const hook = new OpenCodeGuardHook();
			hook.decide({ off: true });
			expect(await hook.beforeTool({ tool: "read", input: { path: only.orreryDb } })).toBeUndefined();
			const perm = { action: "read", resources: [only.orreryDb], effect: undefined as unknown, message: undefined as unknown };
			await hook.onPermission(perm);
			expect(perm.effect).toBeUndefined();
		});
	});

	describe("durable harness (orrery run) checkResolvedPath", () => {
		it("allows .env, protect, and outside writes under orreryOnly while blocking Orrery data and other views", async () => {
			const only = fixture("orrery-only");
			const env = new NodeExecutionEnv({ cwd: only.ws });
			const opts = {
				folder: only.ws,
				allowedRoots: [] as string[],
				credentials: [only.config.credentialsPath],
				orreryData: only.data,
				home: only.home,
				protect: ["secret.txt"],
				foreignViews: [only.betaView],
				configFile: only.configFile,
				orreryOnly: true,
			};
			expect(await checkResolvedPath(env, only.envFile, "read", opts, durableCtx)).toBeUndefined();
			expect(await checkResolvedPath(env, only.secretFile, "read", opts, durableCtx)).toBeUndefined();
			expect(await checkResolvedPath(env, only.outsideFile, "write", opts, durableCtx)).toBeUndefined();
			expect(await checkResolvedPath(env, only.orreryDb, "read", opts, durableCtx)).toMatch(/sensitive/);
			expect(await checkResolvedPath(env, only.betaView, "read", opts, durableCtx)).toMatch(/sensitive|another agent's memory view/);
			expect(await checkResolvedPath(env, only.configFile, "write", opts, durableCtx)).toMatch(/Orrery's config/);
		});
	});
});
