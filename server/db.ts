import { and, desc, eq, inArray } from "drizzle-orm";
import { drizzle } from "drizzle-orm/mysql2";
import { geminiApiKeys, groqApiKeys, mediaAssets, microsoftTranslatorApiKeys, projects, timelineApprovals, timelineGenerationJobs, timelineSegments, type InsertUser, users } from "../drizzle/schema";
import { ENV } from "./_core/env";
import { GEMINI_COOLDOWN_AFTER_REQUEST_MS } from "./geminiPool";

/** A "busy" Gemini test (503 / high demand) keeps the key eligible but parks it briefly. */
const GEMINI_BUSY_COOLDOWN_MS = GEMINI_COOLDOWN_AFTER_REQUEST_MS;
import { canEditValidatedTimeline, planImageSubstitution, planTimelineBoundaryAdjustment, planTimelineVisualMove } from "./timelineEditing";
import { validateTimeline } from "./timelineValidation";
import { buildProjectProcessingProgress } from "./projectProgress";
import { narrationTranscriptionSummary } from "./narrationTranscription";
import { normalizeImageAnalysisFields } from "./imageAnalysisSchema";
import type { TranscriptionProviderId, VisionSyncProviderId } from "./providerSelection";

let database: ReturnType<typeof drizzle> | null = null;

export async function getDb() {
  if (!database && process.env.DATABASE_URL) database = drizzle(process.env.DATABASE_URL);
  return database;
}

async function requireDb() {
  const db = await getDb();
  if (!db) throw new Error("Database storage is not available.");
  return db;
}

export async function upsertUser(user: InsertUser): Promise<void> {
  if (!user.openId) throw new Error("User openId is required for upsert.");
  const db = await getDb();
  if (!db) return;
  const values: InsertUser = { openId: user.openId, lastSignedIn: new Date() };
  const updateSet: Record<string, unknown> = { lastSignedIn: new Date() };
  for (const field of ["name", "email", "loginMethod", "passwordHash"] as const) {
    if (user[field] !== undefined) { values[field] = user[field] ?? null; updateSet[field] = user[field] ?? null; }
  }
  const ownerEmail = ENV.ownerEmail.trim().toLowerCase();
  const isOwner = Boolean(ownerEmail) && (String(user.openId).toLowerCase() === ownerEmail || String(user.email ?? "").toLowerCase() === ownerEmail);
  values.role = user.role ?? (isOwner ? "admin" : "user");
  updateSet.role = values.role;
  await db.insert(users).values(values).onDuplicateKeyUpdate({ set: updateSet });
}

export async function getUserByOpenId(openId: string) {
  const db = await getDb();
  if (!db) return undefined;
  return (await db.select().from(users).where(eq(users.openId, openId)).limit(1))[0];
}

export const VISUALSYNC_RECORDED_MEDIA_BUDGET_BYTES = 10 * 1024 * 1024 * 1024;
export const VISUALSYNC_RECORDED_MEDIA_WARNING_BYTES = 8 * 1024 * 1024 * 1024;

export function summarizeUserMediaStorage(byteSizes: Array<number | null | undefined>) {
  const recordedBytes = byteSizes
    .map(byteSize => typeof byteSize === "number" && Number.isFinite(byteSize) && byteSize > 0 ? byteSize : 0)
    .reduce<number>((total, byteSize) => total + byteSize, 0);
  return {
    recordedBytes,
    budgetBytes: VISUALSYNC_RECORDED_MEDIA_BUDGET_BYTES,
    warningBytes: VISUALSYNC_RECORDED_MEDIA_WARNING_BYTES,
    remainingBudgetBytes: Math.max(0, VISUALSYNC_RECORDED_MEDIA_BUDGET_BYTES - recordedBytes),
    percentOfBudget: Math.min(100, Math.round(recordedBytes / VISUALSYNC_RECORDED_MEDIA_BUDGET_BYTES * 1000) / 10),
    isNearLimit: recordedBytes >= VISUALSYNC_RECORDED_MEDIA_WARNING_BYTES,
  };
}

export async function getUserMediaStorageUsage(userId: number) {
  const db = await requireDb();
  const assets = await db.select({ byteSize: mediaAssets.byteSize }).from(mediaAssets).where(eq(mediaAssets.userId, userId));
  return summarizeUserMediaStorage(assets.map(asset => asset.byteSize));
}

export async function listUserProjects(userId: number) {
  const db = await requireDb();
  const [projectRecords, assets, activeGroqKeys, generationJobs] = await Promise.all([
    db.select().from(projects).where(eq(projects.userId, userId)).orderBy(desc(projects.createdAt), desc(projects.id)),
    db.select({ projectId: mediaAssets.projectId, assetType: mediaAssets.assetType, byteSize: mediaAssets.byteSize, analysisState: mediaAssets.analysisState, analysisJson: mediaAssets.analysisJson }).from(mediaAssets).where(eq(mediaAssets.userId, userId)),
    db.select({ testStatus: groqApiKeys.testStatus, cooldownUntil: groqApiKeys.cooldownUntil, projectVerification: groqApiKeys.projectVerification }).from(groqApiKeys).where(and(eq(groqApiKeys.userId, userId), eq(groqApiKeys.isActive, true))),
    db.select().from(timelineGenerationJobs).where(eq(timelineGenerationJobs.userId, userId)),
  ]);
  const now = new Date();
  const hasEligibleGroqKey = activeGroqKeys.some(key => key.projectVerification !== "unverified" && (key.testStatus === "verified" || ((key.testStatus === "quota_limited" || key.testStatus === "unavailable") && Boolean(key.cooldownUntil && key.cooldownUntil <= now))));
  return projectRecords.map(project => {
    const projectAssets = assets.filter(asset => asset.projectId === project.id);
    const imageAssets = projectAssets.filter(asset => asset.assetType === "image");
    const narrationAsset = projectAssets.find(asset => asset.assetType === "narration");
    const analyzedImageCount = imageAssets.filter(asset => asset.analysisState === "analyzed").length;
    const narrationAnalyzed = narrationAsset?.analysisState === "analyzed";
    const narrationChunks = narrationTranscriptionSummary(narrationAsset?.analysisJson);
    const sourcesAttached = Boolean(project.narrationStorageKey && project.audioDurationMs && narrationAsset && imageAssets.length > 0);
    const semanticAnalysisComplete = sourcesAttached && narrationAnalyzed && analyzedImageCount === imageAssets.length;
    const timelineGenerationJob = generationJobs.find(job => job.projectId === project.id) ?? null;
    const processingProgress = buildProjectProcessingProgress({ status: project.status, processingStage: project.processingStage, processingStartedAt: project.processingStartedAt, processingStageStartedAt: project.processingStageStartedAt, totalImageCount: imageAssets.length, completedImageCount: analyzedImageCount, narrationAnalyzed, audioDurationMs: project.audioDurationMs, narrationChunks, backgroundJob: timelineGenerationJob ? { status: timelineGenerationJob.status, retryAt: timelineGenerationJob.retryAt, leaseExpiresAt: timelineGenerationJob.leaseExpiresAt, lastError: timelineGenerationJob.lastError as { message?: string } | null } : null });
    return {
      ...project,
      sourceImageCount: imageAssets.length,
      sourceImageBytes: imageAssets.reduce((total, asset) => total + (asset.byteSize ?? 0), 0),
      narrationBytes: narrationAsset?.byteSize ?? null,
      sourcesAttached,
      analyzedImageCount,
      narrationAnalyzed,
      semanticAnalysisComplete,
      processingProgress,
      timelineGenerationJob: timelineGenerationJob ? { status: timelineGenerationJob.status, currentStage: timelineGenerationJob.currentStage, retryAt: timelineGenerationJob.retryAt?.getTime() ?? null, lastError: timelineGenerationJob.lastError } : null,
      analysisBlocker: processingProgress ? null : project.status === "timeline_ready"
        ? "A genuine AI-selected timeline is ready and has passed continuous coverage validation."
        : project.status === "failed" || project.workerState === "error"
          ? narrationChunks?.lastError
            ? `${narrationChunks.lastError.message} ${narrationChunks.completedChunks} of ${narrationChunks.totalChunks} narration chunks are saved; retry analysis resumes at chunk ${narrationChunks.activeChunkIndex}.`
            : hasEligibleGroqKey
              ? "The last Groq analysis attempt did not complete, so no timeline was created. Your uploaded narration and images are still attached; retry analysis to continue."
              : "The last Groq analysis attempt did not complete. Check the recorded provider status, then retry analysis; uploaded media remains attached."
        : semanticAnalysisComplete && project.status === "analyzing"
          ? "Narration and all source images are analyzed. Provider timeline selection is waiting for available service capacity."
        : sourcesAttached && project.status === "ready" && project.workerState === "unconfigured"
            ? "Sources are attached. Provider analysis is waiting for available service capacity."
            : null,
    };
  });
}

export async function createProjectRecord(userId: number, input: { name: string; narrationOriginalName?: string; imageSourcePath?: string; outputPath?: string }) {
  const db = await requireDb();
  const result = await db.insert(projects).values({ userId, name: input.name, narrationOriginalName: input.narrationOriginalName || null, imageSourcePath: input.imageSourcePath || null, outputPath: input.outputPath || null });
  return { projectId: Number(result[0].insertId) };
}

export function projectSetupUpdateValues(input: { narrationOriginalName?: string; imageSourcePath?: string; outputPath?: string; readableHoldMode?: "MIN_2_SECONDS" | "NO_MINIMUM"; timelineSyncMode?: "ORDERED_PACING" | "SEMANTIC_WEIGHTED"; transcriptionProvider?: TranscriptionProviderId; visionSyncProvider?: VisionSyncProviderId; manualSync?: boolean }) {
  const values: { narrationOriginalName?: string | null; imageSourcePath?: string | null; outputPath?: string | null; readableHoldMode?: "MIN_2_SECONDS" | "NO_MINIMUM"; timelineSyncMode?: "ORDERED_PACING" | "SEMANTIC_WEIGHTED"; transcriptionProvider?: TranscriptionProviderId; visionSyncProvider?: VisionSyncProviderId; manualSync?: boolean } = {};
  if (input.narrationOriginalName !== undefined) values.narrationOriginalName = input.narrationOriginalName.trim() || null;
  if (input.imageSourcePath !== undefined) values.imageSourcePath = input.imageSourcePath.trim() || null;
  if (input.outputPath !== undefined) values.outputPath = input.outputPath.trim() || null;
  if (input.readableHoldMode !== undefined) values.readableHoldMode = input.readableHoldMode;
  if (input.timelineSyncMode !== undefined) values.timelineSyncMode = input.timelineSyncMode;
  if (input.transcriptionProvider !== undefined) values.transcriptionProvider = input.transcriptionProvider;
  if (input.visionSyncProvider !== undefined) values.visionSyncProvider = input.visionSyncProvider;
  if (input.manualSync !== undefined) values.manualSync = input.manualSync;
  return values;
}

export async function updateProjectSetup(userId: number, projectId: number, input: { narrationOriginalName?: string; imageSourcePath?: string; outputPath?: string; readableHoldMode?: "MIN_2_SECONDS" | "NO_MINIMUM"; timelineSyncMode?: "ORDERED_PACING" | "SEMANTIC_WEIGHTED"; transcriptionProvider?: TranscriptionProviderId; visionSyncProvider?: VisionSyncProviderId; manualSync?: boolean }) {
  const db = await requireDb();
  const project = await getUserProject(userId, projectId);
  if (!project) throw new Error("Project not found.");
  await db.update(projects).set(projectSetupUpdateValues(input)).where(and(eq(projects.id, projectId), eq(projects.userId, userId)));
  return { success: true } as const;
}

export function clampQueueDelayMinutes(minutes: number | null | undefined) {
  if (typeof minutes !== "number" || !Number.isFinite(minutes)) return 0;
  return Math.max(0, Math.min(1440, Math.round(minutes)));
}

export async function getUserQueueDelay(userId: number) {
  const db = await requireDb();
  const [user] = await db.select({ queueReleaseDelayMinutes: users.queueReleaseDelayMinutes }).from(users).where(eq(users.id, userId)).limit(1);
  return clampQueueDelayMinutes(user?.queueReleaseDelayMinutes);
}

export async function updateUserQueueDelay(userId: number, minutes: number) {
  const db = await requireDb();
  const clamped = clampQueueDelayMinutes(minutes);
  await db.update(users).set({ queueReleaseDelayMinutes: clamped }).where(eq(users.id, userId));
  return { minutes: clamped } as const;
}

// ---------------------------------------------------------------- Project JSON exports

type ProjectNarrationExport = { projectId: number; projectName: string; provider: string; language: string; text: string; segments: Array<{ id?: number; start: number; end: number; text: string; words?: Array<{ word: string; start: number; end: number }> }> };
type ProjectImageAnalysisExport = { projectId: number; projectName: string; images: Array<{ sequence: number | null; filename: string; mood: string; setting: string; subject: string; relevance: string; sceneDescription: string; action: string; keywords: string }> };
type ProjectTranslationExport = { projectId: number; projectName: string; source: string; target: string; lines: Array<{ startMs: number; endMs: number; originalText: string; englishText: string }> };
type ProjectSyncExport = { projectId: number; projectName: string; audioDurationMs: number; totalImages: number; totalLines: number; clips: Array<{ startMs: number; endMs: number; imageAssetId: number | null; sourceSequence: number | null; narrationText: string; selectionReason: string }> };

export async function getProjectNarrationExport(userId: number, projectId: number): Promise<ProjectNarrationExport | null> {
  const db = await requireDb();
  const [project] = await db.select().from(projects).where(and(eq(projects.id, projectId), eq(projects.userId, userId))).limit(1);
  if (!project) return null;
  const [narration] = await db.select().from(mediaAssets).where(and(eq(mediaAssets.projectId, projectId), eq(mediaAssets.assetType, "narration"))).limit(1);
  const nj = narration?.analysisJson as Record<string, unknown> | null;
  const segments = (nj?.segments as ProjectNarrationExport["segments"]) ?? [];
  return { projectId, projectName: project.name, provider: (nj?.provider as string) ?? "unknown", language: (nj?.language as string) ?? "hi", text: String(nj?.text ?? "").trim(), segments };
}

export async function getProjectImageAnalysisExport(userId: number, projectId: number): Promise<ProjectImageAnalysisExport> {
  const db = await requireDb();
  const [project] = await db.select().from(projects).where(and(eq(projects.id, projectId), eq(projects.userId, userId))).limit(1);
  const images = await db.select().from(mediaAssets).where(and(eq(mediaAssets.projectId, projectId), eq(mediaAssets.assetType, "image")));
  const sorted = [...images].sort((left, right) => (left.sequenceNumber ?? 0) - (right.sequenceNumber ?? 0));
  return {
    projectId,
    projectName: project?.name ?? `project-${projectId}`,
    images: sorted.map(image => {
      const clean = normalizeImageAnalysisFields((image.analysisJson ?? {}) as Record<string, unknown>);
      return {
        sequence: image.sequenceNumber,
        filename: image.originalFilename,
        mood: String(clean.mood ?? ""),
        setting: String(clean.setting ?? ""),
        subject: String(clean.subject ?? ""),
        relevance: String(clean.relevance ?? ""),
        sceneDescription: String(clean.sceneDescription ?? ""),
        action: String(clean.action ?? ""),
        keywords: String(clean.keywords ?? ""),
      };
    }),
  };
}

export async function getProjectTranslationExport(userId: number, projectId: number): Promise<ProjectTranslationExport | null> {
  // Translation results are not currently persisted per-project in the DB.
  // Return null so the UI can hide this button when no translation data exists.
  // (If a future change stores englishLines, this function will be updated.)
  return null;
}

export async function getProjectSyncExport(userId: number, projectId: number): Promise<ProjectSyncExport | null> {
  const db = await requireDb();
  const [project] = await db.select().from(projects).where(and(eq(projects.id, projectId), eq(projects.userId, userId))).limit(1);
  if (!project) return null;
  const [narration] = await db.select().from(mediaAssets).where(and(eq(mediaAssets.projectId, projectId), eq(mediaAssets.assetType, "narration"))).limit(1);
  const nj = narration?.analysisJson as Record<string, unknown> | null;
  const segments = (nj?.segments as Array<{ start: number; end: number; text: string }>) ?? [];
  const images = await db.select().from(mediaAssets).where(and(eq(mediaAssets.projectId, projectId), eq(mediaAssets.assetType, "image")));
  const clips = await db.select().from(timelineSegments).where(eq(timelineSegments.projectId, projectId));
  const imgByAssetId = new Map<number, number>();
  images.forEach(i => { if (i.id) imgByAssetId.set(i.id, i.sequenceNumber ?? -1); });
  return {
    projectId,
    projectName: project.name,
    audioDurationMs: project.audioDurationMs ?? 0,
    totalImages: images.length,
    totalLines: segments.length,
    clips: clips.sort((a, b) => a.startMs - b.startMs).map(clip => ({
      startMs: clip.startMs,
      endMs: clip.endMs,
      imageAssetId: clip.imageAssetId ?? null,
      sourceSequence: clip.imageAssetId !== null ? imgByAssetId.get(clip.imageAssetId) ?? null : null,
      narrationText: clip.narrationText,
      selectionReason: clip.selectionReason,
    })),
  };
}

export async function updateProjectZoomSettings(userId: number, projectId: number, input: { enabled: boolean; amountPercent: 3 | 5 | 8 | 12; direction: "IN" | "OUT" | "AUTO"; randomMix?: boolean; crossfadeDurationMs: 0 | 300 | 500 | 800 | 1000 | 1200; transitionType?: "NONE" | "CROSSFADE" | "FADE_BLACK" | "WIPE_LEFT" | "WIPE_RIGHT" | "SLIDE_LEFT" | "SLIDE_RIGHT" | "CIRCLE_OPEN" | "RANDOM"; enabledTransitions?: Array<"CROSSFADE" | "FADE_BLACK" | "WIPE_LEFT" | "WIPE_RIGHT" | "SLIDE_LEFT" | "SLIDE_RIGHT" | "CIRCLE_OPEN">; enabledZoomDirections?: Array<"IN" | "OUT" | "PAN_LEFT" | "PAN_RIGHT" | "DIAGONAL" | "KEN_BURNS"> }) {
  const db = await requireDb();
  const project = await getUserProject(userId, projectId);
  if (!project) throw new Error("Project not found.");
  const type = input.transitionType ?? project.transitionType ?? "CROSSFADE";
  const enabledTransitions = input.enabledTransitions?.join(",") ?? project.enabledTransitions ?? "CROSSFADE";
  const enabledZoomDirections = input.enabledZoomDirections?.join(",") ?? project.enabledZoomDirections ?? "IN,OUT";
  await db.update(projects).set({ zoomEnabled: input.enabled, zoomAmountPercent: input.amountPercent, zoomDirection: input.direction, zoomRandomMix: input.randomMix ?? project.zoomRandomMix, enabledZoomDirections, crossfadeDurationMs: input.crossfadeDurationMs, transitionType: type, enabledTransitions }).where(and(eq(projects.id, projectId), eq(projects.userId, userId)));
  return { success: true } as const;
}

const supportedRenderOutputs = [
  { width: 1920, height: 1080, aspectRatio: "16:9" as const },
  { width: 1280, height: 720, aspectRatio: "16:9" as const },
  { width: 854, height: 480, aspectRatio: "16:9" as const },
  { width: 1080, height: 1920, aspectRatio: "9:16" as const },
  { width: 720, height: 1280, aspectRatio: "9:16" as const },
  { width: 480, height: 854, aspectRatio: "9:16" as const },
];

export async function updateProjectOutputFormat(userId: number, projectId: number, input: { width: number; height: number; aspectRatio: "16:9" | "9:16" }) {
  const output = supportedRenderOutputs.find(candidate => candidate.width === input.width && candidate.height === input.height && candidate.aspectRatio === input.aspectRatio);
  if (!output) throw new Error("Choose one of the supported 1080p, 720p, or 480p output presets.");
  const db = await requireDb();
  const project = await getUserProject(userId, projectId);
  if (!project) throw new Error("Project not found.");
  await db.update(projects).set({ resolutionWidth: output.width, resolutionHeight: output.height, aspectRatio: output.aspectRatio }).where(and(eq(projects.id, projectId), eq(projects.userId, userId)));
  return { success: true as const, output };
}

export async function prepareProjectMediaImport(userId: number, projectId: number) {
  const db = await requireDb();
  const project = await getUserProject(userId, projectId);
  if (!project) throw new Error("Project not found.");
  await db.transaction(async transaction => {
    await transaction.delete(timelineSegments).where(eq(timelineSegments.projectId, projectId));
    await transaction.delete(mediaAssets).where(and(eq(mediaAssets.projectId, projectId), eq(mediaAssets.userId, userId)));
    await transaction.insert(timelineApprovals).values({ projectId, userId, status: "revoked", approvedAt: null }).onDuplicateKeyUpdate({ set: { userId, status: "revoked", approvedAt: null } });
    await transaction.update(projects).set({ narrationStorageKey: null, narrationOriginalName: null, audioDurationMs: null, status: "draft", workerState: "unconfigured", processingStage: "idle", processingStartedAt: null, processingStageStartedAt: null }).where(and(eq(projects.id, projectId), eq(projects.userId, userId)));
  });
  return { success: true } as const;
}

export async function saveUploadedProjectMedia(input: { userId: number; projectId: number; assetType: "narration" | "image"; originalFilename: string; storageKey: string; mimeType: string; byteSize: number; contentHash: string; sequenceNumber: number | null; audioDurationMs?: number | null }) {
  const db = await requireDb();
  const project = await getUserProject(input.userId, input.projectId);
  if (!project) throw new Error("Project not found.");
  await db.transaction(async transaction => {
    await transaction.insert(mediaAssets).values({ userId: input.userId, projectId: input.projectId, assetType: input.assetType, originalFilename: input.originalFilename, storageKey: input.storageKey, mimeType: input.mimeType, byteSize: input.byteSize, contentHash: input.contentHash, sequenceNumber: input.sequenceNumber, analysisState: "pending" });
    if (input.assetType === "narration") {
      if (!input.audioDurationMs || !Number.isInteger(input.audioDurationMs) || input.audioDurationMs <= 0) throw new Error("The browser could not measure a valid narration duration.");
      await transaction.update(projects).set({ narrationStorageKey: input.storageKey, narrationOriginalName: input.originalFilename, audioDurationMs: input.audioDurationMs, status: "ready", workerState: "unconfigured", processingStage: "idle", processingStartedAt: null, processingStageStartedAt: null }).where(and(eq(projects.id, input.projectId), eq(projects.userId, input.userId)));
    } else {
      await transaction.update(projects).set({ status: "ready", workerState: "unconfigured" }).where(and(eq(projects.id, input.projectId), eq(projects.userId, input.userId)));
    }
  });
  return { success: true } as const;
}

export async function getUserProject(userId: number, projectId: number) {
  const db = await requireDb();
  return (await db.select().from(projects).where(and(eq(projects.userId, userId), eq(projects.id, projectId))).limit(1))[0];
}

export async function listVisibleGeminiKeys(userId: number) {
  const db = await requireDb();
  return (await db.select().from(geminiApiKeys).where(eq(geminiApiKeys.userId, userId))).map(record => ({ id: record.id, label: record.label, maskedKey: `${record.keyPrefix}••••••••${record.keySuffix}`, isActive: record.isActive, testStatus: record.testStatus, lastTestedAt: record.lastTestedAt, lastUsedAt: record.lastUsedAt, lastFailureAt: record.lastFailureAt, cooldownUntil: record.cooldownUntil, consecutiveRateLimits: record.consecutiveRateLimits, createdAt: record.createdAt }));
}

export async function getStoredGeminiKey(userId: number, keyId: number) {
  const db = await requireDb();
  return (await db.select().from(geminiApiKeys).where(and(eq(geminiApiKeys.userId, userId), eq(geminiApiKeys.id, keyId))).limit(1))[0];
}

export async function saveValidatedGeminiKey(userId: number, input: { label: string; keyPrefix: string; keySuffix: string; keyFingerprint: string; encryptedCiphertext: string; encryptionIv: string; encryptionTag: string }) {
  const db = await requireDb();
  const duplicate = await db.select({ id: geminiApiKeys.id }).from(geminiApiKeys).where(and(eq(geminiApiKeys.userId, userId), eq(geminiApiKeys.keyFingerprint, input.keyFingerprint))).limit(1);
  if (duplicate.length > 0) throw new Error("This Gemini API key is already saved in your workspace.");
  // Every verified Gemini key joins the dynamic rotation pool (2, 3, 10, ... keys).
  await db.insert(geminiApiKeys).values({ ...input, userId, isActive: true, testStatus: "verified", lastTestedAt: new Date() });
}

export async function recordGeminiKeyTest(userId: number, keyId: number, testStatus: "verified" | "invalid" | "quota_limited" | "unavailable") {
  const db = await requireDb();
  const now = new Date();
  if (testStatus === "verified") {
    // Verified key rejoins the rotation pool with a clean cooldown.
    await db.update(geminiApiKeys).set({ testStatus, lastTestedAt: now, cooldownUntil: null, consecutiveRateLimits: 0 }).where(and(eq(geminiApiKeys.userId, userId), eq(geminiApiKeys.id, keyId)));
    return;
  }
  if (testStatus === "invalid") {
    // A rejected key is pulled from rotation entirely.
    await db.update(geminiApiKeys).set({ testStatus, isActive: false, lastTestedAt: now }).where(and(eq(geminiApiKeys.userId, userId), eq(geminiApiKeys.id, keyId)));
    return;
  }
  // quota_limited / unavailable (busy) keys are NOT permanently locked out: they
  // are kept eligible (testStatus stays "verified") and just set aside on a
  // cooldown so the pool can use the other keys meanwhile. Without this the key
  // would sit at testStatus=unavailable with no cooldown and never be chosen.
  const cooldownMs = testStatus === "quota_limited" ? 60_000 : GEMINI_BUSY_COOLDOWN_MS;
  await db.update(geminiApiKeys).set({ testStatus: "verified", lastTestedAt: now, cooldownUntil: new Date(now.getTime() + cooldownMs) }).where(and(eq(geminiApiKeys.userId, userId), eq(geminiApiKeys.id, keyId)));
}

export async function activateGeminiKey(userId: number, keyId: number) {
  const db = await requireDb();
  // Non-exclusive: activating a key adds it back to the rotation pool without removing the others.
  await db.update(geminiApiKeys).set({ isActive: true, cooldownUntil: null }).where(and(eq(geminiApiKeys.userId, userId), eq(geminiApiKeys.id, keyId)));
}

export async function removeGeminiKey(userId: number, keyId: number) {
  const db = await requireDb();
  await db.delete(geminiApiKeys).where(and(eq(geminiApiKeys.userId, userId), eq(geminiApiKeys.id, keyId)));
}

// ---------------------------------------------------------------- Microsoft Translator keys

export async function listVisibleMicrosoftTranslatorKeys(userId: number) {
  const db = await requireDb();
  return (await db.select().from(microsoftTranslatorApiKeys).where(eq(microsoftTranslatorApiKeys.userId, userId))).map(record => ({ id: record.id, label: record.label, region: record.region, maskedKey: `${record.keyPrefix}••••••••${record.keySuffix}`, isActive: record.isActive, testStatus: record.testStatus, lastTestedAt: record.lastTestedAt, lastUsedAt: record.lastUsedAt, lastFailureAt: record.lastFailureAt, cooldownUntil: record.cooldownUntil, consecutiveRateLimits: record.consecutiveRateLimits, createdAt: record.createdAt }));
}

export async function getStoredMicrosoftTranslatorKey(userId: number, keyId: number) {
  const db = await requireDb();
  return (await db.select().from(microsoftTranslatorApiKeys).where(and(eq(microsoftTranslatorApiKeys.userId, userId), eq(microsoftTranslatorApiKeys.id, keyId))).limit(1))[0];
}

export async function saveValidatedMicrosoftTranslatorKey(userId: number, input: { label: string; region: string; keyPrefix: string; keySuffix: string; keyFingerprint: string; encryptedCiphertext: string; encryptionIv: string; encryptionTag: string }) {
  const db = await requireDb();
  const duplicate = await db.select({ id: microsoftTranslatorApiKeys.id }).from(microsoftTranslatorApiKeys).where(and(eq(microsoftTranslatorApiKeys.userId, userId), eq(microsoftTranslatorApiKeys.keyFingerprint, input.keyFingerprint))).limit(1);
  if (duplicate.length > 0) throw new Error("This Microsoft Translator key is already saved in your workspace.");
  // Every verified Microsoft key joins the rotation pool, same as Gemini keys.
  await db.insert(microsoftTranslatorApiKeys).values({ ...input, userId, isActive: true, testStatus: "verified", lastTestedAt: new Date() });
}

export async function recordMicrosoftTranslatorKeyTest(userId: number, keyId: number, testStatus: "verified" | "invalid" | "quota_limited" | "unavailable") {
  const db = await requireDb();
  const now = new Date();
  if (testStatus === "verified") {
    await db.update(microsoftTranslatorApiKeys).set({ testStatus, lastTestedAt: now, cooldownUntil: null, consecutiveRateLimits: 0 }).where(and(eq(microsoftTranslatorApiKeys.userId, userId), eq(microsoftTranslatorApiKeys.id, keyId)));
    return;
  }
  if (testStatus === "invalid") {
    await db.update(microsoftTranslatorApiKeys).set({ testStatus, isActive: false, lastTestedAt: now }).where(and(eq(microsoftTranslatorApiKeys.userId, userId), eq(microsoftTranslatorApiKeys.id, keyId)));
    return;
  }
  const cooldownMs = testStatus === "quota_limited" ? 60_000 : GEMINI_BUSY_COOLDOWN_MS;
  await db.update(microsoftTranslatorApiKeys).set({ testStatus: "verified", lastTestedAt: now, cooldownUntil: new Date(now.getTime() + cooldownMs) }).where(and(eq(microsoftTranslatorApiKeys.userId, userId), eq(microsoftTranslatorApiKeys.id, keyId)));
}

export async function activateMicrosoftTranslatorKey(userId: number, keyId: number) {
  const db = await requireDb();
  await db.update(microsoftTranslatorApiKeys).set({ isActive: true, cooldownUntil: null }).where(and(eq(microsoftTranslatorApiKeys.userId, userId), eq(microsoftTranslatorApiKeys.id, keyId)));
}

export async function removeMicrosoftTranslatorKey(userId: number, keyId: number) {
  const db = await requireDb();
  await db.delete(microsoftTranslatorApiKeys).where(and(eq(microsoftTranslatorApiKeys.userId, userId), eq(microsoftTranslatorApiKeys.id, keyId)));
}

export async function listVisibleGroqKeys(userId: number) {
  const db = await requireDb();
  return (await db.select().from(groqApiKeys).where(eq(groqApiKeys.userId, userId)).orderBy(groqApiKeys.rotationOrder, groqApiKeys.id)).map(record => ({ id: record.id, label: record.label, maskedKey: `${record.keyPrefix}••••••••${record.keySuffix}`, isActive: record.isActive, rotationOrder: record.rotationOrder, projectVerification: record.projectVerification, transcriptionProbeAt: record.transcriptionProbeAt, generationProbeAt: record.generationProbeAt, projectVerifiedAt: record.projectVerifiedAt, projectVerificationError: record.projectVerificationError, testStatus: record.testStatus, lastTestedAt: record.lastTestedAt, lastUsedAt: record.lastUsedAt, lastFailureAt: record.lastFailureAt, cooldownUntil: record.cooldownUntil, consecutiveRateLimits: record.consecutiveRateLimits, createdAt: record.createdAt }));
}

export async function getStoredGroqKey(userId: number, keyId: number) {
  const db = await requireDb();
  return (await db.select().from(groqApiKeys).where(and(eq(groqApiKeys.userId, userId), eq(groqApiKeys.id, keyId))).limit(1))[0];
}

export async function saveValidatedGroqKey(userId: number, input: { label: string; keyPrefix: string; keySuffix: string; keyFingerprint: string; encryptedCiphertext: string; encryptionIv: string; encryptionTag: string }) {
  const db = await requireDb();
  const duplicate = await db.select({ id: groqApiKeys.id }).from(groqApiKeys).where(and(eq(groqApiKeys.userId, userId), eq(groqApiKeys.keyFingerprint, input.keyFingerprint))).limit(1);
  if (duplicate.length > 0) throw new Error("This Groq API key is already saved in your workspace.");
  const pool = await db.select({ rotationOrder: groqApiKeys.rotationOrder }).from(groqApiKeys).where(eq(groqApiKeys.userId, userId)).orderBy(desc(groqApiKeys.rotationOrder)).limit(1);
  await db.insert(groqApiKeys).values({ ...input, userId, isActive: true, rotationOrder: (pool[0]?.rotationOrder ?? -1) + 1, testStatus: "verified", lastTestedAt: new Date(), cooldownUntil: null, consecutiveRateLimits: 0 });
}

export async function recordGroqKeyTest(userId: number, keyId: number, testStatus: "verified" | "invalid" | "permission_restricted" | "quota_limited" | "unavailable") {
  const db = await requireDb();
  await db.update(groqApiKeys).set({ testStatus, lastTestedAt: new Date(), ...(testStatus === "verified" ? { isActive: true, cooldownUntil: null, consecutiveRateLimits: 0 } : {}) }).where(and(eq(groqApiKeys.userId, userId), eq(groqApiKeys.id, keyId)));
}

export async function recordGroqProjectVerification(userId: number, keyId: number, input: { status: "verified" | "invalid" | "permission_restricted" | "quota_limited" | "unavailable"; transcription: { ok: boolean; status: string; message: string }; generation: { ok: boolean; status: string; message: string } }) {
  const db = await requireDb();
  const key = await getStoredGroqKey(userId, keyId);
  if (!key) throw new Error("Groq key not found.");
  const now = new Date();
  const verified = input.transcription.ok && input.generation.ok;
  const projectVerification = verified ? (key.projectVerification === "default_project_verified" ? "default_project_verified" : "externally_verified") : key.projectVerification === "default_project_verified" ? "default_project_verified" : "unverified";
  const safeError = verified ? null : JSON.stringify({ transcription: { status: input.transcription.status, message: input.transcription.message }, generation: { status: input.generation.status, message: input.generation.message } });
  await db.update(groqApiKeys).set({
    testStatus: input.status,
    projectVerification,
    transcriptionProbeAt: now,
    generationProbeAt: input.generation.message.startsWith("Generation-model probe was not run") ? null : now,
    projectVerifiedAt: verified ? now : key.projectVerification === "default_project_verified" ? key.projectVerifiedAt : null,
    projectVerificationError: safeError,
    lastTestedAt: now,
    ...(input.status === "verified" ? { isActive: true, cooldownUntil: null, consecutiveRateLimits: 0 } : {}),
  }).where(and(eq(groqApiKeys.userId, userId), eq(groqApiKeys.id, keyId)));
  return { verified, projectVerification } as const;
}

export async function activateGroqKey(userId: number, keyId: number) {
  const db = await requireDb();
  await db.update(groqApiKeys).set({ isActive: true, cooldownUntil: null }).where(and(eq(groqApiKeys.userId, userId), eq(groqApiKeys.id, keyId)));
}

export async function removeGroqKey(userId: number, keyId: number) {
  const db = await requireDb();
  await db.delete(groqApiKeys).where(and(eq(groqApiKeys.userId, userId), eq(groqApiKeys.id, keyId)));
}

export async function listProjectTimeline(userId: number, projectId: number) {
  const project = await getUserProject(userId, projectId);
  if (!project) throw new Error("Project not found.");
  const db = await requireDb();
  return db.select().from(timelineSegments).where(eq(timelineSegments.projectId, projectId)).orderBy(timelineSegments.startMs);
}

function getSceneDescription(analysisJson: unknown) {
  if (!analysisJson || typeof analysisJson !== "object") return null;
  const sceneDescription = (analysisJson as Record<string, unknown>).sceneDescription;
  return typeof sceneDescription === "string" && sceneDescription.trim() ? sceneDescription.trim() : null;
}

export async function listTimelineCandidates(userId: number, projectId: number) {
  const project = await getUserProject(userId, projectId);
  if (!project) throw new Error("Project not found.");
  const db = await requireDb();
  const images = await db.select().from(mediaAssets).where(and(eq(mediaAssets.projectId, projectId), eq(mediaAssets.assetType, "image"), eq(mediaAssets.analysisState, "analyzed"))).orderBy(mediaAssets.sequenceNumber);
  return images.map(image => ({
      id: image.id,
      originalFilename: image.originalFilename,
      sequenceNumber: image.sequenceNumber,
      thumbnailUrl: `/manus-storage/${image.storageKey}`,
      sceneDescription: getSceneDescription(image.analysisJson),
  }));
}

export async function getTimelineReview(userId: number, projectId: number) {
  const project = await getUserProject(userId, projectId);
  if (!project) throw new Error("Project not found.");
  const db = await requireDb();
  const segments = await db.select().from(timelineSegments).where(eq(timelineSegments.projectId, projectId)).orderBy(timelineSegments.startMs);
  const imageIds = segments.flatMap(segment => segment.imageAssetId ? [segment.imageAssetId] : []);
  const imageRecords = imageIds.length ? await db.select().from(mediaAssets).where(and(eq(mediaAssets.projectId, projectId), inArray(mediaAssets.id, imageIds))) : [];
  const analyzedImageRecords = await db.select({ id: mediaAssets.id }).from(mediaAssets).where(and(eq(mediaAssets.projectId, projectId), eq(mediaAssets.assetType, "image"), eq(mediaAssets.analysisState, "analyzed")));
  const assetById = new Map(imageRecords.map(asset => [asset.id, asset]));
  const approval = (await db.select().from(timelineApprovals).where(eq(timelineApprovals.projectId, projectId)).limit(1))[0] ?? null;
  const firstAudit = segments[0]?.candidateImagesJson as { provider?: unknown; model?: unknown } | null;
  const provider = typeof firstAudit?.provider === "string" ? firstAudit.provider : null;
  const model = typeof firstAudit?.model === "string" ? firstAudit.model : null;
  return {
    project,
    narrationUrl: project.narrationStorageKey ? `/manus-storage/${project.narrationStorageKey}` : null,
    approval: approval ? { status: approval.status, approvedAt: approval.approvedAt, approvedByUserId: approval.userId } : { status: "pending" as const, approvedAt: null, approvedByUserId: null },
    metadata: { provider, model, analyzedImageCount: analyzedImageRecords.length, selectedImageCount: new Set(imageIds).size, candidateImageCount: Math.max(0, analyzedImageRecords.length - new Set(imageIds).size) },
    segments: segments.map(segment => {
      const image = segment.imageAssetId ? assetById.get(segment.imageAssetId) : null;
      const thumbnailUrl = image ? `/manus-storage/${image.storageKey}` : null;
      return { ...segment, imageFilename: image?.originalFilename ?? null, thumbnailUrl };
    }),
  };
}

export async function approveTimeline(userId: number, projectId: number) {
  const project = await getUserProject(userId, projectId);
  if (!project || project.status !== "timeline_ready") throw new Error("A validated timeline is required before approval.");
  const db = await requireDb();
  const segments = await db.select({ id: timelineSegments.id }).from(timelineSegments).where(eq(timelineSegments.projectId, projectId));
  if (!segments.length) throw new Error("Timeline has no segments to approve.");
  await db.insert(timelineApprovals).values({ projectId, userId, status: "approved", approvedAt: new Date() }).onDuplicateKeyUpdate({ set: { userId, status: "approved", approvedAt: new Date() } });
  return { success: true } as const;
}

export async function substituteTimelineImage(userId: number, input: { projectId: number; segmentId: number; newImageAssetId: number }) {
  const project = await getUserProject(userId, input.projectId);
  if (!project || !project.audioDurationMs || !canEditValidatedTimeline(project.status)) throw new Error("A validated timeline is required before an image can be replaced.");
  const db = await requireDb();
  const [segment] = await db.select().from(timelineSegments).where(and(eq(timelineSegments.id, input.segmentId), eq(timelineSegments.projectId, input.projectId))).limit(1);
  if (!segment) throw new Error("Timeline segment not found.");
  const [candidate] = await db.select().from(mediaAssets).where(and(eq(mediaAssets.id, input.newImageAssetId), eq(mediaAssets.projectId, input.projectId), eq(mediaAssets.userId, userId), eq(mediaAssets.assetType, "image"), eq(mediaAssets.analysisState, "analyzed"))).limit(1);
  if (!candidate) throw new Error("Choose an analyzed image from this project’s candidate gallery.");
  if (segment.imageAssetId === candidate.id) throw new Error("This image is already selected for the segment.");
  const allSegments = await db.select().from(timelineSegments).where(eq(timelineSegments.projectId, input.projectId));
  const validation = validateTimeline(project.audioDurationMs, allSegments.map(segment => ({ ...segment, confidence: Number(segment.confidence) })));
  if (!validation.valid) throw new Error(`Timeline cannot be edited because its validated coverage is no longer intact: ${validation.issues.join(" ")}`);
  const planned = planImageSubstitution(allSegments, input.segmentId, candidate.id);
  const originalReason = segment.selectionReason;
  await db.transaction(async transaction => {
    await transaction.update(timelineSegments).set({
      imageAssetId: candidate.id,
      decisionType: "CHANGE",
      selectionReason: `User selected ${candidate.originalFilename} from the analyzed candidate gallery. Original analysis rationale: ${originalReason}`,
    }).where(eq(timelineSegments.id, segment.id));
    await transaction.insert(timelineApprovals).values({ projectId: input.projectId, userId, status: "revoked", approvedAt: null }).onDuplicateKeyUpdate({ set: { userId, status: "revoked", approvedAt: null } });
    await transaction.update(projects).set({ status: "timeline_ready", workerState: "ready" }).where(eq(projects.id, input.projectId));
  });
  return { ...planned, approvalStatus: "revoked" as const };
}

export async function adjustTimelineBoundary(userId: number, input: { projectId: number; segmentId: number; edge: "start" | "end"; boundaryMs: number }) {
  const project = await getUserProject(userId, input.projectId);
  if (!project || !project.audioDurationMs || !canEditValidatedTimeline(project.status)) throw new Error("A validated timeline is required before clip timing can be adjusted.");
  const db = await requireDb();
  const allSegments = await db.select().from(timelineSegments).where(eq(timelineSegments.projectId, input.projectId)).orderBy(timelineSegments.startMs);
  const existing = validateTimeline(project.audioDurationMs, allSegments.map(segment => ({ ...segment, confidence: Number(segment.confidence) })));
  if (!existing.valid) throw new Error(`Timeline cannot be edited because its validated coverage is no longer intact: ${existing.issues.join(" ")}`);
  const planned = planTimelineBoundaryAdjustment(allSegments, input.segmentId, input.edge, input.boundaryMs);
  const changes = new Map(planned.changedSegments.map(segment => [segment.id, segment]));
  const proposed = allSegments.map(segment => ({ ...segment, ...changes.get(segment.id), confidence: Number(segment.confidence) }));
  const validation = validateTimeline(project.audioDurationMs, proposed);
  if (!validation.valid) throw new Error(`That clip edit would break narration coverage: ${validation.issues.join(" ")}`);
  await db.transaction(async transaction => {
    for (const change of planned.changedSegments) await transaction.update(timelineSegments).set({ startMs: change.startMs, endMs: change.endMs }).where(eq(timelineSegments.id, change.id));
    await transaction.insert(timelineApprovals).values({ projectId: input.projectId, userId, status: "revoked", approvedAt: null }).onDuplicateKeyUpdate({ set: { userId, status: "revoked", approvedAt: null } });
    await transaction.update(projects).set({ status: "timeline_ready", workerState: "ready" }).where(eq(projects.id, input.projectId));
  });
  return { ...planned, approvalStatus: "revoked" as const, validation };
}

export async function moveTimelineVisual(userId: number, input: { projectId: number; sourceSegmentId: number; targetSegmentId: number; placement?: "swap" | "before" | "after" }) {
  const project = await getUserProject(userId, input.projectId);
  if (!project || !project.audioDurationMs || !canEditValidatedTimeline(project.status)) throw new Error("A validated timeline is required before a visual can be moved.");
  const db = await requireDb();
  const allSegments = await db.select().from(timelineSegments).where(eq(timelineSegments.projectId, input.projectId)).orderBy(timelineSegments.startMs);
  const existing = validateTimeline(project.audioDurationMs, allSegments.map(segment => ({ ...segment, confidence: Number(segment.confidence) })));
  if (!existing.valid) throw new Error(`Timeline cannot be edited because its validated coverage is no longer intact: ${existing.issues.join(" ")}`);
  const planned = planTimelineVisualMove(allSegments, input.sourceSegmentId, input.targetSegmentId, input.placement);
  const originalById = new Map(allSegments.map(segment => [segment.id, segment]));
  await db.transaction(async transaction => {
    for (const assignment of planned.assignments) {
      const original = originalById.get(assignment.sourceSegmentId);
      await transaction.update(timelineSegments).set({ imageAssetId: assignment.imageAssetId, decisionType: "CHANGE", selectionReason: `User placed the visual from Timeline clip ${assignment.sourceSegmentId} ${planned.placement === "before" ? "before" : planned.placement === "after" ? "after" : "at"} Timeline clip ${planned.targetSegmentId}; original rationale: ${original?.selectionReason ?? "saved Timeline visual"}` }).where(eq(timelineSegments.id, assignment.segmentId));
    }
    await transaction.insert(timelineApprovals).values({ projectId: input.projectId, userId, status: "revoked", approvedAt: null }).onDuplicateKeyUpdate({ set: { userId, status: "revoked", approvedAt: null } });
    await transaction.update(projects).set({ status: "timeline_ready", workerState: "ready" }).where(eq(projects.id, input.projectId));
  });
  return { ...planned, approvalStatus: "revoked" as const };
}

export async function restoreTimelineSnapshot(userId: number, input: { projectId: number; segments: Array<{ id: number; imageAssetId: number; startMs: number; endMs: number; selectionReason: string; decisionType: "KEEP" | "CHANGE" | "SKIP" | "FALLBACK" }> }) {
  const project = await getUserProject(userId, input.projectId);
  if (!project || !project.audioDurationMs || !canEditValidatedTimeline(project.status)) throw new Error("A validated timeline is required before an editor history step can be restored.");
  const db = await requireDb();
  const current = await db.select().from(timelineSegments).where(eq(timelineSegments.projectId, input.projectId)).orderBy(timelineSegments.startMs);
  const currentById = new Map(current.map(segment => [segment.id, segment]));
  if (current.length !== input.segments.length || input.segments.some(segment => !currentById.has(segment.id))) throw new Error("Timeline history no longer matches the current project state. Make a new edit before using Undo or Redo.");
  const imageIds = Array.from(new Set(input.segments.map(segment => segment.imageAssetId)));
  const images = await db.select({ id: mediaAssets.id }).from(mediaAssets).where(and(eq(mediaAssets.projectId, input.projectId), eq(mediaAssets.assetType, "image"), inArray(mediaAssets.id, imageIds)));
  if (images.length !== imageIds.length) throw new Error("Timeline history references a project image that is no longer available.");
  const proposed = input.segments.map(snapshot => {
    const existing = currentById.get(snapshot.id)!;
    return { ...existing, ...snapshot, confidence: Number(existing.confidence) };
  }).sort((left, right) => left.startMs - right.startMs);
  const validation = validateTimeline(project.audioDurationMs, proposed);
  if (!validation.valid) throw new Error(`Timeline history cannot be restored because it would break narration coverage: ${validation.issues.join(" ")}`);
  await db.transaction(async transaction => {
    for (const snapshot of input.segments) await transaction.update(timelineSegments).set({ imageAssetId: snapshot.imageAssetId, startMs: snapshot.startMs, endMs: snapshot.endMs, selectionReason: snapshot.selectionReason, decisionType: snapshot.decisionType }).where(and(eq(timelineSegments.id, snapshot.id), eq(timelineSegments.projectId, input.projectId)));
    await transaction.insert(timelineApprovals).values({ projectId: input.projectId, userId, status: "revoked", approvedAt: null }).onDuplicateKeyUpdate({ set: { userId, status: "revoked", approvedAt: null } });
    await transaction.update(projects).set({ status: "timeline_ready", workerState: "ready" }).where(eq(projects.id, input.projectId));
  });
  return { success: true as const, approvalStatus: "revoked" as const };
}

export async function getApprovedRenderHandoff(userId: number, projectId: number) {
  const review = await getTimelineReview(userId, projectId);
  if (review.approval.status !== "approved" || !review.approval.approvedAt || !review.approval.approvedByUserId) throw new Error("Timeline approval is required before a native render handoff.");
  const db = await requireDb();
  const assets = await db.select().from(mediaAssets).where(and(eq(mediaAssets.projectId, projectId), inArray(mediaAssets.assetType, ["narration", "image"])));
  const narration = assets.find(asset => asset.assetType === "narration");
  if (!narration || review.segments.some(segment => !segment.imageAssetId)) throw new Error("Render handoff is missing required media assets.");
  const asWorkerAsset = (asset: typeof assets[number]) => ({ assetId: asset.id, filename: asset.originalFilename, storageKey: asset.storageKey, mimeType: asset.mimeType ?? "application/octet-stream", sequenceNumber: asset.sequenceNumber, contentHash: asset.contentHash, perceptualHash: asset.perceptualHash });
  const safeProjectName = review.project.name.replace(/[^a-z0-9_-]+/gi, "_").replace(/^_+|_+$/g, "") || `project_${projectId}`;
  const supportedTransitions = ["CROSSFADE", "FADE_BLACK", "WIPE_LEFT", "WIPE_RIGHT", "SLIDE_LEFT", "SLIDE_RIGHT", "CIRCLE_OPEN"] as const;
  const enabledTransitions = (review.project.enabledTransitions ?? "CROSSFADE").split(",").filter((type): type is typeof supportedTransitions[number] => supportedTransitions.includes(type as typeof supportedTransitions[number]));
  const transitionType = ["NONE", ...supportedTransitions, "RANDOM"].includes(review.project.transitionType ?? "") ? review.project.transitionType : "CROSSFADE";
  const enabledZoomDirections = (review.project.enabledZoomDirections ?? "IN,OUT").split(",").filter((direction): direction is "IN" | "OUT" | "PAN_LEFT" | "PAN_RIGHT" | "DIAGONAL" | "KEN_BURNS" => ["IN", "OUT", "PAN_LEFT", "PAN_RIGHT", "DIAGONAL", "KEN_BURNS"].includes(direction));
  const output = supportedRenderOutputs.find(candidate => candidate.width === review.project.resolutionWidth && candidate.height === review.project.resolutionHeight && candidate.aspectRatio === review.project.aspectRatio) ?? supportedRenderOutputs[0];
  return { projectId, projectName: review.project.name, approval: { approvedByUserId: review.approval.approvedByUserId, approvedAtMs: review.approval.approvedAt.getTime() }, nativePaths: { sourceDirectory: review.project.imageSourcePath, outputDirectory: review.project.outputPath }, output: { ...output, container: "mp4" as const, filename: `${safeProjectName}_approved_${output.width}x${output.height}.mp4` }, zoom: { enabled: review.project.zoomEnabled, amountPercent: review.project.zoomAmountPercent as 3 | 5 | 8 | 12, direction: review.project.zoomDirection, randomMix: review.project.zoomRandomMix, enabledDirections: enabledZoomDirections.length ? enabledZoomDirections : ["IN", "OUT"] }, crossfade: { durationMs: review.project.crossfadeDurationMs as 0 | 300 | 500 | 800 | 1000 | 1200 }, transition: { type: transitionType, enabled: enabledTransitions.length ? enabledTransitions : ["CROSSFADE"] }, narration: asWorkerAsset(narration), images: assets.filter(asset => asset.assetType === "image").map(asWorkerAsset), timeline: review.segments.map(segment => ({ imageAssetId: segment.imageAssetId!, startMs: segment.startMs, endMs: segment.endMs, narrationText: segment.narrationText })) };
}

export async function deleteProjectRecord(userId: number, projectId: number) {
  const db = await requireDb();
  const project = await getUserProject(userId, projectId);
  if (!project) throw new Error("Project not found.");
  await db.transaction(async transaction => {
    await transaction.delete(timelineGenerationJobs).where(eq(timelineGenerationJobs.projectId, projectId));
    await transaction.delete(timelineApprovals).where(eq(timelineApprovals.projectId, projectId));
    await transaction.delete(timelineSegments).where(eq(timelineSegments.projectId, projectId));
    await transaction.delete(mediaAssets).where(and(eq(mediaAssets.projectId, projectId), eq(mediaAssets.userId, userId)));
    await transaction.delete(projects).where(and(eq(projects.id, projectId), eq(projects.userId, userId)));
  });
  return { success: true } as const;
}

export async function deleteAllProjectRecords(userId: number) {
  const db = await requireDb();
  const records = await db.select({ id: projects.id }).from(projects).where(eq(projects.userId, userId));
  const projectIds = records.map(record => record.id);
  if (!projectIds.length) return { success: true as const, deletedCount: 0 };
  await db.transaction(async transaction => {
    await transaction.delete(timelineGenerationJobs).where(inArray(timelineGenerationJobs.projectId, projectIds));
    await transaction.delete(timelineApprovals).where(inArray(timelineApprovals.projectId, projectIds));
    await transaction.delete(timelineSegments).where(inArray(timelineSegments.projectId, projectIds));
    await transaction.delete(mediaAssets).where(and(eq(mediaAssets.userId, userId), inArray(mediaAssets.projectId, projectIds)));
    await transaction.delete(projects).where(eq(projects.userId, userId));
  });
  return { success: true as const, deletedCount: projectIds.length };
}

export async function saveRenderedProjectVideo(input: { userId: number; projectId: number; originalFilename: string; storageKey: string; mimeType: string; byteSize: number; contentHash: string }) {
  const db = await requireDb();
  const project = await getUserProject(input.userId, input.projectId);
  if (!project) throw new Error("Project not found.");
  await db.transaction(async transaction => {
    await transaction.insert(mediaAssets).values({ ...input, assetType: "rendered_video", sequenceNumber: null, analysisState: "cached" });
    await transaction.update(projects).set({ status: "completed", workerState: "ready" }).where(and(eq(projects.id, input.projectId), eq(projects.userId, input.userId)));
  });
  return { success: true } as const;
}

export async function getRenderedProjectVideo(userId: number, projectId: number) {
  const project = await getUserProject(userId, projectId);
  if (!project) throw new Error("Project not found.");
  const db = await requireDb();
  const asset = (await db.select().from(mediaAssets).where(and(eq(mediaAssets.projectId, projectId), eq(mediaAssets.userId, userId), eq(mediaAssets.assetType, "rendered_video"))).orderBy(desc(mediaAssets.createdAt)).limit(1))[0] ?? null;
  return asset ? { id: asset.id, originalFilename: asset.originalFilename, url: `/manus-storage/${asset.storageKey}`, uploadedAt: asset.createdAt } : null;
}

export async function listRenderedProjectVideos(userId: number, projectId: number) {
  const project = await getUserProject(userId, projectId);
  if (!project) throw new Error("Project not found.");
  const db = await requireDb();
  return (await db.select().from(mediaAssets).where(and(eq(mediaAssets.projectId, projectId), eq(mediaAssets.userId, userId), eq(mediaAssets.assetType, "rendered_video"))).orderBy(desc(mediaAssets.createdAt))).map(asset => ({ id: asset.id, originalFilename: asset.originalFilename, url: `/manus-storage/${asset.storageKey}`, uploadedAt: asset.createdAt }));
}
