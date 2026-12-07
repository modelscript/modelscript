// SPDX-License-Identifier: AGPL-3.0-or-later

import type { CosimMqttClient } from "@modelscript/exchange/cosim";
import type express from "express";
import type { Request } from "express";
import crypto from "node:crypto";
import type { Pool } from "pg";

import type { LibraryDatabase } from "../database.js";
import { isEnterpriseEditionActive } from "../ee-loader.js";
import { extractTrustedClientIp } from "../middleware/auth-middleware.js";
import { allMigrations } from "../migrations/index.js";
import type { FeatureFlagService } from "../services/feature-flag-service.js";
import { logger } from "../util/logger.js";

/** Mutable per-app HTTP metrics counters. */
export interface HttpMetricsState {
  totalRequests: number;
  clientErrors4xx: number;
  serverErrors5xx: number;
  durationMsSum: number;
  durationMsCount: number;
}

/** Snapshot of HTTP request, error, and latency statistics. */
export interface HttpMetricsSnapshot extends HttpMetricsState {
  avgLatencyMs: number;
}

let latestHttpMetrics: HttpMetricsState | null = null;

/**
 * Creates a fresh per-application HTTP metrics counter state so multiple `createApp()`
 * instances do not bleed counters into each other.
 */
export function createHttpMetrics(): HttpMetricsState {
  const state: HttpMetricsState = {
    totalRequests: 0,
    clientErrors4xx: 0,
    serverErrors5xx: 0,
    durationMsSum: 0,
    durationMsCount: 0,
  };
  latestHttpMetrics = state;
  return state;
}

/**
 * Returns cumulative HTTP request, error, and latency statistics recorded by the Express middleware.
 * Accepts an optional Express app (reading `app.locals["httpMetrics"]`) or falls back to the most
 * recently created application's metrics state.
 */
export function getHttpRequestMetrics(app?: express.Express): HttpMetricsSnapshot {
  const metrics = (app?.locals["httpMetrics"] as HttpMetricsState | undefined) ??
    latestHttpMetrics ?? {
      totalRequests: 0,
      clientErrors4xx: 0,
      serverErrors5xx: 0,
      durationMsSum: 0,
      durationMsCount: 0,
    };
  return {
    ...metrics,
    avgLatencyMs: metrics.durationMsCount > 0 ? metrics.durationMsSum / metrics.durationMsCount : 0,
  };
}

const SENSITIVE_QUERY_KEYS = new Set([
  "token",
  "access_token",
  "refresh_token",
  "password",
  "secret",
  "authorization",
  "cookie",
  "api_key",
  "apikey",
  "jwt",
]);

/** Redacts sensitive query parameters before writing a URL to structured logs. */
export function sanitizeUrlForLog(rawUrl: string): string {
  const qIdx = rawUrl.indexOf("?");
  if (qIdx === -1) return rawUrl;
  const base = rawUrl.slice(0, qIdx);
  const params = new URLSearchParams(rawUrl.slice(qIdx + 1));
  for (const key of Array.from(params.keys())) {
    if (SENSITIVE_QUERY_KEYS.has(key.toLowerCase())) {
      params.set(key, "[REDACTED]");
    }
  }
  const qs = params.toString();
  return qs ? `${base}?${qs}` : base;
}

function resolveRequestId(rawHeader: string | string[] | undefined): string {
  const candidate = Array.isArray(rawHeader) ? rawHeader[0] : rawHeader;
  if (typeof candidate === "string") {
    const trimmed = candidate.trim().slice(0, 128);
    if (/^[a-zA-Z0-9._-]+$/.test(trimmed)) {
      return trimmed;
    }
  }
  return crypto.randomUUID();
}

function isMetricsClientAllowed(rawIp: string): boolean {
  const normalized = rawIp.startsWith("::ffff:") ? rawIp.slice(7) : rawIp;
  if (normalized === "127.0.0.1" || normalized === "::1") {
    return true;
  }
  if (normalized.startsWith("10.") || normalized.startsWith("192.168.")) {
    return true;
  }
  const m172 = /^172\.(\d{1,3})\./.exec(normalized);
  if (m172) {
    const secondOctet = Number(m172[1]);
    return secondOctet >= 16 && secondOctet <= 31;
  }
  return false;
}

/**
 * Registers per-app HTTP metrics state (`app.locals["httpMetrics"]`), request correlation ID
 * propagation, and production structured access logging middleware.
 */
export function registerObservabilityMiddleware(app: express.Express): HttpMetricsState {
  const httpMetrics = createHttpMetrics();
  app.locals["httpMetrics"] = httpMetrics;

  // Request correlation ID, lightweight HTTP metrics, and production structured access logging
  app.use((req, res, next) => {
    const requestId = resolveRequestId(req.headers["x-request-id"]);
    req.requestId = requestId;
    res.locals["requestId"] = requestId;
    res.setHeader("X-Request-Id", requestId);

    const startNs = process.hrtime.bigint();
    res.on("finish", () => {
      const durationMs = Number(process.hrtime.bigint() - startNs) / 1_000_000;
      httpMetrics.totalRequests += 1;
      if (res.statusCode >= 500) {
        httpMetrics.serverErrors5xx += 1;
      } else if (res.statusCode >= 400) {
        httpMetrics.clientErrors4xx += 1;
      }
      httpMetrics.durationMsSum += durationMs;
      httpMetrics.durationMsCount += 1;

      if (process.env["NODE_ENV"] === "production") {
        const accessMeta = {
          type: "http_access",
          requestId,
          method: req.method,
          path: sanitizeUrlForLog(req.originalUrl || req.url || req.path),
          statusCode: res.statusCode,
          durationMs: Math.round(durationMs * 100) / 100,
          userId: req.user?.id,
        };
        if (res.statusCode >= 500) {
          logger.error("HTTP request completed", accessMeta);
        } else {
          logger.info("HTTP request completed", accessMeta);
        }
      }
    });
    next();
  });

  return httpMetrics;
}

export interface ObservabilityRoutesDeps {
  database: LibraryDatabase;
  featureFlagService: FeatureFlagService;
  mqttClient: CosimMqttClient | null;
  dbPool: Pool | null;
  httpMetrics: HttpMetricsState;
}

/**
 * Mounts `/health`, `/health/ready`, and `/metrics` endpoints bound to the application's
 * isolated `httpMetrics` state.
 */
export function registerObservabilityRoutes(app: express.Express, deps: ObservabilityRoutesDeps): void {
  const { database, featureFlagService, mqttClient, dbPool, httpMetrics } = deps;

  // Health check
  app.get("/health", (_req, res) => {
    const historianEnabled = featureFlagService.isEnabled("timescaledb_historian");
    res.json({
      status: "ok",
      edition: isEnterpriseEditionActive() ? "ee" : "ce",
      mqtt: mqttClient ? "connected" : "unavailable",
      ...(historianEnabled ? { historian: dbPool ? "connected" : "unavailable" } : {}),
    });
  });

  // Unauthenticated readiness probe (available in both CE and EE)
  app.get("/health/ready", (_req, res) => {
    try {
      const dbOpen = database.isOpen();
      let dbLive = false;
      if (dbOpen) {
        const probeRow = database.db.prepare("SELECT 1 AS ok").get() as { ok?: number } | undefined;
        dbLive = probeRow?.ok === 1;
      }
      const migStatus =
        dbOpen && dbLive
          ? database.migrationRunner.getStatus(allMigrations)
          : { currentVersion: null, pendingCount: 0, checksumMatch: false };
      const settings = dbOpen && dbLive ? database.getInstanceSettings() : null;
      const isReady = dbOpen && dbLive && migStatus.pendingCount === 0;
      const historianEnabled = featureFlagService.isEnabled("timescaledb_historian");
      res.status(isReady ? 200 : 503).json({
        status: isReady ? "ready" : dbOpen && dbLive ? "degraded" : "unavailable",
        ready: isReady,
        edition: isEnterpriseEditionActive() ? "ee" : "ce",
        instanceName: settings?.instanceName || "ModelScript Network",
        federationMode: settings?.federationMode || "open",
        maintenanceLevel: settings?.maintenanceLevel || "off",
        database: {
          open: dbOpen && dbLive,
          schemaVersion: migStatus.currentVersion,
          pendingMigrations: migStatus.pendingCount,
          checksumMatch: migStatus.checksumMatch,
        },
        mqtt: mqttClient ? "connected" : "unavailable",
        ...(historianEnabled ? { historian: dbPool ? "connected" : "unavailable" } : {}),
        timestamp: new Date().toISOString(),
      });
    } catch (err: unknown) {
      const safeError =
        process.env["NODE_ENV"] === "production"
          ? "Service unavailable"
          : err instanceof Error
            ? err.message
            : "Readiness check failed";
      res.status(503).json({
        status: "unavailable",
        ready: false,
        edition: isEnterpriseEditionActive() ? "ee" : "ce",
        error: safeError,
        timestamp: new Date().toISOString(),
      });
    }
  });

  // Prometheus scrape endpoint (/metrics)
  app.get("/metrics", (req: Request, res) => {
    const metricsToken = (process.env["METRICS_TOKEN"] || "").trim();
    if (metricsToken.length > 0) {
      const authHeader = typeof req.headers.authorization === "string" ? req.headers.authorization : "";
      const provided = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
      const expectedBuf = Buffer.from(metricsToken, "utf8");
      const providedBuf = Buffer.from(provided, "utf8");
      if (providedBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(providedBuf, expectedBuf)) {
        res.status(401).json({ error: "Unauthorized" });
        return;
      }
    } else {
      const clientIp = extractTrustedClientIp(req);
      if (!isMetricsClientAllowed(clientIp)) {
        res.status(403).json({ error: "Forbidden" });
        return;
      }
    }

    const mem = process.memoryUsage();
    let dbUp = 0;
    try {
      if (database.isOpen()) {
        const probeRow = database.db.prepare("SELECT 1 AS ok").get() as { ok?: number } | undefined;
        dbUp = probeRow?.ok === 1 ? 1 : 0;
      }
    } catch {
      dbUp = 0;
    }

    const lines = [
      "# HELP modelscript_http_requests_total Total number of HTTP requests handled.",
      "# TYPE modelscript_http_requests_total counter",
      `modelscript_http_requests_total ${httpMetrics.totalRequests}`,
      "# HELP modelscript_http_errors_4xx_total Total number of HTTP 4xx responses.",
      "# TYPE modelscript_http_errors_4xx_total counter",
      `modelscript_http_errors_4xx_total ${httpMetrics.clientErrors4xx}`,
      "# HELP modelscript_http_errors_5xx_total Total number of HTTP 5xx responses.",
      "# TYPE modelscript_http_errors_5xx_total counter",
      `modelscript_http_errors_5xx_total ${httpMetrics.serverErrors5xx}`,
      "# HELP modelscript_http_request_duration_ms_sum Cumulative HTTP request duration in milliseconds.",
      "# TYPE modelscript_http_request_duration_ms_sum counter",
      `modelscript_http_request_duration_ms_sum ${httpMetrics.durationMsSum}`,
      "# HELP modelscript_http_request_duration_ms_count Total count of timed HTTP requests.",
      "# TYPE modelscript_http_request_duration_ms_count counter",
      `modelscript_http_request_duration_ms_count ${httpMetrics.durationMsCount}`,
      "# HELP modelscript_process_uptime_seconds Process uptime in seconds.",
      "# TYPE modelscript_process_uptime_seconds gauge",
      `modelscript_process_uptime_seconds ${process.uptime()}`,
      "# HELP modelscript_process_resident_memory_bytes Resident set size in bytes.",
      "# TYPE modelscript_process_resident_memory_bytes gauge",
      `modelscript_process_resident_memory_bytes ${mem.rss}`,
      "# HELP modelscript_process_heap_used_bytes V8 heap used in bytes.",
      "# TYPE modelscript_process_heap_used_bytes gauge",
      `modelscript_process_heap_used_bytes ${mem.heapUsed}`,
      "# HELP modelscript_database_up Whether the SQLite library database is open and responsive (1 = up, 0 = down).",
      "# TYPE modelscript_database_up gauge",
      `modelscript_database_up ${dbUp}`,
      "",
    ];

    res.setHeader("Content-Type", "text/plain; version=0.0.4; charset=utf-8");
    res.status(200).send(lines.join("\n"));
  });
}
