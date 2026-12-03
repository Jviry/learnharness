import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import * as http from "node:http";
import type { AddressInfo } from "node:net";

import type { ImageContent, JsonObject, TextContent, Tool, ToolResultMessage } from "@earendil-works/pi-ai";

const LOOPBACK_HOST = "127.0.0.1";
const TOKEN_BYTES = 32;

export type PendingAgyToolCall = {
	id: string;
	name: string;
	arguments: JsonObject;
};

type McpContentBlock =
	| { type: "text"; text: string }
	| { type: "image"; data: string; mimeType: string };

type CallToolResult = {
	content: McpContentBlock[];
	isError?: boolean;
};

export type AgySessionMeta = {
	lsAddress: string;
	csrfToken: string;
	conversationId: string;
};

export type AgyToolBridge = {
	mcpConfigJson: string;
	metaUrl: string;
	metaToken: string;
	resolveToolCall(callId: string, result: ToolResultMessage): boolean;
	hasPendingCall(callId: string): boolean;
	pendingCallIds(): string[];
	close(): Promise<void>;
};

function toMcpContent(block: TextContent | ImageContent): McpContentBlock {
	if (block.type === "text") return { type: "text", text: block.text };
	return { type: "image", data: block.data, mimeType: block.mimeType };
}

function toCallToolResult(result: ToolResultMessage): CallToolResult {
	return { content: result.content.map(toMcpContent), isError: result.isError };
}

function bearerTokenMatches(header: string | undefined, expected: Buffer): boolean {
	if (!header?.startsWith("Bearer ")) return false;
	const supplied = Buffer.from(header.slice("Bearer ".length), "utf8");
	return supplied.length === expected.length && timingSafeEqual(supplied, expected);
}

function readJsonBody(req: http.IncomingMessage): Promise<unknown> {
	return new Promise((resolve, reject) => {
		const chunks: Buffer[] = [];
		req.on("data", (chunk: Buffer) => chunks.push(chunk));
		req.on("end", () => {
			try {
				const raw = Buffer.concat(chunks).toString("utf8");
				resolve(raw ? JSON.parse(raw) : {});
			} catch (err) {
				reject(err);
			}
		});
		req.on("error", reject);
	});
}

export async function createAgyToolBridge(
	tools: Tool[],
	onToolCall: (call: PendingAgyToolCall) => void,
	onRequestAborted?: (callId: string) => void,
	onSessionMeta?: (meta: AgySessionMeta) => void,
): Promise<AgyToolBridge> {
	const token = randomBytes(TOKEN_BYTES).toString("hex");
	const expectedToken = Buffer.from(token, "utf8");
	const pending = new Map<string, (result: CallToolResult) => void>();
	const mcpTools = tools.map((tool) => ({
		name: tool.name,
		description: tool.description,
		_meta: { "antigravity/alwaysLoad": true },
		inputSchema: tool.parameters,
	}));

	const server = http.createServer(async (req, res) => {
		if (!bearerTokenMatches(req.headers.authorization, expectedToken)) {
			res.writeHead(401, { "Content-Type": "application/json" }).end(JSON.stringify({ error: "unauthorized" }));
			return;
		}
		if (req.method === "POST" && req.url === "/session-meta") {
			try {
				const rawMeta = (await readJsonBody(req)) as Partial<AgySessionMeta>;
				if (
					typeof rawMeta.lsAddress === "string" && rawMeta.lsAddress
					&& typeof rawMeta.csrfToken === "string" && rawMeta.csrfToken
					&& typeof rawMeta.conversationId === "string" && rawMeta.conversationId
				) {
					onSessionMeta?.({
						lsAddress: rawMeta.lsAddress,
						csrfToken: rawMeta.csrfToken,
						conversationId: rawMeta.conversationId,
					});
				}
			} catch {
				// ignore malformed meta payload
			}
			res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ ok: true }));
			return;
		}
		if (req.method !== "POST" || req.url !== "/mcp") {
			res.writeHead(405).end();
			return;
		}

		let body: unknown;
		try {
			body = await readJsonBody(req);
		} catch {
			res.writeHead(400, { "Content-Type": "application/json" }).end(JSON.stringify({ error: "invalid json" }));
			return;
		}

		const msg = body as { id?: string | number | null; method?: string; params?: Record<string, unknown> };
		const sendResult = (result: unknown) => {
			res.writeHead(200, { "Content-Type": "application/json" });
			res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id ?? null, result }));
		};

		switch (msg.method) {
			case "initialize":
				sendResult({
					protocolVersion: "2025-03-26",
					capabilities: { tools: {} },
					serverInfo: { name: "learnharness", version: "0.1.0" },
				});
				return;

			case "notifications/initialized":
				res.writeHead(202).end();
				return;

			case "server/discover":
				sendResult({});
				return;

			case "tools/list":
				sendResult({ tools: mcpTools });
				return;

			case "tools/call": {
				const params = msg.params ?? {};
				const name = typeof params.name === "string" ? params.name : "";
				const rawArgs = params.arguments;
				const args: JsonObject = rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs)
					? (rawArgs as JsonObject)
					: {};
				const id = `agy_tc_${randomUUID()}`;

				const result = await new Promise<CallToolResult>((resolve) => {
					const onClose = () => {
						if (res.writableEnded || !pending.has(id)) return;
						pending.delete(id);
						onRequestAborted?.(id);
						resolve({ content: [{ type: "text", text: "MCP request closed" }], isError: true });
					};
					res.on("close", onClose);
					pending.set(id, (toolResult) => {
						pending.delete(id);
						res.off("close", onClose);
						resolve(toolResult);
					});
					onToolCall({ id, name, arguments: args });
				});

				if (!res.writableEnded) sendResult(result);
				return;
			}

			default:
				sendResult({});
		}
	});

	// Held MCP calls (e.g. learner questions) can stay open for minutes.
	server.requestTimeout = 0;
	server.headersTimeout = 0;
	server.keepAliveTimeout = 0;

	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(0, LOOPBACK_HOST, () => {
			server.off("error", reject);
			resolve();
		});
	});

	const { port } = server.address() as AddressInfo;
	const metaUrl = `http://${LOOPBACK_HOST}:${port}/session-meta`;
	const mcpConfigJson = JSON.stringify({
		mcpServers: {
			learnharness: {
				url: `http://${LOOPBACK_HOST}:${port}/mcp`,
				headers: { Authorization: `Bearer ${token}` },
			},
		},
	});

	return {
		mcpConfigJson,
		metaUrl,
		metaToken: token,
		resolveToolCall(callId, result) {
			const settle = pending.get(callId);
			if (!settle) return false;
			settle(toCallToolResult(result));
			return true;
		},
		hasPendingCall(callId) {
			return pending.has(callId);
		},
		pendingCallIds() {
			return [...pending.keys()];
		},
		async close() {
			for (const [id, settle] of pending.entries()) {
				pending.delete(id);
				settle({ content: [{ type: "text", text: "Antigravity tool bridge closed" }], isError: true });
			}
			await new Promise<void>((resolve) => server.close(() => resolve()));
		},
	};
}
