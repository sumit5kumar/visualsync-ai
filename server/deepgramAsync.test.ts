import { afterEach, describe, expect, it } from "vitest";
import { DEEPGRAM_ASYNC_MIN_DURATION_MS, DEEPGRAM_CALLBACK_MAX_WAIT_MS, deepgramAsyncBaseUrl } from "./deepgramAsync";
import { normalizeTimelineGenerationWorkState } from "./projectProcessor";

describe("deepgramAsyncBaseUrl", () => {
  const original = process.env.PUBLIC_BASE_URL;
  afterEach(() => {
    if (original === undefined) delete process.env.PUBLIC_BASE_URL;
    else process.env.PUBLIC_BASE_URL = original;
  });

  it("uses PUBLIC_BASE_URL and strips trailing slashes", () => {
    process.env.PUBLIC_BASE_URL = "https://abc.trycloudflare.com///";
    expect(deepgramAsyncBaseUrl()).toBe("https://abc.trycloudflare.com");
  });

  it("returns null when only localhost is available (short audio keeps the sync path)", () => {
    delete process.env.PUBLIC_BASE_URL;
    expect(deepgramAsyncBaseUrl()).toBeNull();
  });

  it("exposes sane wait thresholds", () => {
    expect(DEEPGRAM_ASYNC_MIN_DURATION_MS).toBe(300_000);
    expect(DEEPGRAM_CALLBACK_MAX_WAIT_MS).toBe(900_000);
  });
});

describe("normalizeTimelineGenerationWorkState deepgramPending", () => {
  const pending = { requestId: "r1", token: "t1", mp3Key: "deepgram-async/51_ab12.mp3", submittedAtMs: 1000, fallbackRetryAtMs: 901_000 };

  it("round-trips a valid pending marker", () => {
    expect(normalizeTimelineGenerationWorkState({ deepgramPending: pending }).deepgramPending).toEqual(pending);
  });

  it("drops a malformed pending marker", () => {
    expect(normalizeTimelineGenerationWorkState({ deepgramPending: { requestId: "r1" } }).deepgramPending).toBeUndefined();
    expect(normalizeTimelineGenerationWorkState({ deepgramPending: { ...pending, fallbackRetryAtMs: "soon" } }).deepgramPending).toBeUndefined();
    expect(normalizeTimelineGenerationWorkState({ deepgramPending: null }).deepgramPending).toBeUndefined();
  });

  it("defaults to undefined when absent", () => {
    expect(normalizeTimelineGenerationWorkState({}).deepgramPending).toBeUndefined();
  });
});