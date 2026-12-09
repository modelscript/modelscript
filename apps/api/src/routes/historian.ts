// SPDX-License-Identifier: AGPL-3.0-or-later

import type { CosimMqttClient } from "@modelscript/exchange/cosim";
import { HistorianReplayer } from "@modelscript/exchange/cosim";
import express from "express";
import type { Pool } from "pg";
import { requireAuth } from "../middleware/auth-middleware.js";
import { defaultApiLimiter } from "../middleware/rate-limiter.js";
import { registerTypedRoute } from "../middleware/typed-route.js";
import { publicErrorMessage } from "../util/http-error.js";
import { logger } from "../util/logger.js";
import {
  getCosimSessionForHistorian,
  getCosimSessionOwnerForHistorian,
  listCosimSessionsForHistorian,
} from "./cosim.js";
import { AUTH_SECURITY } from "./openapi/schemas.js";

/** Historian query parameters. */
interface HistorianQueryParams {
  sessionId?: string | undefined;
  participantId?: string | undefined;
  variableName?: string | undefined;
  from?: string | undefined;
  to?: string | undefined;
  limit?: string | undefined;
  aggregate?: string | undefined;
  interval?: string | undefined;
}

interface ReplayEntry {
  replayer: HistorianReplayer;
  ownerId: number;
}

/** Active replayer tracking. */
const activeReplayers = new Map<string, ReplayEntry>();

function isAdminUser(req: express.Request): boolean {
  const user = req.user;
  return Boolean(user && (user.role === "admin" || user.accountType === "admin" || user.account_type === "admin"));
}

function extractSessionOwnerIdFromMetadata(metadata: unknown): number | undefined {
  if (!metadata || typeof metadata !== "object") return undefined;
  const obj = metadata as Record<string, unknown>;
  const raw = obj["ownerId"] ?? obj["userId"];
  return typeof raw === "number" && Number.isFinite(raw) ? raw : undefined;
}

/**
 * Create the historian router.
 * @param pool  PostgreSQL/TimescaleDB connection pool (null = stubs)
 * @param mqttClient  MQTT client for replay publishing (null = stub responses)
 */
export function historianRouter(pool: Pool | null, mqttClient?: CosimMqttClient | null): express.Router {
  const router = express.Router();
  router.use(defaultApiLimiter);
  router.use(requireAuth);

  function canAccessReplay(req: express.Request, entry: ReplayEntry): boolean {
    if (isAdminUser(req)) return true;
    return Boolean(req.user?.id && entry.ownerId === req.user.id);
  }

  // GET /api/v1/historian/sessions — List recorded sessions
  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: "/api/v1/historian",
      path: "/sessions",
      summary: "List recorded historian telemetry sessions",
      tags: ["historian"],
      security: AUTH_SECURITY,
      responses: {
        200: {
          description: "Recorded historian sessions",
          schema: {
            type: "object",
            properties: {
              sessions: {
                type: "array",
                required: true,
                items: {
                  type: "object",
                  properties: {
                    id: { type: "string", required: true },
                    startTime: { type: "string", required: true, nullable: true },
                    stopTime: { type: "string", required: true, nullable: true },
                    state: { type: "string", required: true },
                  },
                },
              },
            },
          } as const,
        },
      },
    },
    async ({ req, res, send }) => {
      if (!pool) {
        const isAdmin = isAdminUser(req);
        const sessions = listCosimSessionsForHistorian().filter((s) => {
          if (isAdmin) return true;
          const ownerId = getCosimSessionOwnerForHistorian(s.id);
          return ownerId !== undefined && ownerId === req.user!.id;
        });
        send(200, { sessions });
        return;
      }

      try {
        const result = await pool.query(
          `SELECT id, start_time, stop_time, state FROM sessions ORDER BY start_time DESC LIMIT 500`,
        );
        send(200, {
          sessions: result.rows.map(
            (r: { id: string; start_time: Date | null; stop_time: Date | null; state: string }) => ({
              id: r.id,
              startTime: r.start_time?.toISOString() ?? null,
              stopTime: r.stop_time?.toISOString() ?? null,
              state: r.state,
            }),
          ),
        });
      } catch (err: unknown) {
        res.status(500).json({ error: publicErrorMessage(err, "Database error") });
      }
    },
  );

  // GET /api/v1/historian/sessions/:id — Get session metadata
  router.get("/sessions/:id", async (req, res) => {
    const sessionId = String(req.params["id"] ?? "");
    if (!pool) {
      const memSession = getCosimSessionForHistorian(sessionId);
      if (memSession) {
        const ownerId = getCosimSessionOwnerForHistorian(sessionId);
        if (!isAdminUser(req) && (ownerId === undefined || ownerId !== req.user!.id)) {
          return res.status(403).json({ error: "Forbidden: you do not have access to this session" });
        }
        return res.json(memSession);
      }
      return res.json({ sessionId, startTime: null, stopTime: null, participantCount: 0, sampleCount: 0 });
    }

    try {
      const sessionResult = await pool.query(
        `SELECT id, start_time, stop_time, state, metadata FROM sessions WHERE id = $1`,
        [sessionId],
      );

      if (sessionResult.rows.length === 0) {
        return res.status(404).json({ error: "Session not found" });
      }

      const row = sessionResult.rows[0] as {
        id: string;
        start_time: Date | null;
        stop_time: Date | null;
        state: string;
        metadata: unknown;
      };
      const rowOwnerId = extractSessionOwnerIdFromMetadata(row.metadata);
      if (!isAdminUser(req) && rowOwnerId !== undefined && rowOwnerId !== req.user!.id) {
        return res.status(403).json({ error: "Forbidden: you do not have access to this session" });
      }

      const countResult = await pool.query(
        `SELECT COUNT(*) as count, COUNT(DISTINCT participant_id) as participant_count FROM telemetry WHERE session_id = $1`,
        [sessionId],
      );
      const countsRow = countResult.rows[0] as { count: string; participant_count: string } | undefined;
      const sampleCount = parseInt(String(countsRow?.count ?? 0), 10);
      const participantCount = parseInt(String(countsRow?.participant_count ?? 0), 10);

      res.json({
        sessionId: row.id,
        startTime: row.start_time?.toISOString() ?? null,
        stopTime: row.stop_time?.toISOString() ?? null,
        state: row.state,
        metadata: row.metadata,
        participantCount,
        sampleCount,
      });
    } catch (err: unknown) {
      res.status(500).json({ error: publicErrorMessage(err, "Database error") });
    }
    return;
  });

  // GET /api/v1/historian/telemetry — Query telemetry data
  router.get("/telemetry", async (req, res) => {
    const query = req.query as HistorianQueryParams;

    if (!query.sessionId) {
      return res.status(400).json({ error: "Missing required parameter: sessionId" });
    }
    if (!pool) return res.json({ sessionId: query.sessionId, data: [] });

    try {
      const rawLimit = query.limit ? parseInt(query.limit, 10) : 1000;
      const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(rawLimit, 10_000) : 1000;
      const params: unknown[] = [query.sessionId];
      let sql = `SELECT time, participant_id, variable_name, value FROM telemetry WHERE session_id = $1`;

      if (query.participantId) {
        params.push(query.participantId);
        sql += ` AND participant_id = $${params.length}`;
      }
      if (query.variableName) {
        params.push(query.variableName);
        sql += ` AND variable_name = $${params.length}`;
      }
      if (query.from) {
        params.push(new Date(query.from));
        sql += ` AND time >= $${params.length}`;
      }
      if (query.to) {
        params.push(new Date(query.to));
        sql += ` AND time <= $${params.length}`;
      }

      sql += ` ORDER BY time`;
      params.push(limit);
      sql += ` LIMIT $${params.length}`;

      const result = await pool.query(sql, params);
      res.json({
        sessionId: query.sessionId,
        data: result.rows.map((r: { time: Date; participant_id: string; variable_name: string; value: number }) => ({
          time: r.time.toISOString(),
          participantId: r.participant_id,
          variableName: r.variable_name,
          value: r.value,
        })),
      });
    } catch (err: unknown) {
      res.status(500).json({ error: publicErrorMessage(err, "Database error") });
    }
    return;
  });

  // GET /api/v1/historian/telemetry/latest — Get latest values for all variables
  router.get("/telemetry/latest", async (req, res) => {
    const query = req.query as HistorianQueryParams;

    if (!query.sessionId) {
      return res.status(400).json({ error: "Missing required parameter: sessionId" });
    }
    if (!pool) return res.json({ sessionId: query.sessionId, values: {} });

    try {
      const result = await pool.query(
        `SELECT DISTINCT ON (participant_id, variable_name)
           participant_id, variable_name, value, time
         FROM telemetry
         WHERE session_id = $1
         ORDER BY participant_id, variable_name, time DESC`,
        [query.sessionId],
      );

      const values: Record<string, Record<string, number>> = {};
      for (const row of result.rows as {
        participant_id: string;
        variable_name: string;
        value: number;
      }[]) {
        const pid = row.participant_id;
        values[pid] = values[pid] ?? {};
        values[pid][row.variable_name] = row.value;
      }

      res.json({ sessionId: query.sessionId, values });
    } catch (err: unknown) {
      res.status(500).json({ error: publicErrorMessage(err, "Database error") });
    }
    return;
  });

  // GET /api/v1/historian/telemetry/aggregate — Time-bucketed aggregates
  router.get("/telemetry/aggregate", async (req, res) => {
    const query = req.query as HistorianQueryParams;

    if (!query.sessionId) {
      return res.status(400).json({ error: "Missing required parameter: sessionId" });
    }
    const rawInterval = String(query.interval ?? "1 second").trim();
    if (
      !/^[1-9][0-9]{0,5}\s*(ms|millisecond|milliseconds|s|sec|second|seconds|m|min|minute|minutes|h|hour|hours|d|day|days)$/i.test(
        rawInterval,
      )
    ) {
      return res.status(400).json({ error: "Invalid interval parameter" });
    }
    if (!pool) return res.json({ sessionId: query.sessionId, interval: query.interval ?? "1s", buckets: [] });

    try {
      const intervalStr = rawInterval;
      const agg = query.aggregate === "min" ? "min" : query.aggregate === "max" ? "max" : "avg";
      const params: unknown[] = [intervalStr, query.sessionId];
      let sql = `SELECT time_bucket($1::interval, time) AS bucket,
                        participant_id, variable_name, ${agg}(value) AS value
                 FROM telemetry WHERE session_id = $2`;

      if (query.participantId) {
        params.push(query.participantId);
        sql += ` AND participant_id = $${params.length}`;
      }
      if (query.variableName) {
        params.push(query.variableName);
        sql += ` AND variable_name = $${params.length}`;
      }
      if (query.from) {
        params.push(new Date(query.from));
        sql += ` AND time >= $${params.length}`;
      }
      if (query.to) {
        params.push(new Date(query.to));
        sql += ` AND time <= $${params.length}`;
      }

      sql += ` GROUP BY bucket, participant_id, variable_name ORDER BY bucket LIMIT 10000`;

      const result = await pool.query(sql, params);
      res.json({
        sessionId: query.sessionId,
        interval: intervalStr,
        buckets: result.rows.map(
          (r: { bucket: Date; participant_id: string; variable_name: string; value: number }) => ({
            time: r.bucket.toISOString(),
            participantId: r.participant_id,
            variableName: r.variable_name,
            value: r.value,
          }),
        ),
      });
    } catch (err: unknown) {
      res.status(500).json({ error: publicErrorMessage(err, "Database error") });
    }
    return;
  });

  // POST /api/v1/historian/replay — Start replaying a session
  registerTypedRoute(
    router,
    {
      method: "post",
      mountPath: "/api/v1/historian",
      path: "/replay",
      summary: "Start historian replay of a recorded session",
      tags: ["historian"],
      security: AUTH_SECURITY,
      body: {
        type: "object",
        properties: {
          sessionId: { type: "string", required: true },
          from: { type: "string" },
          to: { type: "string" },
          speedFactor: { type: "number" },
        },
      } as const,
      responses: {
        200: {
          description: "Historian replay started",
          schema: {
            type: "object",
            properties: {
              ok: { type: "boolean", required: true },
              replayId: { type: "string", required: true },
              sessionId: { type: "string", required: true },
              speedFactor: { type: "number", required: true },
              state: { type: "string", required: true },
            },
          } as const,
        },
      },
    },
    ({ req, res, body, send }) => {
      const {
        sessionId,
        from,
        to,
        speedFactor = 1.0,
      } = (body ?? {}) as {
        sessionId?: string | undefined;
        from?: string | undefined;
        to?: string | undefined;
        speedFactor?: number | undefined;
      };

      if (!sessionId) {
        res.status(400).json({ error: "Missing required field: sessionId" });
        return;
      }
      if (activeReplayers.size >= 50) {
        res.status(503).json({ error: "Too many active replay sessions" });
        return;
      }

      if (!pool || !mqttClient) {
        res.status(503).json({ error: "Historian replay requires TimescaleDB and MQTT" });
        return;
      }

      const safeSpeedFactor = Math.min(Math.max(Number(speedFactor) || 1.0, 0.01), 100);
      const replayId = `replay-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
      const replayer = new HistorianReplayer(
        pool as unknown as ConstructorParameters<typeof HistorianReplayer>[0],
        mqttClient,
      );
      activeReplayers.set(replayId, { replayer, ownerId: req.user!.id });

      // Start replay asynchronously (bounded to max 7-day window; defaults to 1h lookback)
      const replayTo = to ? new Date(to) : new Date();
      const rawFrom = from ? new Date(from) : new Date(replayTo.getTime() - 3600_000);
      const maxWindowMs = 7 * 24 * 3600_000;
      const replayFrom =
        replayTo.getTime() - rawFrom.getTime() > maxWindowMs ? new Date(replayTo.getTime() - maxWindowMs) : rawFrom;

      void replayer
        .replay({
          sessionId,
          from: replayFrom,
          to: replayTo,
          speedFactor: safeSpeedFactor,
        })
        .then(() => {
          // Auto-cleanup on completion
          if (replayer.state === "completed" || replayer.state === "error") {
            activeReplayers.delete(replayId);
          }
        })
        .catch((err: unknown) => {
          activeReplayers.delete(replayId);
          logger.error("[Historian] Replay error", { error: err });
        });

      send(200, { ok: true, replayId, sessionId, speedFactor: safeSpeedFactor, state: replayer.state });
    },
  );

  // POST /api/v1/historian/replay/:id/pause — Pause replay
  router.post("/replay/:id/pause", (req, res) => {
    const entry = activeReplayers.get(String(req.params["id"] ?? ""));
    if (!entry) return res.status(404).json({ error: "Replay not found" });
    if (!canAccessReplay(req, entry)) {
      return res
        .status(403)
        .json({ error: "Forbidden: only the replay owner or an administrator can control this replay" });
    }
    entry.replayer.pause();
    res.json({ ok: true, state: entry.replayer.state });
    return;
  });

  // POST /api/v1/historian/replay/:id/resume — Resume replay
  router.post("/replay/:id/resume", (req, res) => {
    const entry = activeReplayers.get(String(req.params["id"] ?? ""));
    if (!entry) return res.status(404).json({ error: "Replay not found" });
    if (!canAccessReplay(req, entry)) {
      return res
        .status(403)
        .json({ error: "Forbidden: only the replay owner or an administrator can control this replay" });
    }
    entry.replayer.resume();
    res.json({ ok: true, state: entry.replayer.state });
    return;
  });

  // POST /api/v1/historian/replay/:id/stop — Stop replay
  router.post("/replay/:id/stop", (req, res) => {
    const replayId = String(req.params["id"] ?? "");
    const entry = activeReplayers.get(replayId);
    if (!entry) return res.status(404).json({ error: "Replay not found" });
    if (!canAccessReplay(req, entry)) {
      return res
        .status(403)
        .json({ error: "Forbidden: only the replay owner or an administrator can control this replay" });
    }
    entry.replayer.stop();
    activeReplayers.delete(replayId);
    res.json({ ok: true, state: "idle" });
    return;
  });

  // GET /api/v1/historian/replay/:id — Get replay status
  router.get("/replay/:id", (req, res) => {
    const entry = activeReplayers.get(String(req.params["id"] ?? ""));
    if (!entry) return res.status(404).json({ error: "Replay not found" });
    if (!canAccessReplay(req, entry)) {
      return res
        .status(403)
        .json({ error: "Forbidden: only the replay owner or an administrator can inspect this replay" });
    }
    res.json({ state: entry.replayer.state, error: entry.replayer.error });
    return;
  });

  // DELETE /api/v1/historian/sessions/:id — Delete recorded session data
  router.delete("/sessions/:id", async (req, res) => {
    const sessionId = String(req.params["id"] ?? "");
    const isAdmin = isAdminUser(req);
    if (!pool) {
      const ownerId = getCosimSessionOwnerForHistorian(sessionId);
      if (!isAdmin && (ownerId === undefined || ownerId !== req.user!.id)) {
        return res
          .status(403)
          .json({ error: "Forbidden: only the session owner or an administrator can delete this session" });
      }
      return res.json({ ok: true, sessionId });
    }

    try {
      const sessionResult = await pool.query(`SELECT id, metadata FROM sessions WHERE id = $1`, [sessionId]);
      if (sessionResult.rows.length === 0) {
        return res.status(404).json({ error: "Session not found" });
      }
      const row = sessionResult.rows[0] as { id: string; metadata?: unknown };
      const ownerId = extractSessionOwnerIdFromMetadata(row.metadata);
      if (!isAdmin && (ownerId === undefined || ownerId !== req.user!.id)) {
        return res
          .status(403)
          .json({ error: "Forbidden: only the session owner or an administrator can delete this session" });
      }

      await pool.query(`DELETE FROM telemetry WHERE session_id = $1`, [sessionId]);
      await pool.query(`DELETE FROM sessions WHERE id = $1`, [sessionId]);
      res.json({ ok: true, sessionId });
    } catch (err: unknown) {
      res.status(500).json({ error: publicErrorMessage(err, "Database error") });
    }
    return;
  });

  return router;
}
