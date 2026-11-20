// Lean image-analysis schema. The vision model answers with short keys to save
// output tokens (so more images fit per call); the app maps them back to full
// names for storage. Only these content fields are kept — provider/model/key/id
// metadata is added by the app for its own use and stripped from AI-facing data.

export const IMAGE_ANALYSIS_FIELD_LEGEND = "Abbreviations used: m=mood, se=setting, su=subject, r=relevance, sD=sceneDescription, ac=action, k=keywords (the exact text written on the image).";

const FIELD_RULES = [
  "- m (mood): the emotional tone, 1-3 words.",
  "- se (setting): the place/environment, a short phrase.",
  "- su (subject): the main person/object/character, a short phrase (include any name shown).",
  "- sD (sceneDescription): 1-2 concise sentences describing the overall visual scene and the specific objects, numbers or labels visible.",
  "- ac (action): what the subject is doing, a short phrase.",
  "- k (keywords): the EXACT text written on the image (captions, labels, numbers, signs, titles), copied verbatim. Use an empty string if there is no text.",
  "- r (relevance): why this image fits the story/narration, a short phrase.",
].join("\n");

const CONCISE_RULES = "Be concise to save tokens. Do NOT repeat the same information across fields: on-screen text goes only in k, the action only in ac. Capture specific visible content (names, numbers, labels, objects) precisely, because these descriptions are matched to spoken narration.";

export function buildBatchImageAnalysisPrompt(count: number): string {
  return [
    `Analyze ${count} images for a narration-driven video.`,
    IMAGE_ANALYSIS_FIELD_LEGEND,
    `Return ONLY a JSON object {"images":[...]} containing exactly one object per image, in the SAME order as the images were provided. Each object uses ONLY these short keys:`,
    FIELD_RULES,
    CONCISE_RULES,
    "Do not skip, merge, or reorder any image. Every image must produce exactly one object.",
    'Example: {"images":[{"m":"confused","se":"home study","su":"young man Rohan","sD":"A man at a desk shrugs as coins fall from a glowing wallet on his chest.","ac":"shrugging with raised hands","k":"WHERE DID ALL MY MONEY GO?","r":"money disappearing despite a rising salary"}]}',
  ].join("\n");
}

export function buildSingleImageAnalysisPrompt(): string {
  return [
    "Analyze this one image for a narration-driven video.",
    IMAGE_ANALYSIS_FIELD_LEGEND,
    "Return ONLY a single JSON object using ONLY these short keys:",
    FIELD_RULES,
    CONCISE_RULES,
    'Example: {"m":"confused","se":"home study","su":"young man Rohan","sD":"A man at a desk shrugs as coins fall from a glowing wallet on his chest.","ac":"shrugging with raised hands","k":"WHERE DID ALL MY MONEY GO?","r":"money disappearing despite a rising salary"}',
  ].join("\n");
}

function asText(value: unknown): string {
  if (Array.isArray(value)) return value.map(item => String(item ?? "").trim()).filter(Boolean).join(", ");
  if (value && typeof value === "object") return JSON.stringify(value);
  return String(value ?? "").trim();
}

/** Maps the model's short keys (or full-name fallbacks) to the seven canonical
 * content fields. Accepts old-schema records too (subjects, no action/keywords). */
export function normalizeImageAnalysisFields(record: Record<string, unknown>): Record<string, unknown> {
  const get = (...keys: string[]): unknown => {
    for (const key of keys) {
      const value = record[key];
      if (value !== undefined && value !== null && asText(value) !== "") return value;
    }
    return "";
  };
  return {
    mood: asText(get("m", "mood")),
    setting: asText(get("se", "setting")),
    subject: asText(get("su", "subject", "subjects")),
    relevance: asText(get("r", "relevance")),
    sceneDescription: asText(get("sD", "sceneDescription")),
    action: asText(get("ac", "action")),
    keywords: asText(get("k", "keywords", "keyword", "onScreenText", "text")),
  };
}