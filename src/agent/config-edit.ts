/**
 * Edits config.toml as text (spec 2026-10-08-orrery-tui-design §4.4): one agent key, one new agent block, or one agent
 * archived (its block moved to comments at the end). Every other line stays byte for byte, comments and blank lines
 * included. Each edit is checked before it is returned: the text must parse, and the parsed config must differ from
 * the old one by exactly the change.
 */

import { randomBytes } from "node:crypto";
import { accessSync, type BigIntStats, closeSync, constants, existsSync, fchmodSync, fstatSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { parse } from "smol-toml";
import {
	type AgentGuardMode,
	type AgentLauncher,
	type AgentTool,
	agentNameProblem,
	ConfigError,
	type ConfigFile,
	configAbsent,
	type FileId,
	fileStamp,
	type HarnessConfig,
	parseConfig,
	type ThinkingLevel,
	toolProblem,
	unchangedConfig,
	userConfigPath,
} from "./config.ts";

/** The agent keys the TUI and `orrery agent set` may change. */
export const EDITABLE_KEYS = ["remote", "launcher", "ori_model", "tool", "folder", "view_bytes", "compactor_context_bytes", "compactor_jobs", "compact_at", "compactor_model", "compactor_thinking", "reads", "guard", "tool_args"] as const;
export type EditableKey = (typeof EDITABLE_KEYS)[number];
export type ConfigValue = string | number | readonly string[];

export interface NewAgent {
	readonly name: string;
	/** The agent's default folder; absent: it opens wherever it is opened. */
	readonly folder?: string;
	readonly tool?: AgentTool;
	readonly remote?: string;
	readonly launcher?: AgentLauncher;
	readonly compactorModel: string;
	readonly compactorThinking: ThinkingLevel;
	readonly viewBytes?: number;
	readonly nodeBytes?: number;
	readonly contextBytes?: number;
	readonly compactorJobs?: number;
	readonly compactAt?: number;
	readonly reads?: readonly string[];
	readonly guard?: AgentGuardMode;
	readonly toolArgs?: readonly string[];
}

const NAME = /^[A-Za-z][A-Za-z0-9_-]{0,31}$/;
type Table = Record<string, unknown>;

function tomlValue(value: ConfigValue): string {
	if (Array.isArray(value)) return `[${value.map((item) => JSON.stringify(item)).join(", ")}]`;
	if (typeof value === "number") {
		if (!Number.isInteger(value) || value < 1) throw new ConfigError("a number setting must be a positive whole number");
		return String(value);
	}
	// JSON's string escapes (\" \\ \n \t \uXXXX) are all valid in a TOML basic string.
	return JSON.stringify(value);
}

/** The agent an `[agents.Name]` header line names, or undefined. */
function agentHeader(line: string): string | undefined {
	const m = /^\s*\[\s*agents\s*\.\s*(?:"([^"]+)"|([A-Za-z0-9_-]+))\s*\]\s*(?:#.*)?\r?$/.exec(line);
	return m === null ? undefined : (m[1] ?? m[2]);
}

/** Splits what follows `key = ` into the value and the rest of the line (spaces and a comment). */
function splitValue(rest: string): { value: string; tail: string } {
	let end: number;
	if (rest.startsWith('"')) {
		end = 1;
		while (end < rest.length && rest[end] !== '"') end += rest[end] === "\\" ? 2 : 1;
		end = Math.min(end + 1, rest.length);
	} else if (rest.startsWith("'")) {
		const close = rest.indexOf("'", 1);
		end = close === -1 ? rest.length : close + 1;
	} else {
		end = (/^[^\s#]*/.exec(rest)?.[0] ?? "").length;
	}
	return { value: rest.slice(0, end), tail: rest.slice(end) };
}

/** Sorts object keys at every depth, so two parsed configs compare by content (Grok's too: src/grok/install.ts). */
export function canonical(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(canonical);
	if (typeof value === "object" && value !== null) {
		return Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonical((value as Table)[key])]));
	}
	return value;
}

/** Whether `text` is valid TOML (whatever orrery thinks of its values). */
function tomlParses(text: string): boolean {
	try {
		parse(text);
		return true;
	} catch {
		return false;
	}
}

/** The parsed config without an empty `agents` table, so a config whose last agent was archived compares equal. */
function withoutEmptyAgents(config: Table): Table {
	const out = { ...config };
	for (const key of ["agents", "remotes"]) {
		const value = out[key];
		if (typeof value === "object" && value !== null && Object.keys(value).length === 0) delete out[key];
	}
	return out;
}

/**
 * Returns `next` once it parses and differs from `old` by exactly `agents[agent] = table` (or, when `table` gives
 * undefined, by the agent taken out); throws otherwise. When the old text is valid TOML and the new one is not, orrery
 * put the line in the wrong place (inside a multi-line value): that is said as orrery's failure, never as a fault in the
 * user's file. A tool this version doesn't know (a newer Orrery's, AgentConfig.unknownTool) is read, but never written:
 * an edit of another key keeps the agent's, and one that would bring one in is refused.
 */
function checked(old: string, next: string, configDir: string, agent: string, table: (before: Table | undefined) => Table | undefined, group = "agents"): string {
	if (!tomlParses(old)) parseConfig(old, configDir); // throws: the file itself is not valid TOML
	if (!tomlParses(next)) throw new ConfigError("Orrery couldn't place this change safely; the config is unchanged — edit it by hand.");
	const want = parse(old) as Table;
	const agents = { ...((want[group] as Table | undefined) ?? {}) };
	const before = agents[agent] as Table | undefined;
	const after = table(before);
	if (after === undefined) delete agents[agent];
	else agents[agent] = after;
	want[group] = agents;
	if (JSON.stringify(canonical(withoutEmptyAgents(parse(next) as Table))) !== JSON.stringify(canonical(withoutEmptyAgents(want)))) {
		throw new ConfigError("That edit would change more than intended; the config is left as it was.");
	}
	const parsed = parseConfig(next, configDir); // throws a ConfigError naming a value Orrery refuses
	const unknown = group === "agents" ? parsed.agents.get(agent)?.unknownTool : undefined;
	if (unknown !== undefined && before?.tool !== unknown) throw new ConfigError(toolProblem(`agents.${agent}`));
	return next;
}

/** The end of a one-line array at the start of `rest` (strings may hold a `]`), or -1 when the line does not close it. */
function arrayEnd(rest: string): number {
	let quoted = false;
	for (let i = 1; i < rest.length; i++) {
		if (quoted) {
			if (rest[i] === "\\") i++;
			else if (rest[i] === '"') quoted = false;
		} else if (rest[i] === '"') quoted = true;
		else if (rest[i] === "]") return i + 1;
	}
	return -1;
}

/**
 * The agents a `--reads` value names: "all" is every agent (["*"]), "none" is no other agent ([]), else a comma list of
 * agent names, spelled as the config spells them. An agent always reads itself, so its own name is refused.
 */
export function parseReads(value: string, config: HarnessConfig, self: string): readonly string[] {
	const text = value.trim();
	if (/^(all|\*)$/i.test(text)) return ["*"];
	if (/^none$/i.test(text)) return [];
	const known = [...config.agents.keys()];
	const out: string[] = [];
	const unknown: string[] = [];
	for (const item of text.split(",").map((part) => part.trim()).filter(Boolean)) {
		if (item.toLowerCase() === self.toLowerCase()) throw new ConfigError("an agent always reads itself");
		const name = known.find((other) => other.toLowerCase() === item.toLowerCase());
		if (name === undefined) unknown.push(item);
		else if (!out.includes(name)) out.push(name);
	}
	if (unknown.length > 0) throw new ConfigError(`Unknown ${unknown.length === 1 ? "agent" : "agents"}: ${unknown.join(", ")}. Known agents: ${known.join(", ") || "none"}.`);
	if (out.length === 0) throw new ConfigError("reads takes all, none, or agent names separated by commas.");
	return out;
}

/** Sets one key of one agent: replaces its value (keeping the comment after it) or adds the line after the block's last key. */
/**
 * Splits a command-line flags string into arguments for `tool_args`: whitespace-separated tokens, supporting single and
 * double quotes (and backslash escapes inside double quotes). Empty text or "none" returns [].
 */
export function parseToolArgs(value: string): readonly string[] {
	const trimmed = value.trim();
	if (trimmed === "" || /^none$/i.test(trimmed)) return [];
	const out: string[] = [];
	let current = "";
	let token = false;
	let quote: "'" | '"' | undefined;
	for (let i = 0; i < trimmed.length; i++) {
		const ch = trimmed[i] as string;
		if (quote === "'") {
			if (ch === "'") quote = undefined;
			else current += ch;
			continue;
		}
		if (quote === '"') {
			if (ch === '"') quote = undefined;
			else if (ch === "\\" && i + 1 < trimmed.length) {
				i++;
				current += trimmed[i] as string;
			} else current += ch;
			continue;
		}
		if (/\s/.test(ch)) {
			if (token) {
				out.push(current);
				current = "";
				token = false;
			}
			continue;
		}
		token = true;
		if (ch === "'" || ch === '"') quote = ch;
		else if (ch === "\\" && i + 1 < trimmed.length) {
			i++;
			current += trimmed[i] as string;
		} else current += ch;
	}
	if (quote !== undefined) throw new ConfigError("tool_args has an unclosed quote.");
	if (token) out.push(current);
	if (out.some((arg) => arg === "" || /\p{Cc}/u.test(arg))) throw new ConfigError("tool_args must contain non-empty strings with no control characters.");
	return out;
}

/** Formats `tool_args` back into a single editable line, quoting any token that holds spaces or quotes. */
export function formatToolArgs(args: readonly string[] | undefined): string {
	if (args === undefined || args.length === 0) return "";
	return args.map((arg) => (/[\s"'\\]/.test(arg) ? JSON.stringify(arg) : arg)).join(" ");
}

export function setAgentKey(text: string, configDir: string, agent: string, key: EditableKey, value: ConfigValue): string {
	const cr = text.includes("\r\n") ? "\r" : "";
	// Edit as if the file ended with a newline; take it off again at the end when it did not.
	const noFinal = text !== "" && !text.endsWith("\n");
	const lines = (noFinal ? `${text}${cr}\n` : text).split("\n");
	const finish = (next: string) => (noFinal ? next.slice(0, -(cr.length + 1)) : next);
	const start = lines.findIndex((line) => agentHeader(line) === agent);
	if (start === -1) throw new ConfigError(`No agent named ${agent} in the config.`);
	let end = start + 1;
	while (end < lines.length && !/^\s*\[/.test(lines[end])) end++;
	const clear =
		(value === "" && (key === "launcher" || key === "ori_model" || key === "remote" || key === "folder")) ||
		((key === "reads" || key === "tool_args") && Array.isArray(value) && value.length === 0) ||
		(key === "guard" && value === "on");
	const written = tomlValue(value);
	const keyLine = new RegExp(`^(\\s*)${key}(\\s*=\\s*)(.*)$`);
	const change = (before: Table | undefined) => {
		const next = { ...before, [key]: value };
		if (clear) delete next[key];
		return next;
	};
	let lastKey = start;
	for (let i = start + 1; i < end; i++) {
		const bare = lines[i].replace(/\r$/, "");
		if (/^\s*[A-Za-z0-9_"'-]+\s*=/.test(bare)) lastKey = i;
		const m = keyLine.exec(bare);
		if (m === null) continue;
		const array = (key === "reads" || key === "tool_args") && m[3].startsWith("[") ? arrayEnd(m[3]) : -1;
		if (array === -1 && /^("""|'''|\[|\{)/.test(m[3])) throw new ConfigError(`agents.${agent}.${key} spans several lines or is not a single value; change it by hand.`);
		if (clear) {
			const comment = (array === -1 ? splitValue(m[3]).tail : m[3].slice(array)).trimStart();
			if (comment) lines[i] = `${m[1]}${comment}${cr}`;
			else lines.splice(i, 1);
			return checked(text, finish(lines.join("\n")), configDir, agent, change);
		}
		lines[i] = `${m[1]}${key}${m[2]}${written}${array === -1 ? splitValue(m[3]).tail : m[3].slice(array)}${lines[i].endsWith("\r") ? "\r" : ""}`;
		return checked(text, finish(lines.join("\n")), configDir, agent, change);
	}
	if (clear) return checked(text, text, configDir, agent, change);
	lines.splice(lastKey + 1, 0, `${key} = ${written}${cr}`);
	return checked(text, finish(lines.join("\n")), configDir, agent, change);
}

/**
 * Appends a new agent's block, after one blank line. It also writes `model` (the summary model): only `orrery run` uses
 * it, but orrery versions before the TUI require it in every agent, and one agent without it makes them refuse the config.
 */
export function addAgent(text: string, configDir: string, agent: NewAgent): string {
	const problem = agentNameProblem(agent.name);
	if (problem !== undefined) throw new ConfigError(problem);
	if (agent.folder !== undefined && !isAbsolute(agent.folder)) throw new ConfigError("The folder must be an absolute path.");
	const before = parseConfig(text, configDir);
	if ([...before.agents.keys()].some((name) => name.toLowerCase() === agent.name.toLowerCase())) throw new ConfigError(`An agent named ${agent.name} already exists.`);
	const eol = text.includes("\r\n") ? "\r\n" : "\n";
	const table = { ...(agent.folder === undefined ? {} : { folder: agent.folder }), ...(agent.tool === undefined ? {} : { tool: agent.tool }), ...(agent.launcher === "ori" ? { launcher: "ori" } : {}), model: agent.compactorModel, compactor_model: agent.compactorModel, compactor_thinking: agent.compactorThinking,
		...(agent.remote === undefined ? {} : { remote: agent.remote }),
		...(agent.viewBytes === undefined ? {} : { view_bytes: agent.viewBytes }),
		...(agent.nodeBytes === undefined ? {} : { node_bytes: agent.nodeBytes }),
		...(agent.contextBytes === undefined ? {} : { compactor_context_bytes: agent.contextBytes }),
		...(agent.compactorJobs === undefined ? {} : { compactor_jobs: agent.compactorJobs }),
		...(agent.compactAt === undefined ? {} : { compact_at: agent.compactAt }),
		...(agent.reads === undefined || agent.reads.length === 0 ? {} : { reads: agent.reads }),
		...(agent.guard === undefined || agent.guard === "on" ? {} : { guard: agent.guard }),
		...(agent.toolArgs === undefined || agent.toolArgs.length === 0 ? {} : { tool_args: agent.toolArgs }),
	};
	const block = [`[agents.${agent.name}]`, ...Object.entries(table).map(([key, value]) => `${key} = ${tomlValue(value)}`)].join(eol);
	const sep = text === "" ? "" : text.endsWith("\n") ? eol : eol + eol;
	return checked(text, `${text}${sep}${block}${eol}`, configDir, agent.name, () => table);
}

/**
 * Takes an agent out of the config and keeps its block as comments at the end, so it can come back by uncommenting; its
 * memory folder is not touched. The block runs from its `[agents.Name]` line through its last key line: comment and
 * blank lines after that stay with the next block. Refused when another agent's `reads` names it, and when the
 * commented copy would not read back as the same agent.
 */
export function archiveAgent(text: string, configDir: string, agent: string, day: string): string {
	const before = parseConfig(text, configDir);
	const archived = before.agents.get(agent);
	if (archived === undefined) throw new ConfigError(`No agent named ${agent} in the config.`);
	const reader = [...before.agents.values()].find((other) => other.name !== agent && other.reads.includes(agent));
	if (reader !== undefined) throw new ConfigError(`${reader.name} reads it; take it out of ${reader.name}'s reads first.`);
	const cr = text.includes("\r\n") ? "\r" : "";
	const eol = `${cr}\n`;
	const noFinal = text !== "" && !text.endsWith("\n");
	// Split as if the file ended with a newline: the last piece is then always "" (no line).
	const lines = (noFinal ? `${text}${eol}` : text).split("\n");
	const bare = (i: number) => lines[i].replace(/\r$/, "");
	const start = lines.findIndex((line) => agentHeader(line) === agent);
	if (start === -1) throw new ConfigError(`${agent} is not written as an [agents.${agent}] block; archive it by hand.`);
	let next = start + 1;
	while (next < lines.length && !/^\s*\[/.test(lines[next])) next++;
	let end = start;
	for (let i = start + 1; i < next; i++) if (bare(i).trim() !== "" && !bare(i).trim().startsWith("#")) end = i;
	const block = lines.slice(start, end + 1).map((_, k) => bare(start + k));
	lines.splice(start, end - start + 1);
	// A blank line before and after the block would become two: keep one.
	const blank = (i: number) => i >= 0 && i < lines.length - 1 && bare(i).trim() === "";
	if (blank(start - 1) && blank(start)) lines.splice(start, 1);
	const rest = lines.join("\n").replace(/(\r?\n[ \t]*)+$/, "");
	// The memory folder's path on one comment line, whatever characters it has.
	const memory = archived.dir.replace(/[\x00-\x1f\x7f]/g, "?");
	const commented = block.map((line) => (line === "" ? "#" : `# ${line}`));
	// Uncommented, the copy must read back as exactly this agent (a multi-line value whose last line starts with "#"
	// would otherwise be cut short, and the copy could not be brought back).
	const restored = commented.map((line) => (line === "#" ? "" : line.slice(2))).join("\n");
	const want = { agents: { [agent]: ((parse(text) as Table).agents as Table)[agent] } };
	let back: unknown;
	try {
		back = parse(restored);
	} catch {
		back = undefined;
	}
	if (back === undefined || JSON.stringify(canonical(back)) !== JSON.stringify(canonical(want))) {
		throw new ConfigError(`${agent}'s block can't be archived safely; edit the config by hand.`);
	}
	const note = [`# Archived ${day} (orrery agent archive ${agent}). Its memory is still in ${memory}. Uncomment to bring it back:`, ...commented].join(eol);
	const out = `${rest === "" ? "" : `${rest}${eol}${eol}`}${note}${noFinal ? "" : eol}`;
	return checked(text, out, configDir, agent, () => undefined);
}

/**
 * Renames an agent in the config: its `[agents.<agent>]` header names `name`, and every other agent's reads that names
 * it names `name` instead; nothing else changes (the result must read back as exactly that). `name` must be a name an
 * agent may take and no other agent's, ignoring case; a change of case alone is a rename too.
 */
export function renameAgent(text: string, configDir: string, agent: string, name: string): string {
	const before = parseConfig(text, configDir);
	const renamed = before.agents.get(agent);
	if (renamed === undefined) throw new ConfigError(`No agent named ${agent} in the config.`);
	const problem = agentNameProblem(name);
	if (problem !== undefined) throw new ConfigError(problem);
	if (name === agent) throw new ConfigError(`${agent} already has that name.`);
	const taken = [...before.agents.keys()].find((other) => other !== agent && other.toLowerCase() === name.toLowerCase());
	if (taken !== undefined) throw new ConfigError(`${taken} is already an agent; pick another name.`);
	const lines = text.split("\n");
	const headers = lines.flatMap((line, i) => (agentHeader(line) === agent ? [i] : []));
	// A sub-table of the agent's ([agents.<agent>.x]) or a second header: placed by hand.
	const deeper = new RegExp(`^\\s*\\[\\s*agents\\s*\\.\\s*(?:"${agent}"|${agent})\\s*\\.`);
	if (headers.length !== 1 || lines.some((line) => deeper.test(line))) throw new ConfigError(`${agent} is not written as one [agents.${agent}] block; rename it by hand.`);
	const at = headers[0] as number;
	lines[at] = (lines[at] as string).replace(/agents\s*\.\s*(?:"[^"]+"|[A-Za-z0-9_-]+)/, `agents.${name}`);
	let out = lines.join("\n");
	for (const other of before.agents.values()) {
		if (other.name !== agent && other.reads.includes(agent)) out = setAgentKey(out, configDir, other.name, "reads", other.reads.map((read) => (read === agent ? name : read)));
	}
	if (!tomlParses(out)) throw new ConfigError("Orrery couldn't place this change safely; the config is unchanged — edit it by hand.");
	const want = parse(text) as Table;
	const agents: Table = {};
	for (const [key, value] of Object.entries(want.agents as Table)) {
		const block = { ...(value as Table) };
		if (Array.isArray(block.reads)) block.reads = block.reads.map((read) => (read === agent ? name : read));
		agents[key === agent ? name : key] = block;
	}
	want.agents = agents;
	if (JSON.stringify(canonical(withoutEmptyAgents(parse(out) as Table))) !== JSON.stringify(canonical(withoutEmptyAgents(want)))) {
		throw new ConfigError("That edit would change more than intended; the config is left as it was.");
	}
	parseConfig(out, configDir);
	return out;
}

/**
 * The [guard] block every new config has, and an older one gets once from setup (spec 2026-10-16-guard-presets,
 * addGuardPreset): an empty protect list, with commented examples of each kind of entry the config takes (config.ts
 * protectProblem). No final newline.
 */
export const GUARD_PRESET = [
	"# The guard: files and folders no agent may read or change, on top of what Orrery always protects (SSH and",
	"# cloud keys, tool logins, .env, .dev.vars and the like). A path, starting with / or ~/, protects that file, or",
	"# that folder and everything in it. A name, with no slash, protects every file or folder with exactly that name,",
	"# in any folder. No wildcards. Uncomment a line or add your own:",
	"[guard]",
	"protect = [",
	'  # ".envrc",',
	'  # "terraform.tfvars",',
	'  # "secrets.yml",',
	'  # "~/finance",',
	"]",
].join("\n");

/**
 * A new config's first lines: what the file is, data_dir only when memory lives somewhere other than beside it, and the
 * [guard] preset.
 */
export function newConfigText(dataDir?: string): string {
	const head = "# Orrery's config: one [agents.<Name>] block per agent. Memory lives beside this file unless you point it elsewhere.\n# The Orrery TUI (run `orrery`) edits this file in place and keeps your comments.\n";
	return `${dataDir === undefined ? head : `${head}data_dir = ${tomlValue(dataDir)}\n`}\n${GUARD_PRESET}\n`;
}

/** A comment line that holds a setting, commented out ("# data_dir = …"): uncommented, it belongs where it stands. */
const COMMENTED_KEY = /^[ \t]*#[ \t]*["']?[A-Za-z0-9_.-]+["']?[ \t]*=/;

/**
 * The config with the [guard] preset added (GUARD_PRESET), or undefined when it has a [guard] table already. Every other
 * line stays byte for byte. The block goes before the first table, above the comment lines right over it, so a table
 * keeps its comment; but right before the table when those comments run up from the file's first line (its title, or
 * settings above every table) or hold a setting commented out, which uncommented must stay where it was, not land in
 * [guard]. Else (no table, or none that the block can go before without changing a value) at the end. Checked as the
 * other edits are: the result must parse, and differ from the old config by the empty [guard] table alone. A config
 * Orrery cannot read throws its ConfigError.
 */
export function addGuardPreset(text: string, configDir: string): string | undefined {
	parseConfig(text, configDir);
	const old = parse(text) as Table;
	if (old.guard !== undefined) return undefined;
	const eol = text.includes("\r\n") ? "\r\n" : "\n";
	const cr = eol === "\r\n" ? "\r" : "";
	const block = GUARD_PRESET.split("\n").map((line) => `${line}${cr}`);
	const want = JSON.stringify(canonical({ ...old, guard: { protect: [] } }));
	const fits = (next: string) => {
		try {
			return JSON.stringify(canonical(parse(next))) === want && parseConfig(next, configDir).guard.protect.length === 0;
		} catch {
			return false;
		}
	};
	const lines = text.split("\n");
	for (let header = 0; header < lines.length; header++) {
		if (!/^[ \t]*\[/.test(lines[header])) continue;
		let at = header;
		while (at > 0 && /^[ \t]*#/.test(lines[at - 1])) at--;
		if (at === 0 || lines.slice(at, header).some((line) => COMMENTED_KEY.test(line))) at = header;
		const gap = at > 0 && lines[at - 1].trim() !== "" ? [cr] : [];
		const next = [...lines.slice(0, at), ...gap, ...block, cr, ...lines.slice(at)].join("\n");
		if (fits(next)) return next;
	}
	const sep = text === "" ? "" : text.endsWith("\n") ? eol : eol + eol;
	const next = `${text}${sep}${GUARD_PRESET.split("\n").join(eol)}${eol}`;
	if (fits(next)) return next;
	throw new ConfigError("Orrery couldn't place the [guard] block safely; the config is unchanged.");
}

/**
 * Puts `data` at `path` in one rename, from a temporary file of its own beside it: created fresh (wx), under a name no
 * one can take first, so nothing already there (a link planted at that name, or at `path`) is written through. A link
 * at `path` is replaced, never followed.
 */
function replaceFile(path: string, data: string | Uint8Array, mode: number): BigIntStats {
	const temp = `${path}.tmp-${process.pid}-${randomBytes(6).toString("hex")}`;
	const fd = openSync(temp, "wx", mode);
	try {
		writeFileSync(fd, data);
		fchmodSync(fd, mode);
		renameSync(temp, path);
		// The file written, as it is now it has its name: what a later write of it checks (unchangedConfig).
		return fstatSync(fd, { bigint: true });
	} catch (error) {
		rmSync(temp, { force: true });
		throw error;
	} finally {
		closeSync(fd);
	}
}

/**
 * Writes the config atomically (a fresh temporary file, then rename), keeping its mode, and keeps the old text as
 * config.toml.bak, written the same way: setup writes the config on its own (src/install/guard-preset.ts), so neither
 * file follows a link someone left at its name.
 */
export function saveConfigText(path: string, next: string): FileId {
	const target = existsSync(path) ? realpathSync(path) : path;
	let mode = 0o600;
	if (existsSync(target)) {
		mode = statSync(target).mode & 0o777;
		replaceFile(`${target}.bak`, readFileSync(target), mode);
	} else {
		mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
	}
	const written = replaceFile(target, next, mode);
	return { real: target, dev: written.dev, ino: written.ino, stamp: fileStamp(written) };
}

/** Re-reads the config, applies `edit`, checks and saves the result; returns the new config. A missing file starts from newConfigText(). */
export function editConfigFile(path: string, edit: (text: string, configDir: string) => string): HarnessConfig {
	const configDir = dirname(resolve(path));
	const text = existsSync(path) ? readFileSync(path, "utf8") : newConfigText();
	const next = edit(text, configDir);
	saveConfigText(path, next);
	return parseConfig(next, configDir);
}

/** What a command says when the config it read changed before it could write it back. */
export function configChangedText(path: string): string {
	return `The config (${path}) changed after Orrery read it, so nothing was written to it. Run the command again.`;
}

/**
 * Refuses (configChangedText) when `file` must be written back as it was read (ConfigFile.checked) and is no longer
 * (unchangedConfig): before a command's first network step, so a mismatch fails before the remote changes, and before
 * its write.
 */
export function checkConfigUnchanged(file: ConfigFile): void {
	if (file.checked === true && !unchangedConfig(file)) throw new ConfigError(configChangedText(file.path));
}

/**
 * The text an edit of `file` applies to: checked (ConfigFile.checked), the text the gate read, never read again; else the
 * file's text now, as 0.9.0 read it. Undefined: no file there.
 */
export function configText(file: ConfigFile): string | undefined {
	if (file.checked === true) return file.text;
	return existsSync(file.path) ? readFileSync(file.path, "utf8") : undefined;
}

/**
 * Whether the file `written` (writeConfigOnce's) still holds what was written, so an undo may put the old text back:
 * checked, the same file unchanged since; else its text, as 0.9.0 compared it.
 */
export function stillWritten(written: ConfigFile): boolean {
	if (written.checked === true) return unchangedConfig(written);
	try {
		return readFileSync(written.path, "utf8") === written.text;
	} catch {
		return false;
	}
}

/**
 * Applies `edit` to `file`'s text (configText) and writes the result to that file (writeConfigOnce); a file that is not
 * there starts from newConfigText(). Returns the file as written.
 */
export function editConfigOnce(file: ConfigFile, edit: (text: string, configDir: string) => string): ConfigFile {
	let text = configText(file);
	if (text === undefined) {
		if (file.checked === true && !configAbsent(file)) throw file.error ?? new ConfigError(`${file.path} could not be read`);
		text = newConfigText();
	}
	return writeConfigOnce(file, edit(text, dirname(file.path)));
}

/**
 * Writes `next` to `file`'s config. Checked (ConfigFile.checked: the gate found a coding tool's session), only to the
 * file it was read from and only while it is still as it was read (checkConfigUnchanged: the same file, written by none
 * since; or still none): a command writes the config it judged, never a file put in its place, and never over what
 * another wrote meanwhile; the text it was read with is kept as .bak. Else as 0.9.0: saveConfigText at its path.
 * Returns the file as written: its text and config, and the file itself, for a later write to check. A config with no
 * place (ConfigFile.unplaced) is never written: its error is the command's.
 */
export function writeConfigOnce(file: ConfigFile, next: string): ConfigFile {
	if (file.unplaced === true) throw file.error ?? new ConfigError(`${file.path} has no place`);
	checkConfigUnchanged(file);
	const configDir = dirname(file.path);
	const config = { ...parseConfig(next, configDir), file: file.path };
	if (file.checked !== true) return { path: file.path, text: next, config, id: saveConfigText(file.path, next), checked: false };
	let target: string;
	let mode = 0o600;
	if (file.id !== undefined && file.text !== undefined) {
		target = file.id.real;
		mode = statSync(target).mode & 0o777;
		replaceFile(`${target}.bak`, file.text, mode);
	} else {
		mkdirSync(dirname(file.path), { recursive: true, mode: 0o700 });
		target = join(realpathSync(dirname(file.path)), basename(file.path));
	}
	const written = replaceFile(target, next, mode);
	return { path: file.path, text: next, config, id: { real: target, dev: written.dev, ino: written.ino, stamp: fileStamp(written) }, checked: true };
}

/** What the TUI and the CLI say when the config can't be written. */
export function readOnlyConfigText(path: string): string {
	return `The config can't be written here (${path}); edit it by hand.`;
}

/**
 * Whether Orrery may write this config: the file and its folder (saveConfigText writes .bak and a temporary file beside
 * it), where the file really is; or, when the file does not exist yet, the nearest folder that does.
 */
export function configWritable(path: string): boolean {
	const writable = (at: string) => {
		try {
			accessSync(at, constants.W_OK);
			return true;
		} catch {
			return false;
		}
	};
	let at = resolve(path);
	if (existsSync(at)) {
		const target = realpathSync(at);
		return writable(target) && writable(dirname(target));
	}
	while (!existsSync(at)) at = dirname(at);
	return writable(at);
}

/** Where a new config goes: $ORRERY_CONFIG, else <home>/config.toml. */
export { userConfigPath };


/** A remote's public settings; credentials are written separately, never to TOML. */
export type NewRemote =
	| { readonly name: string; readonly kind: "server"; readonly host: string; readonly folder: string }
	| { readonly name: string; readonly kind: "cloudflare"; readonly url: string };

/**
 * Sets top-level `compactor_context_bytes` as the config-wide default and clears per-agent `compactor_context_bytes`
 * overrides so every agent inherits the new size cleanly. Validates the resulting TOML against the exact expected diff.
 */
export function setDefaultCompactorContextBytes(text: string, configDir: string, bytes: number): string {
	if (!Number.isInteger(bytes) || bytes < 2000) throw new ConfigError("compactor_context_bytes must be at least 2000");
	if (!tomlParses(text)) parseConfig(text, configDir);
	const cr = text.includes("\r\n") ? "\r" : "";
	const noFinal = text !== "" && !text.endsWith("\n");
	const lines = (noFinal ? `${text}${cr}\n` : text).split("\n");
	const finish = (next: string) => (noFinal ? next.slice(0, -(cr.length + 1)) : next);

	const firstTable = lines.findIndex((line) => /^\s*\[/.test(line.replace(/\r$/, "")));
	const headerEnd = firstTable === -1 ? lines.length : firstTable;
	const keyRe = /^(\s*)compactor_context_bytes(\s*=\s*)(.*)$/;

	// Replace top-level compactor_context_bytes if present, else insert it before the first table header.
	let replacedTop = false;
	for (let i = 0; i < headerEnd; i++) {
		const bare = lines[i].replace(/\r$/, "");
		const m = keyRe.exec(bare);
		if (m === null) continue;
		const { tail } = splitValue(m[3]);
		lines[i] = `${m[1]}compactor_context_bytes${m[2]}${bytes}${tail}${cr}`;
		replacedTop = true;
		break;
	}
	let bodyStart = headerEnd;
	if (!replacedTop) {
		let insertAt = headerEnd;
		while (insertAt > 0 && lines[insertAt - 1].replace(/\r$/, "").trim() === "") insertAt--;
		lines.splice(insertAt, 0, `compactor_context_bytes = ${bytes}${cr}`);
		bodyStart = headerEnd + 1;
	}

	// Remove per-agent compactor_context_bytes overrides inside [agents.*] blocks so every agent inherits the default.
	let inAgent = false;
	for (let i = lines.length - 1; i >= bodyStart; i--) {
		const bare = lines[i].replace(/\r$/, "");
		if (/^\s*\[/.test(bare)) {
			inAgent = false;
			continue;
		}
		// Find which block line `i` belongs to.
		let block = i - 1;
		while (block >= bodyStart && !/^\s*\[/.test(lines[block].replace(/\r$/, ""))) block--;
		inAgent = block >= bodyStart && agentHeader(lines[block].replace(/\r$/, "")) !== undefined;
		if (inAgent && keyRe.test(bare)) lines.splice(i, 1);
	}

	const next = finish(lines.join("\n"));
	if (!tomlParses(next)) throw new ConfigError("Orrery couldn't place this change safely; the config is unchanged — edit it by hand.");
	const want = parse(text) as Table;
	want.compactor_context_bytes = bytes;
	if (typeof want.agents === "object" && want.agents !== null) {
		const nextAgents: Table = {};
		for (const [name, agentVal] of Object.entries(want.agents as Table)) {
			const copy = { ...(agentVal as Table) };
			delete copy.compactor_context_bytes;
			nextAgents[name] = copy;
		}
		want.agents = nextAgents;
	}
	if (JSON.stringify(canonical(withoutEmptyAgents(parse(next) as Table))) !== JSON.stringify(canonical(withoutEmptyAgents(want)))) {
		throw new ConfigError("That edit would change more than intended; the config is left as it was.");
	}
	parseConfig(next, configDir);
	return next;
}

/** Appends a remote without touching any existing config text. */
export function addRemote(text: string, configDir: string, remote: NewRemote): string {
	if (!NAME.test(remote.name)) throw new ConfigError("Remote names use letters, digits, - and _ (at most 32), starting with a letter.");
	parseConfig(text, configDir);
	const remotes = (parse(text).remotes ?? {}) as Table;
	if (Object.keys(remotes).some((name) => name.toLowerCase() === remote.name.toLowerCase())) throw new ConfigError(`A remote named ${remote.name} already exists.`);
	const table = remote.kind === "server" ? { kind: remote.kind, host: remote.host, folder: remote.folder } : { kind: remote.kind, url: remote.url };
	const eol = text.includes("\r\n") ? "\r\n" : "\n";
	const block = [`[remotes.${remote.name}]`, ...Object.entries(table).map(([key, value]) => `${key} = ${tomlValue(value)}`)].join(eol);
	const sep = text === "" ? "" : text.endsWith("\n") ? eol : eol + eol;
	return checked(text, `${text}${sep}${block}${eol}`, configDir, remote.name, () => table, "remotes");
}

/** Removes one unused remote, preserving every line outside its block. */
export function removeRemote(text: string, configDir: string, name: string): string {
	parseConfig(text, configDir);
	const parsed = parse(text) as Table;
	if ((parsed.remotes as Table | undefined)?.[name] === undefined) throw new ConfigError(`No remote named ${name} in the config.`);
	const users = Object.entries((parsed.agents ?? {}) as Table).filter(([, value]) => (value as Table).remote === name).map(([agent]) => agent);
	if (users.length > 0) throw new ConfigError(`${users.join(", ")} uses remote ${name}; run orrery agent local first.`);
	const lines = text.split("\n");
	const start = lines.findIndex((line) => {
		const m = /^\s*\[\s*remotes\s*\.\s*(?:"([^"\n]+)"|'([^'\n]+)'|([A-Za-z0-9_-]+))\s*\]\s*(?:#.*)?\r?$/.exec(line);
		return m !== null && (m[1] ?? m[2] ?? m[3]) === name;
	});
	if (start === -1) throw new ConfigError(`${name} is not written as a [remotes.${name}] block; remove it by hand.`);
	let end = start + 1;
	while (end < lines.length && !/^\s*\[/.test(lines[end])) end++;
	while (end > start + 1 && (lines[end - 1].trim() === "" || lines[end - 1].trim().startsWith("#"))) end--;
	lines.splice(start, end - start);
	return checked(text, lines.join("\n"), configDir, name, () => undefined, "remotes");
}
