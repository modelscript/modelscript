// SPDX-License-Identifier: AGPL-3.0-or-later

import { Router as createRouter, type Request, type Response, type Router } from "express";
import fs from "node:fs";
import path from "node:path";
import type { LibraryDatabase } from "../database.js";
import { publicErrorMessage } from "../util/http-error.js";
import {
  auditPublicDbClean,
  isPublicDbModeEnabled,
  resolvePublicDbIntervalHours,
  resolvePublicDbRetentionCount,
} from "../util/public-db-mode.js";

function normalizeCdnBaseUrl(): string | null {
  const raw = process.env["MSX_PUBLIC_DB_CDN_BASE_URL"]?.trim();
  if (!raw) return null;
  return raw.replace(/\/+$/, "");
}

export function publicDbRouter(database: LibraryDatabase): Router {
  const router = createRouter();

  /**
   * GET /api/v1/public-db/status
   */
  router.get("/status", (_req: Request, res: Response): void => {
    try {
      const enabled = isPublicDbModeEnabled();
      const snapshots = enabled ? database.listPublicDbSnapshots() : [];
      const report = auditPublicDbClean(database.db);
      res.json({
        enabled,
        retentionDays: resolvePublicDbRetentionCount(),
        intervalHours: resolvePublicDbIntervalHours(),
        latestSnapshot: snapshots[0] ?? null,
        snapshotCount: snapshots.length,
        schemaGuard: {
          passed: report.ok,
          checkedAt: report.checkedAt,
          violationCount: report.violations.length,
        },
        cdnBaseUrl: normalizeCdnBaseUrl(),
      });
    } catch (err: unknown) {
      res.status(500).json({ error: publicErrorMessage(err, "Failed to inspect public database status") });
    }
  });

  /**
   * GET /api/v1/public-db/snapshots
   */
  router.get("/snapshots", (_req: Request, res: Response): void => {
    if (!isPublicDbModeEnabled()) {
      res.status(404).json({ error: "Public-Database Mode is not enabled on this instance." });
      return;
    }
    try {
      const cdnBase = normalizeCdnBaseUrl();
      const snapshots = database.listPublicDbSnapshots().map((snap) => ({
        ...snap,
        downloadUrl: cdnBase ? `${cdnBase}/${snap.fileName}` : `/api/v1/public-db/snapshots/${snap.fileName}`,
        sha256Url: cdnBase
          ? `${cdnBase}/${snap.fileName}.sha256`
          : `/api/v1/public-db/snapshots/${snap.fileName}.sha256`,
      }));
      res.json({ snapshots });
    } catch (err: unknown) {
      res.status(500).json({ error: publicErrorMessage(err, "Failed to list public database snapshots") });
    }
  });

  /**
   * GET /api/v1/public-db/latest.db.gz
   */
  router.get("/latest.db.gz", (_req: Request, res: Response): void => {
    if (!isPublicDbModeEnabled()) {
      res.status(404).json({ error: "Public-Database Mode is not enabled on this instance." });
      return;
    }
    try {
      const snapshots = database.listPublicDbSnapshots();
      const latest = snapshots[0];
      if (!latest) {
        res.status(404).json({ error: "No public database snapshot is available yet." });
        return;
      }
      const cdnBase = normalizeCdnBaseUrl();
      if (cdnBase) {
        res.redirect(302, `${cdnBase}/${latest.fileName}`);
        return;
      }
      const filePath = database.resolvePublicDbSnapshotPath(latest.fileName);
      if (!filePath) {
        res.status(404).json({ error: "Latest public database snapshot file could not be located." });
        return;
      }
      res.setHeader("Content-Type", "application/gzip");
      res.setHeader("Content-Disposition", `attachment; filename="${latest.fileName}"`);
      res.setHeader("X-Content-Sha256", latest.sha256);
      res.setHeader("Cache-Control", "public, max-age=300");
      fs.createReadStream(filePath).pipe(res);
    } catch (err: unknown) {
      res.status(500).json({ error: publicErrorMessage(err, "Failed to download latest public database snapshot") });
    }
  });

  /**
   * GET /api/v1/public-db/latest.db.gz.sha256
   */
  router.get("/latest.db.gz.sha256", (_req: Request, res: Response): void => {
    if (!isPublicDbModeEnabled()) {
      res.status(404).json({ error: "Public-Database Mode is not enabled on this instance." });
      return;
    }
    try {
      const snapshots = database.listPublicDbSnapshots();
      const latest = snapshots[0];
      if (!latest) {
        res.status(404).json({ error: "No public database snapshot is available yet." });
        return;
      }
      res.setHeader("Content-Type", "text/plain; charset=utf-8");
      res.setHeader("Cache-Control", "public, max-age=300");
      res.status(200).send(`${latest.sha256}  ${latest.fileName}\n`);
    } catch (err: unknown) {
      res.status(500).json({ error: publicErrorMessage(err, "Failed to read latest public database checksum") });
    }
  });

  /**
   * GET /api/v1/public-db/snapshots/:fileName
   */
  router.get("/snapshots/:fileName", (req: Request, res: Response): void => {
    if (!isPublicDbModeEnabled()) {
      res.status(404).json({ error: "Public-Database Mode is not enabled on this instance." });
      return;
    }
    const rawFileName = typeof req.params["fileName"] === "string" ? req.params["fileName"] : "";
    const filePath = database.resolvePublicDbSnapshotPath(rawFileName);
    if (!filePath) {
      res.status(404).json({ error: "Public database snapshot not found." });
      return;
    }
    const baseName = path.basename(filePath);
    const isChecksum = baseName.endsWith(".sha256");
    res.setHeader("Content-Type", isChecksum ? "text/plain; charset=utf-8" : "application/gzip");
    res.setHeader("Content-Disposition", `attachment; filename="${baseName}"`);
    res.setHeader("Cache-Control", "public, max-age=3600");
    fs.createReadStream(filePath).pipe(res);
  });

  return router;
}
