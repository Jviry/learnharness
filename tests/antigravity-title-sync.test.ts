import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";

import {
	AGY_TITLE_PREFIX,
	formatAgyConversationTitle,
	readAcpSessionMeta,
	stageAcpTitleSyncHook,
} from "../src/agent/antigravity/title-sync.ts";

const execFileAsync = promisify(execFile);

test("formatAgyConversationTitle normalizes prefixes and blank titles", () => {
	assert.equal(formatAgyConversationTitle("Origin of Geosphere"), `${AGY_TITLE_PREFIX} Origin of Geosphere`);
	assert.equal(formatAgyConversationTitle("  [learnharness]   Plate   Tectonics  "), `${AGY_TITLE_PREFIX} Plate Tectonics`);
	assert.equal(formatAgyConversationTitle("   "), `${AGY_TITLE_PREFIX} Untitled session`);
});

test("stageAcpTitleSyncHook stages plugin and captures LS metadata without network I/O", async () => {
	const dir = await mkdtemp(join(tmpdir(), "lh-agy-title-sync-"));
	try {
		const metaPath = await stageAcpTitleSyncHook(dir);
		const pluginDir = join(dir, ".agents", "plugins", "learnharness");
		const hooks = JSON.parse(await readFile(join(pluginDir, "hooks.json"), "utf8")) as {
			hooks?: { SessionStart?: unknown[] };
		};
		assert.ok(Array.isArray(hooks.hooks?.SessionStart) && hooks.hooks.SessionStart.length === 1);

		const { stdout } = await execFileAsync(process.execPath, [join(pluginDir, "sync-title.mjs")], {
			env: {
				...process.env,
				ANTIGRAVITY_LS_ADDRESS: "127.0.0.1:43210",
				ANTIGRAVITY_CSRF_TOKEN: "test-csrf-token",
				ANTIGRAVITY_CONVERSATION_ID: "conv-123",
			},
			timeout: 5_000,
		});
		assert.equal(stdout.trim(), "{}");

		const meta = await readAcpSessionMeta(metaPath, { maxAttempts: 2, intervalMs: 10 });
		assert.deepEqual(meta, {
			lsAddress: "127.0.0.1:43210",
			csrfToken: "test-csrf-token",
			conversationId: "conv-123",
		});
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("readAcpSessionMeta returns null when metadata file is absent", async () => {
	const dir = await mkdtemp(join(tmpdir(), "lh-agy-title-sync-miss-"));
	try {
		const meta = await readAcpSessionMeta(join(dir, "session-meta.json"), { maxAttempts: 2, intervalMs: 10 });
		assert.equal(meta, null);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});
