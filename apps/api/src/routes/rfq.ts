// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Smart RFQ & CM Portal REST API Routes.
 *
 * Provides endpoints for:
 *   - Generating and retrieving Smart RFQ packages
 *   - Filing and resolving spatial pin-annotated Engineering Queries (EQs)
 */

import { Router, type Request, type Response } from "express";
import type { LibraryDatabase } from "../database.js";
import { requireAuth } from "../middleware/auth-middleware.js";
import { RfqBundleGenerator, type SmartRfqBundle } from "../services/rfq/rfq-bundle-generator.js";
import {
  defaultEngineeringQueryService,
  type EngineeringQueryService,
} from "../services/spaces/engineering-query-service.js";
import { publicErrorMessage } from "../util/http-error.js";

const MAX_SPACE_BUNDLES = 500;
// Bounded cache of latest RFQ bundles by spaceId
const spaceBundles = new Map<string, SmartRfqBundle>();

function storeSpaceBundle(spaceId: string, bundle: SmartRfqBundle): void {
  if (spaceBundles.has(spaceId)) {
    spaceBundles.delete(spaceId);
  } else if (spaceBundles.size >= MAX_SPACE_BUNDLES) {
    const oldestKey = spaceBundles.keys().next().value;
    if (oldestKey !== undefined) {
      spaceBundles.delete(oldestKey);
    }
  }
  spaceBundles.set(spaceId, bundle);
}

function isLibraryDatabase(val: unknown): val is LibraryDatabase {
  return Boolean(val && typeof val === "object" && "canUserViewSpace" in val && "canUserWriteSpace" in val);
}

function ensureSpaceAccess(
  req: Request,
  res: Response,
  database: LibraryDatabase | undefined,
  spaceId: string,
  mode: "read" | "write",
): boolean {
  if (!database) return true;
  const space = database.getSpaceById(spaceId);
  if (!space) {
    res.status(404).json({ error: `Space '${spaceId}' not found.` });
    return false;
  }
  const userId = req.user?.id;
  const isAdmin = req.user?.role === "admin" || req.user?.accountType === "admin";
  const allowed =
    mode === "write"
      ? database.canUserWriteSpace(space, userId, isAdmin)
      : database.canUserViewSpace(space, userId, isAdmin);
  if (!allowed) {
    res.status(403).json({
      error: mode === "write" ? "Forbidden: write access to space required" : "Forbidden: access denied to space",
    });
    return false;
  }
  return true;
}

export function rfqRouter(
  databaseOrEqService?: LibraryDatabase | EngineeringQueryService,
  eqService?: EngineeringQueryService,
): Router {
  const router = Router();
  const database = isLibraryDatabase(databaseOrEqService) ? databaseOrEqService : undefined;
  const eqs =
    eqService ??
    (!isLibraryDatabase(databaseOrEqService) && databaseOrEqService
      ? databaseOrEqService
      : defaultEngineeringQueryService);

  /**
   * POST /api/v1/spaces/:id/rfq
   * Generates a Smart RFQ package for a space.
   */
  router.post("/:id/rfq", requireAuth, async (req: Request, res: Response) => {
    try {
      const spaceId = String(req.params["id"]);
      if (!ensureSpaceAccess(req, res, database, spaceId, "write")) return;

      const { projectName, revision, oemName, oemContact, layout, bomComponents, targetQuantity, fabricationSpecs } =
        req.body as Partial<Parameters<typeof RfqBundleGenerator.generateBundle>[0]>;

      if (!layout || !bomComponents) {
        res.status(400).json({ error: "Missing required 'layout' or 'bomComponents' in payload." });
        return;
      }

      const bundle = await RfqBundleGenerator.generateBundle({
        projectName: projectName ?? `Space_${spaceId}`,
        revision: revision ?? "1.0.0",
        oemName: oemName ?? "ModelScript Space Member",
        oemContact: oemContact ?? "oem@modelscript.org",
        layout,
        bomComponents,
        targetQuantity: targetQuantity ?? 1000,
        fabricationSpecs,
      });

      storeSpaceBundle(spaceId, bundle);

      res.json({
        success: true,
        spaceId,
        manifest: bundle.manifest,
        totalFilesGenerated: bundle.files.size,
        tarSizeBytes: bundle.tarArchive.length,
      });
    } catch (err) {
      res.status(500).json({ error: publicErrorMessage(err, "Failed to generate RFQ bundle") });
    }
  });

  /**
   * GET /api/v1/spaces/:id/rfq/latest
   * Returns manifest and download link for latest RFQ package.
   */
  router.get("/:id/rfq/latest", requireAuth, (req: Request, res: Response) => {
    const spaceId = String(req.params["id"]);
    if (!ensureSpaceAccess(req, res, database, spaceId, "read")) return;

    const bundle = spaceBundles.get(spaceId);
    if (!bundle) {
      res.status(404).json({ error: `No RFQ bundle found for Space ${spaceId}` });
      return;
    }
    res.json({
      manifest: bundle.manifest,
      files: Array.from(bundle.files.keys()),
      tarSizeBytes: bundle.tarArchive.length,
    });
  });

  /**
   * GET /api/v1/spaces/:id/rfq/download
   * Streams the uncompressed USTAR archive.
   */
  router.get("/:id/rfq/download", requireAuth, (req: Request, res: Response) => {
    const spaceId = String(req.params["id"]);
    if (!ensureSpaceAccess(req, res, database, spaceId, "read")) return;

    const bundle = spaceBundles.get(spaceId);
    if (!bundle) {
      res.status(404).json({ error: `No RFQ bundle found for Space ${spaceId}` });
      return;
    }

    const safeProject = String(bundle.manifest.project ?? "rfq").replace(/[^A-Za-z0-9._-]/g, "_");
    const safeRevision = String(bundle.manifest.revision ?? "1.0.0").replace(/[^A-Za-z0-9._-]/g, "_");
    res.setHeader("Content-Type", "application/x-tar");
    res.setHeader("Content-Disposition", `attachment; filename="${safeProject}_${safeRevision}_rfq.tar"`);
    res.send(Buffer.from(bundle.tarArchive));
  });

  /**
   * POST /api/v1/spaces/:id/eq
   * Files a spatial pin-annotated Engineering Query (EQ).
   */
  router.post("/:id/eq", requireAuth, (req: Request, res: Response) => {
    try {
      const spaceId = String(req.params["id"]);
      if (!ensureSpaceAccess(req, res, database, spaceId, "write")) return;

      const { revision, boardCoordinates, layer, refDes, net, title, description, severity, authorName, authorOrg } =
        req.body as Partial<Parameters<typeof eqs.createEQ>[0]>;

      if (!revision || !boardCoordinates || !layer || !title || !description) {
        res.status(400).json({ error: "Missing required fields for Engineering Query." });
        return;
      }

      const derivedAuthorId = req.user?.id !== undefined ? String(req.user.id) : "user-cm-1";
      const derivedAuthorName = req.user?.username ?? authorName ?? "CM Manufacturing Engineer";

      const eq = eqs.createEQ({
        spaceId,
        revision,
        boardCoordinates,
        layer,
        refDes,
        net,
        title,
        description,
        severity,
        authorId: derivedAuthorId,
        authorName: derivedAuthorName,
        authorOrg: authorOrg ?? "EMS Partner",
      });

      res.status(201).json(eq);
    } catch (err) {
      res.status(500).json({ error: publicErrorMessage(err, "Failed to file EQ") });
    }
  });

  /**
   * GET /api/v1/spaces/:id/eq
   * Lists all EQs filed for this space.
   */
  router.get("/:id/eq", requireAuth, (req: Request, res: Response) => {
    const spaceId = String(req.params["id"]);
    if (!ensureSpaceAccess(req, res, database, spaceId, "read")) return;

    const revision = typeof req.query["revision"] === "string" ? req.query["revision"] : undefined;
    const list = eqs.listEQsForSpace(spaceId, revision);
    res.json({ spaceId, totalQueries: list.length, queries: list });
  });

  /**
   * PATCH /api/v1/spaces/:id/eq/:eqId
   * Resolves an EQ (approves deviation, requests ECO, or clarifies).
   */
  router.patch("/:id/eq/:eqId", requireAuth, (req: Request, res: Response) => {
    try {
      const spaceId = String(req.params["id"]);
      if (!ensureSpaceAccess(req, res, database, spaceId, "write")) return;

      const eqId = String(req.params["eqId"]);
      const { status, resolutionNotes, resolvedByName } = req.body as Partial<Parameters<typeof eqs.resolveEQ>[1]>;

      if (!status || !resolutionNotes) {
        res.status(400).json({ error: "Missing 'status' or 'resolutionNotes'." });
        return;
      }

      const existingEq = typeof eqs.getEQ === "function" ? eqs.getEQ(eqId) : null;
      if (existingEq && existingEq.spaceId !== spaceId) {
        res.status(404).json({ error: `EQ '${eqId}' not found in Space '${spaceId}'.` });
        return;
      }

      const derivedResolvedById = req.user?.id !== undefined ? String(req.user.id) : "user-oem-lead";
      const derivedResolvedByName = req.user?.username ?? resolvedByName ?? "Lead Hardware Engineer";

      const updated = eqs.resolveEQ(eqId, {
        status,
        resolutionNotes,
        resolvedById: derivedResolvedById,
        resolvedByName: derivedResolvedByName,
      });

      if (!updated) {
        res.status(404).json({ error: `EQ '${eqId}' not found.` });
        return;
      }

      res.json(updated);
    } catch (err) {
      res.status(500).json({ error: publicErrorMessage(err, "Failed to resolve EQ") });
    }
  });

  return router;
}
