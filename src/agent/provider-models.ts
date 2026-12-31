/**
 * Live model catalog discovery for Gemini (`google`), Anthropic (`anthropic`), and OpenAI (`openai-api`): queries
 * each provider's `/models` endpoint with the user's saved API key so the summary picker drops retired models and
 * surfaces newly released ones without waiting for a `pi-ai` update, and caches the result in
 * `<dataDir>/provider-models.json` (mode 0600) so newly picked models still resolve offline on restart.
 */

import { join } from "node:path";
import type { Model } from "@earendil-works/pi-ai/compat";
import { readPrivate, writePrivate } from "./private-file.ts";

export type LiveProvider = "google" | "anthropic" | "openai-api";

const LIVE_PROVIDERS = new Set<string>(["google", "anthropic", "openai-api"]);
const CACHE_FILE = "provider-models.json";
const CACHE_MAX_BYTES = 2 * 1024 * 1024;
const FETCH_TIMEOUT_MS = 8_000;
const MAX_PAGES = 5;

const DEFAULT_BASE: Record<LiveProvider, string> = {
	google: "https://generativelanguage.googleapis.com/v1beta",
	anthropic: "https://api.anthropic.com",
	"openai-api": "https://api.openai.com/v1",
};

const NON_CHAT_GOOGLE = /(?:^|-)(?:embedding|aqa|imagen|veo|lyria|tts|audio|image|bisection|transcribe|computer-use)(?:$|-)/i;
const CHAT_OPENAI = /^(?:gpt-|o[1-9]|chatgpt-)/i;
const NON_CHAT_OPENAI = /(?:audio|realtime|tts|transcribe|image|dall-e|whisper|embedding|moderation|instruct|search|computer-use)/i;

export function isLiveProvider(provider: string): provider is LiveProvider {
	return LIVE_PROVIDERS.has(provider);
}

function positiveInt(value: unknown): number | undefined {
	const n = typeof value === "number" ? value : typeof value === "string" ? Number(value) : Number.NaN;
	return Number.isFinite(n) && n > 0 ? Math.floor(n) : undefined;
}

interface RawGeminiModel {
	readonly name?: unknown;
	readonly displayName?: unknown;
	readonly inputTokenLimit?: unknown;
	readonly outputTokenLimit?: unknown;
	readonly supportedGenerationMethods?: unknown;
	readonly thinking?: unknown;
}

/** Converts one Gemini `/v1beta/models` entry into a pi-ai `google` model, or undefined if not a text chat model. */
export function geminiModelFromApi(raw: RawGeminiModel, existing?: Model<string>): Model<string> | undefined {
	if (typeof raw.name !== "string") return undefined;
	const id = raw.name.trim().replace(/^models\//, "");
	if (id === "") return undefined;
	const methods = Array.isArray(raw.supportedGenerationMethods) ? raw.supportedGenerationMethods : [];
	if (methods.length > 0 && !methods.includes("generateContent")) return undefined;
	if (existing === undefined && NON_CHAT_GOOGLE.test(id)) return undefined;
	const contextWindow = positiveInt(raw.inputTokenLimit) ?? existing?.contextWindow ?? 1_048_576;
	const maxTokens = positiveInt(raw.outputTokenLimit) ?? existing?.maxTokens ?? 65_536;
	if (existing !== undefined) {
		return { ...existing, contextWindow, maxTokens };
	}
	const displayName = typeof raw.displayName === "string" && raw.displayName.trim() !== "" ? raw.displayName.trim() : id;
	return {
		id,
		name: displayName,
		api: "google-generative-ai",
		provider: "google",
		baseUrl: DEFAULT_BASE.google,
		reasoning: raw.thinking === true,
		input: ["text", "image"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow,
		maxTokens,
	};
}

interface RawAnthropicModel {
	readonly id?: unknown;
	readonly display_name?: unknown;
}

/** Converts one Anthropic `/v1/models` entry into a pi-ai `anthropic` model, keeping built-in pricing/thinking when known. */
export function anthropicModelFromApi(raw: RawAnthropicModel, existing?: Model<string>): Model<string> | undefined {
	if (typeof raw.id !== "string") return undefined;
	const id = raw.id.trim();
	if (id === "") return undefined;
	if (existing !== undefined) return { ...existing };
	const name = typeof raw.display_name === "string" && raw.display_name.trim() !== "" ? raw.display_name.trim() : id;
	return {
		id,
		name,
		api: "anthropic-messages",
		provider: "anthropic",
		baseUrl: DEFAULT_BASE.anthropic,
		reasoning: true,
		input: ["text", "image"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 200_000,
		maxTokens: 16_384,
	};
}

interface RawOpenAIModel {
	readonly id?: unknown;
}

/** Converts one OpenAI `/v1/models` entry into a pi-ai `openai-api` model, excluding non-chat/media models. */
export function openAIModelFromApi(raw: RawOpenAIModel, existing?: Model<string>): Model<string> | undefined {
	if (typeof raw.id !== "string") return undefined;
	const id = raw.id.trim();
	if (id === "") return undefined;
	if (existing !== undefined) return { ...existing, provider: "openai-api" };
	if (!CHAT_OPENAI.test(id) || NON_CHAT_OPENAI.test(id)) return undefined;
	return {
		id,
		name: id,
		api: "openai-responses",
		provider: "openai-api",
		baseUrl: DEFAULT_BASE["openai-api"],
		reasoning: /^(?:o[1-9]|gpt-[5-9])/.test(id),
		input: ["text", "image"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128_000,
		maxTokens: 16_384,
	};
}

export interface FetchProviderModelsOptions {
	readonly builtin?: readonly Model<string>[];
	readonly baseUrl?: string;
	readonly fetch?: typeof fetch;
	readonly timeoutMs?: number;
}

/**
 * Fetches live models for `provider` (`google`, `anthropic`, or `openai-api`). Returns `undefined` in offline Vitest
 * runs without an injected `fetch` or `baseUrl` override, or when the provider returns an empty list (letting the caller
 * keep the built-in list rather than blanking the picker).
 */
export async function fetchProviderModels(
	provider: LiveProvider,
	apiKey: string,
	options: FetchProviderModelsOptions = {},
): Promise<Model<string>[] | undefined> {
	if (options.fetch === undefined && process.env.VITEST === "true" && options.baseUrl === undefined) {
		return undefined;
	}
	const runFetch = options.fetch ?? fetch;
	const timeoutMs = options.timeoutMs ?? FETCH_TIMEOUT_MS;
	const base = (options.baseUrl ?? DEFAULT_BASE[provider]).replace(/\/+$/, "");
	const byId = new Map((options.builtin ?? []).map((m) => [m.id, m]));
	const out: Model<string>[] = [];
	const seen = new Set<string>();

	if (provider === "google") {
		let pageToken: string | undefined;
		for (let page = 0; page < MAX_PAGES; page++) {
			const url = pageToken
				? `${base}/models?pageSize=200&pageToken=${encodeURIComponent(pageToken)}`
				: `${base}/models?pageSize=200`;
			const response = await runFetch(url, {
				method: "GET",
				headers: { "x-goog-api-key": apiKey },
				signal: AbortSignal.timeout(timeoutMs),
			});
			if (!response.ok) throw new Error(`Gemini models request failed (HTTP ${response.status})`);
			const body = (await response.json()) as { models?: unknown; nextPageToken?: unknown };
			if (!Array.isArray(body?.models)) throw new Error("Gemini models response had no models array");
			for (const item of body.models) {
				if (typeof item !== "object" || item === null) continue;
				const raw = item as RawGeminiModel;
				const id = typeof raw.name === "string" ? raw.name.trim().replace(/^models\//, "") : "";
				if (id === "" || seen.has(id)) continue;
				const converted = geminiModelFromApi(raw, byId.get(id));
				if (converted !== undefined) {
					seen.add(id);
					out.push(converted);
				}
			}
			pageToken = typeof body.nextPageToken === "string" && body.nextPageToken !== "" ? body.nextPageToken : undefined;
			if (pageToken === undefined) break;
		}
		return out.length > 0 ? out : undefined;
	}

	if (provider === "anthropic") {
		let afterId: string | undefined;
		for (let page = 0; page < MAX_PAGES; page++) {
			const url = afterId
				? `${base}/v1/models?limit=100&after_id=${encodeURIComponent(afterId)}`
				: `${base}/v1/models?limit=100`;
			const response = await runFetch(url, {
				method: "GET",
				headers: { "x-api-key": apiKey, "anthropic-version": "2023-06-01" },
				signal: AbortSignal.timeout(timeoutMs),
			});
			if (!response.ok) throw new Error(`Anthropic models request failed (HTTP ${response.status})`);
			const body = (await response.json()) as { data?: unknown; has_more?: unknown; last_id?: unknown };
			if (!Array.isArray(body?.data)) throw new Error("Anthropic models response had no data array");
			for (const item of body.data) {
				if (typeof item !== "object" || item === null) continue;
				const raw = item as RawAnthropicModel;
				const id = typeof raw.id === "string" ? raw.id.trim() : "";
				if (id === "" || seen.has(id)) continue;
				const converted = anthropicModelFromApi(raw, byId.get(id));
				if (converted !== undefined) {
					seen.add(id);
					out.push(converted);
				}
			}
			afterId = body.has_more === true && typeof body.last_id === "string" && body.last_id !== "" ? body.last_id : undefined;
			if (afterId === undefined) break;
		}
		return out.length > 0 ? out : undefined;
	}

	// OpenAI API key (`openai-api`)
	const response = await runFetch(`${base}/models`, {
		method: "GET",
		headers: { Authorization: `Bearer ${apiKey}` },
		signal: AbortSignal.timeout(timeoutMs),
	});
	if (!response.ok) throw new Error(`OpenAI models request failed (HTTP ${response.status})`);
	const body = (await response.json()) as { data?: unknown };
	if (!Array.isArray(body?.data)) throw new Error("OpenAI models response had no data array");
	for (const item of body.data) {
		if (typeof item !== "object" || item === null) continue;
		const raw = item as RawOpenAIModel;
		const id = typeof raw.id === "string" ? raw.id.trim() : "";
		if (id === "" || seen.has(id)) continue;
		const converted = openAIModelFromApi(raw, byId.get(id));
		if (converted !== undefined) {
			seen.add(id);
			out.push(converted);
		}
	}
	return out.length > 0 ? out : undefined;
}

export type CachedProviderCatalog = Partial<Record<LiveProvider, Model<string>[]>>;

function validCachedModel(item: unknown, provider: LiveProvider): item is Model<string> {
	if (typeof item !== "object" || item === null) return false;
	const m = item as { id?: unknown; provider?: unknown; api?: unknown };
	return typeof m.id === "string" && m.id !== "" && m.provider === provider && typeof m.api === "string";
}

/** Reads previously cached live provider models from `<dataDir>/provider-models.json` (fail-open: empty object). */
export function readCachedProviderModels(dataDir: string | undefined): CachedProviderCatalog {
	if (dataDir === undefined) return {};
	try {
		const parsed = JSON.parse(readPrivate(join(dataDir, CACHE_FILE), CACHE_MAX_BYTES)) as unknown;
		if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return {};
		const result: CachedProviderCatalog = {};
		for (const provider of LIVE_PROVIDERS as Set<LiveProvider>) {
			const list = (parsed as Record<string, unknown>)[provider];
			if (Array.isArray(list)) {
				const clean = list.filter((item): item is Model<string> => validCachedModel(item, provider));
				if (clean.length > 0) result[provider] = clean;
			}
		}
		return result;
	} catch {
		return {};
	}
}

/** Updates one provider's cached live model list in `<dataDir>/provider-models.json` (mode 0600, best-effort). */
export function writeCachedProviderModels(dataDir: string | undefined, provider: LiveProvider, models: readonly Model<string>[]): void {
	if (dataDir === undefined) return;
	try {
		const existing = readCachedProviderModels(dataDir);
		const next: CachedProviderCatalog = { ...existing, [provider]: [...models] };
		writePrivate(join(dataDir, CACHE_FILE), `${JSON.stringify(next)}\n`);
	} catch {
		// Cache is best-effort: read-only dataDir or race leaves the built-in list usable.
	}
}

/** Merges cached live models over built-in ones so newly discovered models resolve offline without breaking older configs. */
export function mergeProviderModels(builtin: readonly Model<string>[], cached: readonly Model<string>[] | undefined): Model<string>[] {
	if (cached === undefined || cached.length === 0) return [...builtin];
	const byId = new Map<string, Model<string>>(builtin.map((m) => [m.id, m]));
	for (const model of cached) byId.set(model.id, model);
	return [...byId.values()];
}
