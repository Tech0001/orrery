/**
 * Opening an agent in its tool (spec 2026-10-08-orrery-tui-design §4.5; spec 2026-10-13-orrery-agents-design §4): what
 * runs and where, what to ask first, fixing what can be fixed, and running the tool with the terminal attached, as the
 * agent (ORRERY_AGENT and a fresh ORRERY_AGENT_TOKEN, src/agent/pick.ts). `orrery agent` and the TUI's Enter and L use
 * it. No tool gets a coding tool's variables (toolEnv), even ones this process inherited.
 * Grok gets the agent's memory section and instructions as its one `--rules` value (src/grok/launch.ts), after the
 * question that connects Orrery to Grok when it isn't (setup's steps, src/grok/install.ts), and first the question about
 * Grok's settings when they aren't the ones the person approved (grokSettingsSteps).
 * Codex gets Orrery's hooks, memory tools and instructions on its command line (src/codex/launch.ts), after the hook
 * check (src/codex/check.ts). OpenCode gets Orrery's plugin through OPENCODE_CONFIG_CONTENT and the agent's token as a
 * file, never in its environment (src/opencode/launch.ts, src/opencode/token-file.ts), after the plugin check
 * (src/opencode/check.ts). Node only.
 */

import { spawn } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { claudeSetupMod, modSetupReport } from "../claude/setup.ts";
import { agentMode, readSetupMarker } from "../claude/view-file.ts";
import { type CodexGate, codexHookGate, type probeHooks } from "../codex/check.ts";
import { codexArgs, codexLaunch, misplacedSubcommand, orreryCommand, subcommandFirst } from "../codex/launch.ts";
import { checkHookShell, NOISY_SHELL_QUESTION, noisyShellText, type ShellCheck } from "../codex/shell.ts";
import { type OpenCodeGate, opencodePluginGate, type probePlugin } from "../opencode/check.ts";
import { argsRefusal, inheritsOrreryPlugin, launchConfigContent, opencodeArgs, pluginFolder } from "../opencode/launch.ts";
import { configContent } from "../opencode/options.ts";
import { removeOnSignals, removeTokenFile, tokenFilePath, writeTokenFile } from "../opencode/token-file.ts";
import { GROK_TOOLS_SWITCHED_OFF, grokConfigLacks, grokGuardSwitchedOff, grokHooksInstalled, grokMemoryToolsSwitchedOff, grokRecordingSwitchedOff, grokSwitchesUnreadable } from "../grok/install.ts";
import { grokArgs, grokArgsRefusal, grokResumeNotice, grokRules } from "../grok/launch.ts";
import { approveGrokSettings, checkGrokSettings, settingsQuestion, type ShownSettings } from "../grok/settings.ts";
import { buildRunning, readBuild } from "./build.ts";
import { findAgent, type HarnessConfig, insideFolder, type AgentConfig, type AgentLauncher, type AgentTool } from "./config.ts";
import { type AgentRow, TOOL_LABELS } from "./overview.ts";
import { AGENT_ENV, claimedBy, newToken, releaseClaim, TOKEN_ENV, workArea } from "./pick.ts";
import { TOOL_MARKERS } from "./sessions.ts";
import { safeText } from "./source-labels.ts";
import { BINARIES, codexVersion, findOnPath, type InstallStep, installSteps, orreryVersion, wiringRoot, type Runner, realRunner, runInstall, type ToolCheck } from "./tools.ts";

const HINTS: Record<AgentTool, string> = { pi: "Get it at https://pi.dev", "claude-code": "Get it at https://claude.com/claude-code", codex: "Get it at https://github.com/openai/codex", omp: "Get it at https://omp.sh", opencode: "Get it at https://opencode.ai", grok: "Get Grok Build from xAI", antigravity: "Get the Antigravity CLI at https://antigravity.google" };

export type LaunchFix = "create-folder" | "install-pi" | "install-omp" | "install-claude-code" | "install-grok" | "install-antigravity" | "claude-setup-mod" | "approve-grok-settings";

export interface LaunchStep {
	readonly text: string;
	/** Needs a yes; a no cancels the launch. */
	readonly confirm: boolean;
	/** What a yes does before launching. */
	readonly fix?: LaunchFix;
	/** A question about opening the agent itself (it is open elsewhere): plain Codex (withoutOrrery), which opens no agent, skips it. */
	readonly asAgent?: true;
	/**
	 * approve-grok-settings (grokSettingsSteps): what the list showed, which a yes approves as it is (never a check made
	 * after the question), and the answer Enter gives, which the text's last line names ([Y/n] or [y/N]). Only a person at
	 * a terminal answers it: `--yes` doesn't, and with no terminal the launch opens nothing (src/cli/agent.ts). `list` and
	 * `question` are the text's two parts: the TUI shows the list in a dialog that scrolls, then asks the question alone.
	 */
	readonly grokSettings?: { readonly shown: ShownSettings; readonly defaultYes: boolean; readonly list: string; readonly question: string };
}

export interface LaunchPlan {
	readonly agent: string;
	readonly tool: AgentTool;
	readonly launcher?: AgentLauncher;
	readonly command?: string;
	readonly args: readonly string[];
	readonly cwd: string;
	/** Added to the tool's environment: ORRERY_AGENT and ORRERY_AGENT_TOKEN (src/agent/pick.ts). */
	readonly env: Readonly<Record<string, string>>;
	/** Taken out of the tool's environment, even when this process inherited them (withoutOrrery). */
	readonly unsetEnv?: readonly string[];
	/** The agent's data folder in Orrery's home, where the tool's extension claims the token, and runAgent removes the claim. */
	readonly agentDir: string;
	readonly steps: readonly LaunchStep[];
	/** Why it cannot launch at all. */
	readonly blocked?: string;
	/** Blocked only because Claude Code opens this agent here through the Orrery mod alone: claude-setup-mod opens it. */
	readonly needsMod?: true;
	/**
	 * Codex with Orrery: the Codex the hook check asks (on PATH, also under Ori), its version number, Orrery's `-c` flags,
	 * the arguments Codex would get without Orrery, and the steps' notices about Orrery's flags (withoutOrrery drops both).
	 */
	readonly codex?: { readonly path: string; readonly version?: string; readonly config: readonly string[]; readonly plainArgs: readonly string[]; readonly notices: readonly string[] };
	/**
	 * OpenCode with Orrery: the OpenCode the plugin check asks, its version number, the launch's config content and
	 * plugin folder (the check is given the same), the file the plugin reads the agent's token from (runAgent writes it
	 * just before OpenCode starts and removes it when OpenCode exits) and that token, and the arguments OpenCode would
	 * get without Orrery (withoutOrrery), which also drops an Orrery plugin config this process inherited
	 * (`inherited`). The token is in no environment: `env` carries only the config content.
	 */
	readonly opencode?: {
		readonly path: string;
		readonly version?: string;
		readonly content: string;
		readonly folder: string;
		readonly tokenFile: string;
		readonly token: string;
		readonly plainArgs: readonly string[];
		readonly inherited?: true;
	};
	/** Codex or OpenCode started without Orrery, after the person said yes (withoutOrrery): not recorded, no guard. */
	readonly withoutOrrery?: true;
}

export interface LaunchOptions {
	/** Where the install steps look (tests). */
	readonly root?: string;
	readonly env?: NodeJS.ProcessEnv;
	/** The folder the tool starts in: default the agent's folder, else this process's folder. */
	readonly cwd?: string;
	/** The tool for this session only (orrery agent --tool). */
	readonly tool?: AgentTool;
	/** Handed to the tool as they are (orrery agent … -- <tool arguments>). */
	readonly args?: readonly string[];
	/** When true, `args` replaces the agent's configured `tool_args` for this launch instead of appending to them. */
	readonly replaceArgs?: boolean;
	/** Continue the tool's most recent session in this folder (-c / --continue, or `resume --last` for Codex). */
	readonly continue?: boolean;
	/** How the person picks another tool where they are, ending the not-on-PATH text (default: the TUI's C). */
	readonly changeTool?: string;
	/** The command words that run this Orrery's CLI, for Codex's hooks and MCP server (default orreryCommand; tests). */
	readonly orrery?: readonly string[];
}

/**
 * The tools Orrery doesn't open through Ori: OpenCode, which Ori starts its own way (with config of its own,
 * unchecked), and Grok, whose Ori launch (--no-leader and the memory section after `ori grok`) no one has checked. Such
 * an agent opens directly.
 */
const NOT_THROUGH_ORI: readonly AgentTool[] = ["opencode", "grok", "antigravity"];

/**
 * Antigravity's step for its row in the tools check (src/antigravity/install.ts agyWiring): when Orrery's hooks aren't
 * this Orrery's ("missing", "other", "update available"), the conversation can't record or be guarded, so the launch asks
 * setup's question with setup's steps (install-antigravity); no opens nothing. "unknown" says so and goes on.
 */
function agyWiringSteps(check: ToolCheck, options: { root?: string; env?: NodeJS.ProcessEnv }): LaunchStep[] {
	if (check.wiring === "installed") return [];
	if (check.wiring === "unknown") return [{ text: `Orrery can't tell whether Antigravity runs its hooks (${check.detail}), so this conversation may not record; orrery tools says why.`, confirm: false }];
	const env = options.env ?? process.env;
	const steps = installSteps(check, options.root ?? wiringRoot(env).root, env);
	// Nothing Orrery may change (an orrery entry of the person's own): this conversation goes unrecorded and unguarded.
	if (steps.length === 0) return [{ text: `${check.detail}, so this conversation won't be recorded or guarded by Orrery. Launch anyway?`, confirm: true }];
	const why = check.wiring === "missing" ? "Orrery's hooks for Antigravity are not installed, so this conversation won't record or be guarded" : "Antigravity doesn't run this Orrery's hooks, so this conversation may not record";
	return [{ text: stepsQuestion(why, steps, "Connecting Orrery to Antigravity", "Connect Orrery to Antigravity now?"), confirm: true, fix: "install-antigravity" }];
}

/** Why the person's arguments can't open an agent in agy, or undefined: a remote agent's hooks would run on another machine. */
function agyArgsRefusal(name: string, args: readonly string[]): string | undefined {
	const own = args.indexOf("--") < 0 ? args : args.slice(0, args.indexOf("--"));
	if (own.some((word) => word === "--remote-agent" || word.startsWith("--remote-agent="))) {
		return `Orrery doesn't open ${name} with --remote-agent: a remote agent's hooks run on another machine, where nothing records it or guards it. Open it without --remote-agent.`;
	}
	return undefined;
}
const NOT_THROUGH_ORI_TEXT = (tool: AgentTool, name: string) => `Orrery doesn't open ${TOOL_LABELS[tool]} through Ori yet: open ${name} with launcher = "direct" (orrery agent set ${name} launcher direct), or in another tool.`;

/** "<what>. <doing> will:\n  <step>\n  <step>\n<ask>": a question that lists what a yes does first (spec §4.6). */
function stepsQuestion(what: string, steps: readonly InstallStep[], doing = "Installing it", ask = "Install it now?"): string {
	return `${what}. ${doing} will:\n${steps.map((step) => `  ${step.describe}`).join("\n")}\n${ask}`;
}

/** "<what>. Installing it will:\n  <step>\n  <step>\nInstall it now?": an install question that lists what a yes does first (spec §4.6). */
function installQuestion(what: string, check: ToolCheck, options: { root?: string; env?: NodeJS.ProcessEnv }): string {
	return stepsQuestion(what, installSteps(check, options.root ?? wiringRoot(options.env).root, options.env ?? process.env));
}

/**
 * Grok's step for its row in the tools check (src/grok/install.ts grokWiring), in the place of pi's, OMP's and Claude
 * Code's install question. When Grok's hook file isn't this Orrery's ("missing" without it, "other", "update
 * available"), the session can't record or be guarded: setup's question, `Connect Orrery to Grok`, with setup's steps
 * (installSteps, src/grok/install.ts grokInstallSteps), which a yes runs (install-grok) and a no opens nothing. When it
 * is ("installed", or "missing" for a config entry alone, which the person may have removed on purpose): a word for
 * each config entry of Orrery's missing and that setup adds it back, a word when Grok's /hooks tab has switched Orrery's
 * hooks off or can't be read (grokSwitchedOff), one when Grok's config switches Orrery's memory tools off
 * (grokMemoryToolsSwitchedOff), and the launch goes on. A row Orrery can't read ("unknown") has no steps
 * to offer: it is said, and the launch goes on. The /hooks and memory-tools words follow the question and the "unknown"
 * word too: hooks connected now, or that may be there, still run nothing that is switched off there, and connecting
 * keeps Grok's own switch of the memory tools.
 */
function grokWiringSteps(check: ToolCheck, options: { root?: string; env?: NodeJS.ProcessEnv }): LaunchStep[] {
	const env = options.env ?? process.env;
	const said = (...texts: (string | undefined)[]): LaunchStep[] => texts.flatMap((text) => (text === undefined ? [] : [{ text, confirm: false }]));
	const switched = () => said(grokSwitchedOff(env), grokMemoryToolsSwitchedOff(env) ? GROK_TOOLS_SWITCHED_OFF : undefined);
	if (check.wiring === "unknown") return [...said("Orrery can't tell whether Grok runs its hooks, so this session may not record; orrery tools says why."), ...switched()];
	if (check.wiring !== "installed" && check.wiring !== "missing" && check.wiring !== "other" && check.wiring !== "update available") return [];
	const root = options.root ?? wiringRoot(options.env).root;
	if (check.wiring === "installed" || (check.wiring === "missing" && grokHooksInstalled(root, env) === true)) {
		return [...said(check.wiring === "missing" ? grokLacksText(grokConfigLacks(root, env)) : undefined), ...switched()];
	}
	const steps = installSteps(check, root, env);
	if (steps.length === 0) return [];
	// Why, by what Grok runs now: another hook file; Orrery's hooks of this install's other shape, whose entry
	// app/current lacks; or none of Orrery's.
	const why =
		check.wiring === "other"
			? "Grok doesn't run this Orrery's hooks, so this session may not record"
			: check.now !== undefined
				? "Orrery's hooks for Grok name the other install shape's entry, so this session won't record"
				: "Orrery's hooks for Grok are not installed, so this session won't record";
	return [{ text: stepsQuestion(why, steps, "Connecting Orrery to Grok", "Connect Orrery to Grok now?"), confirm: true, fix: "install-grok" }, ...switched()];
}

/**
 * The gate before Grok starts (spec 2026-11-10-grok-settings-check-design, Goal 2): Grok's settings, for Grok's folder
 * in `env` and the folder Grok starts in (`project`), against the record of the ones the person approved, in `dataDir`
 * (src/grok/settings.ts). None when they are as approved. Else one question (src/grok/settings.ts settingsQuestion):
 * the first run's list, default yes, or the changes, default no; a yes approves what it listed (approve-grok-settings),
 * a no opens nothing. launchPlan asks it before every other step: a no then leaves nothing done, and Orrery's own write
 * that connects Grok, after it, keeps the approval in step (src/grok/install.ts grokInstallSteps).
 */
export function grokSettingsSteps(dataDir: string, env: NodeJS.ProcessEnv, project: string): LaunchStep[] {
	const check = checkGrokSettings(dataDir, env, project);
	const asked = settingsQuestion(check);
	if (asked === undefined) return [];
	const list = asked.lines.join("\n");
	return [{ text: `${list}\n${asked.question}`, confirm: true, fix: "approve-grok-settings", grokSettings: { shown: check.shown, defaultYes: asked.defaultYes, list, question: asked.question } }];
}

/** What Grok's session goes without for the config tables it lacks (grokConfigLacks), and that setup adds them back; undefined for none. */
function grokLacksText(lacks: readonly string[]): string | undefined {
	if (lacks.length === 0) return undefined;
	const tables = lacks.map((name) => `[${name}]`).join(" or ");
	const status = lacks.includes("ui.status_line");
	const server = lacks.includes("mcp_servers.orrery");
	const without = status && server ? "has no Orrery status row or memory tools" : status ? "shows no Orrery status row" : "has no Orrery memory tools";
	return `Grok's config has no ${tables}, so this session ${without}; orrery setup adds ${lacks.length > 1 ? "them" : "it"} back.`;
}

/**
 * Which of Orrery's Grok hooks Grok's /hooks tab has switched off, and how they go back on; undefined when none is. With
 * a recording hook off the session is recorded in part or not at all (its status row says not recording:
 * src/grok/status.ts). A disabled-hooks file that can't be read tells nothing either way, and is said as that: the guard
 * of Orrery's Claude Code plugin, which reads it as switched off (grokGuardSwitchedOff), keeps guarding then
 * (src/cli/main.ts grokGuarded), when Grok loads it.
 */
function grokSwitchedOff(env: NodeJS.ProcessEnv): string | undefined {
	const unread = grokSwitchesUnreadable(env);
	if (unread !== undefined) return `Orrery couldn't read Grok's /hooks settings (${safeText(unread)}), so it can't tell whether its hooks are switched off there; if Grok loads Orrery's Claude Code plugin, that plugin's guard keeps checking this session's tool calls.`;
	const recording = grokRecordingSwitchedOff(env);
	const guard = grokGuardSwitchedOff(env);
	if (recording && guard) return "Orrery's recording hooks and its guard are switched off in Grok's /hooks, so this session won't be fully recorded and the guard checks none of its tool calls: switch them on there, then start a new session (/new).";
	if (recording) return "Orrery's recording hooks are switched off in Grok's /hooks, so this session won't be fully recorded: switch them on there, then start a new session (/new).";
	if (guard) return "Orrery's guard is switched off in Grok's /hooks, so it checks none of this session's tool calls: switch it on there.";
	return undefined;
}

/**
 * Why Claude Code cannot open `agent` in `cwd`, or undefined when it can. Outside its folder it gets the agent's memory only
 * from the Orrery mod (`needsMod`). In a folder that another agent, set up the file way, holds (its own folder or an
 * ancestor's: Claude Code loads every ancestor's CLAUDE.md and CLAUDE.local.md), that file loads the other agent's memory
 * view into the session; the plugin refuses such a session too (src/claude/pick.ts).
 */
function claudeCodeRefusal(config: HarnessConfig, agent: AgentConfig, cwd: string, inFolder: boolean): { readonly text: string; readonly needsMod?: true } | undefined {
	for (const host of config.agents.values()) {
		if (host.name === agent.name || !insideFolder(host, cwd) || agentMode(host) !== "file") continue;
		const file = readSetupMarker(host.dir)?.file ?? "CLAUDE.md";
		const where = host.folder !== undefined && resolve(host.folder) === cwd ? "" : "inside ";
		return { text: `${cwd} is ${where}${host.name}'s folder, where Claude Code loads ${host.name}'s memory through ${file}; open ${agent.name} in another folder.` };
	}
	if (!inFolder && agentMode(agent) !== "mod") {
		return { text: `Claude Code opens ${agent.name} outside its folder only through the Orrery mod: run orrery claude-setup ${agent.name} --mod (Claude Code 2.1.287 or newer), then open it again.`, needsMod: true };
	}
	return undefined;
}

/**
 * Why `orrery agent` and the TUI launch `agent` in no tool: its config names a tool this version doesn't know
 * (AgentConfig.unknownTool: a typo, or one a newer Orrery set), whatever tool is asked for. They say it before anything
 * runs (a remote's check, a tool's), and launchPlan blocks on it. Undefined for any other agent.
 */
export function unknownToolRefusal(agent: { readonly name: string; readonly unknownTool?: string }): string | undefined {
	if (agent.unknownTool === undefined) return undefined;
	return `${agent.name} is set up for an unknown tool "${safeText(agent.unknownTool)}": a typo, or set by a newer Orrery. Set its tool (S in the TUI, or orrery agent set ${agent.name} --tool T), or update Orrery (orrery update). Nothing was run.`;
}

/** The tool arguments for `options.continue`: prepends each tool's continue-last-session flag unless already resuming. */
export function continueArgs(tool: AgentTool, existing: readonly string[]): readonly string[] {
	const own = existing.indexOf("--") < 0 ? existing : existing.slice(0, existing.indexOf("--"));
	if (tool === "codex") {
		if (own[0] === "resume" || own[0] === "fork") return existing;
		return ["resume", "--last", ...existing];
	}
	const resuming = new Set(["-c", "--continue", "-r", "--resume", "--conversation", "-s", "--session"]);
	if (own.some((word) => resuming.has(word) || word.startsWith("--resume=") || word.startsWith("--conversation=") || word.startsWith("--session="))) {
		return existing;
	}
	return ["--continue", ...existing];
}

/**
 * What opening `row` runs, where, and what to say or ask first. The tool starts in `options.cwd` (default: the agent's
 * folder, else this process's folder) as the agent: ORRERY_AGENT and a fresh token in its environment.
 */
export function launchPlan(config: HarnessConfig, row: AgentRow, tools: readonly ToolCheck[], options: LaunchOptions = {}): LaunchPlan {
	const agent = findAgent(config, row.name);
	const tool = options.tool ?? row.tool;
	const label = TOOL_LABELS[tool];
	const check = tools.find((t) => t.id === tool);
	// An agent with no default folder opens here.
	const cwd = resolve(options.cwd ?? row.folder ?? process.cwd());
	// Default per-agent tool_args apply when launching in the agent's configured tool (not a one-off --tool override for another tool).
	const defaultArgs = options.replaceArgs === true ? [] : options.tool === undefined || options.tool === agent.tool ? (agent.toolArgs ?? []) : [];
	const combinedArgs = [...defaultArgs, ...(options.args ?? [])];
	const initialArgs = options.continue === true ? continueArgs(tool, combinedArgs) : combinedArgs;
	const base = {
		agent: row.name,
		tool,
		...(agent.launcher === "ori" ? { launcher: "ori" as const } : {}),
		args: [...initialArgs],
		cwd,
		env: { [AGENT_ENV]: agent.name, [TOKEN_ENV]: newToken() },
		agentDir: agent.dir,
	};
	// A tool this version doesn't know: `tool` is only a guess, and nothing is launched.
	const unknown = unknownToolRefusal(agent);
	if (unknown !== undefined) return { ...base, steps: [], blocked: unknown };
	if (NOT_THROUGH_ORI.includes(tool) && agent.launcher === "ori") return { ...base, steps: [], blocked: NOT_THROUGH_ORI_TEXT(tool, agent.name) };
	const ori = agent.launcher === "ori" ? findOnPath("ori", options.env ?? process.env) : undefined;
	if (agent.launcher === "ori" && ori === undefined) return { ...base, steps: [], blocked: 'Ori isn\'t installed: see docs/ori.md (or set launcher = "direct")' };
	if (check?.path === undefined) return { ...base, steps: [], blocked: `${label} is not on PATH (looked for "${BINARIES[tool]}"). ${HINTS[tool]}, or ${options.changeTool ?? "change the agent's tool with S"}.` };
	// An imported agent's memory is built in the background (src/agent/build.ts): a session now would summarize alongside it.
	const build = readBuild(agent.dir);
	if (build !== undefined && buildRunning(build)) {
		return { ...base, steps: [], blocked: `${agent.name}'s memory is still being built (${build.summaries} summaries for ${build.messages} messages); open it when the build finishes.` };
	}
	const inFolder = agent.folder !== undefined && workArea(agent, cwd) === agent.folder;
	const refused = tool === "claude-code" ? claudeCodeRefusal(config, agent, cwd, inFolder) : undefined;
	if (refused !== undefined) return { ...base, steps: [], blocked: refused.text, ...(refused.needsMod === true ? { needsMod: true as const } : {}) };
	// Codex would not apply Orrery's flags to a session subcommand they can't follow: no memory, no guard.
	const misplaced = tool === "codex" ? misplacedSubcommand(base.args) : undefined;
	if (misplaced !== undefined) {
		return { ...base, steps: [], blocked: `Put Codex's subcommand first, or Codex won't apply Orrery's flags to the session (no memory, no guard): ${subcommandFirst(agent.name, base.args)}` };
	}
	const badArgs = tool === "opencode" ? argsRefusal(agent.name, base.args) : tool === "antigravity" ? agyArgsRefusal(agent.name, base.args) : undefined;
	if (badArgs !== undefined) return { ...base, steps: [], blocked: badArgs };
	const steps: LaunchStep[] = [];
	// Grok's settings against the ones the person approved, before anything else (grokSettingsSteps).
	if (tool === "grok") steps.push(...grokSettingsSteps(config.dataDir, options.env ?? process.env, cwd));
	if (!existsSync(cwd)) steps.push({ text: `The folder ${cwd} does not exist. Create it?`, confirm: true, fix: "create-folder" });
	if ((row.state === "open" || row.state === "working") && row.openIn !== undefined) {
		steps.push({ text: `${row.name} is already open in ${TOOL_LABELS[row.openIn]}. A second session won't record. Launch anyway?`, confirm: true, asAgent: true });
	}
	// "update available" for pi or OMP: the file names Orrery's entry of the other install shape, which app/current lacks.
	const stale = (label: string) => (check.wiring === "missing" ? `Orrery's ${label} extension is not installed` : `Orrery's ${label} extension names the other install shape's entry`);
	if (tool === "pi" && (check.wiring === "missing" || check.wiring === "update available")) steps.push({ text: installQuestion(`${stale("pi")}, so this session won't record`, check, options), confirm: true, fix: "install-pi" });
	if (tool === "pi" && check.wiring === "other") steps.push({ text: `pi's Orrery extension ${check.detail}. Launch anyway?`, confirm: true });
	if (tool === "omp" && (check.wiring === "missing" || check.wiring === "update available")) steps.push({ text: installQuestion(`${stale("OMP")}, so this session won't record`, check, options), confirm: true, fix: "install-omp" });
	if (tool === "omp" && check.wiring === "other") steps.push({ text: `OMP's Orrery extension: ${check.detail}. Launch anyway?`, confirm: true });
	if (tool === "claude-code") {
		// "unknown" (a plugin list orrery cannot read) neither blocks nor offers an install: the plugin may well be there.
		if (check.wiring === "missing" || check.wiring === "update available") {
			steps.push({ text: installQuestion(`The Orrery plugin for Claude Code is ${check.wiring === "missing" ? "not installed" : "out of date"}`, check, options), confirm: true, fix: "install-claude-code" });
		}
	}
	if (tool === "grok") steps.push(...grokWiringSteps(check, options));
	if (tool === "antigravity") steps.push(...agyWiringSteps(check, options));
	// Codex: Orrery's hooks, memory tools and instructions go on its command line, before the person's arguments.
	const codex = tool === "codex" ? codexLaunch(agent, options.orrery ?? orreryCommand(options.env ?? process.env)) : undefined;
	for (const notice of codex?.notices ?? []) steps.push({ text: notice, confirm: false });
	// The tool's arguments: for Codex, Orrery's flags where Codex reads them (codexArgs), around the person's; for
	// OpenCode, --standalone and the folder (opencodeArgs).
	// Grok: the memory section (worded read-only when the agent is open elsewhere) and the instructions, as --rules.
	const grok = tool === "grok" ? grokRules(agent, (row.state === "open" || row.state === "working") && row.openIn !== undefined) : undefined;
	const grokRefused = grok === undefined ? undefined : grokArgsRefusal(agent.name, grok, base.args);
	if (grokRefused !== undefined) return { ...base, steps: [], blocked: grokRefused };
	for (const notice of grok?.notices ?? []) steps.push({ text: notice, confirm: false });
	// A resumed Grok session keeps the memory section of its first launch: Grok takes no --rules on a resume.
	const resumed = grok === undefined ? undefined : grokResumeNotice(agent.name, base.args);
	if (resumed !== undefined) steps.push({ text: resumed, confirm: false });
	const toolArgs = codex !== undefined ? codexArgs(codex, base.args) : grok !== undefined ? grokArgs(grok, base.args) : tool === "opencode" ? opencodeArgs(cwd, base.args) : base.args;
	const version = codexVersion(check.version);
	const codexPlan = (prefix: readonly string[]) => (codex === undefined ? {} : { codex: { path: check.path as string, ...(version === undefined ? {} : { version }), config: codex.config, plainArgs: [...prefix, ...base.args], notices: codex.notices } });
	if (tool === "opencode") {
		// The token goes to the plugin as a file, so neither it nor ORRERY_AGENT is in OpenCode's environment, not even
		// inherited: a tool the model starts there (pi, another OpenCode) is not the agent by this launch. Another OpenCode
		// inherits OPENCODE_CONFIG_CONTENT, token file and all, but finds the token claimed by this one's server
		// (src/opencode/plugin.ts).
		const env = options.env ?? process.env;
		const token = base.env[TOKEN_ENV] as string;
		const tokenFile = tokenFilePath(env);
		const folder = pluginFolder(env, options.root ?? wiringRoot(env).root);
		const content = configContent(folder, { agent: agent.name, tokenFile });
		// The person's own config content stays, with Orrery's plugin added; the plugin check loads Orrery's alone.
		const launched = launchConfigContent(env.OPENCODE_CONFIG_CONTENT, content);
		if (launched.unread !== undefined) steps.push({ text: `Your OPENCODE_CONFIG_CONTENT ${launched.unread}, so OpenCode starts with Orrery's plugin config alone, without yours.`, confirm: false });
		const opencode = { path: check.path, ...(version === undefined ? {} : { version }), content, folder, tokenFile, token, plainArgs: [...base.args], ...(inheritsOrreryPlugin(env) ? { inherited: true as const } : {}) };
		return { ...base, command: check.path, args: toolArgs, env: { OPENCODE_CONFIG_CONTENT: launched.content }, unsetEnv: [AGENT_ENV, TOKEN_ENV], steps, opencode };
	}
	if (ori !== undefined) {
		if (tool === "omp") steps.push({ text: 'Ori 0.15.7 can\'t start OMP: its model registration fails before startup. See docs/ori.md, or set launcher = "direct".', confirm: false });
		steps.push({ text: `Launching ${label} through Ori in ${cwd}`, confirm: false });
		const prefix = [BINARIES[tool], ...(agent.oriModel === undefined ? [] : ["--model", agent.oriModel])];
		return { ...base, command: ori, args: [...prefix, ...toolArgs], steps, ...codexPlan(prefix) };
	}
	return { ...base, command: check.path, args: toolArgs, steps, ...codexPlan([]) };
}

/**
 * The checks before a Codex launch: ok at once for any other plan. First the hook check (src/codex/check.ts; at once
 * for a Codex this Orrery verified before), `onCheck` hearing when Codex is asked (it may take a few seconds). Then,
 * at every launch since a startup file may change any day, the shell Codex runs the hooks in must start without a
 * word (src/codex/shell.ts), run with the environment Codex will have (`env` and the plan's variables).
 */
export async function checkCodexHooks(
	plan: LaunchPlan,
	options: { readonly env?: NodeJS.ProcessEnv; readonly probe?: typeof probeHooks; readonly onCheck?: (text: string) => void; readonly shellCheck?: (env: NodeJS.ProcessEnv, cwd: string) => ShellCheck } = {},
): Promise<CodexGate> {
	if (plan.codex === undefined) return { ok: true };
	const { path, version, config } = plan.codex;
	const hooks = await codexHookGate({ path, ...(version === undefined ? {} : { version }), config }, {
		orrery: orreryVersion(),
		...(options.env === undefined ? {} : { env: options.env }),
		...(options.probe === undefined ? {} : { probe: options.probe }),
		...(options.onCheck === undefined ? {} : { onCheck: () => options.onCheck?.(`Checking that Orrery's hooks load in Codex${version === undefined ? "" : ` ${version}`}…`) }),
	});
	if (!hooks.ok) return hooks;
	const shell = (options.shellCheck ?? checkHookShell)(toolEnv(plan, options.env ?? process.env), plan.cwd);
	return shell.quiet ? { ok: true } : { ok: false, text: noisyShellText(plan.agent, shell), noisyShell: true, question: NOISY_SHELL_QUESTION };
}

/**
 * Before OpenCode opens an agent: the plugin check (src/opencode/check.ts; at once for an OpenCode this Orrery verified
 * before), `onCheck` hearing when OpenCode is asked (a private server starts, about a second). Ok at once for any other plan.
 */
export async function checkOpenCodePlugin(plan: LaunchPlan, options: { readonly env?: NodeJS.ProcessEnv; readonly probe?: typeof probePlugin; readonly onCheck?: (text: string) => void } = {}): Promise<OpenCodeGate> {
	if (plan.opencode === undefined) return { ok: true };
	const { path, version, content, folder } = plan.opencode;
	return opencodePluginGate({ path, ...(version === undefined ? {} : { version }), content, folder }, {
		orrery: orreryVersion(),
		...(options.env === undefined ? {} : { env: options.env }),
		...(options.probe === undefined ? {} : { probe: options.probe }),
		...(options.onCheck === undefined ? {} : { onCheck: () => options.onCheck?.(`Checking that Orrery's plugin loads in OpenCode${version === undefined ? "" : ` ${version}`}…`) }),
	});
}

/**
 * The plan as plain Codex or OpenCode, after the person said yes to starting without Orrery: none of Orrery's flags or
 * config, and no ORRERY_AGENT or token, not even ones this process inherited (a session that records nothing must not
 * hand an agent to a tool it starts); OpenCode as `opencode [the person's arguments]` would start it. It opens no
 * agent, so it asks nothing about the agent (asAgent: a second session) and says nothing about Orrery's flags; its
 * callers skip a remote takeover too.
 */
export function withoutOrrery(plan: LaunchPlan): LaunchPlan {
	if (plan.opencode !== undefined) {
		const { opencode, ...rest } = plan;
		const unsetEnv = [AGENT_ENV, TOKEN_ENV, ...(opencode.inherited === true ? ["OPENCODE_CONFIG_CONTENT"] : [])];
		return { ...rest, args: [...opencode.plainArgs], env: {}, unsetEnv, steps: plan.steps.filter((step) => step.asAgent !== true), withoutOrrery: true };
	}
	if (plan.codex === undefined) return plan;
	const { codex, ...rest } = plan;
	const steps = plan.steps.filter((step) => step.asAgent !== true && (step.confirm || !codex.notices.includes(step.text)));
	return { ...rest, args: [...codex.plainArgs], env: {}, unsetEnv: [AGENT_ENV, TOKEN_ENV], steps, withoutOrrery: true };
}

/**
 * Does what a yes to a launch step asked; returns what it did, for showing. Throws when it fails. `cwd` is the folder the
 * plan opens in (create-folder makes it). `shown`: the step's grokSettings.shown, which approve-grok-settings saves as
 * approved, in the config's data folder. Connecting Grok, or installing the Claude Code plugin, keeps that record in step.
 */
export function applyFix(fix: LaunchFix, config: HarnessConfig, row: AgentRow, tools: readonly ToolCheck[], options: { root?: string; env?: NodeJS.ProcessEnv; run?: Runner; cwd?: string; shown?: ShownSettings } = {}): string {
	if (fix === "create-folder") {
		const folder = options.cwd ?? row.folder ?? process.cwd();
		mkdirSync(folder, { recursive: true });
		return `Created ${folder}.`;
	}
	if (fix === "claude-setup-mod") return modSetupReport(claudeSetupMod(findAgent(config, row.name)));
	if (fix === "approve-grok-settings") {
		if (options.shown === undefined) throw new Error("Nothing to approve: no list of Grok's settings was shown.");
		approveGrokSettings(config.dataDir, options.shown);
		return "Approved Grok's settings.";
	}
	const check = tools.find((t) => t.id === (fix === "install-pi" ? "pi" : fix === "install-omp" ? "omp" : fix === "install-grok" ? "grok" : fix === "install-antigravity" ? "antigravity" : "claude-code"));
	if (check === undefined) throw new Error("That tool was not checked.");
	const result = runInstall(installSteps(check, options.root ?? wiringRoot(options.env).root, options.env, config.dataDir), options.run ?? realRunner);
	if (!result.ok) throw new Error(result.output);
	return result.output;
}

export interface ToolExit {
	readonly code: number | null;
	readonly signal: NodeJS.Signals | null;
}

/**
 * The variables coding tools give their shells (src/agent/sessions.ts TOOL_MARKERS). A tool started with one of them
 * counts as started inside that tool's session, and opens no memory (src/agent/plain-nested.ts): one left over in the
 * user's terminal (a tmux server first started from a tool's shell) must not reach a tool Orrery starts.
 */
const TOOL_VARIABLES: readonly string[] = TOOL_MARKERS.map((marker) => marker.variable);

/** The environment the plan's tool starts with: `env`, less the coding tools' variables, then the plan's (less unsetEnv). */
export function toolEnv(plan: LaunchPlan, env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
	const started: NodeJS.ProcessEnv = { ...env };
	for (const name of TOOL_VARIABLES) delete started[name];
	Object.assign(started, plan.env);
	for (const name of plan.unsetEnv ?? []) delete started[name];
	return started;
}

/** The only launch env keys the `/bin/sh` trampoline unsets before relaunching the TUI. */
const TRAMPOLINE_ENV_KEYS = new Set<string>([AGENT_ENV, TOKEN_ENV]);

/**
 * Whether `plan` can hand off through the `/bin/sh` trampoline (replacing the TUI process while the tool runs, then
 * relaunching Orrery on exit). OpenCode stays in-process so `runAgent` removes its temporary token file on exit, and
 * any future plan setting extra env keys falls back cleanly rather than leaking them back into the TUI.
 */
export function canExecLaunch(plan: LaunchPlan): boolean {
	if (plan.command === undefined || plan.opencode !== undefined) return false;
	return Object.keys(plan.env).every((key) => TRAMPOLINE_ENV_KEYS.has(key));
}

/**
 * Runs the tool in the plan's folder with this terminal attached, the plan's variables over `env`'s (less unsetEnv and
 * the coding tools' variables, toolEnv); Ctrl-C goes to the tool, not to orrery.
 */
export function runTool(plan: LaunchPlan, options: { spawn?: typeof spawn; env?: NodeJS.ProcessEnv } = {}): Promise<ToolExit> {
	if (plan.command === undefined) return Promise.reject(new Error(plan.blocked ?? "Nothing to run."));
	const ignore = () => {};
	process.on("SIGINT", ignore);
	return new Promise((done, fail) => {
		let child: ReturnType<typeof spawn>;
		try {
			const env = toolEnv(plan, options.env ?? process.env);
			child = (options.spawn ?? spawn)(plan.command as string, [...plan.args], { cwd: plan.cwd, stdio: "inherit", env });
		} catch (error) {
			process.off("SIGINT", ignore);
			fail(error);
			return;
		}
		child.on("error", (error) => {
			process.off("SIGINT", ignore);
			fail(error);
		});
		child.on("exit", (code, signal) => {
			process.off("SIGINT", ignore);
			done({ code, signal });
		});
	});
}

/**
 * Runs the plan's tool, then removes the claim its token made (src/agent/pick.ts), however the tool ended. Says which
 * process had claimed it (`claimedBy`: the tool's own process, as the agent), when one had. For OpenCode the token is
 * written to its file first and the file removed after, and on SIGTERM or SIGHUP meanwhile (src/opencode/token-file.ts).
 */
export async function runAgent(plan: LaunchPlan, run: (plan: LaunchPlan) => Promise<ToolExit>): Promise<ToolExit & { readonly claimedBy?: number }> {
	const token = plan.opencode?.token ?? plan.env[TOKEN_ENV] ?? "";
	const tokenFile = plan.opencode?.tokenFile;
	let undo: (() => void) | undefined;
	try {
		if (tokenFile !== undefined) {
			undo = removeOnSignals(tokenFile);
			try {
				writeTokenFile(tokenFile, token);
			} catch (error) {
				throw new Error(`OpenCode was not started: the token file for ${plan.agent} could not be written (${error instanceof Error ? error.message : String(error)}).`);
			}
		}
		const exit = await run(plan);
		const by = claimedBy(plan.agentDir, token);
		return by === undefined ? exit : { ...exit, claimedBy: by };
	} finally {
		undo?.();
		if (tokenFile !== undefined) removeTokenFile(tokenFile);
		releaseClaim(plan.agentDir, token);
	}
}

export interface GateDeps {
	refreshRemote?(config: HarnessConfig, name: string): Promise<void>;
	overview(config: HarnessConfig): AgentRow[];
	say?(text: string): void;
}

/**
 * Before a remote agent opens (orrery agent, the TUI's Enter and L): its remote is asked now. An agent open on another
 * machine is refused; a stale one comes back with the takeover question, which the caller asks after the plan's own
 * checks.
 */
export async function remoteGate(config: HarnessConfig, row: AgentRow, deps: GateDeps): Promise<{ readonly go: true; readonly row: AgentRow; readonly takeover?: string } | { readonly go: false; readonly text: string }> {
	if (row.remote === undefined) return { go: true, row };
	if (deps.refreshRemote === undefined) return { go: false, text: "Remote launch is unavailable here." };
	deps.say?.(`Checking ${row.name} on ${row.remote}…`);
	await deps.refreshRemote(config, row.remote);
	const current = deps.overview(config).find((agent) => agent.name === row.name);
	if (current === undefined || current.remoteReachable !== true) return { go: false, text: `Could not check remote ${row.remote}; ${row.name} was not launched. Try again when it is reachable.` };
	const held = current.heldElsewhere;
	if (held === undefined) return { go: true, row: current };
	const at = new Date(held.lastSeen);
	const lastSeen = `${String(at.getHours()).padStart(2, "0")}:${String(at.getMinutes()).padStart(2, "0")}`;
	if (!held.stale) return { go: false, text: `${row.name} is open on ${held.machine} (last seen ${lastSeen})` };
	return { go: true, row: current, takeover: `${row.name} was open on ${held.machine}, last seen ${lastSeen}, saved up to save ${held.newestSave}. Take over?` };
}

/** "pi exited with code 1." or "pi was stopped (SIGTERM)."; undefined for a clean exit. */
export function exitText(label: string, exit: ToolExit): string | undefined {
	if (exit.signal !== null) return `${label} was stopped (${exit.signal}).`;
	return exit.code === 0 ? undefined : `${label} exited with code ${exit.code}.`;
}

/** Names the launcher too, so an Ori startup failure is not blamed only on the agent. */
export function launchLabel(plan: LaunchPlan): string {
	return `${TOOL_LABELS[plan.tool]}${plan.launcher === "ori" ? " through Ori" : ""}`;
}
