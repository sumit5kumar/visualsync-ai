import { describe, expect, it } from "vitest";
import { buildBatchImageAnalysisPrompt, buildSingleImageAnalysisPrompt, normalizeImageAnalysisFields, IMAGE_ANALYSIS_FIELD_LEGEND } from "./imageAnalysisSchema";

describe("image analysis short-key normalization", () => {
  it("maps short keys to the seven canonical full-name fields", () => {
    const result = normalizeImageAnalysisFields({ m: "confused", se: "home study", su: "young man Rohan", r: "money disappearing", sD: "A man shrugs as coins fall.", ac: "shrugging", k: "WHERE DID ALL MY MONEY GO?" });
    expect(result).toEqual({ mood: "confused", setting: "home study", subject: "young man Rohan", relevance: "money disappearing", sceneDescription: "A man shrugs as coins fall.", action: "shrugging", keywords: "WHERE DID ALL MY MONEY GO?" });
  });

  it("accepts full-name fallbacks when the model does not abbreviate", () => {
    const result = normalizeImageAnalysisFields({ mood: "anxious", setting: "dim room", subject: "man", relevance: "safety", sceneDescription: "Man beside a safe.", action: "looking", keywords: "Wait with your glass safe" });
    expect(result.sceneDescription).toBe("Man beside a safe.");
    expect(result.keywords).toBe("Wait with your glass safe");
  });

  it("stays backward compatible with old-schema records (subjects, no action/keywords)", () => {
    const result = normalizeImageAnalysisFields({ sceneDescription: "Old scene.", subjects: "A man", setting: "room", mood: "calm", relevance: "context", provider: "gemini", model: "x" });
    expect(result.subject).toBe("A man");
    expect(result.sceneDescription).toBe("Old scene.");
    expect(result.action).toBe("");
    expect(result.keywords).toBe("");
    expect(result).not.toHaveProperty("provider");
    expect(result).not.toHaveProperty("subjects");
  });

  it("joins array keywords and trims whitespace", () => {
    const result = normalizeImageAnalysisFields({ k: ["  STEP 1 ", "Save first"], sD: "  Scene.  " });
    expect(result.keywords).toBe("STEP 1, Save first");
    expect(result.sceneDescription).toBe("Scene.");
  });

  it("defaults missing fields to empty strings", () => {
    const result = normalizeImageAnalysisFields({});
    expect(Object.keys(result).sort()).toEqual(["action", "keywords", "mood", "relevance", "sceneDescription", "setting", "subject"]);
    expect(Object.values(result).every(value => value === "")).toBe(true);
  });
});

describe("image analysis prompts", () => {
  it("batch prompt carries the legend, all seven short keys and the image count", () => {
    const prompt = buildBatchImageAnalysisPrompt(12);
    expect(prompt).toContain(IMAGE_ANALYSIS_FIELD_LEGEND);
    expect(prompt).toContain("Analyze 12 images");
    for (const key of ["m (mood)", "se (setting)", "su (subject)", "sD (sceneDescription)", "ac (action)", "k (keywords)", "r (relevance)"]) expect(prompt).toContain(key);
    expect(prompt).toContain("Do NOT repeat the same information across fields");
    expect(prompt).toContain('"images"');
  });

  it("single-image prompt asks for one object with the short keys", () => {
    const prompt = buildSingleImageAnalysisPrompt();
    expect(prompt).toContain(IMAGE_ANALYSIS_FIELD_LEGEND);
    expect(prompt).toContain("single JSON object");
    expect(prompt).toContain("k (keywords)");
  });
});