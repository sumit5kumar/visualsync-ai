import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import crypto from "node:crypto";
import { ENV } from "./_core/env";
import { storageKeyPath, storagePut } from "./storage";
import { DEEPGRAM_LISTEN_ENDPOINT, TranscriptionProviderError } from "./transcriptionProviders";

// Long recordings exceed Deepgram's synchronous response window (the upload of a
// large body trips a front-end 408 before processing finishes). The supported
// no-chunking path is remote-URL submission + the async Callback feature: we send
// a tiny JSON body pointing at a public audio URL, Deepgram fetches the audio
// itself and POSTs the full transcript back to our callback when done.
export const DEEPGRAM_ASYNC_MIN_DURATION_MS = 5 * 60_000;
export const DEEPGRAM_CALLBACK_MAX_WAIT_MS = 15 * 60_000;

export type DeepgramPending = {
  requestId: string;
  token: string;
  mp3Key: string;
  submittedAtMs: number;
  fallbackRetryAtMs: number;
};

/** Public base URL Deepgram can reach (audio fetch + callback). Null when only localhost is available, so short audio keeps the proven synchronous path. */
export function deepgramAsyncBaseUrl(): string | null {
  const explicit = process.env.PUBLIC_BASE_URL?.trim();
  if (explicit) return explicit.replace(/\/+$/, "");
  const site = ENV.siteUrl;
  if (site && !/localhost|127\.0\.0\.1/.test(site)) return site;
  return null;
}

function isMp3(mimeType: string, storageKey: string) {
  return mimeType === "audio/mpeg" || storageKey.toLowerCase().endsWith(".mp3");
}

function publicStorageUrl(baseUrl: string, key: string) {
  return `${baseUrl}/manus-storage/${key.split("/").map(encodeURIComponent).join("/")}`;
}

async function compressToMp3(sourcePath: string): Promise<Buffer> {
  const dir = await mkdtemp(join(tmpdir(), "visualsync-dg-async-"));
  const out = join(dir, "audio.mp3");
  try {
    await new Promise<void>((resolveProcess, rejectProcess) => {
      execFile(process.env.FFMPEG_PATH?.trim() || "ffmpeg", [
        "-nostdin", "-hide_banner", "-loglevel", "error", "-xerror", "-y",
        "-i", sourcePath, "-map", "0:a:0", "-vn", "-sn", "-dn",
        "-map_metadata", "-1", "-map_chapters", "-1",
        "-ac", "1", "-ar", "16000", "-c:a", "libmp3lame", "-b:a", "48k", "-f", "mp3", out,
      ], { shell: false, windowsHide: true, timeout: 10 * 60_000, killSignal: "SIGKILL", maxBuffer: 64 * 1024 },
        error => error ? rejectProcess(error) : resolveProcess());
    });
    return await readFile(out);
  } catch (error) {
    const failure = error as NodeJS.ErrnoException;
    const unavailable = ["ENOENT", "ENOTDIR", "EACCES", "EPERM"].includes(failure.code ?? "");
    throw new TranscriptionProviderError(unavailable
      ? "FFmpeg is unavailable to compress the narration for Deepgram. Install FFmpeg or set FFMPEG_PATH."
      : "FFmpeg could not compress the narration for Deepgram asynchronous transcription.", "DEEPGRAM_NOVA2", false);
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }).catch(() => {});
  }
}

/** Compress (WAV only) + store the audio publicly, then submit it to Deepgram by URL with an async callback. Returns the pending marker the job stores until the transcript arrives. */
export async function submitDeepgramAsyncTranscription(input: { projectId: number; narrationStorageKey: string; narrationMimeType: string }): Promise<DeepgramPending> {
  const baseUrl = deepgramAsyncBaseUrl();
  if (!baseUrl) throw new TranscriptionProviderError("Deepgram asynchronous transcription needs a public PUBLIC_BASE_URL (or SITE_URL).", "DEEPGRAM_NOVA2", false);
  const apiKey = process.env.DEEPGRAM_API_KEY?.trim();
  if (!apiKey) throw new TranscriptionProviderError("Deepgram Nova-2 is selected, but no DEEPGRAM_API_KEY is configured on the server.", "DEEPGRAM_NOVA2", false, 400);

  let mp3Key = input.narrationStorageKey;
  if (!isMp3(input.narrationMimeType, input.narrationStorageKey)) {
    const mp3Bytes = await compressToMp3(storageKeyPath(input.narrationStorageKey));
    mp3Key = (await storagePut(`deepgram-async/${input.projectId}.mp3`, mp3Bytes, "audio/mpeg")).key;
  }

  const token = crypto.randomUUID();
  const callbackUrl = `${baseUrl}/api/deepgram/callback?project=${input.projectId}&token=${token}`;
  const params = new URLSearchParams({
    model: "nova-2", language: "hi", smart_format: "true", punctuate: "true",
    utterances: "true", utt_split: "0.8", callback: callbackUrl, callback_method: "post",
  });

  let response: Response;
  try {
    response = await fetch(`${DEEPGRAM_LISTEN_ENDPOINT}?${params}`, {
      method: "POST",
      headers: { Authorization: `Token ${apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({ url: publicStorageUrl(baseUrl, mp3Key) }),
      signal: AbortSignal.timeout(60_000),
    });
  } catch {
    throw new TranscriptionProviderError("Deepgram could not be reached to submit the recording for asynchronous transcription.", "DEEPGRAM_NOVA2", true);
  }
  if (!response.ok) {
    const retryable = response.status === 408 || response.status === 429 || response.status >= 500;
    throw new TranscriptionProviderError(response.status === 401 || response.status === 403
      ? "Deepgram rejected this API key."
      : `Deepgram asynchronous submission failed (${response.status}).`, "DEEPGRAM_NOVA2", retryable, response.status);
  }
  const payload = await response.json().catch(() => null) as { request_id?: string } | null;
  const requestId = String(payload?.request_id ?? "");
  if (!requestId) throw new TranscriptionProviderError("Deepgram accepted the recording but returned no request_id.", "DEEPGRAM_NOVA2", true);
  const submittedAtMs = Date.now();
  return { requestId, token, mp3Key, submittedAtMs, fallbackRetryAtMs: submittedAtMs + DEEPGRAM_CALLBACK_MAX_WAIT_MS };
}