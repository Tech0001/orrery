/**
 * The agent guard's path judgment for any agent's tool calls, shared by pi (src/pi/guard.ts), Claude Code
 * (src/claude/guard.ts) and Codex (src/codex/guard.ts, through Claude Code's). It judges the path the tool will actually touch: resolved the way the tool resolves it (pi's
 * way by default), then with symlinks followed. The rules themselves are src/agent/guard-rules.ts.
 *
 * Another agent's memory view (agentViews) is kept from every tool that reads, writes or searches file contents. Orrery's
 * config (the file in use, GuardOptions.configFile, and any .orrery/config.toml) and its installed program (.orrery/app)
 * are read-only: file tools may read them, no tool may write them, and shell text may not name them. The config's
 * [guard] protect (GuardOptions.protect) and the built-in secret names (.env, .dev.vars and the others of
 * guard-rules.ts, but the shared examples) are kept as credentials are, with two differences: a protect name entry or a
 * secret name is not judged against a search's root, and neither is judged in an OMP edit's text, only in its targets
 * (specs 2026-10-15-guard-protect, 2026-10-16-guard-presets). Shell text may not run Orrery's hook plumbing (codex-hook,
 * claude-hook, grok-hook, orrery holder; guard-rules.ts runsPlumbing), which only Orrery's own hooks run. OpenCode's
 * config and code (a .opencode folder and opencode.json(c) in any folder, OpenCode's own config, cache, state and database:
 * guard-rules.ts openCodeLoads), which OpenCode loads and runs, are read-only as Orrery's config is: no tool writes them
 * and shell text may not name them. The skills of .claude and .agents, which OpenCode loads too, may be written by the
 * file tools, but only where the guard can see the file will not start with front matter that may run as code
 * (guard-rules.ts openCodeSkillRefusal, fail-closed), and shell text may not name them (skills are read with the file
 * tools). Shell text may not run Orrery's commands that change memory or settings (guard-rules.ts runsOrreryCommand), nor
 * name Claude Code's, Codex's or Grok's session records (~/.claude/projects, ~/.codex/sessions and archived_sessions,
 * ~/.grok/sessions; guard-rules.ts transcriptRule), which no tool writes, but a project's memory folder there (Claude
 * Code's auto memory); file tools may read Claude Code's and Codex's, and so may one plain shell read of them with its
 * paths written out (guard-rules.ts writtenOutRead), each path judged here as a read (shellReads). Grok Build's folder
 * (~/.grok, $GROK_HOME), where it keeps what it loads and runs (its hooks, Orrery's hook file among them, its config and policy files, the /hooks
 * switch, the trust list, plugins, agent definitions, the bundle's agents and language servers; guard-rules.ts
 * grokRule) and its session records, is written by no tool and named in no shell text, nor is the folder itself, in
 * every session, but its open parts (GROK_OPEN: its memory, skills and workflows, what its bundled skills, docs and
 * logs write, and its session worktrees), which are Grok's own. Its login and session records are read by no agent's
 * session (HOME_SECRETS, grokCredentials). Nor may shell text, in every session, run Grok's own CLI but its read-only
 * commands, nor with an option that opens a session that may be live in another Grok (grok/guard-rules.ts grokCommandIn). A
 * session that is no agent's (GuardOptions.orreryOnly, spec 2026-10-19-no-agent-sessions §3) gets Orrery's own rules
 * alone (orreryJudge): Orrery's home, its credentials file,
 * config and installed program, where agents' sessions load code from outside its home (orreryEntries: read, never
 * written, not named in shell text), Grok's folder but its open parts, every agent's memory view (each is another's: it
 * reads no agent's memory), the session records, and Orrery's commands and plumbing in shell text. What the guard can't
 * judge (a call too long, an OMP path it can't read) is still refused, but an OMP glob's ordinary groups pass
 * (plainEscapingGlob), and so do an OMP language server's edits, which name no file, unless the session's folder holds
 * or is inside Orrery's files or Grok's folder but its open parts.
 * Known limits:
 * - A hard link is another name for the same file, and the guard does not count links: one to another agent's view (the
 *   copy goes stale once Orrery replaces the view on its next write), to the config file in use, or to a file of the
 *   installed program (app/), made before the guard ran or by a spelling it cannot see, reads or writes the file
 *   through a name the guard does not know.
 * - The durable harness (src/agent/guard.ts, `orrery run`) has no search-root rule, for views as for credentials.
 * - Claude Code loads a subfolder's CLAUDE.md (and what it imports) by itself once the session reads files there. That
 *   is no tool call, so the hook never sees it.
 * - Shell text is a seatbelt: a view named through a variable, an escape, or a command that changes folder by its own
 *   flag (`git -C`, `tar -C`), or a shell search of an agent's whole folder, gets through. So does a swap of the session's
 *   own folder in the same command (`mv <own> x && ln -s <other> <own> && cat <own>/.orrery/view.md`): the own view's
 *   absolute path is open in shell text, and the link made before the read leads it to another agent's view (a file
 *   tool follows the link and is refused). So does a config file in use at a custom path (ORRERY_CONFIG) when it is
 *   named by a relative path, through a link, or by a variable: only its exact path spellings are known
 *   (configSpellings). The same holds for a [guard] protect path entry, and a command over a folder that holds one
 *   (`tar czf x <its folder>`, `grep -r`) is not refused either.
 * - A content search (grep) of a folder that holds a .env file, another built-in secret name or a [guard] protect name
 *   reads it: which folders hold one is not known without listing them.
 * - The home secrets whose names projects have of their own (.npmrc, .pypirc, .azure, .wrangler) are named in shell
 *   text only from home: a command run in the home folder that names one relatively gets through.
 * - The hook commands are refused by name anywhere in shell text, so a search or a commit message that names
 *   codex-hook or claude-hook is refused too, and so is text that names Orrery's program and the word holder together
 *   (`cd ~/orrery && grep holder src`). Orrery's program through a link or alias of another name, or a name built from a
 *   variable or read from a file, gets through.
 * - A deleted config is no config: Claude Code then runs plain, and so do pi and OMP sessions started after it. Deleting
 *   it takes a spelling the guard cannot see (its name and its path are refused in commands; no file tool deletes).
 * - A pi or OMP session that starts while the config cannot be read (src/pi/index.ts unreadableGuard) knows no agent, so
 *   its foreignViews is empty: other agents' views are still refused by name in commands and paths, but a content search
 *   (grep) of an agent's folder is not, since the guard cannot know which folders hold a view.
 * - Grok Build also runs hooks and MCP servers from a project's .grok/hooks/*.json and .grok/config.toml (a session
 *   worktree's own .grok too), its .claude/settings*.json and .cursor/hooks.json, and the person's Claude Code settings
 *   file and Cursor hooks file, and language servers from a project's .grok/lsp.json. These are the project's and the
 *   person's, as Claude Code's project settings are, and the guard keeps none of them: a hook or server an agent plants
 *   there runs outside the guard in a later session, and a hook may rewrite a call's input after Orrery judged it (Grok
 *   applies updatedInput after every handler), as a script an agent writes and later runs does, and as shell profiles
 *   and the rest of the person's files that later run in sessions do. The
 *   same holds for the files Grok's config or its hooks-paths list names outside Grok's folder (a hook or status-line
 *   script kept elsewhere, a hook file listed in hooks-paths): the guard keeps Grok's folder, not what it points at.
 *   So is a Grok session worktree's own git config and hooks, writable as any project's: if Grok runs git there on its
 *   own (its cleanup pass; unverified), a core.fsmonitor or hook planted there runs outside the guard.
 * - A Grok plugin's hooks may name its data folder (plugin-data/, Grok's own skills' state among it, which agents may
 *   write), so a plugin that reads commands from there could be steered by a write there.
 * - Shell text that names an open part of Grok's folder and changes folder (where it names its session worktrees alone,
 *   but into one of them), holds a ".." or makes a link (ln, cp -s, cp -l), or names it in a command substitution (read
 *   failing closed: after any substitution's opening, or in text whose parentheses don't pair up) or through a link out
 *   of Grok's folder, is refused (grok/guard-rules.ts grokReaches), and so is a ".." that leaves the open part a call runs
 *   in (a grok -w session in its worktree; grokClimbsFrom), a relative path from Grok's folder itself or what it loads
 *   but into an open part, or a substitution or ${ there (grokNamedFrom), and Grok's folder spelt from the folder a
 *   call runs in, above or beside it (.grok from home, ../.grok beside it; grokSpeltFrom). But a link brought into an
 *   open part whole (cp -a, mv, tar, rsync -a, git clone, a checkout in a session worktree) or made by a script, a
 *   relative path the guard doesn't read from where the shell does (after a cd in the same text, or in an earlier call
 *   in Grok's persistent shell, below) or spelt otherwise from the call's folder (../u/.grok from home, through a
 *   link), and a bare word run in Grok's folder itself naming an entry Grok would load that isn't there yet (touch
 *   disabled-hooks, cp -r x agents; not one an output redirection writes: >, >>, >|, &>, >&) reach the rest of the
 *   folder from the shell (file tools follow links and are refused).
 * - Shell text that reaches the protected parts of Grok's folder through another program's folder change (find
 *   -execdir, env -C, tar -C, xargs, sh -c) or link-making (link, busybox ln, rsync or cp keeping links) gets through,
 *   as a script the agent writes and runs does.
 * - A coding tool an agent starts with settings of its own is a second program, as a script is: a Grok started with
 *   another GROK_HOME (or HOME) loads none of Orrery's hooks, so it has no guard and marks no session it opens
 *   (src/grok/hooks.ts markShared); a Claude Code started with its own config folder loads no Orrery plugin. A grok
 *   command the text doesn't hold gets past the grok command rule too (grok/guard-rules.ts grokCommandIn): one run through
 *   an alias, a function or a link of another name, a program name built at run time (`P=grok; $P update`), a brace
 *   sequence in the name (`{g..g}rok`), or a script or file another program reads (`sh x.sh`, a pager or a --pre in
 *   git's or rg's config). So does one that environment or shell state an earlier command set makes a program the rule
 *   lets name grok (echo, grep, git commit and the rest) run, in the same text or in an earlier call (Grok's shell is
 *   persistent): an alias or a function under its name (`alias echo='sh -c'`), an exported editor or pager (`export
 *   GIT_EDITOR=sh; git commit -e …`), `printf -v PS4 …; set -x`, `hash -p …`, or a git or gh alias a case variant
 *   reaches (`git COMMIT` runs alias.commit; the rule reads text in lower case): the rule reads the text, not what a
 *   name stands for in the shell. Grok text a program is handed in the text itself (`eval grok …`, `sh -c "grok …"`,
 *   `echo grok … | sh`, ssh, npx) is refused: only a program that never runs its arguments may name grok. A word of
 *   Grok's built whole at run time (`grok $C`, `grok mcp $SUB orrery`) is refused, as it may be any. Grok's commands
 *   are Grok 1.0.70's: a later Grok's new command, or a read-only one's new option that writes, passes until Orrery
 *   refuses it, unless its name is one refused already.
 * - A refused grok command spelt through the shell's expansion tricks gets past the grok command rule, as one whose
 *   name is built in a variable does: brace groups nested (`{grok,{update,x}}`), holding a quoted blank
 *   (`{grok,' update'}`) or an ANSI-C string (`{grok,$'\x75pdate'}`), glob brackets around a name's letters
 *   (`gr[o]k update`), a backslash before a letter (`grok \update`), or a backslash-newline that joins a quoted string
 *   to the next line (`echo 'grok update\' | sh`).
 * - A path to Grok's folder assembled from variables, parameter expansions or substitutions gets through, from a
 *   session started inside Grok's folder too (`$X/../hooks` or `$(pwd)/../config.toml` from a call run in an open part,
 *   a ".." held in a variable, `P=<home>/skills; … ${P%/skills}/hooks/x`), as a path split into pieces or a script the
 *   agent writes and runs does: the guard reads the paths the text names whole (one after a command substitution's
 *   opening as anything).
 * - Grok's persistent shell keeps a folder change (and the pushd stack) from one call to the next, but the hook's cwd
 *   stays the folder the session started in (Grok's manual, 10-hooks.md "Input": its own shell sends the session's
 *   folder). So the guard can't see where a later call's shell really runs, nor the folder stack an earlier call left:
 *   after a call that goes into a session worktree (`cd <home>/worktrees/<repo>/<name>`, which goes through), a later
 *   call's relative path (`echo x > ../../../hooks/e.json`) is read from the session's folder and gets through, and so
 *   does a later call's `popd` or `cd -` back into a folder an earlier call went to, as a relative path after a cd in
 *   the same text does.
 */

import { type Dirent, lstatSync, readdirSync, readFileSync, readlinkSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { viewFile } from "../claude/paths.ts";
import { agentMode } from "../claude/view-file.ts";
import { AGY_READ_ONLY, AGY_READ_ONLY_PLAIN, agyKeeps, agyRule } from "../antigravity/guard-rules.ts";
import { GROK_READ_ONLY, GROK_READ_ONLY_PLAIN, type GrokRule, grokFolders, grokLoads, grokNear, grokRule } from "../grok/guard-rules.ts";
import type { HarnessConfig, AgentConfig } from "./config.ts";
import { type CallOptions, checkToolCall } from "./guard-call.ts";
import { noteWrite } from "./receipts.ts";
import {
	APP_READ_ONLY,
	APP_READ_ONLY_PLAIN,
	CONFIG_READ_ONLY,
	CONFIG_READ_ONLY_PLAIN,
	configSpellings,
	editTextRefusal,
	ENTRY_READ_ONLY_PLAIN,
	foldName,
	grokRecordsPath,
	type GuardOptions,
	HOME_SECRETS,
	inOrreryHome,
	NEW_TEXT,
	type NewText,
	OPENCODE_READ_ONLY,
	openCodeLoads,
	openCodeSkillPath,
	openCodeSkillRefusal,
	newTextIn,
	SKILL_UNSEEN,
	type OpenCodeRule,
	openCodeRule,
	orreryAppNamed,
	orreryConfigNamed,
	PROTECTED_BY,
	PROTECTED_FILE,
	type Protection,
	pathProtected,
	protection,
	secretPath,
	secretText,
	sensitive,
	type SkillShellRead,
	TRANSCRIPT_COMMAND,
	TRANSCRIPT_COMMAND_PLAIN,
	TRANSCRIPT_READ_ONLY,
	TRANSCRIPT_READ_ONLY_PLAIN,
	type TranscriptRule,
	textProtected,
	transcriptPath,
	transcriptRule,
	viewRules,
	within,
} from "./guard-rules.ts";

const UNICODE_SPACES = /[  -   　]/g;

/**
 * Mirrors pi's resolveToCwd (pi packages/coding-agent/src/core/tools/path-utils.ts, which calls resolvePath in
 * src/utils/paths.ts; neither is exported). Update this if pi changes: strip one leading "@", unicode spaces to " ",
 * "~" and "~/…" to the home directory, file:// URLs, then resolve against cwd.
 */
export function piToolPath(raw: string, cwd: string, home: string = homedir()): string {
	let path = raw.replace(UNICODE_SPACES, " ");
	if (path.startsWith("@")) path = path.slice(1);
	if (path === "~") path = home;
	else if (path.startsWith("~/")) path = join(home, path.slice(2));
	else if (/^file:\/\//.test(path)) path = fileURLToPath(path);
	return isAbsolute(path) ? resolve(path) : resolve(cwd, path);
}

/** The real location of a path that may not exist yet: realpath of its deepest existing ancestor plus the remainder. */
export function realTarget(path: string, depth = 0): string {
	const full = resolve(path);
	try {
		return realpathSync(full);
	} catch {
		// fall through: missing, or a dangling symlink
	}
	try {
		if (lstatSync(full).isSymbolicLink() && depth < 40) return realTarget(resolve(dirname(full), readlinkSync(full)), depth + 1);
	} catch {
		// not there at all
	}
	const parent = dirname(full);
	if (parent === full) return full;
	return join(realTarget(parent, depth), full.slice(parent.length + (parent.endsWith("/") ? 0 : 1)));
}

const realRoot = (root: string) => realTarget(root);

/** pi's search tools: grep and find search hidden files too, and their path defaults to the cwd. */
const SEARCHES = new Set(["grep", "find", "ls"]);

/**
 * Credential folders and files under the home directory (besides what the name patterns catch anywhere), with the ones
 * built in from 0.6.5 (HOME_SECRETS: tool logins such as ~/.npmrc, ~/.config/gcloud and ~/.azure).
 */
const HOME_CREDENTIALS = [
	".ssh",
	".gnupg",
	".pi/agent/models.json",
	".pi/agent/auth.json",
	".omp/agent/agent.db",
	".omp/agent/models.yml",
	".omp/agent/.env",
	".omp/agent/secrets.yml",
	".omp/.env",
	".aws/credentials",
	".kube/config",
	".docker/config.json",
	".config/gh/hosts.yml",
	".netrc",
	".git-credentials",
	".pgpass",
	...HOME_SECRETS,
];

/** Where a tool call runs: the agent's roots, the tool's cwd, the home folder and any more credential files. */
export interface PathGuardOptions extends CallOptions {
	readonly cwd: string;
	/** The home directory "~" means; default: the OS's. */
	readonly home?: string;
	/** More credential files by absolute path (orrery's own credentials.json, pi's files in a moved agent dir). */
	readonly credentials?: readonly string[];
	/** Orrery's home (data_dir): refused whole, except app/ (the installed program) and config.toml (no secrets by rule). */
	readonly orreryData?: string;
	/** How the tool resolves the path it is given, to the file it will open; default: pi's (piToolPath). */
	readonly resolvePath?: (raw: string, cwd: string, home: string) => string;
	/** How many entries an OMP ast_edit's folder or glob may reach before it is refused (default 50,000; tests set fewer). */
	readonly astEditLimit?: number;
	/** The guard call this judgment is part of: its rules are worked out once for all its paths (GuardCall). */
	readonly call?: GuardCall;
	/**
	 * The Orrery home the session's environment names (src/agent/home.ts orreryHome: $ORRERY_HOME, else ~/.orrery), for a
	 * session that is no agent's: the config file's folder counts as Orrery's home, its app/ as the installed program, only
	 * when it is this folder, not wherever --config or ORRERY_CONFIG puts a config (whose folder's app/ is a project's own).
	 */
	readonly orreryHome?: string;
	/** The agent's own session's data folder: each write the guard lets through is noted there (WriteRules.notes). */
	readonly notes?: string;
}

/** What pathJudge works out from its options before it judges any path: each rule set, its paths where they really are. */
interface PathRules {
	readonly home: string;
	readonly views: ReturnType<typeof viewRules>;
	readonly protect: Protection;
	readonly config: string[];
	/**
	 * What shell text may not spell (checkToolCall's `config`): the config's spellings, and in a session that is no
	 * agent's Orrery's credentials files' too, which an agent's guard refuses by the credential names.
	 */
	readonly shellNamed: string[];
	readonly openCode: OpenCodeRule;
	readonly grok: GrokRule;
	readonly transcripts: TranscriptRule;
	readonly credentials: string[];
	readonly foreign: string[];
	readonly realData: string | undefined;
	readonly data: string | undefined;
	readonly setUp: ReadonlySet<string>;
	readonly roots: CallOptions;
	/**
	 * A session that is no agent's only (empty for an agent's): Orrery's installed program, its data folder's app/ and
	 * the app/ beside the config file in use (an Orrery home not named .orrery, its data folder moved), where they really
	 * are, folded.
	 */
	readonly programs: string[];
	/**
	 * The same only: where agents' sessions load code from outside Orrery's home (orreryEntries: folders and files), as
	 * spelt and where each really is, folded.
	 */
	readonly entries: string[];
	/**
	 * The same only: every place of Orrery's (its data folder, the config's folder, its credentials files, programs,
	 * entries). Grok's folder (Orrery's Grok hooks are there) is judged beside them (grok/guard-rules.ts grokNear).
	 */
	readonly places: string[];
}

/**
 * One guard call (a tool call a gate judges): the rules pathJudge works out from its options (the credential
 * locations, the roots, [guard] protect, OpenCode's folders, each followed through its links), made once for every
 * path the call judges, a patch's every target among them, and reused while the options hold the same. A gate makes one
 * per call and keeps none between calls, since the files may change.
 */
export class GuardCall {
	readonly #rules = new Map<string, PathRules>();

	/** How many rule sets this call has worked out. */
	get ruleSets(): number {
		return this.#rules.size;
	}

	/** The rules for `options`, worked out by `make` the first time options holding the same are seen. */
	rules(options: PathGuardOptions, make: () => PathRules): PathRules {
		const key = JSON.stringify([
			options.home ?? null,
			options.cwd,
			options.folder,
			options.allowedRoots,
			options.foreignViews,
			options.fileModeViews ?? null,
			options.ownView ?? null,
			options.configFile ?? null,
			options.protect ?? null,
			options.credentials ?? null,
			options.orreryData ?? null,
			options.openCode ?? null,
			options.grok ?? null,
			options.transcripts === undefined ? null : [options.transcripts.claude, options.transcripts.codex, options.transcripts.grok ?? null],
			options.orreryOnly === true,
			options.orreryHome ?? null,
		]);
		let rules = this.#rules.get(key);
		if (rules === undefined) {
			rules = make();
			this.#rules.set(key, rules);
		}
		return rules;
	}
}

/** The agent dir PI_CODING_AGENT_DIR moves pi's (and OMP's) to, if set. */
function movedAgentDir(env: NodeJS.ProcessEnv, home: string): string | undefined {
	const dir = env.PI_CODING_AGENT_DIR;
	if (!dir) return undefined;
	return dir === "~" ? home : dir.startsWith("~/") ? join(home, dir.slice(2)) : resolve(dir);
}

/** Where agents' sessions load code from outside Orrery's home (orreryEntries). */
export interface OrreryEntries {
	/** Folders whose every file is loaded or run: pi's and OMP's extensions folders, the plugin's copy and marketplace. */
	readonly folders: string[];
	/** The records that say where the plugin is: Claude Code's known_marketplaces.json and installed_plugins.json. */
	readonly files: string[];
}

/** The records' names, which shell text may not hold anywhere (a copy into their folder names no more than this). */
export const PLUGIN_RECORDS = ["known_marketplaces.json", "installed_plugins.json"] as const;

/**
 * Where agents' sessions load code from outside Orrery's home, as Orrery's setup installs it (src/agent/tools.ts
 * installSteps): pi's and OMP's extensions folders, which hold Orrery's one-line extension (extensions/orrery.ts:
 * piExtensionFile, ompExtensionFile) and whose every file pi and OMP load; and Claude Code's plugin, as `claude plugin
 * marketplace add` and `claude plugin install` keep it, in ~/.claude and $CLAUDE_CONFIG_DIR: its installed copy
 * (plugins/cache/orrery), its marketplace's folder (plugins/marketplaces/orrery, where Claude Code keeps one), and the
 * records that name the marketplace and where the copy is (PLUGIN_RECORDS, in plugins/). A session that is no agent's may
 * read them, never write them: what it put there would run in every agent's session. Shell profiles and the rest of the
 * user's files that later run in sessions stay theirs (a documented limit).
 */
export function orreryEntries(env: NodeJS.ProcessEnv, home: string): OrreryEntries {
	const moved = movedAgentDir(env, home);
	const pi = join(moved ?? join(home, ".pi", "agent"), "extensions");
	const omp = join(moved ?? join(home, env.PI_CONFIG_DIR || ".omp", "agent"), "extensions");
	const claude = [join(home, ".claude"), ...(env.CLAUDE_CONFIG_DIR ? [resolve(env.CLAUDE_CONFIG_DIR)] : [])].map((dir) => join(dir, "plugins"));
	const plugin = claude.flatMap((plugins) => [join(plugins, "cache", "orrery"), join(plugins, "marketplaces", "orrery")]);
	return { folders: [...new Set([pi, omp, ...plugin])], files: claude.flatMap((plugins) => PLUGIN_RECORDS.map((name) => join(plugins, name))) };
}

/**
 * Grok Build's login and session records in the folder GROK_HOME moves Grok's to (HOME_SECRETS has ~/.grok's): an agent's
 * session reads neither (grok/guard-rules.ts grokRule).
 */
export function grokCredentials(env: NodeJS.ProcessEnv = process.env, home: string = homedir()): string[] {
	return grokFolders(env, home)
		.filter((folder) => folder !== join(home, ".grok"))
		.flatMap((folder) => [join(folder, "auth.json"), join(folder, "sessions")]);
}

/** OpenCode's data folder: $XDG_DATA_HOME/opencode, else ~/.local/share/opencode (util/src/global-roots.ts). */
function openCodeData(env: NodeJS.ProcessEnv, home: string): string {
	return join(env.XDG_DATA_HOME || join(home, ".local", "share"), "opencode");
}

/** A database file of OpenCode's by name: opencode.db, or a release channel's opencode-<channel>.db, with SQLite's -wal and -shm. */
export const DATABASE_NAME = /^opencode(?:-[a-z0-9._-]+)?\.db(?:-wal|-shm|-journal)?$/i;

/**
 * OpenCode's login store: its database (provider keys and sign-ins are in its credential table; cli/src/database-path.ts),
 * the one OPENCODE_DB names, and the auth.json older versions kept (auth.json is a sensitive name everywhere already).
 * Names only are listed in the data folder: nothing in it is read.
 */
export function openCodeCredentials(env: NodeJS.ProcessEnv = process.env, home: string = homedir()): string[] {
	const data = openCodeData(env, home);
	let names: string[] = [];
	try {
		names = readdirSync(data).filter((name) => DATABASE_NAME.test(name));
	} catch {
		// no data folder yet
	}
	const named = env.OPENCODE_DB && env.OPENCODE_DB !== ":memory:" ? resolve(data, env.OPENCODE_DB) : undefined;
	const database = named ?? join(data, "opencode.db");
	return [...new Set([database, `${database}-wal`, `${database}-shm`, `${database}-journal`, ...names.map((name) => join(data, name)), join(data, "auth.json")])];
}

/** pi's models.json and auth.json when PI_CODING_AGENT_DIR moves pi's agent dir away from ~/.pi/agent. */
export function movedAgentDirCredentials(env: NodeJS.ProcessEnv = process.env, home: string = homedir()): string[] {
	const agentDir = movedAgentDir(env, home);
	return agentDir === undefined ? [] : [join(agentDir, "models.json"), join(agentDir, "auth.json")];
}

/** The names in folder `dir`, sorted; none when it cannot be listed. Names only: nothing under them is read. */
function namesIn(dir: string): string[] {
	try {
		return readdirSync(dir).sort();
	} catch {
		return [];
	}
}

/**
 * OMP's credential stores beyond ~/.omp (spec 2026-10-10-omp-design §2 Guard): each named profile's, the config root
 * PI_CONFIG_DIR moves ~/.omp to (joined under home as OMP joins it, utils/src/dirs.ts getBaseConfigRoot) and its
 * profiles, an agent dir moved by PI_CODING_AGENT_DIR, and agent.db under $XDG_DATA_HOME/omp and in each profile there.
 * OMP 18.8.7 moves only its data there (utils/src/dirs.ts:366-418), so models.yml, .env and secrets.yml stay in the
 * agent dir. agent.db holds OMP's logins; models.yml, the .env files OMP loads from a config root and its agent dir
 * (utils/src/env.ts:288-291) and secrets.yml (secrets/index.ts:166-168) may hold keys. Profiles are listed by folder
 * name only.
 */
export function ompCredentials(env: NodeJS.ProcessEnv = process.env, home: string = homedir()): string[] {
	const stores = (agentDir: string) => ["agent.db", "models.yml", ".env", "secrets.yml"].map((name) => join(agentDir, name));
	// A config root: its .env and its agent dir. Then each named profile's, a config root of its own.
	const root = (dir: string) => [join(dir, ".env"), ...stores(join(dir, "agent"))];
	const profiles = (base: string) => namesIn(join(base, "profiles")).flatMap((name) => root(join(base, "profiles", name)));
	const found = profiles(join(home, ".omp"));
	const configDir = env.PI_CONFIG_DIR;
	if (configDir && configDir !== ".omp") found.push(...root(join(home, configDir)), ...profiles(join(home, configDir)));
	const moved = movedAgentDir(env, home);
	if (moved !== undefined) found.push(...stores(moved));
	if (env.XDG_DATA_HOME) {
		const data = join(env.XDG_DATA_HOME, "omp");
		found.push(join(data, "agent.db"), ...namesIn(join(data, "profiles")).map((name) => join(data, "profiles", name, "agent.db")));
	}
	return found;
}

/**
 * The guard's view options (GuardOptions.foreignViews, fileModeViews and ownView) for a session of agent `own`, or of no
 * agent (a refused pick): every other agent's view file (Claude Code's file mode keeps it in the agent's folder), as its
 * folder is written and where it really is; which of them belong to agents set up the file way (their setup marker); and
 * the session's own view, unless another agent's is the same file (two agents in one folder, compared ignoring case as
 * the guard compares paths). An agent with no folder has no view file.
 */
export function agentViews(
	config: Pick<HarnessConfig, "agents">,
	own?: Pick<AgentConfig, "name" | "folder">,
): { readonly foreignViews: string[]; readonly fileModeViews: string[]; readonly ownView?: string } {
	const others = [...config.agents.values()].filter((agent) => agent.name !== own?.name && agent.folder !== undefined);
	const spellings = (agent: AgentConfig) => {
		const view = viewFile(agent.folder as string);
		return [view, realTarget(view)];
	};
	const foreignViews = [...new Set(others.flatMap(spellings))];
	const fileModeViews = [...new Set(others.filter((agent) => agentMode(agent) === "file").flatMap(spellings))];
	const ownView = own?.folder === undefined ? undefined : viewFile(own.folder);
	const taken = new Set(foreignViews.map((view) => view.toLowerCase()));
	const shared = ownView !== undefined && [ownView, realTarget(ownView)].some((view) => taken.has(view.toLowerCase()));
	return ownView === undefined || shared ? { foreignViews, fileModeViews } : { foreignViews, fileModeViews, ownView };
}

/** Whether something is at `path` (a dangling link counts): a search that would read it is refused. */
function present(path: string): boolean {
	try {
		lstatSync(path);
		return true;
	} catch {
		return false;
	}
}

/**
 * The folder a path or glob starts from: everything before the segment holding its first wildcard ("~/**\/x" → "~").
 * `wildcards`: what counts as one; in a session that is no agent's a parenthesis (an extended glob's group) does too.
 */
export function globBase(path: string, wildcards: RegExp = /[*?[{]/): string {
	const wild = path.search(wildcards);
	if (wild === -1) return path;
	const slash = path.lastIndexOf("/", wild);
	return slash === -1 ? "." : slash === 0 ? "/" : path.slice(0, slash);
}

/** A string without the double quotes around it, as OMP's stripOuterDoubleQuotes (tools/path-utils.ts:529). */
function unquote(text: string): string {
	return text.length > 1 && text.startsWith('"') && text.endsWith('"') ? text.slice(1, -1) : text;
}

/**
 * OMP's tools read several paths from one string (tools/path-utils.ts:565, :673, :763): trimmed and unquoted, then split
 * at ;, commas or spaces, each part unquoted again. All of them, the raw string first.
 */
export function pathParts(raw: string): string[] {
	const whole = unquote(raw.trim());
	const parts = whole
		.split(/[;,\s]+/)
		.map(unquote)
		.filter((part) => part !== "");
	return [...new Set([raw, whole, ...parts])];
}

/**
 * Mirrors OMP 18.8.7's expandPath and resolveToCwd (packages/coding-agent/src/tools/path-utils.ts:110-130, :320), which
 * its tools resolve paths with. Update this if OMP changes: trimmed and unquoted (its normalizePathLikeInput, :565), a
 * stray ":" before a path dropped, a leading "@" dropped, unicode spaces to " ", file:// URLs in any case, "~", "~/…"
 * and any other "~x" under home ("~." is home), then resolved against cwd. Where OMP is looser the guard takes the
 * stricter reading: "@" goes before anything (OMP: only before "/" or "~"), and a bare "/" stays the filesystem root
 * (OMP: the cwd).
 */
export function ompToolPath(raw: string, cwd: string, home: string = homedir()): string {
	let path = unquote(raw.trim());
	if (/^:(?=[/\\~]|\.\.?[/\\]|[A-Za-z]:)/.test(path)) path = path.slice(1);
	if (path.startsWith("@")) path = path.slice(1);
	path = path.replace(UNICODE_SPACES, " ");
	if (/^file:\/\//i.test(path)) {
		try {
			path = fileURLToPath(path);
		} catch {
			// not a file URL after all: a name like any other
		}
	}
	if (path === "~") path = home;
	else if (path.startsWith("~/") || path.startsWith("~\\")) path = home + path.slice(1);
	else if (path.startsWith("~")) path = join(home, path.slice(1));
	return isAbsolute(path) ? resolve(path) : resolve(cwd, path);
}

/**
 * The other reading of an edit target written "~/" + an absolute path ("~//etc/x", "~\/etc/x"): OMP's native edit
 * resolver (pi-edit path_policy.rs expand_path, :366-428) joins what follows "~/" onto home with Rust's Path::join, where
 * an absolute rest replaces home, so it writes /etc/x; its TS tools and ompToolPath read <home>/etc/x. Read after the
 * steps both take first (trimmed and unquoted, a stray ":" and "@" dropped, unicode spaces to " "). A backslash rest
 * counts as absolute too (stricter than Rust on Unix). Undefined for any other path.
 */
function nativeTildeRest(raw: string): string | undefined {
	let path = unquote(raw.trim());
	if (/^:(?=[/\\~]|\.\.?[/\\]|[A-Za-z]:)/.test(path)) path = path.slice(1);
	if (path.startsWith("@")) path = path.slice(1);
	const rest = /^~[/\\]([/\\][^]*)$/.exec(path.replace(UNICODE_SPACES, " "))?.[1];
	return rest?.replace(/^[/\\]+/, "/");
}

/** Leading or trailing whitespace as either side strips it: JS's \s, plus U+0085 (NEL), which Rust's trim() strips. */
const EDGE_SPACE = /^[\s\u0085]+|[\s\u0085]+$/g;

/** The path in a `[path#TAG]` hashline header, as OMP's write and edit read it (tools/plan-mode-guard.ts:55-72, pi-edit path_policy.rs:319-330); else `target`. */
function headerPath(target: string): string {
	const trimmed = target.replace(/[\s\u0085]+$/, "");
	if (trimmed.length < 2 || !trimmed.startsWith("[") || !trimmed.endsWith("]")) return target;
	const inner = trimmed.slice(1, -1);
	const tag = /#[0-9A-Fa-f]{4}$/.exec(inner);
	const path = tag ? inner.slice(0, tag.index) : inner;
	return path === "" || (!tag && path.includes("#")) ? target : path;
}

/** What Rust's trim() strips (Unicode White_Space): JS's \s without U+FEFF, plus U+0085. */
export const RUST_SPACE = "\\t\\n\\v\\f\\r \\u0085\\u00a0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000";
const RUST_TRIM = new RegExp(`^[${RUST_SPACE}]+|[${RUST_SPACE}]+$`, "g");

/** apply_patch noise OMP strips from the front of a hashline path: `*** Update File:`, `add:`, `move to:`… (pi-edit hashline/input.rs:28-32). */
const PATH_NOISE = new RegExp(
	`^\\*{0,3}[${RUST_SPACE}]*(?:(?:update|add|delete|move)[^A-Za-z0-9]*(?:file|to)?[^A-Za-z0-9]*:)?[${RUST_SPACE}]*\\*{0,3}[${RUST_SPACE}]*`,
	"i",
);

/**
 * A header path or MV destination as OMP's hashline parser normalizes it (pi-edit hashline/input.rs:207-209, applied at
 * :85, :254, :288): trimmed as Rust trims, one pair of quotes dropped, then the noise above stripped.
 */
function hashlinePath(path: string): string {
	const trimmed = path.replace(RUST_TRIM, "");
	const quoted = trimmed.length >= 2 && (trimmed[0] === '"' || trimmed[0] === "'") && trimmed.endsWith(trimmed[0]);
	return (quoted ? trimmed.slice(1, -1) : trimmed).replace(PATH_NOISE, "");
}

/**
 * Every reading of an edit target OMP may write to: as written, unwrapped from a `[path#TAG]` header, and normalized as
 * the hashline parser normalizes it, in any order and as often as they change it (OMP's header recovery normalizes
 * twice, hashline/input.rs:270-288). Each step only shortens the path, so this ends.
 */
function editForms(path: string): string[] {
	const forms = [path];
	for (let at = 0; at < forms.length; at++) {
		for (const next of [headerPath(forms[at]), hashlinePath(forms[at])]) if (next !== "" && !forms.includes(next)) forms.push(next);
	}
	return forms;
}

/** A path named in an edit's text, as OMP reads it (extensibility/tool-event-input.ts:36-47): trimmed (U+0085 too), no #TAG, no quotes around it. */
function namedPath(body: string): string {
	const trimmed = body.replace(EDGE_SPACE, "");
	const tag = /#[0-9a-fA-F]{4}$/.exec(trimmed);
	const path = tag ? trimmed.slice(0, tag.index).replace(EDGE_SPACE, "") : trimmed;
	return path.length > 1 && (path[0] === '"' || path[0] === "'") && path.endsWith(path[0]) ? path.slice(1, -1) : path;
}

/**
 * A line (other than a column-0 `[` row) that OMP may read as an edit directive naming a target, at the position its
 * parsers read it (fix round 4, OMP 18.8.7):
 * - a legacy `¶` header, any indentation (OMP's event input, tool-event-input.ts:55);
 * - `MV` with OMP's boundary (end, whitespace or `:`), any indentation: hashline trims the row (tokenizer.rs:499-518);
 * - exactly three stars, then a header word (Begin/End/Update/Add/Delete/Move/Edit/Rename) and File/Patch/to/of, any
 *   indentation (apply_patch.rs:22-27 after js_trim; sloppy/parse.rs HEADER_RE and ENVELOPE_LINE_RE after trim).
 * Whitespace is JS's plus U+0085, which Rust's trim() strips. Such a line must read cleanly or the edit is refused
 * (fix round 3 ruling: fail closed with bounded rules).
 */
function directive(line: string): boolean {
	return (
		/^[\s\u0085]*(?:¶|MV(?=$|[\s\u0085:]))/.test(line) ||
		/^[\s\u0085]*\*{3}[\s\u0085]*(?:begin|end|update|add|delete|move|edit|rename)[\s\u0085]+(?:file|patch|to|of)\b/i.test(line)
	);
}

/** The directive forms the guard reads besides hashline headers: legacy header, move, apply_patch file and move, sloppy. */
const TARGET_LINES: readonly RegExp[] = [
	/^[\s\u0085]*¶+(.+)$/,
	/^[\s\u0085]*MV[\s\u0085]+(.+)$/,
	/^[\s\u0085]*\*\*\* (?:Add|Update|Delete) File: (.+)$/,
	/^[\s\u0085]*\*\*\* Move to: (.+)$/,
	/^[\s\u0085]*\*\*\*[\s\u0085]+Edit[\s\u0085]+File:(.+)$/i,
];

/** Sloppy mode's file header: a trailing " all" (any case) is a flag, not part of its path (sloppy/parse.rs:130-155). */
const SLOPPY_HEADER = TARGET_LINES[4];

/** apply_patch's and sloppy's envelope lines, which name no path: *** Begin Patch, *** End Patch, *** End of File, *** Begin edits… */
const ENVELOPE = /^[\s\u0085]*\*{3}[\s\u0085]*(?:begin|end)(?:[\s\u0085]+of)?[\s\u0085]+(?:patch|edits?|file)[\s\u0085]*$/i;

/** The markers OMP's hashline parser unwraps from the front of a bracketed row (hashline/input.rs:25-26). */
const BRACKETED_MARKERS = ["*** Begin Patch", "*** End Patch", "*** Abort"];

/**
 * A bracketed row without the markers OMP unwraps from its front, as its unbracket_envelope_markers (hashline/input.rs:
 * 308-327): "[*** Begin Patch] [a.ts#1A2B]" → "[a.ts#1A2B]"; "" when the row is nothing but markers.
 */
function unbracketMarkers(row: string): string {
	let rest = row;
	for (;;) {
		if (!rest.startsWith("[")) return rest;
		const inner = rest.slice(1).replace(/^[\s\u0085]+/, "");
		const marker = BRACKETED_MARKERS.find((name) => inner.startsWith(name));
		if (marker === undefined) return rest;
		let tail = inner.slice(marker.length).replace(/^[\s\u0085]+/, "");
		if (tail.startsWith("]")) tail = tail.slice(1).replace(/^[\s\u0085]+/, "");
		if (tail === "") return "";
		rest = tail;
	}
}

/**
 * A path the guard can judge as OMP will read it: no `*` noise, no backslash, no control characters (C1 included: U+0085
 * is whitespace to Rust). Outside a hashline header, also no nested header and no quotes left (sloppy JSON-decodes a
 * quoted path, sloppy/parse.rs:150-151); inside one, brackets and quotes are file-name characters (OMP's resolver
 * unwraps one more `[path]`, which editForms judges too).
 */
function cleanTarget(path: string, header = false): boolean {
	if (path === "" || path.startsWith("*") || path.includes("***") || /[\\\u0000-\u001f\u0080-\u009f]/.test(path)) return false;
	return header || (!path.startsWith("[") && !path.includes('"'));
}

/**
 * What an OMP edit's text says it edits, read at the positions OMP's parsers read (fix round 4):
 * - A column-0 `[` row (no OMP parser that writes reads an indented one): after the bracketed envelope markers OMP
 *   unwraps, a `[path#TAG]` header. A row not ending in `]`, or with an empty path, is content (OMP's hashline parser
 *   refuses it before writing, hashline/input.rs:247-268; sloppy and apply_patch read it as text); a bracketed marker
 *   alone names nothing.
 * - Any other directive line (above): legacy `¶path`, `MV dest`, apply_patch's `*** Add/Update/Delete File:` and
 *   `*** Move to:`, sloppy's `*** Edit File:` (with and without a trailing ` all`); envelope lines name nothing.
 * `paths` are the targets as OMP's event input names them; `forms` add each line's literal text (apply_patch and sloppy
 * keep a #TAG or quotes). `unreadable` when a directive line does not read cleanly as one of these.
 */
function readEditText(text: string): { readonly paths: string[]; readonly forms: string[]; readonly unreadable: boolean } {
	const paths: string[] = [];
	const forms: string[] = [];
	let unreadable = false;
	const take = (named: readonly string[], literal: readonly string[], header = false) => {
		if (named.every((path) => cleanTarget(path, header))) {
			paths.push(...named);
			forms.push(...named, ...literal);
		} else unreadable = true;
	};
	for (const raw of text.replace(/^\uFEFF/, "").split("\n")) {
		const line = raw.replace(/\r$/, "");
		if (line.startsWith("[")) {
			const row = line.replace(/[\s\u0085]+$/, "");
			if (!row.endsWith("]")) continue;
			const header = unbracketMarkers(row);
			if (header === "") continue;
			if (!header.startsWith("[")) {
				unreadable = true;
				continue;
			}
			// An empty header ("[ ]", "[#1a2b]") is refused by OMP's hashline parser before it writes (hashline/input.rs:254-257).
			const path = namedPath(header.slice(1, -1));
			if (path !== "") take([path], [], true);
			continue;
		}
		if (!directive(line) || ENVELOPE.test(line)) continue;
		const form = TARGET_LINES.find((pattern) => pattern.test(line));
		const body = form?.exec(line)?.[1];
		if (form === undefined || body === undefined) {
			unreadable = true;
			continue;
		}
		const literal = body.replace(EDGE_SPACE, "");
		const flagless = form === SLOPPY_HEADER ? literal.replace(/[\s\u0085]+all$/i, "") : literal;
		const named = [...new Set([literal, flagless].filter((path) => path !== "").map(namedPath))];
		take(named, [literal, flagless]);
	}
	return { paths: [...new Set(paths)], forms: [...new Set(forms)], unreadable };
}

/** The files an OMP edit's text names (readEditText), for tests and callers that only need the paths. */
export function editTargets(text: string): string[] {
	return readEditText(text).paths;
}

/** Each start of `path` that ends just before a ":" or "?": the file OMP's read opens once it peels a selector (":10-20", ":raw", a SQLite ":table", "?q="). */
function selectorPrefixes(path: string): string[] {
	const found: string[] = [];
	for (let at = 1; at < path.length; at++) if (path[at] === ":" || path[at] === "?") found.push(path.slice(0, at));
	return found;
}

/** A file:// URL Node cannot read as a path (a host such as "~", an encoded "/"): OMP's own parser may still read one somewhere. */
function unreadableFileUrl(raw: string): boolean {
	let path = unquote(raw.trim());
	if (path.startsWith("@")) path = path.slice(1);
	path = path.replace(UNICODE_SPACES, " ");
	if (!/^file:\/\//i.test(path)) return false;
	try {
		fileURLToPath(path);
		return false;
	} catch {
		return true;
	}
}

/** A glob that reaches past its base folder: brace alternatives, or a ".." segment after a wildcard ("src/*\/../../x"). */
function escapingGlob(path: string): boolean {
	if (/[{}]/.test(path)) return true;
	const segments = path.split("/");
	const wild = segments.findIndex((segment) => /[*?[]/.test(segment));
	return wild !== -1 && segments.slice(wild + 1).includes("..");
}

/** What starts a glob's matching in a session that is no agent's: a wildcard, a brace group or a parenthesis group. */
const PLAIN_WILDCARDS = /[*?[{(]/;

/**
 * escapingGlob for a session that is no agent's (GuardOptions.orreryOnly), which keeps an ordinary group of the
 * project's own (src/**\/*.{ts,tsx}, {src,lib}, @(a|b).ts), since such a session gets no new refusal on its own files: a
 * brace or parenthesis group (an extended glob's, or a
 * negation's) that holds "/", "..", "~" or "$", which may lead it out of its base folder, or one left unbalanced
 * (`balanced`: the path as written; a piece OMP splits from it at a comma may hold half a group); or a ".." segment after
 * one that holds a wildcard or a group. What a group's alternatives name is read as before (sensitive's brace readings).
 * A group with nothing of those inside may still move the base once its alternatives are put in place ({,}~/x is ~/x,
 * {,}/abs is absolute, .{.,}/x is ../x, and @{,}~/x is ~/x once OMP drops the "@"): the path is read as OMP reads it and
 * every expansion (braceExpansions; more than MAX_EXPANSIONS refuse) that starts from elsewhere, or adds a ".." segment,
 * is refused too (expansionMoves).
 */
function plainEscapingGlob(path: string, balanced: boolean): boolean {
	if (expansionMoves(path)) return true;
	let braces = 0;
	let parens = 0;
	for (let at = 0; at < path.length; at++) {
		const c = path.charAt(at);
		if (c === "{") braces++;
		else if (c === "(") parens++;
		else if (c === "}" || c === ")") {
			if (c === "}") braces--;
			else parens--;
			if (braces < 0 || parens < 0) {
				if (balanced) return true;
				braces = Math.max(0, braces);
				parens = Math.max(0, parens);
			}
		} else if ((braces > 0 || parens > 0) && (c === "/" || c === "~" || c === "$" || (c === "." && path.charAt(at + 1) === "."))) return true;
	}
	if (balanced && (braces !== 0 || parens !== 0)) return true;
	const segments = path.split("/");
	const wild = segments.findIndex((segment) => PLAIN_WILDCARDS.test(segment));
	return wild !== -1 && segments.slice(wild + 1).includes("..");
}

/** How many paths a glob's brace groups may expand to before a session that is no agent's refuses it. */
const MAX_EXPANSIONS = 256;

/**
 * The brace group of `text` that closes first and holds a comma at its own depth: where it opens and closes, and its
 * alternatives. One pass: a group never closed, or one with no comma, is no group (a glob reads it as itself).
 */
function commaGroup(text: string): { readonly start: number; readonly end: number; readonly alternatives: string[] } | undefined {
	const open: { start: number; commas: number[] }[] = [];
	for (let at = 0; at < text.length; at++) {
		const c = text.charAt(at);
		if (c === "{") open.push({ start: at, commas: [] });
		else if (c === "," && open.length > 0) open[open.length - 1]?.commas.push(at);
		else if (c === "}" && open.length > 0) {
			const group = open.pop() as { start: number; commas: number[] };
			if (group.commas.length === 0) continue;
			const cuts = [group.start, ...group.commas, at];
			return { start: group.start, end: at, alternatives: cuts.slice(1).map((cut, i) => text.slice((cuts[i] as number) + 1, cut)) };
		}
	}
	return undefined;
}

/** Every path a glob's brace groups expand to, alternative by alternative, nested ones too; undefined past MAX_EXPANSIONS. */
function braceExpansions(path: string): string[] | undefined {
	const out: string[] = [];
	const todo = [path];
	for (let text = todo.pop(); text !== undefined; text = todo.pop()) {
		const group = commaGroup(text);
		if (group === undefined) out.push(text);
		else for (const alternative of group.alternatives) todo.push(text.slice(0, group.start) + alternative + text.slice(group.end + 1));
		if (out.length + todo.length > MAX_EXPANSIONS) return undefined;
	}
	return out;
}

/**
 * A path's text as OMP's tools read it before they resolve it (ompToolPath's first steps): trimmed and unquoted, a stray
 * ":" before a path and a leading "@" dropped, unicode spaces to " ".
 */
function ompPathText(raw: string): string {
	let path = unquote(raw.trim());
	if (/^:(?=[/\\~]|\.\.?[/\\]|[A-Za-z]:)/.test(path)) path = path.slice(1);
	if (path.startsWith("@")) path = path.slice(1);
	return path.replace(UNICODE_SPACES, " ");
}

/** Where a path OMP reads (ompPathText) starts from: home, the root, a variable, a file URL, a drive, or its folder. */
function pathAnchor(text: string): string {
	if (/^file:\/\//i.test(text)) return "file";
	if (/^[~/\\$]/.test(text)) return text.charAt(0) === "\\" ? "/" : text.charAt(0);
	return /^[A-Za-z]:/.test(text) ? "drive" : ".";
}

/**
 * Whether a glob's brace groups, put in place, move its base (plainEscapingGlob). The path is read as OMP reads it
 * (ompPathText: its "@", ":" and quotes gone) before its groups are expanded, and each expansion is read so again (an
 * "@" dropped after the expansion would otherwise hide one that starts from home). Refused: too many expansions; one that starts from elsewhere than the path as read (pathAnchor: home, the root, a
 * variable, a file URL, a drive), or that holds more ".." segments than the path holds before its first group (what comes
 * before that group's segment is in every expansion).
 */
function expansionMoves(path: string): boolean {
	const written = ompPathText(path);
	const first = written.indexOf("{");
	if (first === -1) return false;
	const expansions = braceExpansions(written);
	if (expansions === undefined) return true;
	const ups = (text: string) => text.split("/").filter((segment) => segment === "..").length;
	const anchor = pathAnchor(written);
	const fixed = ups(written.slice(0, written.lastIndexOf("/", first) + 1));
	return expansions.some((expansion) => {
		const read = ompPathText(expansion);
		return pathAnchor(read) !== anchor || ups(read) > fixed;
	});
}

/** Why a session that is no agent's refuses such a glob (plainEscapingGlob). */
const GROUP_REACHES = (tool: string, path: string) =>
	`${tool} path "${path}": a brace or parenthesis group holding "/", "..", "~" or "$", one left open, one whose alternatives move the glob's folder, or ".." after a wildcard may reach past the glob's folder, which OMP paths may not do here.`;

const SENSITIVE_FILE = (path: string) => `${path} is a sensitive file (keys, credentials or Orrery's private data).`;
const OTHER_VIEW = (path: string) => `${path} is another agent's memory view.`;

/** Which view files a command or path may name (GuardOptions.foreignViews): the session's own, as given and real. */
const viewsOf = (options: PathGuardOptions, home: string) =>
	viewRules({ ...options, home }, options.ownView === undefined ? [] : [options.ownView, realTarget(options.ownView)]);

/** pi's searches that list names only (ls, and find, which runs fd): no file's contents, so no view's. */
const LISTINGS = new Set(["ls", "find"]);

/** Why a tool call (in pi's tool names and arguments) is refused, or undefined to let it through. */
export function guardToolCall(toolName: string, input: Readonly<Record<string, unknown>>, options: PathGuardOptions): string | undefined {
	return pathJudge(options)(toolName, input);
}

/**
 * guardToolCall for many calls under the same options (an OMP ast_edit's every file): what the options give (the
 * views, [guard] protect, the config's spellings, the credential locations, OpenCode's rule, the roots, each where it
 * really is) is worked out once, and each call is judged by the same rules.
 */
export function pathJudge(options: PathGuardOptions): Judge {
	const rules = rulesFor(options);
	return options.orreryOnly === true ? orreryJudge(options, rules) : agentJudge(options, rules);
}

/** A gate's judgment of one tool call (in pi's tool names and arguments): why it is refused, or undefined. */
type Judge = (toolName: string, input: Readonly<Record<string, unknown>>) => string | undefined;

/** Where a shell places a path a plain read writes out (guard-rules.ts writtenOutRead): "~" and "~/…" from home. */
function shellPath(raw: string, cwd: string, home: string = homedir()): string {
	if (raw === "~") return home;
	return raw.startsWith("~/") ? join(home, raw.slice(2)) : resolve(cwd, raw);
}

/**
 * The judgment of a plain shell read's paths (guard-call.ts CallOptions.judgeShellRead), by the gate's own judge
 * (`make`, under the call's `rules`) with each path placed as the shell places it (shellPath), not as a file tool
 * would: each a read (ls: a listing), links followed. A path in Grok's session records, as written, placed or where it
 * really is, is refused by the records rule (`records`) whatever the read rules say: no agent reads them, and a session
 * that is no agent's names them in no shell text.
 */
function shellReads(options: PathGuardOptions, rules: PathRules, make: (options: PathGuardOptions, rules: PathRules) => Judge, records: string): (read: SkillShellRead) => string | undefined {
	let judge: Judge | undefined;
	return (read) => {
		judge ??= make({ ...options, resolvePath: shellPath }, rules);
		for (const path of new Set(read.paths)) {
			const placed = shellPath(path, options.cwd, rules.home);
			if ([path, placed, realTarget(placed)].some((form) => grokRecordsPath(form, rules.transcripts))) return records;
			const reason = judge(read.program === "ls" ? "ls" : "read", { path });
			if (reason !== undefined) return reason;
		}
		return undefined;
	};
}

/** pathJudge in an agent's session, under `rules` (rulesFor). */
function agentJudge(options: PathGuardOptions, rules: PathRules): Judge {
	const { home, views, protect, config, openCode, grok, transcripts, credentials, foreign, realData, data, setUp, roots } = rules;
	const fold = (path: string) => path.toLowerCase();
	const judgeShellRead = shellReads(options, rules, agentJudge, TRANSCRIPT_COMMAND);
	const antigravity = agyRule(home);
	return (toolName, input) => {
		const search = SEARCHES.has(toolName);
		// The arguments that name files: grep's glob and find's pattern (a file-name glob). grep's pattern is the text it
		// searches for, so code that mentions auth.json can still be searched. A glob opens no view file: a path does.
		const nameKey = toolName === "grep" ? "glob" : toolName === "find" ? "pattern" : undefined;
		const names = nameKey === undefined ? undefined : input[nameKey];
		if (typeof names === "string" && (sensitive(names, views.path()) || secretText(names, protect))) return `${toolName} ${nameKey} "${names}" names sensitive files (keys, credentials or Orrery's private data).`;
		const namedEntry = typeof names === "string" ? textProtected(names, protect) : undefined;
		if (namedEntry !== undefined) return `${toolName} ${nameKey} "${names}" names ${namedEntry}, ${PROTECTED_BY}.`;
		const given = typeof input.path === "string" && input.path !== "" ? input.path : undefined;
		const raw = given ?? (search ? "." : undefined);
		if (raw === undefined) return checkToolCall({ name: toolName, arguments: input }, { ...options, openCode, grok, antigravity, transcripts, judgeShellRead }, views, config, protect);
		// All three forms: what the model wrote, where the tool resolves it, and where it really lands.
		const resolved = (options.resolvePath ?? piToolPath)(raw, options.cwd, home);
		const named = views.path(resolved);
		if (sensitive(raw, named) || sensitive(resolved, named) || secretPath(raw, protect)) return SENSITIVE_FILE(raw);
		const target = realTarget(resolved);
		if (sensitive(target, views.path(target))) return SENSITIVE_FILE(raw);
		// Orrery's config is read, never written: an agent's view and these rules come from it.
		const writes = toolName === "write" || toolName === "edit";
		const isConfig = (path: string) => orreryConfigNamed(path) || config.includes(path.toLowerCase());
		if (writes && (isConfig(resolved) || isConfig(target))) return CONFIG_READ_ONLY(raw);
		// So is Orrery's installed program (app/): the hooks and extensions every agent runs are in it.
		if (writes && (orreryAppNamed(resolved) || orreryAppNamed(target))) return APP_READ_ONLY(raw);
		// And OpenCode's config and code, which OpenCode loads and runs (guard-rules.ts openCodeLoads).
		if (writes && (openCodeLoads(resolved, openCode) || openCodeLoads(target, openCode))) return OPENCODE_READ_ONLY(raw);
		// And Grok's folder but its open parts: its hooks, settings, plugins, agents and records among it (guard-rules.ts
		// grokRule).
		if (writes && (grokLoads(resolved, grok) || grokLoads(target, grok))) return GROK_READ_ONLY(raw);
		// And Antigravity's records and the settings that load its hooks and servers (src/antigravity/guard-rules.ts).
		if (writes && (agyKeeps(resolved, antigravity) || agyKeeps(target, antigravity))) return AGY_READ_ONLY(raw);
		// A skill OpenCode loads may be written, but not given front matter it runs as code (guard-rules.ts).
		const skills = writes && (openCodeSkillPath(resolved) || openCodeSkillPath(target));
		const skill = skills ? openCodeSkillRefusal(resolved, target, newTextIn(toolName, input), readSmall(target)) : undefined;
		if (skill !== undefined) return skill;
		const where = fold(target);
		if (credentials.some((location) => within(where, location))) return SENSITIVE_FILE(raw);
		// Another agent's view file, as given and where it really is: no tool reads or writes it, by any spelling or link.
		if (foreign.some((view) => within(where, fold(view)))) return OTHER_VIEW(raw);
		// Orrery's home, judged on its real path (inOrreryHome).
		if (realData !== undefined && inOrreryHome(where, realData) && !(search && where === data)) return SENSITIVE_FILE(raw);
		if (writes && realData !== undefined && where === fold(join(realData, "config.toml"))) return CONFIG_READ_ONLY(raw);
		if (writes && realData !== undefined && within(where, fold(join(realData, "app")))) return APP_READ_ONLY(raw);
		// [guard] protect: a path inside a path entry, or with a part a name entry names, in any of its three forms.
		if ([raw, resolved, target].some((path) => pathProtected(path, protect) !== undefined)) return PROTECTED_FILE(raw);
		// A search reads everything under its root, hidden files too, whatever its glob: judge the root, not the glob's
		// spelling. Home and above hold the credentials; /proc holds every process's environment.
		if (search && (credentials.some((location) => within(location, where)) || (data !== undefined && within(data, where)) || within(where, "/proc"))) {
			return `${toolName} on ${target} would search credential files (~/.ssh, ~/.pi and the like, or /proc); search a narrower folder.`;
		}
		// So does a root that holds a path entry, as written or where it really is. A name entry is not judged here: which
		// folders hold one is not known without listing them.
		const held = search ? protect.paths.find((entry) => [entry.path, entry.real].some((at) => within(foldName(at), foldName(target)))) : undefined;
		if (held !== undefined) return `${toolName} on ${target} would search ${held.entry}, ${PROTECTED_BY}; search a narrower folder.`;
		// A content search whose root holds another agent's view file: one that is there, or whose agent is set up the file
		// way (it is written soon). An agent that never uses Claude Code's file mode has none to keep a folder's searches
		// from, and a listing reads names only.
		if (search && !LISTINGS.has(toolName) && foreign.some((view) => within(fold(view), where) && (setUp.has(fold(view)) || present(view)))) {
			return `${toolName} on ${target} would search another agent's memory view; search a narrower folder.`;
		}
		// The rest, on the real path: the roots, and a command the call may carry beside its path (bash with an extra path
		// key), judged with every rule its own call would get, [guard] protect included; then a write into the tools'
		// session records where the tool resolves it (the real path is judged there).
		const rest = checkToolCall({ name: toolName, arguments: { ...input, path: target } }, { ...roots, judgeShellRead }, views, config, protect);
		const verdict = rest ?? (writes && transcriptPath(resolved, transcripts) ? TRANSCRIPT_READ_ONLY(raw) : undefined);
		// A write let through in the agent's own session goes on the turn's receipt (src/agent/receipts.ts).
		if (verdict === undefined && writes && options.notes !== undefined) noteWrite(options.notes, target);
		return verdict;
	};
}

/**
 * pathJudge in a session that is no agent's (GuardOptions.orreryOnly): Orrery's own rules, in pathJudge's order. Orrery's
 * home by its .orrery name (in a path, a search's names) and by where it really is, Orrery's credentials file (the
 * caller's `credentials`), a search whose root holds either, every agent's memory view (`foreignViews`: the session is
 * no agent's, so each is another's) and a content search whose root holds one, the config, installed program and where
 * agents' sessions load code from (orreryEntries, and Grok's folder but its open parts, Orrery's Grok hooks and config
 * entries among it) written by no tool, and the session records written by no tool; then
 * checkToolCall's own rules for the command a call may carry. No folder confinement, home secrets, .env or other
 * built-in names, [guard] protect, OpenCode or skills.
 */
function orreryJudge(options: PathGuardOptions, rules: PathRules): Judge {
	const { home, views, protect, config, shellNamed, openCode, grok, transcripts, credentials, foreign, realData, data, setUp, roots, programs, entries } = rules;
	const fold = (path: string) => path.toLowerCase();
	const judgeShellRead = shellReads(options, rules, orreryJudge, TRANSCRIPT_COMMAND_PLAIN);
	const antigravity = agyRule(home);
	return (toolName, input) => {
		const search = SEARCHES.has(toolName);
		const nameKey = toolName === "grep" ? "glob" : toolName === "find" ? "pattern" : undefined;
		const names = nameKey === undefined ? undefined : input[nameKey];
		if (typeof names === "string" && sensitive(names, views.path(), true)) return `${toolName} ${nameKey} "${names}" names sensitive files (keys, credentials or Orrery's private data).`;
		const given = typeof input.path === "string" && input.path !== "" ? input.path : undefined;
		const raw = given ?? (search ? "." : undefined);
		if (raw === undefined) return checkToolCall({ name: toolName, arguments: input }, { ...options, openCode, grok, antigravity, transcripts, judgeShellRead }, views, shellNamed, protect);
		const resolved = (options.resolvePath ?? piToolPath)(raw, options.cwd, home);
		const named = views.path(resolved);
		if (sensitive(raw, named, true) || sensitive(resolved, named, true)) return SENSITIVE_FILE(raw);
		const target = realTarget(resolved);
		if (sensitive(target, views.path(target), true)) return SENSITIVE_FILE(raw);
		const writes = toolName === "write" || toolName === "edit";
		const isConfig = (path: string) => orreryConfigNamed(path) || config.includes(path.toLowerCase());
		if (writes && (isConfig(resolved) || isConfig(target))) return CONFIG_READ_ONLY_PLAIN(raw);
		if (writes && (orreryAppNamed(resolved) || orreryAppNamed(target))) return APP_READ_ONLY_PLAIN(raw);
		if (writes && (grokLoads(resolved, grok) || grokLoads(target, grok))) return GROK_READ_ONLY_PLAIN(raw);
		if (writes && (agyKeeps(resolved, antigravity) || agyKeeps(target, antigravity))) return AGY_READ_ONLY_PLAIN(raw);
		const where = fold(target);
		if (credentials.some((location) => within(where, location))) return SENSITIVE_FILE(raw);
		// An agent's view file, as given and where it really is: no tool reads or writes it, by any spelling or link.
		if (foreign.some((view) => within(where, fold(view)))) return OTHER_VIEW(raw);
		if (realData !== undefined && inOrreryHome(where, realData) && !(search && where === data)) return SENSITIVE_FILE(raw);
		if (writes && realData !== undefined && where === fold(join(realData, "config.toml"))) return CONFIG_READ_ONLY_PLAIN(raw);
		// The installed program: in the data folder, or beside the config file in use (an Orrery home not named .orrery).
		if (writes && programs.some((program) => within(where, program))) return APP_READ_ONLY_PLAIN(raw);
		// Where agents' sessions load code from outside Orrery's home (orreryEntries): in one of those folders, or one of
		// the records, as given and where it really is.
		if (writes && entries.some((entry) => within(where, entry) || within(fold(resolved), entry))) return ENTRY_READ_ONLY_PLAIN(raw);
		// A search reads everything under its root, hidden files too: one at Orrery's home or above it, or holding its
		// credentials file, reads them.
		if (search && (credentials.some((location) => within(location, where)) || (data !== undefined && within(data, where)))) {
			return `${toolName} on ${target} would search Orrery's private data (its home or credentials file); search a narrower folder.`;
		}
		// A content search whose root holds an agent's view file, one that is there or whose agent is set up the file way
		// (pathJudge's rule); a listing reads names only.
		if (search && !LISTINGS.has(toolName) && foreign.some((view) => within(fold(view), where) && (setUp.has(fold(view)) || present(view)))) {
			return `${toolName} on ${target} would search another agent's memory view; search a narrower folder.`;
		}
		const rest = checkToolCall({ name: toolName, arguments: { ...input, path: target } }, { ...roots, judgeShellRead }, views, shellNamed, protect);
		const verdict = rest ?? (writes && transcriptPath(resolved, transcripts) ? TRANSCRIPT_READ_ONLY_PLAIN(raw) : undefined);
		if (verdict === undefined && writes && options.notes !== undefined) noteWrite(options.notes, target);
		return verdict;
	};
}

/** An OpenCode rule that names nothing: a session that is no agent's has no OpenCode rules (GuardOptions.orreryOnly). */
const NO_OPENCODE: OpenCodeRule = { own: [], plans: [], data: [] };

/** pathJudge's rules for `options`: the guard call's (GuardCall), once per call, else worked out now. */
function rulesFor(options: PathGuardOptions): PathRules {
	return options.call?.rules(options, () => pathRules(options)) ?? pathRules(options);
}

/**
 * OpenCode's and Grok's rules for `options`, as pathJudge has them (rulesFor): for a gate's checks beside pathJudge's
 * (src/claude/guard.ts, a tool Orrery doesn't know). In a session that is no agent's OpenCode's names nothing.
 */
export function folderRules(options: PathGuardOptions): { readonly openCode: OpenCodeRule; readonly grok: GrokRule } {
	return rulesFor(options);
}

/**
 * pathJudge's rules for `options` (PathRules), worked out now. In a session that is no agent's (GuardOptions.orreryOnly)
 * only what Orrery's own rules need: no home credentials, [guard] protect or OpenCode folders, and no own view.
 */
function pathRules(options: PathGuardOptions): PathRules {
	const agent = options.orreryOnly !== true;
	const home = options.home ?? homedir();
	const views = viewsOf(options, home);
	// [guard] protect: its path entries from this home, and where they really are.
	const protect = agent ? protection(options.protect, home, realTarget) : protection([], home);
	// The config file in use, as given and where it really is: named in no command, written by no tool.
	const config = configSpellings({ ...options, home }, options.configFile === undefined ? undefined : realTarget(options.configFile));
	// A session that is no agent's: where agents' sessions load code from outside Orrery's home (orreryEntries).
	const loaded = agent ? { folders: [], files: [] } : orreryEntries(process.env, home);
	const entryPaths = [...loaded.folders, ...loaded.files];
	// A session that is no agent's has no credential names: Orrery's credentials files are named in no command by their
	// paths, spelt as the config's are (its caller's `credentials` are Orrery's alone), and nor are those places: their
	// folders (a copy, a link or a redirect into one names no more than the folder), and the plugin's records by name.
	const spelt = (file: string) => configSpellings({ configFile: file, home }, realTarget(file));
	const shellNamed = agent ? config : [...config, ...(options.credentials ?? []).flatMap(spelt), ...entryPaths.flatMap(spelt), ...PLUGIN_RECORDS];
	const openCode = agent ? openCodeOf(options, home) : NO_OPENCODE;
	// Grok's folder but its open parts, in every session: where it is and where it really is.
	const grok = grokOf(options, home);
	// Claude Code's, Codex's and Grok's session records, where they are and where they really are.
	const transcripts = options.transcripts ?? transcriptRule(grokFolders, process.env, home, realTarget);
	// The credential locations themselves, symlinks followed (a ~/.ssh linked from a dotfiles folder, say). Compared
	// ignoring case: on a case-insensitive file system (macOS) ~/.SSH and /USERS are the same folders. A moved Grok
	// folder's login and session records too (grokCredentials).
	const fold = (path: string) => path.toLowerCase();
	const credentials = [...(agent ? [...HOME_CREDENTIALS.map((entry) => join(home, entry)), ...grokCredentials(process.env, home)] : []), ...(options.credentials ?? [])].map((path) => fold(realTarget(path)));
	const foreign = options.foreignViews.flatMap((view) => [view, realTarget(view)]);
	const realData = options.orreryData === undefined ? undefined : realTarget(options.orreryData);
	const data = realData === undefined ? undefined : fold(realData);
	const setUp = new Set((options.fileModeViews ?? []).flatMap((view) => [view, realTarget(view)]).map(fold));
	const roots = {
		folder: realRoot(options.folder),
		allowedRoots: options.allowedRoots.map(realRoot),
		cwd: realRoot(options.cwd),
		foreignViews: options.foreignViews,
		openCode,
		grok,
		transcripts,
		...(agent ? {} : { orreryOnly: true }),
	};
	// A session that is no agent's: the installed program by where it is (an agent's guard keeps it by name and by its
	// folder rule), and every place of Orrery's, for OMP's language server (guardOmpToolCall). The config file's folder
	// counts as Orrery's home only when it is the Orrery home (PathGuardOptions.orreryHome): a config anywhere else would
	// make its folder's app/ read-only to a project that has one.
	const configDir = agent || options.configFile === undefined ? undefined : realTarget(dirname(resolve(options.configFile)));
	const homeDir = agent || options.orreryHome === undefined ? undefined : realTarget(resolve(options.orreryHome));
	const configHome = configDir !== undefined && homeDir !== undefined && fold(configDir) === fold(homeDir) ? configDir : undefined;
	const programs = agent ? [] : [...(data === undefined ? [] : [join(data, "app")]), ...(configHome === undefined ? [] : [fold(realTarget(join(configHome, "app")))])];
	const entries = [...new Set(entryPaths.flatMap((path) => [fold(resolve(path)), fold(realTarget(path))]))];
	const places = agent ? [] : [...(data === undefined ? [] : [data]), ...(configHome === undefined ? [] : [fold(configHome)]), ...credentials, ...programs, ...entries];
	return { home, views, protect, config, shellNamed, openCode, grok, transcripts, credentials, foreign, realData, data, setUp, roots, programs, entries, places };
}

/** How many entries filesBelow looks at, at most. */
const BELOW_LIMIT = 50_000;

/**
 * Every file at or below `root`, node_modules and .git among them, as a tool that walks it may reach them: a link to a
 * folder is followed (its files listed by their paths through the link, each folder once by where it really is), any
 * other link listed (the rules judge it where it leads). "too many" past `limit` entries. A root that is no folder is
 * itself.
 */
function filesBelow(root: string, limit: number): string[] | "too many" {
	const files: string[] = [];
	const stack = [root];
	const visited = new Set<string>();
	let seen = 0;
	for (let dir = stack.pop(); dir !== undefined; dir = stack.pop()) {
		const real = realTarget(dir);
		if (visited.has(real)) continue;
		visited.add(real);
		let entries: Dirent[];
		try {
			entries = readdirSync(dir, { withFileTypes: true });
		} catch {
			if (dir === root) files.push(root);
			continue;
		}
		for (const entry of entries) {
			if (++seen > limit) return "too many";
			const path = join(dir, entry.name);
			if (entry.isDirectory()) stack.push(path);
			else if (entry.isSymbolicLink() && isFolder(path)) {
				files.push(path);
				stack.push(path);
			} else files.push(path);
		}
	}
	return files;
}

/** Whether a path leads to a folder (through links). */
function isFolder(path: string): boolean {
	try {
		return statSync(path).isDirectory();
	} catch {
		return false;
	}
}

/** The lsp actions that only read (OMP's lsp tool, src/lsp/types.ts): code_actions reads too unless it applies one. */
const LSP_READS = new Set(["diagnostics", "definition", "references", "hover", "symbols", "type_definition", "implementation", "status", "reload", "capabilities"]);
const LSP_EDITS = (action: string) => `lsp ${action} has the language server edit files no argument names, which Orrery's guard can't judge; nothing was run. Make the edit with edit or write.`;
const LSP_NEAR_ORRERY = (action: string) =>
	`lsp ${action} has the language server edit files no argument names, and this session's folder holds or is inside Orrery's files (its home, data, credentials or installed program) or Grok's hooks, settings and the rest of its folder but the parts its own features write; nothing was run. Make the edit with edit or write.`;

/** A file's text, for judging an edit on what it would leave (at most 1 MB); undefined when it can't be read. */
function readSmall(file: string): string | undefined {
	try {
		return statSync(file).size > 1024 * 1024 ? undefined : readFileSync(file, "utf8");
	} catch {
		return undefined;
	}
}

/** OpenCode's config and code for `options` (GuardOptions.openCode), roots reached through links counted too. */
export function openCodeOf(options: Pick<PathGuardOptions, "openCode">, home: string): OpenCodeRule {
	return options.openCode ?? openCodeRule(process.env, home, realTarget);
}

/** Grok's folder for `options` (CallOptions.grok), with folders and entries reached through links. */
export function grokOf(options: Pick<PathGuardOptions, "grok">, home: string): GrokRule {
	return options.grok ?? grokRule(process.env, home, realTarget, linksIn, entriesIn);
}

/**
 * The names of `folder`'s entries, or undefined when it can't be listed: grok/guard-rules.ts grokRule reads a bare word run
 * there by them.
 */
function entriesIn(folder: string): string[] | undefined {
	try {
		return readdirSync(folder);
	} catch {
		return undefined;
	}
}

/** The names of `folder`'s entries that are links (none when it can't be listed): grok/guard-rules.ts grokRule follows them. */
function linksIn(folder: string): string[] {
	try {
		return readdirSync(folder, { withFileTypes: true })
			.filter((entry) => entry.isSymbolicLink())
			.map((entry) => entry.name);
	} catch {
		return [];
	}
}

/** OMP's searches: each takes files, folders or globs in `path` and reads what is under them. */
const OMP_SEARCHES = new Set(["grep", "glob", "ast_grep", "find"]);

/** The first refusal among `paths`, each judged on its own. */
function firstRefusal(paths: readonly string[], judge: (path: string) => string | undefined): string | undefined {
	for (const path of paths) {
		const reason = judge(path);
		if (reason !== undefined) return reason;
	}
	return undefined;
}

/** The non-empty strings in a list argument. */
const strings = (value: unknown): string[] => (Array.isArray(value) ? value.filter((item): item is string => typeof item === "string" && item !== "") : []);

/** Why an edit whose text has a directive-looking line the guard cannot read is refused. */
const EDIT_UNREADABLE = "Orrery could not read every target of this edit; use a plain edit with explicit paths.";

/**
 * guardToolCall for OMP's tools (spec 2026-10-10-omp-design §2 Guard), with the same rules and every path resolved as
 * OMP's tools resolve it (ompToolPath). eval runs code like bash. write and edit may name a `[path#TAG]` header; edit
 * may name several files in `paths`, moves (`MV`, apply_patch's `*** Move to:`, patch mode's `rename`) and patch
 * targets in its text, which is checked whole like a command; a directive-looking line it cannot read refuses the edit,
 * and each edit target is judged in every reading OMP may write to (editForms: header unwrapped, hashline noise
 * stripped).
 * A file:// URL Node cannot read is refused. read and write are judged with any `:`/`?` selector peeled too. ast_edit
 * rewrites files, folders or globs; searches and read take several paths in one string. Each path is judged on its own
 * and the first refusal wins (fix round 3 ruling: where OMP's own parsers may read more, fail closed). A search path or
 * ast_edit target may name the session's own view from "~/" as well as by its absolute path (OMP expands "~" in its
 * own process); shell text, eval code and an edit's text may not (ViewRules). Every tool that writes reaches the write
 * rules as a write: a write with a [path#TAG] header or a selector writes part of a file (what it then starts with is
 * unseen to the skills rule); an ast_edit folder or glob has every file below its base (node_modules and .git too)
 * judged as a write by every rule, and past 50,000 entries is refused; lsp's rename_file moves a file (both ends
 * writes), its reading actions pass, and every other action (a symbol rename, an applied code action, a raw request,
 * one Orrery doesn't know) is refused, since the language server's edits name no file.
 */
export function guardOmpToolCall(toolName: string, input: Readonly<Record<string, unknown>>, options: PathGuardOptions): string | undefined {
	const omp: PathGuardOptions = { ...options, resolvePath: ompToolPath };
	if (toolName === "eval") return guardToolCall("bash", { command: typeof input.code === "string" ? input.code : "" }, omp);
	// A session that is no agent's: Orrery's own rules (GuardOptions.orreryOnly).
	const only = omp.orreryOnly === true;
	// Names in a search path or an ast_edit target are read like a command's words, "~/" from the guard's home included
	// (named); an edit's text is read as a command's (inText).
	const home = omp.home ?? homedir();
	const rules = viewsOf(omp, home);
	const named = rules.tool;
	const inText = rules.command;
	const protect = only ? protection([], home) : protection(omp.protect, home, realTarget);
	const judge = (tool: string, args: Readonly<Record<string, unknown>>) =>
		typeof args.path === "string" && unreadableFileUrl(args.path) ? `${args.path}: Orrery cannot read this file:// URL; use a plain path.` : guardToolCall(tool, args, omp);
	// A write target: as written, and the path inside a [path#TAG] header; with `selectors`, each also cut before a ":" or
	// "?". An edit target: every reading of it OMP's edit modes may write to (editForms), each also as OMP's native
	// resolver reads a "~//abs" form (nativeTildeRest).
	const target = (tool: string, path: string, rest: Readonly<Record<string, unknown>> = {}, selectors = false) => {
		const forms = tool === "edit" ? editForms(path).flatMap((form) => [form, nativeTildeRest(form) ?? form]) : [path, headerPath(path)];
		return firstRefusal([...new Set(selectors ? forms.flatMap((form) => [form, ...selectorPrefixes(form)]) : forms)], (form) => judge(tool, { ...rest, path: form }));
	};
	// A glob in a search or ast_edit: one that reaches past its base folder is refused; else its base folder is judged,
	// and the path itself too, since OMP takes an existing literal path over the glob (tools/path-utils.ts:893-901).
	// `tool`: how pi's guard judges it (grep reads contents, find lists names, edit writes).
	// In a session that is no agent's an ordinary group passes (plainEscapingGlob); each piece is read for what its own
	// groups hold, the path as written for its balance too (groupsOpen, before it is split).
	const base = (path: string) => (only ? globBase(path, PLAIN_WILDCARDS) : globBase(path));
	const glob = (tool: "grep" | "find" | "edit", part: string) => {
		const path = part.replace(/\\/g, "/"); // OMP reads either slash in these (tools/path-utils.ts:559)
		if (only ? plainEscapingGlob(path, false) : escapingGlob(path)) return only ? GROUP_REACHES(toolName, part) : `${toolName} path "${part}": brace or parent patterns are not allowed in OMP paths.`;
		if (sensitive(part, named, only) || sensitive(path, named, only) || (!only && (secretText(part, protect) || secretText(path, protect)))) return tool === "edit" ? SENSITIVE_FILE(part) : `${toolName} path "${part}" names sensitive files (keys, credentials or Orrery's private data).`;
		const entry = only ? undefined : (textProtected(part, protect) ?? textProtected(path, protect));
		if (entry !== undefined) return tool === "edit" ? PROTECTED_FILE(part) : `${toolName} path "${part}" names ${entry}, ${PROTECTED_BY}.`;
		return firstRefusal([...new Set([base(path), path, part])], (form) => judge(tool, { path: form }));
	};
	/** A session that is no agent's: the first of the paths as written whose groups are unbalanced or reach out. */
	const groupsOpen = (paths: readonly string[]) => (only ? paths.find((path) => plainEscapingGlob(path.replace(/\\/g, "/"), true)) : undefined);
	if (toolName === "edit") {
		const text = [input.input, input._input].filter((value): value is string => typeof value === "string").join("\n");
		// Like a bash command: an edit whose text names a credential file, or a [guard] protect path entry, is refused, its
		// content included. Not .env or a protect name entry, which a .gitignore line or code that loads it names as text
		// (spec 2026-10-15-guard-protect): the edit's targets are judged as paths below, by those rules too.
		const refusal = editTextRefusal(text, inText, protect, only);
		if (refusal !== undefined) return refusal;
		const read = readEditText(text);
		if (read.unreadable) return EDIT_UNREADABLE;
		const renames = Array.isArray(input.edits) ? strings(input.edits.map((entry: unknown) => (entry as { rename?: unknown } | null)?.rename)) : [];
		// What an OMP edit leaves in a file is not worked out here: a skill it edits is one whose text the guard can't see
		// (guard-rules.ts openCodeSkillRefusal).
		// OMP's own path and paths (its reading of the text) count as much as the guard's.
		const reason = firstRefusal([...strings(input.paths), ...strings([input._path]), ...read.forms, ...renames], (path) => target("edit", path));
		if (reason !== undefined || typeof input.path !== "string" || input.path === "") return reason;
		return target("edit", input.path, input);
	}
	if (toolName === "write" && typeof input.path === "string" && input.path !== "") {
		// A [path#TAG] header or a ":"/"?" selector writes part of a file: what the file then starts with is unseen.
		const partial = headerPath(input.path) !== input.path || selectorPrefixes(input.path).length > 0;
		return target("write", input.path, partial ? { ...input, [NEW_TEXT]: undefined } : input, true);
	}
	// lsp, by its action, as OMP's lsp tool reads it (its exact names, src/lsp/tool.ts): renaming a file moves it, and a
	// folder moves with every file in it (OMP's lsp renames each); both ends are writes of what the guard can't see, under
	// every rule, placed as OMP places them (resolveToCwd, which ompToolPath mirrors). The actions that only read pass as
	// before; a symbol rename, an applied code action, a raw request and any action Orrery doesn't know have the language
	// server edit files no argument names, and are refused.
	if (toolName === "lsp") {
		const action = input.action;
		if (action === "rename_file") {
			const [from, to] = [input.file, input.new_name];
			if (typeof from !== "string" || typeof to !== "string" || from === "" || to === "") return undefined;
			const ends = firstRefusal([from, to], (path) => target("edit", path, { [NEW_TEXT]: undefined }));
			if (ends !== undefined) return ends;
			const source = ompToolPath(from, omp.cwd, home);
			const destination = ompToolPath(to, omp.cwd, home);
			const files = filesBelow(source, omp.astEditLimit ?? BELOW_LIMIT);
			if (files === "too many") return `lsp rename_file moves more files than Orrery's guard can look through; move a narrower folder.`;
			const each = pathJudge(omp);
			return firstRefusal(files, (file) => each("edit", { path: file, [NEW_TEXT]: undefined }) ?? each("edit", { path: join(destination, relative(source, file)), [NEW_TEXT]: undefined }));
		}
		const reads = typeof action === "string" && (LSP_READS.has(action) || (action === "code_actions" && (input.apply === undefined || input.apply === false)));
		const name = typeof action === "string" ? action : "request";
		if (reads) return judge(toolName, input);
		if (!only) return LSP_EDITS(name);
		// In a session that is no agent's the language server's edits pass: they edit the project it has open, and such a
		// session gets no new refusal on its own files.
		// The file the action names is judged as an edit, as a path tool's target is; and neither the session's folder (its
		// cwd, which follows OMP's moves) nor where that file really is may hold, or be inside, a place of Orrery's or Grok's
		// folder but its open parts: then the project may be Orrery's own files.
		const file = typeof input.file === "string" && input.file !== "" ? input.file : undefined;
		const edited = file === undefined ? undefined : target("edit", file, { [NEW_TEXT]: undefined });
		if (edited !== undefined) return edited;
		const { places, grok } = rulesFor(omp);
		const near = (path: string) => {
			const at = realTarget(resolve(path)).toLowerCase();
			return /(^|\/)\.orrery(\/|$)/.test(at) || places.some((place) => within(at, place) || within(place, at)) || grokNear(at, grok);
		};
		return near(omp.cwd) || (file !== undefined && near(ompToolPath(file, omp.cwd, home))) ? LSP_NEAR_ORRERY(name) : judge(toolName, input);
	}
	// ast_edit rewrites what its patterns match, in files its globs reach: a skill among them is one whose text the guard
	// can't see (guard-rules.ts openCodeSkillRefusal).
	if (toolName === "ast_edit") {
		const given = strings(input.paths);
		const open = groupsOpen(given);
		if (open !== undefined) return GROUP_REACHES(toolName, open);
		// In a session that is no agent's a negation only narrows what the other paths reach: it is judged as the paths it
		// names, walked too, which judges more files than the edit can touch, never fewer.
		const parts = given.flatMap(pathParts).map((part) => (only && part.startsWith("!") ? part.slice(1) : part));
		const named = firstRefusal(parts, (part) => glob("edit", part));
		if (named !== undefined) return named;
		// Glob forms the guard doesn't expand itself (a negation, extended globs): an agent's are refused rather than read
		// loosely. In a session that is no agent's those that pass plainEscapingGlob stay within their base folder.
		const unread = only ? undefined : parts.find((part) => /^!/.test(part) || (/[*?[]/.test(part) && /[()|+@]/.test(part)));
		if (unread !== undefined) return `ast_edit path "${unread}": Orrery's guard can't tell which files this pattern reaches; give plain paths or simple globs.`;
		// A folder or a glob rewrites files below its base: every one of them is judged as a write, by every rule.
		const each = pathJudge(omp);
		for (const part of parts) {
			const files = filesBelow(ompToolPath(base(part.replace(/\\/g, "/")), omp.cwd, home), omp.astEditLimit ?? BELOW_LIMIT);
			if (files === "too many") return `ast_edit ${part} reaches more files than Orrery's guard can look through; give a narrower path.`;
			const reason = firstRefusal(files, (file) => each("edit", { path: file, [NEW_TEXT]: undefined }));
			if (reason !== undefined) return reason;
		}
		return undefined;
	}
	const raw = typeof input.path === "string" && input.path.trim() !== "" ? input.path : undefined;
	// Judged as pi's grep is: a root at home or above, or holding credentials, is refused. glob lists names only, so it is
	// judged as pi's find (a listing); grep, ast_grep and find (which takes grep_keywords) read contents.
	if (OMP_SEARCHES.has(toolName)) {
		const open = groupsOpen([raw ?? "."]);
		if (open !== undefined) return GROUP_REACHES(toolName, open);
		return firstRefusal(pathParts(raw ?? "."), (part) => glob(toolName === "glob" ? "find" : "grep", part));
	}
	if (toolName === "read" && raw !== undefined) {
		const parts = pathParts(raw).flatMap((part) => [part, ...selectorPrefixes(part)]);
		return firstRefusal([...new Set(parts)], (part) => judge("read", { ...input, path: part }));
	}
	// OMP's bash runs in its cwd argument (and moves a leading "cd dir &&" there itself), so its command reads that folder:
	// the folder is judged as a read of it, resolved as OMP resolves paths, links followed. A relative name in the command
	// is then not seen, as after a cd (a known limit). pi's bash and eval take no cwd.
	if (toolName === "bash" && typeof input.cwd === "string" && input.cwd.trim() !== "") {
		const reason = judge("read", { path: input.cwd });
		if (reason !== undefined) return reason;
	}
	return judge(toolName, input);
}
