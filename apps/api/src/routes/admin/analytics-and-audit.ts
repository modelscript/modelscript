// SPDX-License-Identifier: AGPL-3.0-or-later

import express, { type Request, type Response, type Router } from "express";
import { socialEngageLimiter } from "../../middleware/rate-limiter.js";
import { registerTypedRoute } from "../../middleware/typed-route.js";
import { locationService } from "../../services/location.js";
import { getClientIp } from "../../util/client-ip.js";
import { publicErrorMessage } from "../../util/http-error.js";
import { logger } from "../../util/logger.js";
import { AUTH_SECURITY } from "../openapi/schemas.js";
import { adminAuth, auditorAuth, type AdminRouteContext } from "./admin-helpers.js";

const AUDIT_LOG_SCHEMA = {
  type: "object",
  properties: {
    id: { type: "number", required: true },
    actor_id: { type: "number", required: true, nullable: true },
    action: { type: "string", required: true },
    resource_type: { type: "string", required: true },
    resource_id: { type: "string", required: true, nullable: true },
    ip_address: { type: "string", required: true, nullable: true },
    details: { type: "string", required: true, nullable: true },
    prev_hash: { type: "string", nullable: true },
    entry_hash: { type: "string", nullable: true },
    created_at: { type: "string", required: true },
    actor_username: { type: "string", nullable: true },
  },
} as const;

export function createAnalyticsAndAuditRouter({
  database,
  featureFlagService,
  verifyAdminSudo,
}: AdminRouteContext): Router {
  const router = express.Router();

  const isAnalyticsEnabled = (): boolean => {
    if (featureFlagService) {
      return featureFlagService.isEnabled("analytics_api", null);
    }
    const envVal = process.env["FEATURE_FLAG_ANALYTICS_API"]?.toLowerCase().trim();
    if (envVal === "true" || envVal === "1") return true;
    if (envVal === "false" || envVal === "0") return false;
    return process.env["NODE_ENV"] === "test" && process.env["FEATURE_FLAG_TEST_STRICT"] !== "true";
  };

  const requireAnalyticsEnabled = (_req: Request, res: Response, next: express.NextFunction): void => {
    if (!isAnalyticsEnabled()) {
      res.status(404).json({ error: "Analytics API is disabled" });
      return;
    }
    next();
  };

  // ── Audit Logs ──

  /**
   * GET /api/v1/admin/audit-logs
   */
  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: "/api/v1",
      path: "/admin/audit-logs",
      summary: "List administrative audit log entries",
      tags: ["admin"],
      security: AUTH_SECURITY,
      middleware: [auditorAuth],
      query: {
        type: "object",
        properties: {
          action: { type: "string" },
          resourceType: { type: "string" },
          limit: { type: "string" },
          offset: { type: "string" },
        },
      } as const,
      responses: {
        200: {
          description: "Paginated audit logs",
          schema: {
            type: "object",
            properties: {
              logs: { type: "array", required: true, items: AUDIT_LOG_SCHEMA },
              count: { type: "number", required: true },
              total: { type: "number", required: true },
              limit: { type: "number", required: true },
              offset: { type: "number", required: true },
            },
          } as const,
        },
      },
    },
    ({ query, res, send }) => {
      try {
        const action = typeof query.action === "string" ? query.action : undefined;
        const resourceType = typeof query.resourceType === "string" ? query.resourceType : undefined;
        const limit = Math.min(200, Math.max(1, parseInt(query.limit ?? "", 10) || 50));
        const offset = Math.max(0, parseInt(query.offset ?? "", 10) || 0);

        const logs = database.getAuditLogs(limit, offset, action, resourceType);
        const total = database.getAuditLogsCount(action, resourceType);
        send(200, { logs, count: logs.length, total, limit, offset });
      } catch (err: unknown) {
        logger.error("[AdminRouter] GET /admin/audit-logs error", { error: err });
        res.status(500).json({ error: publicErrorMessage(err, "Failed to fetch audit logs") });
      }
    },
  );

  /**
   * GET /api/v1/admin/audit-logs/verify
   * Verifies the cryptographic SHA-256 hash chain across audit_logs
   */
  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: "/api/v1",
      path: "/admin/audit-logs/verify",
      summary: "Verify audit log cryptographic hash chain",
      tags: ["admin"],
      security: AUTH_SECURITY,
      middleware: [auditorAuth],
      responses: {
        200: {
          description: "Audit log hash chain verification result",
          schema: {
            type: "object",
            properties: {
              valid: { type: "boolean", required: true },
              totalEntries: { type: "number", required: true },
              verifiedEntries: { type: "number", required: true },
              headHash: { type: "string", required: true, nullable: true },
              brokenAtId: { type: "number" },
            },
          } as const,
        },
      },
    },
    ({ res, send }) => {
      try {
        const result = database.verifyAuditLogChain();
        send(200, result);
      } catch (err: unknown) {
        logger.error("[AdminRouter] GET /admin/audit-logs/verify error", { error: err });
        res.status(500).json({ error: publicErrorMessage(err, "Failed to verify audit log hash chain") });
      }
    },
  );

  /**
   * POST /api/v1/admin/audit-logs/redact-expired
   * Redacts raw IP addresses on audit log entries older than retentionDays while preserving the SHA-256 hash chain
   */
  registerTypedRoute(
    router,
    {
      method: "post",
      mountPath: "/api/v1",
      path: "/admin/audit-logs/redact-expired",
      summary: "Redact expired audit log IP addresses",
      tags: ["admin"],
      security: AUTH_SECURITY,
      middleware: [adminAuth, express.json(), verifyAdminSudo],
      query: {
        type: "object",
        properties: {
          retentionDays: { type: "string" },
        },
      } as const,
      body: {
        type: "object",
        properties: {
          retentionDays: { type: "number" },
        },
      } as const,
      responses: {
        200: {
          description: "Audit log IP redaction summary",
          schema: {
            type: "object",
            properties: {
              success: { type: "boolean", required: true },
              retentionDays: { type: "number", required: true },
              deletedCount: { type: "number", required: true },
              redactedCount: { type: "number", required: true },
              redactedAuditIps: { type: "number", required: true },
              chainValid: { type: "boolean", required: true },
            },
          } as const,
        },
      },
    },
    ({ req, query, body, res, send }) => {
      try {
        const rawDays = body?.retentionDays !== undefined ? body.retentionDays : query.retentionDays;
        let retentionDays = 30;
        if (rawDays !== undefined) {
          const parsed = typeof rawDays === "number" ? rawDays : Number(String(rawDays).trim());
          if (
            rawDays === null ||
            typeof rawDays === "boolean" ||
            String(rawDays).trim() === "" ||
            !Number.isInteger(parsed) ||
            parsed < 0 ||
            parsed > 36500
          ) {
            res.status(400).json({ error: "retentionDays must be an integer >= 0" });
            return;
          }
          retentionDays = parsed;
        }
        const result = database.purgeExpiredLogs(retentionDays);
        database.logAudit({
          actorId: req.user?.id || null,
          action: "admin.audit_logs_redacted",
          resourceType: "audit_log",
          resourceId: `retention:${retentionDays}d`,
          ipAddress: getClientIp(req),
          details: { retentionDays, ...result },
        });
        const verification = database.verifyAuditLogChain();
        send(200, {
          success: true,
          retentionDays,
          ...result,
          redactedAuditIps: result.redactedCount,
          chainValid: verification.valid,
        });
      } catch (err: unknown) {
        logger.error("[AdminRouter] POST /admin/audit-logs/redact-expired error", { error: err });
        res.status(500).json({ error: publicErrorMessage(err, "Failed to redact expired audit log IPs") });
      }
    },
  );

  // ── Unified First-Party Page View Analytics (Web App & Docs) ──

  /**
   * POST /api/v1/analytics/pageview
   * Public intake for privacy-preserving first-party page view beacons from apps/web and apps/docs.
   * Resolves country/region in memory and immediately scrubs raw IP addresses.
   */
  registerTypedRoute(
    router,
    {
      method: "post",
      mountPath: "/api/v1",
      path: "/analytics/pageview",
      summary: "Record a privacy-preserving first-party page view beacon",
      tags: ["analytics"],
      middleware: [
        socialEngageLimiter,
        requireAnalyticsEnabled,
        express.text({ type: ["application/json", "text/plain"], limit: "8kb" }),
      ],
      validateRequestBody: false, // Body arrives as raw text/plain or JSON string parsed manually in handler
      body: {
        type: "object",
        properties: {
          path: { type: "string" },
          surface: { type: "string", enum: ["web", "docs"] as const },
          referrer: { type: "string" },
        },
      } as const,
      responses: {
        202: {
          description: "Page view beacon accepted",
          schema: {
            type: "object",
            properties: {
              success: { type: "boolean", required: true },
              counted: { type: "boolean", required: true },
              ignored: { type: "string" },
              surface: { type: "string", enum: ["web", "docs"] as const },
              path: { type: "string" },
              isUnique: { type: "boolean" },
              isUniqueVisitor: { type: "boolean" },
            },
          } as const,
        },
      },
    },
    ({ req, res, send }) => {
      try {
        const ua = req.headers["user-agent"] as string | undefined;
        const trafficClass = locationService.classifyTrafficUserAgent(ua);

        const rawBody: unknown = req.body;
        let parsedBody: Record<string, unknown> = {};
        if (typeof rawBody === "string" && rawBody.trim()) {
          let decoded: unknown;
          try {
            decoded = JSON.parse(rawBody);
          } catch {
            decoded = { path: rawBody.trim() };
          }
          if (!decoded || typeof decoded !== "object" || Array.isArray(decoded)) {
            res.status(400).json({ error: "Malformed pageview payload" });
            return;
          }
          parsedBody = decoded as Record<string, unknown>;
        } else if (rawBody && typeof rawBody === "object" && !Array.isArray(rawBody)) {
          parsedBody = rawBody as Record<string, unknown>;
        } else if (rawBody !== undefined && rawBody !== "") {
          res.status(400).json({ error: "Malformed pageview payload" });
          return;
        }

        const rawPath =
          typeof parsedBody["path"] === "string" && parsedBody["path"].trim() ? parsedBody["path"].trim() : "/";
        const cleanPath = (rawPath.split("?")[0]?.split("#")[0] || "/").slice(0, 512);
        const scannerProbeRe =
          /(?:^|\/)\.(?!well-known(?:\/|$))[^/]*|\.(?:php|asp|aspx|jsp|cgi|env|swp|swo|bak|sql|ini|sh)(?:\/|$)|^\/(?:maintenance\.html|wp-admin|wp-login(?:\.php)?|wp-content|wp-includes|xmlrpc\.php|phpmyadmin|pma|adminer)(?:\/|$)/i;
        if (scannerProbeRe.test(cleanPath)) {
          send(202, { success: true, counted: false, ignored: "scanner_probe" });
          return;
        }
        const docsPrefixRe =
          /^\/(docs|guide|architecture|algorithms|cli|languages|reference|industries|modelscript|pricing)(\/|$)/i;
        const surface: "web" | "docs" =
          parsedBody["surface"] === "docs" || (parsedBody["surface"] !== "web" && docsPrefixRe.test(cleanPath))
            ? "docs"
            : "web";

        const isSiteUniqueVisitor = locationService.checkAndMarkUniqueHit(req, `site:${trafficClass}:${surface}`);
        const isAllSurfaceUniqueVisitor = locationService.checkAndMarkUniqueHit(req, `site:${trafficClass}:all`);

        if (trafficClass !== "human") {
          database.recordPageView({
            surface,
            path: cleanPath,
            trafficClass,
            isSiteUniqueVisitor,
            isAllSurfaceUniqueVisitor,
          });
          send(202, { success: true, counted: false, ignored: trafficClass });
          return;
        }

        const isUniqueVisitor = locationService.checkAndMarkUniqueHit(req, `page:${surface}:${cleanPath}`);
        const { countryCode, regionCode } = locationService.resolveRequestGeo(req);
        const rawReferrer =
          typeof parsedBody["referrer"] === "string"
            ? parsedBody["referrer"]
            : (req.headers["referer"] as string | undefined);
        const referrerHost = locationService.normalizeReferrerHost(
          rawReferrer,
          req.hostname ? [req.hostname] : undefined,
        );

        database.recordPageView({
          surface,
          path: cleanPath,
          trafficClass: "human",
          isUniqueVisitor,
          isSiteUniqueVisitor,
          isAllSurfaceUniqueVisitor,
          referrerHost,
          countryCode,
          regionCode,
        });

        send(202, {
          success: true,
          counted: true,
          surface,
          path: cleanPath,
          isUnique: isUniqueVisitor,
          isUniqueVisitor,
        });
      } catch (err: unknown) {
        logger.error("[Analytics] POST /analytics/pageview error", { error: err });
        res.status(500).json({ error: publicErrorMessage(err, "Failed to record page view") });
      }
    },
  );

  /**
   * POST /api/v1/analytics/client-error
   * Lightweight, privacy-preserving intake for ErrorBoundary / WASM crash beacons from apps/web.
   * Logs bounded structured diagnostics without storing IP addresses or user PII.
   */
  registerTypedRoute(
    router,
    {
      method: "post",
      mountPath: "/api/v1",
      path: "/analytics/client-error",
      summary: "Report a bounded client-side error beacon",
      tags: ["analytics"],
      middleware: [
        socialEngageLimiter,
        requireAnalyticsEnabled,
        express.text({ type: ["application/json", "text/plain"], limit: "8kb" }),
      ],
      validateRequestBody: false, // Body arrives as raw text/plain or JSON string parsed manually in handler
      body: {
        type: "object",
        properties: {
          name: { type: "string" },
          message: { type: "string" },
          path: { type: "string" },
          stack: { type: "string" },
          componentStack: { type: "string" },
        },
      } as const,
      responses: {
        202: {
          description: "Client error beacon accepted",
          schema: {
            type: "object",
            properties: {
              success: { type: "boolean", required: true },
              recorded: { type: "boolean", required: true },
            },
          } as const,
        },
      },
    },
    ({ req, res, send }) => {
      try {
        const rawBody: unknown = req.body;
        let parsedBody: Record<string, unknown> = {};
        if (typeof rawBody === "string" && rawBody.trim()) {
          const decoded: unknown = JSON.parse(rawBody);
          if (!decoded || typeof decoded !== "object" || Array.isArray(decoded)) {
            res.status(400).json({ error: "Malformed client error report" });
            return;
          }
          parsedBody = decoded as Record<string, unknown>;
        } else if (rawBody && typeof rawBody === "object" && !Array.isArray(rawBody)) {
          parsedBody = rawBody as Record<string, unknown>;
        }

        const report = {
          name: typeof parsedBody["name"] === "string" ? parsedBody["name"].slice(0, 128) : "Error",
          message:
            typeof parsedBody["message"] === "string" ? parsedBody["message"].slice(0, 500) : "Unknown client error",
          path: typeof parsedBody["path"] === "string" ? parsedBody["path"].slice(0, 256) : "/",
          stack: typeof parsedBody["stack"] === "string" ? parsedBody["stack"].slice(0, 1500) : undefined,
          componentStack:
            typeof parsedBody["componentStack"] === "string" ? parsedBody["componentStack"].slice(0, 1000) : undefined,
          ua: typeof req.headers["user-agent"] === "string" ? req.headers["user-agent"].slice(0, 200) : undefined,
        };
        database.recordClientError(report.name, report.path);
        if (process.env["NODE_ENV"] !== "test") {
          logger.error("[ClientError]", { report });
        }
        send(202, { success: true, recorded: true });
      } catch {
        res.status(400).json({ error: "Malformed client error report" });
      }
    },
  );

  /**
   * GET /api/v1/admin/analytics
   * Retrieves aggregated first-party page view analytics, top pages, and scrubbed geographic heatmaps
   */
  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: "/api/v1",
      path: "/admin/analytics",
      summary: "Get aggregated first-party page view analytics",
      tags: ["admin"],
      security: AUTH_SECURITY,
      middleware: [requireAnalyticsEnabled, auditorAuth],
      query: {
        type: "object",
        properties: {
          days: { type: "string" },
          surface: { type: "string", enum: ["all", "web", "docs"] as const },
        },
      } as const,
      responses: {
        200: {
          description: "Aggregated first-party analytics summary",
          schema: {
            type: "object",
            properties: {
              totalViews: { type: "number", required: true },
              uniqueVisitors: { type: "number", required: true },
              siteUniqueVisitors: { type: "number" },
              avgDailyUniqueVisitors: { type: "number" },
              webViews: { type: "number", required: true },
              docsViews: { type: "number", required: true },
              postViewsTotal: { type: "number", required: true },
              packageDownloadsTotal: { type: "number", required: true },
              trafficByClass: {
                type: "object",
                properties: {
                  human: { type: "number", required: true },
                  bot: { type: "number", required: true },
                  automated: { type: "number", required: true },
                },
              },
              daily: {
                type: "array",
                required: true,
                items: {
                  type: "object",
                  properties: {
                    date: { type: "string", required: true },
                    views: { type: "number", required: true },
                    uniqueVisitors: { type: "number", required: true },
                    siteUniqueVisitors: { type: "number" },
                    botViews: { type: "number" },
                    webViews: { type: "number", required: true },
                    docsViews: { type: "number", required: true },
                  },
                },
              },
              topReferrers: {
                type: "array",
                items: {
                  type: "object",
                  properties: {
                    referrerHost: { type: "string", required: true },
                    views: { type: "number", required: true },
                  },
                },
              },
              clientErrors: {
                type: "array",
                items: {
                  type: "object",
                  properties: {
                    errorName: { type: "string", required: true },
                    path: { type: "string", required: true },
                    occurrences: { type: "number", required: true },
                  },
                },
              },
              commonsActivity: {
                type: "array",
                items: {
                  type: "object",
                  properties: {
                    metricKey: { type: "string", required: true },
                    dimension: { type: "string", required: true },
                    count: { type: "number", required: true },
                  },
                },
              },
              locationStats: {
                type: "array",
                required: true,
                items: {
                  type: "object",
                  properties: {
                    country: { type: "string", required: true },
                    views: { type: "number", required: true },
                  },
                },
              },
              regionStats: {
                type: "array",
                required: true,
                items: {
                  type: "object",
                  properties: {
                    country: { type: "string", required: true },
                    region: { type: "string", required: true },
                    views: { type: "number", required: true },
                  },
                },
              },
              days: { type: "number", required: true },
              surface: { type: "string", enum: ["all", "web", "docs"] as const, required: true },
              geoipConfigured: { type: "boolean", required: true },
              geolocation: {
                type: "object",
                required: true,
                properties: {
                  dbLoaded: { type: "boolean", required: true },
                  fallbackActive: { type: "boolean", required: true },
                },
              },
              totals: {
                type: "object",
                required: true,
                properties: {
                  totalViews: { type: "number", required: true },
                  uniqueViews: { type: "number", required: true },
                  siteUniqueViews: { type: "number" },
                  avgDailyUniqueViews: { type: "number" },
                  webViews: { type: "number", required: true },
                  docsViews: { type: "number", required: true },
                  totalPostViews: { type: "number", required: true },
                  totalPackageDownloads: { type: "number", required: true },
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
                    siteUniqueViews: { type: "number" },
                    botViews: { type: "number" },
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
                    uniqueVisitors: { type: "number", required: true },
                    uniqueViews: { type: "number", required: true },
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
            },
          } as const,
        },
      },
    },
    ({ query, res, send }) => {
      try {
        const days = Math.min(365, Math.max(1, parseInt(query.days ?? "", 10) || 30));
        const rawSurface = query.surface;
        const surface = rawSurface === "web" || rawSurface === "docs" ? rawSurface : undefined;

        const summary = database.getPageAnalyticsSummary(days, surface);
        const geoipConfigured = locationService.isReady();
        send(200, {
          ...summary,
          days,
          surface: surface || "all",
          geoipConfigured,
          geolocation: {
            dbLoaded: geoipConfigured,
            fallbackActive: !geoipConfigured,
          },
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
          dailySeries: summary.daily.map((d) => ({
            day: d.date,
            views: d.views,
            uniqueViews: d.uniqueVisitors,
            siteUniqueViews: d.siteUniqueVisitors,
            botViews: d.botViews,
          })),
          topPages: summary.topPages.map((p) => ({
            ...p,
            uniqueViews: p.uniqueVisitors,
          })),
          countryBreakdown: summary.locationStats.map((c) => ({
            countryCode: c.country,
            views: c.views,
          })),
          regionBreakdown: summary.regionStats.map((r) => ({
            countryCode: r.country,
            region: r.region,
            views: r.views,
          })),
        });
      } catch (err: unknown) {
        logger.error("[AdminRouter] GET /admin/analytics error", { error: err });
        res.status(500).json({ error: publicErrorMessage(err, "Failed to fetch analytics summary") });
      }
    },
  );

  /**
   * POST /api/v1/admin/analytics/prune
   * Prunes aggregated page view records older than `retainDays`
   */
  registerTypedRoute(
    router,
    {
      method: "post",
      mountPath: "/api/v1",
      path: "/admin/analytics/prune",
      summary: "Prune aggregated page view analytics records",
      tags: ["admin"],
      security: AUTH_SECURITY,
      middleware: [requireAnalyticsEnabled, adminAuth, express.json(), verifyAdminSudo],
      query: {
        type: "object",
        properties: {
          retainDays: { type: "string" },
        },
      } as const,
      body: {
        type: "object",
        properties: {
          retainDays: { type: "number" },
        },
      } as const,
      responses: {
        200: {
          description: "Analytics prune summary",
          schema: {
            type: "object",
            properties: {
              success: { type: "boolean", required: true },
              retainDays: { type: "number", required: true },
              deletedDailyRows: { type: "number", required: true },
              deletedLocationRows: { type: "number", required: true },
              cutoffDate: { type: "string", required: true },
            },
          } as const,
        },
      },
    },
    ({ req, query, body, res, send }) => {
      try {
        const rawRetain = body?.retainDays !== undefined ? body.retainDays : query.retainDays;
        let retainDays = 90;
        if (rawRetain !== undefined) {
          const parsed = typeof rawRetain === "number" ? rawRetain : Number(String(rawRetain).trim());
          if (String(rawRetain).trim() === "" || !Number.isInteger(parsed) || parsed < 1 || parsed > 36500) {
            res.status(400).json({ error: "retainDays must be an integer >= 1" });
            return;
          }
          retainDays = parsed;
        }

        const result = database.prunePageAnalytics(retainDays);

        database.logAudit({
          actorId: req.user?.id || null,
          action: "analytics_pruned",
          resourceType: "page_analytics",
          resourceId: `${retainDays}d`,
          ipAddress: getClientIp(req),
          details: { retainDays, ...result },
        });

        send(200, {
          success: true,
          retainDays,
          ...result,
        });
      } catch (err: unknown) {
        logger.error("[AdminRouter] POST /admin/analytics/prune error", { error: err });
        res.status(500).json({ error: publicErrorMessage(err, "Failed to prune analytics") });
      }
    },
  );

  return router;
}
