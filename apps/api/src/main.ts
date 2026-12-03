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
import { shutdownRateLimiters } from "./middleware/rate-limiter.js";
import { getSharedRedisClient } from "./middleware/redis-store.js";
import { attachCollabWebSocket } from "./routes/collab-ws.js";
import { defaultArchiveQueue } from "./services/archive-queue.js";
import { attachCanvasWebSocket, defaultCanvasRoomManager } from "./services/canvas-collab-service.js";
import { shutdownSharedSimWorkerPool } from "./services/simulation/sim-worker-pool.js";
import { twinManager } from "./services/twin/index.js";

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
      console.error("[PostgreSQL/TimescaleDB Pool Error]", err instanceof Error ? err.message : err);
    });
    // Test the connection
    await dbPool.query("SELECT 1");
    console.log("TimescaleDB connected.");
  } catch (err: unknown) {
    console.error("TimescaleDB connection failed:", err instanceof Error ? err.message : err);
    console.warn("Historian features will be unavailable.");
    dbPool = null;
  }
} else if (timescaleUrl) {
  console.log(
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
    console.log(`MQTT connected to ${mqttUrl}`);
    await mqttClient.subscribeParticipants();
    console.log(`MQTT participant discovery active (${mqttClient.participants.size} online)`);
  } catch (err: unknown) {
    console.error("MQTT connection failed:", err instanceof Error ? err.message : err);
    console.warn("Co-simulation features will be unavailable.");
    mqttClient = null;
  }
} else if (mqttUrl) {
  console.log(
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
  console.log("Historian recorder ready (starts per-session).");
}

// ── Create Express app ──

const app = createApp({ mqttClient, dbPool, storage: undefined, historianRecorder: recorder });

// ── Start HTTP server ──

const server = app.listen(port, () => {
  const totalRamMb = Math.round(os.totalmem() / (1024 * 1024));
  const queue = app.locals["jobQueue"] as import("./jobs.js").JobQueue | undefined;
  const queueConcurrency = queue?.concurrency ?? 1;
  const heapLimitMb = Math.round(v8.getHeapStatistics().heap_size_limit / (1024 * 1024));

  if (process.env["ENTERPRISE_APPLIANCE"] === "true") {
    console.log(`========================================================================`);
    console.log(`▲ ModelScript Network Enterprise Intranet Appliance (powered by ModelScript)`);
    console.log(`├── Port:       ${port} | Air-Gap Security: ENFORCED | FERC CEII Active`);
    console.log(
      `├── Memory:     ${totalRamMb} MB Host RAM | Heap Cap: ${heapLimitMb} MB | Job Concurrency: ${queueConcurrency}`,
    );
    console.log(`└── Engine:     174 Polyglot Languages & WebAssembly Linear DAE Arena`);
    console.log(`========================================================================`);
  } else {
    console.log(`▲ ModelScript Network API Server (powered by ModelScript)`);
    console.log(`├── Local:      http://localhost:${port}`);
    console.log(`├── Federation: ActivityPub & NodeInfo 2.1 Enabled`);
    console.log(
      `├── Memory:     ${totalRamMb} MB Host RAM | Heap Cap: ${heapLimitMb} MB | Job Concurrency: ${queueConcurrency}`,
    );
    console.log(`├── Endpoints:  REST (/api/v1), GraphQL (/graphql), SPARQL (/sparql)`);
    console.log(`└── Engine:     174 Polyglot Languages & WebAssembly Linear DAE Arena`);
  }
});

// ── WebSocket streaming ──

const database = app.locals["database"] as import("./database.js").LibraryDatabase | undefined;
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

attachCosimWebSocket(server, mqttClient);
attachCollabWebSocket(server);
attachCanvasWebSocket(server);
console.log("WebSocket co-simulation stream available at /api/v1/cosim/stream");
console.log("WebSocket collaboration stream available at /api/v1/collab/stream");
console.log("WebSocket spatial canvas stream available at /api/v1/canvas/stream");

// ── Graceful shutdown ──

/**
 * Gracefully stops background worker intervals, flushes the TimescaleDB historian recorder,
 * disconnects MQTT and PostgreSQL clients, and closes the HTTP server upon receiving `SIGINT`/`SIGTERM`.
 */
let isShuttingDown = false;

async function shutdown(signal: string, exitCode = 0): Promise<void> {
  if (isShuttingDown) return;
  isShuttingDown = true;
  console.log(`\n${signal} received. Shutting down gracefully...`);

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
    console.log("[AnalyticsBuffer] Flushing pending in-memory telemetry to SQLite...");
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
      console.log("MQTT disconnected.");
    } catch {
      // Best-effort
    }
  }

  if (dbPool) {
    try {
      await dbPool.end();
      console.log("TimescaleDB pool closed.");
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
  const errObj =
    err instanceof Error ? { name: err.name, message: err.message, stack: err.stack } : { message: String(err) };
  console.error(
    JSON.stringify({
      level: "fatal",
      type: event,
      timestamp: new Date().toISOString(),
      error: errObj,
    }),
  );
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
