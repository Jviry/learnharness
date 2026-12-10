import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";

import {
	createAssistantMessageEventStream,
	type Api,
	type AssistantMessage,
	type AssistantMessageEventStream,
	type ImageContent,
	type Message,
	type Model,
	type SimpleStreamOptions,
	type StreamFunction,
	type TextContent,
	type ThinkingLevel,
	type Tool,
	type ToolCall,
	type ToolResultMessage,
	type TranscriptContext,
} from "@earendil-works/pi-ai";
import { getCurrentSystemPrompt, getCurrentTools } from "@earendil-works/pi-ai/utils/transcript";

import { externalCliEnv } from "../../core/auth-env.ts";
import { getAntigravityBinary } from "./binary.ts";
import { parseAgyCliLine, type AgyUsage } from "./cli-events.ts";
import {
	canResumeSavedAgySession,
	cleanEphemeralAgyConversation,
	deleteSavedAgySession,
	formatAgyConversationTitle,
	pushAgyConversationTitle,
	readChatTitleForSession,
	readSavedAgySession,
	saveAgySession,
	updateSavedAgySessionTitle,
} from "./sessions.ts";
import { createAgyToolBridge, type AgySessionMeta, type AgyToolBridge, type PendingAgyToolCall } from "./tool-bridge.ts";
import {
	buildHooksConfigJson,
	buildTitleSyncScript,
	buildToolGuardScript,
	LEARNHARNESS_MCP_SERVER_NAME,
} from "./tool-guard.ts";

const IDLE_TIMEOUT_MS = 10 * 60_000;
const TOOL_BATCH_DELAY_MS = 50;
const MAX_STDERR_BYTES = 8_192;
const MAX_WARM_SESSIONS = 4;

const XHIGH_MODELS = new Set(["gemini-4-neon", "gemini-4-hydrogen"]);

export function resolveAgyModelId(modelId: string, reasoning: ThinkingLevel | undefined): string {
	if (/(?:-(?:low|medium|high|xhigh))$/.test(modelId)) return modelId;
	const level = reasoning ?? "medium";
	if (level === "low" || level === "minimal") return `${modelId}-low`;
	if (level === "medium") return `${modelId}-medium`;
	if (level === "high") return `${modelId}-high`;
	if (level === "xhigh" || level === "max") {
		return XHIGH_MODELS.has(modelId) ? `${modelId}-xhigh` : `${modelId}-high`;
	}
	return `${modelId}-medium`;
}

function createOutput(model: Model<Api>): AssistantMessage {
	return {
		role: "assistant",
		content: [],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "pending",
		timestamp: Date.now(),
	};
}

function applyUsage(output: AssistantMessage, usage: AgyUsage): void {
	if (usage.input !== undefined) output.usage.input = usage.input;
	if (usage.output !== undefined) output.usage.output = usage.output;
	if (usage.cacheRead !== undefined) output.usage.cacheRead = usage.cacheRead;
	if (usage.cacheWrite !== undefined) output.usage.cacheWrite = usage.cacheWrite;
	output.usage.totalTokens = output.usage.input + output.usage.output + output.usage.cacheRead + output.usage.cacheWrite;
}

function imageExtension(mimeType: string): string {
	switch (mimeType.toLowerCase()) {
		case "image/png": return "png";
		case "image/jpeg":
		case "image/jpg": return "jpg";
		case "image/webp": return "webp";
		case "image/gif": return "gif";
		case "application/pdf": return "pdf";
		default: return "bin";
	}
}

interface AttachmentWriter {
	writeImage(image: ImageContent): Promise<string>;
	hasAttachments(): boolean;
}

export function createAttachmentWriter(attachmentsDir: string): AttachmentWriter {
	let count = 0;
	let dirCreated = false;
	return {
		async writeImage(image: ImageContent): Promise<string> {
			if (!dirCreated) {
				await mkdir(attachmentsDir, { recursive: true });
				dirCreated = true;
			}
			count += 1;
			const filePath = join(attachmentsDir, `attachment-${count}.${imageExtension(image.mimeType)}`);
			await writeFile(filePath, Buffer.from(image.data, "base64"));
			return filePath;
		},
		hasAttachments() {
			return count > 0;
		},
	};
}

async function extractText(content: string | (TextContent | ImageContent)[], attachments: AttachmentWriter): Promise<string> {
	if (typeof content === "string") return content;
	const parts: string[] = [];
	for (const block of content) {
		if (block.type === "text") {
			parts.push(block.text);
		} else {
			const filePath = await attachments.writeImage(block);
			parts.push(`[attached ${block.mimeType} saved at: ${filePath} — inspect it with read_file]`);
		}
	}
	return parts.join("\n");
}

/**
 * Antigravity CLI does not render MCP `image` tool-result blocks into model vision.
 * Materialize any returned images into the session's allowed attachments directory
 * so the model can inspect them via its native `read_file` tool.
 */
export async function materializeToolResultImages(
	result: ToolResultMessage,
	attachments: AttachmentWriter,
): Promise<ToolResultMessage> {
	if (!result.content.some((block) => block.type === "image")) return result;
	const content: (TextContent | ImageContent)[] = [];
	for (const block of result.content) {
		if (block.type === "text") {
			content.push(block);
		} else {
			const filePath = await attachments.writeImage(block);
			content.push({
				type: "text",
				text: `[attached ${block.mimeType} saved at: ${filePath} — inspect it with read_file]`,
			});
		}
	}
	return { ...result, content };
}

async function formatConversationPrompt(
	messages: Message[],
	attachments: AttachmentWriter,
	titleHeader?: string | null,
): Promise<string> {
	const conversation = messages.filter((m) => m.role !== "system");
	if (conversation.length === 1 && conversation[0]?.role === "user") {
		const body = await extractText(conversation[0].content, attachments);
		return titleHeader ? `${titleHeader}\n\n${body}` : body;
	}
	const parts: string[] = [];
	if (titleHeader) parts.push(titleHeader);
	for (const message of conversation) {
		if (message.role === "user") {
			parts.push(`[user] ${await extractText(message.content, attachments)}`);
		} else if (message.role === "assistant") {
			for (const block of message.content) {
				if (block.type === "text") parts.push(`[assistant]\n${block.text}`);
				else if (block.type === "toolCall") parts.push(`[tool call ${block.name}] ${JSON.stringify(block.arguments)}`);
			}
		} else if (message.role === "toolResult") {
			const label = message.isError ? `[tool result ${message.toolName} error]` : `[tool result ${message.toolName}]`;
			parts.push(`${label}\n${await extractText(message.content, attachments)}`);
		}
	}
	return parts.join("\n\n");
}

function buildRulesFile(systemPrompt: string, tools: Tool[], attachmentsDir: string): string {
	const sections: string[] = [];
	if (systemPrompt.trim()) sections.push(systemPrompt.trim());

	const attachmentRule = `Exception: you MAY use \`read_file\` solely to inspect attached images/PDFs under \`${attachmentsDir}\`. Whenever a message or LearnHarness tool result says an image was saved under \`${attachmentsDir}\`, call \`read_file\` on that path to view it.`;

	if (tools.length > 0) {
		const toolNames = tools.map((tool) => `\`${tool.name}\` → \`mcp_learnharness_learnharness_${tool.name}\``).join(", ");
		sections.push(
			[
				"## LearnHarness Tool Rules (STRICT)",
				`You are running inside LearnHarness. Do NOT use built-in coding, file, terminal, or browser tools. ${attachmentRule}`,
				"Every LearnHarness tool is eagerly registered as a native top-level function with the prefix `mcp_learnharness_learnharness_` (e.g., call `mcp_learnharness_learnharness_probe`, `mcp_learnharness_learnharness_question`, etc. directly—do NOT use `call_mcp_tool` or `read_file` on schema files).",
				"Whenever the teaching instructions above call for a diagnostic probe, understanding check, prediction quiz, plan update, or visual, ALWAYS invoke the corresponding `mcp_learnharness_learnharness_<tool>` function instead of writing it only in plain text.",
				`Tool mapping: ${toolNames}`,
			].join("\n\n"),
		);
	} else {
		sections.push(
			`## LearnHarness Rules (STRICT)\nYou are running inside LearnHarness. Do NOT use built-in coding, file, terminal, or browser tools. ${attachmentRule}`,
		);
	}

	return sections.join("\n\n---\n\n");
}

function configFingerprint(resolvedModel: string, systemPrompt: string, tools: Tool[], sessionId?: string): string {
	const h = createHash("sha256");
	h.update(resolvedModel);
	h.update("\0");
	h.update(sessionId ?? "");
	h.update("\0");
	h.update(systemPrompt);
	h.update("\0");
	h.update(JSON.stringify(tools.map((t) => [t.name, t.parameters])));
	return h.digest("hex");
}

function messageFingerprint(message: Message): string {
	if (message.role === "user") {
		return `u:${typeof message.content === "string" ? message.content : JSON.stringify(message.content)}`;
	}
	if (message.role === "assistant") {
		return `a:${message.content.map((b) => (b.type === "text" ? b.text : b.type === "toolCall" ? `${b.name}:${JSON.stringify(b.arguments)}` : "")).join("|")}`;
	}
	if (message.role === "toolResult") {
		return `tr:${message.toolName}:${message.isError ? "1" : "0"}:${JSON.stringify(message.content)}`;
	}
	return "s";
}

function toStreamUserInputLine(content: string): string {
	return `${JSON.stringify({ event: "user", message: { content } })}\n`;
}

interface ActiveTurn {
	output: AssistantMessage;
	stream: AssistantMessageEventStream;
	textIndex: number | null;
	toolBatchTimer: ReturnType<typeof setTimeout> | null;
	queuedToolCalls: PendingAgyToolCall[];
	settled: boolean;
	signal?: AbortSignal;
	onAbort?: () => void;
}

class LiveAgySession {
	readonly child: ChildProcessWithoutNullStreams;
	readonly bridge: AgyToolBridge | null;
	readonly cwd: string;
	readonly attachments: AttachmentWriter;
	readonly fingerprint: string;
	readonly binary: string;
	readonly ephemeral: boolean;
	readonly chatSessionId: string | undefined;
	readonly resumedFromSaved: boolean;
	readonly metaFilePath: string | null;
	readonly initialFormattedTitle: string | null;
	agyConversationId: string | null = null;
	lsAddress: string | null = null;
	csrfToken: string | null = null;
	lastSyncedTitle: string | null = null;
	lastPrefixFingerprints: string[] = [];
	lastUsedAt = Date.now();
	private turn: ActiveTurn | null = null;
	private idleTimer: ReturnType<typeof setTimeout> | null = null;
	private stderrBuf = "";
	private closed = false;
	private receivedAnyOutput = false;

	constructor(
		child: ChildProcessWithoutNullStreams,
		bridge: AgyToolBridge | null,
		cwd: string,
		attachments: AttachmentWriter,
		fingerprint: string,
		meta: {
			binary: string;
			ephemeral: boolean;
			chatSessionId?: string;
			resumedFromSaved?: boolean;
			metaFilePath?: string | null;
			initialFormattedTitle?: string | null;
		},
	) {
		this.child = child;
		this.bridge = bridge;
		this.cwd = cwd;
		this.attachments = attachments;
		this.fingerprint = fingerprint;
		this.binary = meta.binary;
		this.ephemeral = meta.ephemeral;
		this.chatSessionId = meta.chatSessionId;
		this.resumedFromSaved = meta.resumedFromSaved === true;
		this.metaFilePath = meta.metaFilePath ?? null;
		this.initialFormattedTitle = meta.initialFormattedTitle ?? null;

		child.stderr.on("data", (chunk: Buffer) => {
			if (this.stderrBuf.length < MAX_STDERR_BYTES) {
				this.stderrBuf += chunk.toString("utf8").slice(0, MAX_STDERR_BYTES - this.stderrBuf.length);
			}
		});

		const rl = createInterface({ input: child.stdout });
		rl.on("line", (line) => this.handleLine(line));

		child.on("error", (err) => {
			this.failTurn(`Antigravity CLI failed to start: ${err.message}`);
			void this.destroy();
		});

		child.on("close", (code) => {
			if (this.resumedFromSaved && !this.receivedAnyOutput && this.chatSessionId) {
				deleteSavedAgySession(this.chatSessionId);
			}
			if (this.turn && !this.turn.settled) {
				const detail = this.stderrBuf.trim();
				this.failTurn(detail || `Antigravity CLI exited unexpectedly (code ${code ?? "null"})`);
			}
			void this.destroy();
		});
	}

	recordSessionMeta(meta: AgySessionMeta): void {
		this.lsAddress = meta.lsAddress;
		this.csrfToken = meta.csrfToken;
		if (meta.conversationId) this.agyConversationId = meta.conversationId;
	}

	async loadMetaFromFile(): Promise<void> {
		if ((this.lsAddress && this.csrfToken) || !this.metaFilePath) return;
		try {
			const raw = await readFile(this.metaFilePath, "utf8");
			const parsed = JSON.parse(raw) as Partial<AgySessionMeta>;
			if (
				typeof parsed.lsAddress === "string" && parsed.lsAddress
				&& typeof parsed.csrfToken === "string" && parsed.csrfToken
			) {
				this.recordSessionMeta({
					lsAddress: parsed.lsAddress,
					csrfToken: parsed.csrfToken,
					conversationId: typeof parsed.conversationId === "string" ? parsed.conversationId : (this.agyConversationId ?? ""),
				});
			}
		} catch {
			// Hook file not written yet; will retry on resultSuccess/next sync.
		}
	}

	async syncTitle(rawTitle: string): Promise<void> {
		const formatted = formatAgyConversationTitle(rawTitle);
		if (this.lastSyncedTitle === formatted) return;
		await this.loadMetaFromFile();
		if (this.lsAddress && this.csrfToken && this.agyConversationId) {
			const ok = await pushAgyConversationTitle(this.lsAddress, this.csrfToken, this.agyConversationId, formatted);
			if (ok) this.lastSyncedTitle = formatted;
		}
	}

	isIdleForNextUserTurn(): boolean {
		return !this.closed && this.turn === null && (this.bridge === null || this.bridge.pendingCallIds().length === 0);
	}

	sendUserMessage(text: string): void {
		this.child.stdin.write(toStreamUserInputLine(text));
	}

	attachTurn(model: Model<Api>, stream: AssistantMessageEventStream, signal?: AbortSignal): void {
		this.clearIdleTimer();
		this.lastUsedAt = Date.now();
		const output = createOutput(model);
		const turn: ActiveTurn = {
			output,
			stream,
			textIndex: null,
			toolBatchTimer: null,
			queuedToolCalls: [],
			settled: false,
			signal,
		};
		this.turn = turn;
		stream.push({ type: "start", partial: output });

		if (signal) {
			const onAbort = () => {
				this.failTurn("Request was aborted", "aborted");
				void this.destroy();
			};
			turn.onAbort = onAbort;
			if (signal.aborted) {
				onAbort();
			} else {
				signal.addEventListener("abort", onAbort, { once: true });
			}
		}
	}

	handleToolCall(call: PendingAgyToolCall): void {
		const turn = this.turn;
		if (!turn || turn.settled) return;
		turn.queuedToolCalls.push(call);
		if (!turn.toolBatchTimer) {
			turn.toolBatchTimer = setTimeout(() => this.flushToolCalls(), TOOL_BATCH_DELAY_MS);
		}
	}

	private flushToolCalls(): void {
		const turn = this.turn;
		if (!turn || turn.settled) return;
		turn.toolBatchTimer = null;

		if (turn.textIndex !== null) {
			const block = turn.output.content[turn.textIndex];
			if (block?.type === "text") {
				turn.stream.push({ type: "text_end", contentIndex: turn.textIndex, content: block.text, partial: turn.output });
			}
			turn.textIndex = null;
		}

		for (const call of turn.queuedToolCalls) {
			const toolCall: ToolCall = { type: "toolCall", id: call.id, name: call.name, arguments: call.arguments };
			const contentIndex = turn.output.content.push(toolCall) - 1;
			turn.stream.push({ type: "toolcall_start", contentIndex, partial: turn.output });
			turn.stream.push({ type: "toolcall_delta", contentIndex, delta: JSON.stringify(call.arguments), partial: turn.output });
			turn.stream.push({ type: "toolcall_end", contentIndex, toolCall, partial: turn.output });
		}
		turn.queuedToolCalls = [];

		turn.output.stopReason = "toolUse";
		this.detachTurn();
		turn.stream.push({ type: "done", reason: "toolUse", message: turn.output });
		turn.stream.end();
		this.armIdleTimer();
	}

	private handleLine(line: string): void {
		const turn = this.turn;
		if (!turn || turn.settled) return;

		for (const event of parseAgyCliLine(line)) {
			if (event.type === "init" && event.conversationId) {
				this.agyConversationId = event.conversationId;
				if (!this.ephemeral && this.chatSessionId) {
					saveAgySession(this.chatSessionId, {
						conversationId: event.conversationId,
						configHash: this.fingerprint,
						prefixHashes: this.lastPrefixFingerprints,
					});
					const desired = readChatTitleForSession(this.chatSessionId) ?? this.initialFormattedTitle;
					if (desired) void this.syncTitle(desired);
				}
			} else if (event.type === "textDelta") {
				this.receivedAnyOutput = true;
				if (turn.textIndex === null) {
					turn.textIndex = turn.output.content.push({ type: "text", text: "" }) - 1;
					turn.stream.push({ type: "text_start", contentIndex: turn.textIndex, partial: turn.output });
				}
				const block = turn.output.content[turn.textIndex];
				if (block?.type === "text") {
					block.text += event.text;
					turn.stream.push({ type: "text_delta", contentIndex: turn.textIndex, delta: event.text, partial: turn.output });
				}
			} else if (event.type === "usage") {
				applyUsage(turn.output, event.usage);
			} else if (event.type === "resultSuccess") {
				this.receivedAnyOutput = true;
				applyUsage(turn.output, event.usage);
				if (turn.textIndex === null && event.response) {
					const idx = turn.output.content.push({ type: "text", text: event.response }) - 1;
					turn.stream.push({ type: "text_start", contentIndex: idx, partial: turn.output });
					turn.stream.push({ type: "text_delta", contentIndex: idx, delta: event.response, partial: turn.output });
					turn.stream.push({ type: "text_end", contentIndex: idx, content: event.response, partial: turn.output });
				} else if (turn.textIndex !== null) {
					const block = turn.output.content[turn.textIndex];
					if (block?.type === "text") {
						turn.stream.push({ type: "text_end", contentIndex: turn.textIndex, content: block.text, partial: turn.output });
					}
					turn.textIndex = null;
				}
				turn.output.stopReason = "stop";
				this.lastPrefixFingerprints.push(messageFingerprint(turn.output));
				if (!this.ephemeral && this.chatSessionId && this.agyConversationId) {
					saveAgySession(this.chatSessionId, {
						conversationId: this.agyConversationId,
						configHash: this.fingerprint,
						prefixHashes: this.lastPrefixFingerprints,
					});
					const desired = readChatTitleForSession(this.chatSessionId) ?? this.initialFormattedTitle;
					if (desired) void this.syncTitle(desired);
				}
				this.detachTurn();
				turn.stream.push({ type: "done", reason: "stop", message: turn.output });
				turn.stream.end();
				if (this.ephemeral) {
					void this.destroy();
				} else {
					// Keep interactive chat agy process warm for subsequent user turns.
					this.armIdleTimer();
					evictExcessWarmSessions();
				}
				return;
			} else if (event.type === "resultError") {
				if (this.resumedFromSaved && !this.receivedAnyOutput && this.chatSessionId) {
					deleteSavedAgySession(this.chatSessionId);
				}
				this.failTurn(event.message);
				void this.destroy();
				return;
			}
		}
	}

	private failTurn(message: string, reason: "error" | "aborted" = "error"): void {
		const turn = this.turn;
		if (!turn || turn.settled) return;
		turn.output.stopReason = reason;
		turn.output.errorMessage = message;
		this.detachTurn();
		turn.stream.push({ type: "error", reason, error: turn.output });
		turn.stream.end();
	}

	private detachTurn(): void {
		const turn = this.turn;
		if (!turn) return;
		turn.settled = true;
		if (turn.toolBatchTimer) {
			clearTimeout(turn.toolBatchTimer);
			turn.toolBatchTimer = null;
		}
		if (turn.signal && turn.onAbort) {
			turn.signal.removeEventListener("abort", turn.onAbort);
		}
		this.turn = null;
	}

	private armIdleTimer(): void {
		this.clearIdleTimer();
		this.idleTimer = setTimeout(() => {
			void this.destroy();
		}, IDLE_TIMEOUT_MS);
	}

	private clearIdleTimer(): void {
		if (this.idleTimer) {
			clearTimeout(this.idleTimer);
			this.idleTimer = null;
		}
	}

	private waitForExit(): Promise<void> {
		if (this.child.exitCode !== null || this.child.signalCode !== null) {
			return Promise.resolve();
		}
		return new Promise((resolve) => {
			let done = false;
			const finish = () => {
				if (done) return;
				done = true;
				clearTimeout(killTimer);
				this.child.off("close", finish);
				resolve();
			};
			const killTimer = setTimeout(() => {
				try {
					this.child.kill("SIGKILL");
				} catch {
					// ignore
				}
				setTimeout(finish, 250);
			}, 3_000);
			this.child.once("close", finish);
		});
	}

	async destroy(): Promise<void> {
		if (this.closed) return;
		this.closed = true;
		this.clearIdleTimer();
		liveSessions.delete(this);
		try {
			this.child.stdin.end();
		} catch {
			// ignore
		}
		try {
			if (!this.child.killed) this.child.kill("SIGTERM");
		} catch {
			// ignore
		}
		await this.waitForExit();
		if (this.bridge) {
			await this.bridge.close().catch(() => {});
		}
		await rm(this.cwd, { recursive: true, force: true }).catch(() => {});
		if (this.ephemeral && this.agyConversationId) {
			cleanEphemeralAgyConversation(this.binary, this.agyConversationId);
		}
	}
}

const liveSessions = new Set<LiveAgySession>();

/** Updates the saved title for a LearnHarness chat and pushes it live to any warm agy session. */
export async function syncAntigravitySessionTitle(chatSessionId: string, newTitle: string): Promise<void> {
	if (!chatSessionId || !newTitle.trim()) return;
	updateSavedAgySessionTitle(chatSessionId, newTitle);
	const tasks: Promise<void>[] = [];
	for (const session of liveSessions) {
		if (!session.ephemeral && session.chatSessionId === chatSessionId) {
			tasks.push(session.syncTitle(newTitle));
		}
	}
	await Promise.all(tasks);
}

function evictExcessWarmSessions(): void {
	const idle = [...liveSessions]
		.filter((s) => s.isIdleForNextUserTurn())
		.sort((a, b) => a.lastUsedAt - b.lastUsedAt);
	while (idle.length > MAX_WARM_SESSIONS) {
		const oldest = idle.shift();
		if (oldest) void oldest.destroy();
	}
}

function getTrailingToolResults(messages: Message[]): ToolResultMessage[] {
	const results: ToolResultMessage[] = [];
	for (let i = messages.length - 1; i >= 0; i -= 1) {
		const msg = messages[i];
		if (msg?.role !== "toolResult") break;
		results.unshift(msg);
	}
	return results;
}

function findSessionForToolResults(results: ToolResultMessage[]): LiveAgySession | null {
	if (results.length === 0) return null;
	for (const session of liveSessions) {
		if (!session.bridge) continue;
		if (results.some((r) => session.bridge!.hasPendingCall(r.toolCallId))) {
			return session;
		}
	}
	return null;
}

function findWarmSessionForNextTurn(
	fingerprint: string,
	conversation: Message[],
): { session: LiveAgySession; newMessages: Message[] } | null {
	const currentFps = conversation.map(messageFingerprint);
	for (const session of liveSessions) {
		if (!session.isIdleForNextUserTurn() || session.fingerprint !== fingerprint) continue;
		const prev = session.lastPrefixFingerprints;
		if (prev.length === 0 || currentFps.length <= prev.length) continue;
		const prefixMatches = prev.every((fp, idx) => currentFps[idx] === fp);
		if (!prefixMatches) continue;
		const newMessages = conversation.slice(prev.length);
		if (newMessages.every((m) => m.role === "user")) {
			return { session, newMessages };
		}
	}
	return null;
}

export function antigravityStream(isBackground: () => boolean = () => false): StreamFunction<Api, SimpleStreamOptions> {
	return (
		model: Model<Api>,
		context: TranscriptContext,
		options?: SimpleStreamOptions,
	): AssistantMessageEventStream => {
		const stream = createAssistantMessageEventStream();

		void (async () => {
			const messages = context.messages;
			const conversation = messages.filter((m) => m.role !== "system");
			const trailingResults = getTrailingToolResults(messages);
			const existingForTool = findSessionForToolResults(trailingResults);

			if (existingForTool && existingForTool.bridge) {
				existingForTool.lastPrefixFingerprints = conversation.map(messageFingerprint);
				existingForTool.attachTurn(model, stream, options?.signal);
				for (const result of trailingResults) {
					const bridged = await materializeToolResultImages(result, existingForTool.attachments);
					existingForTool.bridge.resolveToolCall(result.toolCallId, bridged);
				}
				return;
			}

			const ephemeral = isBackground() || !options?.sessionId;
			const chatSessionId = ephemeral ? undefined : options?.sessionId;
			const extendedContext = context as TranscriptContext & { systemPrompt?: string; tools?: Tool[] };
			const systemPrompt = extendedContext.systemPrompt || getCurrentSystemPrompt(messages);
			const tools = extendedContext.tools?.length ? extendedContext.tools : getCurrentTools(messages);
			const resolvedModel = resolveAgyModelId(model.id, options?.reasoning);
			const fp = configFingerprint(resolvedModel, systemPrompt, tools, chatSessionId);

			// Fast path: reuse an already-warm agy process for the next user turn!
			const warm = ephemeral ? null : findWarmSessionForNextTurn(fp, conversation);
			if (warm) {
				try {
					if (chatSessionId) {
						const latestTitle = readChatTitleForSession(chatSessionId);
						if (latestTitle) void warm.session.syncTitle(latestTitle);
					}
					const deltaParts: string[] = [];
					for (const msg of warm.newMessages) {
						if (msg.role === "user") {
							deltaParts.push(await extractText(msg.content, warm.session.attachments));
						}
					}
					warm.session.lastPrefixFingerprints = conversation.map(messageFingerprint);
					warm.session.attachTurn(model, stream, options?.signal);
					warm.session.sendUserMessage(deltaParts.join("\n\n"));
					return;
				} catch {
					await warm.session.destroy();
				}
			}

			const binary = getAntigravityBinary();
			if (!binary) {
				const output = createOutput(model);
				output.stopReason = "error";
				output.errorMessage = "Antigravity CLI (agy) was not found in PATH or ~/.local/bin.";
				stream.push({ type: "error", reason: "error", error: output });
				stream.end();
				return;
			}

			const currentMessageHashes = conversation.map(messageFingerprint);
			const currentRoles = conversation.map((m) => m.role);
			const savedSession = chatSessionId ? readSavedAgySession(chatSessionId) : null;
			const resumingSaved = canResumeSavedAgySession(savedSession, fp, currentMessageHashes, currentRoles);
			const resumeConversationId = resumingSaved && savedSession ? savedSession.conversationId : null;
			const deltaUserMessages = resumingSaved && savedSession
				? conversation.slice(savedSession.prefixHashes.length)
				: [];

			// If a previous agy conversation existed for this chat but diverged
			// (e.g. Prober -> Teacher transition, compaction, edit/retry, or model change),
			// replace it cleanly so /resume still keeps 1 conversation per LearnHarness chat.
			if (!resumingSaved && savedSession && chatSessionId) {
				deleteSavedAgySession(chatSessionId);
				const oldWarm = [...liveSessions].filter(
					(s) => s.agyConversationId === savedSession.conversationId || s.chatSessionId === chatSessionId,
				);
				await Promise.all(oldWarm.map((s) => s.destroy()));
				cleanEphemeralAgyConversation(binary, savedSession.conversationId);
			}

			const cwd = await mkdtemp(join(tmpdir(), "antigravity-lh-"));
			const attachmentsDir = join(cwd, "attachments");
			const attachments = createAttachmentWriter(attachmentsDir);
			const mcpSchemaDir = join(homedir(), ".gemini", "antigravity-cli", "mcp", LEARNHARNESS_MCP_SERVER_NAME);
			let bridge: AgyToolBridge | null = null;
			let session: LiveAgySession | null = null;

			try {
				const includeTitleSync = !ephemeral && Boolean(chatSessionId);
				const formattedTitle = includeTitleSync && chatSessionId
					? formatAgyConversationTitle(readChatTitleForSession(chatSessionId) ?? savedSession?.title)
					: null;
				const prompt = resumingSaved
					? (await Promise.all(deltaUserMessages.map((m) => (m.role === "user" ? extractText(m.content, attachments) : "")))).filter(Boolean).join("\n\n")
					: await formatConversationPrompt(messages, attachments, formattedTitle);
				const pluginDir = join(cwd, ".agents", "plugins", "learnharness");
				const metaFilePath = includeTitleSync ? join(cwd, "session-meta.json") : null;
				await mkdir(join(pluginDir, "rules"), { recursive: true });
				await writeFile(join(pluginDir, "plugin.json"), JSON.stringify({ name: "learnharness" }), "utf8");
				await writeFile(join(pluginDir, "tool-guard.mjs"), buildToolGuardScript(attachmentsDir, mcpSchemaDir), "utf8");
				await writeFile(
					join(pluginDir, "rules", "AGENTS.md"),
					buildRulesFile(systemPrompt, tools, attachmentsDir),
					"utf8",
				);

				if (tools.length > 0) {
					bridge = await createAgyToolBridge(
						tools,
						(call) => {
							session?.handleToolCall(call);
						},
						() => {
							// agy's MCP client timed out while waiting for LearnHarness/learner.
							// Retire this idle process cleanly so it cannot emit a timeout message;
							// when the learner answers, streamAntigravity will replay cleanly.
							if (session) void session.destroy();
						},
					);
					await writeFile(join(pluginDir, "mcp_config.json"), bridge.mcpConfigJson, "utf8");
				}

				await writeFile(join(pluginDir, "hooks.json"), buildHooksConfigJson(includeTitleSync), "utf8");
				if (includeTitleSync && metaFilePath) {
					await writeFile(
						join(pluginDir, "sync-title.mjs"),
						buildTitleSyncScript(metaFilePath),
						"utf8",
					);
				}

				const args = [
					...(resumeConversationId ? ["--resume", resumeConversationId] : []),
					"--sandbox",
					"--input-format", "stream-json",
					"--output-format", "stream-json",
					"--disable-slash-commands",
					"--dangerously-skip-permissions",
					"--model", resolvedModel,
				];

				const child = spawn(binary, args, {
					cwd,
					env: externalCliEnv(),
					stdio: ["pipe", "pipe", "pipe"],
					windowsHide: true,
				});

				session = new LiveAgySession(child, bridge, cwd, attachments, fp, {
					binary,
					ephemeral,
					chatSessionId,
					resumedFromSaved: resumingSaved,
					metaFilePath,
					initialFormattedTitle: formattedTitle,
				});
				session.lastPrefixFingerprints = conversation.map(messageFingerprint);
				liveSessions.add(session);
				session.attachTurn(model, stream, options?.signal);
				session.sendUserMessage(prompt);
			} catch (err) {
				if (bridge) await bridge.close().catch(() => {});
				await rm(cwd, { recursive: true, force: true }).catch(() => {});
				const output = createOutput(model);
				output.stopReason = "error";
				output.errorMessage = err instanceof Error ? err.message : String(err);
				stream.push({ type: "error", reason: "error", error: output });
				stream.end();
			}
		})();

		return stream;
	};
}

export const streamAntigravity: StreamFunction<Api, SimpleStreamOptions> = antigravityStream(() => false);
