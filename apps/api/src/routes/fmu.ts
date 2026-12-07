// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * FMU management REST routes.
 *
 * Provides endpoints for uploading, listing, inspecting, and deleting
 * FMU archives. Uploaded FMUs are stored on disk and their
 * modelDescription.xml is automatically parsed for metadata extraction.
 */

import type { FmiScalarVariable, StoredFmu } from "@modelscript/exchange/cosim";
import { FmuStorage } from "@modelscript/exchange/cosim";
import express from "express";
import fs from "node:fs";
import path from "node:path";
import { requireAuth } from "../middleware/auth-middleware.js";
import { publishRateLimiter } from "../middleware/rate-limiter.js";
import { registerTypedRoute } from "../middleware/typed-route.js";

const DEFAULT_FMU_STORAGE_DIR = process.env["FMU_STORAGE_DIR"] || path.resolve(process.cwd(), "data", "fmus");

export const defaultFmuStorage = new FmuStorage(DEFAULT_FMU_STORAGE_DIR);

function isAdminUser(user: express.Request["user"] | undefined): boolean {
  return Boolean(user && (user.role === "admin" || user.accountType === "admin" || user.account_type === "admin"));
}

/**
 * Create FMU management router.
 *
 * @param storage Optional pre-configured FmuStorage instance
 */
export function fmuRouter(storage?: FmuStorage): express.Router {
  const router = express.Router();
  router.use(requireAuth);

  const fmuStorage = storage ?? defaultFmuStorage;
  const fmuOwners = new Map<string, number>();

  function getFmuStorageDir(): string {
    const internalDir = (fmuStorage as unknown as { storageDir?: string }).storageDir;
    return internalDir || DEFAULT_FMU_STORAGE_DIR;
  }

  function persistFmuOwnerId(fmuId: string, ownerId: number): void {
    fmuOwners.set(fmuId, ownerId);
    const baseDir = path.resolve(getFmuStorageDir());
    const metaPath = path.resolve(baseDir, path.basename(fmuId), "metadata.json");
    if (metaPath.startsWith(baseDir + path.sep) && fs.existsSync(metaPath)) {
      const meta = JSON.parse(fs.readFileSync(metaPath, "utf-8")) as Record<string, unknown>;
      meta["ownerId"] = ownerId;
      fs.writeFileSync(metaPath, JSON.stringify(meta, null, 2));
    }
  }

  function resolveFmuOwnerId(fmu: StoredFmu): number | undefined {
    const metaOwner = (fmu as StoredFmu & { ownerId?: unknown }).ownerId;
    if (typeof metaOwner === "number" && Number.isFinite(metaOwner)) {
      return metaOwner;
    }
    return fmuOwners.get(fmu.id);
  }

  function canAccessFmu(req: express.Request, fmu: StoredFmu): boolean {
    if (isAdminUser(req.user)) return true;
    const ownerId = resolveFmuOwnerId(fmu);
    // Fail closed if ownerId is missing on persisted FMU
    if (ownerId === undefined) return false;
    return Boolean(req.user?.id && req.user.id === ownerId);
  }

  // POST /api/v1/fmus — Upload an FMU archive
  router.post(
    "/",
    publishRateLimiter,
    express.raw({ type: "application/octet-stream", limit: "100mb" }),
    (req, res) => {
      const rawFilename = req.headers["x-filename"];
      const filename =
        (typeof rawFilename === "string" ? rawFilename : Array.isArray(rawFilename) ? rawFilename[0] : undefined) ??
        "upload.fmu";
      const id = filename.replace(/\.fmu$/i, "").replace(/[^a-zA-Z0-9_-]/g, "_") + "_" + Date.now();

      if (
        typeof req.body === "string" ||
        Array.isArray(req.body) ||
        !Buffer.isBuffer(req.body) ||
        req.body.length === 0
      ) {
        return res.status(400).json({ error: "Empty request body. Send the FMU file as raw binary." });
      }

      try {
        const stored = fmuStorage.store(id, filename, req.body);
        persistFmuOwnerId(stored.id, req.user!.id);
        res.status(201).json({
          id: stored.id,
          filename: stored.filename,
          modelName: stored.modelDescription.modelName,
          guid: stored.modelDescription.guid,
          supportsCoSimulation: stored.modelDescription.supportsCoSimulation,
          supportsModelExchange: stored.modelDescription.supportsModelExchange,
          variableCount: stored.modelDescription.variables.length,
          sizeBytes: stored.sizeBytes,
          uploadedAt: stored.uploadedAt,
        });
      } catch (err) {
        res.status(422).json({
          error: err instanceof Error ? err.message : "Failed to process FMU archive",
        });
      }
      return;
    },
  );

  // GET /api/v1/fmus — List all uploaded FMUs
  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: "/api/v1/fmus",
      path: "/",
      summary: "List all uploaded FMU archives",
      tags: ["fmu"],
      responses: {
        200: {
          description: "Uploaded FMU archives",
          schema: {
            type: "object",
            properties: {
              fmus: {
                type: "array",
                required: true,
                items: {
                  type: "object",
                  properties: {
                    id: { type: "string", required: true },
                    filename: { type: "string", required: true },
                    modelName: { type: "string", required: true },
                    supportsCoSimulation: { type: "boolean", required: true },
                    variableCount: { type: "number", required: true },
                    sizeBytes: { type: "number", required: true },
                    uploadedAt: { type: "string", required: true },
                  },
                },
              },
            },
          } as const,
        },
      },
    },
    ({ req, send }) => {
      const fmus = fmuStorage.list().filter((f: StoredFmu) => canAccessFmu(req, f));
      send(200, {
        fmus: fmus.map((f: StoredFmu) => ({
          id: f.id,
          filename: f.filename,
          modelName: f.modelDescription.modelName,
          supportsCoSimulation: f.modelDescription.supportsCoSimulation,
          variableCount: f.modelDescription.variables.length,
          sizeBytes: f.sizeBytes,
          uploadedAt: f.uploadedAt,
        })),
      });
    },
  );

  // GET /api/v1/fmus/:id — Get FMU metadata (full parsed modelDescription.xml)
  router.get("/:id", (req, res) => {
    const id = req.params["id"] ?? "";
    const fmu = fmuStorage.get(id);
    if (!fmu) {
      return res.status(404).json({ error: "FMU not found" });
    }
    if (!canAccessFmu(req, fmu)) {
      return res.status(403).json({ error: "Forbidden: only the uploader or an administrator can access this FMU" });
    }
    res.json(fmu);
    return;
  });

  // GET /api/v1/fmus/:id/variables — Get FMU variables grouped by causality
  router.get("/:id/variables", (req, res) => {
    const id = req.params["id"] ?? "";
    const fmu = fmuStorage.get(id);
    if (!fmu) {
      return res.status(404).json({ error: "FMU not found" });
    }
    if (!canAccessFmu(req, fmu)) {
      return res.status(403).json({ error: "Forbidden: only the uploader or an administrator can access this FMU" });
    }

    const variables = fmu.modelDescription.variables;
    res.json({
      inputs: variables.filter((v: FmiScalarVariable) => v.causality === "input"),
      outputs: variables.filter((v: FmiScalarVariable) => v.causality === "output"),
      parameters: variables.filter((v: FmiScalarVariable) => v.causality === "parameter"),
      local: variables.filter((v: FmiScalarVariable) => v.causality === "local"),
      total: variables.length,
    });
    return;
  });

  // GET /api/v1/fmus/:id/description — Get raw modelDescription.xml
  router.get("/:id/description", (req, res) => {
    const id = req.params["id"] ?? "";
    const fmu = fmuStorage.get(id);
    if (!fmu) {
      return res.status(404).json({ error: "FMU not found" });
    }
    if (!canAccessFmu(req, fmu)) {
      return res.status(403).json({ error: "Forbidden: only the uploader or an administrator can access this FMU" });
    }
    const xml = fmuStorage.getModelDescription(id);
    if (!xml) {
      return res.status(404).json({ error: "FMU not found" });
    }
    res.setHeader("Content-Security-Policy", "sandbox");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.type("application/xml").send(xml);
    return;
  });

  // GET /api/v1/fmus/:id/download — Download the raw FMU archive
  router.get("/:id/download", (req, res) => {
    const id = req.params["id"] ?? "";
    const fmu = fmuStorage.get(id);
    const archive = fmuStorage.getArchive(id);
    if (!fmu || !archive) {
      return res.status(404).json({ error: "FMU not found" });
    }
    if (!canAccessFmu(req, fmu)) {
      return res.status(403).json({ error: "Forbidden: only the uploader or an administrator can download this FMU" });
    }
    const safeDownloadName = String(fmu.filename || "download.fmu").replace(/[^a-zA-Z0-9._-]/g, "_");
    res.set("Content-Type", "application/octet-stream");
    res.set("Content-Disposition", `attachment; filename="${safeDownloadName}"`);
    res.send(archive);
    return;
  });

  // DELETE /api/v1/fmus/:id — Delete an FMU
  router.delete("/:id", (req, res) => {
    const id = String(req.params["id"] ?? "");
    const fmu = fmuStorage.get(id);
    if (!fmu) {
      return res.status(404).json({ error: "FMU not found" });
    }
    if (!canAccessFmu(req, fmu)) {
      return res.status(403).json({ error: "Forbidden: only the uploader or an administrator can delete this FMU" });
    }
    const deleted = fmuStorage.delete(id);
    if (!deleted) {
      return res.status(404).json({ error: "FMU not found" });
    }
    fmuOwners.delete(id);
    res.json({ ok: true, id });
    return;
  });

  return router;
}
