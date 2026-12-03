import type { Usage } from "@earendil-works/pi-ai";

export type AgyUsage = Partial<Pick<Usage, "input" | "output" | "cacheRead" | "cacheWrite">>;

export type AgyCliEvent =
	| { type: "init"; conversationId: string; model?: string }
	| { type: "textDelta"; text: string }
	| { type: "usage"; usage: AgyUsage }
	| { type: "resultSuccess"; response: string; usage: AgyUsage }
	| { type: "resultError"; message: string };

type RawUsage = {
	input_tokens?: number | null;
	output_tokens?: number | null;
	thinking_tokens?: number | null;
	cache_read_tokens?: number | null;
};

type RawLine = {
	event?: string;
	conversation_id?: string;
	init?: { model?: string };
	step_update?: {
		step_type?: string;
		state?: string;
		text_delta?: string;
		usage?: RawUsage;
	};
	result?: {
		status?: string;
		response?: string;
		error?: string;
		usage?: RawUsage;
	};
};

function toUsage(raw?: RawUsage): AgyUsage {
	if (!raw) return {};
	const usage: AgyUsage = {};
	if (typeof raw.input_tokens === "number") usage.input = raw.input_tokens;
	if (typeof raw.output_tokens === "number") usage.output = raw.output_tokens;
	if (typeof raw.cache_read_tokens === "number") usage.cacheRead = raw.cache_read_tokens;
	return usage;
}

export function parseAgyCliLine(line: string): AgyCliEvent[] {
	let parsed: unknown;
	try {
		parsed = JSON.parse(line);
	} catch {
		return [];
	}
	if (!parsed || typeof parsed !== "object") return [];
	const raw = parsed as RawLine;

	if (raw.event === "init") {
		return [{
			type: "init",
			conversationId: raw.conversation_id ?? "",
			model: raw.init?.model,
		}];
	}

	if (raw.event === "step_update" && raw.step_update) {
		const events: AgyCliEvent[] = [];
		const update = raw.step_update;
		if (update.step_type === "agent_response" && typeof update.text_delta === "string" && update.text_delta.length > 0) {
			events.push({ type: "textDelta", text: update.text_delta });
		}
		if (update.usage) {
			events.push({ type: "usage", usage: toUsage(update.usage) });
		}
		return events;
	}

	if (raw.event === "result" && raw.result) {
		if (raw.result.status && raw.result.status !== "SUCCESS") {
			return [{
				type: "resultError",
				message: raw.result.error || `Antigravity CLI failed (${raw.result.status})`,
			}];
		}
		return [{
			type: "resultSuccess",
			response: typeof raw.result.response === "string" ? raw.result.response : "",
			usage: toUsage(raw.result.usage),
		}];
	}

	return [];
}
