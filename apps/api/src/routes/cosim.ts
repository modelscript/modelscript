// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Co-simulation REST routes.
 *
 * Provides endpoints for session management, participant enrollment,
 * MQTT participant discovery, variable couplings, and orchestrator control.
 */

import type {
  CosimMqttClient,
  DirectFeedthroughInput,
  HistorianRecorder,
  MasterAlgorithm,
} from "@modelscript/exchange/cosim";
import { FmuJsParticipant, FmuStorage, Orchestrator, SessionManager } from "@modelscript/exchange/cosim";
import { applySspParameters, importSsp, wireSspCouplings } from "@modelscript/exchange/ssp";
import express from "express";
import type { LibraryDatabase } from "../database.js";
import { optionalAuth } from "../middleware/auth-middleware.js";
import { defaultApiLimiter } from "../middleware/rate-limiter.js";
import { registerTypedRoute } from "../middleware/typed-route.js";
import { calculateCostCredits, getComputeProfile } from "../services/hpc/compute-profiles.js";
import { checkComputeQuota } from "../services/hpc/quota-guard.js";
import { publicErrorMessage } from "../util/http-error.js";
import { logger } from "../util/logger.js";
import { AUTH_SECURITY } from "./openapi/schemas.js";

const sessionManager = new SessionManager();
const fmuStorage = new FmuStorage();

/** Track running orchestrators by session ID for pause/stop. */
const orchestrators = new Map<string, Orchestrator>();
const cosimBillingContext = new Map<string, { userId: number; dbJobId: number; startTimeMs: number }>();
const cosimSessionOwners = new Map<string, number>();
const cosimSessionLastAccess = new Map<string, number>();
const COSIM_SESSION_TTL_MS = 30 * 60 * 1000;
const MAX_COSIM_SESSIONS = 64;

function pruneExpiredCosimSessions(): void {
  const now = Date.now();
  for (const [sid, lastMs] of cosimSessionLastAccess) {
    if (now - lastMs > COSIM_SESSION_TTL_MS && !orchestrators.has(sid)) {
      cosimSessionLastAccess.delete(sid);
      cosimSessionOwners.delete(sid);
      cosimBillingContext.delete(sid);
      sessionManager.removeSession(sid);
    }
  }
  while (cosimSessionLastAccess.size >= MAX_COSIM_SESSIONS) {
    let oldestId: string | undefined;
    for (const sid of cosimSessionLastAccess.keys()) {
      if (!orchestrators.has(sid)) {
        oldestId = sid;
        break;
      }
    }
    if (!oldestId) break;
    cosimSessionLastAccess.delete(oldestId);
    cosimSessionOwners.delete(oldestId);
    cosimBillingContext.delete(oldestId);
    sessionManager.removeSession(oldestId);
  }
}

function touchCosimSession(sessionId: string): void {
  cosimSessionLastAccess.delete(sessionId);
  cosimSessionLastAccess.set(sessionId, Date.now());
}

export function listCosimSessionsForHistorian(): {
  id: string;
  startTime: string | null;
  stopTime: string | null;
  state: string;
}[] {
  return sessionManager.listSessions().map((s) => ({
    id: s.sessionId,
    startTime: null,
    stopTime: null,
    state: s.state,
  }));
}

export function getCosimSessionForHistorian(sessionId: string): {
  sessionId: string;
  startTime: string | null;
  stopTime: string | null;
  state: string;
  participantCount: number;
  sampleCount: number;
} | null {
  const s = sessionManager.getSession(sessionId);
  if (!s) return null;
  return {
    sessionId: s.sessionId,
    startTime: null,
    stopTime: null,
    state: s.state,
    participantCount: s.participants.size,
    sampleCount: 0,
  };
}

export function getCosimSessionOwnerForHistorian(sessionId: string): number | undefined {
  return cosimSessionOwners.get(sessionId);
}

function isAdminUser(user: express.Request["user"] | undefined): boolean {
  return Boolean(user && (user.role === "admin" || user.accountType === "admin" || user.account_type === "admin"));
}

/**
 * Create the co-simulation router.
 * @param mqttClient         Optional MQTT client (null in environments without MQTT broker)
 * @param storage            Optional shared FmuStorage instance
 * @param historianRecorder  Optional TimescaleDB historian recorder started/stopped per session
 */
export function cosimRouter(
  mqttClient: CosimMqttClient | null,
  storage: FmuStorage = fmuStorage,
  historianRecorder?: HistorianRecorder | null,
): express.Router {
  const router = express.Router();
  router.use(defaultApiLimiter);

  const requireCosimAuthInProd: express.RequestHandler = (req, res, next) => {
    if (process.env["NODE_ENV"] !== "test") {
      const user = req.user;
      if (!user?.id) {
        res.status(401).json({ error: "Authentication required" });
        return;
      }
    }
    next();
  };

  function checkSessionOwnership(req: express.Request, res: express.Response, sessionId: string): boolean {
    const ownerId = cosimSessionOwners.get(sessionId);
    const user = req.user;
    if (ownerId === undefined) {
      if (process.env["NODE_ENV"] !== "test" && !isAdminUser(user)) {
        res.status(403).json({
          error: "Forbidden: only the session owner or an administrator can access this co-simulation session",
        });
        return false;
      }
      return true;
    }
    if (!user?.id || (user.id !== ownerId && !isAdminUser(user))) {
      res
        .status(403)
        .json({ error: "Forbidden: only the session owner or an administrator can modify this co-simulation session" });
      return false;
    }
    return true;
  }

  // ── Session Management ──

  // POST /api/v1/cosim/ssp/import — Import an SSP archive to initialize a co-simulation session
  router.post(
    "/ssp/import",
    optionalAuth,
    requireCosimAuthInProd,
    express.raw({
      type: ["application/octet-stream", "application/zip", "application/x-zip-compressed"],
      limit: "100mb",
    }),
    (req, res) => {
      try {
        let buffer: Buffer | null = null;
        if (typeof req.body === "string" || Array.isArray(req.body)) {
          return res.status(400).json({ error: "Invalid body format" });
        }
        if (Buffer.isBuffer(req.body)) {
          buffer = req.body;
        } else if (req.body && typeof req.body === "object") {
          const bodyObj = req.body as { data?: unknown; sspBase64?: unknown; archive?: unknown };
          const base64 =
            typeof bodyObj.data === "string"
              ? bodyObj.data
              : typeof bodyObj.sspBase64 === "string"
                ? bodyObj.sspBase64
                : typeof bodyObj.archive === "string"
                  ? bodyObj.archive
                  : undefined;
          if (base64) {
            buffer = Buffer.from(base64, "base64");
          }
        }

        if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
          return res
            .status(400)
            .json({ error: "Missing SSP archive payload (send binary ZIP or JSON with base64 data)" });
        }

        const { session, system, fmuIds, warnings } = importSsp(buffer, storage);

        // Enroll participants for each imported FMU
        for (const [componentName, fmuId] of fmuIds.entries()) {
          try {
            const participant = new FmuJsParticipant({
              id: componentName,
              fmuId,
              storage,
            });
            session.addParticipant(participant);
          } catch (err: unknown) {
            warnings.push(
              `Failed to create participant for '${componentName}': ${err instanceof Error ? err.message : String(err)}`,
            );
          }
        }

        // Wire couplings & apply parameters
        const couplingWarnings = wireSspCouplings(session, system);
        warnings.push(...couplingWarnings);
        applySspParameters(session, system);

        pruneExpiredCosimSessions();
        // Register session in session manager
        sessionManager.registerSession(session);
        touchCosimSession(session.sessionId);
        const reqUserId = (req as express.Request & { user?: { id?: number | undefined } | undefined }).user?.id;
        if (reqUserId) {
          cosimSessionOwners.set(session.sessionId, reqUserId);
        }

        res.status(201).json({
          ok: true,
          sessionId: session.sessionId,
          systemName: system.name,
          participants: session.participants.size,
          couplings: session.coupling.getAll().length,
          warnings,
          session: session.toJSON(),
        });
      } catch (err: unknown) {
        res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
      }
      return;
    },
  );

  // POST /api/v1/cosim/sessions — Create a new co-simulation session
  router.post("/sessions", optionalAuth, requireCosimAuthInProd, (req, res) => {
    const {
      startTime = 0,
      stopTime = 10,
      stepSize = 0.01,
      realtimeFactor = 0,
      masterAlgorithm = "gauss-seidel",
      richardsonTolerance = 1e-4,
      autoRemediateLoops,
      directFeedthrough,
    } = req.body as {
      startTime?: number | undefined;
      stopTime?: number | undefined;
      stepSize?: number | undefined;
      realtimeFactor?: number | undefined;
      masterAlgorithm?: MasterAlgorithm | undefined;
      richardsonTolerance?: number | undefined;
      autoRemediateLoops?: boolean | "delay" | "newton" | "aitken" | undefined;
      directFeedthrough?: DirectFeedthroughInput | undefined;
    };

    if (
      !Number.isFinite(startTime) ||
      !Number.isFinite(stopTime) ||
      !Number.isFinite(stepSize) ||
      stepSize <= 0 ||
      stopTime <= startTime ||
      (stopTime - startTime) / stepSize > 1_000_000
    ) {
      res.status(400).json({
        error: "Invalid simulation time bounds: stepSize must be > 0 and total steps must not exceed 1,000,000",
      });
      return;
    }

    pruneExpiredCosimSessions();
    const session = sessionManager.createSession(
      { startTime, stopTime, stepSize },
      realtimeFactor,
      masterAlgorithm,
      richardsonTolerance,
      autoRemediateLoops,
      directFeedthrough,
    );
    touchCosimSession(session.sessionId);
    const reqUserId = (req as express.Request & { user?: { id?: number | undefined } | undefined }).user?.id;
    if (reqUserId) {
      cosimSessionOwners.set(session.sessionId, reqUserId);
    }

    res.status(201).json(session.toJSON());
  });

  // GET /api/v1/cosim/sessions — List all sessions
  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: "/api/v1/cosim",
      path: "/sessions",
      summary: "List active co-simulation sessions",
      tags: ["cosim"],
      security: AUTH_SECURITY,
      middleware: [optionalAuth, requireCosimAuthInProd],
      responses: {
        200: {
          description: "Active co-simulation sessions",
          schema: {
            type: "object",
            properties: {
              sessions: {
                type: "array",
                required: true,
                items: { type: "object", properties: {}, additionalProperties: true },
              },
            },
          } as const,
        },
      },
    },
    ({ req, send }) => {
      pruneExpiredCosimSessions();
      const reqUser = req.user;
      const isAdmin = isAdminUser(reqUser);
      const sessions = sessionManager
        .listSessions()
        .filter((s) => {
          if (isAdmin) return true;
          const ownerId = cosimSessionOwners.get(s.sessionId);
          if (reqUser?.id) {
            return ownerId === reqUser.id;
          }
          return ownerId === undefined;
        })
        .map((s) => s.toJSON());
      send(200, { sessions });
    },
  );

  // GET /api/v1/cosim/sessions/:id — Get session status
  router.get("/sessions/:id", optionalAuth, requireCosimAuthInProd, (req, res) => {
    const sessionId = String(req.params["id"] ?? "");
    const session = sessionManager.getSession(sessionId);
    if (!session) {
      return res.status(404).json({ error: "Session not found" });
    }
    if (!checkSessionOwnership(req, res, sessionId)) return;
    res.json(session.toJSON());
    return;
  });

  // ── Participant Enrollment ──

  // POST /api/v1/cosim/sessions/:id/participants/fmu — Add an FMU participant
  router.post("/sessions/:id/participants/fmu", optionalAuth, requireCosimAuthInProd, (req, res) => {
    const sessionId = String(req.params["id"] ?? "");
    const session = sessionManager.getSession(sessionId);
    if (!session) {
      return res.status(404).json({ error: "Session not found" });
    }
    if (!checkSessionOwnership(req, res, sessionId)) return;

    const { fmuId, participantId } = req.body as { fmuId?: string | undefined; participantId?: string | undefined };
    if (!fmuId) {
      return res.status(400).json({ error: "Missing required field: fmuId" });
    }

    const pid = participantId ?? `fmu-${fmuId}-${Math.random().toString(36).slice(2, 6)}`;

    try {
      const participant = new FmuJsParticipant({
        id: pid,
        fmuId,
        storage,
      });
      session.addParticipant(participant);
      res.status(201).json({
        ok: true,
        participantId: pid,
        modelName: participant.modelName,
        variables: participant.metadata.variables.length,
      });
    } catch (err: unknown) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
    return;
  });

  // GET /api/v1/cosim/sessions/:id/participants — List session participants
  router.get("/sessions/:id/participants", optionalAuth, requireCosimAuthInProd, (req, res) => {
    const sessionId = String(req.params["id"] ?? "");
    const session = sessionManager.getSession(sessionId);
    if (!session) {
      return res.status(404).json({ error: "Session not found" });
    }
    if (!checkSessionOwnership(req, res, sessionId)) return;

    const participants = Array.from(session.participants.values()).map((p) => ({
      id: p.id,
      modelName: p.modelName,
      type: p.metadata.type,
      variables: p.metadata.variables.length,
    }));
    res.json({ participants });
    return;
  });

  // DELETE /api/v1/cosim/sessions/:id/participants/:pid — Remove a participant
  router.delete("/sessions/:id/participants/:pid", optionalAuth, requireCosimAuthInProd, (req, res) => {
    const sessionId = String(req.params["id"] ?? "");
    const session = sessionManager.getSession(sessionId);
    if (!session) {
      return res.status(404).json({ error: "Session not found" });
    }
    if (!checkSessionOwnership(req, res, sessionId)) return;

    try {
      session.removeParticipant(String(req.params["pid"] ?? ""));
      res.json({ ok: true });
    } catch (err: unknown) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
    return;
  });

  // ── Couplings ──

  // POST /api/v1/cosim/sessions/:id/couplings — Define variable couplings
  router.post("/sessions/:id/couplings", optionalAuth, requireCosimAuthInProd, (req, res) => {
    const sessionId = String(req.params["id"] ?? "");
    const session = sessionManager.getSession(sessionId);
    if (!session) {
      return res.status(404).json({ error: "Session not found" });
    }
    if (!checkSessionOwnership(req, res, sessionId)) return;

    const { from, to } = req.body as {
      from?: { participantId?: string | undefined; variableName?: string | undefined } | undefined;
      to?: { participantId?: string | undefined; variableName?: string | undefined } | undefined;
    };

    if (!from?.participantId || !from?.variableName || !to?.participantId || !to?.variableName) {
      return res.status(400).json({ error: "Missing coupling fields: from/to with participantId and variableName" });
    }

    try {
      session.addCoupling({
        from: { participantId: from.participantId, variableName: from.variableName },
        to: { participantId: to.participantId, variableName: to.variableName },
      });
      res.json({ ok: true, couplings: session.coupling.getAll() });
    } catch (err: unknown) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
    return;
  });

  // ── Orchestrator Control ──

  // POST /api/v1/cosim/sessions/:id/start — Start co-simulation
  router.post("/sessions/:id/start", optionalAuth, requireCosimAuthInProd, (req, res) => {
    const sessionId = String(req.params["id"] ?? "");
    const session = sessionManager.getSession(sessionId);
    if (!session) {
      return res.status(404).json({ error: "Session not found" });
    }
    if (!checkSessionOwnership(req, res, sessionId)) return;

    if (session.state !== "created") {
      return res.status(400).json({ error: `Cannot start session in state '${session.state}'` });
    }

    const database = req.app?.locals?.["database"] as LibraryDatabase | undefined;
    const reqUserId = (req as express.Request & { user?: { id?: number | undefined } | undefined }).user?.id;
    let dbJobId: number | undefined;
    const startTimeMs = Date.now();

    if (database && reqUserId) {
      const quota = checkComputeQuota(reqUserId, "standard", database, 0.05);
      if (!quota.allowed) {
        return res.status(402).json({
          error: "Payment Required",
          message: quota.reason,
          creditBalance: quota.userBalance,
          required: quota.estimatedCost,
        });
      }
      dbJobId = database.createJob(
        `Co-Simulation ${session.sessionId}`,
        "RUNNING",
        "COSIM",
        "api",
        null,
        { sessionId: session.sessionId, participants: session.participants.size },
        reqUserId,
      );
      const holdRes = database.holdUserCredits(
        reqUserId,
        quota.estimatedCost,
        dbJobId,
        `Escrow hold for Co-Simulation ${session.sessionId}`,
        { sessionId: session.sessionId, profile: "standard" },
      );
      if (!holdRes.success) {
        database.updateJobStatus(dbJobId, "FAILED");
        return res.status(402).json({
          error: "Payment Required",
          message: holdRes.reason,
          creditBalance: holdRes.newBalance,
          required: quota.estimatedCost,
        });
      }
      cosimBillingContext.set(session.sessionId, { userId: reqUserId, dbJobId, startTimeMs });
    }

    if (historianRecorder) {
      void historianRecorder
        .startRecording(session.sessionId, { site: "default", area: "default" })
        .catch((err: unknown) => {
          logger.warn(`[cosim] Historian startRecording failed for ${session.sessionId}`, { error: err });
        });
    }

    const orchestrator = new Orchestrator(session, mqttClient, {
      onComplete: () => {
        logger.info(`[cosim] Session ${session.sessionId} completed`);
        orchestrators.delete(session.sessionId);
        const billingCtx = cosimBillingContext.get(session.sessionId);
        if (database && billingCtx) {
          cosimBillingContext.delete(session.sessionId);
          const durationSec = Math.max(1, Math.round((Date.now() - billingCtx.startTimeMs) / 1000));
          const costCredits = calculateCostCredits(durationSec, getComputeProfile("standard"));
          database.updateJobStatus(billingCtx.dbJobId, "SUCCESS");
          database.updateJobAccounting(billingCtx.dbJobId, {
            computeProfile: "standard",
            cpuSeconds: durationSec * 2,
            costCredits,
          });
          database.settleUserEscrow(
            billingCtx.userId,
            billingCtx.dbJobId,
            costCredits,
            `Co-Simulation ${session.sessionId} completed`,
            { sessionId: session.sessionId, durationSec },
          );
        }
        if (historianRecorder) {
          void historianRecorder.stopRecording().catch(() => {});
        }
      },
      onError: (err: Error) => {
        logger.error(`[cosim] Session ${session.sessionId} error: ${err.message}`);
        orchestrators.delete(session.sessionId);
        const billingCtx = cosimBillingContext.get(session.sessionId);
        if (database && billingCtx) {
          cosimBillingContext.delete(session.sessionId);
          database.updateJobStatus(billingCtx.dbJobId, "FAILED");
          database.releaseUserEscrow(billingCtx.userId, billingCtx.dbJobId, err.message || "Co-simulation failed");
        }
        if (historianRecorder) {
          void historianRecorder.stopRecording().catch(() => {});
        }
      },
      onJacobianConvergence: (stats) => {
        logger.info(
          `[cosim] Session ${session.sessionId} Jacobian convergence: method=${stats.method}, iter=${stats.iterations}, residual=${stats.residual.toExponential(3)}`,
        );
      },
      onDeadReckoning: (event) => {
        logger.warn(
          `[cosim] Session ${session.sessionId} DeadReckoning: participant=${event.participantId}, var=${event.variableName}, val=${event.extrapolatedValue}, steps=${event.consecutiveSteps}`,
        );
      },
      onAlgebraicLoop: (report) => {
        logger.info(`[cosim] Session ${session.sessionId} AlgebraicLoops: detected ${report.loops.length} loop(s)`);
      },
    });

    orchestrators.set(session.sessionId, orchestrator);

    // Run asynchronously — don't await
    void orchestrator.run().catch((err: unknown) => logger.error("[cosim] Orchestrator run failed", { error: err }));

    res.json({ ok: true, state: "initializing", sessionId: session.sessionId });
    return;
  });

  // POST /api/v1/cosim/sessions/:id/pause — Pause simulation
  router.post("/sessions/:id/pause", optionalAuth, requireCosimAuthInProd, (req, res) => {
    const sessionId = String(req.params["id"] ?? "");
    const orchestrator = orchestrators.get(sessionId);
    if (!orchestrator) {
      return res.status(404).json({ error: "No running orchestrator for this session" });
    }
    if (!checkSessionOwnership(req, res, sessionId)) return;
    orchestrator.pause();
    res.json({ ok: true, state: "paused" });
    return;
  });

  // POST /api/v1/cosim/sessions/:id/resume — Resume simulation
  router.post("/sessions/:id/resume", optionalAuth, requireCosimAuthInProd, (req, res) => {
    const sessionId = String(req.params["id"] ?? "");
    const orchestrator = orchestrators.get(sessionId);
    if (!orchestrator) {
      return res.status(404).json({ error: "No running orchestrator for this session" });
    }
    if (!checkSessionOwnership(req, res, sessionId)) return;
    orchestrator.resume();
    res.json({ ok: true, state: "running" });
    return;
  });

  // POST /api/v1/cosim/sessions/:id/stop — Stop and terminate
  router.post("/sessions/:id/stop", optionalAuth, requireCosimAuthInProd, (req, res) => {
    const sessionId = String(req.params["id"] ?? "");
    const orchestrator = orchestrators.get(sessionId);
    if (!orchestrator) {
      return res.status(404).json({ error: "No running orchestrator for this session" });
    }
    if (!checkSessionOwnership(req, res, sessionId)) return;
    orchestrator.abort();
    orchestrators.delete(sessionId);
    const database = req.app?.locals?.["database"] as LibraryDatabase | undefined;
    const billingCtx = cosimBillingContext.get(sessionId);
    if (database && billingCtx) {
      cosimBillingContext.delete(sessionId);
      database.updateJobStatus(billingCtx.dbJobId, "CANCELLED");
      database.releaseUserEscrow(billingCtx.userId, billingCtx.dbJobId, "Co-simulation stopped by user");
    }
    if (historianRecorder) {
      void historianRecorder.stopRecording().catch(() => {});
    }
    res.json({ ok: true, state: "stopping" });
    return;
  });

  // DELETE /api/v1/cosim/sessions/:id — Remove completed/failed session
  router.delete("/sessions/:id", optionalAuth, requireCosimAuthInProd, (req, res) => {
    const sessionId = String(req.params["id"] ?? "");
    if (!checkSessionOwnership(req, res, sessionId)) return;
    orchestrators.delete(sessionId);
    cosimSessionOwners.delete(sessionId);
    cosimSessionLastAccess.delete(sessionId);
    cosimBillingContext.delete(sessionId);
    sessionManager.removeSession(sessionId);
    res.json({ ok: true });
  });

  // POST /api/v1/cosim/eval — Evaluate parameter vector against an active session or FMU/PSCAD/PSS/E model
  registerTypedRoute(
    router,
    {
      method: "post",
      mountPath: "/api/v1/cosim",
      path: "/eval",
      summary: "Evaluate parameter vector against a co-simulation session or FMU",
      tags: ["cosim"],
      security: AUTH_SECURITY,
      middleware: [optionalAuth, requireCosimAuthInProd],
      body: {
        type: "object",
        properties: {
          sessionId: { type: "string" },
          fmuId: { type: "string" },
          parameters: {
            type: "object",
            properties: {},
            additionalProperties: { type: "number" },
          },
          objective: { type: "string" },
          stopTime: { type: "number" },
          stepSize: { type: "number" },
        },
      } as const,
      responses: {
        200: {
          description: "Co-simulation objective evaluation result",
          schema: {
            type: "object",
            properties: {
              ok: { type: "boolean", required: true },
              score: { type: "number", required: true },
              loss: { type: "number", required: true },
              objective: { type: "string" },
              value: { type: "number", required: true },
              outputs: {
                type: "object",
                required: true,
                properties: {},
                additionalProperties: { type: "number" },
              },
            },
          } as const,
        },
      },
    },
    async ({ req, res, body, send }) => {
      try {
        pruneExpiredCosimSessions();
        const {
          sessionId,
          fmuId,
          parameters,
          objective,
          stopTime = 1.0,
          stepSize = 0.01,
        } = (body ?? {}) as {
          sessionId?: string | undefined;
          fmuId?: string | undefined;
          parameters?: Record<string, number> | undefined;
          objective?: string | undefined;
          stopTime?: number | undefined;
          stepSize?: number | undefined;
        };

        if (!parameters || typeof parameters !== "object") {
          res.status(400).json({ error: "Missing 'parameters' object in request body" });
          return;
        }
        if (
          !Number.isFinite(stopTime) ||
          !Number.isFinite(stepSize) ||
          stepSize <= 0 ||
          stopTime <= 0 ||
          stopTime / stepSize > 50_000
        ) {
          res.status(400).json({ error: "Invalid simulation bounds for /api/v1/cosim/eval (max 50,000 steps)" });
          return;
        }

        if (sessionId) {
          if (!checkSessionOwnership(req, res, sessionId)) return;
          const session = sessionManager.getSession(sessionId);
          if (!session) {
            res.status(404).json({ error: "Co-simulation session not found" });
            return;
          }
          touchCosimSession(sessionId);
          const paramMap = new Map<string, number>();
          for (const [k, v] of Object.entries(parameters)) {
            if (typeof v === "number" && Number.isFinite(v)) paramMap.set(k, v);
          }
          for (const part of session.participants.values()) {
            if (typeof part.setInputs === "function") {
              await part.setInputs(paramMap);
            }
          }
          let targetVal: number | undefined;
          const outputs: Record<string, number> = {};
          for (const part of session.participants.values()) {
            await part.initialize(0, stopTime, stepSize);
            await part.doStep(0, stopTime);
            const out = await part.getOutputs();
            for (const [k, v] of out) {
              if (typeof v === "number" && Number.isFinite(v)) {
                outputs[k] = v;
                if (objective && (k === objective || k.endsWith(`.${objective}`))) {
                  targetVal = v;
                }
              }
            }
          }
          if (targetVal === undefined) {
            const firstVal = Object.values(outputs)[0];
            if (firstVal === undefined) {
              res
                .status(422)
                .json({ error: `Objective '${objective ?? ""}' produced no numeric outputs from session.` });
              return;
            }
            targetVal = firstVal;
          }
          const score = Math.abs(targetVal);
          send(200, { ok: true, score, loss: score, objective, value: targetVal, outputs });
          return;
        }

        if (fmuId) {
          const stored = storage.get(fmuId);
          if (!stored) {
            res.status(404).json({ error: `FMU '${fmuId}' not found in storage` });
            return;
          }
          const part = new FmuJsParticipant({ id: "eval", fmuId, storage });
          const paramMap = new Map<string, number>();
          for (const [k, v] of Object.entries(parameters)) {
            if (typeof v === "number" && Number.isFinite(v)) paramMap.set(k, v);
          }
          await part.initialize(0, stopTime, stepSize);
          await part.setInputs(paramMap);
          const nSteps = Math.max(1, Math.round(stopTime / stepSize));
          for (let s = 0; s < nSteps; s++) {
            await part.doStep(s * stepSize, stepSize);
          }
          const out = await part.getOutputs();
          const outputs: Record<string, number> = {};
          for (const [k, v] of out) {
            if (typeof v === "number" && Number.isFinite(v)) outputs[k] = v;
          }
          const val = objective && outputs[objective] !== undefined ? outputs[objective]! : Object.values(outputs)[0];
          if (val === undefined) {
            res.status(422).json({ error: `Objective '${objective ?? ""}' produced no numeric FMU outputs.` });
            return;
          }
          const score = Math.abs(val);
          send(200, { ok: true, score, loss: score, objective, value: val, outputs });
          return;
        }

        res.status(400).json({ error: "Provide either 'sessionId' or 'fmuId' to evaluate co-simulation objective." });
      } catch (err: unknown) {
        logger.error("[CosimRouter] Objective evaluation error", { error: err });
        res.status(500).json({ error: publicErrorMessage(err, "Failed to evaluate co-simulation objective") });
      }
    },
  );

  return router;
}

/**
 * Create the MQTT participant discovery router.
 * @param mqttClient  MQTT client that has subscribed to participant metadata
 */
export function mqttParticipantsRouter(mqttClient: CosimMqttClient | null): express.Router {
  const router = express.Router();
  router.use(defaultApiLimiter);

  // GET /api/v1/mqtt/participants — List all active MQTT participants
  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: "/api/v1/mqtt/participants",
      path: "/",
      summary: "List active MQTT co-simulation participants",
      tags: ["cosim", "mqtt"],
      responses: {
        200: {
          description: "Active MQTT participants and connection state",
          schema: {
            type: "object",
            properties: {
              participants: {
                type: "array",
                required: true,
                items: {
                  type: "object",
                  properties: {
                    participantId: { type: "string", required: true },
                    modelName: { type: "string", required: true },
                    type: { type: "string", required: true },
                    classKind: { type: "string", required: true },
                    description: { type: "string" },
                  },
                  additionalProperties: true,
                },
              },
              connected: { type: "boolean", required: true },
            },
          } as const,
        },
      },
    },
    ({ send }) => {
      if (!mqttClient) {
        send(200, { participants: [], connected: false });
        return;
      }

      const participants = Array.from(mqttClient.participants.values());
      send(200, {
        participants,
        connected: mqttClient.connected,
      });
    },
  );

  // GET /api/v1/mqtt/participants/:id — Get participant metadata
  router.get("/:id", (req, res) => {
    if (!mqttClient) {
      return res.status(503).json({ error: "MQTT not connected" });
    }

    const meta = mqttClient.participants.get(req.params["id"] ?? "");
    if (!meta) {
      return res.status(404).json({ error: "Participant not found" });
    }

    res.json(meta);
    return;
  });

  // GET /api/v1/mqtt/participants/:id/variables — Get variable snapshot
  router.get("/:id/variables", (req, res) => {
    if (!mqttClient) {
      return res.status(503).json({ error: "MQTT not connected" });
    }

    const meta = mqttClient.participants.get(req.params["id"] ?? "");
    if (!meta) {
      return res.status(404).json({ error: "Participant not found" });
    }

    res.json({ variables: meta.variables });
    return;
  });

  // GET /api/v1/mqtt/participants/:id/tree — Get as Modelica-compatible tree node
  router.get("/:id/tree", (req, res) => {
    if (!mqttClient) {
      return res.status(503).json({ error: "MQTT not connected" });
    }

    const meta = mqttClient.participants.get(req.params["id"] ?? "");
    if (!meta) {
      return res.status(404).json({ error: "Participant not found" });
    }

    const treeNode = {
      id: `mqtt://${meta.participantId}`,
      name: meta.modelName,
      compositeName: `mqtt://${meta.participantId}`,
      classKind: meta.classKind,
      hasChildren: false,
      iconSvg: meta.iconSvg,
      variables: meta.variables,
      mqttParticipant: true,
      participantId: meta.participantId,
    };

    res.json(treeNode);
    return;
  });

  // POST /api/v1/mqtt/participants/:id/variables — Set input variable values
  router.post("/:id/variables", optionalAuth, (req, res) => {
    if (process.env["NODE_ENV"] === "production") {
      const user = (req as express.Request & { user?: { id?: number | undefined } | undefined }).user;
      if (!user?.id) {
        return res.status(401).json({ error: "Authentication required" });
      }
    }
    if (!mqttClient) {
      return res.status(503).json({ error: "MQTT not connected" });
    }

    const meta = mqttClient.participants.get(String(req.params["id"] ?? ""));
    if (!meta) {
      return res.status(404).json({ error: "Participant not found" });
    }

    const { values } = req.body as { values?: Record<string, number> | undefined };
    if (!values || typeof values !== "object") {
      return res.status(400).json({ error: "Missing 'values' object in request body" });
    }

    const publishableClient = mqttClient as CosimMqttClient & {
      publishVariable?: ((participantId: string, varName: string, val: number) => void) | undefined;
    };
    for (const [varName, val] of Object.entries(values)) {
      try {
        publishableClient.publishVariable?.(meta.participantId, varName, val);
        const existingVar = (meta.variables as { name: string; start?: number | undefined }[] | undefined)?.find(
          (v) => v.name === varName,
        );
        if (existingVar) {
          existingVar.start = val;
        }
      } catch {
        // Ignore publish errors on disconnected brokers
      }
    }

    res.json({ ok: true, published: Object.keys(values).length });
    return;
  });

  return router;
}
