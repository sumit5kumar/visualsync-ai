import decodeMp3 from "@audio/decode-mp3";
import { execFile } from "node:child_process";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { extname, join, resolve } from "node:path";

const TARGET_SAMPLE_RATE = 16_000;
const SINGLE_SHOT_MAX_BYTES = 18 * 1024 * 1024;
const TRANSCODING_TIMEOUT_MS = 10 * 60 * 1000;
const TRANSCODING_MAX_BUFFER_BYTES = 64 * 1024;
const COMPACT_AUDIO_MIME_TYPES: Record<string, string> = {
  ".mp3": "audio/mpeg",
  ".m4a": "audio/mp4",
  ".ogg": "audio/ogg",
};

/** Prepare one full recording; the caller must await cleanup() in a finally block. */
export async function prepareSingleShotAudioFile(originalAudioPath: string): Promise<{
  sendPath: string;
  mimeType: string;
  cleanup: () => Promise<void>;
}> {
  let source;
  try {
    source = await stat(originalAudioPath);
  } catch {
    throw new Error("Cannot read the source audio file. Check that it exists and is accessible.");
  }
  if (!source.isFile() || source.size === 0) {
    throw new Error("The source audio must be a non-empty file.");
  }

  const directMimeType = COMPACT_AUDIO_MIME_TYPES[extname(originalAudioPath).toLowerCase()];
  if (directMimeType && source.size <= SINGLE_SHOT_MAX_BYTES) {
    return { sendPath: originalAudioPath, mimeType: directMimeType, cleanup: async () => {} };
  }

  let temporaryDirectory: string;
  try {
    temporaryDirectory = await mkdtemp(join(tmpdir(), "visualsync-audio-"));
  } catch {
    throw new Error("Cannot create temporary audio storage. Check space and permissions in the system temporary directory.");
  }
  const sendPath = join(temporaryDirectory, "audio.mp3");
  const cleanup = async () => {
    try {
      await rm(temporaryDirectory, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    } catch {
      throw new Error("Cannot remove temporary audio files. Check permissions in the system temporary directory.");
    }
  };

  try {
    try {
      await new Promise<void>((resolveProcess, rejectProcess) => {
        execFile(process.env.FFMPEG_PATH?.trim() || "ffmpeg", [
          "-nostdin", "-hide_banner", "-loglevel", "error", "-xerror", "-y",
          "-i", resolve(originalAudioPath),
          "-map", "0:a:0", "-vn", "-sn", "-dn",
          "-map_metadata", "-1", "-map_chapters", "-1",
          "-ac", "1", "-ar", String(TARGET_SAMPLE_RATE),
          "-c:a", "libmp3lame", "-b:a", "48k", "-f", "mp3", sendPath,
        ], {
          shell: false,
          windowsHide: true,
          timeout: TRANSCODING_TIMEOUT_MS,
          killSignal: "SIGKILL",
          maxBuffer: TRANSCODING_MAX_BUFFER_BYTES,
        }, error => error ? rejectProcess(error) : resolveProcess());
      });
    } catch (error) {
      // Never expose execFile's message, command, stderr or paths to API clients/logs.
      const failure = error as NodeJS.ErrnoException & { killed?: boolean };
      if (["ENOENT", "ENOTDIR", "EACCES", "EPERM"].includes(failure.code ?? "")) {
        throw new Error("FFmpeg is unavailable. Install FFmpeg on PATH or set FFMPEG_PATH to an accessible FFmpeg executable.");
      }
      if (failure.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") {
        throw new Error("FFmpeg exceeded its diagnostic output limit. Verify that the source is valid audio and retry.");
      }
      if (failure.killed) {
        throw new Error("FFmpeg was stopped after exceeding its 10-minute processing limit. Use a smaller recording or a faster machine and retry.");
      }
      throw new Error("FFmpeg could not compress the full recording. Verify that the source is valid audio and FFmpeg supports MP3 encoding (libmp3lame).");
    }

    let output;
    try {
      output = await stat(sendPath);
    } catch {
      throw new Error("Cannot read the compressed audio file. Check temporary storage space and permissions, then retry.");
    }
    if (!output.isFile() || output.size === 0) {
      throw new Error("FFmpeg did not produce a non-empty audio file. Verify that the source contains a valid audio stream.");
    }
    if (output.size > SINGLE_SHOT_MAX_BYTES) {
      throw new Error("The full recording still exceeds the 18 MiB single-shot limit after mono 16 kHz / 48 kbps MP3 compression. Use a smaller recording; the audio was not truncated or split.");
    }
    return { sendPath, mimeType: "audio/mpeg", cleanup };
  } catch (error) {
    try {
      await cleanup();
    } catch {
      throw new Error(`${(error as Error).message} Temporary audio cleanup also failed; check permissions in the system temporary directory.`);
    }
    throw error;
  }
}

function writeAscii(view: DataView, offset: number, value: string) {
  for (let index = 0; index < value.length; index++) view.setUint8(offset + index, value.charCodeAt(index));
}

export async function mp3ToMonoWav(source: Uint8Array) {
  const decoded = await decodeMp3(source);
  const frames = Math.max(1, Math.floor((decoded.channelData[0]?.length ?? 0) * TARGET_SAMPLE_RATE / decoded.sampleRate));
  const bytes = new Uint8Array(44 + frames * 2);
  const view = new DataView(bytes.buffer);
  writeAscii(view, 0, "RIFF");
  view.setUint32(4, bytes.length - 8, true);
  writeAscii(view, 8, "WAVE");
  writeAscii(view, 12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, TARGET_SAMPLE_RATE, true);
  view.setUint32(28, TARGET_SAMPLE_RATE * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeAscii(view, 36, "data");
  view.setUint32(40, frames * 2, true);

  for (let frame = 0; frame < frames; frame++) {
    const sourceFrame = Math.min(Math.floor(frame * decoded.sampleRate / TARGET_SAMPLE_RATE), (decoded.channelData[0]?.length ?? 1) - 1);
    const sample = decoded.channelData.reduce((total, channel) => total + (channel[sourceFrame] ?? 0), 0) / Math.max(1, decoded.channelData.length);
    view.setInt16(44 + frame * 2, Math.max(-1, Math.min(1, sample)) * 0x7fff, true);
  }

  return bytes;
}
