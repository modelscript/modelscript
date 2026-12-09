// SPDX-License-Identifier: AGPL-3.0-or-later

import { Router as createRouter, type Request, type Response, type Router } from "express";
import fs from "node:fs";
import path from "node:path";
import { getHttpRequestMetrics } from "../app.js";
import { brokerGetInstancePublicKey, brokerVerifyWebhookHmac, isBrokerEnabled } from "../broker/client.js";
import type { LibraryDatabase } from "../database.js";
import { isEnterpriseEditionActive } from "../ee-loader.js";
import { requireAuth } from "../middleware/auth-middleware.js";
import { registerTypedRoute } from "../middleware/typed-route.js";
import { defaultGitHubSponsorsQuotaService } from "../services/hpc/github-sponsors-quota.js";
import { getSharedSimWorkerPool } from "../services/simulation/sim-worker-pool.js";
import { publicErrorMessage } from "../util/http-error.js";
import {
  deriveInstanceEd25519Keypair,
  isPublicDbModeEnabled,
  resolveGeoCountryMinCount,
  resolveGeoRegionMinCount,
  resolvePublicDbIntervalHours,
  resolvePublicDbRetentionCount,
  verifyPublicDbSafety,
} from "../util/public-db-mode.js";

const EXPORTABLE_ANALYTICS_TABLES = [
  "page_views_daily",
  "page_location_stats_daily",
  "package_downloads_daily",
  "page_referrers_daily",
  "site_traffic_daily",
  "commons_activity_daily",
  "client_errors_daily",
] as const;

type ExportableAnalyticsTable = (typeof EXPORTABLE_ANALYTICS_TABLES)[number];

function escapeCsvCell(val: string | number | null | undefined): string {
  const s = val === null || val === undefined ? "" : String(val);
  if (/[",\r\n]/.test(s)) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

function formatAnalyticsRowsAsCsv(rows: Record<string, string | number>[]): string {
  if (rows.length === 0) return "";
  const headers = Object.keys(rows[0]!);
  const lines = [headers.map((h) => escapeCsvCell(h)).join(",")];
  for (const row of rows) {
    lines.push(headers.map((h) => escapeCsvCell(row[h])).join(","));
  }
  return lines.join("\r\n") + "\r\n";
}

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
      const report = verifyPublicDbSafety(database.db);
      res.json({
        enabled,
        secretsPolicy: "none",
        cryptoPolicy: "integrity-and-authentication-only",
        jwksUrl: "/.well-known/jwks.json",
        publicKeyUrl: "/api/v1/public-db/public-key.pem",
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
   * GET /api/v1/public-db/public-key.pem
   * Exposes the instance's Ed25519 public key for offline snapshot and webhook verification.
   */
  router.get("/public-key.pem", async (_req: Request, res: Response): Promise<void> => {
    try {
      const publicKey = isBrokerEnabled()
        ? (await brokerGetInstancePublicKey()).publicKeyPem
        : deriveInstanceEd25519Keypair().publicKey;
      res.setHeader("Content-Type", "application/x-pem-file; charset=utf-8");
      res.setHeader("Cache-Control", "public, max-age=300");
      res.status(200).send(publicKey);
    } catch (err: unknown) {
      res.status(500).json({ error: publicErrorMessage(err, "Failed to export instance Ed25519 public key") });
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
        sigUrl: cdnBase ? `${cdnBase}/${snap.fileName}.sig` : `/api/v1/public-db/snapshots/${snap.fileName}.sig`,
      }));
      const fullArchives = database.listPublicDbZipSnapshots().map((snap) => ({
        ...snap,
        downloadUrl: cdnBase ? `${cdnBase}/${snap.fileName}` : `/api/v1/public-db/snapshots/${snap.fileName}`,
        sha256Url: cdnBase
          ? `${cdnBase}/${snap.fileName}.sha256`
          : `/api/v1/public-db/snapshots/${snap.fileName}.sha256`,
        sigUrl: cdnBase ? `${cdnBase}/${snap.fileName}.sig` : `/api/v1/public-db/snapshots/${snap.fileName}.sig`,
      }));
      res.json({ snapshots, fullArchives });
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
   * GET /api/v1/public-db/latest.db.gz.sig
   * Returns the detached Ed25519 signature manifest for the latest public snapshot.
   */
  router.get("/latest.db.gz.sig", (_req: Request, res: Response): void => {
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
      const sigPath = database.resolvePublicDbSnapshotPath(`${latest.fileName}.sig`);
      if (!sigPath) {
        res.status(404).json({ error: "Latest public database signature file could not be located." });
        return;
      }
      res.setHeader("Content-Type", "application/json; charset=utf-8");
      res.setHeader("Cache-Control", "public, max-age=300");
      fs.createReadStream(sigPath).pipe(res);
    } catch (err: unknown) {
      res.status(500).json({ error: publicErrorMessage(err, "Failed to read latest public database signature") });
    }
  });

  /**
   * GET /api/v1/public-db/latest.zip
   * Full-data public archive containing modelscript.db + canonical storage files + manifest.json.
   */
  router.get("/latest.zip", (_req: Request, res: Response): void => {
    if (!isPublicDbModeEnabled()) {
      res.status(404).json({ error: "Public-Database Mode is not enabled on this instance." });
      return;
    }
    try {
      const latest = database.listPublicDbZipSnapshots()[0];
      if (!latest) {
        res.status(404).json({ error: "No full public archive is available yet." });
        return;
      }
      const cdnBase = normalizeCdnBaseUrl();
      if (cdnBase) {
        res.redirect(302, `${cdnBase}/${latest.fileName}`);
        return;
      }
      const filePath = database.resolvePublicDbSnapshotPath(latest.fileName);
      if (!filePath) {
        res.status(404).json({ error: "Latest full public archive could not be located." });
        return;
      }
      res.setHeader("Content-Type", "application/zip");
      res.setHeader("Content-Disposition", `attachment; filename="${latest.fileName}"`);
      res.setHeader("X-Content-Sha256", latest.sha256);
      res.setHeader("Cache-Control", "public, max-age=300");
      fs.createReadStream(filePath).pipe(res);
    } catch (err: unknown) {
      res.status(500).json({ error: publicErrorMessage(err, "Failed to download latest full public archive") });
    }
  });

  /**
   * GET /api/v1/public-db/latest.zip.sha256
   */
  router.get("/latest.zip.sha256", (_req: Request, res: Response): void => {
    if (!isPublicDbModeEnabled()) {
      res.status(404).json({ error: "Public-Database Mode is not enabled on this instance." });
      return;
    }
    try {
      const latest = database.listPublicDbZipSnapshots()[0];
      if (!latest) {
        res.status(404).json({ error: "No full public archive is available yet." });
        return;
      }
      res.setHeader("Content-Type", "text/plain; charset=utf-8");
      res.setHeader("Cache-Control", "public, max-age=300");
      res.status(200).send(`${latest.sha256}  ${latest.fileName}\n`);
    } catch (err: unknown) {
      res.status(500).json({ error: publicErrorMessage(err, "Failed to read latest full public archive checksum") });
    }
  });

  /**
   * GET /api/v1/public-db/latest.zip.sig
   */
  router.get("/latest.zip.sig", (_req: Request, res: Response): void => {
    if (!isPublicDbModeEnabled()) {
      res.status(404).json({ error: "Public-Database Mode is not enabled on this instance." });
      return;
    }
    try {
      const latest = database.listPublicDbZipSnapshots()[0];
      if (!latest) {
        res.status(404).json({ error: "No full public archive is available yet." });
        return;
      }
      const sigPath = database.resolvePublicDbSnapshotPath(`${latest.fileName}.sig`);
      if (!sigPath) {
        res.status(404).json({ error: "Latest full public archive signature could not be located." });
        return;
      }
      res.setHeader("Content-Type", "application/json; charset=utf-8");
      res.setHeader("Cache-Control", "public, max-age=300");
      fs.createReadStream(sigPath).pipe(res);
    } catch (err: unknown) {
      res.status(500).json({ error: publicErrorMessage(err, "Failed to read latest full public archive signature") });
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
    const isSignature = baseName.endsWith(".sig");
    const isZip = baseName.endsWith(".zip");
    res.setHeader(
      "Content-Type",
      isSignature
        ? "application/json; charset=utf-8"
        : isChecksum
          ? "text/plain; charset=utf-8"
          : isZip
            ? "application/zip"
            : "application/gzip",
    );
    res.setHeader("Content-Disposition", `attachment; filename="${baseName}"`);
    res.setHeader("Cache-Control", "public, max-age=3600");
    fs.createReadStream(filePath).pipe(res);
  });

  /**
   * GET /api/v1/public-db/sponsors/quota
   * Returns the authenticated user's active GitHub Sponsors HPC tier and monthly usage derived from public jobs.
   */
  router.get("/sponsors/quota", requireAuth, (req: Request, res: Response): void => {
    const userId = req.user!.id;
    const { tier } = defaultGitHubSponsorsQuotaService.getUserTier(database, userId);
    const usage = defaultGitHubSponsorsQuotaService.getMonthlyUsageFromJobs(database, userId);
    res.json({
      edition: isPublicDbModeEnabled() ? "fe" : isEnterpriseEditionActive() ? "ee" : "ce",
      tier: {
        id: tier.id,
        name: tier.name,
        monthlyCpuSeconds: tier.monthlyCpuSeconds,
        monthlyGpuSeconds: tier.monthlyGpuSeconds,
        maxConcurrentJobs: tier.maxConcurrentJobs,
        allowGpu: tier.allowGpu,
      },
      usage,
      sponsorsUrl: process.env["MSX_SPONSORS_URL"]?.trim() || "https://github.com/sponsors/modelscript",
      lastSyncAt: defaultGitHubSponsorsQuotaService.lastSyncAt,
    });
  });

  /**
   * POST /api/v1/public-db/sponsors/webhook
   * GitHub Sponsors webhook handler (in-memory only; never writes sponsorship data to SQLite).
   */
  router.post("/sponsors/webhook", async (req: Request, res: Response): Promise<void> => {
    const reqWithRaw = req as Request & { rawBody?: Buffer | string | undefined };
    const rawPayload = reqWithRaw.rawBody ?? JSON.stringify(req.body ?? {});
    const rawPayloadStr = Buffer.isBuffer(rawPayload) ? rawPayload.toString("utf8") : rawPayload;
    const signatureHeader = req.headers["x-hub-signature-256"] as string | undefined;

    if (isBrokerEnabled()) {
      const valid = await brokerVerifyWebhookHmac({
        provider: "github_sponsors",
        rawBody: rawPayloadStr,
        signature: signatureHeader,
      });
      if (!valid) {
        res.status(401).json({ error: "Invalid GitHub Sponsors webhook signature." });
        return;
      }
    } else {
      const secret = process.env["GITHUB_SPONSORS_WEBHOOK_SECRET"]?.trim();
      if (!secret) {
        res.status(503).json({ error: "GitHub Sponsors webhook secret is not configured." });
        return;
      }

      if (!defaultGitHubSponsorsQuotaService.verifyWebhookSignature(rawPayload, signatureHeader, secret)) {
        res.status(401).json({ error: "Invalid GitHub Sponsors webhook signature." });
        return;
      }
    }

    if (req.headers["x-github-event"] === "ping") {
      res.json({ ok: true, pong: true });
      return;
    }

    const payload =
      req.body && typeof req.body === "object"
        ? (req.body as Record<string, unknown>)
        : (JSON.parse(Buffer.isBuffer(rawPayload) ? rawPayload.toString("utf8") : rawPayload) as Record<
            string,
            unknown
          >);
    const result = defaultGitHubSponsorsQuotaService.applyWebhookEvent(payload);
    res.json({ ok: true, ...result });
  });

  /**
   * GET /api/v1/public-db/analytics
   * Public, unauthenticated, k-anonymized open-commons analytics summary in Public-Database Mode.
   */
  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: "/api/v1/public-db",
      path: "/analytics",
      summary: "Get public open-commons aggregate analytics summary",
      tags: ["public-db", "analytics"],
      query: {
        type: "object",
        properties: {
          days: { type: "string" },
          surface: { type: "string", enum: ["all", "web", "docs"] as const },
        },
      } as const,
      responses: {
        200: {
          description: "K-anonymized public open-commons analytics summary",
          schema: {
            type: "object",
            properties: {
              days: { type: "number", required: true },
              surface: { type: "string", enum: ["all", "web", "docs"] as const, required: true },
              totals: {
                type: "object",
                required: true,
                properties: {
                  totalViews: { type: "number", required: true },
                  uniqueViews: { type: "number", required: true },
                  siteUniqueViews: { type: "number", required: true },
                  avgDailyUniqueViews: { type: "number", required: true },
                  webViews: { type: "number", required: true },
                  docsViews: { type: "number", required: true },
                  totalPostViews: { type: "number", required: true },
                  totalPackageDownloads: { type: "number", required: true },
                },
              },
              trafficByClass: {
                type: "object",
                required: true,
                properties: {
                  human: { type: "number", required: true },
                  bot: { type: "number", required: true },
                  automated: { type: "number", required: true },
                },
              },
              ecosystem: {
                type: "object",
                required: true,
                properties: {
                  users: { type: "number", required: true },
                  posts: { type: "number", required: true },
                  packages: { type: "number", required: true },
                  repositories: { type: "number", required: true },
                  spaces: { type: "number", required: true },
                },
              },
              dailySeries: {
                type: "array",
                required: true,
                items: {
                  type: "object",
                  properties: {
                    day: { type: "string", required: true },
                    views: { type: "number", required: true },
                    uniqueViews: { type: "number", required: true },
                    siteUniqueViews: { type: "number", required: true },
                    botViews: { type: "number", required: true },
                  },
                },
              },
              topPages: {
                type: "array",
                required: true,
                items: {
                  type: "object",
                  properties: {
                    surface: { type: "string", enum: ["web", "docs"] as const, required: true },
                    path: { type: "string", required: true },
                    views: { type: "number", required: true },
                    uniqueViews: { type: "number", required: true },
                  },
                },
              },
              topReferrers: {
                type: "array",
                required: true,
                items: {
                  type: "object",
                  properties: {
                    referrerHost: { type: "string", required: true },
                    views: { type: "number", required: true },
                  },
                },
              },
              countryBreakdown: {
                type: "array",
                required: true,
                items: {
                  type: "object",
                  properties: {
                    countryCode: { type: "string", required: true },
                    views: { type: "number", required: true },
                  },
                },
              },
              regionBreakdown: {
                type: "array",
                required: true,
                items: {
                  type: "object",
                  properties: {
                    countryCode: { type: "string", required: true },
                    region: { type: "string", required: true },
                    views: { type: "number", required: true },
                  },
                },
              },
              commonsActivity: {
                type: "array",
                required: true,
                items: {
                  type: "object",
                  properties: {
                    metricKey: { type: "string", required: true },
                    dimension: { type: "string", required: true },
                    count: { type: "number", required: true },
                  },
                },
              },
              clientErrors: {
                type: "array",
                required: true,
                items: {
                  type: "object",
                  properties: {
                    errorName: { type: "string", required: true },
                    path: { type: "string", required: true },
                    occurrences: { type: "number", required: true },
                  },
                },
              },
              methodology: {
                type: "object",
                required: true,
                properties: {
                  cookieless: { type: "boolean", required: true },
                  rawIpPersisted: { type: "boolean", required: true },
                  gpcDntPolicy: { type: "string", required: true },
                  geoRegionMinCount: { type: "number", required: true },
                  geoCountryMinCount: { type: "number", required: true },
                  license: { type: "string", required: true },
                },
              },
            },
          } as const,
        },
      },
    },
    ({ query, res, send }) => {
      if (!isPublicDbModeEnabled()) {
        res.status(404).json({ error: "Public-Database Mode is not enabled on this instance." });
        return;
      }
      try {
        const days = Math.min(365, Math.max(1, parseInt(query.days ?? "", 10) || 30));
        const rawSurface = query.surface;
        const surface = rawSurface === "web" || rawSurface === "docs" ? rawSurface : undefined;

        const summary = database.getPageAnalyticsSummary(days, surface, { kAnonymize: true });
        const diag = database.getSystemDiagnostics();
        let spacesCount = 0;
        try {
          const row = database.db.prepare(`SELECT COUNT(*) AS c FROM spaces`).get() as { c: number } | undefined;
          spacesCount = row?.c ?? 0;
        } catch {
          // Best-effort spaces count
        }

        res.setHeader("Cache-Control", "public, max-age=300");
        send(200, {
          days,
          surface: surface || "all",
          totals: {
            totalViews: summary.totalViews,
            uniqueViews: summary.uniqueVisitors,
            siteUniqueViews: summary.siteUniqueVisitors,
            avgDailyUniqueViews: summary.avgDailyUniqueVisitors,
            webViews: summary.webViews,
            docsViews: summary.docsViews,
            totalPostViews: summary.postViewsTotal,
            totalPackageDownloads: summary.packageDownloadsTotal,
          },
          trafficByClass: summary.trafficByClass,
          ecosystem: {
            users: diag.counts.users,
            posts: diag.counts.posts,
            packages: diag.counts.packages,
            repositories: diag.counts.repositories,
            spaces: spacesCount,
          },
          dailySeries: summary.daily.map((d) => ({
            day: d.date,
            views: d.views,
            uniqueViews: d.uniqueVisitors,
            siteUniqueViews: d.siteUniqueVisitors,
            botViews: d.botViews,
          })),
          topPages: summary.topPages.map((p) => ({
            surface: p.surface,
            path: p.path,
            views: p.views,
            uniqueViews: p.uniqueVisitors,
          })),
          topReferrers: summary.topReferrers,
          countryBreakdown: summary.locationStats.map((c) => ({
            countryCode: c.country,
            views: c.views,
          })),
          regionBreakdown: summary.regionStats.map((r) => ({
            countryCode: r.country,
            region: r.region,
            views: r.views,
          })),
          commonsActivity: summary.commonsActivity,
          clientErrors: summary.clientErrors,
          methodology: {
            cookieless: true,
            rawIpPersisted: false,
            gpcDntPolicy: "counted-as-cookieless-aggregate",
            geoRegionMinCount: resolveGeoRegionMinCount(),
            geoCountryMinCount: resolveGeoCountryMinCount(),
            license: "CC0-1.0",
          },
        });
      } catch (err: unknown) {
        res.status(500).json({ error: publicErrorMessage(err, "Failed to compute public analytics summary") });
      }
    },
  );

  /**
   * GET /api/v1/public-db/analytics/export
   * Lightweight standalone CSV or JSON export of a k-anonymized analytics rollup table (CC0-1.0).
   */
  router.get("/analytics/export", (req: Request, res: Response): void => {
    if (!isPublicDbModeEnabled()) {
      res.status(404).json({ error: "Public-Database Mode is not enabled on this instance." });
      return;
    }
    try {
      const rawTable = typeof req.query["table"] === "string" ? req.query["table"].trim() : "page_views_daily";
      if (!EXPORTABLE_ANALYTICS_TABLES.includes(rawTable as ExportableAnalyticsTable)) {
        res.status(400).json({
          error: `Invalid analytics export table '${rawTable}'. Allowed: ${EXPORTABLE_ANALYTICS_TABLES.join(", ")}`,
        });
        return;
      }
      const table = rawTable as ExportableAnalyticsTable;
      const format = req.query["format"] === "csv" ? "csv" : "json";
      const rawDays = typeof req.query["days"] === "string" ? parseInt(req.query["days"], 10) : 90;
      const days = Math.min(365, Math.max(1, Number.isFinite(rawDays) ? rawDays : 90));

      const rows = database.exportAnalyticsTable(table, days, { kAnonymize: true });
      res.setHeader("Cache-Control", "public, max-age=300");

      if (format === "csv") {
        const csv = formatAnalyticsRowsAsCsv(rows);
        res.setHeader("Content-Type", "text/csv; charset=utf-8");
        res.setHeader("Content-Disposition", `attachment; filename="modelscript-${table}-${days}d.csv"`);
        res.status(200).send(csv);
        return;
      }

      res.setHeader("Content-Type", "application/json; charset=utf-8");
      res.setHeader("Content-Disposition", `attachment; filename="modelscript-${table}-${days}d.json"`);
      res.status(200).json({
        table,
        days,
        license: "CC0-1.0",
        kAnonymized: true,
        count: rows.length,
        rows,
      });
    } catch (err: unknown) {
      res.status(500).json({ error: publicErrorMessage(err, "Failed to export analytics table") });
    }
  });

  /**
   * GET /api/v1/public-db/metrics
   * Public sanitized Prometheus metrics endpoint for open-commons observability (excludes moderation/host internals).
   */
  router.get("/metrics", (_req: Request, res: Response): void => {
    if (!isPublicDbModeEnabled()) {
      res.status(404).json({ error: "Public-Database Mode is not enabled on this instance." });
      return;
    }
    try {
      const diag = database.getSystemDiagnostics();
      const httpMetrics = getHttpRequestMetrics();
      const simWorkerStats = getSharedSimWorkerPool().getStats();
      const uptime = Math.floor(process.uptime());

      const lines = [
        "# HELP modelscript_uptime_seconds Process uptime in seconds",
        "# TYPE modelscript_uptime_seconds gauge",
        `modelscript_uptime_seconds ${uptime}`,
        "# HELP modelscript_http_requests_total Total HTTP requests handled by the API server",
        "# TYPE modelscript_http_requests_total counter",
        `modelscript_http_requests_total ${httpMetrics.totalRequests}`,
        "# HELP modelscript_http_requests_errors_total Total HTTP error responses by class",
        "# TYPE modelscript_http_requests_errors_total counter",
        `modelscript_http_requests_errors_total{class="4xx"} ${httpMetrics.clientErrors4xx}`,
        `modelscript_http_requests_errors_total{class="5xx"} ${httpMetrics.serverErrors5xx}`,
        "# HELP modelscript_http_request_duration_ms_avg Average HTTP request latency in milliseconds",
        "# TYPE modelscript_http_request_duration_ms_avg gauge",
        `modelscript_http_request_duration_ms_avg ${httpMetrics.avgLatencyMs.toFixed(2)}`,
        "# HELP modelscript_db_size_bytes SQLite main database file size in bytes",
        "# TYPE modelscript_db_size_bytes gauge",
        `modelscript_db_size_bytes ${diag.dbSizeBytes}`,
        "# HELP modelscript_users_total Total public accounts",
        "# TYPE modelscript_users_total gauge",
        `modelscript_users_total ${diag.counts.users}`,
        "# HELP modelscript_posts_total Total public social posts",
        "# TYPE modelscript_posts_total gauge",
        `modelscript_posts_total ${diag.counts.posts}`,
        "# HELP modelscript_packages_total Total published registry packages",
        "# TYPE modelscript_packages_total gauge",
        `modelscript_packages_total ${diag.counts.packages}`,
        "# HELP modelscript_jobs_total Public compute jobs by status",
        "# TYPE modelscript_jobs_total gauge",
        `modelscript_jobs_total{status="pending"} ${diag.jobQueue.pending}`,
        `modelscript_jobs_total{status="running"} ${diag.jobQueue.running}`,
        `modelscript_jobs_total{status="completed"} ${diag.jobQueue.completed}`,
        `modelscript_jobs_total{status="failed"} ${diag.jobQueue.failed}`,
        "# HELP modelscript_sim_worker_active_tasks Number of currently active simulation worker tasks",
        "# TYPE modelscript_sim_worker_active_tasks gauge",
        `modelscript_sim_worker_active_tasks ${simWorkerStats.activeTasks}`,
        "# HELP modelscript_sim_worker_queued_tasks Number of queued simulation worker tasks",
        "# TYPE modelscript_sim_worker_queued_tasks gauge",
        `modelscript_sim_worker_queued_tasks ${simWorkerStats.queuedTasks}`,
        "# HELP modelscript_sim_worker_timeouts_total Total simulation worker tasks terminated due to timeout",
        "# TYPE modelscript_sim_worker_timeouts_total counter",
        `modelscript_sim_worker_timeouts_total ${simWorkerStats.timeouts}`,
        "",
      ];

      res.setHeader("Cache-Control", "public, max-age=60");
      res.setHeader("Content-Type", "text/plain; version=0.0.4; charset=utf-8");
      res.status(200).send(lines.join("\n"));
    } catch (err: unknown) {
      res.status(500).json({ error: publicErrorMessage(err, "Failed to export public Prometheus metrics") });
    }
  });

  return router;
}
