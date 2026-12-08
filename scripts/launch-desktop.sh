#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"

export PATH="$HOME/.local/bin:/usr/local/bin:/usr/bin:/bin:${PATH:-}"
cd "${REPO_ROOT}"

exec > "${TMPDIR:-/tmp}/learnharness-agy.log" 2>&1

# Build plugins before starting Next.js / Electron so Electron's 30s
# dev-server timeout never expires during plugin compilation.
npm run plugins:build-core
npm run plugins:build-authoring

npx next dev -H localhost &
NEXT_PID=$!

cleanup() {
	kill "${NEXT_PID}" 2>/dev/null || true
}
trap cleanup EXIT INT TERM

# Wait for Next.js (including cold Turbopack compile of /) before launching Electron.
for _ in $(seq 1 240); do
	if ! kill -0 "${NEXT_PID}" 2>/dev/null; then
		echo "[launch-desktop] next dev exited before becoming ready"
		exit 1
	fi
	if node -e 'fetch("http://localhost:3000").then(() => process.exit(0), () => process.exit(1))' 2>/dev/null; then
		break
	fi
	sleep 0.5
done

LH_DEV_URL=http://localhost:3000 npx electron .
