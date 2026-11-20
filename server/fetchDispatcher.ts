// Node's native fetch (undici) defaults to a 300s headersTimeout/bodyTimeout.
// Gemini generateContent is non-streaming: headers arrive only after the full
// generation, so a long sync call (>300s) was killed by undici's internal cap
// ("fetch failed" / network_failure) before the per-call AbortSignal could fire.
// Replace the global dispatcher with one whose header/body timeouts sit above
// the longest AbortSignal we use, so each call's own AbortSignal governs.
// Zero-dependency: reuse the Agent constructor from Node's bundled dispatcher.
const GLOBAL_DISPATCHER = Symbol.for("undici.globalDispatcher.1");
const LONG_TIMEOUT_MS = 2_000_000;

export async function configureLongRequestFetch(): Promise<void> {
  try {
    // Force the lazy global dispatcher to initialize (fast-failing local probe).
    await fetch("http://127.0.0.1:9/", { signal: AbortSignal.timeout(100) }).catch(() => {});
    const current = (globalThis as Record<symbol, unknown>)[GLOBAL_DISPATCHER] as { constructor?: new (options: Record<string, unknown>) => unknown } | undefined;
    if (!current?.constructor) return;
    (globalThis as Record<symbol, unknown>)[GLOBAL_DISPATCHER] = new current.constructor({
      headersTimeout: LONG_TIMEOUT_MS,
      bodyTimeout: LONG_TIMEOUT_MS,
      connectTimeout: 30_000,
    });
  } catch {
    // Keep Node's default dispatcher if the internal API ever differs.
  }
}