import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { agyTranscript } from "../../src/antigravity/names.ts";
import { checkAntigravityFiles, extractAntigravity } from "../../src/import/antigravity.ts";
import { listChats } from "../../src/import/chats.ts";
import { dryRun } from "../../src/import/dry-run.ts";
import { parseConfig } from "../../src/agent/config.ts";
import { fauxModels, tempDir } from "../agent/support.ts";

const dirs: string[] = [];
afterEach(() => {
	for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const step = (index: number, source: string, type: string, content: string, at: string) =>
	JSON.stringify({ step_index: index, source, type, content, created_at: at });

const userReq = (text: string) => `<USER_REQUEST>\n${text}\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nnow\n</ADDITIONAL_METADATA>`;

describe("Antigravity chat import", () => {
	it("extracts typed prompts and final replies, skipping slash commands, hooks, tool steps and subagents", () => {
		const root = tempDir("orrery-agy-import-");
		dirs.push(root);
		const agy = join(root, ".gemini", "antigravity-cli");
		const mainFile = agyTranscript(agy, "conv-main");
		const subFile = agyTranscript(agy, "conv-sub");
		mkdirSync(dirname(mainFile), { recursive: true });
		mkdirSync(dirname(subFile), { recursive: true });
		writeFileSync(
			mainFile,
			[
				step(0, "USER_EXPLICIT", "USER_INPUT", userReq("Plan the migration."), "2026-11-20T10:00:00.000Z"),
				step(1, "SYSTEM_SDK", "USER_INPUT", "Orrery memory view...", "2026-11-20T10:00:01.000Z"),
				step(2, "MODEL", "PLANNER_RESPONSE", "", "2026-11-20T10:00:02.000Z"),
				step(3, "MODEL", "GENERIC", "tool output", "2026-11-20T10:00:03.000Z"),
				step(4, "MODEL", "PLANNER_RESPONSE", "Here is the migration plan.", "2026-11-20T10:00:04.000Z"),
				step(5, "USER_EXPLICIT", "USER_INPUT", userReq("/compact"), "2026-11-20T10:01:00.000Z"),
				step(6, "SYSTEM", "CHECKPOINT", "compacted summary", "2026-11-20T10:01:01.000Z"),
				step(7, "USER_EXPLICIT", "USER_INPUT", userReq("Ship step one."), "2026-11-20T10:02:00.000Z"),
				step(8, "MODEL", "PLANNER_RESPONSE", "Step one shipped.", "2026-11-20T10:02:05.000Z"),
				'{"step_index":9,"broken',
			].join("\n"),
		);
		writeFileSync(
			subFile,
			[
				step(0, "SYSTEM", "USER_INPUT", "Subagent task brief", "2026-11-20T10:00:02.000Z"),
				step(1, "MODEL", "PLANNER_RESPONSE", "Subagent answer", "2026-11-20T10:00:03.000Z"),
			].join("\n"),
		);

		const res = extractAntigravity([mainFile, subFile]);
		expect(res.stats).toEqual({ files: 2, lines: 12, skipped: 1, turns: 2 });
		expect(res.omitted).toEqual(["antigravity:conv-sub (subagent conversation)"]);
		expect(res.turns).toEqual([
			{
				source: "antigravity:conv-main",
				start: "2026-11-20T10:00:00.000Z",
				messages: [
					{ kind: "user", text: "Plan the migration.", date: "2026-11-20T10:00:00.000Z" },
					{ kind: "talk", text: "Here is the migration plan.", date: "2026-11-20T10:00:04.000Z" },
				],
			},
			{
				source: "antigravity:conv-main",
				start: "2026-11-20T10:02:00.000Z",
				messages: [
					{ kind: "user", text: "Ship step one.", date: "2026-11-20T10:02:00.000Z" },
					{ kind: "talk", text: "Step one shipped.", date: "2026-11-20T10:02:05.000Z" },
				],
			},
		]);
	});

	it("lists Antigravity conversations in listChats and skips subagent conversations", () => {
		const home = tempDir("orrery-agy-list-");
		dirs.push(home);
		const agy = join(home, ".gemini", "antigravity-cli");
		const mainFile = agyTranscript(agy, "conv-1");
		const subFile = agyTranscript(agy, "conv-sub");
		mkdirSync(dirname(mainFile), { recursive: true });
		mkdirSync(dirname(subFile), { recursive: true });
		writeFileSync(
			mainFile,
			[
				step(0, "USER_EXPLICIT", "USER_INPUT", userReq("/model gemini-4-neon"), "2026-11-20T10:00:00.000Z"),
				step(1, "USER_EXPLICIT", "USER_INPUT", userReq("Refactor the cache layer\nwith tests"), "2026-11-20T10:00:05.000Z"),
			].join("\n"),
		);
		writeFileSync(subFile, step(0, "SYSTEM", "USER_INPUT", "Subagent brief", "2026-11-20T10:00:02.000Z"));

		const { chats } = listChats({ env: {}, home, now: Date.now() + 3_600_000 });
		expect(chats).toHaveLength(1);
		expect(chats[0]).toMatchObject({
			tool: "antigravity",
			id: "conv-1",
			file: mainFile,
			title: "Refactor the cache layer",
			inUse: false,
		});
	});

	it("runs dryRun with antigravityFiles and validates paths in checkAntigravityFiles", async () => {
		const root = tempDir("orrery-agy-dryrun-");
		dirs.push(root);
		const agy = join(root, ".gemini", "antigravity-cli");
		const file = agyTranscript(agy, "conv-dry");
		mkdirSync(dirname(file), { recursive: true });
		writeFileSync(
			file,
			[
				step(0, "USER_EXPLICIT", "USER_INPUT", userReq("Write release notes."), "2026-11-21T09:00:00.000Z"),
				step(1, "MODEL", "PLANNER_RESPONSE", "Release notes written.", "2026-11-21T09:00:03.000Z"),
			].join("\n"),
		);
		expect(checkAntigravityFiles([file])).toEqual([file]);
		expect(() => checkAntigravityFiles([join(root, "missing.jsonl")])).toThrow(/not found/i);

		const dataDir = join(root, "data");
		const config = parseConfig(`data_dir = ${JSON.stringify(dataDir)}\n`, root);
		const faux = fauxModels();
		const res = await dryRun({
			config,
			name: "Atlas",
			names: ["Atlas"],
			summaryModel: { provider: "faux-compactor", modelId: "faux-1", thinking: "off" },
			savedLoginsOnly: false,
			claudeFiles: [],
			codexFiles: [],
			antigravityFiles: [file],
			notes: [],
			pasteThreshold: 1200,
			split: false,
			out: join(root, "preview"),
			models: faux.models,
		});
		expect(res.antigravity).toEqual({ files: 1, lines: 2, skipped: 0, turns: 1 });
		expect(res.summary.messages).toBe(2);
	});
});
