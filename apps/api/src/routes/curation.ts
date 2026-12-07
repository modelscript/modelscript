// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Curation Refinery Router (`/clusters`).
 *
 * Exposes human/curator review workflows over privacy-gated (`public` + `allow_training_opt_in = 1`)
 * chatbox interaction trace clusters: sweep triggering, cluster inspection, publishing to
 * canonical Branched Q&A (`qa_threads`), merging into existing Q&A, dismissal, and RLVR task drafting.
 */

import type { Request, Response, Router } from "express";
import { Router as createRouter } from "express";
import type { LibraryDatabase } from "../database.js";
import { requireAuth } from "../middleware/auth-middleware.js";
import type { ClusterCurationStatus, QaBranchOutcome } from "../services/encyclopedia-types.js";
import {
  CurationConflictError,
  CurationNotFoundError,
  dismissChatCluster,
  getChatClusterDetail,
  listChatClusters,
  mergeClusterIntoQa,
  promoteClusterToRlvrDraft,
  publishClusterToQa,
  runChatTraceClusteringSweep,
  type PublishClusterPayload,
} from "../services/qa-cluster-refinery.js";
import { publicErrorMessage } from "../util/http-error.js";

const VALID_CLUSTER_STATUSES = new Set<ClusterCurationStatus>([
  "pending",
  "in_review",
  "published",
  "merged",
  "dismissed",
]);

const VALID_SORT_OPTIONS = new Set(["episodes", "abandon_rate", "recent"]);

function handleCurationError(res: Response, err: unknown, fallback: string): Response {
  if (err instanceof CurationNotFoundError) {
    return res.status(404).json({ error: err.message });
  }
  if (err instanceof CurationConflictError) {
    return res.status(409).json({ error: err.message });
  }
  return res.status(500).json({ error: publicErrorMessage(err, fallback) });
}

export function curationRouter(database: LibraryDatabase): Router {
  const router = createRouter();

  router.get("/clusters", (req: Request, res: Response) => {
    try {
      const rawStatus = typeof req.query["status"] === "string" ? req.query["status"].trim() : undefined;
      if (rawStatus && !VALID_CLUSTER_STATUSES.has(rawStatus as ClusterCurationStatus)) {
        return res.status(400).json({ error: `Invalid cluster status '${rawStatus}'.` });
      }
      const rawSort = typeof req.query["sort"] === "string" ? req.query["sort"].trim() : "episodes";
      if (!VALID_SORT_OPTIONS.has(rawSort)) {
        return res.status(400).json({ error: `Invalid sort '${rawSort}'.` });
      }
      const dialect =
        typeof req.query["dialect"] === "string" && req.query["dialect"].trim()
          ? req.query["dialect"].trim()
          : undefined;

      const parsedLimit = typeof req.query["limit"] === "string" ? Number(req.query["limit"]) : 50;
      const parsedOffset = typeof req.query["offset"] === "string" ? Number(req.query["offset"]) : 0;

      const result = listChatClusters(database, {
        status: rawStatus as ClusterCurationStatus | undefined,
        dialect,
        sort: rawSort as "episodes" | "abandon_rate" | "recent",
        limit: Number.isFinite(parsedLimit) ? parsedLimit : 50,
        offset: Number.isFinite(parsedOffset) ? parsedOffset : 0,
      });
      return res.json(result);
    } catch (err) {
      return handleCurationError(res, err, "Failed to list chat episode clusters");
    }
  });

  router.post("/clusters/run", requireAuth, (req: Request, res: Response) => {
    try {
      const body = (req.body ?? {}) as { limit?: unknown; similarityThreshold?: unknown };
      const limit = typeof body.limit === "number" && Number.isFinite(body.limit) ? body.limit : undefined;
      const similarityThreshold =
        typeof body.similarityThreshold === "number" &&
        Number.isFinite(body.similarityThreshold) &&
        body.similarityThreshold >= 0 &&
        body.similarityThreshold <= 1
          ? body.similarityThreshold
          : undefined;

      const result = runChatTraceClusteringSweep(database, {
        ...(limit !== undefined ? { limit } : {}),
        ...(similarityThreshold !== undefined ? { similarityThreshold } : {}),
      });
      return res.json(result);
    } catch (err) {
      return handleCurationError(res, err, "Failed to run chat trace clustering sweep");
    }
  });

  router.get("/clusters/:id", (req: Request, res: Response) => {
    try {
      const id = String(req.params["id"] ?? "").trim();
      if (!id) {
        return res.status(400).json({ error: "Cluster id is required." });
      }
      const detail = getChatClusterDetail(database, id);
      if (!detail) {
        return res.status(404).json({ error: `Cluster '${id}' not found.` });
      }
      return res.json(detail);
    } catch (err) {
      return handleCurationError(res, err, "Failed to load cluster details");
    }
  });

  router.post("/clusters/:id/publish", requireAuth, (req: Request, res: Response) => {
    try {
      const id = String(req.params["id"] ?? "").trim();
      if (!id) {
        return res.status(400).json({ error: "Cluster id is required." });
      }
      const raw = (req.body ?? {}) as Record<string, unknown>;
      const payload: PublishClusterPayload = {};
      if (typeof raw["title"] === "string") payload.title = raw["title"];
      if (typeof raw["bodyMd"] === "string") payload.bodyMd = raw["bodyMd"];
      if (typeof raw["mreCode"] === "string" || raw["mreCode"] === null) {
        payload.mreCode = raw["mreCode"];
      }
      if (typeof raw["answerMd"] === "string") payload.answerMd = raw["answerMd"];
      if (typeof raw["codePatch"] === "string" || raw["codePatch"] === null) {
        payload.codePatch = raw["codePatch"];
      }
      if (typeof raw["wikiSlug"] === "string" || raw["wikiSlug"] === null) {
        payload.wikiSlug = raw["wikiSlug"];
      }
      if (typeof raw["domain"] === "string") payload.domain = raw["domain"];
      if (Array.isArray(raw["tags"])) {
        payload.tags = raw["tags"].filter((t): t is string => typeof t === "string");
      }
      if (Array.isArray(raw["branches"])) {
        payload.branches = raw["branches"]
          .filter((b): b is Record<string, unknown> => Boolean(b && typeof b === "object"))
          .map((b) => ({
            branchTitle: typeof b["branchTitle"] === "string" ? b["branchTitle"] : "Branch",
            questionDeltaMd: typeof b["questionDeltaMd"] === "string" ? b["questionDeltaMd"] : "",
            answerMd: typeof b["answerMd"] === "string" ? b["answerMd"] : "",
            codePatch: typeof b["codePatch"] === "string" || b["codePatch"] === null ? b["codePatch"] : null,
            outcome:
              b["outcome"] === "verified_solution" || b["outcome"] === "pitfall_negative" || b["outcome"] === "open"
                ? (b["outcome"] as QaBranchOutcome)
                : "open",
          }));
      }

      const result = publishClusterToQa(database, id, payload, req.user?.id ?? null);
      return res.status(201).json(result);
    } catch (err) {
      return handleCurationError(res, err, "Failed to publish cluster to Q&A");
    }
  });

  router.post("/clusters/:id/merge", requireAuth, (req: Request, res: Response) => {
    try {
      const id = String(req.params["id"] ?? "").trim();
      if (!id) {
        return res.status(400).json({ error: "Cluster id is required." });
      }
      const targetQaId =
        typeof (req.body as { targetQaId?: unknown })?.targetQaId === "string"
          ? String((req.body as { targetQaId: string }).targetQaId).trim()
          : "";
      if (!targetQaId) {
        return res.status(400).json({ error: "targetQaId is required." });
      }
      const result = mergeClusterIntoQa(database, id, targetQaId);
      return res.json(result);
    } catch (err) {
      return handleCurationError(res, err, "Failed to merge cluster into Q&A");
    }
  });

  router.post("/clusters/:id/dismiss", requireAuth, (req: Request, res: Response) => {
    try {
      const id = String(req.params["id"] ?? "").trim();
      if (!id) {
        return res.status(400).json({ error: "Cluster id is required." });
      }
      const cluster = dismissChatCluster(database, id);
      return res.json({ success: true, cluster });
    } catch (err) {
      return handleCurationError(res, err, "Failed to dismiss cluster");
    }
  });

  router.post("/clusters/:id/promote-rlvr", requireAuth, (req: Request, res: Response) => {
    try {
      const id = String(req.params["id"] ?? "").trim();
      if (!id) {
        return res.status(400).json({ error: "Cluster id is required." });
      }
      const result = promoteClusterToRlvrDraft(database, id);
      return res.json(result);
    } catch (err) {
      return handleCurationError(res, err, "Failed to promote cluster to RLVR draft");
    }
  });

  return router;
}
