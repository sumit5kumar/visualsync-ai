import type { Express } from "express";
import { completeDeepgramAsyncJob } from "./projectProcessor";

// Deepgram posts the full transcript here when async processing finishes. The
// per-job token (minted at submit time and stored in workState) authorizes the
// call; the global express.json parser already decoded the payload body.
export function registerDeepgramCallbackRoute(app: Express) {
  app.post("/api/deepgram/callback", async (req, res) => {
    const projectId = Number(req.query.project);
    const token = String(req.query.token ?? "");
    if (!Number.isInteger(projectId) || projectId <= 0 || !token) {
      res.status(400).json({ error: "Invalid callback." });
      return;
    }
    try {
      const outcome = await completeDeepgramAsyncJob(projectId, token, req.body);
      if (outcome === "ok") { res.status(200).json({ ok: true }); return; }
      if (outcome === "forbidden") { res.status(403).json({ error: "Invalid callback token." }); return; }
      if (outcome === "empty") { res.status(422).json({ error: "Callback carried no transcript." }); return; }
      res.status(404).json({ error: "Unknown callback project." });
    } catch (error) {
      console.error("[Deepgram callback] processing failed:", error);
      res.status(500).json({ error: "Callback processing failed." });
    }
  });
}