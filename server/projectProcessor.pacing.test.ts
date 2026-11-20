import { beforeEach, describe, expect, it, vi } from "vitest";
import { projects, timelineSegments } from "../drizzle/schema";
import { splitTranscriptIntoSentenceLines } from "./sentenceAnchors";
import { STORY_SYNC_DIVIDER } from "./fullStorySync";

const mocks = vi.hoisted(() => ({ getDb: vi.fn(), rotate: vi.fn() }));
vi.mock("./db", () => ({ getDb: mocks.getDb }));
vi.mock("./groqPool", async importOriginal => ({ ...await importOriginal<typeof import("./groqPool")>(), executeWithGroqRotation: mocks.rotate }));
import { processProjectTimelineSlice, type TimelineGenerationWorkState } from "./projectProcessor";

type SavedSegment = { imageAssetId: number; startMs: number; endMs: number; selectionReason: string; candidateImagesJson: { pacingMethod: string; syncMode: string } };

function narrationSegments(count: number) {
  return Array.from({ length: count }, (_, index) => ({ start: index * 3, end: index * 3 + 3, text: `Topic ${index}.` }));
}

function setup(segments: unknown, imageCount: number, durationMs: number) {
  const project = { id: 1, userId: 1, audioDurationMs: durationMs, timelineSyncMode: "ORDERED", readableHoldMode: "MIN_2_SECONDS" };
  const assets = [
    { id: 1, userId: 1, projectId: 1, assetType: "narration", analysisState: "analyzed", analysisJson: { segments } },
    ...Array.from({ length: imageCount }, (_, index) => ({ id: 100 + index, userId: 1, projectId: 1, assetType: "image", sequenceNumber: index + 1, originalFilename: `${index + 1}_image.jpg`, analysisState: "analyzed", analysisJson: { sceneDescription: `Scene ${index}`, relevance: `Meaning ${index}` } })),
  ];
  const saved: SavedSegment[] = [];
  const db = {
    select: () => ({ from: (table: unknown) => ({ where: () => {
      const rows = table === projects ? [project] : assets;
      return Object.assign(Promise.resolve(rows), { limit: async () => rows });
    } }) }),
    update: () => ({ set: () => ({ where: async () => undefined }) }),
    delete: () => ({ where: async () => undefined }),
    insert: (table: unknown) => ({ values: (rows: SavedSegment[] | unknown) => {
      if (table === timelineSegments) saved.push(...rows as SavedSegment[]);
      return Object.assign(Promise.resolve(), { onDuplicateKeyUpdate: async () => undefined });
    } }),
    transaction: async (callback: (transaction: unknown) => Promise<void>) => callback(db),
  };
  const completeSemanticSyncPlan = vi.fn();
  mocks.getDb.mockResolvedValue(db);
  mocks.rotate.mockImplementation(async (_userId, callback) => callback({ completeSemanticSyncPlan }, { label: "test", maskedKey: "test" }));
  return { saved, completeSemanticSyncPlan };
}

function placementsForSequences(sequences: number[], lineCount: number) {
  return sequences.map(sequence => {
    const line = Math.min(sequence - 1, lineCount - 1);
    return { image_sequence_index: sequence, start_line_index: line, end_line_index: line, matched_audio_phrase: `Topic ${line}.`, scene_transition_reason: `Subject of topic ${line}.` };
  });
}

beforeEach(() => { vi.clearAllMocks(); });

describe("full-story ordered sync pipeline", () => {
  it("sends full narration, the || divider and both image pools, then builds a continuous timeline", async () => {
    const segments = narrationSegments(40);
    const lines = splitTranscriptIntoSentenceLines(segments);
    expect(lines.length).toBeGreaterThanOrEqual(18);
    const { saved, completeSemanticSyncPlan } = setup(segments, 18, 120_000);
    completeSemanticSyncPlan.mockResolvedValue({ placements: placementsForSequences(Array.from({ length: 18 }, (_, i) => i + 1), lines.length) });

    const first = await processProjectTimelineSlice(1, 1, {});
    expect(first.stage).toBe("building_timeline");
    expect(first.workState.storyPlacements).toHaveLength(18);
    expect(completeSemanticSyncPlan).toHaveBeenCalledOnce();
    const prompt = completeSemanticSyncPlan.mock.calls[0][0].prompt as string;
    expect(prompt).toContain(STORY_SYNC_DIVIDER);
    expect(prompt).toContain("AVAILABLE_UNUSED_IMAGES (18)");
    expect(prompt).toContain("ALREADY_USED_IMAGES (0)");
    expect(prompt).toContain("Topic 0.");
    expect(prompt).toContain(`Topic ${lines.length - 1}.`);
    expect(prompt).toContain("Scene 0");
    expect(prompt).toContain("Scene 17");
    expect(prompt).toContain('"placements"');

    const final = await processProjectTimelineSlice(1, 1, JSON.parse(JSON.stringify(first.workState)));
    expect(final.stage).toBe("completed");
    expect(completeSemanticSyncPlan).toHaveBeenCalledOnce();
    expect(saved).toHaveLength(18);
    expect(saved[0].startMs).toBe(0);
    expect(saved.at(-1)?.endMs).toBe(120_000);
    expect(saved[0].candidateImagesJson.pacingMethod).toBe("full-story-ordered");
    expect(saved[0].candidateImagesJson.syncMode).toBe("ORDERED_PACING");
    expect(saved.every((segment, index) => segment.endMs > segment.startMs && (index === 0 || segment.startMs === saved[index - 1].endMs))).toBe(true);
  });

  it("places every ordered image in a single global call, then finalizes", async () => {
    const segments = narrationSegments(60);
    const lines = splitTranscriptIntoSentenceLines(segments);
    expect(lines.length).toBeGreaterThanOrEqual(32);
    const { saved, completeSemanticSyncPlan } = setup(segments, 32, 180_000);
    completeSemanticSyncPlan.mockResolvedValue({ placements: placementsForSequences(Array.from({ length: 32 }, (_, i) => i + 1), lines.length) });

    const first = await processProjectTimelineSlice(1, 1, {});
    expect(first.stage).toBe("building_timeline");
    expect(first.workState.storyPlacements).toHaveLength(32);
    expect(completeSemanticSyncPlan).toHaveBeenCalledOnce();
    const prompt = completeSemanticSyncPlan.mock.calls[0][0].prompt as string;
    expect(prompt).toContain("AVAILABLE_UNUSED_IMAGES (32)");
    expect(prompt).toContain("ALREADY_USED_IMAGES (0)");
    expect(prompt).toContain("non-decreasing");

    const final = await processProjectTimelineSlice(1, 1, JSON.parse(JSON.stringify(first.workState)));
    expect(final.stage).toBe("completed");
    expect(completeSemanticSyncPlan).toHaveBeenCalledOnce();
    expect(saved).toHaveLength(32);
    expect(saved.at(-1)?.endMs).toBe(180_000);
    expect(saved.every((segment, index) => segment.endMs > segment.startMs && (index === 0 || segment.startMs === saved[index - 1].endMs))).toBe(true);
  });

  it("rescues with deterministic placements when the model keeps returning unusable output", async () => {
    const segments = narrationSegments(40);
    const { saved, completeSemanticSyncPlan } = setup(segments, 12, 90_000);
    completeSemanticSyncPlan.mockResolvedValue({});
    let state: TimelineGenerationWorkState = {};
    let stage = "";
    for (let tick = 0; tick < 6 && stage !== "completed"; tick += 1) {
      const result = await processProjectTimelineSlice(1, 1, JSON.parse(JSON.stringify(state)));
      state = result.workState;
      stage = result.stage;
    }
    expect(stage).toBe("completed");
    expect(saved).toHaveLength(12);
    expect(saved.at(-1)?.endMs).toBe(90_000);
    expect(saved.some(segment => segment.selectionReason.includes("Deterministic fallback"))).toBe(true);
    expect(saved.every((segment, index) => segment.endMs > segment.startMs && (index === 0 || segment.startMs === saved[index - 1].endMs))).toBe(true);
  });
});
