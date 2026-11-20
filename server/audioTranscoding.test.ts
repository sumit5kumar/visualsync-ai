import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

const mocks = vi.hoisted(() => ({
  execFile: vi.fn(),
  stat: vi.fn(),
  mkdtemp: vi.fn(),
  rm: vi.fn(),
  decodeMp3: vi.fn(),
}));

vi.mock("node:child_process", () => ({ execFile: mocks.execFile }));
vi.mock("node:fs/promises", () => ({ stat: mocks.stat, mkdtemp: mocks.mkdtemp, rm: mocks.rm }));
vi.mock("@audio/decode-mp3", () => ({ default: mocks.decodeMp3 }));

import { mp3ToMonoWav, prepareSingleShotAudioFile } from "./audioTranscoding";

const MAX_BYTES = 18 * 1024 * 1024;
const sourcePath = join(tmpdir(), "private originals", "recording.wav");
const secret = "private-source-path API_KEY=not-for-logs";
const file = (size: number, isFile = true) => ({ size, isFile: () => isFile });

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubEnv("FFMPEG_PATH", "");
  let directoryId = 0;
  mocks.mkdtemp.mockImplementation(async (prefix: string) => `${prefix}test-${++directoryId}`);
  mocks.stat.mockResolvedValue(file(1024));
  mocks.rm.mockResolvedValue(undefined);
  mocks.execFile.mockImplementation((_binary, _args, _options, callback) => {
    callback(null, "", "");
    return {};
  });
});

afterEach(() => {
  vi.unstubAllEnvs();
});

function failProcess(properties: Record<string, unknown>) {
  mocks.execFile.mockImplementation((_binary, _args, _options, callback) => {
    callback(Object.assign(new Error(secret), { stderr: secret, ...properties }), "", secret);
    return {};
  });
}

describe("prepareSingleShotAudioFile", () => {
  it.each([
    [".mp3", "audio/mpeg"],
    [".m4a", "audio/mp4"],
    [".ogg", "audio/ogg"],
    [".MP3", "audio/mpeg"],
    [".M4A", "audio/mp4"],
    [".OGG", "audio/ogg"],
  ])("passes compact %s through unchanged, including exactly 18 MiB", async (extension, mimeType) => {
    for (const size of [1, MAX_BYTES]) {
      const original = join(tmpdir(), `original${extension}`);
      mocks.stat.mockResolvedValue(file(size));
      const prepared = await prepareSingleShotAudioFile(original);
      expect(prepared.sendPath).toBe(original);
      expect(prepared.mimeType).toBe(mimeType);
      await prepared.cleanup();
      await prepared.cleanup();
    }
    expect(mocks.execFile).not.toHaveBeenCalled();
    expect(mocks.mkdtemp).not.toHaveBeenCalled();
    expect(mocks.rm).not.toHaveBeenCalled();
    expect(mocks.decodeMp3).not.toHaveBeenCalled();
  });

  it.each([".wav", ".WAV", ".flac", ".aac", ".mp4", ".webm", ".unknown", ""])(
    "compresses even a small %s source instead of dispatching it directly", async extension => {
      const prepared = await prepareSingleShotAudioFile(join(tmpdir(), `source${extension}`));
      expect(prepared.mimeType).toBe("audio/mpeg");
      expect(mocks.execFile).toHaveBeenCalledTimes(1);
      expect(mocks.stat).toHaveBeenLastCalledWith(prepared.sendPath);
      await prepared.cleanup();
    },
  );

  it.each([".mp3", ".m4a", ".ogg", ".wav"])("compresses %s just over the size limit once", async extension => {
    const original = join(tmpdir(), `original${extension}`);
    mocks.stat.mockResolvedValueOnce(file(MAX_BYTES + 1));
    const prepared = await prepareSingleShotAudioFile(original);
    expect(prepared.sendPath).not.toBe(original);
    expect(prepared.mimeType).toBe("audio/mpeg");
    expect(mocks.execFile).toHaveBeenCalledTimes(1);
    expect(mocks.decodeMp3).not.toHaveBeenCalled();
    await prepared.cleanup();
  });

  it("uses one shell-free, full-duration mono 16 kHz / 48 kbps MP3 encode with bounded resources", async () => {
    const original = join(tmpdir(), "private originals", "audio ; $(command) & recording.wav");
    const prepared = await prepareSingleShotAudioFile(original);
    const [binary, args, options] = mocks.execFile.mock.calls[0];
    expect(binary).toBe("ffmpeg");
    expect(args).toEqual([
      "-nostdin", "-hide_banner", "-loglevel", "error", "-xerror", "-y",
      "-i", resolve(original),
      "-map", "0:a:0", "-vn", "-sn", "-dn",
      "-map_metadata", "-1", "-map_chapters", "-1",
      "-ac", "1", "-ar", "16000", "-c:a", "libmp3lame", "-b:a", "48k", "-f", "mp3", prepared.sendPath,
    ]);
    for (const cuttingOption of ["-t", "-to", "-ss", "-fs", "-shortest", "-segment_time"]) {
      expect(args).not.toContain(cuttingOption);
    }
    expect(options).toEqual({
      shell: false, windowsHide: true, timeout: 600_000, killSignal: "SIGKILL", maxBuffer: 64 * 1024,
    });
    expect(mocks.mkdtemp).toHaveBeenCalledWith(join(tmpdir(), "visualsync-audio-"));
    expect(dirname(prepared.sendPath)).not.toBe(dirname(original));
    expect(mocks.rm).not.toHaveBeenCalled();
    await prepared.cleanup();
    await prepared.cleanup();
    expect(mocks.rm).toHaveBeenCalledTimes(2);
    expect(mocks.rm).toHaveBeenLastCalledWith(dirname(prepared.sendPath), {
      recursive: true, force: true, maxRetries: 3, retryDelay: 100,
    });
    expect(mocks.rm.mock.calls.every(([path]) => path !== original)).toBe(true);
  });

  it("honors a configured executable path without using a shell", async () => {
    const binary = join(tmpdir(), "custom ffmpeg", "ffmpeg.exe");
    vi.stubEnv("FFMPEG_PATH", binary);
    const prepared = await prepareSingleShotAudioFile(sourcePath);
    expect(mocks.execFile.mock.calls[0][0]).toBe(binary);
    expect(mocks.execFile.mock.calls[0][2].shell).toBe(false);
    await prepared.cleanup();
  });

  it("uses independent temporary directories for concurrent preparation of the same source", async () => {
    const [first, second] = await Promise.all([
      prepareSingleShotAudioFile(sourcePath), prepareSingleShotAudioFile(sourcePath),
    ]);
    expect(first.sendPath).not.toBe(second.sendPath);
    await first.cleanup();
    expect(mocks.rm).not.toHaveBeenCalledWith(dirname(second.sendPath), expect.anything());
    await second.cleanup();
    expect(mocks.rm).toHaveBeenCalledTimes(2);
  });

  it("accepts a compressed file exactly at the limit", async () => {
    mocks.stat.mockResolvedValueOnce(file(MAX_BYTES * 4)).mockResolvedValueOnce(file(MAX_BYTES));
    const prepared = await prepareSingleShotAudioFile(sourcePath);
    expect(prepared.mimeType).toBe("audio/mpeg");
    expect(mocks.stat).toHaveBeenCalledTimes(2);
    await prepared.cleanup();
  });

  it("rejects an oversized full MP3 and cleans up without retrying, truncating or chunking", async () => {
    mocks.stat.mockResolvedValueOnce(file(MAX_BYTES * 4)).mockResolvedValueOnce(file(MAX_BYTES + 1));
    await expect(prepareSingleShotAudioFile(sourcePath)).rejects.toThrow(
      /18 MiB single-shot limit.*48 kbps.*not truncated or split/,
    );
    expect(mocks.execFile).toHaveBeenCalledTimes(1);
    expect(mocks.rm).toHaveBeenCalledTimes(1);
    expect(mocks.rm.mock.calls[0][0]).toBe(dirname(mocks.execFile.mock.calls[0][1].at(-1)));
  });

  it.each([
    [{ code: "ENOENT" }, /Install FFmpeg on PATH or set FFMPEG_PATH/],
    [{ code: "ENOTDIR" }, /Install FFmpeg on PATH or set FFMPEG_PATH/],
    [{ code: "EACCES" }, /accessible FFmpeg executable/],
    [{ code: "EPERM" }, /accessible FFmpeg executable/],
    [{ killed: true, signal: "SIGKILL" }, /10-minute processing limit/],
    [{ code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER", killed: true }, /diagnostic output limit/],
    [{ code: 1 }, /valid audio.*libmp3lame/],
  ])("cleans failed subprocess output and sanitizes diagnostics (%j)", async (properties, message) => {
    failProcess(properties);
    const error = await prepareSingleShotAudioFile(sourcePath).then(
      () => { throw new Error("Expected audio preparation to fail"); },
      error => error as Error,
    );
    expect(error).toBeInstanceOf(Error);
    expect(error.message).toMatch(message);
    expect(String(error)).not.toContain(secret);
    expect(String(error)).not.toContain(sourcePath);
    expect(error.cause).toBeUndefined();
    expect(mocks.execFile).toHaveBeenCalledTimes(1);
    expect(mocks.stat).toHaveBeenCalledTimes(1);
    expect(mocks.rm).toHaveBeenCalledTimes(1);
  });

  it("cleans up and sanitizes synchronous subprocess startup failures", async () => {
    mocks.execFile.mockImplementation(() => { throw new Error(secret); });
    await expect(prepareSingleShotAudioFile(sourcePath)).rejects.toThrow(/FFmpeg could not compress/);
    expect(mocks.rm).toHaveBeenCalledTimes(1);
  });

  it("rejects an inaccessible source without leaking its path or allocating temporary storage", async () => {
    mocks.stat.mockRejectedValueOnce(new Error(secret));
    await expect(prepareSingleShotAudioFile(sourcePath)).rejects.toThrow(
      "Cannot read the source audio file. Check that it exists and is accessible.",
    );
    expect(mocks.mkdtemp).not.toHaveBeenCalled();
    expect(mocks.execFile).not.toHaveBeenCalled();
  });

  it.each([file(0), file(1024, false)])("rejects empty and non-file sources (%j)", async source => {
    mocks.stat.mockResolvedValueOnce(source);
    await expect(prepareSingleShotAudioFile(sourcePath)).rejects.toThrow(/non-empty file/);
    expect(mocks.mkdtemp).not.toHaveBeenCalled();
    expect(mocks.execFile).not.toHaveBeenCalled();
  });

  it("sanitizes temporary-directory creation failures", async () => {
    mocks.mkdtemp.mockRejectedValueOnce(new Error(secret));
    await expect(prepareSingleShotAudioFile(sourcePath)).rejects.toThrow(
      "Cannot create temporary audio storage. Check space and permissions in the system temporary directory.",
    );
    expect(mocks.execFile).not.toHaveBeenCalled();
    expect(mocks.rm).not.toHaveBeenCalled();
  });

  it("cleans up if the encoded output cannot be statted", async () => {
    mocks.stat.mockResolvedValueOnce(file(1024)).mockRejectedValueOnce(new Error(secret));
    await expect(prepareSingleShotAudioFile(sourcePath)).rejects.toThrow(
      "Cannot read the compressed audio file. Check temporary storage space and permissions, then retry.",
    );
    expect(mocks.rm).toHaveBeenCalledTimes(1);
  });

  it.each([file(0), file(1024, false)])("cleans up empty or invalid encoded output (%j)", async output => {
    mocks.stat.mockResolvedValueOnce(file(1024)).mockResolvedValueOnce(output);
    await expect(prepareSingleShotAudioFile(sourcePath)).rejects.toThrow(/did not produce a non-empty audio file/);
    expect(mocks.rm).toHaveBeenCalledTimes(1);
  });

  it("sanitizes cleanup failures and allows a subsequent cleanup attempt", async () => {
    const prepared = await prepareSingleShotAudioFile(sourcePath);
    mocks.rm.mockRejectedValueOnce(new Error(secret));
    await expect(prepared.cleanup()).rejects.toThrow(
      "Cannot remove temporary audio files. Check permissions in the system temporary directory.",
    );
    await expect(prepared.cleanup()).resolves.toBeUndefined();
    expect(mocks.rm).toHaveBeenCalledTimes(2);
  });

  it("reports both preparation and cleanup failures without exposing either raw error", async () => {
    failProcess({ code: "ENOENT" });
    mocks.rm.mockRejectedValueOnce(new Error(secret));
    const error = await prepareSingleShotAudioFile(sourcePath).then(
      () => { throw new Error("Expected audio preparation to fail"); },
      error => error as Error,
    );
    expect(error.message).toMatch(/FFMPEG_PATH.*Temporary audio cleanup also failed/);
    expect(String(error)).not.toContain(secret);
    expect(error.cause).toBeUndefined();
  });
});

describe("mp3ToMonoWav compatibility", () => {
  it("keeps the legacy in-memory decoder and 16 kHz mono PCM WAV export", async () => {
    const source = new Uint8Array([1, 2, 3]);
    mocks.decodeMp3.mockResolvedValue({
      sampleRate: 32_000,
      channelData: [new Float32Array([1, 0, -1, 0]), new Float32Array([1, 0, 0, 0])],
    });
    const result = await mp3ToMonoWav(source);
    const header = new DataView(result.buffer);
    expect(mocks.decodeMp3).toHaveBeenCalledWith(source);
    expect(Buffer.from(result.subarray(0, 4)).toString()).toBe("RIFF");
    expect(Buffer.from(result.subarray(8, 12)).toString()).toBe("WAVE");
    expect(header.getUint16(22, true)).toBe(1);
    expect(header.getUint32(24, true)).toBe(16_000);
    expect(header.getUint16(34, true)).toBe(16);
    expect(header.getUint32(40, true)).toBe(4);
    expect(header.getInt16(44, true)).toBe(32767);
    expect(header.getInt16(46, true)).toBe(-16383);
    expect(mocks.execFile).not.toHaveBeenCalled();
    expect(mocks.mkdtemp).not.toHaveBeenCalled();
  });
});
