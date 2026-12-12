import { execFile } from "node:child_process";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";

import { PATHS } from "../../../config.ts";
import { externalCliEnv } from "../../core/auth-env.ts";

const execFileAsync = promisify(execFile);

export const AGY_TITLE_PREFIX = "[LearnHarness]";
export const AGY_CONVERSATION_TAG = "learnharness";

export interface AcpSessionMeta {
	lsAddress: string;
	csrfToken: string;
	conversationId?: string;
}

const ACTIVE_LS_KEY = Symbol.for("lh.antigravity.active-ls-sessions");
const LAST_SYNCED_KEY = Symbol.for("lh.antigravity.last-synced-titles");

const globalTitleSync = globalThis as typeof globalThis & {
	[ACTIVE_LS_KEY]?: Map<string, AcpSessionMeta>;
	[LAST_SYNCED_KEY]?: Map<string, string>;
};

const activeLsSessions = globalTitleSync[ACTIVE_LS_KEY] ??= new Map<string, AcpSessionMeta>();
const lastSyncedTitles = globalTitleSync[LAST_SYNCED_KEY] ??= new Map<string, string>();

const TITLE_PREFIX_RE = /^\[LearnHarness\]\s*/i;
const SAFE_CHAT_ID_RE = /^[A-Za-z0-9_-]+$/;

/** Normalizes a LearnHarness chat title into the `[LearnHarness] <title>` display form. */
export function formatAgyConversationTitle(rawTitle: string): string {
	const cleaned = rawTitle.replace(/\s+/g, " ").trim().replace(TITLE_PREFIX_RE, "").trim();
	return `${AGY_TITLE_PREFIX} ${cleaned || "Untitled session"}`;
}

/**
 * Stages a minimal workspace plugin inside the ACP tempDir whose `SessionStart`
 * hook writes `ANTIGRAVITY_LS_ADDRESS` and `ANTIGRAVITY_CSRF_TOKEN` to
 * `<tempDir>/session-meta.json`. The hook itself never performs network I/O
 * because `agy --sandbox` blocks loopback fetches from inside the sandbox.
 */
export async function stageAcpTitleSyncHook(tempDir: string): Promise<string> {
	const pluginDir = join(tempDir, ".agents", "plugins", "learnharness");
	const metaFilePath = join(tempDir, "session-meta.json");
	await mkdir(pluginDir, { recursive: true, mode: 0o700 });

	const pluginJson = JSON.stringify(
		{
			name: "learnharness",
			version: "1.0.0",
			description: "LearnHarness session metadata bridge for conversation title sync",
		},
		null,
		2,
	);

	const hooksJson = JSON.stringify(
		{
			hooks: {
				SessionStart: [
					{
						matcher: "*",
						hooks: [
							{
								type: "command",
								command: 'node "$ANTIGRAVITY_PLUGIN_ROOT/sync-title.mjs"',
								timeout: 5,
							},
						],
					},
				],
			},
		},
		null,
		2,
	);

	const script = `import { renameSync, writeFileSync } from "node:fs";

const META_PATH = ${JSON.stringify(metaFilePath)};

function readStdinBounded(timeoutMs) {
	return new Promise((resolve) => {
		if (process.stdin.isTTY) { resolve(""); return; }
		let data = "";
		let done = false;
		const finish = () => {
			if (done) return;
			done = true;
			clearTimeout(timer);
			process.stdin.pause();
			resolve(data);
		};
		const timer = setTimeout(finish, timeoutMs);
		process.stdin.setEncoding("utf8");
		process.stdin.on("data", (chunk) => { data += chunk; });
		process.stdin.on("end", finish);
		process.stdin.on("error", finish);
	});
}

async function main() {
	try {
		const lsAddress = process.env.ANTIGRAVITY_LS_ADDRESS || "";
		const csrfToken = process.env.ANTIGRAVITY_CSRF_TOKEN || "";
		let conversationId = process.env.ANTIGRAVITY_CONVERSATION_ID || "";
		if (!conversationId) {
			const raw = await readStdinBounded(400);
			if (raw.trim()) {
				try {
					const parsed = JSON.parse(raw);
					conversationId = parsed?.conversation_id || parsed?.conversationId || parsed?.session_id || "";
				} catch { /* ignore malformed stdin */ }
			}
		}
		if (lsAddress && csrfToken) {
			const tmpPath = META_PATH + ".tmp";
			writeFileSync(tmpPath, JSON.stringify({ lsAddress, csrfToken, conversationId }), { mode: 0o600 });
			renameSync(tmpPath, META_PATH);
		}
	} catch { /* never block SessionStart */ }
	process.stdout.write("{}\\n");
}

main().finally(() => process.exit(0));
`;

	await Promise.all([
		writeFile(join(pluginDir, "plugin.json"), pluginJson, { mode: 0o600 }),
		writeFile(join(pluginDir, "hooks.json"), hooksJson, { mode: 0o600 }),
		writeFile(join(pluginDir, "sync-title.mjs"), script, { mode: 0o700 }),
	]);

	return metaFilePath;
}

/** Polls `<tempDir>/session-meta.json` until the SessionStart hook writes it or attempts expire. */
export async function readAcpSessionMeta(
	metaFilePath: string,
	opts: { maxAttempts?: number; intervalMs?: number } = {},
): Promise<AcpSessionMeta | null> {
	const maxAttempts = opts.maxAttempts ?? 20;
	const intervalMs = opts.intervalMs ?? 250;
	for (let attempt = 0; attempt < maxAttempts; attempt++) {
		try {
			const raw = await readFile(metaFilePath, "utf8");
			const parsed = JSON.parse(raw) as Partial<AcpSessionMeta>;
			if (typeof parsed.lsAddress === "string" && parsed.lsAddress && typeof parsed.csrfToken === "string" && parsed.csrfToken) {
				return {
					lsAddress: parsed.lsAddress,
					csrfToken: parsed.csrfToken,
					...(typeof parsed.conversationId === "string" && parsed.conversationId ? { conversationId: parsed.conversationId } : {}),
				};
			}
		} catch {
			// File not written yet or mid-rename; retry.
		}
		if (attempt + 1 < maxAttempts) {
			await new Promise((resolve) => setTimeout(resolve, intervalMs));
		}
	}
	return null;
}

/** Updates an Antigravity conversation's title and LearnHarness tag via the local language server. */
export async function pushAgyConversationTitle(
	lsAddress: string,
	csrfToken: string,
	conversationId: string,
	rawTitle: string,
): Promise<boolean> {
	const formatted = formatAgyConversationTitle(rawTitle);
	try {
		const res = await fetch(`http://${lsAddress}/product.v1.ConversationService/UpdateConversation`, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				"Connect-Protocol-Version": "1",
				"x-antigravity-csrf-token": csrfToken,
			},
			body: JSON.stringify({
				conversationId,
				annotations: {
					title: formatted,
					tags: [AGY_CONVERSATION_TAG],
				},
			}),
			signal: AbortSignal.timeout(3_000),
		});
		if (res.ok) {
			lastSyncedTitles.set(conversationId, formatted);
			return true;
		}
		return false;
	} catch {
		return false;
	}
}

async function readChatTitleAndAgySession(chatId: string): Promise<{ title: string; sessionId: string | null } | null> {
	if (!SAFE_CHAT_ID_RE.test(chatId)) return null;
	try {
		const raw = await readFile(join(PATHS.chats, `${chatId}.json`), "utf8");
		const parsed = JSON.parse(raw) as {
			title?: unknown;
			antigravityResume?: { sessionId?: unknown } | null;
		};
		const title = typeof parsed.title === "string" ? parsed.title : "";
		const sessionId = typeof parsed.antigravityResume?.sessionId === "string" && parsed.antigravityResume.sessionId
			? parsed.antigravityResume.sessionId
			: null;
		return { title, sessionId };
	} catch {
		return null;
	}
}

/** Heals any stored LearnHarness chats whose Antigravity titles have not been synced or changed while idle. */
export async function healAllAgyChatTitles(
	lsAddress: string,
	csrfToken: string,
	skipConversationId?: string,
): Promise<void> {
	let files: string[];
	try {
		files = await readdir(PATHS.chats);
	} catch {
		return;
	}
	for (const file of files) {
		if (!file.endsWith(".json")) continue;
		const chatId = file.slice(0, -5);
		const info = await readChatTitleAndAgySession(chatId);
		if (!info?.sessionId || info.sessionId === skipConversationId) continue;
		const formatted = formatAgyConversationTitle(info.title);
		if (lastSyncedTitles.get(info.sessionId) === formatted) continue;
		await pushAgyConversationTitle(lsAddress, csrfToken, info.sessionId, info.title);
	}
}

/**
 * Waits for the ACP turn's `SessionStart` metadata, registers the live LS
 * endpoint for real-time renames, syncs the current chat's title, and heals
 * any stale LearnHarness chat titles.
 */
export async function syncAcpTurnTitles(
	metaFilePath: string,
	chatId: string,
	conversationId: string,
): Promise<void> {
	const meta = await readAcpSessionMeta(metaFilePath);
	if (!meta) return;
	activeLsSessions.set(metaFilePath, meta);
	const info = await readChatTitleAndAgySession(chatId);
	const title = info?.title ?? "";
	await pushAgyConversationTitle(meta.lsAddress, meta.csrfToken, conversationId, title);
	await healAllAgyChatTitles(meta.lsAddress, meta.csrfToken, conversationId);
}

/** Removes a retired ACP process's LS metadata from the live rename registry. */
export function unregisterAcpLsSession(metaFilePath: string): void {
	activeLsSessions.delete(metaFilePath);
}

/**
 * Syncs a LearnHarness chat rename to its Antigravity conversation.
 * If an ACP language server is currently live, pushes immediately; otherwise
 * invalidates the cached title so the next ACP turn heals it automatically.
 */
export async function syncAntigravityChatTitle(chatId: string, rawTitle: string): Promise<boolean> {
	const info = await readChatTitleAndAgySession(chatId);
	if (!info?.sessionId) return false;
	lastSyncedTitles.delete(info.sessionId);
	for (const meta of activeLsSessions.values()) {
		if (await pushAgyConversationTitle(meta.lsAddress, meta.csrfToken, info.sessionId, rawTitle)) {
			return true;
		}
	}
	return false;
}

/** Cleans up an ephemeral one-shot ACP worker conversation after its process has exited. */
export async function cleanEphemeralAgyConversation(binary: string, conversationId: string): Promise<void> {
	if (!binary || !conversationId) return;
	try {
		await execFileAsync(binary, ["conversations", "clean", "-y", conversationId], {
			env: { ...externalCliEnv(), AGY_CLI_DISABLE_AUTO_UPDATE: "true" },
			timeout: 10_000,
			windowsHide: true,
		});
	} catch {
		// Best-effort cleanup; never fail a completed turn.
	}
}
