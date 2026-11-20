import { describe, expect, it } from "vitest";
import { buildManualSyncExport, buildManualSyncPrompt, parseManualSyncPayload, resolveManualTimeline, ManualSyncError, type ManualImage } from "./manualSync";

const lines = [
  { start: 0, end: 3, text: "अपना बजट बनाओ" },
  { start: 3, end: 7, text: "क्रेडिट कार्ड सही इस्तेमाल करो" },
  { start: 7, end: 9, text: "आपातकाल के लिए पैसे बचाओ" },
  { start: 9, end: 12, text: "निवेश शुरू करो" },
];
const images: ManualImage[] = [
  { sequence: 1, scene: "Budget notebook", keywords: ["budget"] },
  { sequence: 2, scene: "Credit card", keywords: ["credit", "card"] },
  { sequence: 3, scene: "Emergency fund savings", keywords: ["emergency"] },
  { sequence: 4, scene: "Investing", keywords: ["investing"] },
];
const placement = (sequence: number, startLine: number, endLine = startLine) => ({ image_sequence_index: sequence, start_line_index: startLine, end_line_index: endLine, matched_audio_phrase: lines[startLine].text, scene_transition_reason: "This topic begins here." });

describe("manual sync export", () => {
  it("includes every image and narration line and the response schema", () => {
    const prompt = buildManualSyncPrompt({ mode: "ORDERED_PACING", allImages: images, lines });
    for (const image of images) expect(prompt).toContain(image.scene);
    for (const line of lines) expect(prompt).toContain(line.text);
    expect(prompt).toContain("TOTAL IMAGES: 4");
    expect(prompt).toContain("EVERY IMAGE IS USED EXACTLY ONCE");
    expect(prompt).toContain('"placements"');
    expect(prompt).toContain("ANCHOR LOCKING");
    expect(prompt).toContain("matched_audio_phrase");
  });

  it("scopes a batch call to only its image IDs", () => {
    const prompt = buildManualSyncPrompt({ mode: "SEMANTIC_WEIGHTED", allImages: images, lines, batchSequences: [2, 3] });
    expect(prompt).toContain("place ONLY these image IDs: 2, 3");
    expect(prompt).toContain("by MEANING");
  });

  it("builds a single ordered call covering every image exactly once", () => {
    const many = Array.from({ length: 50 }, (_, index) => ({ sequence: index + 1, scene: `scene ${index}`, keywords: [] }));
    const exportData = buildManualSyncExport({ projectId: 1, projectName: "Test", mode: "ORDERED_PACING", audioDurationMs: 12000, images: many, lines });
    expect(exportData.totalImages).toBe(50);
    expect(exportData.calls.length).toBe(1);
    expect(exportData.calls.flatMap(call => call.imageSequences)).toEqual(Array.from({ length: 50 }, (_, index) => index + 1));
    expect(exportData.narration).toHaveLength(4);
  });

  it("builds a single weighted call covering every image (no 24-image batching)", () => {
    const many = Array.from({ length: 75 }, (_, index) => ({ sequence: index + 1, scene: `scene ${index}`, keywords: [] }));
    const exportData = buildManualSyncExport({ projectId: 1, projectName: "Test", mode: "SEMANTIC_WEIGHTED", audioDurationMs: 12000, images: many, lines });
    expect(exportData.calls.length).toBe(1);
    expect(exportData.calls[0].imageSequences).toHaveLength(75);
    expect(exportData.calls[0].prompt).toContain("FULL-CATALOG SCAN");
    expect(exportData.calls[0].prompt).toContain("100% STORY COVERAGE");
    expect(exportData.calls[0].prompt).toContain("by MEANING");
  });

  it("repairs duplicate start lines on ordered upload when lines >= images", () => {
    const result = parseManualSyncPayload({ placements: [{ i: 1, line: 1 }, { i: 2, line: 1 }, { i: 3, line: 2 }] }, lines, "ORDERED_PACING");
    expect(result.map(p => p.startLine)).toEqual([0, 1, 2]);
  });
});

describe("manual sync upload parsing", () => {
  it("accepts a single merged placements object", () => {
    const result = parseManualSyncPayload({ placements: [placement(1, 0), placement(2, 1)] }, lines);
    expect(result.map(p => p.sequence)).toEqual([1, 2]);
  });

  it("accepts a bare placement array", () => {
    expect(parseManualSyncPayload([placement(1, 0), placement(2, 1)], lines).map(p => p.sequence)).toEqual([1, 2]);
  });

  it("merges per-call responses and deduplicates repeated images", () => {
    const payload = { calls: [{ callIndex: 0, response: { placements: [placement(1, 0), placement(2, 1)] } }, { callIndex: 1, response: { placements: [placement(2, 1), placement(3, 2)] } }] };
    expect(parseManualSyncPayload(payload, lines).map(p => p.sequence)).toEqual([1, 2, 3]);
  });

  it("merges an array of placement chunks", () => {
    expect(parseManualSyncPayload([{ placements: [placement(1, 0)] }, { placements: [placement(2, 1)] }], lines).map(p => p.sequence)).toEqual([1, 2]);
  });

  it("accepts alias field names and defaults the end line", () => {
    const result = parseManualSyncPayload({ placements: [{ i: 2, line: 1 }] }, lines);
    expect(result[0]).toMatchObject({ sequence: 2, startLine: 1, endLine: 1 });
  });

  it("skips invalid line indices and unknown shapes without throwing away valid entries", () => {
    expect(parseManualSyncPayload({ placements: [placement(1, 0), { image_sequence_index: 2, start_line_index: 99 }] }, lines).map(p => p.sequence)).toEqual([1]);
    expect(() => parseManualSyncPayload({ nothing: true }, lines)).toThrow(ManualSyncError);
  });
});

describe("manual timeline resolution", () => {
  const manual = (sequence: number, startLine: number) => ({ sequence, startLine, endLine: startLine, matchedAudioPhrase: lines[startLine].text, sceneTransitionReason: "manual" });

  it("builds a continuous ordered timeline from 0 to the audio duration", () => {
    const clips = resolveManualTimeline({ mode: "ORDERED_PACING", images, placements: [manual(1, 0), manual(2, 1), manual(3, 2), manual(4, 3)], lines, audioDurationMs: 12000 });
    expect(clips.map(clip => [clip.startMs, clip.endMs])).toEqual([[0, 3000], [3000, 7000], [7000, 9000], [9000, 12000]]);
  });

  it("sorts weighted placements by narration time", () => {
    const clips = resolveManualTimeline({ mode: "SEMANTIC_WEIGHTED", images, placements: [manual(4, 3), manual(2, 1), manual(1, 0), manual(3, 2)], lines, audioDurationMs: 12000 });
    expect(clips.map(clip => clip.sequence)).toEqual([1, 2, 3, 4]);
  });

  it("rejects ordered placements that move backward", () => {
    expect(() => resolveManualTimeline({ mode: "ORDERED_PACING", images, placements: [manual(1, 2), manual(2, 1)], lines, audioDurationMs: 12000 })).toThrow(/backward/);
  });

  it("splits two images sharing one line across that line", () => {
    const clips = resolveManualTimeline({ mode: "ORDERED_PACING", images: images.slice(0, 2), placements: [{ ...manual(1, 0) }, { ...manual(2, 0) }], lines: [lines[0]], audioDurationMs: 3000 });
    expect(clips.map(clip => [clip.startMs, clip.endMs])).toEqual([[0, 1500], [1500, 3000]]);
  });
});