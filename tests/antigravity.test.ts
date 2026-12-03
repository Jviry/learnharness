import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { parseAgyCliLine } from "../src/agent/antigravity/cli-events.ts";
import { inspectAntigravityInstallation } from "../src/agent/antigravity/installation.ts";
import { deleteSavedAgyConversationId, readSavedAgyConversationId, saveAgyConversationId } from "../src/agent/antigravity/sessions.ts";
import { resolveAgyModelId } from "../src/agent/antigravity/stream.ts";
import { createAgyToolBridge } from "../src/agent/antigravity/tool-bridge.ts";

test("parseAgyCliLine parses init, text deltas, usage, and result", () => {
	assert.deepEqual(
		parseAgyCliLine(JSON.stringify({ event: "init", conversation_id: "c1", init: { model: "gemini-4-neon-medium" } })),
		[{ type: "init", conversationId: "c1", model: "gemini-4-neon-medium" }],
	);

	assert.deepEqual(
		parseAgyCliLine(JSON.stringify({
			event: "step_update",
			step_update: { step_type: "agent_response", state: "ACTIVE", text_delta: "Hello" },
		})),
		[{ type: "textDelta", text: "Hello" }],
	);

	assert.deepEqual(
		parseAgyCliLine(JSON.stringify({
			event: "result",
			result: { status: "SUCCESS", response: "Hello\n", usage: { input_tokens: 100, output_tokens: 20, cache_read_tokens: 50 } },
		})),
		[{ type: "resultSuccess", response: "Hello\n", usage: { input: 100, output: 20, cacheRead: 50 } }],
	);

	assert.deepEqual(
		parseAgyCliLine(JSON.stringify({
			event: "result",
			result: { status: "ERROR", error: "quota exceeded" },
		})),
		[{ type: "resultError", message: "quota exceeded" }],
	);
});

test("resolveAgyModelId maps base models and thinking levels", () => {
	assert.equal(resolveAgyModelId("gemini-4-neon", "medium"), "gemini-4-neon-medium");
	assert.equal(resolveAgyModelId("gemini-4-neon", "xhigh"), "gemini-4-neon-xhigh");
	assert.equal(resolveAgyModelId("gemini-4-carbon", "xhigh"), "gemini-4-carbon-high");
	assert.equal(resolveAgyModelId("claude-opus-5-5", "low"), "claude-opus-5-5-low");
	assert.equal(resolveAgyModelId("gemini-4-neon-high", "low"), "gemini-4-neon-high");
});

test("inspectAntigravityInstallation classifies version states", async () => {
	const ok = await inspectAntigravityInstallation(() => "/usr/local/bin/agy", async () => "1.5.22\n");
	assert.equal(ok.state, "meets-minimum");
	assert.equal(ok.version, "1.5.22");

	const old = await inspectAntigravityInstallation(() => "/usr/local/bin/agy", async () => "1.4.0\n");
	assert.equal(old.state, "update-required");

	const missing = await inspectAntigravityInstallation(() => null, async () => "1.5.22");
	assert.equal(missing.state, "not-found");
});

test("createAgyToolBridge enforces bearer auth and holds/resolves tool calls", async () => {
	let receivedCallId = "";
	const bridge = await createAgyToolBridge(
		[{ name: "ping", description: "Ping test", parameters: { type: "object", properties: { msg: { type: "string" } } } }],
		(call) => {
			receivedCallId = call.id;
			assert.equal(call.name, "ping");
			assert.deepEqual(call.arguments, { msg: "hi" });
			setTimeout(() => {
				bridge.resolveToolCall(call.id, {
					role: "toolResult",
					toolCallId: call.id,
					toolName: "ping",
					content: [{ type: "text", text: "pong:hi" }],
					isError: false,
					timestamp: Date.now(),
				});
			}, 10);
		},
	);

	try {
		const config = JSON.parse(bridge.mcpConfigJson) as {
			mcpServers: { learnharness: { url: string; headers: { Authorization: string } } };
		};
		const { url, headers } = config.mcpServers.learnharness;

		const unauth = await fetch(url, { method: "POST", body: "{}" });
		assert.equal(unauth.status, 401);

		const listRes = await fetch(url, {
			method: "POST",
			headers: { "Content-Type": "application/json", ...headers },
			body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
		});
		assert.equal(listRes.status, 200);
		const listJson = (await listRes.json()) as { result: { tools: { name: string }[] } };
		assert.equal(listJson.result.tools[0]?.name, "ping");

		const callRes = await fetch(url, {
			method: "POST",
			headers: { "Content-Type": "application/json", ...headers },
			body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "ping", arguments: { msg: "hi" } } }),
		});
		assert.equal(callRes.status, 200);
		const callJson = (await callRes.json()) as { result: { content: { type: string; text: string }[] } };
		assert.equal(callJson.result.content[0]?.text, "pong:hi");
		assert.ok(receivedCallId.startsWith("agy_tc_"));
	} finally {
		await bridge.close();
	}
});

test("saved Antigravity conversation IDs persist and delete cleanly", () => {
	const dir = mkdtempSync(join(tmpdir(), "agy-sessions-test-"));
	const file = join(dir, "antigravity-sessions.json");
	try {
		assert.equal(readSavedAgyConversationId("chat-1", file), null);
		saveAgyConversationId("chat-1", "conv-abc", file);
		assert.equal(readSavedAgyConversationId("chat-1", file), "conv-abc");
		deleteSavedAgyConversationId("chat-1", file);
		assert.equal(readSavedAgyConversationId("chat-1", file), null);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
