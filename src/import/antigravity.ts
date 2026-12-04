/**
 * Antigravity CLI history: each typed prompt and its turn's final reply from
 * `<Antigravity's folder>/brain/<conversation>/.system_generated/logs/transcript_full.jsonl`.
 * Reuses the live recorder's step parser (src/antigravity/transcript.ts): slash commands, hook injections,
 * tool calls/results, compaction checkpoints and subagent conversations are left out.
 */

import { existsSync, statSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import { type AgyStep, isPrompt, parseStep, turnsOf } from "../antigravity/transcript.ts";
import type { NewMessage } from "../memory/index.ts";
import { readLines } from "./lines.ts";
import { emptyExtract, type Extracted } from "./turns.ts";

/** Validates explicit --agy-file paths and returns their resolved paths. */
export function checkAntigravityFiles(files: readonly string[]): string[] {
	return files.map((file) => {
		const full = resolve(file);
		if (!existsSync(full)) throw new Error(`Antigravity transcript not found: ${file}`);
		return full;
	});
}

/** Conversation id from `.../brain/<id>/.system_generated/logs/transcript_full.jsonl`, else the file's stem. */
function conversationId(file: string): string {
	const logs = dirname(file);
	const generated = dirname(logs);
	const conv = dirname(generated);
	if (basename(logs) === "logs" && basename(generated) === ".system_generated" && basename(dirname(conv)) === "brain") {
		return basename(conv);
	}
	return basename(file, ".jsonl");
}

export function extractAntigravity(files: readonly string[]): Extracted {
	const out = emptyExtract();
	for (const file of files) {
		out.stats.files++;
		const id = conversationId(file);
		const fallbackDate = new Date(statSync(file).mtimeMs).toISOString();
		const steps: AgyStep[] = [];
		for (const raw of readLines(file)) {
			out.stats.lines++;
			const step = parseStep(raw);
			if (step === undefined) {
				out.stats.skipped++;
				continue;
			}
			steps.push(step);
		}
		if (steps.length === 0) continue;
		// A subagent's conversation starts with a SYSTEM step, never a typed prompt.
		if (!isPrompt(steps[0] as AgyStep)) {
			out.omitted.push(`antigravity:${id} (subagent conversation)`);
			continue;
		}
		const { said } = turnsOf(steps, true);
		let current: { start: string; messages: NewMessage[] } | undefined;
		const flush = () => {
			if (current === undefined) return;
			out.turns.push({ source: `antigravity:${id}`, start: current.start, messages: current.messages });
			out.stats.turns++;
			current = undefined;
		};
		for (const item of said) {
			const date = item.at === undefined ? fallbackDate : new Date(item.at).toISOString();
			if (item.kind === "user") {
				flush();
				current = { start: date, messages: [{ kind: "user", text: item.text, date }] };
			} else if (current !== undefined) {
				current.messages.push({ kind: "talk", text: item.text, date });
			}
		}
		flush();
	}
	return out;
}
