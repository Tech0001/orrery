import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parseConfig } from "../../src/agent/config.ts";
import { pickSummaryModel, type MenuUI } from "../../src/agent/compactor-menu.ts";
import { FileCredentialStore } from "../../src/agent/credentials.ts";
import { createAgentModels } from "../../src/agent/models.ts";
import { openRouterModelFromApi, readCachedOpenRouterModels, supportedThinkingLevels } from "../../src/agent/openrouter-models.ts";
import { explainFailure } from "../../src/agent/source-labels.ts";
import { listModels, refreshProviderModels, summarySources, type SummarySources } from "../../src/agent/summary-sources.ts";

const dirs: string[] = [];
afterEach(() => {
	for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function setup() {
	const dir = mkdtempSync(join(tmpdir(), "orrery-or-models-"));
	dirs.push(dir);
	const config = parseConfig(`data_dir = ${JSON.stringify(dir)}\n[agents.Atlas]\nfolder = "/w/atlas"\ncompactor_model = "openai/gpt-6.1-sol"\n`, dir);
	const credentials = new FileCredentialStore(config.credentialsPath);
	return { dir, config, credentials };
}

const fakeKey = () => "sk-" + "or-v1-testkey123";

describe("OpenRouter live model discovery and per-model effort levels", () => {
	it("parses supported_efforts, mandatory reasoning, and non-reasoning models", () => {
		const qwen = openRouterModelFromApi({
			id: "qwen/qwen3.8-27b",
			name: "Qwen: Qwen3.8 27B",
			context_length: 262144,
			pricing: { prompt: "0.00000006", completion: "0.00000196" },
			supported_parameters: ["reasoning", "reasoning_effort"],
			reasoning: { mandatory: false, supported_efforts: ["xhigh", "medium", "low", "none"] },
		});
		expect(qwen).toBeDefined();
		expect(supportedThinkingLevels(qwen!)).toEqual(["off", "low", "medium", "xhigh"]);
		expect(qwen?.cost).toMatchObject({ input: 0.06, output: 1.96 });

		const mandatory = openRouterModelFromApi({
			id: "vendor/always-think",
			supported_parameters: ["reasoning", "reasoning_effort"],
			reasoning: { mandatory: true, supported_efforts: ["low", "high", "none"] },
		});
		expect(supportedThinkingLevels(mandatory!)).toEqual(["low", "high"]);

		const plain = openRouterModelFromApi({
			id: "vendor/plain-chat",
			supported_parameters: ["temperature"],
		});
		expect(supportedThinkingLevels(plain!)).toEqual(["off"]);

		// Non-text models (rerank / embedding) are excluded.
		expect(openRouterModelFromApi({ id: "cohere/rerank-4", architecture: { output_modalities: ["embeddings"] } })).toBeUndefined();
	});

	it("refreshes OpenRouter models from /api/v1/models/user, caches them (0600) for offline restarts, and shows only supported efforts in the picker", async () => {
		const { dir, config, credentials } = setup();
		await credentials.modify("openrouter", async () => ({ type: "api_key", key: fakeKey() }));
		const seenUrls: string[] = [];
		const seenAuth: (string | null)[] = [];
		const fakeFetch: typeof fetch = async (input, init) => {
			seenUrls.push(String(input));
			seenAuth.push(new Headers(init?.headers).get("authorization"));
			return new Response(
				JSON.stringify({
					data: [
						{
							id: "qwen/qwen3.8-27b",
							name: "Qwen: Qwen3.8 27B",
							context_length: 262144,
							pricing: { prompt: "0.00000006", completion: "0.00000196" },
							supported_parameters: ["reasoning", "reasoning_effort"],
							reasoning: { mandatory: false, supported_efforts: ["xhigh", "medium", "low", "none"] },
						},
						{
							id: "vendor/brand-new-zdr",
							name: "Vendor: Brand New ZDR",
							context_length: 131072,
							pricing: { prompt: "0.0000001", completion: "0.0000002" },
							supported_parameters: ["temperature"],
						},
					],
				}),
				{ status: 200, headers: { "content-type": "application/json" } },
			);
		};
		const sources: SummarySources = { ...summarySources(config, credentials), fetchOpenRouter: fakeFetch };
		const refreshed = await refreshProviderModels(sources, "openrouter");
		expect(refreshed).toEqual({ refreshed: true });
		expect(seenUrls).toEqual(["https://openrouter.ai/api/v1/models/user"]);
		expect(seenAuth).toEqual([`Bearer ${fakeKey()}`]);
		// Only account-available models remain in the refreshed list (non-ZDR models dropped).
		const listed = listModels(sources, "openrouter");
		expect(listed.map((m) => m.id)).toEqual(["qwen/qwen3.8-27b", "vendor/brand-new-zdr"]);
		expect(listed[0]?.thinkingLevels).toEqual(["off", "low", "medium", "xhigh"]);
		expect(listed[1]?.thinkingLevels).toEqual(["off"]);

		// Cache file is private (0600) and a fresh offline createAgentModels knows the brand-new model.
		expect(statSync(join(dir, "openrouter-models.json")).mode & 0o777).toBe(0o600);
		expect(readCachedOpenRouterModels(dir).map((m) => m.id)).toEqual(["qwen/qwen3.8-27b", "vendor/brand-new-zdr"]);
		const reloaded = createAgentModels({ credentials, providers: config.providers, dataDir: dir });
		expect(reloaded.getModel("openrouter", "vendor/brand-new-zdr")).toBeDefined();

		// Picker offers only supported thinking levels for qwen3.8-27b.
		const prompts: { title: string; options: string[] }[] = [];
		const ui: MenuUI = {
			async select(title, options) {
				prompts.push({ title, options });
				if (title.includes("Summaries from")) return "API key";
				if (title.includes("OpenRouter model")) return options.find((o) => o.startsWith("qwen/qwen3.8-27b"));
				if (title.startsWith("Thinking")) return "xhigh";
				return options[0];
			},
			async input() {
				return "";
			},
		};
		const picked = await pickSummaryModel(ui, sources, { heading: "Atlas", thinking: "high", askThinking: true });
		expect(picked).toEqual({ choice: { provider: "openrouter", modelId: "qwen/qwen3.8-27b", thinking: "xhigh" } });
		const thinkingPrompt = prompts.find((p) => p.title.startsWith("Thinking"));
		expect(thinkingPrompt?.options).toEqual(["low", "off", "medium", "xhigh"]);

		// Picker skips the thinking prompt for a non-reasoning model and picks "off".
		const plainPrompts: string[] = [];
		const plainUi: MenuUI = {
			async select(title, options) {
				plainPrompts.push(title);
				if (title.includes("Summaries from")) return "API key";
				if (title.includes("OpenRouter model")) return options.find((o) => o.startsWith("vendor/brand-new-zdr"));
				return options[0];
			},
			async input() {
				return "";
			},
		};
		const plainPicked = await pickSummaryModel(plainUi, sources, { heading: "Atlas", thinking: "low", askThinking: true });
		expect(plainPicked).toEqual({ choice: { provider: "openrouter", modelId: "vendor/brand-new-zdr", thinking: "off" } });
		expect(plainPrompts.some((t) => t.startsWith("Thinking"))).toBe(false);
	});

	it("falls back cleanly to the built-in catalog when OpenRouter refresh fails", async () => {
		const { config, credentials } = setup();
		await credentials.modify("openrouter", async () => ({ type: "api_key", key: fakeKey() }));
		const sources: SummarySources = {
			...summarySources(config, credentials),
			fetchOpenRouter: async () => new Response("down", { status: 503 }),
		};
		const before = listModels(sources, "openrouter").length;
		expect(before).toBeGreaterThan(50);
		const result = await refreshProviderModels(sources, "openrouter");
		expect(result.refreshed).toBe(false);
		expect(result.note).toMatch(/couldn't refresh OpenRouter models/);
		expect(listModels(sources, "openrouter").length).toBe(before);
	});

	it("explains OpenRouter ZDR / data-policy and parameter 404s instead of hiding them behind 'not available'", () => {
		expect(explainFailure("openrouter", "404 No endpoints found matching your data policy (Zero data retention).")).toBe(
			"no OpenRouter endpoint matches your privacy/data policy (e.g. ZDR)",
		);
		expect(explainFailure("openrouter", "404 No endpoints found that can handle the requested parameters.")).toBe(
			"404 No endpoints found that can handle the requested parameters.",
		);
		expect(explainFailure("openrouter", "404 Model not found")).toBe("this model isn't available on OpenRouter");
	});
});
