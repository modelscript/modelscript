// SPDX-License-Identifier: AGPL-3.0-or-later

import type { Request, Response } from "express";
import { Router } from "express";
import crypto from "node:crypto";
import type { LibraryDatabase } from "../../database.js";
import { optionalAuth } from "../../middleware/auth-middleware.js";
import { publicErrorMessage } from "../../util/http-error.js";
import { assertSafePublicUrl, safePublicFetch } from "../../util/ssrf.js";
import { createRequireFederationEnabled, resolveActorHandle } from "./federation-helpers.js";

export function createProxyResolveAndPackagesRouter(db: LibraryDatabase): Router {
  const router = Router();
  const requireFederationEnabled = createRequireFederationEnabled(db);

  // ── Remote Media / Artifact Cache Proxy (with CSP Sandbox) ────────

  const handleMediaProxy = async (req: Request, res: Response) => {
    const rawUrl = (req.query["url"] as string | undefined)?.trim();
    if (!rawUrl) {
      res.status(400).json({ error: "Missing url query parameter" });
      return;
    }

    let safeUrl: URL;
    try {
      safeUrl = assertSafePublicUrl(rawUrl);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : "Invalid or unsafe URL" });
      return;
    }

    const remoteDomain = safeUrl.hostname.toLowerCase();
    const domainPolicy = db.getDomainTier(remoteDomain);
    if (domainPolicy.tier === "suspend" || domainPolicy.rejectMedia) {
      res.status(403).json({
        error: `Media from remote domain '${remoteDomain}' is blocked by instance moderation policy.`,
      });
      return;
    }

    const cached = db.getCachedRemoteArtifact(safeUrl.href);
    if (cached && cached.data_blob) {
      res.setHeader("Content-Security-Policy", "default-src 'none'; sandbox");
      res.setHeader("X-Content-Type-Options", "nosniff");
      res.setHeader("Cache-Control", "public, max-age=86400");
      res.setHeader("X-Cache", "HIT");
      if (cached.sha256) {
        res.setHeader("ETag", `"${cached.sha256}"`);
      }
      res.type(cached.media_type || "application/octet-stream").send(cached.data_blob);
      return;
    }

    try {
      const upstream = await safePublicFetch(safeUrl.href, {
        headers: { "User-Agent": "ModelScript-MediaProxy/1.0" },
      });
      if (!upstream.ok) {
        res.status(502).json({ error: `Upstream media fetch failed (${upstream.status})` });
        return;
      }

      const maxCacheBytes = 15 * 1024 * 1024; // 15 MB
      const contentLengthHeader = upstream.headers.get("content-length");
      if (contentLengthHeader && Number(contentLengthHeader) > maxCacheBytes) {
        res.status(413).json({ error: "Remote media exceeds maximum proxy size limit (15 MB)" });
        return;
      }

      const arrayBuf = await upstream.arrayBuffer();
      const buffer = Buffer.from(arrayBuf);
      if (buffer.byteLength > maxCacheBytes) {
        res.status(413).json({ error: "Remote media exceeds maximum proxy size limit (15 MB)" });
        return;
      }

      const mediaType = (upstream.headers.get("content-type") || "application/octet-stream").split(";")[0]!.trim();
      const sha256 = crypto.createHash("sha256").update(buffer).digest("hex");

      db.putCachedRemoteArtifact({
        sourceUrl: safeUrl.href,
        remoteDomain,
        mediaType,
        byteSize: buffer.byteLength,
        sha256,
        data: buffer,
      });

      res.setHeader("Content-Security-Policy", "default-src 'none'; sandbox");
      res.setHeader("X-Content-Type-Options", "nosniff");
      res.setHeader("Cache-Control", "public, max-age=86400");
      res.setHeader("X-Cache", "MISS");
      res.setHeader("ETag", `"${sha256}"`);
      res.type(mediaType).send(buffer);
    } catch (err) {
      res.status(502).json({
        error: err instanceof Error ? err.message : "Failed to fetch remote media",
      });
    }
  };

  router.get("/federation/media-proxy", requireFederationEnabled, handleMediaProxy);
  router.get("/api/v1/federation/media-proxy", requireFederationEnabled, handleMediaProxy);

  // ── Remote Actor WebFinger Resolution Endpoint ────────────────────

  const resolveRemoteActor = async (req: Request, res: Response) => {
    if (process.env["NODE_ENV"] === "production" && !req.user) {
      res.status(401).json({ error: "Authentication required" });
      return;
    }
    const handleOrUrl = req.body?.handle || req.body?.url || req.query["resource"];
    if (!handleOrUrl || typeof handleOrUrl !== "string") {
      res.status(400).json({ error: "Missing handle or url in request" });
      return;
    }

    try {
      const resolved = await resolveActorHandle(handleOrUrl, db);
      res.json({
        success: true,
        user: resolved.user,
        actor: resolved.actor,
      });
    } catch (err: unknown) {
      console.error("[FederationResolve] Error:", err);
      res.status(500).json({ error: publicErrorMessage(err, "Failed to resolve remote actor") });
    }
  };

  router.post("/federation/resolve", requireFederationEnabled, optionalAuth, resolveRemoteActor);
  router.post("/api/v1/federation/resolve", requireFederationEnabled, optionalAuth, resolveRemoteActor);

  // ── Federated Packages Listing ────────────────────────────────────

  router.get("/federation/packages", (req: Request, res: Response) => {
    const limit = Math.min(Number(req.query["limit"]) || 50, 100);
    const offset = Math.max(Number(req.query["offset"]) || 0, 0);
    const packages = db.getRemotePackages(limit, offset);
    res.json({
      total: packages.length,
      packages,
    });
  });

  return router;
}
