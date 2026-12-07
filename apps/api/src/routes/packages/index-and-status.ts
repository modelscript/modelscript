// SPDX-License-Identifier: AGPL-3.0-or-later

import type { NextFunction, Request, RequestHandler, Response, Router } from "express";
import { Router as createRouter } from "express";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import zlib from "node:zlib";
import semver from "semver";

import type { LibraryDatabase } from "../../database.js";
import type { JobQueue, JobStatus } from "../../jobs.js";
import { registerTypedRoute } from "../../middleware/typed-route.js";
import type { LibraryStorage } from "../../storage.js";
import { scanPackageArchive } from "../../util/package-scanner.js";
import { safePublicFetch } from "../../util/ssrf.js";
import { isValidPackageName } from "../packages-admin.js";
import { extractPkgAndVersion, isScopeInvalid } from "../packages-compliance.js";
import { createPackageAccessGuard, safePackageFileBase, safeUpstreamUrl } from "./package-helpers.js";

const skipInvalidScope: RequestHandler = (req, _res, next) => {
  if (isScopeInvalid(req)) {
    next("route");
    return;
  }
  next();
};

const PACKAGE_JOB_STATUS_RESPONSE_SCHEMA = {
  type: "object",
  properties: {
    name: { type: "string", required: true },
    version: { type: "string", required: true },
    status: { type: "string", enum: ["pending", "processing", "completed", "failed"] as const, required: true },
    error: { type: "string" },
    resultPath: { type: "string" },
    classesProcessed: { type: "number" },
    logs: { type: "array", items: { type: "string" } },
    profile: { type: "string" },
    retried: { type: "boolean" },
    degraded: { type: "boolean" },
    usage: {
      type: "object",
      properties: {
        wallClockSeconds: { type: "number", required: true },
        cpuCoreSeconds: { type: "number", required: true },
        peakMemoryMb: { type: "number", required: true },
        gpuSeconds: { type: "number" },
        costCredits: { type: "number", required: true },
        nativeJobId: { type: "string" },
        exitCode: { type: "number" },
        suspiciousActivity: {
          type: "string",
          enum: ["potential_cryptomining", "timeout", "credit_exhausted"] as const,
        },
        networkIsolationEnforced: { type: "boolean" },
        sandboxRuntime: { type: "string" },
      },
    },
  },
} as const;

export function createIndexAndStatusRouter(
  storage: LibraryStorage,
  jobQueue: JobQueue,
  database: LibraryDatabase,
): Router {
  const router = createRouter();
  const packageAccessGuard = createPackageAccessGuard(database);

  /**
   * GET /api/v1/libraries/:name/:version/lsp-bundle
   * GET /api/v1/libraries/:scope/:name/:version/lsp-bundle
   *
   * Download the optimized pre-computed bundle for the LSP client.
   * Includes index.json, icons.json, and all .mo source files.
   */
  router.get(
    ["/:name/:version/lsp-bundle", "/:scope/:name/:version/lsp-bundle"],
    packageAccessGuard,
    async (req: Request, res: Response, next: NextFunction): Promise<void> => {
      if (isScopeInvalid(req)) return next();
      const { name, version } = extractPkgAndVersion(req);

      if (
        typeof name !== "string" ||
        typeof version !== "string" ||
        !isValidPackageName(name) ||
        !semver.valid(version)
      ) {
        res.status(400).json({ error: "Valid package name and semantic version are required" });
        return;
      }

      const safeFileBase = safePackageFileBase(name, version);
      const indexPath = storage.getIndexPath(name, version);
      const bundlePath = path.join(path.dirname(indexPath), "lsp-bundle.zip");

      if (!fs.existsSync(bundlePath)) {
        if (process.env["AIRGAP_ENFORCED"] === "true") {
          res
            .status(404)
            .json({ error: `LSP bundle not found locally for "${name}@${version}" (air-gapped mode enforced)` });
          return;
        }
        // FEDERATION: Proxy download from upstream and cache it
        try {
          const upstreamUrl = safeUpstreamUrl(
            `/api/v1/libraries/${encodeURIComponent(name)}/${encodeURIComponent(version)}/lsp-bundle`,
          );
          const upstreamRes = await safePublicFetch(upstreamUrl.toString());
          if (upstreamRes.ok) {
            const contentLength = Number(upstreamRes.headers.get("content-length"));
            if (contentLength > 50 * 1024 * 1024) {
              res.status(502).json({ error: "Upstream LSP bundle exceeds 50MB limit" });
              return;
            }
            const buffer = await upstreamRes.arrayBuffer();
            const nodeBuffer = Buffer.from(buffer);
            if (nodeBuffer.length > 50 * 1024 * 1024) {
              res.status(502).json({ error: "Upstream LSP bundle exceeds 50MB limit" });
              return;
            }

            const scanResult = await scanPackageArchive(nodeBuffer);
            if (!scanResult.valid) {
              res.status(502).json({
                error: `Upstream LSP bundle failed security screening: ${scanResult.violations.join(", ")}`,
              });
              return;
            }

            // Only cache bundle to disk if the package already exists locally
            if (await storage.existsAsync(name, version)) {
              fs.mkdirSync(path.dirname(bundlePath), { recursive: true });
              fs.writeFileSync(bundlePath, nodeBuffer);
            }

            res.setHeader("Content-Type", "application/zip");
            res.setHeader("Content-Disposition", `attachment; filename="${safeFileBase}-lsp-bundle.zip"`);
            res.setHeader("Content-Length", nodeBuffer.length);
            res.send(nodeBuffer);
            return;
          }
        } catch {
          // Fall through
        }

        res.status(404).json({ error: `LSP bundle not found for "${name}@${version}"` });
        return;
      }

      res.setHeader("Content-Type", "application/zip");
      res.setHeader("Content-Disposition", `attachment; filename="${safeFileBase}-lsp-bundle.zip"`);
      res.sendFile(path.resolve(bundlePath));
    },
  );

  /**
   * GET /api/v1/libraries/:name/:version/salsa-index.db
   * GET /api/v1/libraries/:scope/:name/:version/salsa-index.db
   *
   * Download the pre-computed Salsa query engine SQLite index for the package.
   */
  router.get(
    ["/:name/:version/salsa-index.db", "/:scope/:name/:version/salsa-index.db"],
    packageAccessGuard,
    (req: Request, res: Response, next: NextFunction): void => {
      if (isScopeInvalid(req)) return next();
      const { name, version } = extractPkgAndVersion(req);

      if (
        typeof name !== "string" ||
        typeof version !== "string" ||
        !isValidPackageName(name) ||
        !semver.valid(version)
      ) {
        res.status(400).json({ error: "Valid package name and semantic version are required" });
        return;
      }

      const indexPath = storage.getIndexPath(name, version);
      if (!fs.existsSync(indexPath)) {
        res.status(404).json({ error: `Salsa index not found for "${name}@${version}"` });
        return;
      }

      const safeFileBase = safePackageFileBase(name, version);
      res.setHeader("Content-Type", "application/vnd.sqlite3");
      res.setHeader("Content-Disposition", `attachment; filename="${safeFileBase}-salsa-index.db"`);
      res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
      res.sendFile(path.resolve(indexPath));
    },
  );

  /**
   * GET /api/v1/libraries/:name/:version/index.msidx
   * GET /api/v1/libraries/:scope/:name/:version/index.msidx
   *
   * Download (or Range-query) the pre-computed relocatable binary package index (.msidx).
   * Supports HTTP 206 Partial Content via Express sendFile + Accept-Ranges: bytes.
   */
  router.get(
    ["/:name/:version/index.msidx", "/:scope/:name/:version/index.msidx"],
    packageAccessGuard,
    (req: Request, res: Response, next: NextFunction): void => {
      if (isScopeInvalid(req)) return next();
      const { name, version } = extractPkgAndVersion(req);

      if (
        typeof name !== "string" ||
        typeof version !== "string" ||
        !isValidPackageName(name) ||
        !semver.valid(version)
      ) {
        res.status(400).json({ error: "Valid package name and semantic version are required" });
        return;
      }

      const msidxPath = storage.getBinaryIndexPath(name, version);
      if (!fs.existsSync(msidxPath)) {
        res.status(404).json({ error: `Binary package index not found for "${name}@${version}"` });
        return;
      }

      const safeFileBase = safePackageFileBase(name, version);
      try {
        const reqModule = createRequire(import.meta.url);
        const { parsePackageIndexHeader, MSIDX_HEADER_SIZE } = reqModule(
          "@modelscript/runtime",
        ) as typeof import("@modelscript/runtime");
        const fd = fs.openSync(msidxPath, "r");
        try {
          const hdrBuf = Buffer.alloc(MSIDX_HEADER_SIZE);
          const bytesRead = fs.readSync(fd, hdrBuf, 0, MSIDX_HEADER_SIZE, 0);
          if (bytesRead === MSIDX_HEADER_SIZE) {
            const hdr = parsePackageIndexHeader(hdrBuf);
            const etag = `"msidx-abi${hdr.compilerAbiVersion}-${hdr.contentHashHex}"`;
            res.setHeader("ETag", etag);
            if (req.headers["if-none-match"] === etag) {
              res.status(304).end();
              return;
            }
          }
        } finally {
          fs.closeSync(fd);
        }
      } catch {
        // Non-fatal: still serve the file even if ETag probe fails
      }

      res.setHeader("Content-Type", "application/vnd.modelscript.index");
      res.setHeader("Accept-Ranges", "bytes");
      res.setHeader("Content-Disposition", `attachment; filename="${safeFileBase}.msidx"`);
      res.setHeader(
        "Cache-Control",
        req.query["hash"] ? "public, max-age=31536000, immutable" : "public, max-age=86400, must-revalidate",
      );
      const acceptEncoding = String(req.headers["accept-encoding"] || "");
      if (!req.headers["range"] && /\bgzip\b/i.test(acceptEncoding)) {
        res.setHeader("Content-Encoding", "gzip");
        res.setHeader("Vary", "Accept-Encoding");
        fs.createReadStream(path.resolve(msidxPath))
          .pipe(zlib.createGzip({ level: 1 }))
          .pipe(res);
        return;
      }
      res.sendFile(path.resolve(msidxPath));
    },
  );

  /**
   * GET /api/v1/libraries/:name/:version/memos
   * GET /api/v1/libraries/:scope/:name/:version/memos
   *
   * Federated API: Query specific memoized keys from the pre-computed salsa-index.db.
   * Query params: `keys` (comma-separated string of memo keys).
   */
  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: ["/api/v1/packages", "/api/v1/libraries"],
      path: ["/:name/:version/memos", "/:scope/:name/:version/memos"],
      summary: "Query memoized keys from a package's pre-computed Salsa index",
      tags: ["packages"],
      middleware: [skipInvalidScope, packageAccessGuard],
      params: {
        type: "object",
        properties: {
          scope: { type: "string" },
          name: { type: "string", required: true },
          version: { type: "string", required: true },
        },
      } as const,
      query: {
        type: "object",
        properties: {
          keys: { type: "string", description: "Comma-separated list of memo keys (max 200)." },
        },
      } as const,
      responses: {
        200: {
          description: "Map of memo keys to parsed JSON values",
          schema: {
            type: "object",
            properties: {
              memos: { type: "object", required: true, properties: {}, additionalProperties: true },
            },
          } as const,
        },
      },
    },
    ({ req, res, query, send }): void => {
      const { name, version } = extractPkgAndVersion(req);
      const keysParam = query.keys;

      if (
        typeof name !== "string" ||
        typeof version !== "string" ||
        !isValidPackageName(name) ||
        !semver.valid(version)
      ) {
        res.status(400).json({ error: "Valid package name and semantic version are required" });
        return;
      }

      if (typeof keysParam !== "string" || !keysParam) {
        res.status(400).json({ error: "Missing 'keys' query parameter" });
        return;
      }

      const indexPath = storage.getIndexPath(name, version);
      if (!fs.existsSync(indexPath)) {
        res.status(404).json({ error: `Salsa index not found for "${name}@${version}"` });
        return;
      }

      const keys = String(keysParam).split(",").slice(0, 200);
      const result: Record<string, unknown> = {};

      try {
        // Import dynamically to avoid top-level better-sqlite3 requirement if not needed
        const reqModule = createRequire(import.meta.url);
        const Database = reqModule("better-sqlite3") as new (
          filename: string,
          options?: { readonly?: boolean | undefined },
        ) => {
          prepare(sql: string): { all(...params: unknown[]): unknown[] };
          close(): void;
        };
        const db = new Database(indexPath, { readonly: true });
        try {
          if (keys.length > 0) {
            const placeholders = keys.map(() => "?").join(",");
            const stmt = db.prepare(`SELECT key, data FROM memos WHERE key IN (${placeholders})`);
            const rows = stmt.all(...keys) as { key: string; data: string }[];

            for (const row of rows) {
              result[row.key] = JSON.parse(row.data);
            }
          }
        } finally {
          db.close();
        }
        send(200, { memos: result });
      } catch {
        res.status(500).json({ error: "Failed to read salsa index" });
      }
    },
  );

  /**
   * GET /api/v1/libraries/:name/:version/status
   * GET /api/v1/libraries/:scope/:name/:version/status
   *
   * Check the SVG generation job status for a library version.
   */
  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: ["/api/v1/packages", "/api/v1/libraries"],
      path: ["/:name/:version/status", "/:scope/:name/:version/status"],
      summary: "Get package processing job status",
      tags: ["packages"],
      middleware: [skipInvalidScope, packageAccessGuard],
      params: {
        type: "object",
        properties: {
          scope: { type: "string" },
          name: { type: "string", required: true },
          version: { type: "string", required: true },
        },
      } as const,
      responses: {
        200: {
          description: "Package processing job status",
          schema: PACKAGE_JOB_STATUS_RESPONSE_SCHEMA,
        },
      },
    },
    async ({ req, res, send }) => {
      const { name, version } = extractPkgAndVersion(req);

      if (typeof name !== "string" || typeof version !== "string") {
        res.status(400).json({ error: "Package name and version are required" });
        return;
      }

      const jobKey = `${name}@${version}`;
      const status = jobQueue.getStatus(jobKey);

      if (!status) {
        const pkg = database.getPackage(name);
        const ver = pkg ? database.getPackageVersion(pkg.id, version) : null;
        if (ver || (await storage.existsAsync(name, version))) {
          const classes = database.getClasses(name, version);
          send(200, {
            name,
            version,
            status: "completed",
            classesProcessed: classes.length,
            logs: [],
          });
          return;
        }
        res.status(404).json({ error: `No job found for "${jobKey}"` });
        return;
      }

      send(200, { name, version, ...status });
    },
  );

  /**
   * GET /api/v1/libraries/:name/:version/logs/stream
   * GET /api/v1/libraries/:scope/:name/:version/logs/stream
   *
   * Real-time Server-Sent Events (SSE) stream for job processing logs and status updates.
   */
  router.get(
    ["/:name/:version/logs/stream", "/:scope/:name/:version/logs/stream"],
    packageAccessGuard,
    (req: Request, res: Response, next: NextFunction): void => {
      if (isScopeInvalid(req)) return next();
      const { name, version } = extractPkgAndVersion(req);

      if (typeof name !== "string" || typeof version !== "string") {
        res.status(400).json({ error: "Package name and version are required" });
        return;
      }

      const jobKey = `${name}@${version}`;
      const initial = jobQueue.getStatus(jobKey);

      res.setHeader("Content-Type", "text/event-stream");
      res.setHeader("Cache-Control", "no-cache, no-transform");
      res.setHeader("Connection", "keep-alive");
      const flushableRes = res as Response & { flushHeaders?: (() => void) | undefined };
      if (typeof flushableRes.flushHeaders === "function") {
        flushableRes.flushHeaders();
      }

      // Send initial snapshot
      const payload = {
        status: initial?.status ?? "pending",
        logs: initial?.logs ?? [],
        classesProcessed: initial?.classesProcessed ?? 0,
        error: initial?.error,
      };
      res.write(`event: init\ndata: ${JSON.stringify(payload)}\n\n`);

      // If job is already complete or failed, close after sending initial state
      if (initial?.status === "completed" || initial?.status === "failed") {
        setTimeout(() => {
          if (!res.writableEnded) res.end();
        }, 100);
        return;
      }

      const onLog = (line: string) => {
        if (!res.writableEnded) {
          res.write(`event: log\ndata: ${JSON.stringify({ line })}\n\n`);
        }
      };

      const onProgress = (classesProcessed: number) => {
        if (!res.writableEnded) {
          res.write(`event: progress\ndata: ${JSON.stringify({ classesProcessed })}\n\n`);
        }
      };

      const onStatus = (statusData: { status: JobStatus; error?: string | undefined }) => {
        if (!res.writableEnded) {
          res.write(`event: status\ndata: ${JSON.stringify(statusData)}\n\n`);
          if (statusData.status === "completed" || statusData.status === "failed") {
            setTimeout(() => {
              if (!res.writableEnded) res.end();
            }, 200);
          }
        }
      };

      jobQueue.on(`log:${jobKey}`, onLog);
      jobQueue.on(`progress:${jobKey}`, onProgress);
      jobQueue.on(`status:${jobKey}`, onStatus);

      req.on("close", () => {
        jobQueue.off(`log:${jobKey}`, onLog);
        jobQueue.off(`progress:${jobKey}`, onProgress);
        jobQueue.off(`status:${jobKey}`, onStatus);
      });
    },
  );

  return router;
}
