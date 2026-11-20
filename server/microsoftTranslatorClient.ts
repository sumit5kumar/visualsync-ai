import { and, eq } from "drizzle-orm";
import { microsoftTranslatorApiKeys } from "../drizzle/schema";
import { decryptSecret } from "./crypto";
import { getDb } from "./db";

/**
 * Microsoft Translator key pool. Mirrors the Gemini pool shape: every active,
 * verified key joins rotation; the least-recently-used eligible key is chosen
 * per request; a 429 puts only that key on cooldown and the request moves to
 * the next key; an invalid key is deactivated. The API has no per-key rate
 * limit on the F0 free tier, so no post-success cooldown is needed.
 */

const TRANSLATOR_ENDPOINT = "https://api.cognitive.microsofttranslator.com/translate";
const LINE_DELIMITER = "\n@@@\n";
const MAX_CHARS_PER_REQUEST = 45_000;

type StoredKey = typeof microsoftTranslatorApiKeys.$inferSelect;

export class MicrosoftPoolExhaustedError extends Error {
  constructor(message = "No eligible Microsoft Translator keys are available. Add a verified key or wait for a rate-limited key cooldown to expire.") {
    super(message);
  }
}

/** How long a key sits on cooldown after a 429 (quota/rate) response. */
export const MS_TRANSLATOR_RATE_LIMIT_COOLDOWN_MS = 60_000;
/** How long a key sits on cooldown after an unavailable (network/server) response. */
export const MS_TRANSLATOR_BUSY_COOLDOWN_MS = 30_000;

export type MicrosoftTranslatorResult = { text: string };

export function isEligibleForMicrosoftRotation(candidate: { testStatus: string; cooldownUntil: Date | null }, now: Date) {
  if (candidate.testStatus === "verified") return !candidate.cooldownUntil || candidate.cooldownUntil <= now;
  return (candidate.testStatus === "quota_limited" || candidate.testStatus === "unavailable") && Boolean(candidate.cooldownUntil && candidate.cooldownUntil <= now);
}

export function chooseLeastRecentlyUsedMicrosoftKey<T extends { id: number; testStatus: string; cooldownUntil: Date | null; lastUsedAt: Date | null }>(
  candidates: T[], now: Date, excludeIds: ReadonlySet<number> = new Set(),
): T | null {
  const eligible = candidates.filter(candidate => !excludeIds.has(candidate.id) && isEligibleForMicrosoftRotation(candidate, now));
  eligible.sort((left, right) => (left.lastUsedAt?.getTime() ?? -1) - (right.lastUsedAt?.getTime() ?? -1) || left.id - right.id);
  return eligible[0] ?? null;
}

async function requireDb() {
  const db = await getDb();
  if (!db) throw new Error("Database storage is not available.");
  return db;
}

async function reserveNextMicrosoftKey(userId: number, attemptedIds: ReadonlySet<number>) {
  const db = await requireDb();
  const now = new Date();
  return db.transaction(async transaction => {
    const candidates = await transaction.select().from(microsoftTranslatorApiKeys).where(and(eq(microsoftTranslatorApiKeys.userId, userId), eq(microsoftTranslatorApiKeys.isActive, true)));
    const selected = chooseLeastRecentlyUsedMicrosoftKey(candidates, now, attemptedIds);
    if (!selected) {
      const cooling = candidates.filter(candidate => candidate.cooldownUntil && candidate.cooldownUntil > now && candidate.testStatus !== "invalid");
      if (cooling.length) {
        const waitMs = Math.max(0, Math.min(...cooling.map(candidate => candidate.cooldownUntil!.getTime())) - now.getTime());
        throw new MicrosoftPoolExhaustedError("Every Microsoft Translator key is currently rate-limited or busy. The job will retry automatically once the cooldown expires.");
      }
      throw new MicrosoftPoolExhaustedError();
    }
    await transaction.update(microsoftTranslatorApiKeys).set({ lastUsedAt: now }).where(and(eq(microsoftTranslatorApiKeys.userId, userId), eq(microsoftTranslatorApiKeys.id, selected.id)));
    return selected;
  });
}

async function recordMicrosoftSuccess(userId: number, keyId: number) {
  const db = await requireDb();
  const now = new Date();
  await db.update(microsoftTranslatorApiKeys).set({ testStatus: "verified", lastUsedAt: now, consecutiveRateLimits: 0 }).where(and(eq(microsoftTranslatorApiKeys.userId, userId), eq(microsoftTranslatorApiKeys.id, keyId)));
}

async function recordMicrosoftFailure(userId: number, key: StoredKey, status: "invalid" | "quota_limited" | "unavailable") {
  const db = await requireDb();
  const now = new Date();
  if (status === "invalid") {
    await db.update(microsoftTranslatorApiKeys).set({ testStatus: "invalid", isActive: false, lastFailureAt: now }).where(and(eq(microsoftTranslatorApiKeys.userId, userId), eq(microsoftTranslatorApiKeys.id, key.id)));
    return;
  }
  const cooldownMs = status === "quota_limited" ? MS_TRANSLATOR_RATE_LIMIT_COOLDOWN_MS : MS_TRANSLATOR_BUSY_COOLDOWN_MS;
  const consecutiveRateLimits = status === "quota_limited" ? key.consecutiveRateLimits + 1 : key.consecutiveRateLimits;
  await db.update(microsoftTranslatorApiKeys).set({ testStatus: "verified", lastFailureAt: now, cooldownUntil: new Date(now.getTime() + cooldownMs), consecutiveRateLimits }).where(and(eq(microsoftTranslatorApiKeys.userId, userId), eq(microsoftTranslatorApiKeys.id, key.id)));
}

/**
 * Translates a chunk of narration lines via Microsoft Translator, rotating
 * across the user's stored keys. Returns null when no eligible key is
 * available (caller falls back to Gemini/Groq).
 */
export async function translateWithMicrosoftPool(
  userId: number,
  lines: Array<{ text: string }>,
): Promise<Array<{ text: string }> | null> {
  if (!lines.length) return [];

  // Split into safe chunks if needed (max ~45,000 chars per request).
  const chunks: string[][] = [];
  let current: string[] = [];
  let charCount = 0;
  for (const line of lines) {
    const text = line.text.trim();
    const needed = text.length + LINE_DELIMITER.length;
    if (current.length > 0 && charCount + needed > MAX_CHARS_PER_REQUEST) {
      chunks.push(current);
      current = [];
      charCount = 0;
    }
    current.push(text);
    charCount += text.length + LINE_DELIMITER.length;
  }
  if (current.length) chunks.push(current);

  const result: Array<{ text: string }> = [];

  for (const chunk of chunks) {
    const attemptedIds = new Set<number>();

    while (true) {
      let key: StoredKey;
      try {
        key = await reserveNextMicrosoftKey(userId, attemptedIds);
      } catch (error) {
        if (error instanceof MicrosoftPoolExhaustedError) return null;
        throw error;
      }
      if (attemptedIds.has(key.id)) return null;
      attemptedIds.add(key.id);

      const joined = chunk.join(LINE_DELIMITER);
      try {
        const response = await fetch(`${TRANSLATOR_ENDPOINT}?api-version=3.0&to=en`, {
          method: "POST",
          headers: {
            "Ocp-Apim-Subscription-Key": decryptSecret({ ciphertext: key.encryptedCiphertext, iv: key.encryptionIv, tag: key.encryptionTag }),
            "Ocp-Apim-Subscription-Region": key.region,
            "Content-Type": "application/json",
          },
          body: JSON.stringify([{ Text: joined }]),
          signal: AbortSignal.timeout(30_000),
        });
        if (response.ok) {
          const payload = (await response.json()) as Array<{ translations?: Array<{ text: string }> }>;
          const translated = payload[0]?.translations?.[0]?.text ?? "";
          const parts = translated.split(LINE_DELIMITER).map(part => part.trim());
          if (parts.length !== chunk.length) {
            // Line-count mismatch — treat as transient, try next key.
            await recordMicrosoftFailure(userId, key, "unavailable");
            continue;
          }
          await recordMicrosoftSuccess(userId, key.id);
          result.push(...parts.map(text => ({ text: text || "" })));
          break;
        }
        // HTTP error
        if (response.status === 401 || response.status === 403) {
          await recordMicrosoftFailure(userId, key, "invalid");
          return null;
        }
        if (response.status === 429) {
          await recordMicrosoftFailure(userId, key, "quota_limited");
          continue;
        }
        // 5xx or other: treat as busy, try next key
        await recordMicrosoftFailure(userId, key, "unavailable");
        continue;
      } catch {
        await recordMicrosoftFailure(userId, key, "unavailable");
        continue;
      }
    }
  }

  // Reassemble: if any chunk failed to translate (null path already returned),
  // return null so caller falls back.
  if (result.length === 0 && chunks.length > 0) return null;
  return result.length >= lines.length ? result : null;
}

/**
 * Tests a single Microsoft Translator key (used by the router's addAndTest /
 * test endpoints). Returns a status string the router can persist.
 */
export async function testMicrosoftTranslatorKey(
  apiKey: string,
  region: string,
): Promise<{ status: "verified" | "invalid" | "quota_limited" | "unavailable"; message: string }> {
  try {
    const response = await fetch(`${TRANSLATOR_ENDPOINT}?api-version=3.0&to=en`, {
      method: "POST",
      headers: {
        "Ocp-Apim-Subscription-Key": apiKey,
        "Ocp-Apim-Subscription-Region": region,
        "Content-Type": "application/json",
      },
      body: JSON.stringify([{ Text: "test" }]),
      signal: AbortSignal.timeout(15_000),
    });
    if (response.status === 401 || response.status === 403) {
      return { status: "invalid", message: "Microsoft Translator rejected this key (401/403). Check that the key and region match your Azure resource." };
    }
    if (response.status === 429) {
      return { status: "quota_limited", message: "Microsoft Translator key is rate-limited or has no remaining F0 quota." };
    }
    if (!response.ok) {
      return { status: "unavailable", message: `Microsoft Translator returned HTTP ${response.status}.` };
    }
    const payload = (await response.json()) as Array<{ translations?: Array<{ text: string }> }>;
    const text = payload[0]?.translations?.[0]?.text ?? "";
    if (!text.trim()) {
      return { status: "unavailable", message: "Microsoft Translator returned an empty translation." };
    }
    return { status: "verified", message: `Microsoft Translator key verified for region "${region}".` };
  } catch {
    return { status: "unavailable", message: "Could not reach Microsoft Translator. Check your network connection." };
  }
}
