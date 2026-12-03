import { createProvider, type Api, type Model, type Provider, type SimpleStreamOptions, type StreamFunction } from "@earendil-works/pi-ai";

import { ANTIGRAVITY_API, ANTIGRAVITY_PROVIDER } from "./constants.ts";

const SHARED_MODEL_FIELDS = {
	api: ANTIGRAVITY_API,
	provider: ANTIGRAVITY_PROVIDER,
	baseUrl: "",
	input: ["text", "image"] as ("text" | "image")[],
	// Placeholders: the Antigravity CLI's own auth/subscription determines billing.
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	reasoning: true,
	contextWindow: 1_000_000,
	maxTokens: 65_536,
};

const XHIGH_THINKING_MAP = {
	off: null,
	minimal: null,
	low: "low",
	medium: "medium",
	high: "high",
	xhigh: "xhigh",
	max: null,
} as const;

const HIGH_THINKING_MAP = {
	off: null,
	minimal: null,
	low: "low",
	medium: "medium",
	high: "high",
	xhigh: null,
	max: null,
} as const;

export const ANTIGRAVITY_MODELS: readonly Model<Api>[] = [
	{ ...SHARED_MODEL_FIELDS, id: "gemini-4-neon", name: "Gemini 4 Neon", thinkingLevelMap: XHIGH_THINKING_MAP },
	{ ...SHARED_MODEL_FIELDS, id: "gemini-4-carbon", name: "Gemini 4 Carbon", thinkingLevelMap: HIGH_THINKING_MAP },
	{ ...SHARED_MODEL_FIELDS, id: "gemini-4-hydrogen", name: "Gemini 4 Hydrogen", thinkingLevelMap: XHIGH_THINKING_MAP },
	{ ...SHARED_MODEL_FIELDS, id: "claude-opus-5-5", name: "Claude Opus 5.5 (Antigravity)", thinkingLevelMap: HIGH_THINKING_MAP },
	{ ...SHARED_MODEL_FIELDS, id: "claude-sonnet-5-5", name: "Claude Sonnet 5.5 (Antigravity)", thinkingLevelMap: HIGH_THINKING_MAP },
];

type AgyTier = "low" | "medium" | "high" | "xhigh";
const TIER_SUFFIX = /^(.*)-(low|medium|high|xhigh)$/;
const LABEL_TIER_SUFFIX = /\s*\((Low|Medium|High|XHigh)\)\s*$/i;

/**
 * Parses `agy models` stdout into grouped LearnHarness Model entries with exact
 * supported thinking levels (hiding unsupported tiers from the picker).
 */
export function parseAgyModelsOutput(stdout: string): Model<Api>[] {
	const grouped = new Map<string, { name: string; tiers: Set<AgyTier> }>();
	const standalone: Model<Api>[] = [];

	// Strip carriage-return spinner frames before splitting lines.
	const cleaned = stdout.replace(/\r[^\n]*\r/g, "\r");
	for (const rawLine of cleaned.split(/\r?\n/)) {
		const line = rawLine.replace(/^[^\x20-\x7e]*Fetching available models\.\.\.\s*/i, "").trim();
		if (!line) continue;
		const match = /^([a-z0-9][a-z0-9._-]*)\s+(.+)$/i.exec(line);
		if (!match) continue;
		const id = match[1]!;
		const label = match[2]!.trim();

		const tierMatch = TIER_SUFFIX.exec(id);
		if (tierMatch) {
			const baseId = tierMatch[1]!;
			const tier = tierMatch[2] as AgyTier;
			const baseName = label.replace(LABEL_TIER_SUFFIX, "").trim() || baseId;
			const existing = grouped.get(baseId);
			if (existing) {
				existing.tiers.add(tier);
			} else {
				grouped.set(baseId, { name: baseName, tiers: new Set([tier]) });
			}
		} else {
			standalone.push({
				...SHARED_MODEL_FIELDS,
				id,
				name: label,
				reasoning: false,
				thinkingLevelMap: { off: "off", minimal: null, low: null, medium: null, high: null, xhigh: null, max: null },
			});
		}
	}

	const models: Model<Api>[] = [];
	for (const [id, { name, tiers }] of grouped.entries()) {
		models.push({
			...SHARED_MODEL_FIELDS,
			id,
			name: id.startsWith("claude-") && !name.includes("Antigravity") ? `${name} (Antigravity)` : name,
			thinkingLevelMap: {
				off: null,
				minimal: null,
				low: tiers.has("low") ? "low" : null,
				medium: tiers.has("medium") ? "medium" : null,
				high: tiers.has("high") ? "high" : null,
				xhigh: tiers.has("xhigh") ? "xhigh" : null,
				max: null,
			},
		});
	}

	return [...models, ...standalone];
}

const DISCOVERED_KEY = Symbol.for("lh.antigravity-discovered-models");
const agyGlobal = globalThis as typeof globalThis & { [DISCOVERED_KEY]?: readonly Model<Api>[] };

export function setDiscoveredAntigravityModels(models: readonly Model<Api>[]): void {
	if (models.length > 0) {
		agyGlobal[DISCOVERED_KEY] = models;
	}
}

export function getAntigravityModels(): readonly Model<Api>[] {
	const discovered = agyGlobal[DISCOVERED_KEY];
	return discovered && discovered.length > 0 ? discovered : ANTIGRAVITY_MODELS;
}

export function createAntigravityProvider(streamSimple: StreamFunction<Api, SimpleStreamOptions>): Provider {
	const base = createProvider({
		id: ANTIGRAVITY_PROVIDER,
		name: "Antigravity",
		auth: { apiKey: { name: "Antigravity CLI", resolve: async () => ({ auth: {}, source: "agy CLI" }) } },
		models: ANTIGRAVITY_MODELS,
		api: { stream: streamSimple, streamSimple },
	});
	return {
		...base,
		getModels: () => [...getAntigravityModels()],
		getAllModels: () => [...getAntigravityModels()],
	};
}
