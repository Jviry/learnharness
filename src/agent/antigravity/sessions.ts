import { execFile } from "node:child_process";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";

import { PATHS } from "../../../config.ts";
import { externalCliEnv } from "../../core/auth-env.ts";

export const AGY_TITLE_PREFIX = "[LearnHarness]";

export function formatAgyConversationTitle(rawTitle: string | null | undefined): string {
	const trimmed = typeof rawTitle === "string" ? rawTitle.trim() : "";
	if (!trimmed) return `${AGY_TITLE_PREFIX} Untitled session`;
	return trimmed.startsWith(AGY_TITLE_PREFIX) ? trimmed : `${AGY_TITLE_PREFIX} ${trimmed}`;
}

export type SavedSessionEntry = {
	conversationId: string;
	configHash: string;
	prefixHashes: string[];
	title?: string;
	updatedAt: number;
};

type SavedSessionMap = Record<string, SavedSessionEntry>;

function sessionsFilePath(): string {
	return path.join(PATHS.data, "antigravity-sessions.json");
}

function readAll(filePath = sessionsFilePath()): SavedSessionMap {
	try {
		const raw = fs.readFileSync(filePath, "utf8");
		const parsed = JSON.parse(raw) as unknown;
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
		return parsed as SavedSessionMap;
	} catch {
		return {};
	}
}

function writeAll(map: SavedSessionMap, filePath = sessionsFilePath()): void {
	try {
		fs.mkdirSync(path.dirname(filePath), { recursive: true });
		const tmp = `${filePath}.${process.pid}.tmp`;
		fs.writeFileSync(tmp, JSON.stringify(map, null, 2), { encoding: "utf8", mode: 0o600 });
		fs.renameSync(tmp, filePath);
	} catch {
		// Best-effort persistence: never break a live turn on disk error.
	}
}

export function readSavedAgySession(sessionId: string, filePath?: string): SavedSessionEntry | null {
	const entry = readAll(filePath)[sessionId];
	if (!entry || typeof entry.conversationId !== "string" || entry.conversationId.length === 0) {
		return null;
	}
	return {
		conversationId: entry.conversationId,
		configHash: typeof entry.configHash === "string" ? entry.configHash : "",
		prefixHashes: Array.isArray(entry.prefixHashes)
			? entry.prefixHashes.filter((h): h is string => typeof h === "string")
			: [],
		...(typeof entry.title === "string" ? { title: entry.title } : {}),
		updatedAt: typeof entry.updatedAt === "number" ? entry.updatedAt : 0,
	};
}

export function saveAgySession(
	sessionId: string,
	data: { conversationId: string; configHash: string; prefixHashes: string[]; title?: string },
	filePath?: string,
): void {
	if (!sessionId || !data.conversationId) return;
	const map = readAll(filePath);
	const existingTitle = map[sessionId]?.title;
	map[sessionId] = {
		conversationId: data.conversationId,
		configHash: data.configHash,
		prefixHashes: [...data.prefixHashes],
		...(data.title !== undefined ? { title: data.title } : existingTitle !== undefined ? { title: existingTitle } : {}),
		updatedAt: Date.now(),
	};
	writeAll(map, filePath);
}

export function updateSavedAgySessionTitle(sessionId: string, title: string, filePath?: string): void {
	if (!sessionId || !title.trim()) return;
	const map = readAll(filePath);
	const existing = map[sessionId];
	if (!existing) return;
	map[sessionId] = { ...existing, title: title.trim(), updatedAt: Date.now() };
	writeAll(map, filePath);
}

/** Reads the persisted LearnHarness chat title directly from data/chats/<id>.json. */
export function readChatTitleForSession(chatSessionId: string): string | null {
	if (!chatSessionId || /[/\\]/.test(chatSessionId)) return null;
	try {
		const raw = fs.readFileSync(path.join(PATHS.chats, `${chatSessionId}.json`), "utf8");
		const parsed = JSON.parse(raw) as { title?: unknown };
		return typeof parsed.title === "string" && parsed.title.trim() ? parsed.title.trim() : null;
	} catch {
		return null;
	}
}

export async function pushAgyConversationTitle(
	lsAddress: string,
	csrfToken: string,
	conversationId: string,
	rawTitle: string,
): Promise<boolean> {
	if (!lsAddress || !csrfToken || !conversationId) return false;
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
					title: formatAgyConversationTitle(rawTitle),
					tags: ["learnharness"],
				},
			}),
		});
		return res.ok;
	} catch {
		return false;
	}
}

export function deleteSavedAgySession(sessionId: string, filePath?: string): void {
	if (!sessionId) return;
	const map = readAll(filePath);
	if (!(sessionId in map)) return;
	delete map[sessionId];
	writeAll(map, filePath);
}

/**
 * Returns true only when the saved agy conversation still matches the current
 * model/prompt/tools configuration AND the current conversation is a strict
 * user-message extension of the saved transcript prefix.
 */
export function canResumeSavedAgySession(
	saved: SavedSessionEntry | null,
	configHash: string,
	currentMessageHashes: string[],
	currentRoles: string[],
): boolean {
	if (!saved || !saved.conversationId || !saved.configHash || saved.configHash !== configHash) {
		return false;
	}
	const prev = saved.prefixHashes;
	if (prev.length === 0 || currentMessageHashes.length <= prev.length) {
		return false;
	}
	for (let i = 0; i < prev.length; i += 1) {
		if (currentMessageHashes[i] !== prev[i]) return false;
	}
	for (let i = prev.length; i < currentRoles.length; i += 1) {
		if (currentRoles[i] !== "user") return false;
	}
	return true;
}

/** Fire-and-forget cleanup for ephemeral or replaced agy conversations. */
export function cleanEphemeralAgyConversation(binary: string, conversationId: string): void {
	if (!conversationId) return;
	execFile(
		binary,
		["conversations", "clean", "-y", conversationId],
		{
			cwd: tmpdir(),
			env: externalCliEnv(),
			windowsHide: true,
			timeout: 15_000,
			killSignal: "SIGKILL",
			maxBuffer: 16_384,
		},
		() => {
			// Best-effort cleanup; ignore errors if already deleted.
		},
	);
}
