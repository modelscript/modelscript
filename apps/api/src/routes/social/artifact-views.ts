// SPDX-License-Identifier: AGPL-3.0-or-later

import { Router as createRouter, type Router } from "express";
import fs from "node:fs";
import path from "node:path";

import type { LibraryDatabase } from "../../database.js";
import { optionalAuth, requireAuth } from "../../middleware/auth-middleware.js";
import { registerTypedRoute } from "../../middleware/typed-route.js";
import type { FeatureFlagService } from "../../services/feature-flag-service.js";
import { publicErrorMessage } from "../../util/http-error.js";
import { logger } from "../../util/logger.js";
import { generateThumbnail } from "../../workers/thumbnailWorker.js";
import { verifySignedEmbedToken } from "../oembed.js";
import { AUTH_SECURITY } from "../openapi/schemas.js";
import { enrichInlineArtifactConfig, resolveThumbnailsDir } from "./social-helpers.js";

const ARTIFACT_VIEW_SCHEMA = {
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

const ARTIFACT_VIEW_SUMMARY_SCHEMA = {
  type: "object",
  properties: {
    id: { type: "number" as "number" | "string", required: true },
    view_type: { type: "string", required: true },
    title: { type: "string", nullable: true },
    thumbnail_url: { type: "string", nullable: true },
    created_at: { type: "string" },
  },
} as const;

export function createArtifactViewsRouter(database: LibraryDatabase, featureFlagService?: FeatureFlagService): Router {
  const router = createRouter();

  /**
   * GET /api/v1/social/artifact-views?mine=1&types=cad-step,step&limit=50
   * Lists the caller's own artifact views (metadata only) so composers can link to them.
   */
  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: "/api/v1/social",
      path: "/artifact-views",
      summary: "List caller's own artifact views",
      tags: ["social", "artifacts"],
      security: AUTH_SECURITY,
      middleware: [requireAuth],
      query: {
        type: "object",
        properties: {
          types: { type: "string", description: "Comma-separated list of artifact view types." },
          limit: { type: "string", description: "Maximum number of artifact views to return (1-200)." },
        },
      } as const,
      responses: {
        200: {
          description: "List of artifact view summaries",
          schema: {
            type: "object",
            properties: {
              items: { type: "array", required: true, items: ARTIFACT_VIEW_SUMMARY_SCHEMA },
            },
          } as const,
        },
      },
    },
    ({ req, query, res, send }) => {
      try {
        const types =
          typeof query.types === "string"
            ? query.types
                .split(",")
                .map((t) => t.trim().toLowerCase())
                .filter(Boolean)
            : [];
        const rawLimit = Number(query.limit ?? 50);
        const limit = Number.isFinite(rawLimit) ? Math.min(200, Math.max(1, rawLimit)) : 50;
        const rows = database.listArtifactViewsByCreator(req.user!.id, types, limit);
        send(200, { items: rows });
      } catch {
        res.status(500).json({ error: "Failed to list artifact views" });
      }
    },
  );

  /**
   * POST /api/v1/social/artifact-views
   */
  registerTypedRoute(
    router,
    {
      method: "post",
      mountPath: "/api/v1/social",
      path: "/artifact-views",
      summary: "Create a new artifact view",
      tags: ["social", "artifacts"],
      security: AUTH_SECURITY,
      middleware: [requireAuth],
      body: {
        type: "object",
        properties: {
          artifact_type: { type: "string", required: true },
          view_config: {
            type: ["object", "string"] as const,
            properties: {},
            additionalProperties: true,
          },
          title: { type: "string" },
        },
      } as const,
      responses: {
        201: {
          description: "Artifact view created",
          schema: {
            type: "object",
            properties: {
              id: { type: "number" as "number" | "string", required: true },
              thumbnail_url: { type: "string", required: true, nullable: true },
            },
          } as const,
        },
      },
    },
    async ({ req, body, res, send }) => {
      const userId = req.user!.id;
      const { artifact_type, view_config, title } = body ?? {};
      try {
        const { viewConfigStr, thumbnailUrl } = await enrichInlineArtifactConfig(artifact_type, view_config, title);
        const id = database.createArtifactView(userId, artifact_type, "upload", viewConfigStr, title, thumbnailUrl);

        // Asynchronously trigger thumbnail generation if applicable
        if (["simulation-result", "fea-result", "cfd-result", "cad-step", "cad_step"].includes(artifact_type)) {
          generateThumbnail(id).catch((err) => logger.error("Error triggering thumbnail generation", { error: err }));
        }

        send(201, { id, thumbnail_url: thumbnailUrl || null });
      } catch {
        res.status(500).json({ error: "Failed to create artifact view" });
      }
    },
  );

  /**
   * POST /api/v1/social/artifact-views/from-hpc-job
   * Registered before `/artifact-views/:id` to prevent route shadowing.
   */
  registerTypedRoute(
    router,
    {
      method: "post",
      mountPath: "/api/v1/social",
      path: "/artifact-views/from-hpc-job",
      summary: "Create an artifact view from an HPC simulation job",
      tags: ["social", "artifacts", "hpc"],
      middleware: [optionalAuth],
      body: {
        type: "object",
        properties: {
          jobId: { type: ["number", "string"] as const, required: true },
          colormap: { type: "string" },
          activeField: { type: "string" },
          title: { type: "string" },
        },
      } as const,
      responses: {
        201: {
          description: "Artifact view created from HPC job",
          schema: {
            type: "object",
            properties: {
              id: { type: "number" as "number" | "string", required: true },
              artifactId: { type: "number" as "number" | "string", required: true },
              suggestedCaption: { type: "string", required: true },
              viewConfig: { type: "object", required: true, properties: {}, additionalProperties: true },
            },
          } as const,
        },
      },
    },
    ({ req, body, res, send }) => {
      if (!req.user && process.env["NODE_ENV"] === "production") {
        res.status(401).json({ error: "Authentication required" });
        return;
      }
      const userId = req.user?.id || 1;
      const { jobId, colormap, activeField, title } = body ?? {};

      if (!jobId) {
        res.status(400).json({ error: "Missing required jobId parameter" });
        return;
      }

      try {
        const job = database.getJob(Number(jobId));
        if (req.user && job && job.user_id && job.user_id !== req.user.id && req.user.role !== "admin") {
          res.status(403).json({ error: "Forbidden: Job belongs to another user" });
          return;
        }

        const result = database.createArtifactViewFromJob(userId, Number(jobId), {
          colormap,
          activeField,
          title,
        });

        // Asynchronously trigger thumbnail generation
        generateThumbnail(result.artifactId).catch((err) =>
          logger.error("Error triggering thumbnail generation", { error: err }),
        );

        send(201, {
          id: result.artifactId,
          artifactId: result.artifactId,
          suggestedCaption: result.suggestedCaption,
          viewConfig: result.viewConfig,
        });
      } catch (err: unknown) {
        logger.error("[SocialRouter] POST /artifact-views/from-hpc-job error", { error: err });
        res.status(500).json({
          error: publicErrorMessage(err, "Failed to create artifact view from HPC job"),
        });
      }
    },
  );

  /**
   * GET /api/v1/social/artifact-views/:id
   */
  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: "/api/v1/social",
      path: "/artifact-views/:id",
      summary: "Get an artifact view by ID",
      tags: ["social", "artifacts"],
      middleware: [optionalAuth],
      params: {
        type: "object",
        properties: {
          id: { type: "string", required: true },
        },
      } as const,
      query: {
        type: "object",
        properties: {
          embed_token: { type: "string", description: "Optional signed embed token for private artifacts." },
        },
      } as const,
      responses: {
        200: {
          description: "Artifact view details",
          schema: {
            type: "object",
            properties: {
              artifactView: { ...ARTIFACT_VIEW_SCHEMA, required: true },
            },
          } as const,
        },
      },
    },
    ({ req, params, query, res, send }) => {
      const id = params.id;
      try {
        const embedToken =
          (typeof query.embed_token === "string" ? query.embed_token : undefined) ||
          (typeof req.headers["x-embed-token"] === "string" ? req.headers["x-embed-token"] : undefined);

        if (embedToken) {
          const verification = verifySignedEmbedToken(embedToken, String(id), req.headers.origin);
          if (!verification.valid) {
            res.status(403).json({ error: verification.reason || "Invalid embed token" });
            return;
          }
        }

        const artifactView = database.getArtifactView(id);
        if (!artifactView) {
          res.status(404).json({ error: "Artifact view not found" });
          return;
        }

        const isMsx =
          artifactView.view_type?.toLowerCase() === "modelscript" ||
          artifactView.view_type?.toLowerCase() === "msx" ||
          artifactView.title?.toLowerCase().includes(".msx") ||
          (typeof artifactView.view_config === "string" &&
            (artifactView.view_config.includes('"language":"modelscript"') ||
              artifactView.view_config.includes('"dialect":"msx"')));
        if (isMsx && featureFlagService && !featureFlagService.isEnabled("lang_modelscript", req.user)) {
          res.status(404).json({ error: "Artifact view not found" });
          return;
        }

        // Enforce private/restricted artifact visibility unless owner, admin, authorized follower, or valid embed_token
        let isRestricted = false;
        let visibility: string | undefined;
        try {
          const cfg =
            typeof artifactView.view_config === "string"
              ? (JSON.parse(artifactView.view_config) as Record<string, unknown>)
              : (artifactView.view_config as Record<string, unknown> | undefined);
          visibility = typeof cfg?.["visibility"] === "string" ? cfg["visibility"] : undefined;
          if (
            cfg &&
            (cfg["private"] === true ||
              visibility === "private" ||
              visibility === "direct" ||
              visibility === "followers")
          ) {
            isRestricted = true;
          }
        } catch {
          // Treat malformed view_config as non-private
        }

        const ownerId = artifactView.creator_id ?? artifactView.author_id;
        const isOwnerOrAdmin = Boolean(
          req.user && (req.user.id === ownerId || req.user.role === "admin" || req.user.accountType === "admin"),
        );
        const isAuthorizedFollower = Boolean(
          visibility === "followers" && req.user && ownerId && database.isFollowing(req.user.id, ownerId),
        );
        if (isRestricted && !isOwnerOrAdmin && !isAuthorizedFollower && !embedToken) {
          res
            .status(403)
            .json({ error: "Forbidden: Private artifact requires authentication or a signed embed token" });
          return;
        }

        send(200, { artifactView });
      } catch {
        res.status(500).json({ error: "Failed to fetch artifact view" });
      }
    },
  );

  /**
   * PUT /api/v1/social/artifact-views/:id
   */
  registerTypedRoute(
    router,
    {
      method: "put",
      mountPath: "/api/v1/social",
      path: "/artifact-views/:id",
      summary: "Update an artifact view configuration",
      tags: ["social", "artifacts"],
      security: AUTH_SECURITY,
      middleware: [requireAuth],
      params: {
        type: "object",
        properties: {
          id: { type: "string", required: true },
        },
      } as const,
      body: {
        type: "object",
        properties: {
          view_config: {
            type: ["object", "string"] as const,
            properties: {},
            additionalProperties: true,
          },
          viewConfig: {
            type: ["object", "string"] as const,
            properties: {},
            additionalProperties: true,
          },
          artifact_type: { type: "string" },
          title: { type: "string" },
        },
      } as const,
      responses: {
        200: {
          description: "Updated artifact view",
          schema: {
            type: "object",
            properties: {
              id: { type: "number" as "number" | "string", required: true },
              artifactView: { ...ARTIFACT_VIEW_SCHEMA, nullable: true, required: true },
            },
          } as const,
        },
      },
    },
    async ({ req, params, body, res, send }) => {
      const id = Number(params.id);
      if (!id || isNaN(id)) {
        res.status(400).json({ error: "Invalid artifact ID" });
        return;
      }

      try {
        const existing = database.getArtifactView(id);
        if (!existing) {
          res.status(404).json({ error: "Artifact view not found" });
          return;
        }

        const ownerId = existing.creator_id ?? existing.author_id;
        const isAdmin = req.user?.role === "admin" || req.user?.accountType === "admin";
        if (!req.user || (!isAdmin && (ownerId === undefined || ownerId === null || ownerId !== req.user.id))) {
          res.status(403).json({ error: "Forbidden: Not the owner of this artifact view" });
          return;
        }

        const { view_config, viewConfig, artifact_type, title } = body ?? {};
        const rawConfig = view_config !== undefined ? view_config : viewConfig;
        if (rawConfig === undefined) {
          res.status(400).json({ error: "view_config is required" });
          return;
        }

        const effectiveType = artifact_type || existing.view_type || "modelica-code";
        const effectiveTitle = title || existing.title || "Model";

        const { viewConfigStr, thumbnailUrl } = await enrichInlineArtifactConfig(
          effectiveType,
          rawConfig,
          effectiveTitle,
        );

        database.updateArtifactViewConfig(id, viewConfigStr, effectiveTitle);
        if (thumbnailUrl) {
          database.updateArtifactThumbnail(id, thumbnailUrl);
        }

        const updated = database.getArtifactView(id) ?? null;
        send(200, { id, artifactView: updated });
      } catch (err) {
        logger.error("[socialRouter] Error updating artifact view", { error: err });
        res.status(500).json({ error: "Failed to update artifact view" });
      }
    },
  );

  /**
   * PUT /api/v1/social/artifact-views/:id/thumbnail
   */
  registerTypedRoute(
    router,
    {
      method: "put",
      mountPath: "/api/v1/social",
      path: "/artifact-views/:id/thumbnail",
      summary: "Upload or update an artifact view thumbnail",
      tags: ["social", "artifacts"],
      middleware: [optionalAuth],
      params: {
        type: "object",
        properties: {
          id: { type: "string", required: true },
        },
      } as const,
      body: {
        type: "object",
        properties: {
          dataUrl: { type: "string" },
          image: { type: "string" },
        },
      } as const,
      responses: {
        200: {
          description: "Thumbnail updated",
          schema: {
            type: "object",
            properties: {
              success: { type: "boolean", required: true },
              thumbnailUrl: { type: "string", required: true },
              message: { type: "string" },
            },
          } as const,
        },
      },
    },
    async ({ req, params, body, res, send }) => {
      const id = Number(params.id);
      if (!id || isNaN(id)) {
        res.status(400).json({ error: "Invalid artifact ID" });
        return;
      }

      const { dataUrl, image } = body ?? {};
      const rawData = dataUrl || image;
      if (!rawData || typeof rawData !== "string") {
        res.status(400).json({ error: "dataUrl or image string is required" });
        return;
      }
      if (rawData.length > 3 * 1024 * 1024) {
        res.status(413).json({ error: "Thumbnail payload exceeds maximum allowed size (2 MB)" });
        return;
      }

      try {
        if (!req.user && process.env["NODE_ENV"] === "production") {
          res.status(401).json({ error: "Authentication required" });
          return;
        }

        const artifact = database.getArtifactView(id);
        if (!artifact) {
          res.status(404).json({ error: "Artifact view not found" });
          return;
        }

        const ownerId = artifact.creator_id ?? artifact.author_id;
        const isAdmin = req.user?.role === "admin" || req.user?.accountType === "admin";
        if (req.user && ownerId && ownerId !== req.user.id && !isAdmin) {
          res.status(403).json({ error: "Forbidden: Not the owner of this artifact view" });
          return;
        }

        // If the artifact already has an official vector SVG thumbnail, protect it from being clobbered by a raster canvas capture
        if (
          artifact.thumbnail_url &&
          typeof artifact.thumbnail_url === "string" &&
          artifact.thumbnail_url.endsWith(".svg")
        ) {
          send(200, {
            success: true,
            thumbnailUrl: artifact.thumbnail_url,
            message: "Official vector SVG thumbnail preserved.",
          });
          return;
        }

        // Extract base64 and restrict extension to safe raster formats
        const matches = rawData.match(/^data:image\/([a-zA-Z0-9+]+);base64,(.+)$/);
        const rawExt = matches ? (matches[1] === "jpeg" ? "jpg" : matches[1]!.toLowerCase()) : "webp";
        const allowedExts = new Set(["png", "jpg", "webp", "gif"]);
        const ext = allowedExts.has(rawExt) ? rawExt : "webp";
        const base64Data = matches ? matches[2]! : rawData.replace(/^data:.*?;base64,/, "");
        const buffer = Buffer.from(base64Data, "base64");
        if (buffer.length > 2 * 1024 * 1024) {
          res.status(413).json({ error: "Decoded thumbnail exceeds maximum allowed size (2 MB)" });
          return;
        }

        const outDir = resolveThumbnailsDir();
        if (!fs.existsSync(outDir)) {
          fs.mkdirSync(outDir, { recursive: true });
        }

        const filename = `artifact_${id}_thumb_${Date.now()}.${ext}`;
        const filePath = path.join(outDir, filename);
        fs.writeFileSync(filePath, buffer);

        const thumbnailUrl = `/thumbnails/${filename}`;
        database.updateArtifactThumbnail(id, thumbnailUrl);

        send(200, { success: true, thumbnailUrl });
      } catch (err: unknown) {
        logger.error("[socialRouter] Error saving artifact thumbnail", { error: err });
        res.status(500).json({ error: "Failed to save thumbnail" });
      }
    },
  );

  return router;
}
