import type { GroqFailureCategory, GroqRequestMetadata } from "./groqClient";

// Flash-Lite is primary; Flash is the immediate capacity fallback on a 503.
export const GEMINI_MODEL = "gemini-flash-lite-latest";
// Stronger Flash used for the narration↔image SYNC step, which needs real
// reasoning (flash-lite hallucinates IDs and mixes active/passive-style content).
export const GEMINI_SYNC_MODEL = "gemini-flash-latest";
export const GEMINI_FALLBACK_MODEL = "gemini-flash-latest";
// Lite-only thinking budget. "minimal" is the default; raise it to "low" when a
// sync run needs a little more reasoning. Full Flash rejects thinkingConfig.
const THINKING_LEVELS = ["minimal", "low", "medium", "high"] as const;
export type GeminiThinkingLevel = typeof THINKING_LEVELS[number];
export const GEMINI_THINKING_LEVEL: GeminiThinkingLevel = (() => {
  const configured = (process.env.GEMINI_THINKING_LEVEL ?? "").trim().toLowerCase();
  return (THINKING_LEVELS as readonly string[]).includes(configured) ? configured as GeminiThinkingLevel : "minimal";
})();
export const GEMINI_GENERATE_CONTENT_ENDPOINT = `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent`;
// Compatibility name; requests now use generateContent, not Interactions.
export const GEMINI_INTERACTIONS_ENDPOINT = GEMINI_GENERATE_CONTENT_ENDPOINT;

export type GeminiKeyStatus = "verified" | "invalid" | "quota_limited" | "unavailable";
export type GeminiKeyTestResult = { status: GeminiKeyStatus; message: string; model?: string };
export type GeminiInlinePart = { mimeType: string; dataBase64: string };
/** Same shape as Groq metadata so hosted-job retry/backoff logic treats both providers identically. */
export type GeminiRequestMetadata = GroqRequestMetadata & { model?: string };

/**
 * Leniently extract the first JSON object or array from Gemini structured text.
 * Handles: markdown fences, leading/trailing prose, and a bare first-JSON-token
 * scan. Order of attempts is strict; first valid parse wins.
 */
export function parseStructuredGeminiText(text: string): unknown {
  const trimmed = text.trim();
  // 1. Direct parse (already clean JSON).
  try {
    return JSON.parse(trimmed);
  } catch {
    /* fall through */
  }
  // 2. Strip markdown fences if present.
  const stripped = trimmed.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "").trim();
  if (stripped !== trimmed) {
    try {
      return JSON.parse(stripped);
    } catch {
      /* fall through */
    }
  }
  // 3. Find the first JSON token ('{' or '[') and extract the balanced value from
  //    there. This prefers the token that appears earliest so a prose-wrapped
  //    top-level ARRAY ([{...},{...}]) is extracted whole rather than as its
  //    first nested object.
  const candidates = [
    { open: "{", close: "}", at: stripped.indexOf("{") },
    { open: "[", close: "]", at: stripped.indexOf("[") },
  ].filter(candidate => candidate.at >= 0).sort((left, right) => left.at - right.at);
  for (const candidate of candidates) {
    const value = extractBalanced(stripped, candidate.at, candidate.open, candidate.close);
    if (value) {
      try {
        return JSON.parse(value);
      } catch {
        /* fall through to the next candidate */
      }
    }
  }
  // 4. A global story plan can be cut off by the output-token limit. Recover every
  //    complete object instead of losing the whole response to one truncated tail.
  const salvaged = salvageCompleteObjects(stripped);
  if (salvaged.length) return salvaged;
  // 5. No valid JSON found — throw to signal the caller to handle it.
  throw new SyntaxError("No valid JSON found in Gemini response");
}

/** Collects the balanced top-level objects of a truncated JSON array. */
function salvageCompleteObjects(text: string): unknown[] {
  const arrayStart = text.indexOf("[");
  const objects: unknown[] = [];
  let index = arrayStart >= 0 ? arrayStart + 1 : 0;
  while (index < text.length) {
    const open = text.indexOf("{", index);
    if (open < 0) break;
    const balanced = extractBalanced(text, open, "{", "}");
    if (!balanced) break;
    try {
      objects.push(JSON.parse(balanced));
    } catch {
      /* a malformed object is dropped, the rest of the plan survives */
    }
    index = open + balanced.length;
  }
  return objects;
}

/** Returns a balanced substring of matched open/close delimiters starting at `start`. */
function extractBalanced(text: string, start: number, open: string, close: string): string | null {
  let depth = 0;
  let inString = false;
  let escape = false;
  for (let i = start; i < text.length; i++) {
    const char = text[i];
    if (escape) {
      escape = false;
      continue;
    }
    if (char === "\\") {
      escape = true;
      continue;
    }
    if (char === '"') {
      inString = !inString;
      continue;
    }
    if (inString) continue;
    if (char === open) depth++;
    else if (char === close) {
      depth--;
      if (depth === 0) return text.slice(start, i + 1);
    }
  }
  return null;
}

export type GeminiRetryPolicy = {
  /** Attempts per model for transient (5xx / overloaded / network / timeout) failures. */
  maxAttemptsPerModel: number;
  // Model tried immediately on 503, or after other transient retries; null disables fallback.
  fallbackModel: string | null;
  baseDelayMs: number;
  maxDelayMs: number;
  /** Wall-clock budget for all attempts, so a hosted job slice cannot overrun its lease. */
  totalBudgetMs: number;
  requestTimeoutMs: number;
};

export const DEFAULT_GEMINI_RETRY_POLICY: GeminiRetryPolicy = {
  maxAttemptsPerModel: 3,
  fallbackModel: GEMINI_FALLBACK_MODEL,
  baseDelayMs: 1_000,
  maxDelayMs: 8_000,
  totalBudgetMs: 75_000,
  requestTimeoutMs: 45_000,
};

type GenerateContentPart = { text: string } | { inlineData: { mimeType: string; data: string } };

type GenerateContentResponse = {
  modelVersion?: string;
  candidates?: Array<{
    finishReason?: string;
    content?: { parts?: Array<{ text?: string; thought?: boolean }> };
  }>;
};

type GeminiErrorPayload = { error?: { message?: string; status?: string; details?: Array<{ "@type"?: string; retryDelay?: string; reason?: string }> } } | null;

export type GenerateContentRequest = {
  contents: Array<{ role: "user"; parts: GenerateContentPart[] }>;
  generationConfig: {
    temperature: number;
    maxOutputTokens: number;
    // Current Gemini models take thinking_level (minimal/low/high), not the old
    // numeric thinking_budget; sending thinkingBudget returns HTTP 400.
    thinkingConfig?: { thinkingLevel: GeminiThinkingLevel };
    responseMimeType?: "application/json";
  };
};

// Compatibility type for callers of buildInteractionRequest.
export type InteractionRequest = GenerateContentRequest;

export class GeminiRequestError extends Error {
  constructor(message: string, readonly status: GeminiKeyStatus, readonly metadata: GeminiRequestMetadata = { durationMs: 0, category: "unknown" }) {
    super(safeGeminiMessage(message));
  }
}

function safeGeminiMessage(message: string) {
  return message.replace(/AIza[A-Za-z0-9_-]+/g, "[redacted key]").replace(/https?:\/\/\S+/gi, "[secure URL]").trim();
}

/** Parses Retry-After (seconds or HTTP date) or Google RetryInfo durations like "17s" / "1.5s". */
export function parseGeminiRetryDelayMs(value: string | null | undefined) {
  if (!value) return undefined;
  const trimmed = value.trim();
  const duration = trimmed.match(/^([\d.]+)\s*s$/i);
  if (duration) {
    const seconds = Number(duration[1]);
    return Number.isFinite(seconds) && seconds >= 0 ? Math.round(seconds * 1_000) : undefined;
  }
  const seconds = Number(trimmed);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.round(seconds * 1_000);
  const dateMs = Date.parse(trimmed);
  return Number.isFinite(dateMs) ? Math.max(0, dateMs - Date.now()) : undefined;
}

export function classifyGeminiError(statusCode: number, payload: GeminiErrorPayload, retryAfterHeader: string | null, durationMs: number, model: string): GeminiRequestError {
  const message = payload?.error?.message ?? "";
  const providerStatus = payload?.error?.status ?? "";
  const retryInfo = payload?.error?.details?.find(detail => detail["@type"]?.includes("RetryInfo"))?.retryDelay;
  const retryAfterMs = parseGeminiRetryDelayMs(retryAfterHeader) ?? parseGeminiRetryDelayMs(retryInfo);
  const metadata = (category: GroqFailureCategory): GeminiRequestMetadata => ({ httpStatus: statusCode, errorCode: providerStatus || undefined, retryAfterMs, durationMs, category, model });
  const keyRejected = statusCode === 401 || statusCode === 403 || /API[_ ]KEY[_ ]INVALID|API key not valid|API key expired/i.test(`${message} ${payload?.error?.details?.map(detail => detail.reason ?? "").join(" ") ?? ""}`);
  if (keyRejected) return new GeminiRequestError("Gemini rejected this API key.", "invalid", metadata(statusCode === 403 ? "permission_denied" : "invalid_key"));
  if (statusCode === 429) return new GeminiRequestError("This Gemini API key has reached a quota or rate limit.", "quota_limited", metadata("rate_limited"));
  if (statusCode === 408 || statusCode === 504) return new GeminiRequestError("Gemini timed out while processing this request.", "unavailable", metadata("timeout"));
  if (statusCode >= 500) {
    const overloaded = statusCode === 503 || /overload|high demand|UNAVAILABLE/i.test(`${message} ${providerStatus}`);
    return new GeminiRequestError(overloaded ? "Gemini is experiencing high demand (503). Please retry shortly." : (message || "Gemini returned a server error."), "unavailable", metadata("server_error"));
  }
  return new GeminiRequestError(message || "Gemini rejected this request.", "unavailable", metadata("client_request"));
}

/** Transient failures are model-wide capacity/network problems: retry with backoff, never penalize the key. */
export function isTransientGeminiFailure(error: unknown) {
  if (!(error instanceof GeminiRequestError) || error.status !== "unavailable") return false;
  // An "incomplete" (output budget) answer is deterministic for the same budget,
  // so it is surfaced to the caller instead of being blindly retried.
  return error.metadata.category === "server_error" || error.metadata.category === "timeout" || error.metadata.category === "network_failure";
}

/** Exponential backoff with full jitter in [delay/2, delay], honoring a provider-supplied delay when present. */
export function geminiBackoffDelayMs(attempt: number, policy: GeminiRetryPolicy, retryAfterMs?: number, random = Math.random) {
  if (typeof retryAfterMs === "number" && Number.isFinite(retryAfterMs) && retryAfterMs >= 0) return Math.min(policy.maxDelayMs, Math.round(retryAfterMs));
  const exponential = Math.min(policy.maxDelayMs, policy.baseDelayMs * 2 ** Math.max(0, attempt - 1));
  return Math.round(exponential / 2 + random() * (exponential / 2));
}

function toGenerateContentPart(part: GeminiInlinePart): GenerateContentPart {
  if (part.mimeType.startsWith("audio/") || part.mimeType.startsWith("image/")) {
    return { inlineData: { mimeType: part.mimeType, data: part.dataBase64 } };
  }
  throw new GeminiRequestError(`Unsupported Gemini media type: ${part.mimeType}`, "unavailable", { durationMs: 0, category: "client_request" });
}

export function buildGenerateContentRequest(
  prompt: string,
  inlineParts: GeminiInlinePart[] = [],
  structured = false,
  maxOutputTokens?: number,
  model?: string,
): GenerateContentRequest {
  // thinkingLevel "minimal" is supported only by the *-lite models; the numeric
  // thinkingBudget field and the non-lite Flash both reject it with HTTP 400, so
  // omit thinkingConfig for the fallback model instead of erroring the request.
  const liteThinking = !model || model.includes("lite");
  return {
    contents: [{ role: "user", parts: [{ text: prompt }, ...inlineParts.map(toGenerateContentPart)] }],
    generationConfig: {
      temperature: 0.1,
      maxOutputTokens: maxOutputTokens ?? (structured ? 8192 : 1024),
      ...(liteThinking ? { thinkingConfig: { thinkingLevel: GEMINI_THINKING_LEVEL } } : {}),
      ...(structured ? { responseMimeType: "application/json" as const } : {}),
    },
  };
}

// Retain the public builder signature; generateContent selects its model in the URL.
export function buildInteractionRequest(model: string, prompt: string, inlineParts: GeminiInlinePart[] = [], structured = false, maxOutputTokens?: number): InteractionRequest {
  return buildGenerateContentRequest(prompt, inlineParts, structured, maxOutputTokens, model);
}

export function extractGenerateContentText(payload: GenerateContentResponse): string {
  // Candidates are alternative answers, not consecutive chunks; ignore thought parts.
  return payload.candidates?.[0]?.content?.parts
    ?.filter(part => !part.thought && typeof part.text === "string")
    .map(part => part.text)
    .join("")
    .trim() ?? "";
}

export const extractInteractionText = extractGenerateContentText;

const defaultSleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

export type GeminiClientOptions = {
  retryPolicy?: Partial<GeminiRetryPolicy>;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
  model?: string;
};

export type GeminiInteractionOptions = { structured?: boolean; maxOutputTokens?: number };

export class GeminiClient {
  private readonly policy: GeminiRetryPolicy;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly random: () => number;
  /** Model that produced the most recent successful answer (primary or fallback). */
  lastModelUsed: string | null = null;

  constructor(private readonly apiKey: string, readonly model = GEMINI_MODEL, options: GeminiClientOptions = {}) {
    this.policy = { ...DEFAULT_GEMINI_RETRY_POLICY, ...options.retryPolicy };
    this.sleep = options.sleep ?? defaultSleep;
    this.random = options.random ?? Math.random;
  }

  private async sendOnce(model: string, prompt: string, inlineParts: GeminiInlinePart[], options: GeminiInteractionOptions, timeoutMs: number): Promise<{ value: unknown; model: string }> {
    const startedAt = Date.now();
    const body = JSON.stringify(buildGenerateContentRequest(prompt, inlineParts, options.structured ?? false, options.maxOutputTokens, model));
    const endpoint = GEMINI_GENERATE_CONTENT_ENDPOINT.replace(GEMINI_MODEL, encodeURIComponent(model.replace(/^models\//, "")));
    const signal = AbortSignal.timeout(timeoutMs);
    try {
      const response = await fetch(endpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-goog-api-key": this.apiKey,
        },
        body,
        signal,
      });
      signal.throwIfAborted();
      const payload = await response.json().catch(error => {
        signal.throwIfAborted();
        if (error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError")) throw error;
        if (!response.ok) return null;
        throw new GeminiRequestError("Gemini returned malformed response JSON.", "unavailable", { httpStatus: response.status, durationMs: Date.now() - startedAt, category: "server_error", model });
      });
      signal.throwIfAborted();
      const durationMs = Date.now() - startedAt;
      if (!response.ok) throw classifyGeminiError(response.status, payload as GeminiErrorPayload, response.headers.get("retry-after"), durationMs, model);

      const content = (payload ?? {}) as GenerateContentResponse;
      const actualModel = typeof content.modelVersion === "string" && content.modelVersion.trim() ? content.modelVersion : model;
      const metadata: GeminiRequestMetadata = { httpStatus: response.status, durationMs, category: "unknown", model: actualModel };
      const text = extractGenerateContentText(content);
      if (!text && content.candidates?.[0]?.finishReason === "MAX_TOKENS") {
        throw new GeminiRequestError("Gemini did not complete the response before its output budget was exhausted. Please retry.", "unavailable", metadata);
      }
      if (!text) throw new GeminiRequestError("Gemini returned no usable content for this response.", "unavailable", metadata);
      if (!options.structured) return { value: text, model: actualModel };

      try {
        return { value: parseStructuredGeminiText(text), model: actualModel };
      } catch {
        // Preserve tolerant parsing and bounded retries for malformed structured output.
        throw new GeminiRequestError("Gemini returned malformed structured JSON.", "unavailable", { ...metadata, category: "server_error" });
      }
    } catch (error) {
      if (error instanceof GeminiRequestError) throw error;
      const timedOut = signal.aborted || (error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError"));
      throw new GeminiRequestError(timedOut ? "Gemini timed out while processing this request." : "Gemini could not be reached for this request.", "unavailable", { durationMs: Date.now() - startedAt, category: timedOut ? "timeout" : "network_failure", model });
    }
  }

  // Keep the public method; 503 skips directly to fallback, other transients use bounded backoff.
  async createInteraction(prompt: string, inlineParts: GeminiInlinePart[] = [], options: GeminiInteractionOptions = {}): Promise<unknown> {
    const deadline = Date.now() + this.policy.totalBudgetMs;
    const models = [this.model, ...(this.policy.fallbackModel && this.policy.fallbackModel !== this.model ? [this.policy.fallbackModel] : [])];
    let lastTransient: GeminiRequestError | undefined;
    for (let modelIndex = 0; modelIndex < models.length; modelIndex += 1) {
      const model = models[modelIndex];
      for (let attempt = 1; attempt <= this.policy.maxAttemptsPerModel; attempt += 1) {
        const remainingMs = deadline - Date.now();
        if (remainingMs <= 0) break;
        try {
          const attemptTimeoutMs = Math.min(this.policy.requestTimeoutMs, remainingMs);
          // Hard guard: a stalled response body can leave fetch's abort signal
          // unable to settle response.json(), hanging the whole job. Race a hard
          // timer so a stuck attempt always rejects (then retries) instead of
          // holding the lease forever.
          const result = await Promise.race([
            this.sendOnce(model, prompt, inlineParts, options, attemptTimeoutMs),
            new Promise<never>((_, reject) => {
              const timer = setTimeout(() => reject(new GeminiRequestError("Gemini request stalled past its timeout.", "unavailable", { durationMs: attemptTimeoutMs, category: "timeout", model })), attemptTimeoutMs + 5_000);
              timer.unref?.();
            }),
          ]);
          this.lastModelUsed = result.model;
          return result.value;
        } catch (error) {
          if (!isTransientGeminiFailure(error)) {
            // A missing fallback alias must not hide the real primary-model 503.
            if (modelIndex > 0 && lastTransient && error instanceof GeminiRequestError && error.metadata.category === "client_request" && error.metadata.httpStatus === 404) throw lastTransient;
            throw error;
          }
          lastTransient = error as GeminiRequestError;
          const isLastAttemptForModel = attempt >= this.policy.maxAttemptsPerModel;
          if (lastTransient.metadata.httpStatus === 503 || isLastAttemptForModel) break;
          const delay = geminiBackoffDelayMs(attempt, this.policy, lastTransient.metadata.retryAfterMs, this.random);
          if (Date.now() + delay >= deadline) throw lastTransient;
          await this.sleep(delay);
        }
      }
      if (Date.now() >= deadline) break;
    }
    throw lastTransient ?? new GeminiRequestError("Gemini request time budget was exhausted.", "unavailable", { durationMs: this.policy.totalBudgetMs, category: "timeout", model: this.model });
  }

  async testKey(): Promise<GeminiKeyTestResult> {
    try {
      await this.createInteraction("Respond with exactly OK.");
      const model = this.lastModelUsed ?? this.model;
      return { status: "verified", message: `Gemini API key verified with ${model} through the generateContent API.`, model };
    } catch (error) {
      if (error instanceof GeminiRequestError) {
        if (isTransientGeminiFailure(error)) return { status: "unavailable", message: "Gemini is temporarily unavailable. This key was NOT rejected — please retry shortly." };
        return { status: error.status, message: error.message };
      }
      return { status: "unavailable", message: "Gemini could not be reached for this key test." };
    }
  }

  async generateJson(prompt: string, inlineParts: GeminiInlinePart[] = [], maxOutputTokens?: number) { return this.createInteraction(prompt, inlineParts, { structured: true, maxOutputTokens }); }
  async analyzeAudio(audio: GeminiInlinePart, prompt: string) { return this.createInteraction(prompt, [audio], { structured: true }); }
  async analyzeImage(image: GeminiInlinePart, prompt: string) { return this.createInteraction(prompt, [image], { structured: true }); }
  async analyzeImageBatch(images: GeminiInlinePart[], prompt: string, maxOutputTokens?: number) { return this.createInteraction(prompt, images, { structured: true, maxOutputTokens }); }
  async evaluateImageCandidates(prompt: string) { return this.createInteraction(prompt, [], { structured: true }); }
  async reasonAboutTimeline(prompt: string) { return this.createInteraction(prompt, [], { structured: true }); }
  async reviewTimeline(prompt: string) { return this.createInteraction(prompt, [], { structured: true }); }
}
