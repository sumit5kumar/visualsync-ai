import { translate } from "@vitalets/google-translate-api";

/**
 * Google Translate fallback for Hindi/Hinglish → English narration-line
 * translation. Used between the Microsoft Translator key pool and the
 * Gemini/Groq translation path. Keyless (no API key, no rotation): the free
 * public endpoint is shared, so chunks are kept small and a delay is added
 * between requests to avoid IP rate-limiting.
 */

const GOOGLE_LINE_DELIMITER = "\n@@@\n";
const GOOGLE_MAX_CHARS_PER_REQUEST = 4_500;
const GOOGLE_CHUNK_DELAY_MS = 1_500;

/** Accumulate full lines (never split mid-line) until the next line would exceed the budget. */
export function chunkGoogleTranslationLines(lines: Array<{ text: string }>, budget = GOOGLE_MAX_CHARS_PER_REQUEST): string[][] {
  const chunks: string[][] = [];
  let current: string[] = [];
  let charCount = 0;
  for (const line of lines) {
    const text = line.text.trim();
    const needed = text.length + GOOGLE_LINE_DELIMITER.length;
    if (current.length > 0 && charCount + needed > budget) {
      chunks.push(current);
      current = [];
      charCount = 0;
    }
    current.push(text);
    charCount += text.length + GOOGLE_LINE_DELIMITER.length;
  }
  if (current.length) chunks.push(current);
  return chunks;
}

/** Split a translated chunk back into lines on the delimiter, tolerating collapsed newlines. */
export function splitGoogleTranslatedLines(translated: string): string[] {
  const onNewlines = translated.split(GOOGLE_LINE_DELIMITER);
  if (onNewlines.length > 1) return onNewlines.map(part => part.trim());
  return translated.split(/@+/).map(part => part.trim()).filter(Boolean);
}

function sleep(ms: number) {
  return new Promise<void>(resolve => setTimeout(resolve, ms));
}

async function translateChunk(joined: string): Promise<string[]> {
  const { text } = await translate(joined, { to: "en" });
  return splitGoogleTranslatedLines(text);
}

/**
 * Translates narration lines via Google Translate. Returns null (caller falls
 * back to Gemini/Groq) when the endpoint is unreachable, rate-limited, or the
 * returned line count does not match the input — a count mismatch means the
 * delimiter was corrupted, and silently reordering lines would break matching.
 */
export async function translateWithGoogle(lines: Array<{ text: string }>): Promise<Array<{ text: string }> | null> {
  if (!lines.length) return [];
  const chunks = chunkGoogleTranslationLines(lines);
  const result: string[] = [];
  for (let chunkIndex = 0; chunkIndex < chunks.length; chunkIndex += 1) {
    const chunk = chunks[chunkIndex];
    const joined = chunk.join(GOOGLE_LINE_DELIMITER);
    let parts: string[] | null = null;
    for (let attempt = 0; attempt < 2 && parts === null; attempt += 1) {
      try {
        const attemptParts = await translateChunk(joined);
        if (attemptParts.length === chunk.length) parts = attemptParts;
      } catch {
        // Network / 429 / other provider failure — no point retrying the same
        // blocked endpoint; give up and let the caller fall back to Gemini.
        return null;
      }
    }
    if (parts === null) return null;
    result.push(...parts);
    if (chunkIndex < chunks.length - 1) await sleep(GOOGLE_CHUNK_DELAY_MS);
  }
  return result.map(text => ({ text }));
}
