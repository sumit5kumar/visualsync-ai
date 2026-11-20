import { afterEach, describe, expect, it, vi } from "vitest";
import { startTimelineLeaseHeartbeat, TimelineLeaseLostError } from "./timelineGenerationJobs";
import { DEFAULT_TIMELINE_RETRY_MS, isRetryableTimelineFailure, resolveTimelineQueueGate, resolveTimelineRetryAt, shouldContinueTimelineRecovery, TIMELINE_CALLBACK_WORK_BUDGET_MS, TIMELINE_JOB_CRON, TIMELINE_QUEUE_RELEASE_DELAY_MS, timelineJobAvailability } from "./timelineGenerationJobs";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { GroqRequestError } from "./groqClient";
import { TranscriptionProviderError } from "./transcriptionProviders";

describe("whole-audio lease heartbeat", () => {
  afterEach(() => vi.useRealTimers());

  it("renews throughout a ten-minute request and stops after completion", async () => {
    vi.useFakeTimers();
    const renew = vi.fn().mockResolvedValue(true);
    const heartbeat = startTimelineLeaseHeartbeat(renew);
    await vi.advanceTimersByTimeAsync(600_000);
    expect(renew).toHaveBeenCalledTimes(20);
    expect(() => heartbeat.assertOwned()).not.toThrow();
    await heartbeat.stop();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(renew).toHaveBeenCalledTimes(20);
  });

  it.each([false, new Error("database unavailable")])("stops writes on lease renewal failure %s", async failure => {
    vi.useFakeTimers();
    const renew = failure instanceof Error ? vi.fn().mockRejectedValue(failure) : vi.fn().mockResolvedValue(failure);
    const heartbeat = startTimelineLeaseHeartbeat(renew);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(() => heartbeat.assertOwned()).toThrow(TimelineLeaseLostError);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(renew).toHaveBeenCalledTimes(1);
    await heartbeat.stop();
  });

  it("does not overlap slow database renewals", async () => {
    vi.useFakeTimers();
    let finish!: (owned: boolean) => void;
    const renew = vi.fn(() => new Promise<boolean>(resolve => { finish = resolve; }));
    const heartbeat = startTimelineLeaseHeartbeat(renew);
    await vi.advanceTimersByTimeAsync(90_000);
    expect(renew).toHaveBeenCalledTimes(1);
    finish(true);
    await heartbeat.stop();
  });
});

describe("durable Timeline Generation retry policy", () => {
  it("retries a transient Deepgram 408 but fails permanently on a key rejection", () => {
    expect(isRetryableTimelineFailure(new TranscriptionProviderError("Deepgram transcription failed (408).", "DEEPGRAM_NOVA2", true, 408))).toBe(true);
    expect(isRetryableTimelineFailure(new TranscriptionProviderError("Deepgram rejected this API key.", "DEEPGRAM_NOVA2", false, 401))).toBe(false);
    expect(isRetryableTimelineFailure(new TranscriptionProviderError("Deepgram transcription failed (403).", "DEEPGRAM_NOVA2", false, 403))).toBe(false);
    expect(shouldContinueTimelineRecovery(new TranscriptionProviderError("Deepgram transcription failed (503).", "DEEPGRAM_NOVA2", true, 503))).toBe(true);
  });

  it("retries only documented transient provider categories and respects provider retry timing", () => {
    const transient = new GroqRequestError("temporary", "unavailable", { durationMs: 1, category: "server_error", retryAfterMs: 17_000 });
    const permanent = new GroqRequestError("invalid", "invalid", { durationMs: 1, category: "invalid_key" });
    expect(isRetryableTimelineFailure(transient)).toBe(true);
    expect(isRetryableTimelineFailure(permanent)).toBe(false);
    expect(resolveTimelineRetryAt(transient, 1, 1_000).getTime()).toBe(18_000);
    expect(isRetryableTimelineFailure(new Error("fetch failed: ECONNRESET"))).toBe(true);
  });

  it("uses the normal two-minute recovery interval for temporary server, timeout, and network failures without provider guidance", () => {
    const timeout = new GroqRequestError("timeout", "unavailable", { durationMs: 1, category: "timeout" });
    const server = new GroqRequestError("server", "unavailable", { durationMs: 1, category: "server_error" });
    const network = new GroqRequestError("network", "unavailable", { durationMs: 1, category: "network_failure" });
    expect([timeout, server, network].map(error => resolveTimelineRetryAt(error, 4, 1_000).getTime())).toEqual([1_000 + DEFAULT_TIMELINE_RETRY_MS, 1_000 + DEFAULT_TIMELINE_RETRY_MS, 1_000 + DEFAULT_TIMELINE_RETRY_MS]);
  });

  it("keeps ordinary provider 5xx, timeout, network, and rate-limit outcomes in automatic recovery after repeated attempts", () => {
    const repeatedTransientFailures = [
      new GroqRequestError("500", "unavailable", { durationMs: 1, category: "server_error" }),
      new GroqRequestError("timeout", "unavailable", { durationMs: 1, category: "timeout" }),
      new GroqRequestError("network", "unavailable", { durationMs: 1, category: "network_failure" }),
      new GroqRequestError("429", "quota_limited", { durationMs: 1, category: "rate_limited" }),
    ];
    expect(repeatedTransientFailures.every(shouldContinueTimelineRecovery)).toBe(true);
    expect(shouldContinueTimelineRecovery(new GroqRequestError("permission", "permission_restricted", { durationMs: 1, category: "permission_denied" }))).toBe(false);
  });

  it("keeps bounded backoff only for rate and audio quota responses when Groq omits Retry-After", () => {
    const rateLimited = new GroqRequestError("429", "quota_limited", { durationMs: 1, category: "rate_limited" });
    const audioQuota = new GroqRequestError("audio quota", "quota_limited", { durationMs: 1, category: "audio_quota_exhausted" });
    expect(resolveTimelineRetryAt(rateLimited, 2, 1_000).getTime()).toBe(1_000 + DEFAULT_TIMELINE_RETRY_MS * 2);
    expect(resolveTimelineRetryAt(audioQuota, 5, 1_000).getTime()).toBe(1_000 + 1_800_000);
  });

  it("does not retry permanent access or malformed-request failures and stays inside the hosted callback deadline", () => {
    const denied = new GroqRequestError("permission", "prompt_error", { durationMs: 1, category: "permission_denied" });
    const malformed = new GroqRequestError("invalid request", "prompt_error", { durationMs: 1, category: "client_request" });
    expect(isRetryableTimelineFailure(denied)).toBe(false);
    expect(isRetryableTimelineFailure(malformed)).toBe(false);
    expect(TIMELINE_CALLBACK_WORK_BUDGET_MS).toBeLessThan(30_000);
    expect(TIMELINE_CALLBACK_WORK_BUDGET_MS).toBe(25_000);
    expect(TIMELINE_JOB_CRON).toBe("0 * * * * *");
    expect(TIMELINE_JOB_CRON.split(" ")).toHaveLength(6);
  });

  it("keeps a size-wording 429 inside automatic recovery instead of failing the job permanently", () => {
    const rateLimitSizedMessage = new GroqRequestError("The narration exceeds Groq's file-size limit. VisualSync will prepare safe audio chunks before retrying.", "request_too_large", { durationMs: 1, category: "file_too_large", httpStatus: 429, retryAfterMs: 3_000 });
    const genuineOversizedRequest = new GroqRequestError("Request too large for model.", "request_too_large", { durationMs: 1, category: "file_too_large", httpStatus: 413 });
    expect(isRetryableTimelineFailure(rateLimitSizedMessage)).toBe(true);
    expect(resolveTimelineRetryAt(rateLimitSizedMessage, 1, 1_000).getTime()).toBe(4_000);
    expect(isRetryableTimelineFailure(genuineOversizedRequest)).toBe(false);
  });

  it("covers 429, 5xx, timeout, network, invalid-key, and permission-restricted production classifications", () => {
    const rateLimited = new GroqRequestError("429", "quota_limited", { durationMs: 1, category: "rate_limited" });
    const serverError = new GroqRequestError("503", "unavailable", { durationMs: 1, category: "server_error" });
    const timeout = new GroqRequestError("timeout", "unavailable", { durationMs: 1, category: "timeout" });
    const network = new GroqRequestError("network", "unavailable", { durationMs: 1, category: "network_failure" });
    const invalid = new GroqRequestError("invalid", "invalid", { durationMs: 1, category: "invalid_key" });
    const restricted = new GroqRequestError("permission", "permission_restricted", { durationMs: 1, category: "permission_denied" });
    expect([rateLimited, serverError, timeout, network].every(isRetryableTimelineFailure)).toBe(true);
    expect([invalid, restricted].some(isRetryableTimelineFailure)).toBe(false);
  });

  it("blocks a second concurrent worker on an active lease but allows scheduler recovery after lease expiry", () => {
    const now = 10_000;
    expect(timelineJobAvailability({ status: "processing", retryAt: null, leaseExpiresAt: new Date(now + 1) }, now)).toMatchObject({ outcome: "leased" });
    expect(timelineJobAvailability({ status: "queued", retryAt: new Date(now + 1), leaseExpiresAt: null }, now)).toMatchObject({ outcome: "waiting" });
    expect(timelineJobAvailability({ status: "queued", retryAt: null, leaseExpiresAt: new Date(now - 1) }, now)).toMatchObject({ outcome: "claimable" });
  });

  it("applies one global delay to every project, including an immediate zero", () => {
    const now = 1_000_000;
    const createdAt = new Date(now - 30_000);
    const completed = { id: 1, projectId: 101, status: "completed" as const, startedAt: new Date(now - 20_000), createdAt, completedAt: new Date(now) };
    const queued = { id: 2, projectId: 102, status: "queued" as const, startedAt: new Date(now - 10_000), createdAt, completedAt: null };
    expect(resolveTimelineQueueGate([completed, queued], queued.id, now, 0)).toMatchObject({ outcome: "ready" });
    expect(resolveTimelineQueueGate([completed, queued], queued.id, now + 2 * 60_000 - 1, 2)).toMatchObject({ outcome: "waiting_for_release_delay", retryAt: new Date(now + 2 * 60_000) });
    expect(resolveTimelineQueueGate([completed, queued], queued.id, now + 2 * 60_000, 2)).toMatchObject({ outcome: "ready" });
  });

  it("keeps later projects queued behind the first active project and releases only ten minutes after a completed timeline", () => {
    const now = 1_000_000;
    const createdAt = new Date(now - 30_000);
    const active = { id: 1, projectId: 101, status: "processing" as const, startedAt: new Date(now - 20_000), createdAt, completedAt: null };
    const queued = { id: 2, projectId: 102, status: "queued" as const, startedAt: new Date(now - 10_000), createdAt, completedAt: null };
    expect(resolveTimelineQueueGate([active, queued], queued.id, now)).toMatchObject({ outcome: "waiting_for_prior_project", priorProjectId: 101 });
    const completed = { ...active, status: "completed" as const, completedAt: new Date(now) };
    expect(resolveTimelineQueueGate([completed, queued], queued.id, now + TIMELINE_QUEUE_RELEASE_DELAY_MS - 1)).toMatchObject({ outcome: "waiting_for_release_delay", priorProjectId: 101 });
    expect(resolveTimelineQueueGate([completed, queued], queued.id, now + TIMELINE_QUEUE_RELEASE_DELAY_MS)).toMatchObject({ outcome: "ready" });
  });

  it("performs immediate protected dispatch and keeps the local scheduler recovery path", () => {
    const routerSource = readFileSync(resolve(process.cwd(), "server/routers.ts"), "utf8");
    const jobSource = readFileSync(resolve(process.cwd(), "server/timelineGenerationJobs.ts"), "utf8");
    expect(routerSource).toContain("const job = await queueTimelineGenerationJob(ctx.user.id, input.projectId);");
    expect(routerSource).toContain("const dispatch = await runTimelineGenerationJob(job.id);");
    expect(jobSource).toContain("eq(timelineGenerationJobs.leaseToken, leaseToken)");
    expect(jobSource).toContain("firstDispatchAtMs");
    expect(jobSource).toContain("transientFailureCount: 0");
    expect(jobSource).toContain("await db.update(timelineGenerationJobs).set({ workState }).where(and(eq(timelineGenerationJobs.id, claimedJob.id), eq(timelineGenerationJobs.leaseToken, leaseToken)))");
    expect(jobSource).toContain("runAllDueTimelineGenerationJobs");
  });

  it("starts timeline generation without platform heartbeat registration on the independent deployment", () => {
    const routerSource = readFileSync(resolve(process.cwd(), "server/routers.ts"), "utf8");
    expect(routerSource).not.toContain('process.env.NODE_ENV !== "production"');
    expect(routerSource).toContain("const job = await queueTimelineGenerationJob(ctx.user.id, input.projectId);");
    expect(routerSource).not.toContain("createHeartbeatJob");
    const scheduleSource = readFileSync(resolve(process.cwd(), "server/timelineGenerationScheduleRoutes.ts"), "utf8");
    expect(scheduleSource).toContain("x-scheduler-secret");
    expect(scheduleSource).toContain("runAllDueTimelineGenerationJobs");
  });
});
