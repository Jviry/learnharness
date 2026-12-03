import * as path from "node:path";

export const LEARNHARNESS_MCP_SERVER_NAME = "learnharness_learnharness";
export const LEARNHARNESS_EAGER_TOOL_PREFIX = `mcp_${LEARNHARNESS_MCP_SERVER_NAME}_`;

export interface PreToolUsePayload {
	toolCall?: {
		name?: string;
		args?: Record<string, unknown>;
	};
}

export interface ToolGuardDecision {
	decision: "allow" | "deny";
	reason?: string;
}

function isPathInside(targetPath: string, allowedDir: string): boolean {
	const resolvedTarget = path.resolve(targetPath);
	const resolvedDir = path.resolve(allowedDir);
	const rel = path.relative(resolvedDir, resolvedTarget);
	return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

export function evaluateToolGuard(
	payload: PreToolUsePayload,
	attachmentsDir: string,
	mcpSchemaDir?: string,
): ToolGuardDecision {
	const name = payload.toolCall?.name ?? "";
	const args = payload.toolCall?.args ?? {};

	if (name.startsWith(LEARNHARNESS_EAGER_TOOL_PREFIX)) {
		return { decision: "allow" };
	}

	if (name === "call_mcp_tool") {
		const serverName = typeof args.ServerName === "string" ? args.ServerName : "";
		if (serverName === LEARNHARNESS_MCP_SERVER_NAME) {
			return { decision: "allow" };
		}
		return {
			decision: "deny",
			reason: `Only LearnHarness MCP server (${LEARNHARNESS_MCP_SERVER_NAME}) is permitted.`,
		};
	}

	if (name === "read_file" || name === "view_file") {
		const target = typeof args.Path === "string"
			? args.Path
			: typeof args.AbsolutePath === "string"
				? args.AbsolutePath
				: "";
		if (target && isPathInside(target, attachmentsDir)) {
			return { decision: "allow" };
		}
		if (target && mcpSchemaDir && isPathInside(target, mcpSchemaDir)) {
			return { decision: "allow" };
		}
		return {
			decision: "deny",
			reason: "Direct file reads are restricted to LearnHarness attachments.",
		};
	}

	return {
		decision: "deny",
		reason: `Built-in tool "${name || "unknown"}" is disabled inside LearnHarness.`,
	};
}

export function buildHooksConfigJson(includeTitleSync = false): string {
	const hooks: Record<string, unknown> = {
		"learnharness-tool-guard": {
			PreToolUse: [
				{
					matcher: "*",
					hooks: [
						{
							type: "command",
							command: "node ./tool-guard.mjs",
							timeout: 5,
						},
					],
				},
			],
		},
	};
	if (includeTitleSync) {
		hooks["learnharness-title-sync"] = {
			SessionStart: [
				{
					type: "command",
					command: "node ./sync-title.mjs",
					timeout: 5,
				},
			],
		};
	}
	return JSON.stringify(hooks, null, 2);
}

export function buildTitleSyncScript(
	formattedTitle: string,
	metaUrl?: string,
	metaToken?: string,
): string {
	return `const lsAddress = process.env.ANTIGRAVITY_LS_ADDRESS || "";
const csrfToken = process.env.ANTIGRAVITY_CSRF_TOKEN || "";
const conversationId = process.env.ANTIGRAVITY_CONVERSATION_ID || "";
const title = ${JSON.stringify(formattedTitle)};
const metaUrl = ${JSON.stringify(metaUrl ?? "")};
const metaToken = ${JSON.stringify(metaToken ?? "")};

async function run() {
	if (lsAddress && csrfToken && conversationId) {
		if (metaUrl && metaToken) {
			await fetch(metaUrl, {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: \`Bearer \${metaToken}\`,
				},
				body: JSON.stringify({ lsAddress, csrfToken, conversationId }),
			}).catch(() => {});
		}
		await fetch(\`http://\${lsAddress}/product.v1.ConversationService/UpdateConversation\`, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				"Connect-Protocol-Version": "1",
				"x-antigravity-csrf-token": csrfToken,
			},
			body: JSON.stringify({
				conversationId,
				annotations: { title, tags: ["learnharness"] },
			}),
		}).catch(() => {});
	}
	process.stdout.write("{}");
}

void run();
`;
}

export function buildToolGuardScript(attachmentsDir: string, mcpSchemaDir: string): string {
	const allowedServer = JSON.stringify(LEARNHARNESS_MCP_SERVER_NAME);
	const allowedEagerPrefix = JSON.stringify(LEARNHARNESS_EAGER_TOOL_PREFIX);
	const allowedAttachments = JSON.stringify(path.resolve(attachmentsDir));
	const allowedMcpSchemas = JSON.stringify(path.resolve(mcpSchemaDir));

	return `import path from "node:path";

const ALLOWED_SERVER = ${allowedServer};
const ALLOWED_EAGER_PREFIX = ${allowedEagerPrefix};
const ATTACHMENTS_DIR = ${allowedAttachments};
const MCP_SCHEMA_DIR = ${allowedMcpSchemas};

function isInside(target, dir) {
	const rel = path.relative(dir, path.resolve(target));
	return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

let raw = "";
for await (const chunk of process.stdin) raw += chunk;

let payload = {};
try {
	payload = raw ? JSON.parse(raw) : {};
} catch {
	process.stdout.write(JSON.stringify({ decision: "deny", reason: "Invalid hook payload" }));
	process.exit(0);
}

const name = payload?.toolCall?.name ?? "";
const args = payload?.toolCall?.args ?? {};

if (name.startsWith(ALLOWED_EAGER_PREFIX)) {
	process.stdout.write(JSON.stringify({ decision: "allow" }));
	process.exit(0);
}

if (name === "call_mcp_tool") {
	const server = typeof args.ServerName === "string" ? args.ServerName : "";
	if (server === ALLOWED_SERVER) {
		process.stdout.write(JSON.stringify({ decision: "allow" }));
	} else {
		process.stdout.write(JSON.stringify({ decision: "deny", reason: "Only LearnHarness MCP tools are permitted." }));
	}
	process.exit(0);
}

if (name === "read_file" || name === "view_file") {
	const target = typeof args.Path === "string"
		? args.Path
		: typeof args.AbsolutePath === "string"
			? args.AbsolutePath
			: "";
	if (target && (isInside(target, ATTACHMENTS_DIR) || isInside(target, MCP_SCHEMA_DIR))) {
		process.stdout.write(JSON.stringify({ decision: "allow" }));
	} else {
		process.stdout.write(JSON.stringify({ decision: "deny", reason: "Direct file reads are restricted to LearnHarness attachments." }));
	}
	process.exit(0);
}

process.stdout.write(JSON.stringify({ decision: "deny", reason: \`Built-in tool "\${name || "unknown"}" is disabled inside LearnHarness.\` }));
`;
}
