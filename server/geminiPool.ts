import { and, eq } from "drizzle-orm";
import { geminiApiKeys } from "../drizzle/schema";
import { decryptSecret } from "./crypto";
import { getDb } from "./db";
import { GeminiClient, GeminiRequestError, type GeminiClientOptions, type GeminiRequestMetadata } from "./geminiClient";
import { rateLimitCooldownMs } from "./groqRotation";

// LRU rotation handles key-specific failures; the client bounds model-wide retries.

type StoredGeminiKey = typeof geminiApiKeys.$inferSelect;
export type GeminiPoolStatus = StoredGeminiKey["testStatus"];
export type GeminiRotationCandidate = { id: number; testStatus: GeminiPoolStatus; cooldownUntil: Date | null; lastUsedAt: Date | null };

export class GeminiPoolExhaustedError extends Error {
  constructor(message = "No eligible Gemini keys are available. Add a verified Gemini key or wait for a rate-limited key cooldown to expire.", readonly metadata?: GeminiRequestMetadata) { super(message); }
}

// Legacy busy-test cooldown imported by db.ts; never applied to successful pool calls.
export const GEMINI_COOLDOWN_AFTER_REQUEST_MS = 4_000;
export const GEMINI_OVERLOAD_COOLDOWN_MS = 15_000;

export function isEligibleForGeminiRotation(candidate: GeminiRotationCandidate, now: Date) {
  if (candidate.testStatus === "verified") return !candidate.cooldownUntil || candidate.cooldownUntil <= now;
  return (candidate.testStatus === "quota_limited" || candidate.testStatus === "unavailable") && Boolean(candidate.cooldownUntil && candidate.cooldownUntil <= now);
}

/** Least-recently-used first (never-used keys first), id as a stable tie-breaker = round-robin across the pool. */
export function chooseLeastRecentlyUsedGeminiKey<T extends GeminiRotationCandidate>(candidates: T[], now: Date, excludeIds: ReadonlySet<number> = new Set()): T | null {
  const eligible = candidates.filter(candidate => !excludeIds.has(candidate.id) && isEligibleForGeminiRotation(candidate, now));
  eligible.sort((left, right) => (left.lastUsedAt?.getTime() ?? -1) - (right.lastUsedAt?.getTime() ?? -1) || left.id - right.id);
  return eligible[0] ?? null;
}

/** Cooldown for a 429: honor the provider's RetryInfo/Retry-After, else exponential 1m→15m by consecutive hits. */
export function geminiRateLimitCooldownMs(consecutiveRateLimits: number, retryAfterMs?: number) {
  if (typeof retryAfterMs === "number" && Number.isFinite(retryAfterMs) && retryAfterMs >= 0) return Math.round(retryAfterMs);
  return rateLimitCooldownMs(consecutiveRateLimits);
}

export function earliestGeminiCooldownMs(candidates: GeminiRotationCandidate[], now: Date) {
  const cooling = candidates.filter(candidate => candidate.testStatus !== "invalid" && candidate.cooldownUntil && candidate.cooldownUntil > now);
  if (!cooling.length) return null;
  return Math.max(0, Math.min(...cooling.map(candidate => candidate.cooldownUntil!.getTime())) - now.getTime());
}

export function publicGeminiPoolMetadata(key: { id: number; label: string; keyPrefix: string; keySuffix: string }, client?: Pick<GeminiClient, "lastModelUsed">) {
  return {
    id: key.id,
    label: key.label,
    maskedKey: `${key.keyPrefix}••••••••${key.keySuffix}`,
    // The callback can return or spread this key after awaiting a client call.
    get model(): string | undefined { return client?.lastModelUsed ?? undefined; },
  };
}

async function persistBestEffort(action: () => Promise<void>) {
  try { await action(); } catch { console.warn("[Gemini pool] Could not persist key audit state; retaining the provider outcome."); }
}

/** Provider-agnostic rotation loop (unit-testable without a database). */
export async function executeBoundedGeminiRotation<T, Key extends { id: number }>(input: {
  reserve: (attemptedIds: ReadonlySet<number>) => Promise<Key>;
  onSuccess: (key: Key) => Promise<void>;
  onFailure: (key: Key, error: GeminiRequestError) => Promise<void>;
  operation: (key: Key) => Promise<T>;
}) {
  const attemptedIds = new Set<number>();
  let lastRotatableError: GeminiRequestError | undefined;
  while (true) {
    let key: Key;
    try {
      key = await input.reserve(attemptedIds);
    } catch (error) {
      if (error instanceof GeminiPoolExhaustedError && lastRotatableError) {
        const exhaustedMessage = lastRotatableError.status === "quota_limited"
          ? "Every eligible Gemini key reached a rate or quota limit. The job will retry after the cooldown."
          : lastRotatableError.metadata.httpStatus === 503
            ? "Every Gemini key hit high demand (503). The job will retry after the cooldown."
            : "No remaining Gemini key accepted this request.";
        throw new GeminiPoolExhaustedError(exhaustedMessage, error.metadata ?? lastRotatableError.metadata);
      }
      throw error;
    }
    if (attemptedIds.has(key.id)) throw new GeminiPoolExhaustedError(undefined, lastRotatableError?.metadata);
    attemptedIds.add(key.id);
    try {
      const result = await input.operation(key);
      await persistBestEffort(() => input.onSuccess(key));
      return result;
    } catch (error) {
      if (!(error instanceof GeminiRequestError)) throw error;
      await persistBestEffort(() => input.onFailure(key, error));
      // Rotate on quota/auth failures and on a 503 overload: each key is a separate
      // Google Cloud project with its own capacity, so a model busy on one key may
      // still answer on another. Other transients (timeout/network/bad output)
      // already exhausted the client budget; never sweep the pool for those.
      if (error.status === "quota_limited" || error.status === "invalid" || error.metadata.httpStatus === 503) {
        lastRotatableError = error;
        continue;
      }
      throw error;
    }
  }
}


async function requireDb() {
  const db = await getDb();
  if (!db) throw new Error("Database storage is not available.");
  return db;
}

async function reserveNextGeminiKey(userId: number, attemptedIds: ReadonlySet<number>) {
  const db = await requireDb();
  const now = new Date();
  return db.transaction(async transaction => {
    const candidates = await transaction.select().from(geminiApiKeys).where(and(eq(geminiApiKeys.userId, userId), eq(geminiApiKeys.isActive, true)));
    const selected = chooseLeastRecentlyUsedGeminiKey(candidates, now, attemptedIds);
    if (!selected) {
      const waitMs = earliestGeminiCooldownMs(candidates, now);
      if (waitMs !== null) throw new GeminiPoolExhaustedError("Every configured Gemini key has hit its provider rate or daily quota limit (e.g. the free tier). The Timeline job will retry automatically once the limit resets.", { durationMs: 0, category: "rate_limited", retryAfterMs: waitMs });
      throw new GeminiPoolExhaustedError();
    }
    await transaction.update(geminiApiKeys).set({ lastUsedAt: now }).where(and(eq(geminiApiKeys.userId, userId), eq(geminiApiKeys.id, selected.id)));
    return selected;
  });
}

async function recordGeminiPoolSuccess(userId: number, keyId: number) {
  const db = await requireDb();
  const now = new Date();
  await db.update(geminiApiKeys).set({ testStatus: "verified", cooldownUntil: null, consecutiveRateLimits: 0, lastUsedAt: now }).where(and(eq(geminiApiKeys.userId, userId), eq(geminiApiKeys.id, keyId)));
}

async function recordGeminiPoolFailure(userId: number, key: StoredGeminiKey, error: GeminiRequestError) {
  const db = await requireDb();
  const now = new Date();
  if (error.status === "quota_limited") {
    const consecutiveRateLimits = key.consecutiveRateLimits + 1;
    const cooldownMs = geminiRateLimitCooldownMs(consecutiveRateLimits, error.metadata.retryAfterMs);
    await db.update(geminiApiKeys).set({ testStatus: "quota_limited", lastFailureAt: now, cooldownUntil: new Date(now.getTime() + cooldownMs), consecutiveRateLimits }).where(and(eq(geminiApiKeys.userId, userId), eq(geminiApiKeys.id, key.id)));
    return;
  }
  if (error.status === "invalid") {
    await db.update(geminiApiKeys).set({ testStatus: "invalid", isActive: false, lastFailureAt: now, cooldownUntil: null }).where(and(eq(geminiApiKeys.userId, userId), eq(geminiApiKeys.id, key.id)));
    return;
  }
  // Only an HTTP 503 adds a transient cooldown; never demote a key for model overload.
  const cooldownUntil = error.metadata.httpStatus === 503 ? new Date(now.getTime() + GEMINI_OVERLOAD_COOLDOWN_MS) : null;
  await db.update(geminiApiKeys).set({ testStatus: "verified", lastFailureAt: now, cooldownUntil }).where(and(eq(geminiApiKeys.userId, userId), eq(geminiApiKeys.id, key.id)));
}

export async function executeWithGeminiRotation<T>(userId: number, operation: (client: GeminiClient, key: ReturnType<typeof publicGeminiPoolMetadata>) => Promise<T>, clientOptions?: GeminiClientOptions) {
  return executeBoundedGeminiRotation({
    reserve: attemptedIds => reserveNextGeminiKey(userId, attemptedIds),
    onSuccess: key => recordGeminiPoolSuccess(userId, key.id),
    onFailure: (key, error) => recordGeminiPoolFailure(userId, key, error),
    operation: async key => {
      const client = new GeminiClient(decryptSecret({ ciphertext: key.encryptedCiphertext, iv: key.encryptionIv, tag: key.encryptionTag }), clientOptions?.model, clientOptions);
      return operation(client, publicGeminiPoolMetadata(key, client));
    },
  });
}

export async function countEligibleGeminiKeys(userId: number) {
  const db = await requireDb();
  const now = new Date();
  const candidates = await db.select().from(geminiApiKeys).where(and(eq(geminiApiKeys.userId, userId), eq(geminiApiKeys.isActive, true)));
  return { active: candidates.length, eligibleNow: candidates.filter(candidate => isEligibleForGeminiRotation(candidate, now)).length };
}
