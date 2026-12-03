# Antigravity CLI (`agy`)

LearnHarness can use an externally installed **Google Antigravity CLI (`agy`)** as a model provider. The CLI owns authentication, routing, model access, and quota/billing; LearnHarness never stores or forwards your Antigravity credentials.

## Set up

1. Install and sign in to `agy` outside LearnHarness, under the same OS user running the LearnHarness server.
2. Ensure `agy` is on `PATH` or in `~/.local/bin/agy`.
3. Enable **Settings → Providers → External CLI → Antigravity CLI (agy)**. This opt-in is **off by default**.
4. Click **Check again** to verify the CLI version (minimum **1.5.0**) and refresh your account's available models from `agy models`.
5. Assign Antigravity models to **Strong**, **Cheap**, and **Vision** in **Settings → Models** (for example: `Gemini 4 Neon` on `Low`/`Medium` for Strong & Vision, and `Gemini 4 Carbon` on `Low` for Cheap).

## How LearnHarness integrates with `agy`

- **LearnHarness keeps control of the harness:** LearnHarness owns the UI, saved chats (`data/chats/`), knowledge graph (`data/graph/`), prompts, and tools.
- **Loopback MCP tool bridge:** Each `agy` subprocess runs in an isolated temporary directory with a generated `.agents/plugins/learnharness/` plugin pointing to a token-protected `127.0.0.1` Streamable HTTP MCP server. When `agy` calls a LearnHarness tool, the HTTP request is held while LearnHarness executes the tool (or waits for a learner answer) and then resumed seamlessly.
- **Tool & sandbox isolation:** `agy` is launched with `--sandbox`, `--disable-slash-commands`, and a `PreToolUse` hook (`hooks.json` + `tool-guard.mjs`) that hard-denies all built-in tools (`run_command`, `write_file`, `browser_*`, other MCP servers, etc.) except `call_mcp_tool` for `learnharness_learnharness` and `read_file` strictly inside the session's temporary `attachments/` directory (for images and visual PDF pages).
- **Warm reuse & `--resume`:**
  - Interactive chats keep a warm `--input-format stream-json` process in memory (up to 4 idle sessions, 10-minute idle timeout) so follow-up turns skip cold start and retain prompt caching.
  - Each LearnHarness chat stores its `agy` conversation ID, config hash, and message-prefix hashes in `data/antigravity-sessions.json`. After a restart or idle expiry, LearnHarness resumes the same `agy` conversation via `--resume` only if the system prompt, tools, and prior transcript prefix still match. If a chat transitions **Prober → Teacher**, compacts, or edits/retries history, LearnHarness starts fresh with full replay and automatically removes the replaced `agy` conversation.
  - Ephemeral background jobs (`extractor`, `auditor`, `compaction`, `pdfReader`, `visualMaker`) automatically delete their temporary `agy` conversation via `agy conversations clean -y <id>` when finished so they do not clutter `agy`'s `/resume` list.

## Troubleshooting

| Symptom | Check |
| --- | --- |
| Provider shows **Not found** | Verify `agy` is executable in `PATH` or `~/.local/bin/agy`, then click **Check again**. |
| Model list looks outdated | Click **Check again** under **Settings → Providers → External CLI → Antigravity CLI (agy)** to re-run `agy models`. |
| Slow first reply | The first turn cold-starts `agy`; subsequent turns reuse the warm process. Use `Low` or `Medium` thinking for faster responses. |
| Extra conversations in `agy /resume` | Run `agy conversations list` and `agy conversations clean <id...>` to remove any older conversations. |

## Maintainer entry points

- [`src/agent/antigravity/`](../src/agent/antigravity/) — binary discovery, installation/model probing, `pi-ai` provider, NDJSON parser, loopback MCP bridge, `PreToolUse` guard hook, session persistence, and streaming loop.
- [`src/server/antigravity.ts`](../src/server/antigravity.ts) & [`app/api/antigravity/route.ts`](../app/api/antigravity/route.ts) — Settings status & model-discovery endpoint.
- [`tests/antigravity.test.ts`](../tests/antigravity.test.ts) — unit tests for CLI event parsing, model discovery, tool-guard rules, MCP bridge auth/holding, and `--resume` prefix validation.
