/**
 * `orrery agent <Name> [--tool pi|omp|claude-code|codex|opencode|grok] [--yes] [-- <tool arguments>]` opens an agent in this
 * folder, and `orrery agent edit <Name>` opens its instructions in $EDITOR (spec 2026-10-13-orrery-agents-design §4,
 * §5). The checks are the TUI's (src/agent/launch.ts): the tool is installed and wired, the agent is not open on another
 * machine or is taken over, Claude Code opens outside the agent's folder only through the Orrery mod, and Orrery's hooks
 * load in the Codex installed (src/codex/check.ts) and its plugin in the OpenCode installed (src/opencode/check.ts);
 * only a person at a terminal may start Codex or OpenCode without them. Before Grok starts, Grok's settings are checked
 * against the ones the person approved (src/grok/settings.ts), and a difference is asked about first: only a person at a
 * terminal answers that, and with none nothing opens.
 */

import { resolve } from "node:path";
import { type AgentTool, type ConfigFile, configFileOf, configOf, type ConfigSource, findAgent, readConfigFile } from "../agent/config.ts";
import { editInstructionsFile, runEditor } from "../agent/editor.ts";
import { applyFix, checkCodexHooks, checkOpenCodePlugin, exitText, launchLabel, launchPlan, type LaunchPlan, remoteGate, runAgent, runTool, type ToolExit, unknownToolRefusal, withoutOrrery } from "../agent/launch.ts";
import { withoutOrreryQuestion, withoutOrrerySaid } from "../agent/load-check.ts";
import { type AgentRow, agentOverview, OverviewCache, TOOL_LABELS } from "../agent/overview.ts";
import { checkTools } from "../agent/tools.ts";
import type { CodexGate } from "../codex/check.ts";
import type { OpenCodeGate } from "../opencode/check.ts";
import { codexResumeLine } from "../codex/resume.ts";
import { reviewInTerminal } from "../grok/settings.ts";

export interface AgentIo {
	say(line: string): void;
	/** A yes/no question on the terminal (`--yes` answers yes). */
	confirm(question: string): Promise<boolean>;
	/**
	 * A question only a person answers, default no (`--yes` does not answer it): starting Codex or OpenCode without
	 * Orrery's memory and guard. Absent without a terminal.
	 */
	askPerson?(question: string): Promise<boolean>;
	/**
	 * The question about Grok's settings (src/agent/launch.ts grokSettingsSteps), shown whole: its last line names the
	 * answer Enter gives (`defaultYes`). Only a person answers it (`--yes` does not). Absent without a terminal.
	 */
	askSettings?(question: string, defaultYes: boolean): Promise<boolean>;
}

/** The tools an agent opens in. */
const OPENED_IN: readonly AgentTool[] = ["pi", "omp", "claude-code", "codex", "opencode", "grok", "antigravity"];

export async function openAgentCommand(
	configPath: string | undefined,
	name: string,
	options: { readonly tool?: string; readonly args: readonly string[]; readonly cwd: string; readonly continue?: boolean },
	io: AgentIo,
	deps: {
		readonly takeover: (name: string) => Promise<string>;
		readonly run?: (plan: LaunchPlan) => Promise<ToolExit>;
		readonly codexGate?: (plan: LaunchPlan) => Promise<CodexGate>;
		readonly opencodeGate?: (plan: LaunchPlan) => Promise<OpenCodeGate>;
		/** Where the agents' rows and remotes are read (tests give one with their own storage). */
		readonly cache?: OverviewCache;
		/** The config as the gate read it (src/cli/gate.ts Gated.configFile), never read again; default: `configPath`'s, read once. */
		readonly config?: ConfigFile;
	},
): Promise<number> {
	const config = configOf(deps.config ?? readConfigFile(configPath));
	const agent = findAgent(config, name);
	// A tool this version doesn't know (a typo, or a newer Orrery's): refused before anything runs, whatever --tool says.
	const unknown = unknownToolRefusal(agent);
	if (unknown !== undefined) throw new Error(unknown);
	if (options.tool !== undefined && !OPENED_IN.includes(options.tool as AgentTool)) throw new Error(`--tool takes pi, omp, claude-code, codex, opencode, grok or antigravity (not ${options.tool}).`);
	const cache = deps.cache ?? new OverviewCache();
	const row = agentOverview(config, { cache }).find((r) => r.name === agent.name);
	if (row === undefined) throw new Error(`No agent named ${agent.name}.`);
	// Without --tool, the agent's own (the TUI's guess when the config names none).
	const tool = (options.tool as AgentTool | undefined) ?? row.tool;
	const remote = await remoteGate(config, row, { refreshRemote: (c, n) => cache.refreshRemote(c, n), overview: (c) => agentOverview(c, { cache }), say: io.say });
	if (!remote.go) throw new Error(remote.text);
	// Grok's row says whether Grok's settings are as approved only for a Grok launch, by this config's record.
	const tools = checkTools(tool === "grok" ? { grokSettings: config.dataDir } : {});
	const changeTool = `open ${agent.name} in another tool: --tool for this session, orrery agent set ${agent.name} --tool T for good`;
	const plan = launchPlan(config, remote.row, tools, { cwd: options.cwd, tool, args: options.args, ...(options.continue === true ? { continue: true } : {}), changeTool });
	if (plan.blocked !== undefined) throw new Error(plan.blocked);
	// Codex's hook check and OpenCode's plugin check come first: a no to one must leave no lock taken over and no step done.
	const gate = (p: LaunchPlan): Promise<CodexGate> =>
		p.opencode !== undefined ? (deps.opencodeGate ?? ((q) => checkOpenCodePlugin(q, { onCheck: (text) => io.say(text) })))(p) : (deps.codexGate ?? ((q) => checkCodexHooks(q, { onCheck: (text) => io.say(text) })))(p);
	const launching = await checkedOrPlain(plan, agent.name, io, gate);
	if (launching === undefined) {
		io.say("Not opened.");
		return 1;
	}
	// Grok's settings, when they aren't the ones the person approved, are asked about first: a no, or no terminal to ask
	// on, leaves no lock taken over and no step done. A yes approves the list it showed.
	const settings = launching.steps.find((step) => step.fix === "approve-grok-settings");
	if (settings !== undefined) {
		if (io.askSettings === undefined) {
			io.say("Not opened.");
			// The folder the launch checked: orrery grok-settings checks the folder it runs in.
			io.say(reviewInTerminal(plan.cwd));
			return 1;
		}
		if (!(await io.askSettings(settings.text, settings.grokSettings?.defaultYes === true))) {
			io.say("Not opened.");
			return 1;
		}
		io.say(applyFix("approve-grok-settings", config, remote.row, tools, { cwd: plan.cwd, ...(settings.grokSettings === undefined ? {} : { shown: settings.grokSettings.shown }) }));
	}
	// Plain Codex or OpenCode opens no agent: it takes no lock over (nor asks about a second session, withoutOrrery).
	if (remote.takeover !== undefined && launching.withoutOrrery !== true) {
		if (!(await io.confirm(remote.takeover))) {
			io.say("Not opened.");
			return 1;
		}
		io.say((await deps.takeover(agent.name)).trimEnd());
	}
	for (const step of launching.steps) {
		if (step === settings) continue;
		if (!step.confirm) {
			io.say(step.text);
			continue;
		}
		if (!(await io.confirm(step.text))) {
			io.say("Not opened.");
			return 1;
		}
		if (step.fix !== undefined) io.say(applyFix(step.fix, config, remote.row, tools, { cwd: plan.cwd }));
	}
	const run = deps.run ?? ((p: LaunchPlan) => runTool(p, configPath === undefined ? {} : { env: { ...process.env, ORRERY_CONFIG: resolve(configPath) } }));
	const exit = await runAgent(launching, run);
	const text = exitText(launchLabel(plan), exit);
	if (text !== undefined) io.say(text);
	// Codex's own "codex resume <id>" reopens the chat as plain Codex: the way to resume it as the agent (not after plain Codex).
	if (launching.codex !== undefined) {
		const resume = codexResumeLine(agent, exit.claimedBy);
		if (resume !== undefined) io.say(resume);
	}
	return exit.code ?? 1;
}

/**
 * The plan to run after the Codex or OpenCode checks: as it is when they pass; when the hooks or the plugin don't load,
 * plain Codex or OpenCode if the person says yes; when Codex's hook shell prints, the plan as it is if they say yes
 * (undefined on no). Without a terminal it refuses with what the check said.
 */
async function checkedOrPlain(plan: LaunchPlan, name: string, io: AgentIo, gate: (plan: LaunchPlan) => Promise<CodexGate>): Promise<LaunchPlan | undefined> {
	if (plan.codex === undefined && plan.opencode === undefined) return plan;
	const checked = await gate(plan);
	if (checked.ok) return plan;
	const label = TOOL_LABELS[plan.tool];
	const noisy = "noisyShell" in checked;
	if (io.askPerson === undefined) {
		const choice = noisy ? `start ${label} anyway` : `start ${label} without ${plan.opencode !== undefined ? "it" : "them"}`;
		throw new Error(`${checked.text} ${name} was not opened: only a person at a terminal can choose to ${choice} (run orrery agent ${name} there).`);
	}
	io.say(checked.text);
	if (noisy) return (await io.askPerson(checked.question)) ? plan : undefined;
	if (!(await io.askPerson(withoutOrreryQuestion(label)))) return undefined;
	io.say(withoutOrrerySaid(label));
	return withoutOrrery(plan);
}

/**
 * `orrery agent edit`: only a person edits an agent's instructions (spec §2, call 2), so it needs a terminal on stdin and
 * stdout (`terminal`), checked before anything is written. An agent's shell would otherwise run it with an EDITOR of its
 * own making and rewrite its own rules. A seatbelt, as the guard's shell rules are: a shell can make a pseudo-terminal.
 */
export async function editAgentCommand(
	source: ConfigSource,
	name: string,
	io: AgentIo,
	edit: (path: string) => Promise<ToolExit> = (path) => runEditor(path),
	terminal = process.stdin.isTTY === true && process.stdout.isTTY === true,
): Promise<number> {
	if (!terminal) throw new Error(`orrery agent edit needs a terminal: an agent's instructions are edited by a person, in a terminal (run orrery agent edit ${name} in yours).`);
	// The config as the gate read it, or `source`'s read once: never read again.
	const config = configOf(configFileOf(source));
	const agent = findAgent(config, name);
	let row: AgentRow | undefined;
	const done = await editInstructionsFile(agent, () => (row = agentOverview(config).find((r) => r.name === agent.name)), edit);
	if (done.failed !== undefined) {
		io.say(`The editor ${done.failed}; ${done.path} is as it left it.`);
		return done.exit.code ?? 1;
	}
	io.say(`Saved ${done.path}.`);
	if (done.readsAt !== undefined && row !== undefined) io.say(`${agent.name} is open in ${TOOL_LABELS[row.openIn ?? row.tool]}: it reads them at its ${done.readsAt}.`);
	if (agent.remote !== undefined) io.say(`They travel with ${agent.name}'s memory the next time it opens on this machine.`);
	return 0;
}
