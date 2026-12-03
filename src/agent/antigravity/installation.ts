import { execFile } from "node:child_process";
import { tmpdir } from "node:os";
import type { Api, Model } from "@earendil-works/pi-ai";
import { externalCliEnv } from "../../core/auth-env.ts";
import { ANTIGRAVITY_MINIMUM_VERSION, type AntigravityStatus } from "../../core/contracts/antigravity.ts";
import { getAntigravityBinary } from "./binary.ts";
import { parseAgyModelsOutput } from "./provider.ts";

export type ReadAntigravityVersion = (binary: string) => Promise<string>;

/** No shell, auth-status command, model call, or credential-file inspection. */
export const readAntigravityVersion: ReadAntigravityVersion = (binary) => new Promise((resolve, reject) => {
	execFile(binary, ["--version"], {
		cwd: tmpdir(), env: externalCliEnv(), windowsHide: true,
		timeout: 5_000, killSignal: "SIGKILL", maxBuffer: 4_096,
	}, (error, stdout) => error ? reject(error) : resolve(stdout));
});

/** Best-effort live model catalog discovery via `agy models`. */
export async function discoverAntigravityModels(
	findBinary: () => string | null = getAntigravityBinary,
): Promise<Model<Api>[]> {
	const binary = findBinary();
	if (!binary) return [];
	try {
		const stdout = await new Promise<string>((resolve, reject) => {
			execFile(binary, ["models"], {
				cwd: tmpdir(), env: externalCliEnv(), windowsHide: true,
				timeout: 8_000, killSignal: "SIGKILL", maxBuffer: 65_536,
			}, (error, out) => error ? reject(error) : resolve(out));
		});
		return parseAgyModelsOutput(stdout);
	} catch {
		return [];
	}
}

export async function inspectAntigravityInstallation(
	findBinary: () => string | null = getAntigravityBinary,
	readVersion: ReadAntigravityVersion = readAntigravityVersion,
): Promise<AntigravityStatus> {
	const base = { version: null, minimumVersion: ANTIGRAVITY_MINIMUM_VERSION };
	const binary = findBinary();
	if (!binary) return { ...base, state: "not-found" };
	try {
		const output = await readVersion(binary);
		const match = /(\d+)\.(\d+)\.(\d+)/.exec(output.trim());
		if (!match) return { ...base, state: "version-unchecked" };
		const parts = match.slice(1).map(Number);
		if (!parts.every(Number.isSafeInteger)) return { ...base, state: "version-unchecked" };
		const minimum = ANTIGRAVITY_MINIMUM_VERSION.split(".").map(Number);
		const differing = parts.findIndex((part, index) => part !== minimum[index]);
		const meetsMinimum = differing === -1 || parts[differing]! > minimum[differing]!;
		return { ...base, version: parts.join("."), state: meetsMinimum ? "meets-minimum" : "update-required" };
	} catch {
		return { ...base, state: "version-unchecked" };
	}
}
