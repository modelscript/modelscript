// SPDX-License-Identifier: AGPL-3.0-or-later

import express, { type NextFunction, type Request, type Response, Router } from "express";
import type { LibraryDatabase } from "../database.js";
import { resolveRequestUserId } from "../services/hpc/quota-guard.js";
import {
  getActiveOfacSnapshot,
  type OfacScreeningInput,
  type OfacScreeningResult,
  OfacScreeningService,
  syncOfacFromTreasury,
} from "../services/ofac/index.js";

/**
 * Reusable checkpoint helper for onboarding (registration/org creation) and
 * transaction flows (wallet top-up/payouts).
 * Screens against the active offline OFAC snapshot + embargo config and persists an audit record.
 */
export function runOfacCheckpoint(database: LibraryDatabase, input: OfacScreeningInput): OfacScreeningResult | null {
  if (!database.isOpen()) return null;
  const screener = new OfacScreeningService(database.getRawSqliteDb());
  return screener.screen(input);
}

/**
 * Express middleware hook for onboarding / transaction routes.
 * Blocks `decision === "match"` with HTTP 403 and attaches `req.ofacScreening` for `"review"` / `"clear"`.
 */
export function enforceOfacCheckpoint(
  databaseGetter: () => LibraryDatabase | undefined,
  checkpoint: string,
  extractInput: (req: Request) => OfacScreeningInput,
) {
  return (req: Request, res: Response, next: NextFunction): void => {
    const db = databaseGetter();
    if (!db || !db.isOpen()) {
      next();
      return;
    }
    const actorUserId = resolveRequestUserId(req, db) ?? null;
    const input = extractInput(req);
    const result = runOfacCheckpoint(db, {
      ...input,
      checkpoint,
      actorUserId,
    });
    if (result && result.decision === "match") {
      res.status(403).json({
        error: "Request blocked by offline OFAC sanctions compliance screening.",
        decision: result.decision,
        snapshotId: result.snapshotId,
        reasons: result.reasons,
      });
      return;
    }
    (req as Request & { ofacScreening?: OfacScreeningResult | null }).ofacScreening = result;
    next();
  };
}

export function ofacComplianceRouter(database: LibraryDatabase): Router {
  const router = Router();

  function requireAdminOrInternal(req: Request, res: Response): number | null {
    const userId = resolveRequestUserId(req, database);
    if (!userId) {
      res.status(401).json({ error: "Unauthorized" });
      return null;
    }
    const user = database.getUserById(userId);
    if (!user || user.account_type !== "admin") {
      res.status(403).json({ error: "Admin privileges required for OFAC compliance operations" });
      return null;
    }
    return userId;
  }

  /**
   * GET /api/v1/compliance/ofac/status
   * Returns active OFAC snapshot metadata (snapshot_id, SHA-256 hashes, entity_count, fetched_at).
   */
  router.get("/compliance/ofac/status", (req: Request, res: Response) => {
    if (!requireAdminOrInternal(req, res)) return;
    const active = getActiveOfacSnapshot(database.getRawSqliteDb());
    res.json({
      activeSnapshot: active
        ? {
            snapshotId: active.snapshot_id,
            sdnSha256: active.sdn_sha256,
            consSha256: active.cons_sha256,
            entityCount: active.entity_count,
            fetchedAt: active.fetched_at,
            status: active.status,
          }
        : null,
    });
  });

  /**
   * POST /api/v1/compliance/ofac/screen
   * Screen an individual, entity, vessel, aircraft, identifier, or jurisdiction offline.
   */
  router.post("/compliance/ofac/screen", express.json(), (req: Request, res: Response) => {
    const actorUserId = requireAdminOrInternal(req, res);
    if (!actorUserId) return;
    const body = (req.body ?? {}) as Record<string, unknown>;
    const screener = new OfacScreeningService(database.getRawSqliteDb());
    const result = screener.screen({
      name: typeof body["name"] === "string" ? body["name"] : null,
      entityType:
        body["entityType"] === "individual" ||
        body["entityType"] === "entity" ||
        body["entityType"] === "vessel" ||
        body["entityType"] === "aircraft"
          ? body["entityType"]
          : "unknown",
      dob: typeof body["dob"] === "string" || typeof body["dob"] === "number" ? body["dob"] : null,
      birthYear: typeof body["birthYear"] === "number" ? body["birthYear"] : null,
      nationality: typeof body["nationality"] === "string" ? body["nationality"] : null,
      country: typeof body["country"] === "string" ? body["country"] : null,
      billingCountry: typeof body["billingCountry"] === "string" ? body["billingCountry"] : null,
      locationCountry: typeof body["locationCountry"] === "string" ? body["locationCountry"] : null,
      region: typeof body["region"] === "string" ? body["region"] : null,
      addresses: Array.isArray(body["addresses"]) ? body["addresses"].map(String) : null,
      identifiers: Array.isArray(body["identifiers"])
        ? (body["identifiers"] as Array<{ type?: string; value: string }>)
        : null,
      checkpoint: typeof body["checkpoint"] === "string" ? body["checkpoint"] : "api_screen",
      actorUserId,
    });
    res.json(result);
  });

  /**
   * POST /api/v1/compliance/ofac/sync
   * Trigger an offline OFAC snapshot refresh from Treasury Sanctions List Service.
   */
  router.post("/compliance/ofac/sync", async (req: Request, res: Response) => {
    if (!requireAdminOrInternal(req, res)) return;
    try {
      const result = await syncOfacFromTreasury(database.getRawSqliteDb(), { throwOnError: true });
      res.json(result);
    } catch (err) {
      res.status(502).json({ error: `OFAC sync failed: ${(err as Error).message}` });
    }
  });

  return router;
}
