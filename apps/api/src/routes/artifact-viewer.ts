// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Artifact viewer routes.
 *
 * Provides API endpoints for the Web UI to query artifact metadata
 * and get viewer configuration for interactive artifact components.
 *
 * Endpoints:
 *   GET /api/v1/packages/:name/:version/artifacts
 *     → List artifacts for a package version with enriched metadata
 *
 *   GET /api/v1/packages/:name/:version/artifacts/:id
 *     → Get detailed metadata for a specific artifact (with viewer config)
 *
 *   GET /api/v1/artifacts/types
 *     → List all registered artifact types and their capabilities
 */

import type { Request, Router } from "express";
import { Router as createRouter } from "express";
import { getArtifactRegistry, type ArtifactViewDescriptor } from "../artifacts/index.js";
import type { LibraryDatabase } from "../database.js";
import { optionalAuth } from "../middleware/auth-middleware.js";
import { registerTypedRoute } from "../middleware/typed-route.js";
import { convertStepToJson, type ConvertedStepResult } from "../util/cad-converter.js";
import { publicErrorMessage } from "../util/http-error.js";
import { logger } from "../util/logger.js";
import { verifySignedEmbedToken } from "./oembed.js";

const ARTIFACT_VIEW_ROW_SCHEMA = {
  type: "object",
  properties: {
    id: { type: "number" as "number" | "string", required: true },
    creator_id: { type: "number" },
    author_id: { type: "number" },
    view_type: { type: "string", required: true },
    source_type: { type: "string" },
    source_ref: { type: "string", nullable: true },
    title: { type: "string", nullable: true },
    view_config: { type: "string", required: true },
    thumbnail_url: { type: "string", nullable: true },
    remote_origin_url: { type: "string", nullable: true },
    created_at: { type: "string" },
  },
} as const;

const VIEWER_DESCRIPTOR_SCHEMA = {
  type: "object",
  properties: {
    viewer: { type: "string", required: true },
    label: { type: "string", required: true },
    icon: { type: "string", required: true },
    config: { type: "object", required: true, properties: {}, additionalProperties: true },
  },
} as const;

const ENRICHED_ARTIFACT_SCHEMA = {
  type: "object",
  properties: {
    id: { type: "number", required: true },
    type: { type: "string", required: true },
    path: { type: "string", required: true },
    displayName: { type: "string", required: true },
    metadata: { type: "object", required: true, properties: {}, additionalProperties: true },
    viewer: { ...VIEWER_DESCRIPTOR_SCHEMA, required: true, nullable: true },
  },
} as const;

export function artifactViewerRouter(database: LibraryDatabase): Router {
  const router = createRouter();
  const registry = getArtifactRegistry();

  // ── GET /artifacts/types ──────────────────────────────────────
  // List all registered artifact types and their capabilities
  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: "/api/v1",
      path: "/artifacts/types",
      summary: "List registered artifact types",
      tags: ["artifacts"],
      responses: {
        200: {
          description: "Registered artifact types and capabilities",
          schema: {
            type: "object",
            properties: {
              types: {
                type: "array",
                required: true,
                items: {
                  type: "object",
                  properties: {
                    type: { type: "string", required: true },
                    displayName: { type: "string", required: true },
                    extensions: { type: "array", required: true, items: { type: "string" } },
                  },
                },
              },
            },
          } as const,
        },
      },
    },
    ({ send }) => {
      const types = registry.getRegisteredTypes().map((type) => {
        const handler = registry.getHandler(type);
        return {
          type,
          displayName: handler?.displayName ?? type,
          extensions: handler?.extensions ?? [],
        };
      });
      send(200, { types });
    },
  );

  // ── GET /artifacts/view/:id & GET /artifacts/:id ───────────────
  // Fetch social artifact view by ID (supports direct workbench & viewer hydration)
  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: "/api/v1",
      path: ["/artifacts/view/:id", "/artifacts/:id"],
      summary: "Get artifact view metadata by ID",
      tags: ["artifacts"],
      middleware: [optionalAuth],
      params: {
        type: "object",
        properties: {
          id: { type: "string", required: true, description: "Numeric artifact view ID." },
        },
      } as const,
      query: {
        type: "object",
        properties: {
          embed_token: { type: "string", description: "Optional signed embed token for private artifact access." },
        },
      } as const,
      responses: {
        200: {
          description: "Artifact view metadata",
          schema: {
            type: "object",
            properties: {
              artifactView: { ...ARTIFACT_VIEW_ROW_SCHEMA, required: true },
            },
          } as const,
        },
      },
    },
    ({ req, res, params, query, send }) => {
      const rawId = params.id;
      if (!rawId || !/^\d+$/.test(rawId)) {
        res.status(400).json({ error: "Invalid artifact ID" });
        return;
      }

      const embedToken =
        query.embed_token ||
        (typeof req.headers["x-embed-token"] === "string" ? req.headers["x-embed-token"] : undefined);

      let hasValidEmbedToken = false;
      if (embedToken) {
        const verification = verifySignedEmbedToken(embedToken, rawId, req.headers.origin);
        if (!verification.valid) {
          res.status(403).json({ error: verification.reason || "Invalid embed token" });
          return;
        }
        hasValidEmbedToken = true;
      }

      const artifactView = database.getArtifactView(rawId);
      if (!artifactView) {
        res.status(404).json({ error: "Artifact view not found" });
        return;
      }

      // Access control: check if artifact view is private
      let isPrivate = false;
      try {
        const parsedConfig = JSON.parse(artifactView.view_config || "{}");
        if (
          parsedConfig.private === true ||
          parsedConfig.visibility === "private" ||
          parsedConfig.visibility === "direct"
        ) {
          isPrivate = true;
        }
      } catch {
        // ignore
      }

      if (isPrivate) {
        const reqUser = (
          req as Request & {
            user?: { id?: number; accountType?: string; role?: string; is_admin?: number } | undefined;
          }
        ).user;
        const isOwner = reqUser && reqUser.id === artifactView.creator_id;
        const isAdmin =
          reqUser && (reqUser.accountType === "admin" || reqUser.role === "admin" || reqUser.is_admin === 1);
        if (!hasValidEmbedToken && !isOwner && !isAdmin) {
          res.status(403).json({ error: "Access denied: private artifact" });
          return;
        }
      }

      send(200, { artifactView });
    },
  );

  // In-memory rate limiting map for CAD conversions (60 req/min per IP)
  const cadConvertHits = new Map<string, number[]>();

  const safeParseMetadata = (raw: string | null | undefined): Record<string, unknown> => {
    if (!raw) return {};
    try {
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
    } catch {
      return {};
    }
  };

  // ── GET /cad/convert ───────────────────────────────────────────
  // Fetch a STEP file, convert it to JSON (web-optimized), and cache it.
  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: "/api/v1",
      path: "/cad/convert",
      summary: "Convert a STEP CAD file to web-optimized JSON geometry",
      tags: ["artifacts", "cad"],
      query: {
        type: "object",
        properties: {
          url: { type: "string", description: "URL or upload path of the STEP file to convert." },
        },
      } as const,
      responses: {
        200: {
          description: "Converted CAD mesh geometry and properties",
          schema: {
            type: "object",
            properties: {},
            additionalProperties: true,
          } as const,
        },
      },
    },
    async ({ req, res, query, send }) => {
      const clientIp = req.ip || req.socket?.remoteAddress || "unknown";
      const now = Date.now();
      const timestamps = (cadConvertHits.get(clientIp) || []).filter((t) => now - t < 60_000);
      if (timestamps.length >= 60) {
        res.status(429).json({ error: "Too many CAD conversion requests. Please try again later." });
        return;
      }
      timestamps.push(now);
      cadConvertHits.set(clientIp, timestamps);
      if (cadConvertHits.size > 10_000) {
        for (const [k, v] of cadConvertHits.entries()) {
          if (v.every((t) => now - t >= 60_000)) cadConvertHits.delete(k);
        }
      }

      const rawUrl = req.query["url"];
      const url = typeof rawUrl === "string" ? rawUrl : typeof query.url === "string" ? query.url : "";
      if (typeof url !== "string" || !url || Array.isArray(rawUrl) || url.length > 2048 || /[\0\r\n]/.test(url)) {
        res.status(400).json({ error: "Missing or invalid 'url' query parameter" });
        return;
      }

      try {
        const geometry = (await convertStepToJson(url, database)) as ConvertedStepResult;
        send(200, geometry);
      } catch (err: unknown) {
        logger.error("[CAD Convert] Failed to convert CAD geometry", { error: err });
        res.status(500).json({ error: publicErrorMessage(err, "Failed to convert CAD geometry") });
      }
    },
  );

  // ── GET /packages/:name/:version/artifacts ────────────────────
  // List all artifacts for a package version (supports both unscoped and @scope/name)
  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: "/api/v1",
      path: ["/packages/:name/:version/artifacts", "/packages/:scope/:name/:version/artifacts"],
      summary: "List artifacts for a package version",
      tags: ["artifacts", "packages"],
      params: {
        type: "object",
        properties: {
          scope: { type: "string", description: "Optional package scope." },
          name: { type: "string", required: true, description: "Package name." },
          version: { type: "string", required: true, description: "Package version." },
        },
      } as const,
      responses: {
        200: {
          description: "Enriched artifact list for the package version",
          schema: {
            type: "object",
            properties: {
              artifacts: {
                type: "array",
                required: true,
                items: ENRICHED_ARTIFACT_SCHEMA,
              },
            },
          } as const,
        },
      },
    },
    ({ res, params, send }) => {
      const scope = params.scope ? decodeURIComponent(params.scope) : "";
      const rawName = decodeURIComponent(params.name);
      const packageName = scope ? `${scope.startsWith("@") ? scope : `@${scope}`}/${rawName}` : rawName;
      const version = params.version;

      if (!packageName || !version) {
        res.status(400).json({ error: "Package name and version required" });
        return;
      }

      const pkg = database.getPackage(packageName);
      if (!pkg) {
        res.status(404).json({ error: "Package not found" });
        return;
      }

      const versionRow = database.getPackageVersion(pkg.id, version);
      if (!versionRow) {
        res.status(404).json({ error: "Version not found" });
        return;
      }

      const encodedPkgPath = packageName.startsWith("@")
        ? packageName
            .split("/")
            .map((s) => encodeURIComponent(s))
            .join("/")
        : encodeURIComponent(packageName);
      const encodedVer = encodeURIComponent(version);

      const artifacts = database.getArtifacts(versionRow.id);

      const enriched = artifacts.map((artifact) => {
        const meta = safeParseMetadata(artifact.metadata);
        const handler = registry.getHandler(artifact.type);
        const resourceUrl = `/api/v1/libraries/${encodedPkgPath}/${encodedVer}/resources/${artifact.path}`;

        // Build a view descriptor if a handler exists
        let viewer: ArtifactViewDescriptor | null = null;
        if (handler) {
          viewer = handler.getViewDescriptor({
            type: artifact.type,
            path: artifact.path,
            details: meta,
          });
          if (viewer) {
            viewer = {
              ...viewer,
              config: {
                url: resourceUrl,
                resourceUrl,
                packageName,
                version,
                ...viewer.config,
                ...(typeof viewer.config?.["codeUrl"] === "string" && !viewer.config["codeUrl"].startsWith("/")
                  ? { codeUrl: resourceUrl }
                  : {}),
                ...(typeof viewer.config?.["spec"] === "string" && !viewer.config["spec"].startsWith("/")
                  ? { spec: resourceUrl }
                  : {}),
              },
            };
          }
        }

        return {
          id: artifact.id,
          type: artifact.type,
          path: artifact.path,
          displayName: handler?.displayName ?? artifact.type,
          metadata: meta,
          viewer,
        };
      });

      send(200, { artifacts: enriched });
    },
  );

  // ── GET /packages/:name/:version/artifacts/:id ────────────────
  // Get detailed artifact info with viewer configuration
  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: "/api/v1",
      path: ["/packages/:name/:version/artifacts/:id", "/packages/:scope/:name/:version/artifacts/:id"],
      summary: "Get package artifact metadata and viewer configuration",
      tags: ["artifacts", "packages"],
      params: {
        type: "object",
        properties: {
          scope: { type: "string", description: "Optional package scope." },
          name: { type: "string", required: true, description: "Package name." },
          version: { type: "string", required: true, description: "Package version." },
          id: { type: "string", required: true, description: "Numeric artifact ID." },
        },
      } as const,
      query: {
        type: "object",
        properties: {
          embed_token: { type: "string", description: "Optional signed embed token for private artifact access." },
        },
      } as const,
      responses: {
        200: {
          description: "Detailed artifact metadata and viewer configuration",
          schema: ENRICHED_ARTIFACT_SCHEMA,
        },
      },
    },
    ({ req, res, params, query, send }) => {
      const scope = params.scope ? decodeURIComponent(params.scope) : "";
      const rawName = decodeURIComponent(params.name);
      const packageName = scope ? `${scope.startsWith("@") ? scope : `@${scope}`}/${rawName}` : rawName;
      const version = params.version;
      const artifactId = parseInt(params.id, 10);

      if (!packageName || !version || isNaN(artifactId)) {
        res.status(400).json({ error: "Package name, version, and artifact ID required" });
        return;
      }

      const embedToken =
        query.embed_token ||
        (typeof req.headers["x-embed-token"] === "string" ? req.headers["x-embed-token"] : undefined);
      if (embedToken) {
        const verification = verifySignedEmbedToken(embedToken, String(artifactId), req.headers.origin);
        if (!verification.valid) {
          res.status(403).json({ error: verification.reason || "Invalid embed token" });
          return;
        }
      }

      const pkg = database.getPackage(packageName);
      if (!pkg) {
        res.status(404).json({ error: "Package not found" });
        return;
      }

      const versionRow = database.getPackageVersion(pkg.id, version);
      if (!versionRow) {
        res.status(404).json({ error: "Version not found" });
        return;
      }

      const artifacts = database.getArtifacts(versionRow.id);
      const artifact = artifacts.find((a) => a.id === artifactId);
      if (!artifact) {
        res.status(404).json({ error: "Artifact not found" });
        return;
      }

      const encodedPkgPath = packageName.startsWith("@")
        ? packageName
            .split("/")
            .map((s) => encodeURIComponent(s))
            .join("/")
        : encodeURIComponent(packageName);
      const encodedVer = encodeURIComponent(version);
      const resourceUrl = `/api/v1/libraries/${encodedPkgPath}/${encodedVer}/resources/${artifact.path}`;

      const meta = safeParseMetadata(artifact.metadata);
      const handler = registry.getHandler(artifact.type);

      let viewer: ArtifactViewDescriptor | null = null;
      if (handler) {
        viewer = handler.getViewDescriptor({
          type: artifact.type,
          path: artifact.path,
          details: meta,
        });
        if (viewer) {
          viewer = {
            ...viewer,
            config: {
              url: resourceUrl,
              resourceUrl,
              packageName,
              version,
              ...viewer.config,
            },
          };
        }
      }

      send(200, {
        id: artifact.id,
        type: artifact.type,
        path: artifact.path,
        displayName: handler?.displayName ?? artifact.type,
        metadata: meta,
        viewer,
      });
    },
  );

  return router;
}
