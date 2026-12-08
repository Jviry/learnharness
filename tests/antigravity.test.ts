import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { parseAgyCliLine } from "../src/agent/antigravity/cli-events.ts";
import { inspectAntigravityInstallation } from "../src/agent/antigravity/installation.ts";
import { parseAgyModelsOutput } from "../src/agent/antigravity/provider.ts";
import {
	canResumeSavedAgySession,
	deleteSavedAgySession,
	formatAgyConversationTitle,
	readSavedAgySession,
	saveAgySession,
	updateSavedAgySessionTitle,
} from "../src/agent/antigravity/sessions.ts";
import { createAttachmentWriter, materializeToolResultImages, resolveAgyModelId } from "../src/agent/antigravity/stream.ts";
import { createAgyToolBridge } from "../src/agent/antigravity/tool-bridge.ts";
import { evaluateToolGuard, LEARNHARNESS_EAGER_TOOL_PREFIX, LEARNHARNESS_MCP_SERVER_NAME } from "../src/agent/antigravity/tool-guard.ts";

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

test("parseAgyModelsOutput groups tiered models and hides unsupported thinking levels", () => {
	const raw = [
		"\r⠋ Fetching available models...\rgemini-4-neon-high             Gemini 4 Neon (High)",
		"gemini-4-neon-xhigh            Gemini 4 Neon (XHigh)",
		"gemini-4-neon-medium           Gemini 4 Neon (Medium)",
		"gemini-4-neon-low              Gemini 4 Neon (Low)",
		"gemini-4-carbon-medium         Gemini 4 Carbon (Medium)",
		"gemini-4-carbon-high           Gemini 4 Carbon (High)",
		"gemini-4-carbon-low            Gemini 4 Carbon (Low)",
		"claude-opus-5-5-high           Claude Opus 5.5 (High)",
	].join("\n");

	const models = parseAgyModelsOutput(raw);
	const neon = models.find((m) => m.id === "gemini-4-neon");
	const carbon = models.find((m) => m.id === "gemini-4-carbon");
	const opus = models.find((m) => m.id === "claude-opus-5-5");

	assert.equal(neon?.name, "Gemini 4 Neon");
	assert.equal(neon?.thinkingLevelMap?.xhigh, "xhigh");
	assert.equal(neon?.thinkingLevelMap?.max, null);

	assert.equal(carbon?.name, "Gemini 4 Carbon");
	assert.equal(carbon?.thinkingLevelMap?.high, "high");
	assert.equal(carbon?.thinkingLevelMap?.xhigh, null);
	assert.equal(carbon?.thinkingLevelMap?.max, null);

	assert.equal(opus?.name, "Claude Opus 5.5 (Antigravity)");
	assert.equal(opus?.thinkingLevelMap?.low, null);
	assert.equal(opus?.thinkingLevelMap?.high, "high");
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

test("evaluateToolGuard allows LearnHarness MCP and attachments, denies everything else", () => {
	const attachmentsDir = "/tmp/antigravity-lh-123/attachments";
	const mcpSchemaDir = "/home/user/.gemini/antigravity-cli/mcp/learnharness_learnharness";

	assert.equal(
		evaluateToolGuard({ toolCall: { name: `${LEARNHARNESS_EAGER_TOOL_PREFIX}question`, args: {} } }, attachmentsDir, mcpSchemaDir).decision,
		"allow",
	);
	assert.equal(
		evaluateToolGuard({ toolCall: { name: "mcp_notion_search", args: {} } }, attachmentsDir, mcpSchemaDir).decision,
		"deny",
	);
	assert.equal(
		evaluateToolGuard({ toolCall: { name: "call_mcp_tool", args: { ServerName: LEARNHARNESS_MCP_SERVER_NAME } } }, attachmentsDir, mcpSchemaDir).decision,
		"allow",
	);
	assert.equal(
		evaluateToolGuard({ toolCall: { name: "call_mcp_tool", args: { ServerName: "notion" } } }, attachmentsDir, mcpSchemaDir).decision,
		"deny",
	);
	assert.equal(
		evaluateToolGuard({ toolCall: { name: "read_file", args: { Path: "/tmp/antigravity-lh-123/attachments/attachment-1.png" } } }, attachmentsDir, mcpSchemaDir).decision,
		"allow",
	);
	assert.equal(
		evaluateToolGuard({ toolCall: { name: "read_file", args: { Path: "/tmp/antigravity-lh-123/attachments/../../etc/passwd" } } }, attachmentsDir, mcpSchemaDir).decision,
		"deny",
	);
	assert.equal(
		evaluateToolGuard({ toolCall: { name: "run_command", args: { CommandLine: "rm -rf /" } } }, attachmentsDir, mcpSchemaDir).decision,
		"deny",
	);
	assert.equal(
		evaluateToolGuard({ toolCall: { name: "write_file", args: { Path: "/tmp/x" } } }, attachmentsDir, mcpSchemaDir).decision,
		"deny",
	);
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
		const listJson = (await listRes.json()) as { result: { tools: { name: string; _meta?: Record<string, unknown> }[] } };
		assert.equal(listJson.result.tools[0]?.name, "ping");
		assert.equal(listJson.result.tools[0]?._meta?.["antigravity/alwaysLoad"], true);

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

test("saved Antigravity sessions persist and validate --resume prefixes", () => {
	const dir = mkdtempSync(join(tmpdir(), "agy-sessions-test-"));
	const file = join(dir, "antigravity-sessions.json");
	try {
		assert.equal(readSavedAgySession("chat-1", file), null);
		saveAgySession("chat-1", { conversationId: "conv-abc", configHash: "cfg-1", prefixHashes: ["u:hi", "a:hello"] }, file);
		const saved = readSavedAgySession("chat-1", file);
		assert.equal(saved?.conversationId, "conv-abc");
		assert.deepEqual(saved?.prefixHashes, ["u:hi", "a:hello"]);

		// Valid next user turn
		assert.equal(canResumeSavedAgySession(saved, "cfg-1", ["u:hi", "a:hello", "u:next"], ["user", "assistant", "user"]), true);
		// Config/phase changed (e.g. Prober -> Teacher or model switch)
		assert.equal(canResumeSavedAgySession(saved, "cfg-2", ["u:hi", "a:hello", "u:next"], ["user", "assistant", "user"]), false);
		// Prefix edited or compacted
		assert.equal(canResumeSavedAgySession(saved, "cfg-1", ["u:edited", "a:hello", "u:next"], ["user", "assistant", "user"]), false);
		// Non-user trailing message
		assert.equal(canResumeSavedAgySession(saved, "cfg-1", ["u:hi", "a:hello", "a:retry"], ["user", "assistant", "assistant"]), false);

		assert.equal(formatAgyConversationTitle("Origin of Hydrosphere"), "[LearnHarness] Origin of Hydrosphere");
		assert.equal(formatAgyConversationTitle("[LearnHarness] Already prefixed"), "[LearnHarness] Already prefixed");
		assert.equal(formatAgyConversationTitle("   "), "[LearnHarness] Untitled session");
		updateSavedAgySessionTitle("chat-1", "Renamed Topic", file);
		assert.equal(readSavedAgySession("chat-1", file)?.title, "Renamed Topic");

		deleteSavedAgySession("chat-1", file);
		assert.equal(readSavedAgySession("chat-1", file), null);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("materializeToolResultImages saves tool-returned images into attachmentsDir for read_file", async () => {
	const dir = mkdtempSync(join(tmpdir(), "agy-attachments-test-"));
	const attachmentsDir = join(dir, "attachments");
	try {
		const writer = createAttachmentWriter(attachmentsDir);
		const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
		const result = await materializeToolResultImages({
			role: "toolResult",
			toolCallId: "tc-1",
			toolName: "read",
			content: [
				{ type: "text", text: "Read image file [image/png]" },
				{ type: "image", data: pngBytes.toString("base64"), mimeType: "image/png" },
			],
			isError: false,
			timestamp: Date.now(),
		}, writer);

		assert.equal(result.content.length, 2);
		assert.equal(result.content[0]?.type, "text");
		assert.equal(result.content[1]?.type, "text");
		const hint = result.content[1]?.type === "text" ? result.content[1].text : "";
		const expectedPath = join(attachmentsDir, "attachment-1.png");
		assert.ok(hint.includes(expectedPath));
		assert.ok(hint.includes("read_file"));
		assert.deepEqual(readFileSync(expectedPath), pngBytes);
		assert.equal(
			evaluateToolGuard({ toolCall: { name: "read_file", args: { Path: expectedPath } } }, attachmentsDir).decision,
			"allow",
		);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
