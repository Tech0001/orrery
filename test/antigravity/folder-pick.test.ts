import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { preInvocation, stop } from "../../src/antigravity/hooks.ts";
import { agyFolder, agyTranscript } from "../../src/antigravity/names.ts";
import { recordSession } from "../../src/agent/sessions.ts";
import { writeMode } from "../../src/claude/spool.ts";
import { tempDir } from "../agent/support.ts";
import { cleanupDirs, testAgent } from "../claude/support.ts";
import { typed } from "./steps.ts";

const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
	cleanupDirs();
});

const CONV = "e6f5acd5-ee5c-4b2b-b2c4-bbcbda5781a2";

function makeAgyConversation(conversation = CONV) {
	const home = tempDir("orrery-agy-folder-");
	dirs.push(home);
	const folder = agyFolder(home) as string;
	mkdirSync(join(folder, "presence"), { recursive: true });
	const lock = join(folder, "presence", `${conversation}.lock`);
	writeFileSync(lock, "");
	const transcript = agyTranscript(folder, conversation);
	mkdirSync(join(folder, "brain", conversation, ".system_generated", "logs"), { recursive: true });
	writeFileSync(transcript, `${JSON.stringify(typed(0, "hello"))}\n`);
	return { home, lock, transcript };
}

describe("Antigravity folder-based agent picking", () => {
	it("attaches bare agy in an agent's configured folder, injects memory view, and spools stop turns", async () => {
		const t = testAgent();
		const { home, lock } = makeAgyConversation();
		const started: string[] = [];
		const ctx = {
			config: t.config,
			env: {},
			home,
			agyCwd: t.folder,
			agyPid: process.pid,
			openFiles: () => [{ path: lock, writes: true }],
			startHolder: (agent: { dir: string; name: string }, session: string, nonce: string) => {
				started.push(`${agent.name}:${session}`);
				writeMode(agent.dir, session, { mode: "recording", nonce, pid: process.pid, claudePid: process.pid, since: Date.now() });
			},
			modeWaitMs: 500,
			settleMs: 50,
		};
		const out = await preInvocation({ conversationId: CONV }, ctx);
		expect(out).toBeDefined();
		expect(started).toEqual([`Test:${CONV}`]);
		expect(JSON.stringify(out)).toContain("Orrery · Test");
		stop({ conversationId: CONV, fullyIdle: true }, ctx);
	});

	it("leaves bare agy outside any agent's folder plain (no view, no holder)", async () => {
		const t = testAgent();
		const { home, lock } = makeAgyConversation();
		const started: string[] = [];
		const out = await preInvocation(
			{ conversationId: CONV },
			{
				config: t.config,
				env: {},
				home,
				agyCwd: home,
				agyPid: process.pid,
				openFiles: () => [{ path: lock, writes: true }],
				startHolder: () => started.push("called"),
			},
		);
		expect(out).toBeUndefined();
		expect(started).toEqual([]);
	});

	it("refuses bare agy in an agent's folder when started inside another live agent session", async () => {
		const t = testAgent();
		const { home, lock } = makeAgyConversation();
		recordSession(t.config.dataDir, { agent: "Test", tool: "claude-code", pid: process.ppid, config: t.config.file });
		const started: string[] = [];
		const out = await preInvocation(
			{ conversationId: CONV },
			{
				config: t.config,
				env: {},
				home,
				agyCwd: t.folder,
				agyPid: process.pid,
				openFiles: () => [{ path: lock, writes: true }],
				startHolder: () => started.push("called"),
			},
		);
		expect(started).toEqual([]);
		expect(JSON.stringify(out)).toMatch(/started inside|runs without memory/i);
	});
});
