import { describe, expect, it } from "vitest";
import { buildFullStorySyncPrompt, parseStoryPlacements, rescueRemainingStoryPlacements, resolveNaturalContinuousTimeline, StorySyncOutputError, STORY_SYNC_DIVIDER, type StoryImage } from "./fullStorySync";
import type { NarrationLine } from "./sentenceAnchors";

const lines: NarrationLine[] = [
  { start: 0, end: 2, text: "money salary rising" },
  { start: 2, end: 4, text: "twenty years compound growth" },
  { start: 4, end: 6, text: "passive income while you sleep" },
];
const images: StoryImage[] = [
  { sequence: 1, scene: "salary money chart", keywords: ["salary"] },
  { sequence: 2, scene: "20 years compound growth", keywords: ["20 years"] },
  { sequence: 3, scene: "passive income beach", keywords: ["passive income"] },
];

describe("buildFullStorySyncPrompt", () => {
  it("ordered restricts the response to the supplied chunk IDs in sequence", () => {
    const prompt = buildFullStorySyncPrompt({ mode: "ORDERED_PACING", allImages: images, placements: [], lines, cursorLine: 0, chunkSequences: [1, 2] });
    expect(prompt).toContain("place ONLY these image IDs, in order: 1, 2");
    expect(prompt).toContain("Match the specific visible subject");
    expect(prompt).toContain("Keep continuation lines with the same image");
    expect(prompt).toContain("ANCHOR LOCKING");
    expect(prompt).toContain("progressive stages of the same concept");
    expect(prompt).toContain("matched_audio_phrase");
    expect(prompt).toContain(STORY_SYNC_DIVIDER);
    expect(prompt).toContain("AVAILABLE_UNUSED_IMAGES (3)");
    expect(prompt).toContain("ALREADY_USED_IMAGES (0)");
    expect(prompt).toContain("twenty years compound growth");
  });

  it("weighted single-call places every available image by meaning across all lines", () => {
    const placements = [{ sequence: 1, startLine: 0, endLine: 0, matchedAudioPhrase: "money salary", sceneTransitionReason: "salary chart" }];
    const prompt = buildFullStorySyncPrompt({ mode: "SEMANTIC_WEIGHTED", allImages: images, placements, lines, cursorLine: 0, chunkSequences: null });
    expect(prompt).toContain("by MEANING");
    expect(prompt).toContain("place EVERY available image");
    expect(prompt).toContain("FULL-CATALOG SCAN");
    expect(prompt).toContain("100% STORY COVERAGE");
    expect(prompt).toContain("SCATTERED PROGRESSIVE STAGES");
    expect(prompt).toContain("AVAILABLE_UNUSED_IMAGES (2)");
    expect(prompt).toContain("ALREADY_USED_IMAGES (1)");
    expect(prompt).not.toContain("place ONLY these image IDs");
    expect(prompt).not.toContain("up to 24");
    expect(prompt).not.toContain("MULTI-CLAUSE LINE SHARING");
  });

  it("weighted batch call scopes to its IDs but still matches across all lines", () => {
    const prompt = buildFullStorySyncPrompt({ mode: "SEMANTIC_WEIGHTED", allImages: images, placements: [], lines, cursorLine: 0, chunkSequences: [2, 3] });
    expect(prompt).toContain("place ONLY these image IDs: 2, 3");
    expect(prompt).toContain("by MEANING");
    expect(prompt).toContain("FULL-CATALOG SCAN");
  });
});

describe("parseStoryPlacements", () => {
  it("rejects unknown IDs, out-of-range lines and duplicates, and defaults endLine to startLine", () => {
    const raw = { placements: [
      { image_sequence_index: 1, start_line_index: 0, matched_audio_phrase: "money", scene_transition_reason: "salary" },
      { image_sequence_index: 1, start_line_index: 1 },
      { image_sequence_index: 99, start_line_index: 0 },
      { image_sequence_index: 2, start_line_index: 9 },
      { image_sequence_index: 3, start_line_index: 2, end_line_index: 2 },
    ] };
    const parsed = parseStoryPlacements(raw, [1, 2, 3], lines, "SEMANTIC_WEIGHTED");
    expect(parsed.map(p => p.sequence)).toEqual([1, 3]);
    expect(parsed[0].endLine).toBe(0);
  });

  it("ordered snaps each image to its matched_audio_phrase line, recovering correct order", () => {
    const raw = { placements: [
      { image_sequence_index: 1, start_line_index: 1, matched_audio_phrase: "twenty years" },
      { image_sequence_index: 2, start_line_index: 0, matched_audio_phrase: "passive income" },
    ] };
    const parsed = parseStoryPlacements(raw, [1, 2], lines, "ORDERED_PACING");
    expect(parsed.map(p => p.sequence)).toEqual([1, 2]);
    expect(parsed.map(p => p.startLine)).toEqual([1, 2]);
  });

  it("throws when no candidate image is placed", () => {
    expect(() => parseStoryPlacements({ placements: [] }, [1], lines, "ORDERED_PACING")).toThrow(StorySyncOutputError);
  });

  it("accepts the compact {i,line,why} schema and repairs duplicate ordered lines", () => {
    const raw = { placements: [{ i: 1, line: 1, why: "salary" }, { i: 2, line: 1, why: "growth" }, { i: 3, line: 2, why: "beach" }] };
    const parsed = parseStoryPlacements(raw, [1, 2, 3], lines, "ORDERED_PACING");
    expect(parsed.map(p => p.sequence)).toEqual([1, 2, 3]);
    expect(parsed.map(p => p.startLine)).toEqual([0, 1, 2]);
    expect(parsed[0].sceneTransitionReason).toBe("salary");
    expect(parsed[0].matchedAudioPhrase).toBe(lines[0].text);
  });

  it("ordered interpolates an outlier spike between its neighbours, preserving the valid tail", () => {
    const manyLines: NarrationLine[] = Array.from({ length: 10 }, (_, i) => ({ start: i, end: i + 1, text: `Line ${i}.` }));
    const raw = { placements: [
      { image_sequence_index: 1, start_line_index: 0 },
      { image_sequence_index: 2, start_line_index: 1 },
      { image_sequence_index: 3, start_line_index: 9 },
      { image_sequence_index: 4, start_line_index: 3 },
      { image_sequence_index: 5, start_line_index: 4 },
    ] };
    const parsed = parseStoryPlacements(raw, [1, 2, 3, 4, 5], manyLines, "ORDERED_PACING");
    expect(parsed.map(p => p.sequence)).toEqual([1, 2, 3, 4, 5]);
    expect(parsed.map(p => p.startLine)).toEqual([0, 1, 2, 3, 4]);
    const imgs: StoryImage[] = parsed.map(p => ({ sequence: p.sequence, scene: `s${p.sequence}`, keywords: [] }));
    expect(() => resolveNaturalContinuousTimeline({ mode: "ORDERED_PACING", images: imgs, placements: parsed, lines: manyLines, audioDurationMs: 10_000 })).not.toThrow();
  });

  it("weighted snaps to the matched_audio_phrase line without forcing sequence order", () => {
    const raw = { placements: [
      { image_sequence_index: 3, start_line_index: 0, matched_audio_phrase: "passive income" },
      { image_sequence_index: 1, start_line_index: 2, matched_audio_phrase: "money salary" },
    ] };
    const parsed = parseStoryPlacements(raw, [1, 3], lines, "SEMANTIC_WEIGHTED");
    expect(parsed.find(p => p.sequence === 1)?.startLine).toBe(0);
    expect(parsed.find(p => p.sequence === 3)?.startLine).toBe(2);
  });

  it("weighted de-crowds two images off an unreadable line onto the empty next line", () => {
    const shortLines: NarrationLine[] = [
      { start: 0, end: 0.6, text: "cluster line" },
      { start: 0.6, end: 3, text: "empty next line" },
    ];
    const raw = { placements: [
      { image_sequence_index: 1, start_line_index: 0, matched_audio_phrase: "cluster line" },
      { image_sequence_index: 2, start_line_index: 0, matched_audio_phrase: "cluster line" },
    ] };
    const parsed = parseStoryPlacements(raw, [1, 2], shortLines, "SEMANTIC_WEIGHTED");
    expect(parsed.map(p => p.startLine).sort((a, b) => a - b)).toEqual([0, 1]);
  });

  it("weighted leaves a comfortably-readable shared line untouched", () => {
    const longLines: NarrationLine[] = [{ start: 0, end: 3, text: "shared line" }, { start: 3, end: 6, text: "next" }];
    const raw = { placements: [
      { image_sequence_index: 1, start_line_index: 0, matched_audio_phrase: "shared line" },
      { image_sequence_index: 2, start_line_index: 0, matched_audio_phrase: "shared line" },
    ] };
    const parsed = parseStoryPlacements(raw, [1, 2], longLines, "SEMANTIC_WEIGHTED");
    expect(parsed.map(p => p.startLine)).toEqual([0, 0]);
  });
});

describe("resolveNaturalContinuousTimeline", () => {
  it("weighted sorts placements by narration time into a continuous full-length timeline", () => {
    const placements = [
      { sequence: 3, startLine: 2, endLine: 2, matchedAudioPhrase: "passive income", sceneTransitionReason: "beach" },
      { sequence: 1, startLine: 0, endLine: 0, matchedAudioPhrase: "money salary", sceneTransitionReason: "chart" },
      { sequence: 2, startLine: 1, endLine: 1, matchedAudioPhrase: "twenty years", sceneTransitionReason: "growth" },
    ];
    const clips = resolveNaturalContinuousTimeline({ mode: "SEMANTIC_WEIGHTED", images, placements, lines, audioDurationMs: 6000 });
    expect(clips.map(c => c.sequence)).toEqual([1, 2, 3]);
    expect(clips.map(c => [c.startMs, c.endMs])).toEqual([[0, 2000], [2000, 4000], [4000, 6000]]);
  });

  it("ordered keeps image order and rejects a backward start line", () => {
    const placements = [
      { sequence: 1, startLine: 1, endLine: 1, matchedAudioPhrase: "twenty", sceneTransitionReason: "growth" },
      { sequence: 2, startLine: 0, endLine: 0, matchedAudioPhrase: "money", sceneTransitionReason: "chart" },
    ];
    expect(() => resolveNaturalContinuousTimeline({ mode: "ORDERED_PACING", images, placements, lines, audioDurationMs: 6000 })).toThrow(StorySyncOutputError);
  });

  it("clamps narration that overshoots the audio end without inverting the timeline", () => {
    const longLines: NarrationLine[] = Array.from({ length: 12 }, (_, i) => ({ start: i * 3, end: i * 3 + 3, text: `Topic ${i}.` }));
    const manyImages: StoryImage[] = Array.from({ length: 12 }, (_, i) => ({ sequence: i + 1, scene: `Scene ${i}`, keywords: [] }));
    const placements = manyImages.map((image, i) => ({ sequence: image.sequence, startLine: i, endLine: i, matchedAudioPhrase: `Topic ${i}.`, sceneTransitionReason: "match" }));
    const clips = resolveNaturalContinuousTimeline({ mode: "ORDERED_PACING", images: manyImages, placements, lines: longLines, audioDurationMs: 90_000 });
    expect(clips).toHaveLength(12);
    expect(clips[0].startMs).toBe(0);
    expect(clips.at(-1)?.endMs).toBe(90_000);
    expect(clips.every((clip, index) => clip.endMs > clip.startMs && (index === 0 || clip.startMs === clips[index - 1].endMs))).toBe(true);
  });
});

describe("rescueRemainingStoryPlacements", () => {
  it("ordered spreads remaining images across the remaining narration in sequence", () => {
    const rescued = rescueRemainingStoryPlacements({ mode: "ORDERED_PACING", images, placements: [], lines, cursorLine: 0 });
    expect(rescued.map(p => p.sequence)).toEqual([1, 2, 3]);
    expect(rescued.every(p => p.rescued)).toBe(true);
    expect(rescued[0].startLine).toBeLessThanOrEqual(rescued[1].startLine);
    expect(rescued[1].startLine).toBeLessThanOrEqual(rescued[2].startLine);
  });

  it("weighted puts each remaining image on its best-scoring line", () => {
    const rescued = rescueRemainingStoryPlacements({ mode: "SEMANTIC_WEIGHTED", images, placements: [], lines, cursorLine: 0 });
    expect(rescued.find(p => p.sequence === 3)?.startLine).toBe(2);
    expect(rescued.find(p => p.sequence === 2)?.startLine).toBe(1);
  });

  it("weighted rescue scans the whole narration even before the cursor", () => {
    const rescued = rescueRemainingStoryPlacements({ mode: "SEMANTIC_WEIGHTED", images, placements: [], lines, cursorLine: 2 });
    expect(rescued.find(p => p.sequence === 2)?.startLine).toBe(1);
    expect(rescued.find(p => p.sequence === 3)?.startLine).toBe(2);
  });

  it("only rescues images that are not already placed", () => {
    const placements = [{ sequence: 1, startLine: 0, endLine: 0, matchedAudioPhrase: "money", sceneTransitionReason: "chart" }];
    const rescued = rescueRemainingStoryPlacements({ mode: "ORDERED_PACING", images, placements, lines, cursorLine: 1 });
    expect(rescued.map(p => p.sequence)).toEqual([2, 3]);
  });
});