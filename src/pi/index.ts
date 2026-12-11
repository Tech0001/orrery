/**
 * orrery inside pi: an agent folder, or any folder when ORRERY_AGENT names an agent, gets OptChat memory (spec
 * 2026-10-06-pi-extension-design; src/agent/pick.ts). Install with a one-line ~/.pi/agent/extensions/orrery.ts that
 * re-exports this file by absolute path (docs/pi.md); a symlink to this directory breaks the relative imports, because pi
 * resolves them from the link. pi and OMP load that entry in every session, so anywhere else (a folder that is no
 * agent's) it runs the guard with Orrery's own rules alone (plainGuard), and nothing more.
 * A pi or OMP started inside an agent's session, or from a coding tool's session that is no agent's (spec
 * 2026-10-19-no-agent-sessions §4c, src/agent/plain-nested.ts), opens no memory and records nothing (nestedIn).
 * In OMP, src/omp/index.ts builds this with `host: "omp"` (docs/omp.md).
 */

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { ExtensionAPI, ExtensionContext, ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { defaultConfigPath, type HarnessConfig, type AgentConfig, agentForCwd, loadConfig, protectInText } from "../agent/config.ts";
import { HOST_LABELS, holderFresh, holderHost, holdingTool, openElsewhere, openYielding, readHolder } from "../agent/handover.ts";
import { orreryHome } from "../agent/home.ts";
import { cutNotice, instructionsSection, readInstructions } from "../agent/instructions.ts";
import { compactorCommand } from "../agent/agent-commands.ts";
import { agentModelSource } from "../agent/model-source.ts";
import { noticeKey, noticeText, type TroubleState } from "../agent/notices.ts";
import { allowedRootsFor, pickAgent, refusedNotice, workArea } from "../agent/pick.ts";
import { NO_AGENT, noteSession, sessionStanding, settleVisit } from "../agent/session-owner.ts";
import { forgetSession, type Inside, insideSession, nestedNotice, recordSession } from "../agent/sessions.ts";
import { leaveHostEnv } from "../agent/host-env.ts";
import { nestedRules } from "../agent/nested-rules.ts";
import { opensHere, type PlainDeps, plainNested } from "../agent/plain-nested.ts";
import { runningVersion } from "../agent/running.ts";
import { takeRequest } from "../agent/settings-request.ts";
import { safeText } from "../agent/source-labels.ts";
import { openSummarySources, type SummarySources } from "../agent/summary-sources.ts";
import { runCompactorText } from "../agent/summary-text.ts";
import { updateNotices } from "../agent/update-notices.ts";
import { cachedUpdate, refreshUpdateCache } from "../install/update.ts";
import { browse, memoryReport, pageOpener } from "./commands.ts";
import { compactorMenu, agentTarget, signInFromMenu } from "../agent/compactor-menu.ts";
import { AgentHeld, PiAgent } from "./agent.ts";
import { copySession, markSessionCopied, moveCursor, startAtTail } from "./log.ts";
import { guardOmpToolCall, guardToolCall, agentViews, movedAgentDirCredentials, ompCredentials, openCodeCredentials } from "./guard.ts";
import { memoryTools, readerTools } from "./tools.ts";
import { compactionDecision, memorySection, trimToRun } from "./turn.ts";
import { remoteFooter, remoteOpenNotice } from "../remote/checkout.ts";
import { abortable } from "../remote/open-cancellation.ts";
import { heldMessage } from "../remote/session.ts";
import type { LockState, Storage } from "../remote/types.ts";

/** OMP's session_switch, session_branch and session_before_branch, as far as Orrery reads them. */
interface SessionEvent {
	readonly type?: string;
	readonly reason?: string;
	/** session_before_branch: the entry the branch starts at. */
	readonly entryId?: string;
}

/** What switching OMP's own features off in an agent came to (src/omp/settings.ts), and what takes it back. */
export type AgentSettingsResult = ({ readonly applied: true } | { readonly applied: false; readonly why: string }) & {
	/** Takes back what was switched, when the session leaves the agent's folder; may throw when OMP would not take it back. */
	readonly restore?: () => void;
};

/** The footer's ending when OMP's own compaction and memory could not be switched off. */
export const SETTINGS_NOT_APPLIED = " · OMP settings not applied";

export interface OrreryState {
	agent?: PiAgent;
	/** Shutdown and moves join this work, so an eventual checkout can never be orphaned. */
	opening?: Promise<void>;
	/** When the previous run ended (agent_end), or the session started. */
	lastEnd?: number;
	/** `lastEnd` as it was when the current run began: the user's !cmd output from then on goes with this run. */
	runSince?: number;
	/** The agent whose folder this pi runs in: its guard applies even when its memory did not open. */
	guarded?: Guarded;
	runStart?: number;
	timer?: ReturnType<typeof setInterval>;
	/** orrery's logins and models, which the agent summarizes with and /compactor picks from. */
	sources?: SummarySources;
	/** What the user was last told about summaries (notices.ts noticeKey). */
	notice?: string;
	/** OMP: SETTINGS_NOT_APPLIED when its own features stayed on. */
	settingsNote?: string;
	/** The config the session started with: OMP re-checks which agent a moved session's folder is in against it. */
	config?: HarnessConfig;
	/** OMP: takes back its settings Orrery switched off, when the session leaves the agent's folder. */
	restoreSettings?: () => void;
	/**
	 * When the host loaded the session now open (as close as the extension sees it: the session_start or switch that
	 * says so). A visit mark written since stays when the agent settles the visit (src/agent/session-owner.ts).
	 */
	loadedAt?: number;
	/** The agent's instructions section for this session, read at its start (src/agent/instructions.ts). */
	instructions?: string;
	/** The update notices this session has shown (src/agent/update-notices.ts keys); a new set at each open. */
	updatesShown?: Set<string>;
	/** The agent session this one was started inside (nestedIn): it opens no memory and records nothing. */
	nested?: Inside;
	/** The data folder this session recorded its host process in (recordHost), to forget it there when it ends. */
	hosted?: string;
	/** Takes back the HOST_ENV this session set for its shell (recordHost, src/agent/host-env.ts). */
	hostEnv?: () => void;
}

export interface OrreryOptions {
	readonly config?: HarnessConfig;
	/** The longest a message waits for pending summaries before it goes with placeholders (default 60 s; in OMP 25 s from the start of the hook, see summaryWaitMs). */
	readonly memoryWaitMs?: number;
	readonly onAgent?: (agent: PiAgent | undefined) => void;
	/** Opens /browse's page; default: the desktop's opener (xdg-open, open), none without a display. */
	readonly openPage?: (path: string) => void;
	/** orrery's logins and models for summaries; default openSummarySources. Tests pass a faux one. */
	readonly summarySources?: (config: HarnessConfig, agent?: AgentConfig) => Promise<SummarySources>;
	/** How often the status and request tick runs (default 5000 ms; tests shorten it). */
	readonly tickMs?: number;
	/** The tool this runs in: pi (default) or OMP, whose extension API differs in a few places (spec 2026-10-10-omp-design). */
	readonly host?: "pi" | "omp";
	/** OMP only: switches its own compaction, memory, project CLAUDE.md and titles off for the session, in the agent whose folder is `folder` (src/omp/settings.ts). */
	readonly agentSettings?: (ctx: ExtensionContext, folder: string) => Promise<AgentSettingsResult>;
	/** The environment the guard finds moved credential folders in (PI_CODING_AGENT_DIR, XDG_DATA_HOME); default process.env. Tests pass a scratch one. */
	readonly env?: NodeJS.ProcessEnv;
	/** The home folder whose credential files the guard keeps out, and "~" means; default the OS's. Tests pass a scratch one. */
	readonly home?: string;
	/** Remote transport injection for integration tests; production opens the configured storage. */
	readonly remoteStorage?: (config: HarnessConfig, remote: string) => Storage;
	/** The process ORRERY_AGENT_TOKEN claims are made for (src/agent/pick.ts); default this process. Tests pass another. */
	readonly owner?: number;
	/** How a coding tool's session that is no agent's is looked for (src/agent/plain-nested.ts); tests pass their own. */
	readonly plain?: PlainDeps;
	/**
	 * Update notices (spec 2026-10-15-update-notices): the environment whose Orrery home holds the installed version and
	 * the daily check's cache. Left out, a session shows none and asks nothing: the entries (this file's default export,
	 * src/omp/index.ts) pass process.env, and tests a scratch home.
	 */
	readonly updates?: {
		readonly env: NodeJS.ProcessEnv;
		/** The Orrery version this extension runs; default runningVersion(env). */
		readonly running?: () => string | undefined;
	};
}

/** What the agent guard judges a tool call against: where the session may write, every credential file, and "~". */
interface Guarded {
	/** The session's agent; absent when its ORRERY_AGENT was refused (then the guard alone runs, with no memory). */
	readonly agent?: AgentConfig;
	/**
	 * How the session found its agent: ORRERY_AGENT, its folder, or neither, because ORRERY_AGENT was refused, Orrery's
	 * config could not be read (unreadableGuard), the session was started inside an agent's session (nestedGuard), or it
	 * is no agent's (plainGuard).
	 */
	readonly by: "env" | "folder" | "refused" | "unreadable" | "nested" | "plain";
	/** Orrery's own rules alone (GuardOptions.orreryOnly): a session that is no agent's (plainGuard). */
	readonly orreryOnly?: boolean;
	/** The agent's config sets guard = "off": Orrery's guard allows every tool call for this session. */
	readonly disabled?: boolean;
	/** Where writes may go besides allowedRoots (src/agent/pick.ts workArea). */
	readonly workArea: string;
	readonly allowedRoots: readonly string[];
	readonly credentials: readonly string[];
	readonly orreryData: string;
	readonly home: string;
	/** Every other agent's memory view file, which no tool may read (src/agent/guard-paths.ts agentViews). */
	readonly foreignViews: readonly string[];
	/** Of those, the ones whose agent is set up Claude Code's file way: searches stay away even before they are written. */
	readonly fileModeViews: readonly string[];
	/** The session's own agent's view file, if it has one. */
	readonly ownView?: string;
	/** The config file the session read (or could not read): read-only, and named in no command. */
	readonly configFile?: string;
	/** The config's [guard] protect: more files and folders no tool may touch (unreadableGuard: what can be read of it). */
	readonly protect: readonly string[];
	/** The config could not be read and its [guard] protect is unknown: every tool call is refused (unreadableGuard). */
	readonly blind?: boolean;
	/** The Orrery home the environment names (PathGuardOptions.orreryHome): a session that is no agent's (plainGuard). */
	readonly orreryHome?: string;
}

/** Why a session whose config's [guard] protect is unknown refuses a tool call. */
const PROTECT_UNKNOWN = "Orrery's config cannot be read, so the guard cannot read its [guard] protect: no tool runs until the config is fixed.";

/** The file each config the extension read came from (orreryConfig); none for a config passed in (OrreryOptions.config). */
const configFiles = new WeakMap<HarnessConfig, string>();

/**
 * What every guard keeps out: orrery's credentials, pi's in a moved agent dir, OMP's stores (in every tool), the
 * config's [guard] protect, and the config's file from writes.
 */
function guardBase(config: HarnessConfig, options: OrreryOptions): Pick<Guarded, "credentials" | "orreryData" | "home" | "configFile" | "protect"> {
	const env = options.env ?? process.env;
	const home = options.home ?? homedir();
	const configFile = configFiles.get(config);
	return {
		home,
		orreryData: config.dataDir,
		credentials: [config.credentialsPath, ...movedAgentDirCredentials(env, home), ...ompCredentials(env, home), ...openCodeCredentials(env, home)],
		protect: config.guard.protect,
		...(configFile === undefined ? {} : { configFile }),
	};
}

/**
 * The guard for a session that starts while Orrery's config is there (or named) but cannot be read: no agent and no
 * memory, and the default rules, since a guard that cannot judge refuses. The session's folder is its work area, with no
 * allowed roots. Orrery's default home is kept out (where the config would put the data is unknown), and so are the
 * logins beside it and beside the config, every other credential store, every agent's view by name, and the config file.
 * `protect`: the config's [guard] protect as far as its text can be read (protectInText); undefined, unknown, makes the
 * guard refuse every tool call, as Claude Code's does for a config it cannot read.
 */
function unreadableGuard(file: string, cwd: string, options: OrreryOptions, protect: readonly string[] | undefined): Guarded {
	const env = options.env ?? process.env;
	const home = options.home ?? homedir();
	let data: string;
	try {
		data = orreryHome({ ...env, HOME: home });
	} catch {
		data = join(home, ".orrery"); // a relative ORRERY_HOME: the default home
	}
	const credentials = [join(data, "credentials.json"), join(dirname(resolve(file)), "credentials.json"), ...movedAgentDirCredentials(env, home), ...ompCredentials(env, home), ...openCodeCredentials(env, home)];
	const known = { protect: protect ?? [], ...(protect === undefined ? { blind: true } : {}) };
	return { by: "unreadable", workArea: workArea({}, cwd), allowedRoots: [], home, orreryData: data, credentials, foreignViews: [], fileModeViews: [], configFile: file, ...known };
}

/** The guard for `agent` in `cwd`: no other agent's view. */
function guarded(agent: AgentConfig, by: "env" | "folder", cwd: string, config: HarnessConfig, options: OrreryOptions): Guarded {
	if (agent.guard === "off") {
		return { agent, by, disabled: true, workArea: workArea(agent, cwd), allowedRoots: allowedRootsFor(agent, cwd), ...guardBase(config, options), ...agentViews(config, agent) };
	}
	if (agent.guard === "orrery-only") {
		const plain = plainGuard(cwd, config, options);
		return { ...plain, agent, by, workArea: workArea(agent, cwd), allowedRoots: allowedRootsFor(agent, cwd), ...agentViews(config, agent) };
	}
	return { agent, by, workArea: workArea(agent, cwd), allowedRoots: allowedRootsFor(agent, cwd), ...guardBase(config, options), ...agentViews(config, agent) };
}

/**
 * The guard for a session that is no agent's (spec 2026-10-19-no-agent-sessions §3): Orrery's own rules alone
 * (GuardOptions.orreryOnly). Orrery's home and its credentials file (not the tools' own logins), its config and installed
 * program, every agent's memory view (it is no agent's, so each is another's), the session records, and Orrery's
 * commands in shell text; no work area or allowed roots, and no [guard] protect. Nothing is noted or recorded for it
 * (noteRun).
 */
function plainGuard(cwd: string, config: HarnessConfig, options: OrreryOptions): Guarded {
	const configFile = configFiles.get(config);
	const home = options.home ?? homedir();
	// The Orrery home the environment names, for the program beside the config (none when ORRERY_HOME is relative).
	let named: string | undefined;
	try {
		named = orreryHome({ ...(options.env ?? process.env), HOME: home });
	} catch {
		named = undefined;
	}
	return {
		by: "plain",
		orreryOnly: true,
		workArea: cwd,
		allowedRoots: [],
		home,
		orreryData: config.dataDir,
		credentials: [config.credentialsPath],
		protect: [],
		...agentViews(config),
		...(configFile === undefined ? {} : { configFile }),
		...(named === undefined ? {} : { orreryHome: named }),
	};
}

/**
 * The guard for a session whose ORRERY_AGENT was refused: no agent and no memory, but the same rules as the agent whose
 * folder it runs in, or, outside agents, an agent's with no default folder (the session's folder, no allowed roots). It
 * is no agent's, so every agent's view is another's, the folder's agent's too.
 */
function refusedGuard(cwd: string, config: HarnessConfig, options: OrreryOptions): Guarded {
	const rules = agentForCwd(config, cwd);
	return { by: "refused", workArea: workArea(rules ?? {}, cwd), allowedRoots: rules?.allowedRoots ?? [], ...guardBase(config, options), ...agentViews(config) };
}

/** The process that hosts this session: the tool's own (the owner of its ORRERY_AGENT_TOKEN claim). */
const hostPid = (options: OrreryOptions): number => options.owner ?? process.pid;

/** Where nestedIn keeps its decisions: on globalThis, which every load of this extension in the process shares. */
const NESTED_DECISIONS = Symbol.for("orrery.pi.nested");

/**
 * The agent session this one was started inside, if any (spec 2026-10-18-agent-permissions §3b; src/agent/sessions.ts):
 * an ancestor of this tool's process recorded in the config's data folder, or, when the ancestry is cut, the markers in
 * its environment. This tool's own launch (its ORRERY_AGENT and token, its own record) is no such session. A look that
 * fails (it should never throw) counts as a session whose agent is unknown: a check that can't judge refuses.
 * With none, the coding tool's session that is no agent's it was started from (`plain`, spec
 * 2026-10-19-no-agent-sessions §4c, src/agent/plain-nested.ts), `tool` (pi or OMP) being the one this runs in.
 * Decided once per process and data folder, as Claude Code, Codex and OpenCode decide it: kept where every load of this
 * extension in the process finds it (a new session, an OMP subagent, a reload), so a pi or OMP started inside a session
 * stays without memory once that session ends, and one started outside stays outside.
 */
function nestedIn(config: HarnessConfig, options: OrreryOptions, tool: "pi" | "omp"): Inside | undefined {
	const self = hostPid(options);
	const key = `${self}\u0000${resolve(config.dataDir)}`;
	const store = globalThis as unknown as Record<symbol, Map<string, { readonly inside: Inside | undefined }> | undefined>;
	const decided = (store[NESTED_DECISIONS] ??= new Map());
	const found = decided.get(key);
	if (found !== undefined) return found.inside;
	let inside: Inside | undefined;
	try {
		const env = options.env ?? process.env;
		inside = insideSession([config.dataDir], env, config, { self }) ?? plainNested(config, env, { pid: self, tool }, options.plain);
	} catch {
		inside = { agent: undefined, tool: undefined, via: "marker", dataDir: config.dataDir };
	}
	decided.set(key, { inside });
	return inside;
}

/**
 * Whether a session started inside another (`inside`) says so: always, but one started from a coding tool's session that
 * is no agent's says it only where an agent would have opened (src/agent/plain-nested.ts opensHere); elsewhere it is a
 * plain session, which says nothing.
 */
const nestedSaid = (inside: Inside, config: HarnessConfig, options: OrreryOptions, cwd: string): boolean =>
	inside.plain === undefined || opensHere(config, options.env ?? process.env, cwd);

/**
 * The guard for a session started inside an agent's session: no agent and no memory, and the outer agent's rules (its
 * work area from the session's folder, its allowed roots), never looser than the folder's own guard. In another agent's
 * folder both agents' rules apply (src/agent/nested-rules.ts). It reads no memory, so every agent's view is another's, the outer
 * agent's too. When whose session it is can't be told, or the config has no such agent, the rules of a session with no
 * agent (refusedGuard): the folder's agent's, stricter than a plain folder's, which has Orrery's own rules alone
 * (plainGuard). One started from a coding tool's session that is no agent's (`plain`) is a plain one outside agents'
 * folders: plainGuard's rules.
 */
function nestedGuard(inside: Inside, cwd: string, config: HarnessConfig, options: OrreryOptions): Guarded {
	if (inside.plain !== undefined && agentForCwd(config, cwd) === undefined) return { ...plainGuard(cwd, config, options), by: "nested" };
	const rules = nestedRules(config, inside.agent, cwd);
	if (rules === undefined) return { ...refusedGuard(cwd, config, options), by: "nested" };
	return { by: "nested", ...rules, ...guardBase(config, options), ...agentViews(config) };
}

/**
 * Records that this tool's process hosts `agent`'s session (spec 2026-10-18-agent-permissions §2), in the config's data
 * folder, so a command or a tool started from the session is known as the agent's: whether or not its memory opens (an
 * agent held elsewhere is still this session's agent). The host pid goes to the session's shell too (leaveHostEnv), for
 * a tool started from it and detached. A record that could not be written is said, once per open.
 */
function recordHost(state: OrreryState, ctx: ExtensionContext, config: HarnessConfig, agent: AgentConfig, tool: "pi" | "omp", options: OrreryOptions): void {
	const pid = hostPid(options);
	if (!recordSession(config.dataDir, { agent: agent.name, tool, pid, config: config.file })) {
		warn(ctx, `Orrery: this session could not be recorded as ${agent.name}'s, so tools and commands started from it are not known as ${agent.name}'s.`);
		return;
	}
	state.hosted = config.dataDir;
	state.hostEnv?.();
	state.hostEnv = leaveHostEnv(pid);
}

/** Forgets the host record this session made (recordHost), and takes its shell's HOST_ENV back, when it ends or leaves its agent. */
function forgetHost(state: OrreryState, options: OrreryOptions): void {
	if (state.hosted !== undefined) forgetSession(state.hosted, hostPid(options));
	state.hosted = undefined;
	state.hostEnv?.();
	state.hostEnv = undefined;
}

const subagent = (ctx: ExtensionContext) => (ctx as { agent?: { kind?: string } }).agent?.kind === "sub";

/**
 * Notes that the agent this session runs as (its agent, or NO_AGENT under a refused ORRERY_AGENT) ran in the session now
 * open (src/agent/session-owner.ts): when it opens, at each message's and run's end, and at shutdown, so a visitor still
 * running after the owner opened marks the turns it says later, even one killed before its run ended. Both entries do
 * it, the other tool's too. Not in OMP subagents, nor in a session started inside another (it records nothing), nor in
 * a folder that is no agent's (plainGuard), as before it had a guard. Cheap, and it never throws: a note that fails
 * never stops a message, a run's end or a shutdown (which releases the agent); the session then has no record, as before.
 */
function noteRun(state: OrreryState, ctx: ExtensionContext): void {
	if (state.config === undefined || state.guarded === undefined || state.guarded.by === "nested" || state.guarded.by === "plain" || subagent(ctx)) return;
	try {
		noteSession(state.config.dataDir, ctx.sessionManager.getSessionId(), state.guarded.agent?.name ?? NO_AGENT);
	} catch {
		// no record
	}
}

/** Which agent a session in `cwd` belongs to (src/agent/pick.ts). */
const pickFor = (config: HarnessConfig, options: OrreryOptions, cwd: string) => pickAgent(config, { env: options.env ?? process.env, cwd, owner: options.owner ?? process.pid });

/** OMP's extension API carries its schema libraries (`arktype`, `zod`); pi's has neither. */
export function insideOmp(pi: object): boolean {
	return "arktype" in pi && "zod" in pi;
}

/**
 * How long a message waits for pending summaries: `override`, else 60 s in pi. OMP drops a hook's result after 30 s
 * (its extensions/runner.ts), so there the wait ends 25 s after the hook began, counting the time already spent in it.
 */
export function summaryWaitMs(host: "pi" | "omp", elapsedMs: number, override?: number): number {
	if (override !== undefined) return override;
	return host === "omp" ? Math.max(0, 25_000 - elapsedMs) : 60_000;
}

const registeredOn = new WeakSet<ExtensionAPI>();
const guardedOn = new WeakSet<ExtensionAPI>();
const DEBUG_SOCKET_NOTICE = "Orrery: OMP_TUI_DEBUG is set, so anything sent through OMP's debug socket would count as typed; this session opens no memory and records nothing.";
const OPEN_CANCELLED = new Error("The session left while its memory was opening");

export function createOrrery(options: OrreryOptions = {}): ExtensionFactory {
	const host = options.host ?? "pi";
	const omp = host === "omp";
	// What notices call this tool; pi's own words stay as they were.
	const label = omp ? "OMP" : "pi";
	return (pi: ExtensionAPI) => {
		// pi and OMP can share one extensions folder (PI_CODING_AGENT_DIR): each entry runs only in its own tool. In the
		// other tool it still guards the agent (mismatched).
		if (insideOmp(pi) !== omp) return mismatched(pi, options, omp);
		const state: OrreryState = {};
		let lostAgent: PiAgent | undefined;
		let openingAbort: AbortController | undefined;
		let closingAgent: Promise<void> | undefined;
		// OMP builds its slash autocomplete when the extension loads: its commands exist from then on, in every session.
		// Outside an agent they say no agent is open. pi registers them when an agent opens (register).
		if (omp) registerCommands(pi, state, lazyPageOpener(options), host);
		const status = (ctx: ExtensionContext) => {
			const agent = recordingAgent(ctx);
			if (agent === undefined) return;
			ctx.ui.setStatus("orrery", `${agent.statusLine()}${state.settingsNote ?? ""}`);
			agent.writeStatus(!ctx.isIdle());
		};

		/**
		 * Reads the agent's instructions for the session now open: at its open, and again at each OMP session switch, which
		 * pi makes a new session, so an edit since reaches the next message. The open memory notes when (status.json), and
		 * the Agents page's "newer" mark clears.
		 */
		const loadInstructions = (agent: AgentConfig, ctx: ExtensionContext) => {
			const found = readInstructions(agent.dir);
			state.instructions = found === undefined ? undefined : instructionsSection(agent.name, found);
			if (state.agent?.config.name === agent.name) state.agent.instructionsAt = found?.at;
			if (found?.cut === true) warn(ctx, cutNotice(agent.name));
		};

		/**
		 * The update notices (src/agent/update-notices.ts) as warnings, each once per session: what the cache and the
		 * installed version say now, and, when the cache is a day old and checks are on, what a refresh in the background
		 * brings once it answers. Nothing waits on the network, nothing reaches the model, and it never throws. At the
		 * session's open and on each status tick: a few small files, so an update under the session is said within a tick.
		 */
		const showUpdates = (ctx: ExtensionContext, config: HarnessConfig): void => {
			const updates = options.updates;
			const shown = state.updatesShown;
			if (updates === undefined || shown === undefined) return;
			const now = Date.now();
			const enabled = config.updates.check;
			const show = () => {
				// An answer that comes after the session ended, or another opened, is not this session's to show.
				if (state.updatesShown !== shown) return;
				try {
					let running: string | undefined;
					try {
						running = updates.running === undefined ? runningVersion(updates.env) : updates.running();
					} catch {
						running = undefined;
					}
					for (const notice of updateNotices(updates.env, Date.now(), { enabled, running })) {
						if (shown.has(notice.key)) continue;
						shown.add(notice.key);
						ctx.ui.notify(notice.text, "warning");
					}
				} catch {
					// a notice that cannot be read or shown is left out
				}
			};
			show();
			if (enabled && cachedUpdate(updates.env, now).stale) void refreshUpdateCache(updates.env, now).then(show, () => {});
		};

		/**
		 * Opens the session's agent (ORRERY_AGENT's, else the folder's), as a new session does: its guard, then (main session
		 * only) its memory, OMP's settings, the tools, the session's copy and the status tick, with its host recorded. A
		 * session started inside an agent's session gets the outer agent's guard and nothing else. `loaded`: the config
		 * already read. `arrived`: the session moved here from another folder (OMP), so it records only what comes after the
		 * move.
		 */
		const openNow = async (event: { reason?: string }, ctx: ExtensionContext, controller: AbortController, loaded?: HarnessConfig, arrived = false): Promise<void> => {
			// A runtime pi keeps for the next session holds none from the last one until this open reads its agent's.
			state.instructions = undefined;
			state.nested = undefined;
			const { config, unreadable, protect } = loaded === undefined ? orreryConfig(options, ctx) : { config: loaded, unreadable: undefined, protect: undefined };
			if (config === undefined) {
				// A guard that cannot judge refuses: an unreadable config leaves the default guard on (no agent, no memory).
				if (unreadable !== undefined) {
					state.config = undefined;
					state.guarded = unreadableGuard(unreadable, ctx.cwd, options, protect);
					guard(pi, state, host);
				}
				return;
			}
			state.config = config;
			// Started inside an agent's session (a tool the agent ran): before the pick, which may claim a token. No memory, no
			// tools, no record, no copy; only the outer agent's guard, and why, once (spec 2026-10-18-agent-permissions §3b).
			const inside = nestedIn(config, options, host);
			if (inside !== undefined) {
				state.nested = inside;
				state.guarded = nestedGuard(inside, ctx.cwd, config, options);
				guard(pi, state, host);
				if (!subagent(ctx) && nestedSaid(inside, config, options, ctx.cwd)) warn(ctx, nestedNotice(inside));
				return;
			}
			const pick = pickFor(config, options, ctx.cwd);
			// A folder that is no agent's: Orrery's own rules, and nothing else (no memory, tools, record or notice).
			if (pick.kind === "none") {
				state.guarded = plainGuard(ctx.cwd, config, options);
				guard(pi, state, host);
				return;
			}
			if (pick.kind === "unknown" || pick.kind === "bad-token") {
				// No memory and no agent, but the guard runs, and the session is no agent's to copy later.
				state.guarded = refusedGuard(ctx.cwd, config, options);
				guard(pi, state, host);
				// OMP starts each subagent with this extension too: only the main session says so.
				if (subagent(ctx)) return;
				noteRun(state, ctx);
				warn(ctx, refusedNotice(pick));
				return;
			}
			const { agent } = pick;
			lostAgent = undefined;
			state.guarded = guarded(agent, pick.by, ctx.cwd, config, options);
			const area = state.guarded.workArea;
			guard(pi, state, host);
			// OMP loads the extension again in each subagent (its task tool): a subagent gets the guard, never the memory.
			if (omp && subagent(ctx)) return;
			// OMP's debug socket (OMP_TUI_DEBUG) types for the user: nothing it sends could be told from the user's words, so
			// the memory stays shut, as for an agent held elsewhere, and nothing is recorded, host included. The guard stays on.
			if (omp && (options.env ?? process.env).OMP_TUI_DEBUG) {
				// The host record stays (and ORRERY_HOST with it): the agent's shell is inside its session for the CLI gate. No
				// noteRun: that is for copying the session's log, which a session recording nothing needs not.
				recordHost(state, ctx, config, agent, host, options);
				warn(ctx, DEBUG_SOCKET_NOTICE);
				return;
			}
			// The session is this agent's, whether or not its memory opens: what it starts runs inside the agent's session.
			noteRun(state, ctx);
			recordHost(state, ctx, config, agent, host, options);
			// Before the memory opens, which may take a while (a remote check-out): these need no memory.
			state.updatesShown = new Set();
			showUpdates(ctx, config);
			// The instructions are read once the memory is open (a remote check-out may bring a newer file) or has failed to
			// open: a session without its memory keeps the agent's identity.
			const { signal } = controller;
			const deadline = omp && agent.remote !== undefined ? setTimeout(() => controller.abort(new Error("Remote checkout took longer than 25 seconds")), 25_000) : undefined;
			try {
				// Summaries use orrery's own logins (spec 2026-10-07-summary-sources-design), not pi's registry.
				const sources = await abortable(signal, () => (options.summarySources ?? openSummarySources)(config, agent));
				signal.throwIfAborted();
				state.sources = sources;
				const models = agentModelSource(sources.models);
				const memory = { agent, models, host, report: (message: string) => {
					ctx.ui.notify(message, "warning");
					// RemoteSession reports loss before its writer callback: retire this session's memory immediately.
					if (state.agent?.remote?.lost) recordingAgent(ctx);
					else if (lostAgent?.config === agent) lostStatus(ctx, lostAgent);
				} };
				state.agent = agent.remote === undefined
					? await openYielding(() => PiAgent.open(memory), agent.dir)
					: await PiAgent.openChecked({ ...memory, config,
						signal,
						storage: options.remoteStorage?.(config, agent.remote),
						confirmTakeover: (held) => confirmTakeover(ctx, agent, held, signal),
						open: (open) => openYielding(open, agent.dir),
					});
			} catch (error) {
				if (error === OPEN_CANCELLED) return;
				ctx.ui.notify(notOpened(agent, error, label, host), "warning");
				loadInstructions(agent, ctx);
				return;
			} finally { clearTimeout(deadline); }
			loadInstructions(agent, ctx);
			const left = () => signal.aborted || moved(ctx);
			const discard = async () => {
				const memory = state.agent;
				state.agent = undefined;
				try { await memory?.close(); } finally { options.onAgent?.(undefined); }
			};
			if (left()) { await discard(); return; }
			options.onAgent?.(state.agent);
			if (recordingAgent(ctx) === undefined) return;
			// The agent's open report already said what is wrong now: notices start from here.
			state.notice = noticeKey(troubleState(state.agent));
			// OMP: its own compaction, memory, project CLAUDE.md and titles go off for this session, before the tools
			// register: their registration rebuilds OMP's system prompt, now without the CLAUDE.md.
			if (omp && options.agentSettings !== undefined) {
				let result: AgentSettingsResult;
				try {
					result = await abortable(signal, () => options.agentSettings!(ctx, area), (late) => late.restore?.());
				} catch (error) {
					if (signal.aborted) { await discard(); return; }
					result = { applied: false, why: errorText(error) };
				}
				state.restoreSettings = result.restore;
				if (!result.applied) {
					state.settingsNote = SETTINGS_NOT_APPLIED;
					warn(ctx, `Orrery: OMP settings not applied (${safeText(result.why)}): OMP's own compaction, memory and project CLAUDE.md may still apply in ${agent.name}. Orrery's memory works as usual.`);
				}
			}
			if (left()) { await discard(); return; }
			if (recordingAgent(ctx) === undefined) return;
			register(pi, state, config, lazyPageOpener(options), host);
			// A fork is a new session id over entries its parent already copied (same entry ids): start it at its tail.
			// That is /fork (reason "fork") and `pi --fork <file>` (reason "startup", the header names the parent). A session
			// moved in from another folder starts at its tail too, always: its earlier turns belong to that folder (agent
			// privacy). So does a session another agent owns or ran in since (src/agent/session-owner.ts), and one an agent opened
			// by ORRERY_AGENT finds with turns in it (`pi --session`, /resume): they were not said in this run, and may be
			// another agent's.
			const id = ctx.sessionManager.getSessionId();
			const standing = sessionStanding(config.dataDir, id, agent.name);
			if (arrived || standing !== "own" || (pick.by === "env" && ctx.sessionManager.getBranch().length > 0)) startAtTail(state.agent.store, ctx.sessionManager);
			else if (event.reason === "fork" || ctx.sessionManager.getHeader()?.parentSession !== undefined) markSessionCopied(state.agent.store, ctx.sessionManager);
			// Only once the tail is written: a write that failed (it threw) leaves the mark for the next open.
			if (standing === "visited") settleVisit(config.dataDir, id, state.loadedAt ?? 0);
			copySession(state.agent.view, ctx.sessionManager, agent.memory.toolCap);
			state.runStart = Date.now(); // a first model call that is not a prompt (resumed session) is trimmed too
			state.lastEnd = state.runSince = state.runStart;
			// A status that cannot be shown or written must never take pi down (it exits on an uncaught exception).
			let warned = false;
			let requestWarned = false;
			const tick = () => {
				try {
					const agent = recordingAgent(ctx);
					if (agent !== undefined) {
						// Its own guard: a bad request must never stop the status below on later ticks.
						try {
							const taken = takeRequest(agent.config.dir, agent.config.name);
							if (taken.ignored !== undefined) warn(ctx, `Orrery: ignored ${taken.ignored}.`);
							if (taken.request !== undefined) ctx.ui.notify(safeText(`Orrery: ${compactorCommand(agent, taken.request.args)} (changed from outside ${label})`), "info");
						} catch (error) {
							if (!requestWarned) warn(ctx, `Orrery: a summary-model change from outside ${label} failed: ${safeText(errorText(error))}`);
							requestWarned = true;
						}
					}
					status(ctx);
					showUpdates(ctx, config);
					if (agent !== undefined) {
						const now = troubleState(agent);
						const message = noticeText(agent.config.name, now, state.notice, "/compactor");
						state.notice = noticeKey(now);
						if (message !== undefined) ctx.ui.notify(message, now ? "warning" : "info");
					}
				} catch (error) {
					if (warned) return;
					warned = true;
					warn(ctx, `Orrery: status update failed: ${errorText(error)}`);
				}
			};
			tick();
			if (state.agent !== undefined) {
				state.timer = setInterval(tick, options.tickMs ?? 5000);
				state.timer.unref?.();
			}
		};
		const open = (event: { reason?: string }, ctx: ExtensionContext, loaded?: HarnessConfig, arrived = false): Promise<void> => {
			if (state.opening !== undefined) return state.opening;
			const controller = new AbortController();
			openingAbort = controller;
			const pending = openNow(event, ctx, controller, loaded, arrived).finally(() => {
				if (state.opening === pending) { state.opening = undefined; openingAbort = undefined; }
			});
			state.opening = pending;
			return pending;
		};
		pi.on("session_start", (event, ctx) => {
			state.loadedAt = Date.now();
			return open(event, ctx);
		});

		/** Closes the open agent as a session's end does: the session saved into it when `save`, status closed, lock released. */
		const closeAgent = (ctx: ExtensionContext, save: boolean): Promise<void> => {
			openingAbort?.abort(OPEN_CANCELLED);
			if (closingAgent !== undefined) return closingAgent;
			const closing = (async () => {
				await state.opening;
				if (state.timer !== undefined) clearInterval(state.timer);
				state.timer = undefined;
				const agent = state.agent;
				if (agent === undefined) return;
				state.agent = undefined;
				try {
					if (save && !agent.remote?.lost) copySession(agent.view, ctx.sessionManager, agent.config.memory.toolCap);
				} catch (error) {
					warn(ctx, `Orrery: saving ${agent.config.name} at shutdown failed: ${errorText(error)}`);
				}
				try {
					// Closed even when the copy failed: an agent left "open" would look busy to agents() and orrery status.
					agent.writeStatus(false, false);
				} catch (error) {
					warn(ctx, `Orrery: writing ${agent.config.name}'s status at shutdown failed: ${errorText(error)}`);
				}
				try {
					// Always release the writer lock, or the next /new, /resume, /fork or /reload would find the agent held.
					await agent.close();
				} finally {
					options.onAgent?.(undefined);
				}
			})().finally(() => { if (closingAgent === closing) closingAgent = undefined; });
			closingAgent = closing;
			return closing;
		};

		const lostStatus = (ctx: ExtensionContext, agent: PiAgent): void => {
			const remote = agent.remote!;
			// lost becomes true before the holder lookup finishes. Show loss now and the machine when its report arrives.
			const text = remote.status().state === "lost" ? agent.statusLine() : `Orrery · ${agent.config.name} · ${remoteFooter({ ...remote.status(), state: "lost" })}`;
			try { ctx.ui.setStatus("orrery", `${text}${state.settingsNote ?? ""}`); }
			catch { /* Closing memory must not depend on the footer working. */ }
		};

		/** Fencing closes the store; stop every session hook using it while the host and agent guard continue. */
		const recordingAgent = (ctx: ExtensionContext): PiAgent | undefined => {
			const agent = state.agent;
			if (!agent?.remote?.lost) return agent;
			lostAgent = agent;
			lostStatus(ctx, agent);
			void closeAgent(ctx, false).catch((error) => warn(ctx, `Orrery: closing ${agent.config.name}'s memory failed: ${errorText(error)}`));
			return undefined;
		};

		/**
		 * OMP only: the session now runs in a folder of another agent than the one it found by folder, or outside agents. An
		 * agent opened by ORRERY_AGENT is the session's wherever OMP moves it. OMP moves a session to another folder in place
		 * (its /resume of another folder's session, /move); pi starts a new session.
		 */
		const moved = (ctx: ExtensionContext): boolean =>
			omp && state.config !== undefined && state.guarded?.by !== "env" && state.guarded?.by !== "refused" && state.guarded?.by !== "nested" && agentForCwd(state.config, ctx.cwd)?.name !== state.guarded?.agent?.name;

		// A session moved elsewhere by /move and ended before another message is no longer the agent's to save.
		pi.on("session_shutdown", (_event, ctx) => {
			noteRun(state, ctx);
			// The session ends here: what its shell starts from now on runs inside no session of this one's.
			forgetHost(state, options);
			state.updatesShown = undefined;
			return closeAgent(ctx, !moved(ctx));
		});

		/** Leaves the agent the session had, as its end would but without saving: its guard and OMP settings go, the footer clears. */
		const leave = async (ctx: ExtensionContext): Promise<void> => {
			const name = state.guarded?.agent?.name;
			// No longer the agent's session; the next folder's agent, if any, records it again (open).
			forgetHost(state, options);
			try {
				await closeAgent(ctx, false);
			} catch (error) {
				warn(ctx, `Orrery: closing ${name}'s memory failed: ${errorText(error)}`);
			}
			state.guarded = undefined;
			state.instructions = undefined;
			lostAgent = undefined;
			state.sources = undefined;
			state.notice = undefined;
			state.settingsNote = undefined;
			const restore = state.restoreSettings;
			state.restoreSettings = undefined;
			try {
				restore?.();
			} catch (error) {
				warn(ctx, `Orrery: taking back OMP's settings for ${name} failed (${safeText(errorText(error))}): OMP's own compaction and memory may stay off in this session.`);
			}
			try {
				ctx.ui.setStatus("orrery", undefined);
			} catch {
				// A footer that cannot be cleared must not stop the move.
			}
		};

		/**
		 * OMP only: when the session moved to a folder of another agent, or outside agents, the agent it had closes without the
		 * moved session copied into it, and the new folder's agent opens as at session_start (or none: plain OMP), recording
		 * only what comes after the move. One notice when an agent is left. Returns whether the agent changed.
		 */
		const follow = async (event: { reason?: string }, ctx: ExtensionContext): Promise<boolean> => {
			// An agent opened by ORRERY_AGENT stays; its guard covers the folder the session moved to.
			if (state.guarded?.by === "env" && state.guarded.agent !== undefined) {
				const area = workArea(state.guarded.agent, ctx.cwd);
				if (area !== state.guarded.workArea) state.guarded = { ...state.guarded, workArea: area };
				return false;
			}
			// A refused ORRERY_AGENT opens no agent anywhere; its guard takes the rules of the folder it moved to.
			if (state.guarded?.by === "refused" && state.config !== undefined) {
				state.guarded = refusedGuard(ctx.cwd, state.config, options);
				return false;
			}
			// Nor does a session without a readable config: its default guard's work area is the folder it moved to.
			if (state.guarded?.by === "unreadable") {
				state.guarded = { ...state.guarded, workArea: workArea({}, ctx.cwd) };
				return false;
			}
			// Nor one started inside an agent's session, wherever it moves: the outer agent's guard follows the folder.
			if (state.guarded?.by === "nested" && state.nested !== undefined && state.config !== undefined) {
				state.guarded = nestedGuard(state.nested, ctx.cwd, state.config, options);
				return false;
			}
			if (!moved(ctx)) return false;
			const before = state.guarded?.agent?.name;
			const closed = state.agent !== undefined;
			await leave(ctx);
			await open(event, ctx, state.config, true);
			if (before === undefined) return true;
			const opened = state.agent === undefined ? "" : ` Opened ${state.agent.config.name}: it records from here on.`;
			ctx.ui.notify(`Orrery: this session moved from ${before} to another folder${closed ? `; ${before}'s memory is closed.` : "."}${opened}`, "info");
			return true;
		};

		pi.on("before_agent_start", async (event, ctx) => {
			const started = Date.now();
			// OMP: /move took the session to another folder since the last message.
			if (omp) await follow({}, ctx);
			// The agent's instructions go out whether or not its memory does: a session without memory keeps its identity.
			const intro = state.instructions;
			const alone = () => (intro === undefined ? undefined : withSections(event.systemPrompt, [intro]));
			const agent = recordingAgent(ctx);
			if (agent === undefined) return alone();
			try {
				copySession(agent.view, ctx.sessionManager, agent.config.memory.toolCap);
			} catch (error) {
				// The view still goes out: memory as it was, without what could not be logged.
				warn(ctx, `Orrery: logging this session into memory failed: ${errorText(error)}`);
			}
			let section: string | undefined;
			try {
				// Wait only for summaries that can come: not when the summarizer is off, stopped or failing.
				if (!agent.view.settled && agent.summaryTrouble() === undefined) {
					ctx.ui.setStatus("orrery", `Orrery · ${agent.config.name} · summarizing before this message…`);
					// pi emits this before the run starts, so ctx.signal is usually undefined and Esc cannot reach the wait:
					// the cap is what keeps a stuck summarizer from hanging the message.
					const wait = new AbortController();
					const stop = () => wait.abort();
					const timer = setTimeout(stop, summaryWaitMs(host, Date.now() - started, options.memoryWaitMs));
					ctx.signal?.addEventListener("abort", stop, { once: true });
					try {
						await agent.awaitSummaries(wait.signal);
					} finally {
						clearTimeout(timer);
						ctx.signal?.removeEventListener("abort", stop);
					}
				}
				if (recordingAgent(ctx) !== agent) return alone();
				if (!agent.view.settled) {
					const trouble = agent.summaryTrouble();
					const why = trouble === undefined ? "summaries still pending" : `summaries are ${trouble.state} (${trouble.plain})`;
					warn(ctx, `Orrery: ${why}; this message sees unsummarized lines (the model can zoom them)`);
				}
				section = memorySection(agent.view, host);
			} catch (error) {
				// pi swallows a throwing handler; say so, and still trim this run.
				warn(ctx, `Orrery: memory for this message failed: ${errorText(error)}`);
			}
			state.runStart = Date.now();
			state.runSince = state.lastEnd;
			try {
				status(ctx);
			} catch {
				// The tick reports status failures once.
			}
			const sections = [intro, section].filter((text): text is string => text !== undefined);
			return sections.length === 0 ? undefined : withSections(event.systemPrompt, sections);
		});

		pi.on("context", (event, ctx) => {
			if (recordingAgent(ctx) === undefined || state.runStart === undefined) return;
			return { messages: trimToRun(event.messages as { role: string; timestamp?: number }[], state.runStart, state.runSince) as typeof event.messages };
		});

		const log = (_event: unknown, ctx: ExtensionContext) => {
			// OMP: a session /move took elsewhere is not the agent's to record; the next message or the end closes the agent.
			const agent = recordingAgent(ctx);
			if (agent === undefined || moved(ctx)) return;
			copySession(agent.view, ctx.sessionManager, agent.config.memory.toolCap);
			status(ctx);
		};
		pi.on("message_end", (event, ctx) => {
			noteRun(state, ctx);
			log(event, ctx);
		});
		pi.on("agent_end", (event, ctx) => {
			state.lastEnd = Date.now();
			noteRun(state, ctx);
			log(event, ctx);
			if (!moved(ctx)) recordingAgent(ctx)?.afterTurn();
		});

		if (omp) {
			// OMP keeps this instance across /new, /resume, /fork and rewinds and says so with session_switch (new, resume,
			// fork) or session_branch (branch, fork, btw), where pi ends the session and starts a new one. Each branch, and
			// a fork, is a new session id over entries already in memory (same entry ids): start it at its tail. A "branch from
			// /btw" starts at the entry it branched at, so the side question and answer OMP adds after it are recorded.
			let btwLeaf: string | undefined;
			const switched = async (event: SessionEvent, ctx: ExtensionContext) => {
				// OMP loaded the session it switched to before saying so.
				state.loadedAt = Date.now();
				const leaf = event.type === "session_branch" && event.reason === "btw" ? btwLeaf : undefined;
				if (event.type === "session_branch") btwLeaf = undefined;
				// A /resume of another folder's session (or a /move before this) took the session there: that folder's agent, or
				// none, takes it from here.
				if (await follow(event, ctx)) return;
				// pi starts a new session here, which reads the agent's instructions again: so does this switch (not a subagent's).
				if (state.guarded?.agent !== undefined && !subagent(ctx)) loadInstructions(state.guarded.agent, ctx);
				const id = ctx.sessionManager.getSessionId();
				// The session now open is this agent's (or no agent's, under a refused ORRERY_AGENT), as at session_start.
				noteRun(state, ctx);
				const agent = recordingAgent(ctx);
				if (agent === undefined || state.config === undefined) return;
				try {
					// From its tail: a session another agent owns or ran in since; and, for an agent opened by ORRERY_AGENT, any
					// switch into a session with turns in it (a resume, a fork, a reason OMP adds later): they were not said in
					// this run. A branch (a rewind, /btw) is this run's own session.
					const standing = sessionStanding(state.config.dataDir, id, agent.config.name);
					const byEnv = state.guarded?.by === "env" && event.type === "session_switch" && ctx.sessionManager.getBranch().length > 0;
					if (standing !== "own" || byEnv) startAtTail(agent.store, ctx.sessionManager);
					else if (event.type === "session_branch" || event.reason === "fork" || ctx.sessionManager.getHeader()?.parentSession !== undefined) markSessionCopied(agent.store, ctx.sessionManager, leaf);
					// Only once the tail is written: a write that failed (it threw) leaves the mark for the next open.
					if (standing === "visited") settleVisit(state.config.dataDir, id, state.loadedAt ?? 0);
					copySession(agent.view, ctx.sessionManager, agent.config.memory.toolCap);
				} catch (error) {
					warn(ctx, `Orrery: logging the new session into memory failed: ${errorText(error)}`);
				}
				state.runStart = Date.now();
				state.lastEnd = state.runSince = state.runStart;
				try {
					status(ctx);
				} catch {
					// The tick reports status failures once.
				}
			};
			// Bound: `on` is a method of OMP's API object.
			const on = pi.on.bind(pi) as unknown as (event: "session_switch" | "session_branch" | "session_before_branch", handler: (event: SessionEvent, ctx: ExtensionContext) => unknown) => void;
			on("session_switch", switched);
			on("session_branch", switched);
			// Only OMP's question before a branch names the entry a /btw branch starts at (its session_branch does not).
			on("session_before_branch", (event) => {
				btwLeaf = event.reason === "btw" ? event.entryId : undefined;
			});
		}

		pi.on("session_tree", (event, ctx) => {
			const agent = recordingAgent(ctx);
			if (agent !== undefined) moveCursor(agent.store, ctx.sessionManager.getSessionId(), event.newLeafId);
		});

		pi.on("session_before_compact", (event, ctx) => {
			if (recordingAgent(ctx) === undefined) return;
			const decision = compactionDecision(event.reason);
			if (decision !== undefined && event.reason === "manual") ctx.ui.notify("Orrery: pi's compaction is off in agents; memory keeps the history.", "info");
			return decision;
		});
	};
}

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

/**
 * The system prompt with Orrery's sections after it, the instructions before the memory: OMP's is a list of blocks, one
 * per section, after OMP's own; pi's is one string.
 */
function withSections(systemPrompt: unknown, sections: readonly string[]): { systemPrompt: string } {
	const prompt = systemPrompt as string | readonly string[];
	return (typeof prompt === "string" ? { systemPrompt: [prompt, ...sections].join("\n\n") } : { systemPrompt: [...prompt, ...sections] }) as { systemPrompt: string };
}

/** The agent's summary trouble as notices see it (never the raw provider text). */
function troubleState(agent: PiAgent): TroubleState | null {
	const trouble = agent.summaryTrouble();
	return trouble === undefined ? null : { state: trouble.state, plain: trouble.plain };
}

/**
 * Why this session runs without memory: the agent is open in Claude Code, Codex or Grok (its holder beats), in OpenCode (its
 * status says so), in another session, or failed to open. A remote agent held on this machine names the tool that holds
 * it, when one says (openElsewhere).
 */
function notOpened(agent: AgentConfig, error: unknown, label: string, host: "pi" | "omp"): string {
	if (!(error instanceof AgentHeld)) return `Orrery: ${agent.name}: ${agent.remote === undefined ? errorText(error) : remoteOpenNotice(agent, error)}; this ${label} runs without memory.`;
	if (agent.remote !== undefined) return `${agent.name} is ${openElsewhere(agent.dir, host)} on this machine; this ${label} runs without memory.`;
	const holder = readHolder(agent.dir);
	if (holderFresh(holder)) return `${agent.name} is open in ${HOST_LABELS[holderHost(holder)]}; this ${label} runs without memory.`;
	if (holdingTool(agent.dir) === "opencode") return `${agent.name} is open in OpenCode; this ${label} runs without memory.`;
	return error.message;
}

/** pi and OMP versions differ: prefer confirm when present, otherwise offer the same explicit choice in select. */
async function confirmTakeover(ctx: ExtensionContext, agent: AgentConfig, held: LockState, opening: AbortSignal): Promise<boolean> {
	const message = remoteOpenNotice(agent, heldMessage(agent.name, held));
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), 60_000);
	const signal = AbortSignal.any([opening, controller.signal]);
	try {
		return await abortable(signal, async () => {
			if (typeof ctx.ui.confirm === "function") return ctx.ui.confirm(`Take over ${agent.name}?`, message, { timeout: 60_000, signal });
			return await ctx.ui.select(`${message} Take over?`, ["Take over", "Keep it closed"], { timeout: 60_000, signal }) === "Take over";
		});
	} catch (error) { if (!signal.aborted) throw error; return false; }
	finally { clearTimeout(timer); }
}

function warn(ctx: ExtensionContext, message: string): void {
	try {
		ctx.ui.notify(message, "warning");
	} catch {
		console.error(message);
	}
}

/**
 * The orrery config, or none: plain pi when there is no config at all (silent), and `unreadable` (the file) when one is
 * there or named but cannot be read (it warns; the session keeps the default guard, unreadableGuard), with `protect`, its
 * [guard] protect as far as its text can be read (protectInText): undefined when unknown, and then the warning says every
 * tool call is refused. A file that is not there holds no [guard] table.
 */
function orreryConfig(options: OrreryOptions, ctx: ExtensionContext): { readonly config?: HarnessConfig; readonly unreadable?: string; readonly protect?: readonly string[] } {
	if (options.config !== undefined) return { config: options.config };
	const file = defaultConfigPath();
	try {
		const config = loadConfig(file);
		configFiles.set(config, resolve(file));
		return { config };
	} catch (error) {
		const absent = (error as { code?: unknown }).code === "ENOENT" && !process.env.ORRERY_CONFIG;
		if (absent) return {};
		let text: string | undefined;
		try {
			text = readFileSync(file, "utf8");
		} catch (failure) {
			text = (failure as { code?: unknown }).code === "ENOENT" ? "" : undefined;
		}
		const protect = protectInText(text);
		const refusing = protect === undefined ? ", and every tool call is refused: the guard cannot read [guard] protect" : "";
		warn(ctx, `Orrery: ${file}: ${errorText(error)}; running without memory${refusing}`);
		return { unreadable: resolve(file), ...(protect === undefined ? {} : { protect }) };
	}
}

const commandsOn = new WeakSet<ExtensionAPI>();

/** How `/browse` opens its page, looked up when it runs. */
const lazyPageOpener = (options: OrreryOptions) => (path: string) => (options.openPage ?? pageOpener()?.open)?.(path);

/** Tools (and in pi, commands), registered once per runtime, the first time an agent opens in it. */
function register(pi: ExtensionAPI, state: OrreryState, config: HarnessConfig, openPage: (path: string) => void, host: "pi" | "omp"): void {
	if (registeredOn.has(pi)) return;
	registeredOn.add(pi);
	for (const tool of memoryTools(state, host)) pi.registerTool(tool);
	if ((state.agent?.config.reads.length ?? 0) > 0) for (const tool of readerTools(state, config, host)) pi.registerTool(tool);
	// OMP has its commands since load (createOrrery).
	if (host === "pi") registerCommands(pi, state, openPage, host);
}

/** The slash commands, once per runtime; they read `state`, so they see the agent whenever it opens or reopens. */
function registerCommands(pi: ExtensionAPI, state: OrreryState, openPage: (path: string) => void, host: "pi" | "omp"): void {
	if (commandsOn.has(pi)) return;
	commandsOn.add(pi);
	const label = host === "omp" ? "OMP" : "pi";
	const withAgent = (ctx: ExtensionContext, use: (agent: PiAgent) => string) => {
		if (state.agent === undefined) return ctx.ui.notify(`Orrery: no agent memory is open in this ${label}`, "warning");
		try {
			ctx.ui.notify(use(state.agent), "info");
		} catch (error) {
			ctx.ui.notify(errorText(error), "error");
		}
	};
	// OMP's own /memory runs before any extension command of that name: there Orrery's is /orrery.
	pi.registerCommand(host === "omp" ? "orrery" : "memory", { description: "Orrery: this agent's memory and token use", handler: async (_args, ctx) => withAgent(ctx, memoryReport) });
	pi.registerCommand("compactor", {
		description: "Orrery: pick the summary model (a menu), or: signin|key|local …, provider/model [thinking], reset",
		handler: async (args, ctx) => {
			const agent = state.agent;
			const sources = state.sources;
			if (agent === undefined || sources === undefined) return ctx.ui.notify(`Orrery: no agent memory is open in this ${label}`, "warning");
			try {
				const words = args.trim().split(/\s+/).filter(Boolean);
				const text = words.length === 0 ? await compactorMenu(ctx.ui, sources, agentTarget(agent)) : await runCompactorText(sources, words, "/compactor", agentTarget(agent), (name) => signInFromMenu(ctx.ui, sources, name));
				ctx.ui.notify(text, "info");
			} catch (error) {
				ctx.ui.notify(errorText(error), "error");
			}
		},
	});
	pi.registerCommand("browse", {
		description: "Orrery: write and open this agent's memory explorer (HTML)",
		handler: async (_args, ctx) =>
			withAgent(ctx, (agent) => {
				const page = browse(agent);
				openPage(page);
				return `Wrote ${page}`;
			}),
	});
}

/**
 * An entry loaded in the other tool (pi's in OMP, OMP's in pi: a shared extensions folder, `omp -e`, or a misdetection).
 * In an agent folder the agent's guard runs as the right entry would run it, with one notice; nothing else is registered:
 * no memory, tools or commands. Outside agent folders it does nothing.
 */
function mismatched(pi: ExtensionAPI, options: OrreryOptions, omp: boolean): void {
	const state: OrreryState = {};
	const notice = omp
		? "Orrery's OMP extension is loaded in pi: no memory in this session (the guard still runs). Install Orrery for pi from orrery's Tools page."
		: "Orrery's pi extension is loaded in OMP: no memory in this session (the guard still runs). Install Orrery for OMP from orrery's Tools page.";
	// Judged by the tool this runs in, not the entry's: OMP's tool shapes when pi's entry is loaded in OMP.
	const tool = insideOmp(pi) ? "omp" : "pi";
	pi.on("session_start", async (_event, ctx) => {
		const { config, unreadable, protect } = orreryConfig(options, ctx);
		if (config === undefined) {
			// A guard that cannot judge refuses: an unreadable config leaves the default guard on.
			if (unreadable !== undefined) {
				state.guarded = unreadableGuard(unreadable, ctx.cwd, options, protect);
				guard(pi, state, tool);
			}
			return;
		}
		// Started inside an agent's session: the outer agent's guard, nothing noted or recorded, and that notice alone.
		const inside = nestedIn(config, options, tool);
		if (inside !== undefined) {
			state.config = config;
			state.guarded = nestedGuard(inside, ctx.cwd, config, options);
			guard(pi, state, tool);
			if (!subagent(ctx) && nestedSaid(inside, config, options, ctx.cwd)) warn(ctx, nestedNotice(inside));
			return;
		}
		const pick = pickFor(config, options, ctx.cwd);
		state.config = config;
		// A folder that is no agent's: Orrery's own rules, silently, as the right entry runs them.
		if (pick.kind === "none") {
			state.guarded = plainGuard(ctx.cwd, config, options);
			guard(pi, state, tool);
			return;
		}
		state.guarded = pick.kind === "agent" ? guarded(pick.agent, pick.by, ctx.cwd, config, options) : refusedGuard(ctx.cwd, config, options);
		guard(pi, state, tool);
		// One notice per session: OMP starts each subagent too (its task tool), and a subagent says nothing.
		if (subagent(ctx)) return;
		// Whose session this is, as the right entry notes it, now and as the session goes on; its host, as the right entry
		// records it.
		noteRun(state, ctx);
		if (pick.kind === "agent") recordHost(state, ctx, config, pick.agent, tool, options);
		warn(ctx, notice);
	});
	const note = (_event: unknown, ctx: ExtensionContext) => noteRun(state, ctx);
	pi.on("message_end", note);
	pi.on("agent_end", note);
	pi.on("session_shutdown", (_event, ctx) => {
		noteRun(state, ctx);
		forgetHost(state, options);
	});
}

/** The agent guard on tool calls, registered once per runtime, whether or not the agent's memory opened. */
function guard(pi: ExtensionAPI, state: OrreryState, host: "pi" | "omp"): void {
	if (guardedOn.has(pi)) return;
	guardedOn.add(pi);
	// OMP's tools take other shapes (several files in one edit, ast_edit, eval, path lists): the same rules, read its way.
	const judge = host === "omp" ? guardOmpToolCall : guardToolCall;
	pi.on("tool_call", (event, ctx) => {
		if (state.guarded === undefined) return;
		if (state.guarded.disabled === true) return;
		if (state.guarded.blind === true) return { block: true, reason: PROTECT_UNKNOWN };
		const { workArea: area, allowedRoots, credentials, orreryData, home, foreignViews, fileModeViews, ownView, configFile, protect, orreryOnly, orreryHome: named } = state.guarded;
		const plain = orreryOnly === true ? { orreryOnly, ...(named === undefined ? {} : { orreryHome: named }) } : {};
		// The agent's own session notes its writes for the turn's receipt (src/agent/receipts.ts); a nested, refused or plain one doesn't.
		const own = state.guarded.agent !== undefined && (state.guarded.by === "env" || state.guarded.by === "folder") ? { notes: state.guarded.agent.dir } : {};
		const options = { folder: area, allowedRoots, cwd: ctx.cwd, credentials, orreryData, home, foreignViews, fileModeViews, ownView, configFile, protect, ...plain, ...own };
		const reason = judge(event.toolName, event.input as Record<string, unknown>, options);
		return reason === undefined ? undefined : { block: true, reason };
	});
}

export default createOrrery({ updates: { env: process.env } });
