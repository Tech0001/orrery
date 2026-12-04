/** Keyword, /regex/ and structured search over an agent's raw log: finds what the summaries left out (spec §6). */

import { flatten } from "./bytes.ts";
import type { MemoryStore } from "./store.ts";
import { isKind, type Kind } from "./types.ts";

export interface ContextLine {
	readonly id: number;
	readonly date: string;
	readonly kind: Kind;
	readonly snippet: string;
}

export interface SearchHit {
	readonly id: number;
	readonly date: string;
	readonly kind: Kind;
	readonly snippet: string;
	readonly before?: readonly ContextLine[];
	readonly after?: readonly ContextLine[];
}

export interface SearchOptions {
	readonly limit?: number;
	/** Include messages on or after this YYYY-MM-DD day or ISO timestamp. */
	readonly since?: string;
	/** Include messages on or before this YYYY-MM-DD day or ISO timestamp. */
	readonly until?: string;
	/** Restrict to one message kind (user, talk, note, tool, echo). */
	readonly kind?: Kind;
	/** Neighboring messages (0-5) to include before and after each match. */
	readonly context?: number;
}

const SNIPPET = 150;
const MAX_CONTEXT = 5;
const DAY = /^\d{4}-\d{2}-\d{2}$/;

type DateBound = { readonly mode: "day"; readonly day: string } | { readonly mode: "ms"; readonly ms: number };

function parseBound(raw: string | undefined, name: "since" | "until"): DateBound | undefined {
	if (raw === undefined || raw.trim() === "") return undefined;
	const text = raw.trim();
	if (DAY.test(text)) {
		if (!Number.isFinite(Date.parse(`${text}T00:00:00Z`))) {
			throw new Error(`Invalid ${name} date "${raw}": use YYYY-MM-DD or an ISO timestamp.`);
		}
		return { mode: "day", day: text };
	}
	const ms = Date.parse(text);
	if (!Number.isFinite(ms)) {
		throw new Error(`Invalid ${name} date "${raw}": use YYYY-MM-DD or an ISO timestamp.`);
	}
	return { mode: "ms", ms };
}

function matchesDate(messageDate: string, since: DateBound | undefined, until: DateBound | undefined): boolean {
	if (since !== undefined) {
		if (since.mode === "day") {
			if (messageDate.slice(0, 10) < since.day) return false;
		} else {
			const ms = Date.parse(messageDate);
			if (!Number.isFinite(ms) || ms < since.ms) return false;
		}
	}
	if (until !== undefined) {
		if (until.mode === "day") {
			if (messageDate.slice(0, 10) > until.day) return false;
		} else {
			const ms = Date.parse(messageDate);
			if (!Number.isFinite(ms) || ms > until.ms) return false;
		}
	}
	return true;
}

function matcher(query: string, hasFilters: boolean): (text: string) => number {
	const trimmed = query.trim();
	if (trimmed === "") return hasFilters ? () => 0 : () => -1;
	const regex = /^\/(.+)\/([a-z]*)$/.exec(trimmed);
	// `/src/memory` parses as pattern "src" with flags "memory": not a regex query, so it is keywords.
	if (regex !== null && /^[dgimsuvy]*$/.test(regex[2])) {
		let pattern: RegExp;
		try {
			// g and y are stripped: y would anchor every match at index 0, and g is meaningless for a search.
			const flags = regex[2].replace(/[gy]/g, "");
			pattern = new RegExp(regex[1], flags.includes("i") ? flags : `${flags}i`);
		} catch (error) {
			throw new Error(`Invalid search pattern ${query}: ${error instanceof Error ? error.message : String(error)}`);
		}
		return (text) => text.search(pattern);
	}
	const words = query.toLowerCase().split(/\s+/).filter(Boolean);
	return (text) => {
		const lower = text.toLowerCase();
		if (words.length === 0 || !words.every((word) => lower.includes(word))) return -1;
		return lower.indexOf(words[0]);
	};
}

function snippetAt(text: string, at: number): string {
	const start = Math.max(0, at - SNIPPET);
	const end = Math.min(text.length, at + SNIPPET);
	return `${start > 0 ? "…" : ""}${flatten(text.slice(start, end))}${end < text.length ? "…" : ""}`;
}

export function searchLog(store: MemoryStore, query: string, options: SearchOptions = {}): SearchHit[] {
	const since = parseBound(options.since, "since");
	const until = parseBound(options.until, "until");
	if (options.kind !== undefined && !isKind(options.kind)) {
		throw new Error(`Invalid kind "${String(options.kind)}": expected user, talk, note, tool, or echo.`);
	}
	const hasFilters = since !== undefined || until !== undefined || options.kind !== undefined;
	const match = matcher(query, hasFilters);
	const limit = options.limit ?? 20;
	const context = options.context === undefined ? 0 : Math.min(MAX_CONTEXT, Math.max(0, Math.floor(options.context)));
	const hits: SearchHit[] = [];
	// A reply's turn receipt is searched with it (a file it wrote, a commit), and shown when it is what matched.
	const receipts = store.receipts();
	const neighbor = (index: number): ContextLine => {
		const msg = store.root[index];
		const rec = receipts.get(msg.i);
		const full = rec === undefined ? msg.text : `${msg.text}\n(receipt: ${rec})`;
		return { id: msg.i, date: msg.date, kind: msg.kind, snippet: snippetAt(full, 0) };
	};
	for (let i = store.root.length - 1; i >= 0 && hits.length < limit; i--) {
		const message = store.root[i];
		if (options.kind !== undefined && message.kind !== options.kind) continue;
		if (!matchesDate(message.date, since, until)) continue;
		const receipt = receipts.get(message.i);
		const text = receipt === undefined ? message.text : `${message.text}\n(receipt: ${receipt})`;
		const at = match(text);
		if (at < 0) continue;
		const hit: SearchHit = {
			id: message.i,
			date: message.date,
			kind: message.kind,
			snippet: snippetAt(text, at),
			...(context > 0
				? {
						before: Array.from({ length: Math.min(context, i) }, (_, k) => neighbor(i - Math.min(context, i) + k)),
						after: Array.from({ length: Math.min(context, store.root.length - 1 - i) }, (_, k) => neighbor(i + 1 + k)),
					}
				: {}),
		};
		hits.push(hit);
	}
	return hits;
}

export function formatHits(hits: readonly SearchHit[], query: string): string {
	const label = query.trim() === "" ? "filters" : `"${query}"`;
	if (hits.length === 0) return query.trim() === "" ? "No messages match those filters." : `No message matches "${query}".`;
	const blocks = hits.map((hit) => {
		const main = `#${hit.id} ${hit.date.slice(0, 10)} ${hit.kind}: ${hit.snippet}`;
		if (hit.before === undefined && hit.after === undefined) return main;
		const before = (hit.before ?? []).map((line) => `  #${line.id} ${line.date.slice(0, 10)} ${line.kind}: ${line.snippet}`);
		const after = (hit.after ?? []).map((line) => `  #${line.id} ${line.date.slice(0, 10)} ${line.kind}: ${line.snippet}`);
		return [...before, main, ...after].join("\n");
	});
	const sep = hits.some((hit) => hit.before !== undefined || hit.after !== undefined) ? "\n---\n" : "\n";
	return `${hits.length} match${hits.length === 1 ? "" : "es"} for ${label} (newest first; read more with zoom(id, 1) or date(id)):\n${blocks.join(sep)}`;
}
