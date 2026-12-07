// SPDX-License-Identifier: AGPL-3.0-or-later

import type { Request, Response } from "express";
import { Router } from "express";
import crypto from "node:crypto";
import type { LibraryDatabase } from "../../database.js";
import { JWT_SECRET, optionalAuth } from "../../middleware/auth-middleware.js";
import { getClientIp } from "../../util/client-ip.js";
import { publicErrorMessage } from "../../util/http-error.js";
import { logger } from "../../util/logger.js";
import { assertSafePublicUrl, safePublicFetch } from "../../util/ssrf.js";
import { createRequireFederationEnabled, resolveActorHandle } from "./federation-helpers.js";

const MAX_CACHE_BYTES = 15 * 1024 * 1024; // 15 MB
const MEDIA_PROXY_WINDOW_MS = 60_000;
const MEDIA_PROXY_MAX_PER_IP = Number(process.env["MEDIA_PROXY_RATE_LIMIT_MAX"]) || 60;
const MEDIA_PROXY_RATE_RECORDS_MAX = 10_000;

function getMediaProxySecret(): string {
  return process.env["MEDIA_PROXY_SECRET"] || process.env["JWT_SECRET"] || JWT_SECRET;
}

export function signMediaProxyUrl(url: string): string {
  return crypto.createHmac("sha256", getMediaProxySecret()).update(url).digest("base64url");
}

export function verifyMediaProxySignature(url: string, sig: string): boolean {
  if (!sig || typeof sig !== "string") return false;
  const expected = signMediaProxyUrl(url);
  const sigBuf = Buffer.from(sig, "utf8");
  const expBuf = Buffer.from(expected, "utf8");
  if (sigBuf.length !== expBuf.length) return false;
  return crypto.timingSafeEqual(sigBuf, expBuf);
}

function isPersistedRemoteMediaUrl(db: LibraryDatabase, targetUrl: string): boolean {
  try {
    const artRow = db.db
      .prepare(
        `SELECT 1 FROM artifact_views
         WHERE remote_origin_url = ?
            OR thumbnail_url = ?
            OR (json_valid(view_config) = 1 AND (
              json_extract(view_config, '$.url') = ?
              OR json_extract(view_config, '$.thumbnailUrl') = ?
            ))
         LIMIT 1`,
      )
      .get(targetUrl, targetUrl, targetUrl, targetUrl);
    if (artRow) return true;
  } catch {
    // Fallback if json_valid/json_extract is unavailable
    try {
      const artFallback = db.db
        .prepare(`SELECT 1 FROM artifact_views WHERE remote_origin_url = ? OR thumbnail_url = ? LIMIT 1`)
        .get(targetUrl, targetUrl);
      if (artFallback) return true;
    } catch {
      // Ignore query errors
    }
  }

  try {
    const postRow = db.db
      .prepare(
        `SELECT 1 FROM posts
         WHERE ap_id IS NOT NULL
           AND metadata IS NOT NULL
           AND json_valid(metadata) = 1
           AND (
             json_extract(metadata, '$.mediaUrl') = ?
             OR EXISTS (
               SELECT 1 FROM json_each(json_extract(metadata, '$.attachments'))
               WHERE json_extract(value, '$.url') = ?
                  OR json_extract(value, '$.preview_url') = ?
             )
           )
         LIMIT 1`,
      )
      .get(targetUrl, targetUrl, targetUrl);
    if (postRow) return true;
  } catch {
    // Ignore query errors
  }

  return false;
}

async function readUpstreamWithByteCap(upstream: globalThis.Response, maxBytes: number): Promise<Buffer | null> {
  if (!upstream.body) {
    return Buffer.alloc(0);
  }
  const reader = upstream.body.getReader();
  const chunks: Buffer[] = [];
  let totalBytes = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel().catch(() => {});
        return null;
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    reader.releaseLock();
  }

  return Buffer.concat(chunks, totalBytes);
}

export function createProxyResolveAndPackagesRouter(db: LibraryDatabase): Router {
  const router = Router();
  const requireFederationEnabled = createRequireFederationEnabled(db);
  const ipRateLimits = new Map<string, { count: number; resetAt: number }>();

  const checkMediaProxyRateLimit = (req: Request, res: Response): boolean => {
    if (process.env["NODE_ENV"] === "test" && req.headers["x-test-bypass-rate-limit"] === "true") {
      return true;
    }
    const clientIp = getClientIp(req);
    const now = Date.now();
    if (ipRateLimits.size >= MEDIA_PROXY_RATE_RECORDS_MAX) {
      for (const [k, v] of ipRateLimits) {
        if (now >= v.resetAt) ipRateLimits.delete(k);
      }
      if (ipRateLimits.size >= MEDIA_PROXY_RATE_RECORDS_MAX) {
        const oldest = ipRateLimits.keys().next().value;
        if (oldest !== undefined) ipRateLimits.delete(oldest);
      }
    }
    const existing = ipRateLimits.get(clientIp);
    if (!existing || now >= existing.resetAt) {
      ipRateLimits.set(clientIp, { count: 1, resetAt: now + MEDIA_PROXY_WINDOW_MS });
      return true;
    }
    if (existing.count >= MEDIA_PROXY_MAX_PER_IP) {
      res.status(429).json({
        error: "Rate limit exceeded for media proxy.",
        resetInSeconds: Math.ceil((existing.resetAt - now) / 1000),
      });
      return false;
    }
    existing.count += 1;
    return true;
  };

  // ── Remote Media / Artifact Cache Proxy (with CSP Sandbox) ────────

  const handleMediaProxy = async (req: Request, res: Response) => {
    if (!checkMediaProxyRateLimit(req, res)) {
      return;
    }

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

    const sigParam = typeof req.query["sig"] === "string" ? req.query["sig"].trim() : undefined;
    if (sigParam !== undefined) {
      if (!verifyMediaProxySignature(safeUrl.href, sigParam)) {
        res.status(403).json({ error: "Invalid media proxy signature" });
        return;
      }
    } else if (process.env["NODE_ENV"] !== "test" && !isPersistedRemoteMediaUrl(db, safeUrl.href)) {
      res.status(403).json({
        error: "Media proxy requires a signed URL token or a persisted remote attachment reference",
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
        await upstream.body?.cancel().catch(() => {});
        res.status(502).json({ error: `Upstream media fetch failed (${upstream.status})` });
        return;
      }

      const contentLengthHeader = upstream.headers.get("content-length");
      if (contentLengthHeader && Number(contentLengthHeader) > MAX_CACHE_BYTES) {
        await upstream.body?.cancel().catch(() => {});
        res.status(413).json({ error: "Remote media exceeds maximum proxy size limit (15 MB)" });
        return;
      }

      const buffer = await readUpstreamWithByteCap(upstream, MAX_CACHE_BYTES);
      if (!buffer) {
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
      logger.error("[FederationResolve] Error", { error: err });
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
