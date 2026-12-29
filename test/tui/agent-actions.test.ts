import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseConfig } from "../../src/agent/config.ts";
import { setAgentKey } from "../../src/agent/config-edit.ts";
import { instructionsTemplate } from "../../src/agent/instructions.ts";
import { applyFix, type LaunchPlan } from "../../src/agent/launch.ts";
import { checkGrokSettings } from "../../src/grok/settings.ts";
import { saveKey } from "../../src/agent/logins.ts";
import { summarySources } from "../../src/agent/summary-sources.ts";
import type { CompactorTarget } from "../../src/agent/summary-text.ts";
import type { ToolCheck } from "../../src/agent/tools.ts";
import { agentsPage } from "../../src/tui/pages/agents.ts";
import { tempDir } from "../agent/support.ts";
import { answer, fakeDeps, keys, makeApp, row, screen, settle, typed } from "./support.ts";
import { writeSetupMarker } from "../../src/claude/view-file.ts";

const ENTER = "\r";
const DOWN = "\x1b[B";
const ESC = "\x1b";
const dirs: string[] = [];
beforeEach(() => {
	for (const name of ["OPENAI_API_KEY", "ANTHROPIC_API_KEY", "GEMINI_API_KEY", "OPENROUTER_API_KEY"]) vi.stubEnv(name, "");
});
afterEach(() => {
	vi.unstubAllEnvs();
	for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const tool = (id: ToolCheck["id"], fields: Partial<ToolCheck> = {}): ToolCheck => ({ id, label: { pi: "pi", "claude-code": "Claude Code", codex: "Codex", omp: "OMP", opencode: "OpenCode", grok: "Grok", antigravity: "Antigravity", ori: "Ori", wrangler: "wrangler" }[id], path: `/bin/${id}`, version: id === "codex" ? "codex-cli 0.162.1" : id === "opencode" ? "opencode v2.0.30" : "1", wiring: id === "codex" || id === "opencode" || id === "grok" ? "memory" : "installed", detail: "", ...fields });

/** Summary sources with an Anthropic key saved, in a temp folder (offline: listing models makes no call). */
async function anthropicSources() {
	const dir = tempDir("orrery-tui-src-");
	dirs.push(dir);
	const sources = summarySources(parseConfig(`data_dir = ${JSON.stringify(dir)}\n`, dir));
	await saveKey(sources, "anthropic", "sk-ant-test");
	return sources;
}

describe("L launch", () => {
	it("opens Codex with Orrery's hooks, memory tools and instructions once the hook check passes, and reports the way back", async () => {
		const plans: LaunchPlan[] = [];
		const checked: LaunchPlan[] = [];
		const deps = fakeDeps(
			{ tools: () => [tool("pi"), tool("claude-code"), tool("codex")], codexCheck: async (plan) => (checked.push(plan), { ok: true }), launch: async (plan) => (plans.push(plan), { code: 0, signal: null }) },
			[row({ name: "Alpha", tool: "codex", folder: "/" })],
		);
		const app = makeApp(deps, [agentsPage]);
		keys(app, "L");
		await answer(app, "Open Alpha where?", DOWN, ENTER);
		await app.idle();
		expect(checked).toHaveLength(1);
		expect(plans).toHaveLength(1);
		const plan = plans[0] as LaunchPlan;
		expect(plan).toMatchObject({ tool: "codex", command: "/bin/codex", env: { ORRERY_AGENT: "Alpha" }, codex: { path: "/bin/codex", version: "0.162.1" } });
		expect(plan.args[0]).toBe("--no-daemon");
		expect(plan.args.some((arg) => arg.startsWith("hooks.state="))).toBe(true);
		expect(plan.args.some((arg) => arg.startsWith("mcp_servers.orrery="))).toBe(true);
		expect(screen(app)).toContain("Back from Codex (Alpha).");
	});

	it("asks about Codex's hooks before any launch step: a no makes no folder", async () => {
		const here = tempDir("orrery-tui-here-");
		dirs.push(here);
		const missing = join(here, "not-yet");
		const fixes: string[] = [];
		const config = parseConfig(`data_dir = "/d"\n[agents.Alpha]\nfolder = ${JSON.stringify(missing)}\ntool = "codex"\ncompactor_model = "openai/gpt-6.1-sol"\n`, "/d");
		const deps = fakeDeps(
			{ cwd: here, loadConfig: () => config, tools: () => [tool("pi"), tool("codex")], codexCheck: async () => ({ ok: false, text: "Orrery's hooks don't load in Codex 0.163.0: x." }), applyFix: (fix) => (fixes.push(fix), "fixed") },
			[row({ name: "Alpha", tool: "codex", folder: missing })],
		);
		const app = makeApp(deps, [agentsPage]);
		keys(app, "L");
		await answer(app, "Open Alpha where?", DOWN, ENTER);
		// The hook question comes first, before "does not exist. Create it?".
		await answer(app, "Orrery's hooks don't load", "n");
		await app.idle();
		expect(fixes).toEqual([]);
		expect(deps.launched).toEqual([]);
		expect(screen(app)).toContain("Not launched.");
	});

	it("when Orrery's hooks don't load in Codex: says so and asks, default no; yes starts plain Codex, unrecorded", async () => {
		const plans: LaunchPlan[] = [];
		const text = "Orrery's hooks don't load in Codex 0.163.0: Codex lists no Stop hook from Orrery. Without them a session has no memory and no guard.";
		const deps = fakeDeps(
			{ tools: () => [tool("pi"), tool("claude-code"), tool("codex")], codexCheck: async () => ({ ok: false, text }), launch: async (plan) => (plans.push(plan), { code: 0, signal: null }) },
			[row({ name: "Alpha", tool: "codex", folder: "/" })],
		);
		const app = makeApp(deps, [agentsPage]);
		for (const no of ["n", "\x1b"]) {
			keys(app, "L");
			await answer(app, "Open Alpha where?", DOWN, ENTER);
			await answer(app, "Orrery's hooks don't load in Codex 0.163.0");
			expect(screen(app)).toContain("Start Codex without Orrery anyway? The session won't be recorded and the guard will be off.");
			keys(app, no);
			await app.idle();
			expect(plans).toEqual([]);
			expect(screen(app)).toContain("Not launched.");
		}
		keys(app, "L");
		await answer(app, "Open Alpha where?", DOWN, ENTER);
		await answer(app, "Orrery's hooks don't load", "y");
		await app.idle();
		expect(plans).toHaveLength(1);
		// Plain Codex: none of Orrery's flags, and not as the agent.
		expect(plans[0]).toMatchObject({ command: "/bin/codex", args: [], env: {}, withoutOrrery: true });
		expect(plans[0]?.codex).toBeUndefined();
		expect(screen(app)).toContain("Back from Codex (Alpha), started without Orrery: that session was not recorded.");
	});

	it("when the hooks' shell prints at startup: says so and asks, default no; yes opens Codex as the agent all the same", async () => {
		const plans: LaunchPlan[] = [];
		const text = "Codex runs Orrery's hooks through /bin/zsh -c, which prints when it starts (most likely from /home/u/.zshenv).";
		const deps = fakeDeps(
			{ tools: () => [tool("pi"), tool("claude-code"), tool("codex")], codexCheck: async () => ({ ok: false, text, noisyShell: true, question: "Start Codex anyway?" }), launch: async (plan) => (plans.push(plan), { code: 0, signal: null }) },
			[row({ name: "Alpha", tool: "codex", folder: "/" })],
		);
		const app = makeApp(deps, [agentsPage]);
		keys(app, "L");
		await answer(app, "Open Alpha where?", DOWN, ENTER);
		await answer(app, "Codex runs Orrery's hooks through /bin/zsh");
		expect(screen(app)).toContain("Start Codex anyway?");
		expect(screen(app)).not.toContain("without Orrery");
		keys(app, "n");
		await app.idle();
		expect(plans).toEqual([]);
		expect(screen(app)).toContain("Not launched.");
		keys(app, "L");
		await answer(app, "Open Alpha where?", DOWN, ENTER);
		await answer(app, "Codex runs Orrery's hooks", "y");
		await app.idle();
		expect(plans).toHaveLength(1);
		// As the agent, with Orrery's flags.
		expect(plans[0]).toMatchObject({ command: "/bin/codex", env: { ORRERY_AGENT: "Alpha" }, codex: { path: "/bin/codex" } });
		expect(plans[0]?.withoutOrrery).toBeUndefined();
		expect(screen(app)).toContain("Back from Codex (Alpha).");
	});

	it("opens OpenCode with --standalone and Orrery's plugin once the plugin check passes; the token goes to a file", async () => {
		const home = tempDir("orrery-tui-opencode-");
		dirs.push(home);
		vi.stubEnv("ORRERY_HOME", home);
		const plans: LaunchPlan[] = [];
		const checked: LaunchPlan[] = [];
		const deps = fakeDeps(
			{
				tools: () => [tool("pi"), tool("codex"), tool("opencode")],
				codexCheck: async () => { throw new Error("must not ask Codex"); },
				opencodeCheck: async (plan) => (checked.push(plan), { ok: true }),
				launch: async (plan) => (plans.push(plan), { code: 0, signal: null }),
			},
			[row({ name: "Alpha", tool: "opencode", folder: "/" })],
		);
		const app = makeApp(deps, [agentsPage]);
		keys(app, "L");
		await answer(app, "Open Alpha where?", DOWN, ENTER);
		await app.idle();
		expect(checked).toHaveLength(1);
		expect(plans).toHaveLength(1);
		const plan = plans[0] as LaunchPlan;
		expect(plan).toMatchObject({ tool: "opencode", command: "/bin/opencode", args: ["--standalone", "/"], unsetEnv: ["ORRERY_AGENT", "ORRERY_AGENT_TOKEN"], opencode: { path: "/bin/opencode", version: "2.0.30" } });
		expect(Object.keys(plan.env)).toEqual(["OPENCODE_CONFIG_CONTENT"]);
		expect(plan.opencode?.tokenFile.startsWith(join(home, "tokens"))).toBe(true);
		// Written for the launch, removed after it.
		expect(readdirSync(join(home, "tokens"))).toEqual([]);
		expect(screen(app)).toContain("Back from OpenCode (Alpha).");
	});

	it("when Orrery's plugin doesn't load in OpenCode: says so and asks, default no; yes starts plain OpenCode, unrecorded", async () => {
		const home = tempDir("orrery-tui-opencode-");
		dirs.push(home);
		vi.stubEnv("ORRERY_HOME", home);
		const plans: LaunchPlan[] = [];
		const text = "Orrery's plugin doesn't load in OpenCode 2.0.31: OpenCode could not load Orrery's plugin (x). Without it a session has no memory and no guard.";
		const deps = fakeDeps(
			{ tools: () => [tool("pi"), tool("opencode")], opencodeCheck: async () => ({ ok: false, text }), launch: async (plan) => (plans.push(plan), { code: 0, signal: null }) },
			[row({ name: "Alpha", tool: "opencode", folder: "/" })],
		);
		const app = makeApp(deps, [agentsPage]);
		keys(app, "L");
		await answer(app, "Open Alpha where?", DOWN, ENTER);
		await answer(app, "Orrery's plugin doesn't load in OpenCode 2.0.31");
		expect(screen(app)).toContain("Start OpenCode without Orrery anyway? The session won't be recorded and the guard will be off.");
		keys(app, "n");
		await app.idle();
		expect(plans).toEqual([]);
		expect(screen(app)).toContain("Not launched.");
		keys(app, "L");
		await answer(app, "Open Alpha where?", DOWN, ENTER);
		await answer(app, "Orrery's plugin doesn't load", "y");
		await app.idle();
		expect(plans).toHaveLength(1);
		// Plain OpenCode: no --standalone, no plugin, no token, and not as the agent.
		expect(plans[0]).toMatchObject({ command: "/bin/opencode", args: [], env: {}, withoutOrrery: true });
		expect(plans[0]?.opencode).toBeUndefined();
		expect(existsSync(join(home, "tokens"))).toBe(false);
		expect(screen(app)).toContain("Back from OpenCode (Alpha), started without Orrery: that session was not recorded.");
	});

	it("asks before a second session on an open agent; no cancels", async () => {
		const deps = fakeDeps({ tools: () => [tool("pi"), tool("claude-code"), tool("codex")] }, [row({ name: "Alpha", folder: "/", state: "open", openIn: "pi" })]);
		const app = makeApp(deps, [agentsPage]);
		keys(app, "l");
		await answer(app, "Open Alpha where?", DOWN, ENTER);
		await answer(app, "already open in pi", "n");
		await app.idle();
		expect(deps.launched).toEqual([]);
		expect(screen(app)).toContain("Not launched.");
	});

	it("starts plain Codex on an open agent without asking about a second session: it opens no agent", async () => {
		const plans: LaunchPlan[] = [];
		const deps = fakeDeps(
			{ tools: () => [tool("pi"), tool("codex")], codexCheck: async () => ({ ok: false, text: "Orrery's hooks don't load in Codex 0.163.0: x." }), launch: async (plan) => (plans.push(plan), { code: 0, signal: null }) },
			[row({ name: "Alpha", tool: "codex", folder: "/", state: "open", openIn: "pi" })],
		);
		const app = makeApp(deps, [agentsPage]);
		keys(app, "L");
		await answer(app, "Open Alpha where?", DOWN, ENTER);
		await answer(app, "Orrery's hooks don't load", "y");
		await app.idle();
		expect(plans).toHaveLength(1);
		expect(plans[0]).toMatchObject({ withoutOrrery: true, steps: [] });
		expect(screen(app)).toContain("Back from Codex (Alpha), started without Orrery: that session was not recorded.");
	});

	it("reports a tool that exits with an error, and one that is not on PATH", async () => {
		const deps = fakeDeps({ tools: () => [tool("pi"), tool("claude-code"), tool("codex")], launch: async () => ({ code: 2, signal: null }) }, [row({ name: "Alpha", folder: "/" })]);
		const app = makeApp(deps, [agentsPage]);
		keys(app, "L");
		await answer(app, "Open Alpha where?", DOWN, ENTER);
		await app.idle();
		expect(screen(app)).toContain("pi exited with code 2.");
		const none = makeApp(fakeDeps({ tools: () => [tool("pi", { path: undefined }), tool("claude-code"), tool("codex")] }, [row({ name: "Alpha", folder: "/" })]), [agentsPage]);
		keys(none, "L");
		await answer(none, "Open Alpha where?", DOWN, ENTER);
		await none.idle();
		expect(screen(none)).toContain("pi is not on PATH");
	});

	it("asks about Grok's settings, then to connect Orrery to Grok, before a Grok launch: no launches nothing and changes nothing, yes connects it, then opens Grok", async () => {
		// Grok's folder for this test alone: empty, so Orrery's side of Grok is missing there.
		const grok = tempDir("orrery-tui-grok-");
		dirs.push(grok);
		vi.stubEnv("GROK_HOME", grok);
		const fixes: string[] = [];
		const shown: unknown[] = [];
		const plans: LaunchPlan[] = [];
		const deps = fakeDeps(
			{
				tools: () => [tool("pi"), tool("grok", { wiring: "missing", detail: `no ${join(grok, "hooks", "orrery.json")}; tested with Grok 1.0.70` })],
				applyFix: (fix, _config, _row, _tools, _cwd, settings) => (fixes.push(fix), shown.push(settings), "fixed"),
				launch: async (plan) => (plans.push(plan), { code: 0, signal: null }),
			},
			[row({ name: "Alpha", tool: "grok", folder: "/" })],
		);
		const app = makeApp(deps, [agentsPage]);
		// No record of approved Grok settings yet: that list and question come first, and a no launches nothing.
		keys(app, "L");
		await answer(app, "Open Alpha where?", DOWN, ENTER);
		await answer(app, "Grok's settings");
		expect(screen(app)).toContain("Orrery now checks Grok's settings at each launch. Grok loads these now:");
		keys(app, ENTER);
		await answer(app, "Approve Grok's current settings? [Y/n]", "n");
		await app.idle();
		expect([fixes, plans]).toEqual([[], []]);
		expect(screen(app)).toContain("Not launched.");
		// A yes approves the list it showed; then the connect question, whose no launches nothing and changes nothing.
		keys(app, "L");
		await answer(app, "Open Alpha where?", DOWN, ENTER);
		await answer(app, "Grok's settings", ENTER);
		await answer(app, "Approve Grok's current settings? [Y/n]", "y");
		await answer(app, "Done", ENTER);
		await answer(app, "Connect Orrery to Grok now?", "n");
		await app.idle();
		expect([fixes, plans]).toEqual([["approve-grok-settings"], []]);
		expect(shown[0]).toBeDefined();
		expect(screen(app)).toContain("Not launched.");
		expect(readdirSync(grok)).toEqual([]);
		fixes.length = 0;
		// (This fake approves nothing, so the question comes again.)
		keys(app, "L");
		await answer(app, "Open Alpha where?", DOWN, ENTER);
		await answer(app, "Grok's settings", ENTER);
		await answer(app, "Approve Grok's current settings? [Y/n]", "y");
		await answer(app, "Done", ENTER);
		await answer(app, "Orrery's hooks for Grok are not installed, so this session won't record", "y");
		await answer(app, "Done", ENTER);
		await app.idle();
		expect(fixes).toEqual(["approve-grok-settings", "install-grok"]);
		expect(plans).toHaveLength(1);
		expect(plans[0]).toMatchObject({ tool: "grok", command: "/bin/grok", env: { ORRERY_AGENT: "Alpha" } });
		expect(screen(app)).toContain("Back from Grok (Alpha).");
	});

	it("on a 30-row terminal, lists Grok's settings in a dialog that scrolls, then asks the question alone with its answers on screen; a yes approves the list shown, Esc on the list is a no", async () => {
		const grok = tempDir("orrery-tui-grok-");
		const data = tempDir("orrery-tui-data-");
		const here = tempDir("orrery-tui-here-");
		dirs.push(grok, data, here);
		vi.stubEnv("GROK_HOME", grok);
		mkdirSync(join(grok, "hooks"));
		const hookFile = (program: string) => JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: "command", command: program, args: [] }] }] } });
		for (let i = 0; i < 25; i++) writeFileSync(join(grok, "hooks", `h${String(i).padStart(2, "0")}.json`), hookFile(`/nowhere/h${i}`));
		const config = parseConfig(`data_dir = ${JSON.stringify(data)}\n[agents.Alpha]\nfolder = ${JSON.stringify(here)}\ntool = "grok"\ncompactor_model = "openai/gpt-6.1-sol"\n`, data);
		const plans: LaunchPlan[] = [];
		const deps = fakeDeps(
			{
				cwd: here,
				loadConfig: () => config,
				tools: () => [tool("pi"), tool("grok")],
				// The launch's own fix: the approval is saved in the config's data folder.
				applyFix: (fix, c, r, t, cwd, shown) => applyFix(fix, c, r, t, { ...(cwd === undefined ? {} : { cwd }), ...(shown === undefined ? {} : { shown }) }),
				launch: async (plan) => (plans.push(plan), { code: 0, signal: null }),
			},
			[row({ name: "Alpha", tool: "grok", folder: here })],
		);
		expect(deps.rows()).toBe(30);
		const record = join(data, "grok-settings.json");
		const app = makeApp(deps, [agentsPage]);
		// Esc on the list is a no: nothing approved, nothing opened.
		keys(app, "L");
		await answer(app, "Grok's settings", ESC);
		await app.idle();
		expect([plans, existsSync(record)]).toEqual([[], false]);
		expect(screen(app)).toContain("Not launched.");
		// The list scrolls to its end; Enter goes on to the question, alone, its answers on screen.
		keys(app, "L");
		await answer(app, "Grok's settings");
		expect(screen(app)).toContain("Orrery now checks Grok's settings at each launch. Grok loads these now:");
		for (let i = 0; i < 30; i++) keys(app, DOWN);
		expect(screen(app)).toMatch(/ {2}…and \d+ more \(orrery grok-settings lists them all\)/);
		keys(app, ENTER);
		await answer(app, "Approve Grok's current settings? [Y/n]");
		expect(screen(app)).toContain("Approve Grok's current settings? [Y/n]");
		expect(screen(app)).toContain("y yes · n no");
		// A hook file arrives while the question is up: a yes approves the list that was shown, not it.
		const later = join(grok, "hooks", "later.json");
		writeFileSync(later, hookFile("/nowhere/later"));
		keys(app, "y");
		await answer(app, "Done", ENTER);
		await app.idle();
		expect(plans).toHaveLength(1);
		const check = checkGrokSettings(data, process.env, here);
		expect(check.state === "changed" ? check.changes.map((change) => change.line) : check.state).toEqual([`added    hook file ${later} (Stop; runs later)`]);
	});
});

describe("Enter opens an agent", () => {
	const alpha = (folder: string, data = "/d") => parseConfig(`data_dir = ${JSON.stringify(data)}\n[agents.Alpha]\nfolder = ${JSON.stringify(folder)}\ncompactor_model = "openai/gpt-6.1-sol"\n`, data);
	const scratch = (prefix: string) => {
		const dir = tempDir(prefix);
		dirs.push(dir);
		return dir;
	};

	it("asks here or its folder when Orrery runs elsewhere, and starts the tool there with ORRERY_AGENT", async () => {
		const here = scratch("orrery-tui-here-");
		const folder = scratch("orrery-tui-folder-");
		const plans: LaunchPlan[] = [];
		const deps = fakeDeps({ cwd: here, loadConfig: () => alpha(folder), tools: () => [tool("pi"), tool("claude-code"), tool("codex")], launch: async (plan) => (plans.push(plan), { code: 0, signal: null }) }, [row({ name: "Alpha", folder: folder })]);
		const app = makeApp(deps, [agentsPage]);
		keys(app, ENTER);
		await answer(app, "Open Alpha where?");
		expect(screen(app)).toContain(`here (${here})`);
		expect(screen(app)).toContain(`its folder (${folder})`);
		keys(app, ENTER);
		await app.idle();
		expect(plans.map((plan) => [plan.cwd, plan.env.ORRERY_AGENT])).toEqual([[here, "Alpha"]]);
		expect(plans[0]?.env.ORRERY_AGENT_TOKEN).toMatch(/^[0-9a-f]{32}$/);
		expect(screen(app)).toContain("Back from pi (Alpha).");
		// Its folder, the second answer; Esc opens nothing.
		keys(app, "L");
		await answer(app, "Open Alpha where?", DOWN, ENTER);
		await app.idle();
		keys(app, ENTER);
		await answer(app, "Open Alpha where?", "\x1b");
		await app.idle();
		expect(plans.map((plan) => plan.cwd)).toEqual([here, folder]);
	});

	it("opens in its folder without asking when Orrery runs there or below, and here for an agent with no folder", async () => {
		const folder = scratch("orrery-tui-folder-");
		const plans: LaunchPlan[] = [];
		const launch = async (plan: LaunchPlan) => (plans.push(plan), { code: 0, signal: null });
		const inFolder = makeApp(fakeDeps({ cwd: folder, loadConfig: () => alpha(folder), tools: () => [tool("pi")], launch }, [row({ name: "Alpha", folder: folder })]), [agentsPage]);
		keys(inFolder, ENTER);
		await inFolder.idle();
		const below = makeApp(fakeDeps({ cwd: join(folder, "sub"), loadConfig: () => alpha(folder), tools: () => [tool("pi")], launch }, [row({ name: "Alpha", folder: folder })]), [agentsPage]);
		keys(below, "L");
		await below.idle();
		const here = scratch("orrery-tui-here-");
		const nomad = parseConfig(`data_dir = "/d"\n[agents.Alpha]\ncompactor_model = "openai/gpt-6.1-sol"\n`, "/d");
		const bare = makeApp(fakeDeps({ cwd: here, loadConfig: () => nomad, tools: () => [tool("pi")], launch }, [row({ name: "Alpha", folder: undefined })]), [agentsPage]);
		keys(bare, ENTER);
		await bare.idle();
		expect(plans.map((plan) => plan.cwd)).toEqual([folder, folder, here]);
	});

	it("offers to create the folder it opens in, and the fix makes that folder", async () => {
		const here = scratch("orrery-tui-here-");
		const missing = join(scratch("orrery-tui-folder-"), "not-yet");
		const fixes: [string, string | undefined][] = [];
		const deps = fakeDeps({ cwd: here, loadConfig: () => alpha(missing), tools: () => [tool("pi")], applyFix: (fix, _config, _row, _tools, cwd) => (fixes.push([fix, cwd]), "fixed") }, [row({ name: "Alpha", folder: missing })]);
		const app = makeApp(deps, [agentsPage]);
		keys(app, ENTER);
		await answer(app, "Open Alpha where?", DOWN, ENTER);
		await answer(app, "does not exist", "y");
		await answer(app, "Done", ENTER);
		await app.idle();
		expect(fixes).toEqual([["create-folder", missing]]);
		expect(deps.launched).toEqual(["Alpha"]);
	});

	it("refuses Claude Code here for an agent set up the file way, before it asks anything more", async () => {
		const here = scratch("orrery-tui-here-");
		const folder = scratch("orrery-tui-folder-");
		const data = scratch("orrery-tui-data-");
		writeSetupMarker(alpha(folder, data).agents.get("Alpha")!.dir, folder, "CLAUDE.md");
		const deps = fakeDeps({ cwd: here, loadConfig: () => alpha(folder, data), tools: () => [tool("claude-code")] }, [row({ name: "Alpha", tool: "claude-code", folder: folder })]);
		const app = makeApp(deps, [agentsPage]);
		keys(app, ENTER);
		await answer(app, "Open Alpha where?", ENTER);
		await app.idle();
		expect(screen(app)).toContain("Claude Code opens Alpha outside its folder only through the Orrery mod");
		expect(deps.launched).toEqual([]);
	});

	it("i shows the agent's page from the list; Enter there opens it", async () => {
		const folder = scratch("orrery-tui-folder-");
		const plans: LaunchPlan[] = [];
		const deps = fakeDeps({ cwd: folder, loadConfig: () => alpha(folder), tools: () => [tool("pi")], launch: async (plan) => (plans.push(plan), { code: 0, signal: null }) }, [row({ name: "Alpha", folder: folder })]);
		const app = makeApp(deps, [agentsPage]);
		keys(app, "i");
		expect(screen(app)).toContain("Enter open · c continue · o open with · s settings · Space actions · m model · e instructions · b browse · Esc back");
		keys(app, ENTER);
		await app.idle();
		expect(plans.map((plan) => plan.cwd)).toEqual([folder]);
		keys(app, "u");
		await app.idle();
		expect(plans).toHaveLength(2);
		expect(plans[1]?.args).toEqual(["--continue"]);
	});
});

describe("E instructions", () => {
	const alpha = (data: string) => parseConfig(`data_dir = ${JSON.stringify(data)}\n[agents.Alpha]\nfolder = "/w/alpha"\ncompactor_model = "openai/gpt-6.1-sol"\n`, data);

	it("E writes the template when there are none, and opens the instructions in the editor", async () => {
		const data = tempDir("orrery-tui-data-");
		dirs.push(data);
		const edited: string[] = [];
		const deps = fakeDeps({ loadConfig: () => alpha(data), edit: async (path) => (edited.push(path), { code: 0, signal: null }) });
		const app = makeApp(deps, [agentsPage]);
		keys(app, "E");
		await app.idle();
		const path = join(data, "agents", "Alpha", "instructions.md");
		expect(edited).toEqual([path]);
		expect(readFileSync(path, "utf8")).toBe(instructionsTemplate("Alpha"));
		expect(screen(app)).toContain("Saved Alpha's instructions.");
	});

	it("writes nothing where there is no editor (the demo)", async () => {
		const data = tempDir("orrery-tui-data-");
		dirs.push(data);
		const app = makeApp(fakeDeps({ loadConfig: () => alpha(data), edit: undefined }), [agentsPage]);
		keys(app, "E");
		await app.idle();
		expect(screen(app)).toContain("Editing instructions is unavailable here.");
		expect(existsSync(join(data, "agents"))).toBe(false);
	});

	it("keeps instructions that are there, says when an open agent reads them, and how the editor failed", async () => {
		const data = tempDir("orrery-tui-data-");
		dirs.push(data);
		const path = join(data, "agents", "Alpha", "instructions.md");
		let exit: { code: number | null; signal: NodeJS.Signals | null } = { code: 0, signal: null };
		const open = makeApp(fakeDeps({ loadConfig: () => alpha(data), edit: async () => exit }, [row({ name: "Alpha", state: "open", openIn: "claude-code", tool: "claude-code" })]), [agentsPage]);
		keys(open, "e");
		await open.idle();
		expect(screen(open)).toContain("Saved. Alpha reads them at its next session.");
		writeFileSync(path, "Mine.\n");
		exit = { code: 1, signal: null };
		keys(open, "E");
		await open.idle();
		expect(screen(open)).toContain("The editor exited with code 1; the file is as it left it.");
		expect(readFileSync(path, "utf8")).toBe("Mine.\n");
	});
});

describe("M summary model", () => {
	it("walks the picker, test-calls, and applies through the agent's target", async () => {
		const sources = await anthropicSources();
		const applied: unknown[] = [];
		const target: CompactorTarget = {
			current: () => ({ choice: { provider: "openai", modelId: "gpt-6.1-sol", thinking: "low" }, source: "config" }),
			configured: () => ({ provider: "openai", modelId: "gpt-6.1-sol", thinking: "low" }),
			apply: async (choice) => {
				applied.push(choice);
				return "summaries: anthropic/claude-haiku-4-5 (off) · set in chat";
			},
		};
		const tested: unknown[] = [];
		let report: ((message: string) => void) | undefined;
		const deps = fakeDeps({ sources: async () => sources, target: (_config, _agent, onReport) => { report = onReport; return target; }, testChoice: async (_s, choice) => (tested.push(choice), { ok: true as const }) });
		const app = makeApp(deps, [agentsPage]);
		keys(app, "M");
		await answer(app, "Summaries from:", ENTER);
		await answer(app, "Anthropic model:", ...typed("haiku-4-5"), ENTER);
		await answer(app, "Thinking", ...typed("off"), ENTER);
		await app.idle();
		expect(tested).toEqual([{ provider: "anthropic", modelId: "claude-haiku-4-5", thinking: "off" }]);
		expect(applied).toEqual([{ provider: "anthropic", modelId: "claude-haiku-4-5", thinking: "off" }]);
		expect(screen(app)).toContain("summaries: anthropic/claude-haiku-4-5 (off) · set in chat");
		expect(report).toBeDefined();
		report?.("Test: unsaved local turns were kept aside");
		expect(screen(app)).toContain("unsaved local turns were kept aside");
	});

	it("keeps the old model when the test call fails, and offers the way back to the config's model", async () => {
		const sources = await anthropicSources();
		const applied: unknown[] = [];
		const target: CompactorTarget = {
			current: () => ({ choice: { provider: "anthropic", modelId: "claude-opus-5", thinking: "low" }, source: "chat" }),
			configured: () => ({ provider: "openai", modelId: "gpt-6.1-sol", thinking: "low" }),
			apply: async (choice) => (applied.push(choice), "applied"),
		};
		const deps = fakeDeps({ sources: async () => sources, target: () => target, testChoice: async () => ({ ok: false as const, reason: "the Anthropic key was refused" }) });
		const app = makeApp(deps, [agentsPage]);
		keys(app, "M");
		await answer(app, "Summaries from:", ...typed("back"), ENTER);
		await app.idle();
		expect(applied).toEqual([]);
		expect(screen(app)).toContain("Not switched: the Anthropic key was refused. Still on anthropic/claude-opus-5.");
	});
});

describe("M summary model: OpenCode's models", () => {
	it("says OpenCode's models are chosen inside OpenCode, and changes nothing", async () => {
		const sources = await anthropicSources();
		const applied: unknown[] = [];
		const tested: unknown[] = [];
		const target: CompactorTarget = {
			current: () => ({ choice: { provider: "opencode", modelId: "anthropic/claude-sonnet-4-5", thinking: "off" }, source: "chat" }),
			configured: () => ({ provider: "openai", modelId: "gpt-6.1-sol", thinking: "low" }),
			apply: async (choice) => (applied.push(choice), "applied"),
		};
		const deps = fakeDeps({ sources: async () => sources, target: () => target, testChoice: async (_s, choice) => (tested.push(choice), { ok: true as const }) });
		const app = makeApp(deps, [agentsPage]);
		keys(app, "M");
		await answer(app, "Summaries from:", ...typed("OpenCode"), ENTER);
		await app.idle();
		expect(screen(app)).toContain("OpenCode's models are picked inside OpenCode: open Alpha there, then /compactor.");
		expect([applied, tested]).toEqual([[], []]);
	});
});

describe("S settings", () => {
	it("changes summary jobs and the tool in the config, keeping the rest", async () => {
		const deps = fakeDeps();
		const app = makeApp(deps, [agentsPage]);
		keys(app, "s");
		await answer(app, "change which setting", ...typed("Advanced"), ENTER);
		await answer(app, "advanced settings", ...typed("jobs"), ENTER);
		await answer(app, "Summary jobs", "\x15", ...typed("8"), ENTER);
		await app.idle();
		expect(deps.edits.at(-1)).toContain('[agents.Alpha]\nfolder = "/w/alpha"\ncompactor_model = "openai/gpt-6.1-sol"\ncompactor_jobs = 8\n');
		expect(screen(app)).toContain("Saved. It applies when Alpha next opens.");
		keys(app, "s");
		await answer(app, "change which setting", ...typed("tool"), ENTER);
		await answer(app, "Tool:", ...typed("codex"), ENTER);
		await app.idle();
		expect(deps.edits.at(-1)).toContain('tool = "codex"');
		keys(app, "s");
		await answer(app, "change which setting", ...typed("tool"), ENTER);
		await answer(app, "Tool:", ...typed("opencode"), ENTER);
		await app.idle();
		expect(deps.edits.at(-1)).toContain('tool = "opencode"');
	});

	it("changes where Claude Code compacts, refusing under 100 thousand", async () => {
		const deps = fakeDeps();
		const app = makeApp(deps, [agentsPage]);
		keys(app, "s");
		await answer(app, "change which setting", ...typed("Advanced"), ENTER);
		await answer(app, "advanced settings", ...typed("Claude Code compacts at: 200K tokens"), ENTER);
		await answer(app, "Compact Claude Code", "\x15", ...typed("150"), ENTER);
		await app.idle();
		expect(deps.edits.at(-1)).toContain("compact_at = 150000");
		const refused = fakeDeps();
		const second = makeApp(refused, [agentsPage]);
		keys(second, "s");
		await answer(second, "change which setting", ...typed("Advanced"), ENTER);
		await answer(second, "advanced settings", ...typed("Claude Code compacts at: 200K tokens"), ENTER);
		await answer(second, "Compact Claude Code", "\x15", ...typed("50"), ENTER);
		await second.idle();
		expect(screen(second)).toContain("Enter a whole number of thousands, at least 100.");
		expect(refused.edits).toEqual([]);
	});

	it("clears the folder with an empty value; an agent without one shows none, in its page and in E", async () => {
		const deps = fakeDeps();
		const app = makeApp(deps, [agentsPage]);
		keys(app, "s");
		await answer(app, "change which setting", ...typed("Folder"), ENTER);
		await answer(app, "Folder (an absolute path; empty: none", "\x15", ENTER);
		await app.idle();
		expect(deps.edits.at(-1)).toContain('[agents.Alpha]\ncompactor_model = "openai/gpt-6.1-sol"\n[agents.Cedarn]');
		expect(screen(app)).toContain("Saved. Alpha launches with it next time.");
		const bare = makeApp(fakeDeps({}, [row({ name: "Alpha", folder: undefined })]), [agentsPage]);
		keys(bare, "i");
		expect(screen(bare, 120)).toContain("none (it opens wherever it is opened)");
		keys(bare, "\x1b", "s");
		await answer(bare, "change which setting", ...typed("Folder: none"), ENTER);
		await answer(bare, "Folder (an absolute path; empty: none", ...typed("/w/new"), ENTER);
		await bare.idle();
		expect(screen(bare)).toContain("Saved. Alpha launches with it next time.");
	});

	it("refuses a number that is not one, and a config it cannot write", async () => {
		const deps = fakeDeps();
		const app = makeApp(deps, [agentsPage]);
		keys(app, "s");
		await answer(app, "change which setting", ...typed("Advanced"), ENTER);
		await answer(app, "advanced settings", ...typed("view"), ENTER);
		await answer(app, "View size", "\x15", ...typed("lots"), ENTER);
		await app.idle();
		expect(screen(app)).toContain("Enter a whole number of KB.");
		expect(deps.edits).toEqual([]);
		const locked = makeApp(fakeDeps({ configWritable: () => false }), [agentsPage]);
		keys(locked, "s");
		expect(screen(locked)).toContain("can't be written");
	});
});

describe("N new agent", () => {
	it("asks name, folder, tool and summary model, writes the agent, then offers the wiring", async () => {
		const sources = await anthropicSources();
		const fixes: string[] = [];
		const deps = fakeDeps({
			sources: async () => sources,
			tools: () => [tool("pi", { wiring: "missing" }), tool("claude-code"), tool("codex")],
			applyFix: (fix) => (fixes.push(fix), "fixed"),
		});
		deps.overview = (config) => [...config.agents.values()].map((agent) => row({ name: agent.name, folder: agent.folder, tool: agent.tool ?? "pi" }));
		const app = makeApp(deps, [agentsPage]);
		keys(app, "N");
		await answer(app, "New agent:", ENTER);
		await answer(app, "New agent's name", ...typed("Gamma"), ENTER);
		await answer(app, "Its default folder", "\x15", ...typed("/tmp/orrery-no-such-folder-gamma"), ENTER);
		await answer(app, "Its tool", ENTER);
		await answer(app, "Summaries from:", ENTER);
		await answer(app, "Anthropic model:", ...typed("haiku-4-5"), ENTER);
		await answer(app, "Thinking", ...typed("low"), ENTER);
		await answer(app, "does not exist", "n");
		await answer(app, "pi extension is not installed", "y");
		await answer(app, "Done", ENTER);
		await app.idle();
		expect(deps.edits.at(-1)).toContain('[agents.Gamma]\nfolder = "/tmp/orrery-no-such-folder-gamma"\ntool = "pi"\nmodel = "anthropic/claude-haiku-4-5"\ncompactor_model = "anthropic/claude-haiku-4-5"\ncompactor_thinking = "low"\n');
		expect(fixes).toEqual(["install-pi"]);
		expect(screen(app)).toContain("Added Gamma. Press Enter to open it, E to write its instructions.");
		expect(deps.instructions).toEqual([["/d/agents/Gamma", instructionsTemplate("Gamma")]]);
	});

	it("refuses a name that exists in another case, writing nothing", async () => {
		const sources = await anthropicSources();
		const deps = fakeDeps({ sources: async () => sources, tools: () => [tool("pi"), tool("claude-code"), tool("codex")] });
		const app = makeApp(deps, [agentsPage]);
		keys(app, "N");
		await answer(app, "New agent:", ENTER);
		await answer(app, "New agent's name", ...typed("alpha"), ENTER);
		await app.idle();
		expect(screen(app)).toContain("An agent named alpha already exists.");
		expect(deps.edits).toEqual([]);
	});
});

describe("N names", () => {
	it("refuses a name orrery agent uses, writing nothing", async () => {
		const deps = fakeDeps({ tools: () => [tool("pi")] });
		const app = makeApp(deps, [agentsPage]);
		keys(app, "N");
		await answer(app, "New agent:", ENTER);
		await answer(app, "New agent's name", ...typed("Archive"), ENTER);
		await app.idle();
		expect(screen(app, 140)).toContain("Archive is a word orrery agent uses (add, set, edit, archive, rename, clear-unconfirmed, push, pull, takeover, local); pick another name.");
		expect(deps.edits).toEqual([]);
	});
});

describe("B browse", () => {
	it("writes the memory page and says where", async () => {
		const app = makeApp(fakeDeps(), [agentsPage]);
		keys(app, "B");
		await app.idle();
		await settle();
		expect(screen(app)).toContain("Wrote /d/agents/Alpha/memory.html (no display here: open it yourself).");
	});
});

describe("failing wiring", () => {
	const boom = () => {
		throw new Error("$ claude plugin install orrery@orrery\nboom\nexit 1\n");
	};

	it("L: shows the full failure and does not launch", async () => {
		const deps = fakeDeps({ tools: () => [tool("pi", { wiring: "missing" }), tool("claude-code"), tool("codex")], applyFix: boom }, [row({ name: "Alpha", folder: "/" })]);
		const app = makeApp(deps, [agentsPage]);
		keys(app, "L");
		await answer(app, "Open Alpha where?", DOWN, ENTER);
		await answer(app, "extension is not installed", "y");
		await settle();
		expect(app.host.current?.title).toBe("Failed");
		expect((app.host.current as unknown as { text: string }).text).toContain("exit 1");
		await answer(app, "Failed", ENTER);
		await app.idle();
		expect(deps.launched).toEqual([]);
		expect(screen(app)).toContain("Not launched.");
	});

	it("N: the agent is still added and the status says so", async () => {
		const sources = await anthropicSources();
		const deps = fakeDeps({ sources: async () => sources, tools: () => [tool("pi", { wiring: "missing" }), tool("claude-code"), tool("codex")], applyFix: boom });
		deps.overview = (config) => [...config.agents.values()].map((agent) => row({ name: agent.name, folder: agent.folder, tool: agent.tool ?? "pi" }));
		const app = makeApp(deps, [agentsPage]);
		keys(app, "N");
		await answer(app, "New agent:", ENTER);
		await answer(app, "New agent's name", ...typed("Gamma"), ENTER);
		await answer(app, "Its default folder", "\x15", ...typed("/tmp"), ENTER);
		await answer(app, "Its tool", ENTER);
		await answer(app, "Summaries from:", ENTER);
		await answer(app, "Anthropic model:", ...typed("haiku-4-5"), ENTER);
		await answer(app, "Thinking", ...typed("low"), ENTER);
		await answer(app, "extension is not installed", "y");
		await settle();
		expect((app.host.current as unknown as { text: string }).text).toContain("exit 1");
		await answer(app, "Failed", ENTER);
		await app.idle();
		expect(screen(app)).toContain("Added Gamma");
	});
});

describe("N folder", () => {
	it("refuses a relative folder before asking anything else", async () => {
		const deps = fakeDeps({ tools: () => [tool("pi")] });
		const app = makeApp(deps, [agentsPage]);
		keys(app, "N");
		await answer(app, "New agent:", ENTER);
		await answer(app, "New agent's name", ...typed("Gamma"), ENTER);
		await answer(app, "Its default folder", "\x15", ...typed("projects/x"), ENTER);
		await app.idle();
		expect(screen(app)).toContain("The folder must be an absolute path.");
		expect(deps.edits).toEqual([]);
	});
});

describe("N empty agent with no default folder", () => {
	/** Fake deps whose rows follow the config (an agent with no folder has none), with an Anthropic login. */
	async function following(tools: ToolCheck[], fixes: string[] = []) {
		const sources = await anthropicSources();
		const deps = fakeDeps({ sources: async () => sources, tools: () => tools, applyFix: (fix) => (fixes.push(fix), "fixed") });
		deps.overview = (config) => [...config.agents.values()].map((agent) => row({ name: agent.name, folder: agent.folder, tool: agent.tool ?? "pi", dataDir: agent.dir }));
		return { deps, app: makeApp(deps, [agentsPage]), fixes };
	}

	async function add(app: ReturnType<typeof makeApp>, name: string, tool: string) {
		keys(app, "N");
		await answer(app, "New agent:", ENTER);
		await answer(app, "New agent's name", ...typed(name), ENTER);
		await answer(app, "Its default folder (empty: none, it opens wherever you open it):", "\x15", ENTER);
		await answer(app, "Its tool", ...typed(tool), ENTER);
		await answer(app, "Summaries from:", ENTER);
		await answer(app, "Anthropic model:", ...typed("haiku-4-5"), ENTER);
		await answer(app, "Thinking", ENTER);
	}

	it("writes the agent without a folder, and its instructions' template", async () => {
		const { deps, app } = await following([tool("pi")]);
		await add(app, "Nomad", "pi");
		await app.idle();
		const nomad = parseConfig(deps.edits.at(-1)!, "/d").agents.get("Nomad");
		expect(nomad?.folder).toBeUndefined();
		expect(deps.edits.at(-1)).toContain('[agents.Nomad]\ntool = "pi"\n');
		expect(deps.instructions).toEqual([["/d/agents/Nomad", instructionsTemplate("Nomad")]]);
		expect(screen(app)).toContain("Added Nomad. Press Enter to open it, E to write its instructions.");
	});

	it("asks nothing more of a Claude Code agent with no folder: the mod opens it anywhere, with no setup", async () => {
		const { app, fixes } = await following([tool("claude-code")]);
		await add(app, "Nomad", "Claude");
		await app.idle();
		expect(fixes).toEqual([]);
		expect(screen(app)).toContain("Added Nomad.");
	});

	it("does not offer the mod when something else stops Claude Code (not on PATH)", async () => {
		const { app, fixes } = await following([tool("claude-code", { path: undefined })]);
		await add(app, "Nomad", "Claude");
		await app.idle();
		expect(fixes).toEqual([]);
		expect(screen(app)).toContain("Added Nomad.");
	});
});

describe("R rename", () => {
	const BACKSPACE = "\x7f";
	const renaming = (fields: Partial<ReturnType<typeof row>> = {}) => {
		const deps = fakeDeps();
		deps.overview = (config) => [...config.agents.values()].map((agent) => row({ name: agent.name, folder: agent.folder, dataDir: agent.dir, ...(agent.name === "Alpha" ? fields : {}) }));
		const calls: [string, string][] = [];
		deps.renameAgent = (name, next) => {
			calls.push([name, next]);
			return `Renamed ${name} to ${next}. Its memory is in /d/agents/${next}.\nIts memory still says ${name} where earlier messages did. Open it as ${next} from now on.\n`;
		};
		return { deps, calls };
	};

	it("asks for the new name, renames, and shows all it said", async () => {
		const { deps, calls } = renaming();
		const app = makeApp(deps, [agentsPage]);
		keys(app, "R");
		await answer(app, "Rename Alpha to", ...Array(5).fill(BACKSPACE), ...typed("Gamma"), ENTER);
		await answer(app, "Renamed Alpha");
		expect((app.host.current as unknown as { text: string }).text).toContain("Open it as Gamma from now on.");
		await answer(app, "Renamed Alpha", ENTER);
		await app.idle();
		expect(calls).toEqual([["Alpha", "Gamma"]]);
		expect(screen(app)).toContain("Renamed Alpha to Gamma.");
	});

	it("does nothing on Esc or the same name, and refuses a bad name", async () => {
		const { deps, calls } = renaming();
		const app = makeApp(deps, [agentsPage]);
		keys(app, "r");
		await answer(app, "Rename Alpha to", ESC);
		await app.idle();
		keys(app, "r");
		await answer(app, "Rename Alpha to", ENTER);
		await app.idle();
		keys(app, "r");
		await answer(app, "Rename Alpha to", ...Array(5).fill(BACKSPACE), ...typed("Archive"), ENTER);
		await app.idle();
		expect(calls).toEqual([]);
		expect(screen(app)).toContain("Archive is a word orrery agent uses");
	});

	it("refuses an open agent and one with a remote before asking", async () => {
		for (const [fields, said] of [
			[{ state: "open", openIn: "pi" }, "Alpha is open in pi; close it first."],
			[{ remote: "home" }, "Alpha has a remote (home)"],
		] as const) {
			const { deps, calls } = renaming(fields);
			const app = makeApp(deps, [agentsPage]);
			keys(app, "R");
			await app.idle();
			expect(app.host.current).toBeUndefined();
			expect(screen(app)).toContain(said);
			expect(calls).toEqual([]);
		}
	});
});

describe("A archive", () => {
	/** Fake deps whose rows follow the config, so an archived agent leaves the list. */
	const following = (fields: Partial<ReturnType<typeof row>> = {}, overrides: Parameters<typeof fakeDeps>[0] = {}) => {
		const deps = fakeDeps(overrides);
		deps.overview = (config) => [...config.agents.values()].map((agent) => row({ name: agent.name, folder: agent.folder, dataDir: agent.dir, ...(agent.name === "Alpha" ? fields : {}) }));
		return deps;
	};

	it("asks, then takes the agent out of the config and keeps its settings as comments", async () => {
		const deps = following();
		const app = makeApp(deps, [agentsPage]);
		keys(app, "A");
		await answer(app, "Archive Alpha?");
		const title = app.host.current?.title ?? "";
		expect(title.replaceAll("\n", " ")).toBe("Archive Alpha? It leaves the config; its memory stays in /d/agents/Alpha. Its settings are kept as comments at the end of config.toml.");
		expect(title.split("\n").every((line) => line.length <= 56)).toBe(true);
		await answer(app, "Archive Alpha?", "y");
		await app.idle();
		expect(deps.edits).toHaveLength(1);
		expect(deps.edits[0]).not.toMatch(/^\[agents\.Alpha\]/m);
		expect(deps.edits[0]).toMatch(/^# \[agents\.Alpha\]$/m);
		expect(deps.edits[0]).toContain("Its memory is still in /d/agents/Alpha.");
		const text = screen(app);
		expect(text).toContain("Archived Alpha.");
		expect(text).not.toMatch(/[› ] Alpha\s/);
	});

	it("does nothing when the answer is no", async () => {
		const deps = following();
		const app = makeApp(deps, [agentsPage]);
		keys(app, "a");
		await answer(app, "Archive Alpha?", "n");
		await app.idle();
		expect(deps.edits).toEqual([]);
		expect(screen(app)).toMatch(/› Alpha/);
	});

	it("archives the agent whose page is open, and closes the page", async () => {
		const deps = following();
		const app = makeApp(deps, [agentsPage]);
		keys(app, "\x1b[B", "i", "A");
		await answer(app, "Archive Cedarn?", "y");
		await app.idle();
		expect(deps.edits[0]).toMatch(/^# \[agents\.Cedarn\]$/m);
		expect(screen(app)).toContain("Archived Cedarn.");
		expect(screen(app)).toMatch(/Agent\s+Tool/);
	});

	it("refuses an open, working or finishing agent, naming its tool", async () => {
		for (const [fields, tool] of [
			[{ state: "open", openIn: "pi" }, "pi"],
			[{ state: "working", openIn: "claude-code", tool: "claude-code" }, "Claude Code"],
			[{ state: "finishing", openIn: "claude-code", tool: "claude-code" }, "Claude Code"],
		] as const) {
			const deps = following(fields);
			const app = makeApp(deps, [agentsPage]);
			keys(app, "A");
			await app.idle();
			expect(app.host.current).toBeUndefined();
			expect(screen(app)).toContain(`Alpha is open in ${tool}; close it first.`);
			expect(deps.edits).toEqual([]);
		}
	});

	it("checks again after the yes: an agent opened while the question was up is refused", async () => {
		let open = false;
		const deps = fakeDeps();
		deps.overview = (config) => [...config.agents.values()].map((agent) => row({ name: agent.name, dataDir: agent.dir, ...(open && agent.name === "Alpha" ? { state: "open" as const, openIn: "pi" as const } : {}) }));
		const app = makeApp(deps, [agentsPage]);
		keys(app, "A");
		await answer(app, "Archive Alpha?");
		open = true;
		await answer(app, "Archive Alpha?", "y");
		await app.idle();
		expect(deps.edits).toEqual([]);
		expect(screen(app)).toContain("Alpha is open in pi; close it first.");
	});

	it("refuses when the config can't be written, as E and N do", async () => {
		const deps = following({}, { configWritable: () => false });
		const app = makeApp(deps, [agentsPage]);
		keys(app, "A");
		await app.idle();
		expect(app.host.current).toBeUndefined();
		expect(screen(app)).toContain("The config can't be written here (/c/config.toml); edit it by hand.");
	});

	it("shows the config's refusal (an agent that another reads) and changes nothing", async () => {
		let text = 'data_dir = "/d"\n[agents.Alpha]\nfolder = "/w/alpha"\ncompactor_model = "a/b"\n[agents.Cedarn]\nreads = ["Alpha"]\nfolder = "/w/cedarn"\ncompactor_model = "a/b"\n';
		const edits: string[] = [];
		const deps = following({}, { editConfig: (edit) => {
			text = edit(text, "/d");
			edits.push(text);
			return parseConfig(text, "/d");
		} });
		const app = makeApp(deps, [agentsPage]);
		keys(app, "A");
		await answer(app, "Archive Alpha?", "y");
		await app.idle();
		expect(edits).toEqual([]);
		expect(screen(app)).toContain("Cedarn reads it; take it out of Cedarn's reads first.");
	});
});

describe("the cursor across refreshes", () => {
	const tools = () => [tool("pi"), tool("claude-code"), tool("codex")];
	const at = (time: string) => `2026-10-08T${time}:00.000Z`;
	/** A config with agents A, B, C and Z, so L finds whichever agent the cursor is on. */
	const loadConfig = () => parseConfig(`data_dir = "/d"\n${["A", "B", "C", "Z"].map((n) => `[agents.${n}]\nfolder = "/"\ncompactor_model = "a/b"\n`).join("")}`, "/d");

	it("stays on the chosen agent when a refresh re-sorts the list by last message, so L launches that agent", async () => {
		let agents = [row({ name: "A", folder: "/", lastMessageAt: at("11:55") }), row({ name: "B", folder: "/", lastMessageAt: at("11:50") }), row({ name: "C", folder: "/", lastMessageAt: at("11:40") })];
		const deps = fakeDeps({ tools, loadConfig });
		deps.overview = () => agents;
		const app = makeApp(deps, [agentsPage]);
		keys(app, "v", "v", "\x1b[B");
		expect(screen(app)).toMatch(/› B/);
		agents = agents.map((r) => (r.name === "C" ? { ...r, lastMessageAt: at("11:59") } : r));
		app.refresh();
		expect(screen(app)).toMatch(/› B/);
		keys(app, "L");
		await answer(app, "Open B where?", DOWN, ENTER);
		await app.idle();
		expect(deps.launched).toEqual(["B"]);
	});

	it("stays on the chosen agent when a refresh re-sorts the needs-attention order", async () => {
		let agents = [row({ name: "A", folder: "/", lastMessageAt: at("11:55") }), row({ name: "B", folder: "/", summary: { state: "waiting", waiting: 1 } }), row({ name: "C", folder: "/", lastMessageAt: at("11:40") })];
		const deps = fakeDeps({ tools, loadConfig });
		deps.overview = () => agents;
		const app = makeApp(deps, [agentsPage]);
		keys(app, "v", "v", "v");
		expect(screen(app)).toMatch(/› A/);
		agents = agents.map((r) => (r.name === "C" ? { ...r, summary: { state: "failing", waiting: 0, plain: "quota" } } : r));
		app.refresh();
		expect(screen(app)).toMatch(/› A/);
		keys(app, "L");
		await answer(app, "Open A where?", DOWN, ENTER);
		await app.idle();
		expect(deps.launched).toEqual(["A"]);
	});

	it("moves to the nearest row when the chosen agent is gone, and follows it from there", async () => {
		let agents = [row({ name: "A", folder: "/" }), row({ name: "B", folder: "/" }), row({ name: "C", folder: "/" })];
		const deps = fakeDeps({ tools, loadConfig });
		deps.overview = () => agents;
		const app = makeApp(deps, [agentsPage]);
		keys(app, "\x1b[B", "\x1b[B");
		agents = agents.filter((r) => r.name !== "C");
		app.refresh();
		expect(screen(app)).toMatch(/› B/);
		agents = [...agents, row({ name: "Z", folder: "/" })];
		app.refresh();
		expect(screen(app)).toMatch(/› B/);
		keys(app, "L");
		await answer(app, "Open B where?", DOWN, ENTER);
		await app.idle();
		expect(deps.launched).toEqual(["B"]);
	});
});

it("S sets the launcher and sets or clears its model", async () => {
	const deps = fakeDeps();
	const app = makeApp(deps, [agentsPage]);
	keys(app, "s");
	await answer(app, "change which setting?", ...typed("Advanced"), ENTER);
	await answer(app, "advanced settings", ...typed("Launcher"), ENTER);
	await answer(app, "Launcher:", ...typed("Ori"), ENTER);
	await app.idle();
	expect(deps.edits.at(-1)).toContain('launcher = "ori"');
	keys(app, "s");
	await answer(app, "change which setting?", ...typed("Advanced"), ENTER);
	await answer(app, "advanced settings", ...typed("Ori model"), ENTER);
	await answer(app, "Ori model", ...typed("vendor/model"), ENTER);
	await app.idle();
	expect(deps.edits.at(-1)).toContain('ori_model = "vendor/model"');
	keys(app, "s");
	await answer(app, "change which setting?", ...typed("Advanced"), ENTER);
	await answer(app, "advanced settings", ...typed("Ori model"), ENTER);
	await answer(app, "Ori model", ENTER);
	await app.idle();
	expect(deps.edits.at(-1)).not.toContain("ori_model");
});

it.each(["No", "Yes"])("N asks about Ori only when found, defaulting to No (%s)", async (choice) => {
	const sources = await anthropicSources();
	const deps = fakeDeps({ sources: async () => sources, tools: () => [tool("pi"), tool("ori")] });
	const app = makeApp(deps, [agentsPage]);
	keys(app, "N");
	await answer(app, "New agent:", ENTER);
	await answer(app, "New agent", ...typed("Atlas"), ENTER);
	await answer(app, "Its default folder", ENTER);
	await answer(app, "Its tool", ENTER);
	await answer(app, "Launch through Ori?", ...(choice === "Yes" ? typed("Yes") : []), ENTER);
	await answer(app, "Summaries from:", ENTER);
	await answer(app, "Anthropic model:", ...typed("haiku-4-5"), ENTER);
	await answer(app, "Thinking", ...typed("off"), ENTER);
	await app.idle();
	expect(parseConfig(deps.edits.at(-1)!, "/d").agents.get("Atlas")?.launcher).toBe(choice === "Yes" ? "ori" : "direct");
});

it("S sets who the agent reads from a checklist, and shows it in the settings list", async () => {
	const deps = fakeDeps();
	const app = makeApp(deps, [agentsPage]);
	keys(app, "s");
	await answer(app, "change which setting?", ...typed("Reads"), ENTER);
	expect(screen(app)).toContain("Alpha may read which agents?");
	await answer(app, "may read which agents", DOWN, " ", ENTER);
	await app.idle();
	expect(deps.edits.at(-1)).toContain('reads = ["Cedarn"]');
});

it.each([[[], "Reads: none"], [["*"], "Reads: all agents"], [["Cedarn"], "Reads: Cedarn"]])("the S settings list shows reads %j as %s", async (reads, shown) => {
	const app = makeApp(fakeDeps({}, [row({ name: "Alpha", reads }), row({ name: "Cedarn" })]), [agentsPage]);
	keys(app, "s");
	await settle();
	expect(screen(app)).toContain(shown);
});

it("S Reads: the all row writes [\"*\"], and Esc changes nothing", async () => {
	const deps = fakeDeps();
	const app = makeApp(deps, [agentsPage]);
	keys(app, "s");
	await answer(app, "change which setting?", ...typed("Reads"), ENTER);
	await answer(app, "may read which agents", " ", ENTER);
	await app.idle();
	expect(deps.edits.at(-1)).toContain('reads = ["*"]');
	const count = deps.edits.length;
	keys(app, "s");
	await answer(app, "change which setting?", ...typed("Reads"), ENTER);
	await answer(app, "may read which agents", "\x1b");
	await app.idle();
	expect(deps.edits).toHaveLength(count);
});

it("the agent page shows who reads the agent, and which agents read all", () => {
	const text = `data_dir = "/d"\n${["Alpha", "Birch", "Cedar", "Dune"].map((n) => `[agents.${n}]\ncompactor_model = "a/b"\n${n === "Birch" ? 'reads = ["Alpha"]\n' : n === "Dune" ? 'reads = ["*"]\n' : ""}`).join("")}`;
	const config = parseConfig(text, "/d");
	const app = makeApp(fakeDeps({ loadConfig: () => config }, [row({ name: "Alpha" })]), [agentsPage]);
	keys(app, "i");
	expect(screen(app)).toContain("Read by           Birch (and every agent that reads all: Dune)");
});

it("Read by names only the all-readers when no agent lists this one by name", () => {
	const text = `data_dir = "/d"\n${["Alpha", "Dune"].map((n) => `[agents.${n}]\ncompactor_model = "a/b"\n${n === "Dune" ? 'reads = ["*"]\n' : ""}`).join("")}`;
	const config = parseConfig(text, "/d");
	const app = makeApp(fakeDeps({ loadConfig: () => config }, [row({ name: "Alpha" })]), [agentsPage]);
	keys(app, "i");
	expect(screen(app)).toContain("Read by           every agent that reads all: Dune");
});

it("S sets per-agent guard mode and launch flags, and the agent page shows them", async () => {
	const deps = fakeDeps({}, [row({ name: "Alpha", guard: "on" }), row({ name: "Cedarn", guard: "off" })]);
	const app = makeApp(deps, [agentsPage]);
	keys(app, "i");
	expect(screen(app)).toContain("Guard             on");
	expect(screen(app)).toContain("Launch flags      none");
	keys(app, "\x1b");
	keys(app, "s");
	await answer(app, "change which setting?", ...typed("Guard"), ENTER);
	await answer(app, "Guard:", ...typed("orrery-only"), ENTER);
	await app.idle();
	expect(deps.edits.at(-1)).toContain('guard = "orrery-only"');

	keys(app, "s");
	await answer(app, "change which setting?", ...typed("Guard"), ENTER);
	await answer(app, "Guard:", ...typed("off"), ENTER);
	await app.idle();
	expect(deps.edits.at(-1)).toContain('guard = "off"');

	keys(app, "s");
	await answer(app, "change which setting?", ...typed("Guard"), ENTER);
	await answer(app, "Guard:", ...typed("on —"), ENTER);
	await app.idle();
	expect(deps.edits.at(-1)).not.toContain("guard =");

	keys(app, "s");
	await answer(app, "change which setting?", ...typed("Launch flags"), ENTER);
	await answer(app, "Default launch flags", ...typed("--dangerously-skip-permissions"), ENTER);
	await app.idle();
	expect(deps.edits.at(-1)).toContain('tool_args = ["--dangerously-skip-permissions"]');

	keys(app, "s");
	await answer(app, "change which setting?", ...typed("Launch flags"), ENTER);
	await answer(app, "Default launch flags", "\x15", ENTER);
	await app.idle();
	expect(deps.edits.at(-1)).not.toContain("tool_args =");
});

it("c continues last session, o opens with options, Space opens actions menu, and desktop inspector/guard badge render", async () => {
	const plans: Array<{ agent: string; tool: string; args: readonly string[] }> = [];
	const deps = fakeDeps(
		{
			tools: () => [tool("pi"), tool("antigravity"), tool("codex")],
			launch: async (plan) => {
				plans.push({ agent: plan.agent, tool: plan.tool, args: plan.args });
				return { code: 0, signal: null };
			},
		},
		[row({ name: "Alpha", folder: "/", tool: "antigravity", toolArgs: ["--dangerously-skip-permissions"], guard: "orrery-only" }), row({ name: "Cedarn", guard: "off" })],
	);
	// Update config so Alpha has folder = "/", tool = antigravity and tool_args configured
	deps.editConfig((text, dir) =>
		setAgentKey(setAgentKey(setAgentKey(text, dir, "Alpha", "folder", "/"), dir, "Alpha", "tool", "antigravity"), dir, "Alpha", "tool_args", ["--dangerously-skip-permissions"]),
	);
	const app = makeApp(deps, [agentsPage]);

	// Desktop inspector and relaxed-guard badge show at 120 cols; inspector hides at 40 cols (mobile).
	const wide = screen(app, 120);
	expect(wide).toContain("guard: orrery-only");
	expect(wide).toContain("guard: off");
	expect(wide).toContain("Alpha · Antigravity (--dangerously-skip-permissions)");
	expect(screen(app, 40)).not.toContain("Instructions:");

	// c continues with configured tool_args automatically included.
	keys(app, "c");
	await answer(app, "Open Alpha where?", DOWN, ENTER);
	await app.idle();
	expect(plans.at(-1)).toEqual({ agent: "Alpha", tool: "antigravity", args: ["--continue", "--dangerously-skip-permissions"] });

	// o opens in another tool without leaking Alpha's Antigravity tool_args.
	keys(app, "o");
	await answer(app, "Open Alpha:", ...typed("another tool"), ENTER);
	await answer(app, "Tool for this session:", ...typed("pi"), ENTER);
	await answer(app, "Open Alpha in pi:", ...typed("Continue"), ENTER);
	await answer(app, "Open Alpha where?", DOWN, ENTER);
	await app.idle();
	expect(plans.at(-1)).toEqual({ agent: "Alpha", tool: "pi", args: ["--continue"] });

	// o can also override flags for one session only.
	keys(app, "o");
	await answer(app, "Open Alpha:", ...typed("Continue with custom"), ENTER);
	await answer(app, "Flags for this continued session", "\x15", ...typed("--one-off"), ENTER);
	await answer(app, "Open Alpha where?", DOWN, ENTER);
	await app.idle();
	expect(plans.at(-1)).toEqual({ agent: "Alpha", tool: "antigravity", args: ["--continue", "--one-off"] });

	// Space opens Actions menu and runs Details.
	keys(app, " ");
	await answer(app, "Alpha: actions", ...typed("Details"), ENTER);
	await app.idle();
	await settle();
	expect(app.detail).toBe("Alpha");
});

it("s Launch flags and o Open with offer tool-specific auto-approve presets for Antigravity, Grok, and Codex", async () => {
	const plans: Array<{ agent: string; tool: string; args: readonly string[] }> = [];
	const deps = fakeDeps(
		{
			tools: () => [tool("antigravity"), tool("grok"), tool("codex")],
			launch: async (plan) => {
				plans.push({ agent: plan.agent, tool: plan.tool, args: plan.args });
				return { code: 0, signal: null };
			},
		},
		[row({ name: "Alpha", folder: "/", tool: "antigravity" }), row({ name: "Cedarn", folder: "/", tool: "grok" })],
	);
	deps.editConfig((text, dir) =>
		setAgentKey(setAgentKey(setAgentKey(setAgentKey(text, dir, "Alpha", "folder", "/"), dir, "Alpha", "tool", "antigravity"), dir, "Cedarn", "folder", "/"), dir, "Cedarn", "tool", "grok"),
	);
	const app = makeApp(deps, [agentsPage]);

	// Table renders "Agy" in 6 cols without truncating and keeps Msgs + Summaries visible at 88 cols
	const table88 = screen(app, 88);
	expect(table88).toContain("Agy");
	expect(table88).toContain("Msgs");
	expect(table88).toContain("Summaries");
	expect(table88).toContain("? help · q quit");

	// One-off continue with --dangerously-skip-permissions on Antigravity via o
	keys(app, "o");
	await answer(app, "Open Alpha:", ...typed("Continue with --dangerously-skip-permissions"), ENTER);
	await answer(app, "Open Alpha where?", DOWN, ENTER);
	await app.idle();
	expect(plans.at(-1)).toEqual({ agent: "Alpha", tool: "antigravity", args: ["--continue", "--dangerously-skip-permissions"] });

	// Permanent preset in s -> Launch flags for Antigravity
	keys(app, "s");
	await answer(app, "change which setting?", ...typed("Launch flags"), ENTER);
	await answer(app, "Launch flags (Antigravity):", ...typed("--dangerously-skip-permissions"), ENTER);
	await app.idle();
	expect(deps.edits.at(-1)).toContain('tool_args = ["--dangerously-skip-permissions"]');

	// Clearing via none preset in s -> Launch flags
	keys(app, "s");
	await answer(app, "change which setting?", ...typed("Launch flags"), ENTER);
	await answer(app, "Launch flags (Antigravity):", ...typed("none"), ENTER);
	await app.idle();
	expect(deps.edits.at(-1)).not.toContain("tool_args =");

	// Custom flags… still opens the free-text input
	keys(app, "s");
	await answer(app, "change which setting?", ...typed("Launch flags"), ENTER);
	await answer(app, "Launch flags (Antigravity):", ...typed("Custom"), ENTER);
	await answer(app, "Default launch flags", ...typed("--mode auto"), ENTER);
	await app.idle();
	expect(deps.edits.at(-1)).toContain('tool_args = ["--mode", "auto"]');

	// Move to Grok agent (Cedarn): shows Grok's --always-approve preset in s -> Launch flags
	keys(app, DOWN, "s");
	await answer(app, "change which setting?", ...typed("Launch flags"), ENTER);
	await answer(app, "Launch flags (Grok):", ...typed("--always-approve"), ENTER);
	await app.idle();
	expect(deps.edits.at(-1)).toContain('tool_args = ["--always-approve"]');
});

it("shows unconfirmed drops with date in details and clears them from Space actions menu", async () => {
	const clearedDirs: string[] = [];
	const rows = [row({ name: "Alpha", unconfirmed: { dropped: 4, at: "2026-11-23T18:00:00.000Z" } })];
	const deps = fakeDeps(
		{
			clearUnconfirmed: (agentDir) => {
				clearedDirs.push(agentDir);
				rows[0] = row({ name: "Alpha" });
				return 4;
			},
		},
		rows,
	);
	const app = makeApp(deps, [agentsPage]);

	keys(app, "i");
	const detail = screen(app, 120);
	expect(detail).toContain("Unconfirmed");
	expect(detail).toContain("4 not recorded (last 2026-11-23)");

	keys(app, " ");
	await answer(app, "Alpha: actions", ...typed("Clear unconfirmed"), ENTER);
	await app.idle();
	await settle();
	expect(clearedDirs).toEqual(["/d/Alpha"]);
	expect(screen(app, 120)).toContain("Cleared 4 unconfirmed messages for Alpha.");
	expect(screen(app, 120)).not.toContain("Unconfirmed");
});
