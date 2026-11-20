import { afterEach, describe, expect, it, vi } from "vitest";
import { GEMINI_FALLBACK_MODEL, GEMINI_MODEL, GeminiRequestError } from "./geminiClient";
import { GEMINI_OVERLOAD_COOLDOWN_MS, GeminiPoolExhaustedError, chooseLeastRecentlyUsedGeminiKey, earliestGeminiCooldownMs, executeBoundedGeminiRotation, executeWithGeminiRotation, geminiRateLimitCooldownMs, isEligibleForGeminiRotation, publicGeminiPoolMetadata, type GeminiRotationCandidate } from "./geminiPool";

const mocks = vi.hoisted(() => ({ getDb: vi.fn(), decryptSecret: vi.fn(() => "test-key") }));
vi.mock("./db", () => ({ getDb: mocks.getDb }));
vi.mock("./crypto", () => ({ decryptSecret: mocks.decryptSecret }));

afterEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const now = new Date("2026-10-29T12:00:00Z");
const key = (id: number, overrides: Partial<GeminiRotationCandidate> = {}): GeminiRotationCandidate => ({ id, testStatus: "verified", cooldownUntil: null, lastUsedAt: null, ...overrides });

/** In-memory pool that mimics reserve/onSuccess/onFailure persistence for any key count. */
function memoryPool(keys: GeminiRotationCandidate[]) {
  let clock = now.getTime();
  return {
    keys,
    reserve: async (attempted: ReadonlySet<number>) => {
      const selected = chooseLeastRecentlyUsedGeminiKey(keys, new Date(clock), attempted);
      if (!selected) {
        const waitMs = earliestGeminiCooldownMs(keys, new Date(clock));
        throw new GeminiPoolExhaustedError("exhausted", waitMs === null ? undefined : { durationMs: 0, category: "rate_limited", retryAfterMs: waitMs });
      }
      clock += 1;
      selected.lastUsedAt = new Date(clock);
      return selected;
    },
    onSuccess: async (selected: GeminiRotationCandidate) => { selected.testStatus = "verified"; selected.cooldownUntil = null; },
    onFailure: async (failed: GeminiRotationCandidate, error: GeminiRequestError) => {
      if (error.status === "quota_limited") { failed.testStatus = "quota_limited"; failed.cooldownUntil = new Date(clock + geminiRateLimitCooldownMs(1, error.metadata.retryAfterMs)); }
      if (error.status === "invalid") failed.testStatus = "invalid";
      if (error.metadata.httpStatus === 503) failed.cooldownUntil = new Date(clock + GEMINI_OVERLOAD_COOLDOWN_MS);
    },
  };
}

describe("dynamic Gemini key pool", () => {
  it.each([1, 2, 3, 10])("round-robins evenly across %i keys", async count => {
    const pool = memoryPool(Array.from({ length: count }, (_, index) => key(index + 1)));
    const used: number[] = [];
    for (let call = 0; call < count * 2; call += 1) {
      await executeBoundedGeminiRotation({ ...pool, operation: async selected => { used.push(selected.id); return "ok"; } });
    }
    const ids = Array.from({ length: count }, (_, index) => index + 1);
    expect(used).toEqual([...ids, ...ids]);
  });

  it("puts only the 429 key on cooldown and finishes the same request on the next key", async () => {
    const pool = memoryPool([key(1), key(2), key(3)]);
    const operation = vi.fn(async (selected: GeminiRotationCandidate) => {
      if (selected.id === 1) throw new GeminiRequestError("rate", "quota_limited", { durationMs: 1, category: "rate_limited", httpStatus: 429, retryAfterMs: 30_000 });
      return selected.id;
    });
    await expect(executeBoundedGeminiRotation({ ...pool, operation })).resolves.toBe(2);
    expect(pool.keys[0]).toMatchObject({ testStatus: "quota_limited" });
    expect(pool.keys[0].cooldownUntil!.getTime()).toBeGreaterThan(now.getTime() + 29_000);
    // Next request skips the cooling key.
    await expect(executeBoundedGeminiRotation({ ...pool, operation })).resolves.toBe(3);
  });

  it("raises a retryable pool-exhausted error with the earliest cooldown when every key is rate limited", async () => {
    const pool = memoryPool([key(1), key(2)]);
    const error = await executeBoundedGeminiRotation({ ...pool, operation: async () => { throw new GeminiRequestError("rate", "quota_limited", { durationMs: 1, category: "rate_limited", httpStatus: 429, retryAfterMs: 20_000 }); } }).catch(caught => caught);
    expect(error).toBeInstanceOf(GeminiPoolExhaustedError);
    expect(error.metadata).toMatchObject({ category: "rate_limited" });
    expect(error.metadata.retryAfterMs).toBeGreaterThan(19_000);
  });

  it("rotates through every key on a model-wide 503 instead of stopping after one", async () => {
    const pool = memoryPool([key(1), key(2), key(3)]);
    const failure = new GeminiRequestError("busy", "unavailable", { durationMs: 1, category: "server_error", httpStatus: 503 });
    const operation = vi.fn(async () => { throw failure; });
    await expect(executeBoundedGeminiRotation({ ...pool, operation })).rejects.toBeInstanceOf(GeminiPoolExhaustedError);
    expect(operation).toHaveBeenCalledTimes(3);
    expect(pool.keys.every(candidate => candidate.testStatus === "verified")).toBe(true);
    expect(pool.keys.every(candidate => candidate.cooldownUntil !== null)).toBe(true);
  });

  it.each(["timeout", "network_failure", "server_error"] as const)("does not multiply exhausted %s retries by the number of keys", async category => {
    const pool = memoryPool([key(1), key(2), key(3)]);
    const failure = new GeminiRequestError("transient", "unavailable", { durationMs: 1, category });
    const operation = vi.fn(async () => { throw failure; });
    await expect(executeBoundedGeminiRotation({ ...pool, operation })).rejects.toBe(failure);
    expect(operation).toHaveBeenCalledTimes(1);
    expect(pool.keys.every(candidate => candidate.cooldownUntil === null)).toBe(true);
  });

  it("rejects a repeated reservation instead of looping indefinitely", async () => {
    const reserve = vi.fn(async () => key(1));
    const operation = vi.fn(async () => { throw new GeminiRequestError("rate", "quota_limited"); });
    await expect(executeBoundedGeminiRotation({ reserve, operation, onFailure: async () => undefined, onSuccess: async () => undefined })).rejects.toBeInstanceOf(GeminiPoolExhaustedError);
    expect(operation).toHaveBeenCalledTimes(1);
  });

  it("skips an invalid key and continues with the remaining pool", async () => {
    const pool = memoryPool([key(1), key(2)]);
    const result = await executeBoundedGeminiRotation({ ...pool, operation: async selected => { if (selected.id === 1) throw new GeminiRequestError("bad", "invalid", { durationMs: 1, category: "invalid_key", httpStatus: 401 }); return selected.id; } });
    expect(result).toBe(2);
    expect(pool.keys[0].testStatus).toBe("invalid");
  });

  it("re-admits a rate-limited key once its cooldown has expired", () => {
    expect(isEligibleForGeminiRotation(key(1, { testStatus: "quota_limited", cooldownUntil: new Date(now.getTime() - 1) }), now)).toBe(true);
    expect(isEligibleForGeminiRotation(key(1, { testStatus: "quota_limited", cooldownUntil: new Date(now.getTime() + 1) }), now)).toBe(false);
    expect(isEligibleForGeminiRotation(key(1, { testStatus: "invalid" }), now)).toBe(false);
    expect(geminiRateLimitCooldownMs(1)).toBe(60_000);
    expect(geminiRateLimitCooldownMs(3, 5_000)).toBe(5_000);
    expect(geminiRateLimitCooldownMs(3)).toBe(240_000);
    expect(geminiRateLimitCooldownMs(20)).toBe(900_000);
    expect(geminiRateLimitCooldownMs(3, 0)).toBe(0);
    expect(geminiRateLimitCooldownMs(3, Number.NaN)).toBe(240_000);
    expect(geminiRateLimitCooldownMs(3, 1_800_000)).toBe(1_800_000);
  });
});

function databasePool(candidates: Array<GeminiRotationCandidate & { consecutiveRateLimits?: number }>) {
  const keys = candidates.map(candidate => ({
    userId: 7,
    label: `Key ${candidate.id}`,
    keyPrefix: "test",
    keySuffix: "1234",
    encryptedCiphertext: "encrypted-test",
    encryptionIv: "test-iv",
    encryptionTag: "test-tag",
    isActive: true,
    consecutiveRateLimits: 0,
    ...candidate,
  }));
  const set = vi.fn((_values: Record<string, unknown>) => ({ where: vi.fn().mockResolvedValue(undefined) }));
  const database = {
    select: () => ({ from: () => ({ where: async () => keys }) }),
    update: () => ({ set }),
    transaction: vi.fn(),
  };
  database.transaction.mockImplementation(async (operation: (transaction: typeof database) => Promise<unknown>) => operation(database));
  mocks.getDb.mockResolvedValue(database);
  return { keys, set };
}

const response = (status: number, text = "{}", modelVersion?: string, headers: Record<string, string> = {}) => new Response(JSON.stringify(status === 200
  ? { modelVersion, candidates: [{ content: { parts: [{ text }] } }] }
  : { error: { message: "Provider failure" } }), { status, headers });

describe("Gemini pool persistence and client integration", () => {
  it("clears cooldown immediately on success and permits consecutive single-key calls", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(now);
    const { set } = databasePool([key(1, { testStatus: "quota_limited", cooldownUntil: new Date(now.getTime() - 1) })]);
    const fetchSpy = vi.fn().mockImplementation(async () => response(200));
    vi.stubGlobal("fetch", fetchSpy);
    for (let call = 0; call < 2; call += 1) {
      await expect(executeWithGeminiRotation(7, client => client.generateJson("x"))).resolves.toEqual({});
    }
    const successes = set.mock.calls.map(([values]) => values).filter(values => values.testStatus === "verified");
    expect(successes).toEqual([
      { testStatus: "verified", cooldownUntil: null, consecutiveRateLimits: 0, lastUsedAt: now },
      { testStatus: "verified", cooldownUntil: null, consecutiveRateLimits: 0, lastUsedAt: now },
    ]);
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(isEligibleForGeminiRotation({ ...key(1), ...successes[0] }, now)).toBe(true);
  });

  it("persists a 15-second 503 cooldown on each key while rotating through the pool", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(now);
    const { set } = databasePool([key(1), key(2), key(3)]);
    const fetchSpy = vi.fn().mockImplementation(async () => response(503, "", undefined, { "retry-after": "60" }));
    const sleep = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("fetch", fetchSpy);
    await expect(executeWithGeminiRotation(7, client => client.generateJson("x"), { sleep })).rejects.toBeInstanceOf(GeminiPoolExhaustedError);
    expect(fetchSpy).toHaveBeenCalledTimes(6);
    expect(mocks.decryptSecret).toHaveBeenCalledTimes(3);
    expect(sleep).not.toHaveBeenCalled();
    const cooldowns = set.mock.calls.map(([values]) => values).filter(values => values.cooldownUntil instanceof Date);
    expect(cooldowns).toHaveLength(3);
    for (const values of cooldowns) expect(values).toMatchObject({ testStatus: "verified", cooldownUntil: new Date(now.getTime() + 15_000) });
  });

  it("rotates on 429, honors Retry-After, and clears the successful key's cooldown", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(now);
    const { set } = databasePool([{ ...key(1), consecutiveRateLimits: 2 }, key(2)]);
    const fetchSpy = vi.fn().mockResolvedValueOnce(response(429, "", undefined, { "retry-after": "17" })).mockResolvedValueOnce(response(200));
    vi.stubGlobal("fetch", fetchSpy);
    const result = await executeWithGeminiRotation(7, async (client, selected) => ({ value: await client.generateJson("x"), key: selected }));
    expect(result.key.id).toBe(2);
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(set.mock.calls.map(([values]) => values)).toContainEqual({ testStatus: "quota_limited", lastFailureAt: now, cooldownUntil: new Date(now.getTime() + 17_000), consecutiveRateLimits: 3 });
    expect(set.mock.calls.at(-1)?.[0]).toMatchObject({ testStatus: "verified", cooldownUntil: null, consecutiveRateLimits: 0 });
  });

  it("deactivates an invalid key and rotates without adding a cooldown", async () => {
    const { set } = databasePool([key(1), key(2)]);
    const fetchSpy = vi.fn().mockResolvedValueOnce(response(401)).mockResolvedValueOnce(response(200));
    vi.stubGlobal("fetch", fetchSpy);
    await expect(executeWithGeminiRotation(7, client => client.generateJson("x"))).resolves.toEqual({});
    expect(set.mock.calls.map(([values]) => values)).toContainEqual({ testStatus: "invalid", isActive: false, cooldownUntil: null, lastFailureAt: expect.any(Date) });
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it.each([400, 500, 504])("does not add cooldown or rotate after HTTP %i", async status => {
    const { set } = databasePool([key(1), key(2)]);
    const fetchSpy = vi.fn().mockImplementation(async () => response(status));
    vi.stubGlobal("fetch", fetchSpy);
    await expect(executeWithGeminiRotation(7, client => client.generateJson("x"), { retryPolicy: { maxAttemptsPerModel: 1, fallbackModel: null } })).rejects.toBeInstanceOf(GeminiRequestError);
    expect(set.mock.calls.at(-1)?.[0]).toEqual({ testStatus: "verified", lastFailureAt: expect.any(Date), cooldownUntil: null });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it("does not add a cooldown or sweep the pool for a network failure", async () => {
    const { set } = databasePool([key(1), key(2)]);
    const fetchSpy = vi.fn().mockRejectedValue(new TypeError("fetch failed"));
    vi.stubGlobal("fetch", fetchSpy);
    await expect(executeWithGeminiRotation(7, client => client.generateJson("x"), { retryPolicy: { maxAttemptsPerModel: 1, fallbackModel: null } })).rejects.toMatchObject({ metadata: { category: "network_failure" } });
    expect(set.mock.calls.at(-1)?.[0]).toEqual({ testStatus: "verified", lastFailureAt: expect.any(Date), cooldownUntil: null });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it("clears a stale unavailable status without stranding the key after a non-503 failure", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(now);
    const candidate = key(1, { testStatus: "unavailable", cooldownUntil: new Date(now.getTime() - 1) });
    const { set } = databasePool([candidate]);
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response(500)));
    await expect(executeWithGeminiRotation(7, client => client.generateJson("x"), { retryPolicy: { maxAttemptsPerModel: 1, fallbackModel: null } })).rejects.toBeInstanceOf(GeminiRequestError);
    const update = set.mock.calls.at(-1)![0];
    expect(update).toEqual({ testStatus: "verified", lastFailureAt: now, cooldownUntil: null });
    expect(isEligibleForGeminiRotation({ ...candidate, ...update }, now)).toBe(true);
  });

  it("exposes the actual fallback model on returned public key metadata", async () => {
    databasePool([key(1)]);
    const fetchSpy = vi.fn().mockResolvedValueOnce(response(503)).mockResolvedValueOnce(response(200, "{}", "gemini-flash-resolved"));
    vi.stubGlobal("fetch", fetchSpy);
    const result = await executeWithGeminiRotation(7, async (client, selected) => {
      expect(selected.model).toBeUndefined();
      const value = await client.generateJson("x");
      expect(client.lastModelUsed).toBe("gemini-flash-resolved");
      return { value, key: { ...selected } };
    });
    expect(result.key).toEqual({ id: 1, label: "Key 1", maskedKey: "test••••••••1234", model: "gemini-flash-resolved" });
    expect(fetchSpy.mock.calls[0][0]).toContain(`/models/${GEMINI_MODEL}:generateContent`);
    expect(fetchSpy.mock.calls[1][0]).toContain(`/models/${GEMINI_FALLBACK_MODEL}:generateContent`);
    expect(JSON.stringify(result)).not.toContain("encrypted-test");
  });

  it("keeps public metadata backward compatible without a client", () => {
    expect(publicGeminiPoolMetadata({ id: 1, label: "Key", keyPrefix: "test", keySuffix: "1234" })).toMatchObject({ id: 1, label: "Key", maskedKey: "test••••••••1234" });
  });
});
