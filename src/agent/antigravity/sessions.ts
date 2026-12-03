import { execFile } from "node:child_process";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";

import { PATHS } from "../../../config.ts";
import { externalCliEnv } from "../../core/auth-env.ts";

type SavedSessionEntry = {
	conversationId: string;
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

export function readSavedAgyConversationId(sessionId: string, filePath?: string): string | null {
	const entry = readAll(filePath)[sessionId];
	return typeof entry?.conversationId === "string" && entry.conversationId.length > 0
		? entry.conversationId
		: null;
}

export function saveAgyConversationId(sessionId: string, conversationId: string, filePath?: string): void {
	if (!sessionId || !conversationId) return;
	const map = readAll(filePath);
	map[sessionId] = { conversationId, updatedAt: Date.now() };
	writeAll(map, filePath);
}

export function deleteSavedAgyConversationId(sessionId: string, filePath?: string): void {
	if (!sessionId) return;
	const map = readAll(filePath);
	if (!(sessionId in map)) return;
	delete map[sessionId];
	writeAll(map, filePath);
}

/** Fire-and-forget cleanup for ephemeral background-job conversations (extractor, auditor, etc.). */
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
