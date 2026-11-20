import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_GEMINI_RETRY_POLICY,
  GEMINI_FALLBACK_MODEL,
  GEMINI_GENERATE_CONTENT_ENDPOINT,
  GEMINI_INTERACTIONS_ENDPOINT,
  GEMINI_MODEL,
  GeminiClient,
  GeminiRequestError,
  buildGenerateContentRequest,
  buildInteractionRequest,
  classifyGeminiError,
  extractGenerateContentText,
  extractInteractionText,
  geminiBackoffDelayMs,
  isTransientGeminiFailure,
  parseGeminiRetryDelayMs,
  parseStructuredGeminiText,
} from "./geminiClient";

const ok = (text = "OK", modelVersion?: string) => new Response(JSON.stringify({ modelVersion, candidates: [{ content: { parts: [{ text }] }, finishReason: "STOP" }] }), { status: 200, headers: { "Content-Type": "application/json" } });
const fail = (status: number, body: unknown = { error: { message: "The model is overloaded.", status: "UNAVAILABLE" } }, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...headers } });
const requestedModel = (call: unknown[]) => decodeURIComponent(String(call[0]).split("/models/")[1].split(":generateContent")[0]);

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("Gemini generateContent client", () => {
  it("keeps the Flash aliases and a plain generateContent endpoint", () => {
    expect(GEMINI_MODEL).toBe("gemini-flash-lite-latest");
    expect(GEMINI_FALLBACK_MODEL).toBe("gemini-flash-latest");
    expect(GEMINI_GENERATE_CONTENT_ENDPOINT).toBe("https://generativelanguage.googleapis.com/v1beta/models/gemini-flash-lite-latest:generateContent");
    expect(GEMINI_INTERACTIONS_ENDPOINT).toBe(GEMINI_GENERATE_CONTENT_ENDPOINT);
  });

  it("builds a Lite-compatible key-test payload using thinkingLevel minimal and the token budget", () => {
    const request = buildGenerateContentRequest("Respond with exactly OK.");
    expect(request).toEqual({
      contents: [{ role: "user", parts: [{ text: "Respond with exactly OK." }] }],
      generationConfig: { temperature: 0.1, maxOutputTokens: 1024, thinkingConfig: { thinkingLevel: "minimal" } },
    });
    expect(buildInteractionRequest(GEMINI_MODEL, "Respond with exactly OK.")).toEqual(request);
  });

  it("uses ordered inlineData for image and audio and requests structured JSON", () => {
    const request = buildGenerateContentRequest("Analyze media.", [
      { mimeType: "image/jpeg", dataBase64: "first" },
      { mimeType: "image/png", dataBase64: "second" },
      { mimeType: "audio/mpeg", dataBase64: "third" },
    ], true);
    expect(request.contents).toEqual([{ role: "user", parts: [
      { text: "Analyze media." },
      { inlineData: { mimeType: "image/jpeg", data: "first" } },
      { inlineData: { mimeType: "image/png", data: "second" } },
      { inlineData: { mimeType: "audio/mpeg", data: "third" } },
    ] }]);
    expect(request.generationConfig).toEqual({ temperature: 0.1, maxOutputTokens: 8192, thinkingConfig: { thinkingLevel: "minimal" }, responseMimeType: "application/json" });
    expect(buildGenerateContentRequest("x", [], true, 5000).generationConfig.maxOutputTokens).toBe(5000);
    expect(() => buildGenerateContentRequest("x", [{ mimeType: "application/octet-stream", dataBase64: "x" }])).toThrow(GeminiRequestError);
  });

  it("reads only the first candidate's answer, never thoughts or alternative answers", () => {
    const payload = { candidates: [
      { content: { parts: [{ text: "hidden", thought: true }, { text: " O" }, {}, { text: "K " }] } },
      { content: { parts: [{ text: "alternative" }] } },
    ] };
    expect(extractGenerateContentText(payload)).toBe("OK");
    expect(extractInteractionText(payload)).toBe("OK");
    expect(extractGenerateContentText({})).toBe("");
  });

  it("sends the key only in a header and reports the provider's actual model", async () => {
    const fetchSpy = vi.fn().mockResolvedValue(ok("OK", "gemini-flash-lite-resolved"));
    vi.stubGlobal("fetch", fetchSpy);
    const client = new GeminiClient("test-key");
    expect(client.lastModelUsed).toBeNull();
    const result = await client.testKey();
    expect(result).toMatchObject({ status: "verified", model: "gemini-flash-lite-resolved" });
    expect(result.message).toContain("generateContent API");
    expect(client.lastModelUsed).toBe(result.model);
    expect(fetchSpy).toHaveBeenCalledWith(GEMINI_GENERATE_CONTENT_ENDPOINT, expect.objectContaining({
      method: "POST",
      headers: { "Content-Type": "application/json", "x-goog-api-key": "test-key" },
      signal: expect.any(AbortSignal),
    }));
    const [url, init] = fetchSpy.mock.calls[0];
    expect(new URL(url).search).toBe("");
    expect(String(url)).not.toContain("test-key");
    expect(String(init.body)).not.toContain("test-key");
    expect(JSON.parse(init.body)).toEqual(buildGenerateContentRequest("Respond with exactly OK."));
  });

  it("preserves image-batch order and the caller's token budget in the actual request", async () => {
    const fetchSpy = vi.fn().mockResolvedValue(ok('{"images":[1,2]}'));
    vi.stubGlobal("fetch", fetchSpy);
    const images = [{ mimeType: "image/jpeg", dataBase64: "one" }, { mimeType: "image/png", dataBase64: "two" }];
    const client = new GeminiClient("test-key");
    await expect(client.analyzeImageBatch(images, "Ordered images", 6000)).resolves.toEqual({ images: [1, 2] });
    expect(JSON.parse(fetchSpy.mock.calls[0][1].body)).toEqual(buildGenerateContentRequest("Ordered images", images, true, 6000));
    expect(client.lastModelUsed).toBe(GEMINI_MODEL);
  });

  it.each([
    ['{"ok":true}', { ok: true }],
    ['```json\n{"ok":true}\n```', { ok: true }],
    [`Answer: ${JSON.stringify({ text: 'brace } and "quote"' })} done.`, { text: 'brace } and "quote"' }],
    ['Results: [{"id":1},{"id":2}] end.', [{ id: 1 }, { id: 2 }]],
  ])("preserves tolerant structured parsing for %s", async (text, expected) => {
    expect(parseStructuredGeminiText(text as string)).toEqual(expected);
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(ok(text as string)));
    await expect(new GeminiClient("test-key").generateJson("x")).resolves.toEqual(expected);
  });

  it("salvages complete transitions from a global plan cut off by the output-token limit", () => {
    const truncated = '{"transitions":[{"line":0,"i":1,"matched_audio_phrase":"a","scene_transition_reason":"b"},{"line":2,"i":2,"matched_audio_phrase":"c","scene_transition_reason":"d"},{"line":4,"i":3,"matched_audio_phr';
    expect(parseStructuredGeminiText(truncated)).toEqual([
      { line: 0, i: 1, matched_audio_phrase: "a", scene_transition_reason: "b" },
      { line: 2, i: 2, matched_audio_phrase: "c", scene_transition_reason: "d" },
    ]);
  });

  it("retries malformed structured JSON within the existing transient policy", async () => {
    const fetchSpy = vi.fn().mockResolvedValueOnce(ok('{"broken":')).mockResolvedValueOnce(ok('{"ok":true}'));
    const sleep = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("fetch", fetchSpy);
    await expect(new GeminiClient("test-key", GEMINI_MODEL, { sleep }).generateJson("x")).resolves.toEqual({ ok: true });
    expect(fetchSpy.mock.calls.map(requestedModel)).toEqual([GEMINI_MODEL, GEMINI_MODEL]);
    expect(sleep).toHaveBeenCalledTimes(1);
  });

  it("bounds invalid JSON retries and returns a sanitized structured error", async () => {
    const fetchSpy = vi.fn().mockImplementation(async () => ok("not JSON"));
    vi.stubGlobal("fetch", fetchSpy);
    const client = new GeminiClient("test-key", GEMINI_MODEL, { sleep: async () => undefined, retryPolicy: { maxAttemptsPerModel: 2 } });
    await expect(client.generateJson("x")).rejects.toMatchObject({ status: "unavailable", message: "Gemini returned malformed structured JSON.", metadata: { category: "server_error" } });
    expect(fetchSpy).toHaveBeenCalledTimes(4);
    expect(client.lastModelUsed).toBeNull();
  });

  it("handles malformed HTTP JSON as a bounded transient", async () => {
    const fetchSpy = vi.fn().mockResolvedValueOnce(new Response("invalid HTTP JSON", { status: 200 })).mockResolvedValueOnce(ok("{}"));
    vi.stubGlobal("fetch", fetchSpy);
    await expect(new GeminiClient("test-key", GEMINI_MODEL, { sleep: async () => undefined }).generateJson("x")).resolves.toEqual({});
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it("reports an empty MAX_TOKENS answer without blind retries", async () => {
    const fetchSpy = vi.fn().mockResolvedValue(new Response(JSON.stringify({ candidates: [{ finishReason: "MAX_TOKENS" }] })));
    vi.stubGlobal("fetch", fetchSpy);
    await expect(new GeminiClient("test-key").testKey()).resolves.toEqual({ status: "unavailable", message: "Gemini did not complete the response before its output budget was exhausted. Please retry." });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it("reports a blocked or empty response without exposing provider text", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify({ promptFeedback: { blockReason: "SAFETY" } }))));
    await expect(new GeminiClient("test-key").generateJson("x")).rejects.toMatchObject({ metadata: { category: "unknown" }, message: "Gemini returned no usable content for this response." });
  });
});

describe("Gemini 503 stability policy", () => {
  it("switches primary to fallback on the first 503 without sleep or primary retry", async () => {
    const fetchSpy = vi.fn().mockResolvedValueOnce(fail(503, undefined, { "retry-after": "60" })).mockResolvedValueOnce(ok("{}", "fallback-resolved"));
    const sleep = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("fetch", fetchSpy);
    const client = new GeminiClient("test-key", GEMINI_MODEL, { sleep });
    await expect(client.generateJson("x")).resolves.toEqual({});
    expect(fetchSpy.mock.calls.map(requestedModel)).toEqual([GEMINI_MODEL, GEMINI_FALLBACK_MODEL]);
    expect(sleep).not.toHaveBeenCalled();
    expect(client.lastModelUsed).toBe("fallback-resolved");
  });

  it("caps a model-wide 503 at one attempt per model and preserves retry metadata", async () => {
    const fetchSpy = vi.fn().mockImplementation(async () => fail(503, undefined, { "retry-after": "3" }));
    const sleep = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("fetch", fetchSpy);
    const error = await new GeminiClient("test-key", GEMINI_MODEL, { sleep }).generateJson("x").catch(caught => caught);
    expect(error).toBeInstanceOf(GeminiRequestError);
    expect(error).toMatchObject({ metadata: { httpStatus: 503, category: "server_error", retryAfterMs: 3000, model: GEMINI_FALLBACK_MODEL } });
    expect(isTransientGeminiFailure(error)).toBe(true);
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(sleep).not.toHaveBeenCalled();
  });

  it.each([null, GEMINI_MODEL])("does not repeat a 503 when fallback is %s", async fallbackModel => {
    const fetchSpy = vi.fn().mockImplementation(async () => fail(503));
    vi.stubGlobal("fetch", fetchSpy);
    await expect(new GeminiClient("test-key", GEMINI_MODEL, { retryPolicy: { fallbackModel } }).generateJson("x")).rejects.toMatchObject({ metadata: { httpStatus: 503 } });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it("falls back after other transient retries are exhausted", async () => {
    const fetchSpy = vi.fn().mockResolvedValueOnce(fail(500)).mockResolvedValueOnce(fail(500)).mockResolvedValueOnce(ok("{}"));
    const sleep = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("fetch", fetchSpy);
    const client = new GeminiClient("test-key", GEMINI_MODEL, { sleep, random: () => 0, retryPolicy: { maxAttemptsPerModel: 2 } });
    await expect(client.generateJson("x")).resolves.toEqual({});
    expect(fetchSpy.mock.calls.map(requestedModel)).toEqual([GEMINI_MODEL, GEMINI_MODEL, GEMINI_FALLBACK_MODEL]);
    expect(sleep).toHaveBeenCalledTimes(1);
    expect(sleep).toHaveBeenCalledWith(500);
    expect(client.lastModelUsed).toBe(GEMINI_FALLBACK_MODEL);
  });

  it("reports busy servers without rejecting the key when every test attempt hits a 503", async () => {
    vi.stubGlobal("fetch", vi.fn().mockImplementation(async () => fail(503)));
    const client = new GeminiClient("AIza-test-key", GEMINI_MODEL, { sleep: async () => undefined });
    const result = await client.testKey();
    expect(result.status).toBe("unavailable");
    expect(result.message).toMatch(/NOT rejected/);
    expect(result.message).not.toContain("rotate");
  });

  it("surfaces a retryable server_error with Groq-compatible metadata for hosted job backoff", async () => {
    vi.stubGlobal("fetch", vi.fn().mockImplementation(async () => fail(503, { error: { message: "high demand", status: "UNAVAILABLE" } }, { "retry-after": "3" })));
    const client = new GeminiClient("AIza-test-key", GEMINI_MODEL, { sleep: async () => undefined, retryPolicy: { fallbackModel: null, maxAttemptsPerModel: 2 } });
    const error = await client.generateJson("x").catch(caught => caught);
    expect(error).toBeInstanceOf(GeminiRequestError);
    expect(error).toMatchObject({ metadata: { httpStatus: 503, category: "server_error", retryAfterMs: 3_000 } });
    expect(isTransientGeminiFailure(error)).toBe(true);
  });

  it("throws 429 immediately (no in-client retry) with the RetryInfo delay so the pool can cool the key", async () => {
    const fetchSpy = vi.fn().mockResolvedValue(fail(429, { error: { message: "Resource exhausted", status: "RESOURCE_EXHAUSTED", details: [{ "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "17s" }] } }));
    vi.stubGlobal("fetch", fetchSpy);
    const error = await new GeminiClient("AIza-test-key", GEMINI_MODEL, { sleep: async () => undefined }).generateJson("x").catch(caught => caught);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(error).toMatchObject({ status: "quota_limited", metadata: { httpStatus: 429, category: "rate_limited", retryAfterMs: 17_000 } });
  });

  it("classifies Gemini's 400 API_KEY_INVALID as an invalid key", () => {
    const error = classifyGeminiError(400, { error: { message: "API key not valid. Please pass a valid API key.", status: "INVALID_ARGUMENT", details: [{ reason: "API_KEY_INVALID" }] } }, null, 5, GEMINI_MODEL);
    expect(error.status).toBe("invalid");
  });

  it("keeps the primary 503 when the fallback alias is missing (404)", async () => {
    const fetchSpy = vi.fn().mockResolvedValueOnce(fail(503)).mockResolvedValueOnce(fail(404, { error: { message: "model not found", status: "NOT_FOUND" } }));
    vi.stubGlobal("fetch", fetchSpy);
    const client = new GeminiClient("AIza-test-key", GEMINI_MODEL, { sleep: async () => undefined, retryPolicy: { maxAttemptsPerModel: 1 } });
    const error = await client.generateJson("x").catch(caught => caught);
    expect(error).toMatchObject({ metadata: { httpStatus: 503, category: "server_error", model: GEMINI_MODEL } });
  });

  it("computes jittered exponential backoff capped by policy and honors provider delays", () => {
    expect(geminiBackoffDelayMs(1, DEFAULT_GEMINI_RETRY_POLICY, undefined, () => 0)).toBe(500);
    expect(geminiBackoffDelayMs(5, DEFAULT_GEMINI_RETRY_POLICY, undefined, () => 1)).toBe(8_000);
    expect(geminiBackoffDelayMs(1, DEFAULT_GEMINI_RETRY_POLICY, 2_500)).toBe(2_500);
    expect(parseGeminiRetryDelayMs("1.5s")).toBe(1_500);
    expect(parseGeminiRetryDelayMs("0")).toBe(0);
    expect(parseGeminiRetryDelayMs("nonsense")).toBeUndefined();
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-10-29T12:00:00Z"));
    expect(parseGeminiRetryDelayMs("Thu, 29 Oct 2026 12:00:17 GMT")).toBe(17_000);
    expect(classifyGeminiError(429, { error: { details: [{ "@type": "google.rpc.RetryInfo", retryDelay: "17s" }] } }, "3", 1, GEMINI_MODEL).metadata.retryAfterMs).toBe(3000);
  });

  it("surfaces key-specific errors even after falling back from 503", async () => {
    const fetchSpy = vi.fn().mockResolvedValueOnce(fail(503)).mockResolvedValueOnce(fail(429));
    vi.stubGlobal("fetch", fetchSpy);
    await expect(new GeminiClient("test-key").generateJson("x")).rejects.toMatchObject({ status: "quota_limited", metadata: { model: GEMINI_FALLBACK_MODEL } });
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it("sanitizes keys and URLs in provider error messages", () => {
    const error = classifyGeminiError(400, { error: { message: "Bad request AIza-fake-secret at https://example.invalid/?key=secret" } }, null, 1, GEMINI_MODEL);
    expect(error.message).toBe("Bad request [redacted key] at [secure URL]");
  });
});

function fakeAbortTimeouts() {
  vi.useFakeTimers();
  return vi.spyOn(AbortSignal, "timeout").mockImplementation(ms => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(new DOMException("Timed out", "TimeoutError")), ms);
    return controller.signal;
  });
}

const waitForAbort = (signal: AbortSignal) => new Promise<never>((_resolve, reject) => {
  signal.addEventListener("abort", () => reject(signal.reason), { once: true });
});

describe("Gemini abort deadlines", () => {
  it("aborts a hung fetch at the per-request deadline", async () => {
    const timeouts = fakeAbortTimeouts();
    const fetchSpy = vi.fn((_url, init: RequestInit) => waitForAbort(init.signal!));
    vi.stubGlobal("fetch", fetchSpy);
    const client = new GeminiClient("test-key", GEMINI_MODEL, { retryPolicy: { requestTimeoutMs: 40, totalBudgetMs: 100, maxAttemptsPerModel: 1, fallbackModel: null } });
    const result = expect(client.generateJson("x")).rejects.toMatchObject({ metadata: { category: "timeout", durationMs: 40 } });
    await vi.advanceTimersByTimeAsync(40);
    await result;
    expect(timeouts.mock.calls).toEqual([[40]]);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it("clamps fallback timeout to the remaining total budget", async () => {
    const timeouts = fakeAbortTimeouts();
    const fetchSpy = vi.fn().mockImplementationOnce(async () => {
      await new Promise(resolve => setTimeout(resolve, 80));
      return fail(503);
    }).mockImplementation((_url, init: RequestInit) => waitForAbort(init.signal!));
    vi.stubGlobal("fetch", fetchSpy);
    const client = new GeminiClient("test-key", GEMINI_MODEL, { retryPolicy: { requestTimeoutMs: 500, totalBudgetMs: 100 } });
    const result = expect(client.generateJson("x")).rejects.toMatchObject({ metadata: { category: "timeout", durationMs: 20, model: GEMINI_FALLBACK_MODEL } });
    await vi.advanceTimersByTimeAsync(100);
    await result;
    expect(timeouts.mock.calls).toEqual([[100], [20]]);
    expect(fetchSpy.mock.calls.map(requestedModel)).toEqual([GEMINI_MODEL, GEMINI_FALLBACK_MODEL]);
  });

  it.each([200, 503])("keeps the abort deadline active while reading an HTTP %i body", async status => {
    fakeAbortTimeouts();
    const fetchSpy = vi.fn(async (_url, init: RequestInit) => ({ ok: status === 200, status, json: () => waitForAbort(init.signal!) }));
    vi.stubGlobal("fetch", fetchSpy);
    const client = new GeminiClient("test-key", GEMINI_MODEL, { retryPolicy: { totalBudgetMs: 25, requestTimeoutMs: 100 } });
    const result = expect(client.generateJson("x")).rejects.toMatchObject({ metadata: { category: "timeout", durationMs: 25 } });
    await vi.advanceTimersByTimeAsync(25);
    await result;
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it("never starts a fetch with an exhausted total budget", async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    await expect(new GeminiClient("test-key", GEMINI_MODEL, { retryPolicy: { totalBudgetMs: 0 } }).generateJson("x")).rejects.toMatchObject({ metadata: { category: "timeout" } });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("does not sleep or launch fallback if backoff cannot fit the budget", async () => {
    const sleep = vi.fn().mockResolvedValue(undefined);
    const fetchSpy = vi.fn().mockResolvedValue(fail(500));
    vi.stubGlobal("fetch", fetchSpy);
    await expect(new GeminiClient("test-key", GEMINI_MODEL, { sleep, retryPolicy: { totalBudgetMs: 100 } }).generateJson("x")).rejects.toMatchObject({ metadata: { httpStatus: 500 } });
    expect(sleep).not.toHaveBeenCalled();
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it("does not start another attempt when sleep overruns the total budget", async () => {
    vi.useFakeTimers();
    const fetchSpy = vi.fn().mockResolvedValue(fail(500));
    const sleep = vi.fn(async () => { vi.setSystemTime(Date.now() + 1000); });
    vi.stubGlobal("fetch", fetchSpy);
    await expect(new GeminiClient("test-key", GEMINI_MODEL, { sleep, retryPolicy: { totalBudgetMs: 1000, baseDelayMs: 10 } }).generateJson("x")).rejects.toMatchObject({ metadata: { httpStatus: 500 } });
    expect(sleep).toHaveBeenCalledTimes(1);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });
});
