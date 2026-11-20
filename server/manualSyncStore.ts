import { and, eq } from "drizzle-orm";
import { mediaAssets, projects, timelineApprovals, timelineSegments } from "../drizzle/schema";
import { getDb } from "./db";
import { formatRichVisualScene } from "./projectProcessor";
import { readPacingTranscriptSegments } from "./narrationTranscription";
import { narrationTextForRange, splitTranscriptIntoSentenceLines } from "./sentenceAnchors";
import { validateTimeline } from "./timelineValidation";
import { buildManualSyncExport, parseManualSyncPayload, resolveManualTimeline, ManualSyncError, type ManualImage, type ManualSyncExport } from "./manualSync";

async function requireDb() {
  const db = await getDb();
  if (!db) throw new Error("Database storage is not available.");
  return db;
}

function buildImageCatalog(images: Array<typeof mediaAssets.$inferSelect>): ManualImage[] {
  return images.map((image, index) => {
    const analysis = image.analysisJson as Record<string, unknown> | null;
    const keywords = [analysis?.keywords, analysis?.subject ?? analysis?.subjects].flatMap(value => Array.isArray(value) ? value.map(String) : typeof value === "string" ? [value] : []);
    return { sequence: image.sequenceNumber ?? index + 1, scene: formatRichVisualScene(analysis), keywords };
  });
}

export async function getProjectManualSyncExport(userId: number, projectId: number): Promise<ManualSyncExport | null> {
  const db = await requireDb();
  const [project] = await db.select().from(projects).where(and(eq(projects.id, projectId), eq(projects.userId, userId))).limit(1);
  if (!project) return null;
  const assets = await db.select().from(mediaAssets).where(and(eq(mediaAssets.projectId, projectId), eq(mediaAssets.userId, userId)));
  const narration = assets.find(asset => asset.assetType === "narration");
  const images = assets.filter(asset => asset.assetType === "image").sort((left, right) => (left.sequenceNumber ?? 0) - (right.sequenceNumber ?? 0));
  const segments = readPacingTranscriptSegments(narration?.analysisJson);
  if (!segments.length) throw new ManualSyncError("Transcribe the narration before exporting the manual sync calls.");
  if (!images.length) throw new ManualSyncError("Upload and analyze the images before exporting the manual sync calls.");
  const lines = splitTranscriptIntoSentenceLines(segments);
  return buildManualSyncExport({ projectId, projectName: project.name, mode: project.timelineSyncMode, audioDurationMs: project.audioDurationMs ?? 0, images: buildImageCatalog(images), lines });
}

export async function importManualSync(userId: number, projectId: number, payload: unknown) {
  const db = await requireDb();
  const [project] = await db.select().from(projects).where(and(eq(projects.id, projectId), eq(projects.userId, userId))).limit(1);
  if (!project) throw new Error("Project not found.");
  if (!project.audioDurationMs) throw new ManualSyncError("Select and upload the narration before importing a manual sync.");
  const assets = await db.select().from(mediaAssets).where(and(eq(mediaAssets.projectId, projectId), eq(mediaAssets.userId, userId)));
  const narration = assets.find(asset => asset.assetType === "narration");
  const images = assets.filter(asset => asset.assetType === "image").sort((left, right) => (left.sequenceNumber ?? 0) - (right.sequenceNumber ?? 0));
  const segments = readPacingTranscriptSegments(narration?.analysisJson);
  if (!segments.length) throw new ManualSyncError("The narration transcript is unavailable. Analyze the narration first.");
  const lines = splitTranscriptIntoSentenceLines(segments);
  const catalog = buildImageCatalog(images);
  const placements = parseManualSyncPayload(payload, lines, project.timelineSyncMode);
  const clips = resolveManualTimeline({ mode: project.timelineSyncMode, images: catalog, placements, lines, audioDurationMs: project.audioDurationMs, wordSegments: segments });
  const imageBySequence = new Map(catalog.map((image, index) => [image.sequence, images[index]]));
  const rebuilt = clips.map(clip => ({
    imageAssetId: imageBySequence.get(clip.sequence)!.id,
    projectId,
    startMs: clip.startMs,
    endMs: clip.endMs,
    narrationText: narrationTextForRange(lines, clip.startMs, clip.endMs),
    confidence: "0",
    decisionType: "KEEP" as const,
    selectionReason: `Manually synced image ${clip.sequence} to narration line ${clip.startLine}: "${clip.matchedAudioPhrase}". ${clip.sceneTransitionReason}`,
    candidateImagesJson: { provider: "manual", model: null, allImagesRequired: true, minReadableDurationMs: 0, holdMode: "NO_MINIMUM", pacingMethod: "manual-sync", syncMode: project.timelineSyncMode, matchedAudioPhrase: clip.matchedAudioPhrase, sceneTransitionReason: clip.sceneTransitionReason, startLine: clip.startLine, endLine: clip.endLine },
  }));
  const validation = validateTimeline(project.audioDurationMs, rebuilt.map(segment => ({ ...segment, confidence: Number(segment.confidence) })));
  if (!validation.valid) throw new ManualSyncError(`The manual timeline failed validation: ${validation.issues.join(" ")}`);
  await db.transaction(async transaction => {
    await transaction.delete(timelineSegments).where(eq(timelineSegments.projectId, projectId));
    await transaction.insert(timelineSegments).values(rebuilt);
    await transaction.insert(timelineApprovals).values({ projectId, userId, status: "revoked", approvedAt: null }).onDuplicateKeyUpdate({ set: { userId, status: "revoked", approvedAt: null } });
    await transaction.update(projects).set({ status: "timeline_ready", workerState: "ready", processingStage: "idle", processingStartedAt: null, processingStageStartedAt: null }).where(eq(projects.id, projectId));
  });
  return { success: true as const, placedImages: clips.length, totalImages: images.length, omittedImages: images.length - clips.length };
}