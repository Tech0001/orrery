/**
 * The Agents page's actions (spec §3.1). Each runs as one App action and asks through dialogs; the rules live in src/agent.
 * N is in new-agent.ts, which uses emptyAgent, addFromRemote and wireAgent from here.
 */

import { homedir } from "node:os";
import { isAbsolute } from "node:path";
import { type Picked, pickSummaryModel } from "../../agent/compactor-menu.ts";
import { addAgent, archiveAgent, type EditableKey, formatToolArgs, parseToolArgs, readOnlyConfigText, setAgentKey, setDefaultCompactorContextBytes } from "../../agent/config-edit.ts";
import { AGENT_GUARD_MODES, type AgentGuardMode, AGENT_TOOLS, type AgentTool, agentNameProblem, COMPACT_AT_MIN, findAgent, type HarnessConfig, type ModelChoice } from "../../agent/config.ts";
import { editInstructionsFile } from "../../agent/editor.ts";
import { instructionsTemplate, readInstructions } from "../../agent/instructions.ts";
import { summaryLine } from "../../agent/agent-commands.ts";
import { exitText, launchLabel, type LaunchPlan, launchPlan, type LaunchStep, remoteGate, runAgent, unknownToolRefusal, withoutOrrery } from "../../agent/launch.ts";
import { withoutOrreryQuestion } from "../../agent/load-check.ts";
import type { CodexGate } from "../../codex/check.ts";
import { archiveRefusal, type AgentRow, TOOL_LABELS, toolLabel } from "../../agent/overview.ts";
import { workArea } from "../../agent/pick.ts";
import { safeText } from "../../agent/source-labels.ts";
import { switchSummaryModel } from "../../agent/summary-text.ts";
import { shortHome } from "../../agent/tools.ts";
import { localIso } from "../../memory/index.ts";
import type { App } from "../app.ts";
import { CheckListModal, ConfirmModal, hardWrap, InputModal, MessageModal, menuUI, SelectModal } from "../dialogs.ts";

export const NO_LOGINS = "No summary logins saved yet. Add one on the Logins page (2), then try again.";
const kb = (bytes: number) => Math.round(bytes / 1000);

/** "~/x" becomes "/home/me/x"; other paths stay as they are. */
export function expandHome(path: string): string {
	return path === "~" || path.startsWith("~/") ? `${homedir()}${path.slice(1)}` : path;
}

/** The picker's result as a choice, an Error saying why there is none, or undefined (cancelled, or an extra entry). */
export function pickedChoice(picked: Picked | { readonly extra: string } | undefined): ModelChoice | Error | undefined {
	if (picked === undefined || "extra" in picked) return undefined;
	if ("none" in picked) return new Error(picked.none.startsWith("No summary logins") ? NO_LOGINS : picked.none);
	return picked.choice;
}

/** Text for a dialog with control characters removed line by line; newlines stay. */
export function safeLines(text: string): string {
	return text.split(/\r?\n/).map(safeText).join("\n");
}

/** Runs a wiring fix; a failure shows its full text (exit code and output) in a "Failed" dialog. True when it worked. */
async function runFix(app: App, fix: () => string): Promise<boolean> {
	let text: string;
	try {
		text = fix();
	} catch (error) {
		await app.host.open(new MessageModal("Failed", safeLines(error instanceof Error ? error.message : String(error))));
		return false;
	}
	await app.host.open(new MessageModal("Done", safeLines(text)));
	return true;
}

/**
 * The question about Grok's settings (src/agent/launch.ts grokSettingsSteps): the list in a dialog that scrolls, then the
 * question alone, so that it and its answers are on screen however long the list is. Leaving the list (Esc) is a no.
 * The TUI's yes/no has no answer for Enter, so the [Y/n] or [y/N] there is only the CLI's.
 */
async function settingsApproved(app: App, step: LaunchStep): Promise<boolean> {
	const asked = step.grokSettings;
	if (asked === undefined) return false;
	if (!(await app.host.open(new MessageModal("Grok's settings", safeLines(asked.list), "Enter to go on to the question · ↑↓ scroll · Esc says no")))) return false;
	return app.host.open(new ConfirmModal(safeLines(hardWrap(asked.question, 56).join("\n"))));
}

/**
 * After an agent is added: the fixes a launch would ask for (folder, pi extension, Claude Code plugin, Grok's
 * connection and memory import), each after a yes. A Claude Code agent with no folder opens only through the Orrery
 * mod: when that alone stops it, the switch to the mod is offered first. Any other block is said when the agent is
 * opened.
 */
export async function wireAgent(app: App, name: string): Promise<void> {
	app.refresh();
	const row = app.agents.find((r) => r.name === name);
	const config = app.config;
	if (row === undefined || config === undefined) return;
	const tools = app.deps.tools();
	// An agent with no folder opens here, where Orrery was started, as Enter opens it.
	const where = row.folder === undefined ? { cwd: app.deps.cwd } : {};
	let plan = launchPlan(config, row, tools, where);
	if (plan.needsMod === true) {
		const question = `Claude Code opens ${name} only through the Orrery mod (Claude Code 2.1.287 or newer). Switch ${name} to the mod now?`;
		if (!(await app.host.open(new ConfirmModal(safeLines(hardWrap(question, 56).join("\n")))))) return;
		if (!(await runFix(app, () => app.deps.applyFix("claude-setup-mod", config, row, tools)))) return;
		plan = launchPlan(config, row, tools, where);
	}
	for (const step of plan.steps) {
		if (step.fix === undefined) continue;
		// The folder an agent with none opens in is the person's own: it is not made here.
		if (step.fix === "create-folder" && row.folder === undefined) continue;
		if (!(await (step.fix === "approve-grok-settings" ? settingsApproved(app, step) : app.host.open(new ConfirmModal(safeLines(step.text)))))) continue;
		const { fix } = step;
		await runFix(app, () => app.deps.applyFix(fix, config, row, tools, plan.cwd, step.grokSettings?.shown));
	}
}

/**
 * Where Enter or L opens `row` (spec 2026-10-13-orrery-agents-design §4): its folder when Orrery runs there (or below),
 * here when it has none, else the person picks. Undefined when they leave the question.
 */
async function whereToOpen(app: App, row: AgentRow): Promise<string | undefined> {
	const here = app.deps.cwd;
	if (row.folder === undefined) return here;
	if (workArea(row, here) === row.folder) return row.folder;
	const options = [`here (${shortHome(here)})`, `its folder (${shortHome(row.folder)})`];
	const picked = await app.host.open(new SelectModal(`Open ${row.name} where?`, options));
	if (picked === undefined) return undefined;
	return picked === options[0] ? here : row.folder;
}

/**
 * Codex's checks (src/agent/launch.ts checkCodexHooks) and OpenCode's (checkOpenCodePlugin): the plan as it is when
 * they pass; when Orrery's hooks or plugin don't load, plain Codex or OpenCode after a yes; when Codex's hook shell
 * prints, the plan as it is after a yes (each question's default is no: n and Esc), else undefined.
 */
async function checkedOrPlain(app: App, plan: LaunchPlan): Promise<LaunchPlan | undefined> {
	if (plan.codex === undefined && plan.opencode === undefined) return plan;
	const say = (text: string) => app.say(text);
	const check = (p: LaunchPlan): Promise<CodexGate> => (p.opencode !== undefined ? app.deps.opencodeCheck(p, say) : app.deps.codexCheck(p, say));
	const gate = await check(plan);
	if (gate.ok) return plan;
	if ("noisyShell" in gate) return (await app.host.open(new ConfirmModal(safeLines(`${gate.text}\n\n${gate.question}`)))) ? plan : undefined;
	if (!(await app.host.open(new ConfirmModal(safeLines(`${gate.text}\n\n${withoutOrreryQuestion(TOOL_LABELS[plan.tool])}`))))) return undefined;
	return withoutOrrery(plan);
}

/**
 * Enter and L: open the agent in its tool as the agent (src/agent/launch.ts), where the person says, after what the launch
 * plan asks (U: continue the tool's most recent session). A remote agent's remote is asked first, so an agent open on
 * another machine is refused before any question.
 */
/** Core launch flow run inside an App action (used by launchAgent and openAgentWith). */
async function executeLaunch(
	app: App,
	config: HarnessConfig,
	row: AgentRow,
	options: { readonly continue?: boolean; readonly tool?: AgentTool; readonly args?: readonly string[]; readonly replaceArgs?: boolean },
): Promise<string | undefined> {
	// A tool this version doesn't know (a typo, or a newer Orrery's): refused unless an explicit one-off tool was chosen.
	if (options.tool === undefined) {
		const unknown = unknownToolRefusal(row);
		if (unknown !== undefined) throw new Error(unknown);
	}
	const refresh = app.deps.refreshRemote;
	const gate = await remoteGate(config, row, { overview: (c) => app.deps.overview(c), say: (text) => app.say(text), ...(refresh === undefined ? {} : { refreshRemote: (c: HarnessConfig, name: string) => refresh(c, name) }) });
	if (!gate.go) throw new Error(gate.text);
	const cwd = await whereToOpen(app, gate.row);
	if (cwd === undefined) return undefined;
	// Grok's row says whether Grok's settings are as approved only for a Grok launch.
	const activeTool = options.tool ?? gate.row.tool;
	const tools = app.deps.tools(activeTool === "grok" ? { grokSettings: true } : {});
	const plan = launchPlan(config, gate.row, tools, {
		cwd,
		...(options.continue === true ? { continue: true } : {}),
		...(options.tool === undefined ? {} : { tool: options.tool }),
		...(options.args === undefined ? {} : { args: options.args }),
		...(options.replaceArgs === true ? { replaceArgs: true } : {}),
	});
	const label = launchLabel(plan);
	if (plan.blocked !== undefined) throw new Error(plan.blocked);
	// Codex's hook check and OpenCode's plugin check come first: a no to one must leave no lock taken over and no step done.
	const launching = await checkedOrPlain(app, plan);
	if (launching === undefined) return "Not launched.";
	// Grok's settings, when they aren't the ones the person approved, are asked about first (src/agent/launch.ts
	// grokSettingsSteps): a no leaves no lock taken over and no step done; a yes approves the list it showed.
	const settings = launching.steps.find((step) => step.fix === "approve-grok-settings");
	if (settings !== undefined) {
		if (!(await settingsApproved(app, settings))) return "Not launched.";
		if (!(await runFix(app, () => app.deps.applyFix("approve-grok-settings", config, gate.row, tools, plan.cwd, settings.grokSettings?.shown)))) return "Not launched.";
	}
	// Plain Codex or OpenCode opens no agent: it takes no lock over (nor asks about a second session, withoutOrrery).
	if (gate.takeover !== undefined && launching.withoutOrrery !== true) {
		if (app.deps.takeoverAgent === undefined) throw new Error("Remote takeover is unavailable here.");
		if (!(await app.host.open(new ConfirmModal(safeLines(gate.takeover))))) return "Not launched.";
		await app.deps.takeoverAgent(row.name);
	}
	for (const step of launching.steps) {
		if (step === settings) continue;
		if (!step.confirm) {
			await app.host.open(new MessageModal(label, safeLines(step.text)));
			continue;
		}
		if (!(await app.host.open(new ConfirmModal(safeLines(step.text))))) return "Not launched.";
		const { fix } = step;
		if (fix !== undefined && !(await runFix(app, () => app.deps.applyFix(fix, config, gate.row, tools, plan.cwd)))) return "Not launched.";
	}
	const exit = await runAgent(launching, (p) => app.deps.launch(p));
	const plain = launching.withoutOrrery === true ? ", started without Orrery: that session was not recorded" : "";
	return exitText(label, exit) ?? `Back from ${label} (${row.name})${plain}.`;
}

export function launchAgent(
	app: App,
	row: AgentRow | undefined,
	options: { readonly continue?: boolean; readonly tool?: AgentTool; readonly args?: readonly string[]; readonly replaceArgs?: boolean } = {},
): void {
	const config = app.config;
	if (row === undefined || config === undefined) return;
	app.run(`${options.continue === true ? "Continuing" : "Launching"} ${row.name}`, () => executeLaunch(app, config, row, options));
}

/** E: the agent's instructions in $EDITOR (the template first, when it has none; src/agent/editor.ts). */
export function editInstructions(app: App, row: AgentRow | undefined): void {
	const config = app.config;
	if (row === undefined || config === undefined) return;
	app.run(`Editing ${row.name}'s instructions`, async () => {
		// Before the template is written: where nothing may be edited (the demo), nothing is written either.
		const editor = app.deps.edit;
		if (editor === undefined) throw new Error("Editing instructions is unavailable here.");
		const agent = findAgent(config, row.name);
		const done = await editInstructionsFile(agent, () => app.deps.overview(config).find((r) => r.name === row.name), (path) => editor(path));
		if (done.failed !== undefined) throw new Error(`The editor ${done.failed}; the file is as it left it.`);
		return done.readsAt === undefined ? `Saved ${row.name}'s instructions.` : `Saved. ${row.name} reads them at its ${done.readsAt}.`;
	});
}

/** M: walks the summary picker, tests the pick, and switches the agent to it (or back to the config's model). */
export function chooseSummaryModel(app: App, row: AgentRow | undefined): void {
	const config = app.config;
	if (row === undefined || config === undefined) return;
	app.run(`Summary model for ${row.name}`, async () => {
		const sources = await app.deps.sources(config, row);
		const target = app.deps.target(config, row.name, (message) => app.say(message));
		const { choice: now, source } = target.current();
		const configured = target.configured();
		const reset = `Back to the config's model (${configured.provider}/${configured.modelId})`;
		// OpenCode's models are OpenCode's to list (its providers, its logins): the TUI can't know them, so it says where.
		const inside = "OpenCode's models (chosen inside OpenCode)";
		const picked = await pickSummaryModel(menuUI(app.host), sources, { heading: summaryLine(now, source), thinking: now.thinking, askThinking: true, extra: [...(source === "chat" ? [reset] : []), inside] });
		if (picked !== undefined && "extra" in picked && picked.extra === inside) {
			return `OpenCode's models are picked inside OpenCode: open ${row.name} there, then /compactor.`;
		}
		const choice = pickedChoice(picked);
		if (choice instanceof Error) throw choice;
		if (choice === undefined && !(picked !== undefined && "extra" in picked)) return undefined;
		return switchSummaryModel(sources, target, choice, app.deps.testChoice);
	});
}

async function askKb(app: App, title: string, bytes: number): Promise<number | undefined> {
	const text = await app.host.open(new InputModal(title, String(kb(bytes))));
	if (text === undefined) return undefined;
	const n = Number(text);
	if (!Number.isInteger(n) || n < 1) throw new Error("Enter a whole number of KB.");
	return n * 1000;
}

/** An agent's `reads`, as the settings list and the details show it. */
export const readsText = (reads: readonly string[]) => (reads.length === 0 ? "none" : reads.includes("*") ? "all agents" : reads.map(safeText).join(", "));

/** An agent's `guard` mode, as the settings list and the details show it. */
export const guardText = (guard: AgentGuardMode | undefined): string => guard ?? "on";

/** An agent's default launch flags (`tool_args`), as the settings list and details show it. */
export const toolArgsText = (args: readonly string[] | undefined): string => {
	const text = formatToolArgs(args);
	return text === "" ? "none" : safeText(text);
};

const GUARD_LABELS: Record<AgentGuardMode, string> = {
	on: "on — full guard (default)",
	"orrery-only": "orrery-only — protect Orrery's data & hook/MCP wiring",
	off: "off — no Orrery guard",
};

interface FlagPreset {
	readonly args: readonly string[];
	readonly label: string;
}

/** Tool-specific auto-approve / permission presets shown in Launch flags and Open with…. */
const TOOL_FLAG_PRESETS: Partial<Record<AgentTool, readonly FlagPreset[]>> = {
	antigravity: [
		{ args: ["--dangerously-skip-permissions"], label: "--dangerously-skip-permissions — skip all permission prompts" },
		{ args: ["--mode", "auto"], label: "--mode auto — auto-approve safe actions" },
	],
	"claude-code": [
		{ args: ["--dangerously-skip-permissions"], label: "--dangerously-skip-permissions — skip all permission prompts" },
		{ args: ["--permission-mode", "auto"], label: "--permission-mode auto — auto-approve safe actions" },
	],
	grok: [
		{ args: ["--always-approve"], label: "--always-approve — auto-approve all tool executions" },
		{ args: ["--permission-mode", "auto"], label: "--permission-mode auto — auto-approve safe actions" },
	],
	codex: [
		{ args: ["--dangerously-bypass-approvals-and-sandbox"], label: "--dangerously-bypass-approvals-and-sandbox — bypass approvals and sandbox" },
		{ args: ["--approve-for-me"], label: "--approve-for-me — automatic review in workspace sandbox" },
	],
};

/** O: opens the agent with one-off launch options (continue, skip-permissions, another tool, or custom flags). */
export function openAgentWith(app: App, row: AgentRow | undefined): void {
	const config = app.config;
	if (row === undefined || config === undefined) return;
	app.run(`Open ${row.name}`, async () => {
		type Choice = { readonly continue?: boolean; readonly tool?: AgentTool; readonly args?: readonly string[]; readonly replaceArgs?: boolean };
		const primary = TOOL_FLAG_PRESETS[row.tool]?.[0];
		const hasPrimary = primary !== undefined && primary.args.every((flag) => row.toolArgs?.includes(flag));
		const entries: Array<{ readonly label: string; readonly pick: () => Promise<Choice | undefined> }> = [
			{ label: `Continue last session (${toolLabel(row)})`, pick: async () => ({ continue: true }) },
			{ label: `New session (${toolLabel(row)})`, pick: async () => ({}) },
			...(primary !== undefined && !hasPrimary
				? [
						{ label: `Continue with ${formatToolArgs(primary.args)}`, pick: async () => ({ continue: true, args: primary.args }) },
						{ label: `New session with ${formatToolArgs(primary.args)}`, pick: async () => ({ args: primary.args }) },
					]
				: []),
			{
				label: "Open in another tool…",
				pick: async () => {
					const label = await app.host.open(new SelectModal("Tool for this session:", AGENT_TOOLS.map((t) => TOOL_LABELS[t])));
					const tool = AGENT_TOOLS.find((t) => TOOL_LABELS[t] === label);
					if (tool === undefined) return undefined;
					const mode = await app.host.open(new SelectModal(`Open ${row.name} in ${TOOL_LABELS[tool]}:`, ["New session", "Continue last session"]));
					if (mode === undefined) return undefined;
					return { tool, ...(mode === "Continue last session" ? { continue: true } : {}) };
				},
			},
			{
				label: "Continue with custom flags…",
				pick: async () => {
					const raw = await app.host.open(new InputModal("Flags for this continued session (empty: none):", formatToolArgs(row.toolArgs)));
					return raw === undefined ? undefined : { continue: true, args: parseToolArgs(raw), replaceArgs: true };
				},
			},
			{
				label: "New session with custom flags…",
				pick: async () => {
					const raw = await app.host.open(new InputModal("Flags for this session (empty: none):", formatToolArgs(row.toolArgs)));
					return raw === undefined ? undefined : { args: parseToolArgs(raw), replaceArgs: true };
				},
			},
		];
		const picked = await app.host.open(new SelectModal(`Open ${row.name}:`, entries.map((e) => e.label)));
		const entry = entries.find((e) => e.label === picked);
		if (entry === undefined) return undefined;
		const choice = await entry.pick();
		if (choice === undefined) return undefined;
		return executeLaunch(app, config, row, choice);
	});
}

/** Space: shows every action for the selected agent alongside its shortcut. */
export function openActionsMenu(
	app: App,
	row: AgentRow | undefined,
	callbacks: {
		readonly onDetails?: () => void;
		readonly onSort?: () => void;
		readonly sortLabel?: string;
		readonly onNew: () => void;
	},
): void {
	if (app.config === undefined) return;
	let runAction: (() => void) | undefined;
	app.run("Actions", async () => {
		const items: Array<{ readonly label: string; readonly run: () => void }> = [];
		if (row !== undefined) {
			items.push(
				{ label: "Open (new session)          Enter", run: () => launchAgent(app, row) },
				{ label: "Continue last session       c", run: () => launchAgent(app, row, { continue: true }) },
				{ label: "Open with…                  o", run: () => openAgentWith(app, row) },
				{ label: "Settings                    s", run: () => editAgent(app, row) },
			);
			if (callbacks.onDetails !== undefined) items.push({ label: "Details                     i", run: callbacks.onDetails });
			items.push(
				{ label: "Summary model               m", run: () => chooseSummaryModel(app, row) },
				{ label: "Instructions                e", run: () => editInstructions(app, row) },
				{ label: "Browse memory               b", run: () => browseAgent(app, row) },
				{ label: "Rename                      r", run: () => renameAgentAction(app, row) },
				{ label: "Archive                     a", run: () => archiveAgentAction(app, row) },
			);
			if (row.unconfirmed !== undefined && app.deps.clearUnconfirmed !== undefined) {
				items.push({ label: `Clear unconfirmed (${row.unconfirmed.dropped})`, run: () => clearUnconfirmedAction(app, row) });
			}
		}
		if (callbacks.onSort !== undefined) {
			const sortTitle = `Sort: ${callbacks.sortLabel ?? "order"}`.padEnd(28);
			items.push({ label: `${sortTitle}v`, run: callbacks.onSort });
		}
		items.push({ label: "New agent                   n", run: callbacks.onNew });
		const picked = await app.host.open(new SelectModal(row === undefined ? "Actions" : `${row.name}: actions`, items.map((item) => item.label)));
		if (picked === undefined) return undefined;
		runAction = items.find((item) => item.label === picked)?.run;
		return undefined;
	});
	void app.idle().then(() => {
		if (runAction !== undefined) setImmediate(() => runAction?.());
	});
}

/** Clears the unconfirmed-messages counter for `row` after user review. */
export function clearUnconfirmedAction(app: App, row: AgentRow | undefined): void {
	if (row === undefined || app.deps.clearUnconfirmed === undefined) return;
	const clear = app.deps.clearUnconfirmed;
	app.run(`Clearing unconfirmed for ${row.name}`, async () => {
		const cleared = clear(row.dataDir);
		return cleared === 0
			? `${row.name} has no unconfirmed messages to clear.`
			: `Cleared ${cleared} unconfirmed ${cleared === 1 ? "message" : "messages"} for ${row.name}.`;
	});
}

/** C: changes one of the agent's settings in the config file. */
export function editAgent(app: App, row: AgentRow | undefined): void {
	if (row === undefined || app.config === undefined) return;
	if (!app.deps.configWritable()) {
		app.say(readOnlyConfigText(app.deps.configPath), "error");
		return;
	}
	app.run(`Editing ${row.name}`, async () => {
		const hasRemotes = row.remote !== undefined || (app.config?.remotes.size ?? 0) > 0;
		const mainItems = [
			`Tool: ${toolLabel(row)}`,
			`Launch flags: ${toolArgsText(row.toolArgs)}`,
			`Guard: ${guardText(row.guard)}`,
			`Reads: ${readsText(row.reads)}`,
			`Folder: ${row.folder === undefined ? "none" : safeText(row.folder)}`,
			...(hasRemotes ? [`Memory home: ${row.remote ?? "local"}`] : []),
			"Advanced… (view size, summaries, compact, Ori)",
		];
		let picked = await app.host.open(new SelectModal(`${row.name}: change which setting?`, mainItems));
		if (picked === undefined) return undefined;
		if (picked.startsWith("Advanced…")) {
			const advanced = [
				`View size: ${kb(row.viewBudget)} KB`,
				`Summary-call size: ${kb(row.summaryContextBytes)} KB`,
				`Summary jobs: ${row.summaryJobs}`,
				`Claude Code compacts at: ${Math.round(row.compactAt / 1000)}K tokens`,
				`Launcher: ${row.launcher === "ori" ? "Ori" : "Direct"}`,
				`Ori model: ${safeText(row.oriModel ?? "default")}`,
			];
			picked = await app.host.open(new SelectModal(`${row.name}: advanced settings`, advanced));
			if (picked === undefined) return undefined;
		}
		let key: EditableKey;
		let value: string | number | readonly string[];
		const setting = picked.split(":")[0];
		switch (setting) {
			case "Tool": {
				const label = await app.host.open(new SelectModal("Tool:", AGENT_TOOLS.map((t) => TOOL_LABELS[t])));
				const tool = AGENT_TOOLS.find((t) => TOOL_LABELS[t] === label);
				if (tool === undefined) return undefined;
				key = "tool";
				value = tool;
				break;
			}
			case "Launch flags": {
				const presets = TOOL_FLAG_PRESETS[row.tool];
				key = "tool_args";
				if (presets !== undefined) {
					const noneLabel = "none — no default flags";
					const customLabel = "Custom flags…";
					const choice = await app.host.open(
						new SelectModal(`Launch flags (${TOOL_LABELS[row.tool]}):`, [noneLabel, ...presets.map((p) => p.label), customLabel]),
					);
					if (choice === undefined) return undefined;
					if (choice === noneLabel) {
						value = [];
						break;
					}
					const preset = presets.find((p) => p.label === choice);
					if (preset !== undefined) {
						value = preset.args;
						break;
					}
				}
				const raw = await app.host.open(new InputModal("Default launch flags for this agent's tool (empty clears):", formatToolArgs(row.toolArgs)));
				if (raw === undefined) return undefined;
				value = parseToolArgs(raw);
				break;
			}
			case "Folder": {
				const folder = await app.host.open(new InputModal("Folder (an absolute path; empty: none, it opens wherever it is opened):", row.folder ?? ""));
				if (folder === undefined) return undefined;
				key = "folder";
				value = folder === "" ? "" : expandHome(folder);
				break;
			}
			case "View size": {
				const bytes = await askKb(app, "View size in KB (the memory view's ceiling):", row.viewBudget);
				if (bytes === undefined) return undefined;
				key = "view_bytes";
				value = bytes;
				break;
			}
			case "Summary-call size": {
				const bytes = await askKb(app, "Summary-call size in KB (context per summary call):", row.summaryContextBytes);
				if (bytes === undefined) return undefined;
				const count = app.config?.agents.size ?? 1;
				if (count > 1) {
					const scope = await app.host.open(
						new SelectModal(`Apply ${kb(bytes)} KB summary-call size to:`, [
							`Only ${row.name}`,
							`All agents (${count}, config default)`,
						]),
					);
					if (scope === undefined) return undefined;
					if (scope.startsWith("All agents")) {
						app.config = app.deps.editConfig((text, dir) => setDefaultCompactorContextBytes(text, dir, bytes));
						app.refresh();
						return `Summary-call size set to ${kb(bytes)} KB for all agents.`;
					}
				}
				key = "compactor_context_bytes";
				value = bytes;
				break;
			}
			case "Summary jobs": {
				const text = await app.host.open(new InputModal("Summary jobs (summaries made at once):", String(row.summaryJobs)));
				if (text === undefined) return undefined;
				const n = Number(text);
				if (!Number.isInteger(n) || n < 1) throw new Error("Enter a whole number, at least 1.");
				key = "compactor_jobs";
				value = n;
				break;
			}
			case "Claude Code compacts at": {
				const least = COMPACT_AT_MIN / 1000;
				const text = await app.host.open(new InputModal(`Compact Claude Code's conversation at how many thousand tokens (at least ${least}):`, String(Math.round(row.compactAt / 1000))));
				if (text === undefined) return undefined;
				const n = Number(text);
				if (!Number.isInteger(n) || n < least) throw new Error(`Enter a whole number of thousands, at least ${least}.`);
				key = "compact_at";
				value = n * 1000;
				break;
			}
			case "Launcher": {
				const launcher = await app.host.open(new SelectModal("Launcher:", ["Direct", "Ori"]));
				if (launcher === undefined) return undefined;
				key = "launcher";
				value = launcher.toLowerCase();
				break;
			}
			case "Ori model": {
				const model = await app.host.open(new InputModal("Ori model (empty clears):", row.oriModel ?? ""));
				if (model === undefined) return undefined;
				key = "ori_model";
				value = model;
				break;
			}
			case "Reads": {
				const others = [...app.config!.agents.keys()].filter((name) => name !== row.name);
				const picks = await app.host.open(new CheckListModal(`${row.name} may read which agents? (it always reads itself)`, others.map((name) => ({ label: name, value: name, checked: row.reads.includes(name) })), { all: { label: "All agents, including ones added later", checked: row.reads.includes("*") } }));
				if (picks === undefined) return undefined;
				key = "reads";
				value = picks === "all" ? ["*"] : picks;
				break;
			}
			case "Guard": {
				const pickedGuard = await app.host.open(new SelectModal("Guard:", AGENT_GUARD_MODES.map((mode) => GUARD_LABELS[mode])));
				const mode = AGENT_GUARD_MODES.find((m) => GUARD_LABELS[m] === pickedGuard);
				if (mode === undefined) return undefined;
				key = "guard";
				value = mode;
				break;
			}
			case "Memory home": {
				const remotes = [...app.config!.remotes.keys()];
				const homes = ["local (this machine)", ...remotes];
				const home = await app.host.open(new SelectModal("Memory home:", homes));
				if (home === undefined) return undefined;
				const remote = homes.indexOf(home) === 0 ? undefined : home;
				if (remote === row.remote) return "Memory home is unchanged.";
				if (remote !== undefined && row.remote !== undefined) throw new Error(`${row.name} uses remote ${row.remote}; make it local first.`);
				if (remote === undefined) {
					if (app.deps.localAgent === undefined) throw new Error("Changing memory home is unavailable here.");
					return app.deps.localAgent(row.name);
				}
				if (app.deps.pushAgent === undefined) throw new Error("Changing memory home is unavailable here.");
				return app.deps.pushAgent(row.name, remote);
			}
			default:
				return undefined;
		}
		app.deps.editConfig((text, dir) => setAgentKey(text, dir, row.name, key, value));
		return key === "tool" || key === "folder" || key === "tool_args" ? `Saved. ${row.name} launches with it next time.` : `Saved. It applies when ${row.name} next opens.`;
	});
}

/** Imports an agent through the CLI's pull path; settings and memory come from the chosen remote. */
export async function addFromRemote(app: App): Promise<string | undefined> {
	const config = app.config!;
	if (app.deps.remoteAgents === undefined || app.deps.pullAgent === undefined) throw new Error("Remote agent import is unavailable here.");
	const remote = await app.host.open(new SelectModal("Remote:", [...config.remotes.keys()]));
	if (remote === undefined) return undefined;
	app.say(`Loading agents from ${remote}…`);
	const existing = new Set([...config.agents.keys()].map((name) => name.toLowerCase()));
	const agents = (await app.deps.remoteAgents(config, remote)).filter((entry) => !existing.has(entry.lane.toLowerCase()));
	if (agents.length === 0) return `No new agents on remote ${remote}; any agents there are already configured here.`;
	const labels = agents.map((entry) => safeText(entry.lane));
	const selected = await app.host.open(new SelectModal(`Agent on ${remote}:`, labels));
	if (selected === undefined) return undefined;
	const folder = await app.host.open(new InputModal("Its default folder (empty: none, it opens wherever you open it):", ""));
	if (folder === undefined) return undefined;
	app.say(`Pulling ${selected} from ${remote}…`);
	return app.deps.pullAgent(agents[labels.indexOf(selected)].lane, remote, folder === "" ? undefined : expandHome(folder));
}

/**
 * N, Empty agent (src/tui/pages/new-agent.ts): asks its name, default folder (none: it opens wherever it is opened),
 * tool and summary model, writes it and its instructions' template, then offers the wiring.
 */
export async function emptyAgent(app: App, config: HarnessConfig): Promise<string | undefined> {
	const name = await app.host.open(new InputModal("New agent's name (letters, digits, - and _):"));
	if (!name) return undefined;
	const problem = agentNameProblem(name);
	if (problem !== undefined) throw new Error(problem);
	if ([...config.agents.keys()].some((n) => n.toLowerCase() === name.toLowerCase())) throw new Error(`An agent named ${name} already exists.`);
	const folderText = await app.host.open(new InputModal("Its default folder (empty: none, it opens wherever you open it):", app.deps.cwd));
	if (folderText === undefined) return undefined;
	const folder = folderText === "" ? undefined : expandHome(folderText);
	if (folder !== undefined && !isAbsolute(folder)) throw new Error("The folder must be an absolute path.");
	const checks = app.deps.tools();
	const tools = checks.filter((t) => t.id !== "ori");
	const found = tools.filter((t) => t.path !== undefined);
	const toolLabel = await app.host.open(new SelectModal("Its tool:", (found.length > 0 ? found : tools).map((t) => t.label)));
	const tool = AGENT_TOOLS.find((t) => TOOL_LABELS[t] === toolLabel);
	if (tool === undefined) return undefined;
	const throughOri = checks.some((t) => t.id === "ori" && t.path !== undefined) ? await app.host.open(new SelectModal("Launch through Ori?", ["No", "Yes"])) : "No";
	if (throughOri === undefined) return undefined;
	const sources = await app.deps.sources(config, { launcher: throughOri === "Yes" ? "ori" : "direct" });
	const choice = pickedChoice(await pickSummaryModel(menuUI(app.host), sources, { heading: `${name}'s summaries`, thinking: "low", askThinking: true }));
	if (choice instanceof Error) throw choice;
	if (choice === undefined) return undefined;
	const test = await app.deps.testChoice(sources, choice);
	if (!test.ok) throw new Error(`Not added: ${test.reason}.`);
	const added = app.deps.editConfig((text, dir) =>
		addAgent(text, dir, { name, ...(folder === undefined ? {} : { folder }), tool, launcher: throughOri === "Yes" ? "ori" : "direct", compactorModel: `${choice.provider}/${choice.modelId}`, compactorThinking: choice.thinking }),
	);
	// An archived agent's data folder, brought back under its name, keeps its instructions.
	const agent = added.agents.get(name);
	if (agent !== undefined && readInstructions(agent.dir) === undefined) app.deps.writeInstructions(agent.dir, instructionsTemplate(name));
	await wireAgent(app, name);
	return `Added ${name}. Press Enter to open it, E to write its instructions.`;
}

/** B: writes the agent's memory page and says where (and opens it when a display is there). */
export function browseAgent(app: App, row: AgentRow | undefined): void {
	const config = app.config;
	if (row === undefined || config === undefined) return;
	app.run(`Writing ${row.name}'s memory page`, async () => {
		if (!row.hasMemory) throw new Error(`${row.name} has no memory yet.`);
		const { path, opened } = app.deps.browse(config, row.name);
		return opened === undefined ? `Wrote ${path} (no display here: open it yourself).` : `Wrote ${path} and opened it.`;
	});
}

/** A: takes the agent out of the config (its block kept as comments at the end); its memory stays where it is. */
export function archiveAgentAction(app: App, row: AgentRow | undefined): void {
	if (row === undefined || app.config === undefined) return;
	const refusal = archiveRefusal(row);
	if (refusal !== undefined) {
		app.say(refusal, "error");
		return;
	}
	if (!app.deps.configWritable()) {
		app.say(readOnlyConfigText(app.deps.configPath), "error");
		return;
	}
	app.run(`Archiving ${row.name}`, async () => {
		const question = `Archive ${row.name}? It leaves the config; its memory stays in ${row.dataDir}. Its settings are kept as comments at the end of config.toml.`;
		if (!(await app.host.open(new ConfirmModal(safeLines(hardWrap(question, 56).join("\n")))))) return undefined;
		// The agent may have been opened while the question was up: look again before writing.
		app.refresh();
		const fresh = app.agents.find((r) => r.name === row.name);
		if (fresh === undefined) throw new Error(`${row.name} is no longer in the config.`);
		const now = archiveRefusal(fresh);
		if (now !== undefined) throw new Error(now);
		const day = localIso(new Date(app.deps.now())).slice(0, 10);
		app.deps.editConfig((text, dir) => archiveAgent(text, dir, row.name, day));
		return `Archived ${row.name}.`;
	});
}

/**
 * R: renames a closed agent (src/agent/rename.ts): its config block, the reads that name it and its data folder. Asks
 * for the new name; the rename itself checks everything again, since the agent may have been opened meanwhile.
 */
export function renameAgentAction(app: App, row: AgentRow | undefined): void {
	const rename = app.deps.renameAgent;
	if (row === undefined || app.config === undefined || rename === undefined) return;
	const refusal = archiveRefusal(row) ?? (row.remote === undefined ? undefined : `${row.name} has a remote (${row.remote}), which keeps its copy under its name; rename it after making it local.`);
	if (refusal !== undefined) {
		app.say(refusal, "error");
		return;
	}
	if (!app.deps.configWritable()) {
		app.say(readOnlyConfigText(app.deps.configPath), "error");
		return;
	}
	app.run(`Renaming ${row.name}`, async () => {
		const typed = await app.host.open(new InputModal(`Rename ${row.name} to (letters, digits, - and _):`, row.name));
		const name = typed?.trim();
		if (name === undefined || name === "" || name === row.name) return undefined;
		const problem = agentNameProblem(name);
		if (problem !== undefined) throw new Error(problem);
		const said = rename(row.name, name);
		await app.host.open(new MessageModal(`Renamed ${row.name}`, said.trim()));
		return said.split("\n")[0];
	});
}
