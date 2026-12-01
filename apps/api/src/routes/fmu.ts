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
import path from "node:path";
import { optionalAuth } from "../middleware/auth-middleware.js";
import { registerTypedRoute } from "../middleware/typed-route.js";

export const defaultFmuStorage = new FmuStorage(
  process.env["FMU_STORAGE_DIR"] || path.resolve(process.cwd(), "data", "fmus"),
);

/**
 * Create FMU management router.
 *
 * @param storage Optional pre-configured FmuStorage instance
 */
export function fmuRouter(storage?: FmuStorage): express.Router {
  const router = express.Router();
  const fmuStorage = storage ?? defaultFmuStorage;
  const fmuOwners = new Map<string, number>();

  const requireFmuAuthInProd: express.RequestHandler = (req, res, next) => {
    if (process.env["NODE_ENV"] === "production") {
      const user = (req as express.Request & { user?: { id?: number | undefined } | undefined }).user;
      if (!user?.id) {
        res.status(401).json({ error: "Authentication required" });
        return;
      }
    }
    next();
  };

  // POST /api/v1/fmus — Upload an FMU archive
  router.post(
    "/",
    optionalAuth,
    requireFmuAuthInProd,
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
        const reqUserId = (req as express.Request & { user?: { id?: number | undefined } | undefined }).user?.id;
        if (reqUserId) {
          fmuOwners.set(stored.id, reqUserId);
        }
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
    ({ send }) => {
      const fmus = fmuStorage.list();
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
    const safeDownloadName = String(fmu.filename || "download.fmu").replace(/[^a-zA-Z0-9._-]/g, "_");
    res.set("Content-Type", "application/octet-stream");
    res.set("Content-Disposition", `attachment; filename="${safeDownloadName}"`);
    res.send(archive);
    return;
  });

  // DELETE /api/v1/fmus/:id — Delete an FMU
  router.delete("/:id", optionalAuth, requireFmuAuthInProd, (req, res) => {
    const id = String(req.params["id"] ?? "");
    const ownerId = fmuOwners.get(id);
    if (ownerId !== undefined) {
      const user = (
        req as express.Request & { user?: { id?: number | undefined; isAdmin?: boolean | undefined } | undefined }
      ).user;
      if (!user?.id || (user.id !== ownerId && !user.isAdmin)) {
        return res.status(403).json({ error: "Forbidden: only the uploader or an administrator can delete this FMU" });
      }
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
