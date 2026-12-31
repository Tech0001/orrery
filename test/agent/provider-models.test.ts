import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parseConfig } from "../../src/agent/config.ts";
import { FileCredentialStore } from "../../src/agent/credentials.ts";
import { createAgentModels } from "../../src/agent/models.ts";
import {
	anthropicModelFromApi,
	geminiModelFromApi,
	openAIModelFromApi,
	readCachedProviderModels,
} from "../../src/agent/provider-models.ts";
import { listModels, refreshProviderModels, summarySources, type SummarySources } from "../../src/agent/summary-sources.ts";

const dirs: string[] = [];
afterEach(() => {
	for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function setup() {
	const dir = mkdtempSync(join(tmpdir(), "orrery-provider-models-"));
	dirs.push(dir);
	const config = parseConfig(`data_dir = ${JSON.stringify(dir)}\n[agents.Atlas]\nfolder = "/w/atlas"\ncompactor_model = "google/gemini-3.8-flash"\n`, dir);
	const credentials = new FileCredentialStore(config.credentialsPath);
	return { dir, config, credentials };
}

const fakeGeminiKey = () => "AIza" + "SyTestGeminiKey123456";
const fakeAnthropicKey = () => "sk-" + "ant-api03-testkey123";
const fakeOpenAIKey = () => "sk-" + "proj-testkey123";

describe("live provider model discovery (Gemini, Anthropic, OpenAI)", () => {
	it("filters non-chat models and parses new models for Gemini, Anthropic, and OpenAI", () => {
		expect(geminiModelFromApi({ name: "models/text-embedding-004", supportedGenerationMethods: ["embedContent"] })).toBeUndefined();
		expect(geminiModelFromApi({ name: "models/gemini-2.5-flash-image", supportedGenerationMethods: ["generateContent"] })).toBeUndefined();
		expect(geminiModelFromApi({ name: "models/gemini-2.5-flash-preview-tts", supportedGenerationMethods: ["generateContent"] })).toBeUndefined();
		expect(geminiModelFromApi({ name: "models/gemini-3.5-transcribe", supportedGenerationMethods: ["generateContent"] })).toBeUndefined();
		expect(geminiModelFromApi({ name: "models/gemini-2.5-computer-use-preview-10-2025", supportedGenerationMethods: ["generateContent"] })).toBeUndefined();
		const newGem = geminiModelFromApi({
			name: "models/gemini-4-flash-lite",
			displayName: "Gemini 4 Flash Lite",
			inputTokenLimit: 1_048_576,
			outputTokenLimit: 65_536,
			supportedGenerationMethods: ["generateContent"],
			thinking: true,
		});
		expect(newGem).toMatchObject({ id: "gemini-4-flash-lite", provider: "google", api: "google-generative-ai", reasoning: true, contextWindow: 1_048_576 });

		const newClaude = anthropicModelFromApi({ id: "claude-haiku-6-0", display_name: "Claude Haiku 6.0" });
		expect(newClaude).toMatchObject({ id: "claude-haiku-6-0", provider: "anthropic", api: "anthropic-messages", reasoning: true });

		expect(openAIModelFromApi({ id: "whisper-1" })).toBeUndefined();
		expect(openAIModelFromApi({ id: "gpt-4o-realtime-preview" })).toBeUndefined();
		expect(openAIModelFromApi({ id: "dall-e-3" })).toBeUndefined();
		const newGpt = openAIModelFromApi({ id: "gpt-6.5-luna" });
		expect(newGpt).toMatchObject({ id: "gpt-6.5-luna", provider: "openai-api", api: "openai-responses", reasoning: true });
	});

	it("refreshes Gemini models via x-goog-api-key with pagination, drops retired models, caches (0600), and omits fake $0 prices for new models", async () => {
		const { dir, config, credentials } = setup();
		await credentials.modify("google", async () => ({ type: "api_key", key: fakeGeminiKey() }));
		const seenUrls: string[] = [];
		const seenKeys: (string | null)[] = [];
		const fakeFetch: typeof fetch = async (input, init) => {
			const url = String(input);
			seenUrls.push(url);
			seenKeys.push(new Headers(init?.headers).get("x-goog-api-key"));
			if (!url.includes("pageToken=")) {
				return new Response(
					JSON.stringify({
						models: [
							{ name: "models/gemini-3.8-flash", inputTokenLimit: 1_048_576, outputTokenLimit: 65_536, supportedGenerationMethods: ["generateContent"], thinking: true },
							{ name: "models/text-embedding-004", supportedGenerationMethods: ["embedContent"] },
						],
						nextPageToken: "page2",
					}),
					{ status: 200, headers: { "content-type": "application/json" } },
				);
			}
			return new Response(
				JSON.stringify({
					models: [
						{ name: "models/gemini-4-flash-lite", displayName: "Gemini 4 Flash Lite", inputTokenLimit: 1_048_576, outputTokenLimit: 65_536, supportedGenerationMethods: ["generateContent"], thinking: true },
					],
				}),
				{ status: 200, headers: { "content-type": "application/json" } },
			);
		};

		const sources: SummarySources = { ...summarySources(config, credentials), fetchProvider: fakeFetch };
		const refreshed = await refreshProviderModels(sources, "google");
		expect(refreshed).toEqual({ refreshed: true });
		expect(seenUrls).toEqual([
			"https://generativelanguage.googleapis.com/v1beta/models?pageSize=200",
			"https://generativelanguage.googleapis.com/v1beta/models?pageSize=200&pageToken=page2",
		]);
		// Key travels in header, never in the URL.
		expect(seenUrls.every((u) => !u.includes(fakeGeminiKey()))).toBe(true);
		expect(seenKeys).toEqual([fakeGeminiKey(), fakeGeminiKey()]);

		const listed = listModels(sources, "google");
		expect(listed.map((m) => m.id)).toEqual(["gemini-3.8-flash", "gemini-4-flash-lite"]);
		// Retired built-in models (like gemini-2.5-flash-lite) are no longer listed.
		expect(listed.some((m) => m.id === "gemini-2.5-flash-lite")).toBe(false);
		// Known built-in keeps its price; brand-new model omits price instead of displaying $0.00.
		expect(listed.find((m) => m.id === "gemini-3.8-flash")?.price).toEqual({ input: 0.75, output: 3.75 });
		expect(listed.find((m) => m.id === "gemini-4-flash-lite")?.price).toBeUndefined();

		// Cached privately (0600) and visible offline on restart.
		expect(statSync(join(dir, "provider-models.json")).mode & 0o777).toBe(0o600);
		expect(readCachedProviderModels(dir).google?.map((m) => m.id)).toEqual(["gemini-3.8-flash", "gemini-4-flash-lite"]);
		const reloaded = createAgentModels({ credentials, providers: config.providers, dataDir: dir });
		expect(reloaded.getModel("google", "gemini-4-flash-lite")).toBeDefined();
	});

	it("refreshes Anthropic and OpenAI (API key) models, and falls back quietly on errors", async () => {
		const { dir, config, credentials } = setup();
		await credentials.modify("anthropic", async () => ({ type: "api_key", key: fakeAnthropicKey() }));
		await credentials.modify("openai-api", async () => ({ type: "api_key", key: fakeOpenAIKey() }));
		const fakeFetch: typeof fetch = async (input, init) => {
			const url = String(input);
			const headers = new Headers(init?.headers);
			if (url.startsWith("https://api.anthropic.com/")) {
				expect(headers.get("x-api-key")).toBe(fakeAnthropicKey());
				expect(headers.get("anthropic-version")).toBe("2023-06-01");
				return new Response(
					JSON.stringify({ data: [{ id: "claude-haiku-5-5" }, { id: "claude-haiku-6-0", display_name: "Claude Haiku 6.0" }], has_more: false }),
					{ status: 200, headers: { "content-type": "application/json" } },
				);
			}
			expect(headers.get("authorization")).toBe(`Bearer ${fakeOpenAIKey()}`);
			return new Response(
				JSON.stringify({ data: [{ id: "gpt-6-luna" }, { id: "gpt-6.5-luna" }, { id: "whisper-1" }, { id: "text-embedding-3-large" }] }),
				{ status: 200, headers: { "content-type": "application/json" } },
			);
		};

		const sources: SummarySources = { ...summarySources(config, credentials), fetchProvider: fakeFetch };
		expect(await refreshProviderModels(sources, "anthropic")).toEqual({ refreshed: true });
		expect(listModels(sources, "anthropic").map((m) => m.id)).toEqual(["claude-haiku-5-5", "claude-haiku-6-0"]);

		expect(await refreshProviderModels(sources, "openai-api")).toEqual({ refreshed: true });
		expect(listModels(sources, "openai-api").map((m) => m.id)).toEqual(["gpt-6-luna", "gpt-6.5-luna"]);

		// Both providers share provider-models.json without overwriting each other.
		const cached = readCachedProviderModels(dir);
		expect(cached.anthropic?.map((m) => m.id)).toEqual(["claude-haiku-5-5", "claude-haiku-6-0"]);
		expect(cached["openai-api"]?.map((m) => m.id)).toEqual(["gpt-6-luna", "gpt-6.5-luna"]);

		// On HTTP error, returns a plain warning note and leaves built-in models usable.
		await credentials.modify("google", async () => ({ type: "api_key", key: fakeGeminiKey() }));
		const failing: SummarySources = {
			...summarySources(config, credentials),
			fetchProvider: async () => new Response("nope", { status: 503 }),
		};
		const res = await refreshProviderModels(failing, "google");
		expect(res).toEqual({ refreshed: false, note: "couldn't refresh Gemini models; showing built-in list" });
		expect(listModels(failing, "google").length).toBeGreaterThan(0);
	});
});
