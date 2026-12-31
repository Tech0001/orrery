/** The TUI's real dependencies: orrery's shared functions, and the terminal hand-off for launching. */

import { join } from "node:path";
import type { TUI } from "@earendil-works/pi-tui";
import { addRemoteCommand, agentRemoteCommand, pullAgentCommand } from "../cli/remote.ts";
import { clearUnconfirmed } from "../claude/transcript.ts";
import { browseCommand } from "../cli/commands.ts";
import { listChats } from "../import/chats.ts";
import { createFromPreview } from "../import/create-agent.ts";
import { dryRun } from "../import/dry-run.ts";
import { startBuild } from "../agent/build.ts";
import { agentCompactorTarget } from "../agent/compactor-target.ts";
import { type ConfigFile, configOf, readConfigFile, unchangedConfig } from "../agent/config.ts";
import { configWritable, editConfigOnce } from "../agent/config-edit.ts";
import { configureHttp } from "../agent/http.ts";
import { pageOpener } from "../agent/agent-commands.ts";
import { runEditor } from "../agent/editor.ts";
import { execWithReturn } from "../agent/exec.ts";
import { writeInstructions } from "../agent/instructions.ts";
import { applyFix, canExecLaunch, checkCodexHooks, checkOpenCodePlugin, launchLabel, runTool, toolEnv } from "../agent/launch.ts";
import { orreryCommand } from "../codex/launch.ts";
import { loginRows, removeLogin, saveKey, signIn } from "../agent/logins.ts";
import { agentOverview, agentUsage, OverviewCache } from "../agent/overview.ts";
import { versionNumber } from "../agent/running.ts";
import { renamedText, renameAgentNow } from "../agent/rename.ts";
import { openSummarySources, testChoice } from "../agent/summary-sources.ts";
import { checkTools, probeOri, installSteps, runningRoot, runningVersion, wiringRoot, runInstall } from "../agent/tools.ts";
import { settingsDataDir } from "../grok/settings-keys.ts";
import { installedVersion, updateCheck } from "../install/update.ts";
import { openStorage } from "../remote/index.ts";
import type { AppDeps } from "./app.ts";
import { colorWanted, makeTheme } from "./theme.ts";

/**
 * The config the TUI runs with: the file as its gate read and judged it (src/cli/gate.ts Gated.configFile), and how to
 * read and judge it again (the gate, run again for the same file).
 */
export interface JudgedConfig {
	readonly file: ConfigFile;
	readonly judge: () => ConfigFile;
}

/**
 * The TUI's config, read as the gate reads it: the file as last judged, while it is unchanged (unchangedConfig); once it
 * changed (another program wrote it, or this TUI did), judged again before it is used. Never a read the gate didn't
 * judge. Without `judged` (the TUI as a library, tests): `configPath`, read once each time it changed.
 */
export function judgedConfig(configPath: string, judged?: JudgedConfig): () => ConfigFile {
	const judge = judged?.judge ?? (() => readConfigFile(configPath));
	let file = judged?.file;
	return () => {
		if (file === undefined || !unchangedConfig(file)) file = judge();
		return file;
	};
}

/** Best-effort stdout drain so terminal restore escape codes flush before POSIX exec replaces the process. */
function flushStdout(): Promise<void> {
	return new Promise((resolve) => {
		if (process.stdout.writableEnded || process.stdout.destroyed) {
			resolve();
			return;
		}
		process.stdout.write("", () => resolve());
	});
}

/** Releases cached heap memory when running under Bun while the TUI is parked behind a child process. */
function reclaimHeap(): void {
	const bun = (globalThis as { Bun?: { gc?: (sync?: boolean) => void } }).Bun;
	try {
		bun?.gc?.(true);
	} catch {
		// best effort
	}
}

/** AppDeps for a real terminal. */
export function realDeps(options: {
	configPath: string;
	tui: TUI;
	quit: () => void;
	config?: JudgedConfig;
	onSuspend?: (suspended: boolean) => void;
}): AppDeps {
	configureHttp();
	const cache = new OverviewCache({ changed: () => options.tui.requestRender() });
	const { tui } = options;
	const current = judgedConfig(options.configPath, options.config);
	/** The config's data folder, where the record of approved Grok settings is; none before there is a config that loads. */
	const dataDirOf = (): string | undefined => {
		try {
			return current().config?.dataDir;
		} catch {
			return undefined;
		}
	};
	return {
		configPath: options.configPath,
		cwd: process.cwd(),
		theme: makeTheme(colorWanted()),
		loadConfig: () => configOf(current()),
		configWritable: () => configWritable(options.configPath),
		// What it wrote is judged too before it is used: the next read finds the file changed.
		editConfig: (edit) => {
			editConfigOnce(current(), edit);
			return configOf(current());
		},
		overview: (config) => agentOverview(config, { cache }),
		remotes: (config) => cache.remotes(config),
		refreshRemote: (config, name) => cache.refreshRemote(config, name),
		takeoverAgent: (name) => agentRemoteCommand(current(), ["takeover", name], { yes: true }),
		addRemote: (name, request, interaction) => addRemoteCommand(current(), name, request, interaction),
		remoteAgents: (config, name) => openStorage(config, name).list(),
		pullAgent: (name, remote, folder) => pullAgentCommand(current(), name, remote, folder),
		renameAgent: (name, next) => renamedText(renameAgentNow(current(), name, next)),
		clearUnconfirmed,
		pushAgent: (name, remote) => agentRemoteCommand(current(), ["push", name], { to: remote }),
		localAgent: (name) => agentRemoteCommand(current(), ["local", name]),
		usage: (config, days, only) => agentUsage(config, days, only),
		// Grok's row says, when asked, whether Grok's settings are as approved: the record in the config's data folder (with
		// no config that loads, the one of the config Orrery runs with).
		tools: (options = {}) => checkTools({ ...(options.probeWrangler === undefined ? {} : { probeWrangler: options.probeWrangler }), ...(options.grokSettings === true ? { grokSettings: dataDirOf() ?? settingsDataDir(process.env) } : {}) }),
		ori: () => probeOri(),
		sources: (config, agent) => openSummarySources(config, agent),
		target: (config, agent, report = () => {}) => agentCompactorTarget(config, agent, { report }),
		loginRows,
		saveKey,
		signIn,
		removeLogin,
		testChoice: (sources, choice) => testChoice(sources, choice),
		launch: async (plan) => {
			// Pause background 2s polling and leave the alternate screen without printing the last frame above the tool.
			options.onSuspend?.(true);
			tui.stop({ preserveScreen: true });
			cache.clear();
			try {
				await flushStdout();
				// Swap the ~75 MB Bun TUI out for a ~1–2 MB `/bin/sh` trampoline that runs the tool and execs Orrery
				// back when the tool exits (excluding OpenCode, which removes its temporary token file in-process).
				if (canExecLaunch(plan)) {
					execWithReturn({
						toolCommand: plan.command as string,
						toolArgs: plan.args,
						toolCwd: plan.cwd,
						toolEnv: toolEnv(plan, process.env),
						...(plan.withoutOrrery === true ? {} : { claimDir: join(plan.agentDir, "claims") }),
						returnCommand: orreryCommand(process.env),
						returnCwd: process.cwd(),
						agent: plan.agent,
						label: launchLabel(plan),
						...(plan.withoutOrrery === true ? { withoutOrrery: true } : {}),
					});
				}
				reclaimHeap();
				return await runTool(plan);
			} finally {
				tui.start();
				options.onSuspend?.(false);
				tui.requestRender(true);
			}
		},
		codexCheck: (plan, say) => checkCodexHooks(plan, { onCheck: say }),
		opencodeCheck: (plan, say) => checkOpenCodePlugin(plan, { onCheck: say }),
		applyFix: (fix, config, row, tools, cwd, shown) => applyFix(fix, config, row, tools, { ...(cwd === undefined ? {} : { cwd }), ...(shown === undefined ? {} : { shown }) }),
		edit: async (path) => {
			// As launch does: pause background polling, hand the terminal to the editor, and resume when it exits.
			options.onSuspend?.(true);
			tui.stop({ preserveScreen: true });
			cache.clear();
			reclaimHeap();
			try {
				return await runEditor(path);
			} finally {
				tui.start();
				options.onSuspend?.(false);
				tui.requestRender(true);
			}
		},
		// Grok's and Claude Code's steps keep the record of approved Grok settings in the config's data folder in step.
		installSteps: (check) => installSteps(check, wiringRoot().root, process.env, dataDirOf()),
		install: (steps) => runInstall(steps),
		browse: (config, agent) => {
			const agentDir = config.agents.get(agent)?.dir ?? "";
			const path = browseCommand(config, agent, join(agentDir, "memory.html"));
			const opener = process.env.ORRERY_NO_OPEN === "1" ? undefined : pageOpener();
			opener?.open(path);
			return { path, ...(opener === undefined ? {} : { opened: opener.command }) };
		},
		chats: () => listChats(),
		importPreview: (input) => dryRun(input),
		importCommit: (request) => createFromPreview(current(), request),
		startBuild: (name, agentDir) => startBuild(name, agentDir, { configPath: options.configPath }),
		writeInstructions,
		openUrl: (url) => {
			const opener = process.env.ORRERY_NO_OPEN === "1" ? undefined : pageOpener();
			opener?.open(url);
			return opener?.command;
		},
		installedVersion: () => installedVersion(process.env),
		updateNotice: async () => {
			let enabled = true;
			try {
				enabled = configOf(current()).updates.check;
			} catch {
				// no config yet (first run) or one that does not load: the TUI says that elsewhere; check anyway
			}
			return updateCheck(process.env, Date.now(), { enabled, running: versionNumber() });
		},
		about: () => ({ version: versionNumber(), root: runningRoot(), running: runningVersion() }),
		rows: () => tui.terminal.rows,
		now: () => Date.now(),
		quit: options.quit,
		requestRender: () => tui.requestRender(),
	};
}
