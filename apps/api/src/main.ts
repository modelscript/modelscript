// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * ModelScript API server entry point.
 *
 * Wires together:
 * - Express app with all route modules
 * - MQTT client for co-simulation participant discovery
 * - TimescaleDB pool for historian queries
 * - Historian recorder for live telemetry ingestion
 * - WebSocket server for live variable streaming
 * - Graceful shutdown handling
 */

import "./setup.js";

import { CosimMqttClient, HistorianRecorder, attachCosimWebSocket } from "@modelscript/exchange/cosim";
import os from "node:os";
import v8 from "node:v8";
import { createApp } from "./app.js";
import { authenticateIncomingHeaders } from "./auth/jwt.js";
import { shutdownRateLimiters } from "./middleware/rate-limiter.js";
import { getSharedRedisClient } from "./middleware/redis-store.js";
import { attachCollabWebSocket } from "./routes/collab-ws.js";
import { attachPcbCollabWebSocket } from "./routes/pcb-collab-ws.js";
import { defaultArchiveQueue } from "./services/archive-queue.js";
import { attachCanvasWebSocket, defaultCanvasRoomManager } from "./services/canvas-collab-service.js";
import { shutdownSharedSimWorkerPool } from "./services/simulation/sim-worker-pool.js";
import { twinManager } from "./services/twin/index.js";
import { logger, reportError } from "./util/logger.js";
import { startChatClusterSweepWorker } from "./workers/cluster-sweep-worker.js";
import { shutdownThumbnailWorker } from "./workers/thumbnailWorker.js";

const log = logger.child("main");

const port = parseInt(process.env["PORT"] ?? "3001", 10);
const mqttUrl = process.env["MQTT_BROKER_URL"];
const timescaleUrl = process.env["TIMESCALE_URL"];

// ── TimescaleDB pool (optional — disabled by default, only if enabled) ──

let dbPool: import("pg").Pool | null = null;
const isTimescaleEnabled =
  (process.env["ENABLE_TIMESCALE"] === "true" || process.env["FEATURE_FLAG_TIMESCALEDB_HISTORIAN"] === "true") &&
  Boolean(timescaleUrl);

if (isTimescaleEnabled && timescaleUrl) {
  // Lazy-load pg to avoid hard dependency when TimescaleDB is unavailable
  try {
    const { Pool } = await import("pg");
    const poolMax = Number(process.env["TIMESCALE_POOL_MAX"] || 20);
    const idleTimeoutMillis = Number(process.env["TIMESCALE_IDLE_TIMEOUT_MS"] || 30000);
    const connectionTimeoutMillis = Number(process.env["TIMESCALE_CONN_TIMEOUT_MS"] || 5000);
    const statementTimeout = Number(process.env["TIMESCALE_STATEMENT_TIMEOUT_MS"] || 15000);

    dbPool = new Pool({
      connectionString: timescaleUrl,
      max: poolMax,
      idleTimeoutMillis,
      connectionTimeoutMillis,
      statement_timeout: statementTimeout,
    });
    dbPool.on("error", (err) => {
      log.error("PostgreSQL/TimescaleDB pool error", { error: err });
      reportError(err, { component: "main", event: "timescaledb_pool_error" });
    });
    // Test the connection
    await dbPool.query("SELECT 1");
    log.info("TimescaleDB connected.");
  } catch (err: unknown) {
    log.error("TimescaleDB connection failed; historian features will be unavailable.", { error: err });
    reportError(err, { component: "main", event: "timescaledb_connect_failed" });
    dbPool = null;
  }
} else if (timescaleUrl) {
  log.info(
    "TimescaleDB URL configured but disabled by default (enable with ENABLE_TIMESCALE=true or FEATURE_FLAG_TIMESCALEDB_HISTORIAN=true).",
  );
}

// ── MQTT client (optional — disabled by default, only if enabled) ──

let mqttClient: CosimMqttClient | null = null;
const isMqttEnabled =
  (process.env["ENABLE_MQTT"] === "true" || process.env["FEATURE_FLAG_COSIM_MQTT"] === "true") && Boolean(mqttUrl);

if (isMqttEnabled && mqttUrl) {
  mqttClient = new CosimMqttClient({
    brokerUrl: mqttUrl,
    clientId: `modelscript-api-${process.pid}`,
    unsContext: {
      site: process.env["COSIM_SITE"] ?? "default",
      area: process.env["COSIM_AREA"] ?? "default",
    },
  });

  try {
    await mqttClient.connect();
    log.info("MQTT broker connected", { brokerUrl: mqttUrl });
    await mqttClient.subscribeParticipants();
    log.info("MQTT participant discovery active", { onlineParticipants: mqttClient.participants.size });
  } catch (err: unknown) {
    log.error("MQTT connection failed; co-simulation features will be unavailable.", { error: err });
    reportError(err, { component: "main", event: "mqtt_connect_failed" });
    mqttClient = null;
  }
} else if (mqttUrl) {
  log.info(
    "MQTT broker URL configured but disabled by default (enable with ENABLE_MQTT=true or FEATURE_FLAG_COSIM_MQTT=true).",
  );
}

// ── Historian recorder (only when both MQTT and TimescaleDB are available) ──

let recorder: HistorianRecorder | null = null;

if (mqttClient && dbPool) {
  recorder = new HistorianRecorder(
    dbPool as unknown as ConstructorParameters<typeof HistorianRecorder>[0],
    mqttClient,
    {
      batchSize: 500,
      flushIntervalMs: 200,
    },
  );
  log.info("Historian recorder ready (starts per-session).");
}

// ── Create Express app ──

const app = createApp({ mqttClient, dbPool, storage: undefined, historianRecorder: recorder });

// ── Start HTTP server ──

const server = app.listen(port, () => {
  const totalRamMb = Math.round(os.totalmem() / (1024 * 1024));
  const queue = app.locals["jobQueue"] as import("./jobs.js").JobQueue | undefined;
  const queueConcurrency = queue?.concurrency ?? 1;
  const heapLimitMb = Math.round(v8.getHeapStatistics().heap_size_limit / (1024 * 1024));
  const isAppliance = process.env["ENTERPRISE_APPLIANCE"] === "true";

  log.info(
    isAppliance
      ? "ModelScript Network Enterprise Intranet Appliance listening"
      : "ModelScript Network API Server listening",
    {
      port,
      mode: isAppliance ? "enterprise-appliance" : "standard",
      ...(isAppliance ? { airGapSecurity: "enforced", ferceCeii: true } : { federation: "activitypub-nodeinfo-2.1" }),
      totalRamMb,
      heapLimitMb,
      queueConcurrency,
      endpoints: ["/api/v1", "/graphql", "/sparql"],
    },
  );
});

server.keepAliveTimeout = 65_000;
server.headersTimeout = 66_000;
server.requestTimeout = 300_000;

// ── WebSocket streaming ──

const database = app.locals["database"] as import("./database.js").LibraryDatabase | undefined;
if (database && process.env["NODE_ENV"] !== "test") {
  const clusterSweepWorker = startChatClusterSweepWorker(database);
  if (Array.isArray(app.locals["periodicWorkers"])) {
    (app.locals["periodicWorkers"] as Array<{ stop: () => void }>).push(clusterSweepWorker);
  } else {
    app.locals["periodicWorkers"] = [clusterSweepWorker];
  }
}
const featureFlagService = app.locals["featureFlagService"] as
  import("./services/feature-flag-service.js").FeatureFlagService | undefined;
server.on("upgrade", (req, socket) => {
  if (database && database.isOpen() && database.getMaintenanceState().mode === "lockdown") {
    socket.write("HTTP/1.1 503 Service Unavailable\r\nRetry-After: 120\r\nConnection: close\r\n\r\n");
    socket.destroy();
    return;
  }

  if (featureFlagService) {
    const reqPath = (req.url || "").split("?")[0] || "";
    let requiredFlag: string | null = null;
    if (reqPath.startsWith("/api/v1/cosim/stream")) {
      requiredFlag = "cosim_mqtt";
    } else if (
      reqPath.startsWith("/api/v1/collab/stream") ||
      reqPath.startsWith("/api/v1/collab/ws") ||
      reqPath.startsWith("/api/v1/canvas/stream")
    ) {
      requiredFlag = "modelscript_editor";
    }
    if (requiredFlag && !featureFlagService.isEnabled(requiredFlag)) {
      socket.write("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
      socket.destroy();
    }
  }
});

attachCosimWebSocket(server, mqttClient, {
  verifyUpgradeAuth: (req) => {
    if (process.env["NODE_ENV"] !== "production" && process.env["COSIM_REQUIRE_AUTH"] !== "true") {
      return true;
    }

    const authResult = authenticateIncomingHeaders(req, {
      database: database ?? null,
      allowMissingUserInTest: true,
      allowQueryToken: process.env["NODE_ENV"] !== "production" || process.env["ALLOW_QUERY_STRING_TOKEN"] === "true",
      requireTrustProxyForForwardedForInTest: true,
    });
    if (!authResult.ok) {
      return {
        ok: false,
        statusCode: authResult.statusCode,
        reason:
          authResult.reason === "Authentication required"
            ? "Authentication required for co-simulation stream"
            : authResult.reason,
      };
    }
    return true;
  },
});
attachCollabWebSocket(server);
attachCanvasWebSocket(server);
attachPcbCollabWebSocket(server);
log.info("WebSocket streams attached", {
  paths: ["/api/v1/cosim/stream", "/api/v1/collab/stream", "/api/v1/canvas/stream", "/api/v1/pcb-collab/stream"],
});

// ── Graceful shutdown ──

/**
 * Gracefully stops background worker intervals, flushes the TimescaleDB historian recorder,
 * disconnects MQTT and PostgreSQL clients, and closes the HTTP server upon receiving `SIGINT`/`SIGTERM`.
 */
let isShuttingDown = false;

async function shutdown(signal: string, exitCode = 0): Promise<void> {
  if (isShuttingDown) return;
  isShuttingDown = true;
  log.info("Shutdown signal received; shutting down gracefully", { signal, exitCode });

  const forceExitTimer = setTimeout(() => {
    process.exit(exitCode);
  }, 8000);
  forceExitTimer.unref();

  if (Array.isArray(app.locals["periodicWorkers"])) {
    for (const worker of app.locals["periodicWorkers"] as Array<{ stop: () => void }>) {
      worker.stop();
    }
  }

  if (app.locals["federationWorker"]) {
    app.locals["federationWorker"].stop();
  }

  if (app.locals["botMentionWorker"]) {
    app.locals["botMentionWorker"].stop();
  }

  if (app.locals["jobQueue"]) {
    const jobQueue = app.locals["jobQueue"] as import("./jobs.js").JobQueue;
    const drainDeadline = Date.now() + 2000;
    while (jobQueue.activeCount > 0 && Date.now() < drainDeadline) {
      await new Promise((r) => setTimeout(r, 100));
    }
    jobQueue.clear();
  }

  // Stop accepting new HTTP connections and wait for in-flight requests to drain before closing DB
  await new Promise<void>((resolve) => {
    const drainTimeout = setTimeout(() => resolve(), 5000);
    drainTimeout.unref();
    server.close(() => {
      clearTimeout(drainTimeout);
      resolve();
    });
  });

  try {
    await shutdownSharedSimWorkerPool();
  } catch {
    // Best-effort
  }

  try {
    await shutdownThumbnailWorker();
  } catch {
    // Best-effort
  }

  try {
    defaultCanvasRoomManager.shutdown?.();
  } catch {
    // Best-effort
  }

  try {
    twinManager.evictIdleSessions(0);
  } catch {
    // Best-effort
  }

  try {
    defaultArchiveQueue.cleanupExpiredArchives();
  } catch {
    // Best-effort
  }

  if (app.locals["analyticsBuffer"]) {
    log.info("Flushing pending in-memory telemetry to SQLite", { subsystem: "AnalyticsBuffer" });
    app.locals["analyticsBuffer"].stop();
  }

  if (recorder) {
    try {
      await recorder.stopRecording();
    } catch {
      // Best-effort
    }
  }

  if (mqttClient) {
    try {
      await mqttClient.disconnect();
      log.info("MQTT disconnected.");
    } catch {
      // Best-effort
    }
  }

  if (dbPool) {
    try {
      await dbPool.end();
      log.info("TimescaleDB pool closed.");
    } catch {
      // Best-effort
    }
  }

  if (app.locals["database"]) {
    try {
      app.locals["database"].releaseAllHeldEscrowsOnShutdown?.();
      app.locals["database"].close();
    } catch {
      // Best-effort
    }
  }

  try {
    shutdownRateLimiters();
  } catch {
    // Best-effort
  }

  if (process.env["REDIS_URL"]) {
    try {
      getSharedRedisClient()?.disconnect();
    } catch {
      // Best-effort
    }
  }

  process.exit(exitCode);
}

async function handleFatalError(event: "uncaughtException" | "unhandledRejection", err: unknown): Promise<void> {
  log.fatal("Fatal process error", { type: event, error: err });
  reportError(err, { component: "main", event, fatal: true });
  try {
    await shutdown(event, 1);
  } catch {
    process.exit(1);
  }
}

process.on("SIGTERM", () => void shutdown("SIGTERM", 0));
process.on("SIGINT", () => void shutdown("SIGINT", 0));
process.on("uncaughtException", (err) => {
  void handleFatalError("uncaughtException", err);
});
process.on("unhandledRejection", (reason) => {
  void handleFatalError("unhandledRejection", reason);
});
