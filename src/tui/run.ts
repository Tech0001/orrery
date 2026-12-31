/** `orrery` in a terminal: starts the TUI on the alternate screen, refreshes it every 2 s, and restores the terminal on exit. */

import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { ProcessTerminal, type TUI, TuiAltScreen } from "@earendil-works/pi-tui";
import { defaultConfigPath, userConfigPath } from "../agent/config.ts";
import { RETURN_AGENT_ENV, RETURN_EXIT_ENV, RETURN_LABEL_ENV, RETURN_PLAIN_ENV } from "../agent/exec.ts";
import { exitText } from "../agent/launch.ts";
import { App, type Page } from "./app.ts";
import { type JudgedConfig, realDeps } from "./deps.ts";
import { agentsPage, selectAgent } from "./pages/agents.ts";
import { loginsPage } from "./pages/logins.ts";
import { toolsPage } from "./pages/tools.ts";
import { usagePage } from "./pages/usage.ts";
import { firstRun } from "./setup.ts";

/** The pages, in order. */
export const PAGES: Page[] = [agentsPage, loginsPage, usagePage, toolsPage];

/** The config the TUI reads and edits: --config (absolute), else the usual places, else where a new one goes. */
export function tuiConfigPath(option: string | undefined): string {
	if (option !== undefined) return resolve(option);
	return existsSync(defaultConfigPath()) ? defaultConfigPath() : userConfigPath();
}

/**
 * With --config, sets ORRERY_CONFIG to its absolute path, so everything the TUI starts or asks (a launched tool and
 * its plugin or extension, first run) uses the same config as the TUI.
 */
export function useConfigOption(option: string | undefined, env: NodeJS.ProcessEnv = process.env): void {
	if (option !== undefined) env.ORRERY_CONFIG = resolve(option);
}

/** Restores the terminal on SIGTERM or SIGHUP (a closed window, kill), then exits 128 + the signal; returns the undo. */
export function restoreOnSignals(
	restore: () => void,
	exit: (code: number) => void = (code) => process.exit(code),
	target: Pick<NodeJS.Process, "on" | "off"> | NodeJS.EventEmitter = process,
): () => void {
	const codes = { SIGTERM: 143, SIGHUP: 129 } as const;
	const handlers = (Object.keys(codes) as (keyof typeof codes)[]).map((signal) => {
		const handler = () => {
			restore();
			exit(codes[signal]);
		};
		target.on(signal, handler);
		return () => target.off(signal, handler);
	});
	return () => {
		for (const off of handlers) off();
	};
}

/**
 * Stops the TUI and leaves the alternate screen without drawing the last frame again, so a page that cannot draw
 * cannot keep the shell on the alternate screen. Never throws.
 */
export function stopTui(tui: TUI): void {
	try {
		tui.stop({ preserveScreen: true });
	} catch {
		// the terminal is already gone
	}
}

/**
 * Pausable periodic refresh controller so launching an agent or `$EDITOR` stops background polling and CPU churn while
 * the TUI is hidden, and resumes immediately when the child returns.
 */
export function createRefreshLoop(tick: () => void, ms = 2000): {
	readonly start: () => void;
	readonly pause: () => void;
	readonly resume: () => void;
	readonly stop: () => void;
	readonly active: () => boolean;
} {
	let timer: NodeJS.Timeout | undefined;
	let closed = false;
	const start = () => {
		if (closed || timer !== undefined) return;
		timer = setInterval(tick, ms);
	};
	const pause = () => {
		if (timer === undefined) return;
		clearInterval(timer);
		timer = undefined;
	};
	return {
		start,
		pause,
		resume: start,
		stop: () => {
			closed = true;
			pause();
		},
		active: () => timer !== undefined,
	};
}

/**
 * Reads and clears the one-shot environment variables set by `execWithReturn` when relaunching the TUI after a tool
 * exits, returning the agent to re-select and the status notice to show.
 */
export function consumeReturnState(env: NodeJS.ProcessEnv = process.env): { readonly agent?: string; readonly notice?: string } {
	const agent = env[RETURN_AGENT_ENV]?.trim();
	const label = env[RETURN_LABEL_ENV]?.trim();
	const exitRaw = env[RETURN_EXIT_ENV]?.trim();
	const plain = env[RETURN_PLAIN_ENV]?.trim() === "1";
	delete env[RETURN_AGENT_ENV];
	delete env[RETURN_LABEL_ENV];
	delete env[RETURN_EXIT_ENV];
	delete env[RETURN_PLAIN_ENV];
	if (!agent) return {};
	let notice: string | undefined;
	if (label && exitRaw !== undefined && /^-?\d+$/.test(exitRaw)) {
		const code = Number.parseInt(exitRaw, 10);
		notice = exitText(label, { code, signal: null }) ?? `Back from ${label} (${agent})${plain ? " (without Orrery)" : ""}.`;
	}
	return { agent, ...(notice === undefined ? {} : { notice }) };
}

/**
 * Runs the TUI until q (or Ctrl+C); returns the exit code. An uncaught error restores the terminal before it is printed.
 * `config`: the config as orrery's gate read and judged it, and how to judge it again (src/tui/deps.ts JudgedConfig);
 * every config the TUI reads after is judged first.
 */
export async function runTui(configOption?: string, options: { createDeps?: typeof realDeps; notice?: string; config?: JudgedConfig } = {}): Promise<number> {
	const returned = consumeReturnState(process.env);
	useConfigOption(configOption);
	const configPath = options.config?.file.path ?? tuiConfigPath(configOption);
	const terminal = new ProcessTerminal();
	const tui = new TuiAltScreen(terminal);
	let finish: (code: number) => void = () => {};
	const finished = new Promise<number>((resolve) => {
		finish = resolve;
	});
	let loop: ReturnType<typeof createRefreshLoop> | undefined;
	const app = new App(
		(options.createDeps ?? realDeps)({
			configPath,
			tui,
			quit: () => finish(0),
			...(options.config === undefined ? {} : { config: options.config }),
			onSuspend: (suspended) => {
				if (suspended) loop?.pause();
				else {
					app.refresh();
					loop?.resume();
				}
			},
		}),
		PAGES,
	);
	let stopped = false;
	const restore = () => {
		if (stopped) return;
		stopped = true;
		stopTui(tui);
	};
	const crash = (error: unknown) => {
		restore();
		process.stderr.write(`Orrery: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`);
		process.exit(1);
	};
	process.on("uncaughtException", crash);
	process.on("unhandledRejection", crash);
	const releaseSignals = restoreOnSignals(restore);
	loop = createRefreshLoop(() => {
		app.refresh();
		tui.requestRender();
	}, 2000);
	try {
		tui.addChild(app);
		tui.setFocus(app);
		app.refresh();
		if (returned.agent !== undefined) selectAgent(app, returned.agent);
		const notice = options.notice !== undefined && options.notice !== "" ? options.notice : returned.notice;
		if (notice !== undefined && notice !== "") app.say(notice);
		tui.start();
		if (!existsSync(configPath)) {
			firstRun(app).then((ok) => {
				if (!ok) finish(0);
			}, crash);
		}
		loop.start();
		return await finished;
	} finally {
		loop.stop();
		app.host.closeAll();
		restore();
		releaseSignals();
		process.off("uncaughtException", crash);
		process.off("unhandledRejection", crash);
	}
}
