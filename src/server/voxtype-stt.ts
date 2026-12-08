import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { DICTATION_SAMPLE_RATE, type DictationLanguage } from "../core/dictation.ts";

/** Build a 16kHz mono s16le WAV buffer from raw PCM bytes. */
export function buildMonoWavBuffer(pcm: Uint8Array): Buffer {
	const header = Buffer.alloc(44);
	header.write("RIFF", 0, "ascii");
	header.writeUInt32LE(36 + pcm.byteLength, 4);
	header.write("WAVE", 8, "ascii");
	header.write("fmt ", 12, "ascii");
	header.writeUInt32LE(16, 16);
	header.writeUInt16LE(1, 20); // PCM
	header.writeUInt16LE(1, 22); // mono
	header.writeUInt32LE(DICTATION_SAMPLE_RATE, 24);
	header.writeUInt32LE(DICTATION_SAMPLE_RATE * 2, 28);
	header.writeUInt16LE(2, 32);
	header.writeUInt16LE(16, 34);
	header.write("data", 36, "ascii");
	header.writeUInt32LE(pcm.byteLength, 40);
	return Buffer.concat([header, Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength)]);
}

/**
 * `voxtype transcribe` prints progress lines (`Loading audio file:...`,
 * `Audio format:...`, `Processing N samples (...s)...`) before the transcript.
 * Strip those header lines and return only the transcribed text.
 */
export function parseVoxtypeTranscribeStdout(stdout: string): string {
	const normalized = stdout.replace(/\r\n/g, "\n");
	const marker = /^Processing \d+ samples \([^)]+\)\.\.\.\s*$/m;
	const match = marker.exec(normalized);
	if (match) {
		return normalized.slice(match.index + match[0].length).trim();
	}
	return normalized
		.split("\n")
		.filter((line) => !/^(?:Loading audio file:|Audio format:|Processing \d+ samples )/.test(line))
		.join("\n")
		.trim();
}

export class VoxtypeError extends Error {
	constructor(message: string, readonly status = 502) {
		super(message);
	}
}

export async function transcribeVoxtype(
	pcm: Uint8Array<ArrayBuffer>,
	language: DictationLanguage | undefined,
	signal: AbortSignal,
): Promise<string> {
	signal.throwIfAborted();
	const dir = await mkdtemp(join(tmpdir(), "lh-voxtype-"));
	const wavPath = join(dir, "dictation.wav");
	try {
		await writeFile(wavPath, buildMonoWavBuffer(pcm));
		signal.throwIfAborted();
		const args = ["--quiet"];
		if (language) args.push("--language", language);
		args.push("transcribe", wavPath);

		const stdout = await new Promise<string>((resolve, reject) => {
			execFile(
				"voxtype",
				args,
				{ encoding: "utf8", maxBuffer: 4 * 1024 * 1024, signal },
				(err, out, stderr) => {
					if (err) {
						const code = (err as NodeJS.ErrnoException).code;
						if (code === "ENOENT") {
							reject(new VoxtypeError("Voxtype CLI was not found in PATH. Install voxtype or choose another dictation engine.", 503));
							return;
						}
						if (signal.aborted || err.name === "AbortError") {
							reject(err);
							return;
						}
						const detail = typeof stderr === "string" ? stderr.trim().split("\n")[0] : "";
						reject(new VoxtypeError(detail ? `Voxtype transcription failed: ${detail}` : "Voxtype transcription failed."));
						return;
					}
					resolve(out);
				},
			);
		});
		signal.throwIfAborted();
		return parseVoxtypeTranscribeStdout(stdout);
	} finally {
		await rm(dir, { recursive: true, force: true }).catch(() => undefined);
	}
}
