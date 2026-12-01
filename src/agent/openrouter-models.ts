/**
 * Live OpenRouter model catalog: fetches `/api/v1/models/user` with the user's OpenRouter key so the summary picker
 * reflects their account's privacy/ZDR and provider settings plus each model's live `reasoning.supported_efforts`, and
 * caches the result in `<dataDir>/openrouter-models.json` so restarts work offline without network calls at startup.
 */

import { join } from "node:path";
import type { Model } from "@earendil-works/pi-ai/compat";
import { THINKING_LEVELS, type ThinkingLevel } from "./config.ts";
import { readPrivate, writePrivate } from "./private-file.ts";

const CACHE_FILE = "openrouter-models.json";
const CACHE_MAX_BYTES = 2 * 1024 * 1024;
const OPENROUTER_BASE = "https://openrouter.ai";
const OPENROUTER_API_BASE = "https://openrouter.ai/api/v1";
const FETCH_TIMEOUT_MS = 8_000;

export type OpenRouterModel = Model<"openai-completions">;

/** Supported thinking levels for any pi-ai model, matching pi-ai's clampThinkingLevel / getSupportedThinkingLevels. */
export function supportedThinkingLevels(model: {
	readonly reasoning?: boolean;
	readonly thinkingLevelMap?: Readonly<Record<string, string | null | undefined>>;
}): readonly ThinkingLevel[] {
	if (!model.reasoning) return ["off"];
	return THINKING_LEVELS.filter((level) => {
		const mapped = model.thinkingLevelMap?.[level];
		if (mapped === null) return false;
		if (level === "xhigh" || level === "max") return mapped !== undefined;
		return true;
	});
}

interface RawOpenRouterModel {
	readonly id?: unknown;
	readonly name?: unknown;
	readonly context_length?: unknown;
	readonly architecture?: { readonly input_modalities?: unknown; readonly output_modalities?: unknown } | null;
	readonly pricing?: {
		readonly prompt?: unknown;
		readonly completion?: unknown;
		readonly input_cache_read?: unknown;
		readonly input_cache_write?: unknown;
	} | null;
	readonly top_provider?: { readonly context_length?: unknown; readonly max_completion_tokens?: unknown } | null;
	readonly supported_parameters?: unknown;
	readonly reasoning?: {
		readonly mandatory?: unknown;
		readonly supported_efforts?: unknown;
	} | null;
}

const VALID_LEVELS = new Set<string>(THINKING_LEVELS);

function positiveInt(value: unknown): number | undefined {
	const n = typeof value === "number" ? value : typeof value === "string" ? Number(value) : Number.NaN;
	return Number.isFinite(n) && n > 0 ? Math.floor(n) : undefined;
}

function perMillion(value: unknown): number | undefined {
	const n = typeof value === "number" ? value : typeof value === "string" ? Number(value) : Number.NaN;
	if (!Number.isFinite(n) || n < 0) return undefined;
	return Number((n * 1_000_000).toPrecision(12));
}

/** Converts OpenRouter's `reasoning` metadata into `{ reasoning, thinkingLevelMap }` for pi-ai. */
function reasoningSpec(
	raw: RawOpenRouterModel,
	existing?: Model<string>,
): { readonly reasoning: boolean; readonly thinkingLevelMap?: Partial<Record<ThinkingLevel, string | null>> } {
	const params = Array.isArray(raw.supported_parameters) ? raw.supported_parameters.filter((p): p is string => typeof p === "string") : [];
	const info = raw.reasoning && typeof raw.reasoning === "object" ? raw.reasoning : undefined;
	const hasReasoning = info !== undefined || params.includes("reasoning");
	if (!hasReasoning) return { reasoning: false };
	const mandatory = info?.mandatory === true;
	const rawEfforts = Array.isArray(info?.supported_efforts) ? info.supported_efforts.filter((e): e is string => typeof e === "string") : [];
	if (rawEfforts.length > 0) {
		const supported = new Map<ThinkingLevel, string>();
		for (const effort of rawEfforts) {
			if (effort === "none") {
				if (!mandatory) supported.set("off", "none");
			} else if (VALID_LEVELS.has(effort) && effort !== "off") {
				supported.set(effort as ThinkingLevel, effort);
			}
		}
		if (supported.size > 0) {
			const map: Partial<Record<ThinkingLevel, string | null>> = {};
			for (const level of THINKING_LEVELS) {
				map[level] = supported.get(level) ?? null;
			}
			return { reasoning: true, thinkingLevelMap: map };
		}
	}
	if (mandatory) {
		const prev = existing?.thinkingLevelMap as Partial<Record<ThinkingLevel, string | null>> | undefined;
		return { reasoning: true, thinkingLevelMap: { ...prev, off: null } };
	}
	const prev = existing?.thinkingLevelMap as Partial<Record<ThinkingLevel, string | null>> | undefined;
	return prev === undefined ? { reasoning: true } : { reasoning: true, thinkingLevelMap: prev };
}

/** Converts one `/api/v1/models/user` entry into a pi-ai OpenRouter model, preserving compat from `existing` when known. */
export function openRouterModelFromApi(raw: RawOpenRouterModel, existing?: Model<string>): OpenRouterModel | undefined {
	if (typeof raw.id !== "string" || raw.id.trim() === "") return undefined;
	const id = raw.id.trim();
	const outModalities = raw.architecture?.output_modalities;
	if (Array.isArray(outModalities) && outModalities.length > 0 && !outModalities.includes("text")) return undefined;
	const inModalities = raw.architecture?.input_modalities;
	const input: ("text" | "image")[] = Array.isArray(inModalities) && inModalities.includes("image") ? ["text", "image"] : ["text"];
	const contextWindow = positiveInt(raw.context_length) ?? positiveInt(raw.top_provider?.context_length) ?? existing?.contextWindow ?? 128_000;
	const maxTokens = positiveInt(raw.top_provider?.max_completion_tokens) ?? existing?.maxTokens ?? Math.min(16_384, contextWindow);
	const pricing = raw.pricing;
	const cost = {
		input: perMillion(pricing?.prompt) ?? existing?.cost.input ?? 0,
		output: perMillion(pricing?.completion) ?? existing?.cost.output ?? 0,
		cacheRead: perMillion(pricing?.input_cache_read) ?? existing?.cost.cacheRead ?? 0,
		cacheWrite: perMillion(pricing?.input_cache_write) ?? existing?.cost.cacheWrite ?? 0,
	};
	const { reasoning, thinkingLevelMap } = reasoningSpec(raw, existing);
	const compat = existing?.compat ?? {
		thinkingFormat: "openrouter" as const,
		supportsStrictMode: true,
		sendSessionAffinityHeaders: true,
	};
	return {
		id,
		name: typeof raw.name === "string" && raw.name.trim() !== "" ? raw.name.trim() : existing?.name ?? id,
		api: "openai-completions",
		provider: "openrouter",
		baseUrl: existing?.baseUrl ?? OPENROUTER_API_BASE,
		reasoning,
		input,
		cost,
		contextWindow,
		maxTokens,
		...(thinkingLevelMap === undefined ? {} : { thinkingLevelMap }),
		compat: compat as OpenRouterModel["compat"],
	};
}

export interface FetchOpenRouterOptions {
	readonly builtin?: readonly Model<string>[];
	readonly baseUrl?: string;
	readonly fetch?: typeof fetch;
	readonly timeoutMs?: number;
}

/**
 * Queries OpenRouter's authenticated `/api/v1/models/user` endpoint, which returns only models allowed by the account's
 * privacy/ZDR settings, provider preferences and guardrails, along with live pricing and reasoning effort metadata.
 * Returns `undefined` in offline Vitest runs without an injected `fetch` or `ORRERY_OPENROUTER_URL`.
 */
export async function fetchOpenRouterUserModels(apiKey: string, options: FetchOpenRouterOptions = {}): Promise<OpenRouterModel[] | undefined> {
	const base = (options.baseUrl ?? process.env.ORRERY_OPENROUTER_URL ?? OPENROUTER_BASE).replace(/\/+$/, "");
	if (options.fetch === undefined && process.env.VITEST === "true" && options.baseUrl === undefined && !process.env.ORRERY_OPENROUTER_URL) {
		return undefined;
	}
	const runFetch = options.fetch ?? fetch;
	const response = await runFetch(`${base}/api/v1/models/user`, {
		method: "GET",
		headers: { Authorization: `Bearer ${apiKey}` },
		signal: AbortSignal.timeout(options.timeoutMs ?? FETCH_TIMEOUT_MS),
	});
	if (!response.ok) throw new Error(`OpenRouter models request failed (HTTP ${response.status})`);
	const body = (await response.json()) as { data?: unknown };
	if (!Array.isArray(body?.data)) throw new Error("OpenRouter models response had no data array");
	const byId = new Map((options.builtin ?? []).map((m) => [m.id, m]));
	const out: OpenRouterModel[] = [];
	const seen = new Set<string>();
	for (const item of body.data) {
		if (typeof item !== "object" || item === null) continue;
		const raw = item as RawOpenRouterModel;
		const id = typeof raw.id === "string" ? raw.id.trim() : "";
		if (id === "" || seen.has(id)) continue;
		const converted = openRouterModelFromApi(raw, byId.get(id));
		if (converted !== undefined) {
			seen.add(id);
			out.push(converted);
		}
	}
	return out;
}

/** Reads previously cached live OpenRouter models from `<dataDir>/openrouter-models.json` (fail-open: empty array). */
export function readCachedOpenRouterModels(dataDir: string | undefined): OpenRouterModel[] {
	if (dataDir === undefined) return [];
	try {
		const parsed = JSON.parse(readPrivate(join(dataDir, CACHE_FILE), CACHE_MAX_BYTES)) as unknown;
		if (!Array.isArray(parsed)) return [];
		return parsed.filter(
			(m): m is OpenRouterModel =>
				typeof m === "object" &&
				m !== null &&
				typeof (m as { id?: unknown }).id === "string" &&
				(m as { provider?: unknown }).provider === "openrouter" &&
				(m as { api?: unknown }).api === "openai-completions",
		);
	} catch {
		return [];
	}
}

/** Writes the live OpenRouter model list to `<dataDir>/openrouter-models.json` (mode 0600, best-effort). */
export function writeCachedOpenRouterModels(dataDir: string | undefined, models: readonly OpenRouterModel[]): void {
	if (dataDir === undefined) return;
	try {
		writePrivate(join(dataDir, CACHE_FILE), `${JSON.stringify(models)}\n`);
	} catch {
		// Cache is best-effort: read-only dataDir or race leaves the built-in list usable.
	}
}

/** Merges `cached` OpenRouter models over `builtin`, keeping all built-in entries plus any newer cached entries. */
export function mergeOpenRouterModels(builtin: readonly Model<string>[], cached: readonly OpenRouterModel[]): Model<string>[] {
	if (cached.length === 0) return [...builtin];
	const byId = new Map<string, Model<string>>(builtin.map((m) => [m.id, m]));
	for (const model of cached) byId.set(model.id, model);
	return [...byId.values()];
}
