/** First run (spec §3.5): no config yet. Asks where memory lives, a first agent, a summary login and model, then wires the tool. */

import { existsSync, mkdirSync, rmSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { pickSummaryModel } from "../agent/compactor-menu.ts";
import { AGENT_TOOLS, agentNameProblem, type ModelChoice, parseConfig } from "../agent/config.ts";
import { addAgent, newConfigText } from "../agent/config-edit.ts";
import { instructionsTemplate, readInstructions } from "../agent/instructions.ts";
import { TOOL_LABELS } from "../agent/overview.ts";
import { explainFailure, safeText } from "../agent/source-labels.ts";
import { listSources, type SummarySources, usable } from "../agent/summary-sources.ts";
import type { Chat } from "../import/chats.ts";
import type { App } from "./app.ts";
import { InputModal, MessageModal, menuUI, SecretModal, SelectModal } from "./dialogs.ts";
import { expandHome, wireAgent } from "./pages/agent-actions.ts";
import { fromChat, NOT_IMPORTED } from "./pages/new-agent.ts";
import { signInInteraction } from "./signin.ts";

const WAYS = ["Sign in to ChatGPT", "Add an Anthropic key", "Add a Gemini key", "Add an OpenAI key", "Add an OpenRouter key", "Sign in to OpenRouter"] as const;
const KEY_NAMES: Record<string, string> = { "Add an Anthropic key": "anthropic", "Add a Gemini key": "gemini", "Add an OpenAI key": "openai", "Add an OpenRouter key": "openrouter" };
const errorText = (error: unknown) => safeText(error instanceof Error ? error.message : String(error));

/** The answer for data_dir, or undefined when it is the config's own folder (memory then lives beside the config). */
function dataFor(answer: string, configPath: string): string | undefined {
	return resolve(expandHome(answer)) === dirname(resolve(configPath)) ? undefined : answer;
}

/** Ensures one summary login exists, picks a model and thinking level, and tests it before returning. */
async function pickFirstSummary(app: App, sources: SummarySources, name: string): Promise<ModelChoice | undefined> {
	let addLogin = false;
	for (;;) {
		if (addLogin || !(await listSources(sources)).some(usable)) {
			addLogin = false;
			const way = await app.host.open(new SelectModal("Orrery needs one way to make summaries. Pick one:", [...WAYS]));
			if (way === undefined) return undefined;
			try {
				if (way === WAYS[0] || way === "Sign in to OpenRouter") {
					const provider = way === WAYS[0] ? "openai" : "openrouter";
					const { interaction, close } = signInInteraction(app, provider === "openai" ? "ChatGPT" : "OpenRouter");
					try {
						await app.deps.signIn(sources, interaction, provider);
					} catch (error) {
						throw new Error(explainFailure(provider, error instanceof Error ? error.message : String(error)));
					} finally {
						close();
					}
				} else {
					const label = way.replace(/^Add an? /, "").replace(/ key$/, "");
					const key = await app.host.open(new SecretModal(`${label} API key (paste it; it is not shown):`));
					if (key !== undefined) await app.deps.saveKey(sources, KEY_NAMES[way], key);
				}
			} catch (error) {
				await app.host.open(new MessageModal("That didn't work", errorText(error)));
			}
			continue;
		}
		const picked = await pickSummaryModel(menuUI(app.host), sources, { heading: `${name}'s summaries`, thinking: "low", askThinking: true, extra: ["Add another login"] });
		if (picked === undefined) return undefined;
		if ("extra" in picked) {
			addLogin = true;
			continue;
		}
		if ("none" in picked) {
			await app.host.open(new MessageModal("Summaries", picked.none));
			continue;
		}
		app.say(`Testing ${picked.choice.provider}/${picked.choice.modelId}…`);
		app.deps.requestRender();
		const test = await app.deps.testChoice(sources, picked.choice);
		app.say("");
		if (!test.ok) {
			await app.host.open(new MessageModal("That model didn't answer", `${test.reason}. Pick another.`));
			continue;
		}
		return picked.choice;
	}
}

/** Runs setup in the open TUI; true once the config is written. */
export async function firstRun(app: App): Promise<boolean> {
	app.setup = true;
	app.deps.requestRender();
	try {
		if (!app.deps.configWritable()) {
			await app.host.open(new MessageModal("Can't write the config", `Orrery can't write its config at ${safeText(app.deps.configPath)}. Make that folder writable, or set ORRERY_CONFIG to a config path you can write, then run orrery again.`));
			return false;
		}
		let dataText: string | undefined;
		let draft: ReturnType<typeof parseConfig> | undefined;
		while (draft === undefined) {
			dataText = await app.host.open(new InputModal("Welcome to Orrery. It keeps each agent's instructions and memory.\n\nWhere should memory live? (Esc leaves without writing anything)", "~/.orrery"));
			if (dataText === undefined) return false;
			if (dataText.trim() === "") continue;
			try {
				draft = parseConfig(newConfigText(dataFor(dataText, app.deps.configPath)), dirname(resolve(app.deps.configPath)));
				mkdirSync(draft.dataDir, { recursive: true, mode: 0o700 });
			} catch (error) {
				draft = undefined;
				await app.host.open(new MessageModal("Memory folder", `That folder won't do: ${errorText(error)}`));
			}
		}
		const data = dataText ?? "";
		let existingChats: readonly Chat[] = [];
		try {
			existingChats = app.deps.chats().chats;
		} catch {
			// A chat scan that fails must not block first-run setup.
		}
		if (existingChats.length > 0) {
			const kind = await app.host.open(new SelectModal("Your first agent:", ["Empty agent", "From an existing chat"]));
			if (kind === undefined) return false;
			if (kind === "From an existing chat") {
				const sources = await app.deps.sources(draft);
				let createdConfig = false;
				try {
					const message = await fromChat(app, draft, {
						chats: existingChats,
						pickSummary: async (agentName) => {
							const picked = await pickFirstSummary(app, sources, agentName);
							return picked === undefined ? undefined : { choice: picked, savedLoginsOnly: sources.savedLoginsOnly === true };
						},
						beforeCommit: () => {
							const existed = existsSync(app.deps.configPath);
							app.deps.editConfig((text) =>
								text.trim() === "" || text === newConfigText() ? newConfigText(dataFor(data, app.deps.configPath)) : text,
							);
							createdConfig = !existed;
						},
						afterCommit: () => {
							app.setup = false;
						},
						onCommitError: () => {
							if (createdConfig) rmSync(app.deps.configPath, { force: true });
						},
					});
					if (message === undefined || message === NOT_IMPORTED) return false;
					app.setup = false;
					app.showPage("agents");
					app.say(`Orrery is set up. ${message}`);
					return true;
				} catch (error) {
					await app.host.open(new MessageModal("Can't import chat", errorText(error)));
					return false;
				}
			}
		}
		let name: string | undefined;
		for (;;) {
			name = await app.host.open(new InputModal("Your first agent's name (letters, digits, - and _):"));
			if (name === undefined) return false;
			const problem = agentNameProblem(name);
			if (problem === undefined) break;
			await app.host.open(new MessageModal("Agent name", problem));
		}
		const folder = await app.host.open(new InputModal("Its folder:", app.deps.cwd));
		if (folder === undefined) return false;
		const found = app.deps.tools().filter((t) => t.id !== "ori" && t.path !== undefined);
		if (found.length === 0) {
			await app.host.open(new MessageModal("No tools found", "None of pi, OMP, Claude Code, Codex, OpenCode, Grok or Antigravity is on PATH. Install one, then run orrery again."));
			return false;
		}
		const toolLabel = await app.host.open(new SelectModal("Its tool:", found.map((t) => t.label)));
		const tool = AGENT_TOOLS.find((t) => TOOL_LABELS[t] === toolLabel);
		if (tool === undefined) return false;
		const sources = await app.deps.sources(draft);
		const chosen = await pickFirstSummary(app, sources, name);
		if (chosen === undefined) return false;
		const agentName = name;
		try {
			app.deps.editConfig((text, dir) =>
				addAgent(text.trim() === "" || text === newConfigText() ? newConfigText(dataFor(data, app.deps.configPath)) : text, dir, {
					name: agentName,
					folder: resolve(expandHome(folder)),
					tool,
					compactorModel: `${chosen.provider}/${chosen.modelId}`,
					compactorThinking: chosen.thinking,
				}),
			);
		} catch (error) {
			await app.host.open(new MessageModal("Can't write the config", `${errorText(error)}\nThe login you saved stays saved. Fix that and run orrery again.`));
			return false;
		}
		// The first agent starts with the instructions' template too (an archived agent's data folder keeps its own). The config
		// is written: a template that can't be is no reason to stop (the Agents page then says "no instructions").
		try {
			const made = app.deps.loadConfig().agents.get(agentName);
			if (made !== undefined && readInstructions(made.dir) === undefined) app.deps.writeInstructions(made.dir, instructionsTemplate(made.name));
		} catch (error) {
			await app.host.open(new MessageModal("Instructions", `${agentName}'s instructions template could not be written: ${errorText(error)}. Press E on its row to write them.`));
		}
		app.setup = false;
		await wireAgent(app, agentName);
		app.showPage("agents");
		app.say(`Orrery is set up. ${agentName} is ready: press L to launch it.`);
		return true;
	} finally {
		app.setup = false;
		app.refresh();
		app.deps.requestRender();
	}
}
