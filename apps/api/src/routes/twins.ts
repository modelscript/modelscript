// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  calibrateManufacturingOverlay,
  createWorkpieceState,
  REFERENCE_MATERIALS,
  REFERENCE_TOOLS,
  REFERENCE_UMPS,
  runShadowTwinSync,
  type CalibrationResult,
  type LiveEquipmentSample,
  type UmpExecutionRequest,
} from "@modelscript/manufacturing";
import type { ManufacturingFidelity } from "@modelscript/runtime";
import type { Request, Response, Router } from "express";
import { Router as createRouter } from "express";
import type { LibraryDatabase } from "../database.js";
import { requireAuth } from "../middleware/auth-middleware.js";
import { defaultApiLimiter } from "../middleware/rate-limiter.js";
import { registerTypedRoute } from "../middleware/typed-route.js";
import { twinManager } from "../services/twin/index.js";
import { publicErrorMessage } from "../util/http-error.js";
import { logger } from "../util/logger.js";

const TWIN_SCHEMA = {
  type: "object",
  properties: {
    id: { type: "number", required: true },
    instance_id: { type: "number", required: true },
    instance_serial: { type: "string", required: true },
    package_name: { type: "string", required: true },
    package_version: { type: "string", required: true },
    name: { type: "string", required: true },
    modelica_class: { type: "string", required: true },
    status: { type: "string", required: true },
    health_score: { type: "number", required: true },
    config: { type: "string", required: true },
    current_parameters: { type: "string", required: true },
    current_weights: { type: "string", required: true, nullable: true },
    created_at: { type: "string", required: true },
    last_telemetry_at: { type: "string", required: true, nullable: true },
    last_adapted_at: { type: "string", required: true, nullable: true },
  },
} as const;

const TWIN_PROPOSAL_SCHEMA = {
  type: "object",
  properties: {
    id: { type: "number", required: true },
    twin_id: { type: "number", required: true },
    post_id: { type: "string", required: true, nullable: true },
    adaptation_id: { type: "number", required: true },
    status: { type: "string", required: true },
    reviewer_id: { type: "number", required: true, nullable: true },
    review_notes: { type: "string", required: true, nullable: true },
    reviewed_at: { type: "string", required: true, nullable: true },
    created_at: { type: "string", required: true },
    twin_name: { type: "string", required: true },
    prior_parameters: { type: "string", required: true },
    updated_parameters: { type: "string", required: true },
  },
} as const;

const TWIN_ADAPTATION_SCHEMA = {
  type: "object",
  properties: {
    id: { type: "number", required: true },
    twin_id: { type: "number", required: true },
    trigger_reason: { type: "string", required: true },
    prior_parameters: { type: "string", required: true },
    updated_parameters: { type: "string", required: true },
    residual_before: { type: "number", required: true },
    residual_after: { type: "number", required: true },
    iterations: { type: "number", required: true },
    created_at: { type: "string", required: true },
  },
} as const;

const twinOwnershipCache = new Map<number, { ownerId: number; orgId: number | null }>();

function isAdminUser(req: Request): boolean {
  const user = req.user;
  return Boolean(user && (user.role === "admin" || user.accountType === "admin" || user.account_type === "admin"));
}

function extractTwinOwnership(twin: { id: number; config?: string | undefined }): {
  ownerId?: number | undefined;
  orgId?: number | null | undefined;
} {
  let ownerId: number | undefined;
  let orgId: number | null | undefined;
  if (typeof twin.config === "string" && twin.config.trim()) {
    try {
      const parsed = JSON.parse(twin.config) as Record<string, unknown>;
      if (typeof parsed["ownerId"] === "number" && Number.isFinite(parsed["ownerId"])) {
        ownerId = parsed["ownerId"];
      }
      if (typeof parsed["orgId"] === "number" && Number.isFinite(parsed["orgId"])) {
        orgId = parsed["orgId"];
      }
    } catch {
      // Ignore malformed config JSON
    }
  }
  const cached = twinOwnershipCache.get(twin.id);
  if (ownerId === undefined && cached) {
    ownerId = cached.ownerId;
  }
  if (orgId === undefined && cached) {
    orgId = cached.orgId;
  }
  return { ownerId, orgId };
}

function canAccessTwin(
  req: Request,
  twin: { id: number; config?: string | undefined },
  database: LibraryDatabase,
): boolean {
  if (isAdminUser(req)) return true;
  const userId = req.user?.id;
  if (!userId) return false;
  const { ownerId, orgId } = extractTwinOwnership(twin);
  if (ownerId !== undefined && ownerId === userId) {
    return true;
  }
  if (orgId !== undefined && orgId !== null) {
    try {
      if (database.getOrgMemberRole(orgId, userId)) {
        return true;
      }
    } catch {
      return false;
    }
  }
  return false;
}

export function twinsRouter(database: LibraryDatabase): Router {
  const router = createRouter();
  router.use(defaultApiLimiter);
  router.use(requireAuth);

  /**
   * POST /api/v1/twins
   * Deploy a new operational digital twin instance bound to a hardware serial number.
   */
  registerTypedRoute(
    router,
    {
      method: "post",
      mountPath: "/api/v1/twins",
      path: "/",
      summary: "Deploy a new digital twin instance",
      tags: ["twins"],
      body: {
        type: "object",
        properties: {
          serialNumber: { type: "string", required: true },
          name: { type: "string", required: true },
          modelicaClass: { type: "string" },
          config: { type: "object", properties: {}, additionalProperties: true },
          initialParameters: {
            type: "object",
            properties: {},
            additionalProperties: { type: "number" },
          },
        },
      } as const,
      responses: {
        201: {
          description: "Digital twin deployed",
          schema: {
            type: "object",
            properties: {
              twin: { ...TWIN_SCHEMA, required: true },
            },
          } as const,
        },
      },
    },
    ({ req, res, body, send }) => {
      const authUser = req.user;
      if (!authUser?.id) {
        res.status(401).json({ error: "Authentication required" });
        return;
      }

      const { serialNumber, name, modelicaClass, config, initialParameters } = body ?? {};

      if (!serialNumber || typeof serialNumber !== "string") {
        res.status(400).json({ error: "serialNumber is required" });
        return;
      }

      if (!name || typeof name !== "string") {
        res.status(400).json({ error: "name is required" });
        return;
      }

      let orgId: number | null = null;
      const rawOrgHeader = req.headers["x-modelscript-org-id"];
      if (typeof rawOrgHeader === "string" && rawOrgHeader.trim() !== "") {
        const trimmed = rawOrgHeader.trim();
        if (!/^\d+$/.test(trimmed)) {
          res.status(400).json({ error: "Invalid x-modelscript-org-id header" });
          return;
        }
        const parsedOrgId = Number(trimmed);
        if (!isAdminUser(req) && !database.getOrgMemberRole(parsedOrgId, authUser.id)) {
          res.status(403).json({ error: "Forbidden: not a member of the requested organization" });
          return;
        }
        orgId = parsedOrgId;
      }

      const instance = database.getInstanceBySerialNumber(serialNumber);
      if (!instance) {
        res.status(404).json({ error: `Hardware instance with serial '${serialNumber}' not found` });
        return;
      }

      let configObj: Record<string, unknown> = {};
      if (config && typeof config === "object" && !Array.isArray(config)) {
        configObj = { ...(config as Record<string, unknown>) };
      } else {
        const rawConfig: unknown = config;
        if (typeof rawConfig === "string" && rawConfig.trim()) {
          try {
            const parsed = JSON.parse(rawConfig);
            if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
              configObj = parsed as Record<string, unknown>;
            }
          } catch {
            configObj = {};
          }
        }
      }
      configObj["ownerId"] = authUser.id;
      if (orgId !== null) {
        configObj["orgId"] = orgId;
      }
      const twinConfig = JSON.stringify(configObj);
      const currentParams =
        initialParameters && typeof initialParameters === "object"
          ? JSON.stringify(initialParameters)
          : JSON.stringify({ R_th: 0.15, P_loss: 100.0, C_th: 20.0, T_amb: 25.0 });

      try {
        const twinId = database.createTwin({
          instanceId: instance.id,
          name,
          modelicaClass: modelicaClass || "Powertrain.InverterCoolingCircuit",
          config: twinConfig,
          currentParameters: currentParams,
        });
        twinOwnershipCache.set(twinId, { ownerId: authUser.id, orgId });

        const twin = database.getTwin(twinId);
        if (!twin) {
          res.status(500).json({ error: "Failed to create digital twin" });
          return;
        }
        send(201, { twin });
      } catch (err: unknown) {
        res.status(500).json({ error: publicErrorMessage(err, "Failed to create digital twin") });
      }
    },
  );

  /**
   * GET /api/v1/twins
   * List registered digital twins.
   */
  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: "/api/v1/twins",
      path: "/",
      summary: "List registered digital twins",
      tags: ["twins"],
      query: {
        type: "object",
        properties: {
          limit: { type: "string", description: "Maximum number of digital twins to return (1-100)." },
        },
      } as const,
      responses: {
        200: {
          description: "Registered digital twins",
          schema: {
            type: "object",
            properties: {
              twins: { type: "array", required: true, items: TWIN_SCHEMA },
            },
          } as const,
        },
      },
    },
    ({ req, query, send }) => {
      const limit = Math.min(Number(query.limit) || 50, 100);
      const twins = database.listTwins(limit).filter((t) => canAccessTwin(req, t, database));
      send(200, { twins });
    },
  );

  /**
   * GET /api/v1/twins/:id
   * Get full state of a digital twin.
   */
  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: "/api/v1/twins",
      path: "/:id",
      summary: "Get full state of a digital twin",
      tags: ["twins"],
      params: {
        type: "object",
        properties: {
          id: { type: "string", required: true },
        },
      } as const,
      responses: {
        200: {
          description: "Digital twin state, proposals, and recent adaptations",
          schema: {
            type: "object",
            properties: {
              twin: { ...TWIN_SCHEMA, required: true },
              activeSession: {
                type: "object",
                required: true,
                properties: {
                  currentParameters: {
                    type: "object",
                    required: true,
                    properties: {},
                    additionalProperties: { type: "number" },
                  },
                  healthScore: { type: "number", required: true },
                  status: { type: "string", required: true },
                  sampleCount: { type: "number", required: true },
                  timeRange: {
                    type: "object",
                    required: true,
                    nullable: true,
                    properties: {
                      startTime: { type: "number", required: true },
                      endTime: { type: "number", required: true },
                    },
                  },
                },
              },
              proposals: { type: "array", required: true, items: TWIN_PROPOSAL_SCHEMA },
              recentAdaptations: { type: "array", required: true, items: TWIN_ADAPTATION_SCHEMA },
            },
          } as const,
        },
      },
    },
    async ({ req, params, res, send }) => {
      const twinId = Number(params.id);
      if (isNaN(twinId)) {
        res.status(400).json({ error: "Invalid twin ID" });
        return;
      }

      const twin = database.getTwin(twinId);
      if (!twin) {
        res.status(404).json({ error: `Digital Twin #${twinId} not found` });
        return;
      }
      if (!canAccessTwin(req, twin, database)) {
        res.status(403).json({ error: "Forbidden: you do not have access to this digital twin" });
        return;
      }

      try {
        const session = await twinManager.getOrCreateSession(twinId, database);
        const proposals = database.listTwinProposals(twinId);
        const adaptations = database.listTwinAdaptations(twinId, 10);

        send(200, {
          twin,
          activeSession: {
            currentParameters: session.currentParameters,
            healthScore: session.healthScore,
            status: session.status,
            sampleCount: session.buffer.getSampleCount(),
            timeRange: session.buffer.getTimeRange(),
          },
          proposals,
          recentAdaptations: adaptations,
        });
      } catch (err: unknown) {
        res.status(500).json({ error: publicErrorMessage(err, "Failed to load digital twin") });
      }
    },
  );

  /**
   * POST /api/v1/twins/:id/telemetry
   * Ingest real-time telemetry sample batch or single point.
   */
  router.post("/:id/telemetry", async (req: Request, res: Response): Promise<void> => {
    if (!req.user?.id) {
      res.status(401).json({ error: "Authentication required" });
      return;
    }

    const twinId = Number(req.params["id"]);
    if (isNaN(twinId)) {
      res.status(400).json({ error: "Invalid twin ID" });
      return;
    }

    const { timestamp, channels, samples } = req.body;

    try {
      const twin = database.getTwin(twinId);
      if (!twin) {
        res.status(404).json({ error: `Digital Twin #${twinId} not found` });
        return;
      }
      if (!canAccessTwin(req, twin, database)) {
        res.status(403).json({ error: "Forbidden: you do not have access to this digital twin" });
        return;
      }

      if (Array.isArray(samples)) {
        if (samples.length > 5000) {
          res.status(400).json({ error: "Telemetry batch exceeds maximum of 5000 samples" });
          return;
        }
        let lastResult: Awaited<ReturnType<typeof twinManager.ingestTelemetry>> | undefined;
        for (let idx = 0; idx < samples.length; idx++) {
          const sample = samples[idx]!;
          const isLast = idx === samples.length - 1;
          lastResult = await twinManager.ingestTelemetry(
            twinId,
            Number(sample.timestamp ?? sample.t),
            sample.channels ?? sample.y ?? [],
            database,
            !isLast,
          );
        }
        res.json({ success: true, processed: samples.length, lastResult });
        return;
      }

      if (typeof timestamp !== "number" || !Array.isArray(channels)) {
        res
          .status(400)
          .json({ error: "Payload must provide 'timestamp' (number) and 'channels' (array) or 'samples' (array)" });
        return;
      }

      const result = await twinManager.ingestTelemetry(twinId, timestamp, channels, database);
      res.json({ success: true, ...result });
    } catch (err: unknown) {
      res.status(500).json({ error: publicErrorMessage(err, "Failed to ingest telemetry") });
    }
  });

  let activeTwinSseClients = 0;
  const MAX_TWIN_SSE_CLIENTS = 100;

  /**
   * GET /api/v1/twins/:id/stream
   * Real-time Server-Sent Events stream of telemetry, residuals, and drift events.
   */
  router.get("/:id/stream", async (req: Request, res: Response): Promise<void> => {
    const twinId = Number(req.params["id"]);
    if (isNaN(twinId)) {
      res.status(400).json({ error: "Invalid twin ID" });
      return;
    }
    if (activeTwinSseClients >= MAX_TWIN_SSE_CLIENTS) {
      res.status(503).json({ error: "Too many active twin stream connections" });
      return;
    }

    try {
      const twin = database.getTwin(twinId);
      if (!twin) {
        res.status(404).json({ error: `Digital Twin #${twinId} not found` });
        return;
      }
      if (!canAccessTwin(req, twin, database)) {
        res.status(403).json({ error: "Forbidden: you do not have access to this digital twin" });
        return;
      }

      await twinManager.getOrCreateSession(twinId, database);
      activeTwinSseClients++;

      res.setHeader("Content-Type", "text/event-stream");
      res.setHeader("Cache-Control", "no-cache");
      res.setHeader("Connection", "keep-alive");
      res.flushHeaders?.();

      const unsubscribe = twinManager.subscribe(twinId, (event) => {
        res.write(`data: ${JSON.stringify(event)}\n\n`);
      });

      // Send initial hello
      res.write(`data: ${JSON.stringify({ type: "connected", twinId })}\n\n`);

      const heartbeatInterval = setInterval(() => {
        try {
          res.write(`: heartbeat\n\n`);
        } catch {
          clearInterval(heartbeatInterval);
        }
      }, 15_000);
      heartbeatInterval.unref?.();

      req.on("close", () => {
        activeTwinSseClients = Math.max(0, activeTwinSseClients - 1);
        clearInterval(heartbeatInterval);
        unsubscribe();
      });
    } catch (err: unknown) {
      res.status(500).json({ error: publicErrorMessage(err, "Failed to open twin telemetry stream") });
    }
  });

  /**
   * POST /api/v1/twins/:id/adapt
   * Trigger on-demand MHE calibration (manual override).
   */
  router.post("/:id/adapt", async (req: Request, res: Response): Promise<void> => {
    if (!req.user?.id) {
      res.status(401).json({ error: "Authentication required" });
      return;
    }

    const twinId = Number(req.params["id"]);
    if (isNaN(twinId)) {
      res.status(400).json({ error: "Invalid twin ID" });
      return;
    }

    const reason = req.body?.reason || "manual";

    try {
      const twin = database.getTwin(twinId);
      if (!twin) {
        res.status(404).json({ error: `Digital Twin #${twinId} not found` });
        return;
      }
      if (!canAccessTwin(req, twin, database)) {
        res.status(403).json({ error: "Forbidden: you do not have access to this digital twin" });
        return;
      }

      const result = await twinManager.adaptTwin(twinId, reason, database);
      res.json({
        success: true,
        converged: result.converged,
        iterations: result.iterations,
        lossBefore: result.lossBefore,
        lossAfter: result.lossAfter,
        calibratedParameters: result.calibratedParameters,
        parameterDeltas: result.parameterDeltas,
      });
    } catch (err: unknown) {
      res.status(500).json({ error: publicErrorMessage(err, "Failed to calibrate digital twin") });
    }
  });

  /**
   * POST /api/v1/twins/:id/prognostics
   * Run forward predictive simulation under projected mission profile; return RUL.
   */
  router.post("/:id/prognostics", async (req: Request, res: Response): Promise<void> => {
    if (!req.user?.id) {
      res.status(401).json({ error: "Authentication required" });
      return;
    }

    const twinId = Number(req.params["id"]);
    if (isNaN(twinId)) {
      res.status(400).json({ error: "Invalid twin ID" });
      return;
    }

    const dutyStressTempK = Number(req.body?.dutyStressTempK) || 343.15;
    const currentDamage = Number(req.body?.currentDamage) || 0.35;

    try {
      const twin = database.getTwin(twinId);
      if (!twin) {
        res.status(404).json({ error: `Digital Twin #${twinId} not found` });
        return;
      }
      if (!canAccessTwin(req, twin, database)) {
        res.status(403).json({ error: "Forbidden: you do not have access to this digital twin" });
        return;
      }

      const forecast = await twinManager.predictPrognostics(twinId, dutyStressTempK, currentDamage, database);
      res.json(forecast);
    } catch (err: unknown) {
      res.status(500).json({ error: publicErrorMessage(err, "Failed to compute twin prognostics") });
    }
  });

  /**
   * GET /api/v1/twins/:id/proposals
   * List pending Physics PRs for this twin.
   */
  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: "/api/v1/twins",
      path: "/:id/proposals",
      summary: "List Physics PR proposals for a digital twin",
      tags: ["twins"],
      params: {
        type: "object",
        properties: {
          id: { type: "string", required: true },
        },
      } as const,
      query: {
        type: "object",
        properties: {
          status: { type: "string", description: "Filter proposals by status (open, approved, rejected)." },
        },
      } as const,
      responses: {
        200: {
          description: "Digital twin parameter proposals",
          schema: {
            type: "object",
            properties: {
              proposals: { type: "array", required: true, items: TWIN_PROPOSAL_SCHEMA },
            },
          } as const,
        },
      },
    },
    ({ req, params, query, res, send }) => {
      const twinId = Number(params.id);
      if (isNaN(twinId)) {
        res.status(400).json({ error: "Invalid twin ID" });
        return;
      }

      const twin = database.getTwin(twinId);
      if (!twin) {
        res.status(404).json({ error: `Digital Twin #${twinId} not found` });
        return;
      }
      if (!canAccessTwin(req, twin, database)) {
        res.status(403).json({ error: "Forbidden: you do not have access to this digital twin" });
        return;
      }

      const status = typeof query.status === "string" ? query.status : undefined;
      const proposals = database.listTwinProposals(twinId, status);
      send(200, { proposals });
    },
  );

  /**
   * POST /api/v1/twins/:id/proposals/:proposalId/approve
   * Approve a Physics PR: commits calibrated parameters to active baseline.
   */
  registerTypedRoute(
    router,
    {
      method: "post",
      mountPath: "/api/v1/twins",
      path: "/:id/proposals/:proposalId/approve",
      summary: "Approve a Physics PR proposal",
      tags: ["twins"],
      params: {
        type: "object",
        properties: {
          id: { type: "string", required: true },
          proposalId: { type: "string", required: true },
        },
      } as const,
      body: {
        type: "object",
        properties: {
          notes: { type: "string" },
          reviewerId: { type: "number" },
        },
      } as const,
      responses: {
        200: {
          description: "Proposal approved",
          schema: {
            type: "object",
            properties: {
              success: { type: "boolean", required: true },
              status: { type: "string", required: true },
              proposal: { ...TWIN_PROPOSAL_SCHEMA, required: true, nullable: true },
            },
          } as const,
        },
      },
    },
    async ({ req, params, body, res, send }) => {
      const authUser = req.user;
      if (!authUser?.id) {
        res.status(401).json({ error: "Authentication required" });
        return;
      }

      const proposalId = Number(params.proposalId);
      const twinId = Number(params.id);
      if (isNaN(proposalId) || isNaN(twinId)) {
        res.status(400).json({ error: "Invalid proposal or twin ID" });
        return;
      }

      const twin = database.getTwin(twinId);
      if (!twin) {
        res.status(404).json({ error: `Digital Twin #${twinId} not found` });
        return;
      }
      if (!canAccessTwin(req, twin, database)) {
        res.status(403).json({ error: "Forbidden: only the twin owner, org member, or admin can approve proposals" });
        return;
      }

      const reviewerId = authUser.id;
      const notes = body?.notes;

      const existingProposal = database.getTwinProposal(proposalId);
      if (!existingProposal || existingProposal.twin_id !== twinId) {
        res.status(404).json({ error: "Proposal not found for this digital twin" });
        return;
      }

      const ok = database.reviewTwinProposal(proposalId, "approved", reviewerId, notes);
      if (!ok) {
        res.status(400).json({ error: "Proposal cannot be approved (not found or already closed)" });
        return;
      }

      const proposal = database.getTwinProposal(proposalId);
      if (proposal) {
        try {
          const session = await twinManager.getOrCreateSession(twinId, database);
          const updatedParams = JSON.parse(proposal.updated_parameters);
          for (const [k, v] of Object.entries(updatedParams)) {
            session.currentParameters[k] = Number(v);
          }
        } catch (err) {
          logger.error("Failed to sync session parameters", { error: err });
        }
      }

      send(200, { success: true, status: "approved", proposal: proposal ?? null });
    },
  );

  /**
   * POST /api/v1/twins/:id/proposals/:proposalId/reject
   * Reject a Physics PR with explanation notes.
   */
  registerTypedRoute(
    router,
    {
      method: "post",
      mountPath: "/api/v1/twins",
      path: "/:id/proposals/:proposalId/reject",
      summary: "Reject a Physics PR proposal",
      tags: ["twins"],
      params: {
        type: "object",
        properties: {
          id: { type: "string", required: true },
          proposalId: { type: "string", required: true },
        },
      } as const,
      body: {
        type: "object",
        properties: {
          notes: { type: "string" },
          reviewerId: { type: "number" },
        },
      } as const,
      responses: {
        200: {
          description: "Proposal rejected",
          schema: {
            type: "object",
            properties: {
              success: { type: "boolean", required: true },
              status: { type: "string", required: true },
              proposal: { ...TWIN_PROPOSAL_SCHEMA, required: true, nullable: true },
            },
          } as const,
        },
      },
    },
    ({ req, params, body, res, send }) => {
      const authUser = req.user;
      if (!authUser?.id) {
        res.status(401).json({ error: "Authentication required" });
        return;
      }

      const proposalId = Number(params.proposalId);
      const twinId = Number(params.id);
      if (isNaN(proposalId) || isNaN(twinId)) {
        res.status(400).json({ error: "Invalid proposal ID" });
        return;
      }

      const twin = database.getTwin(twinId);
      if (!twin) {
        res.status(404).json({ error: `Digital Twin #${twinId} not found` });
        return;
      }
      if (!canAccessTwin(req, twin, database)) {
        res.status(403).json({ error: "Forbidden: only the twin owner, org member, or admin can reject proposals" });
        return;
      }

      const existingProposal = database.getTwinProposal(proposalId);
      if (!existingProposal || existingProposal.twin_id !== twinId) {
        res.status(404).json({ error: "Proposal not found for this digital twin" });
        return;
      }

      const reviewerId = authUser.id;
      const notes = body?.notes;

      const ok = database.reviewTwinProposal(proposalId, "rejected", reviewerId, notes);
      if (!ok) {
        res.status(400).json({ error: "Proposal cannot be rejected (not found or already closed)" });
        return;
      }

      const proposal = database.getTwinProposal(proposalId);
      send(200, { success: true, status: "rejected", proposal: proposal ?? null });
    },
  );

  /**
   * POST /api/v1/twins/manufacturing/sync
   * Synchronize a manufacturing Shadow Digital Twin against live equipment telemetry
   * and optionally calibrate an overlay manifest from detected drift residuals.
   */
  registerTypedRoute(
    router,
    {
      method: "post",
      mountPath: "/api/v1/twins",
      path: "/manufacturing/sync",
      summary: "Synchronize manufacturing shadow twin telemetry",
      tags: ["twins", "manufacturing"],
      body: {
        type: "object",
        properties: {
          fidelity: {
            type: "string",
            enum: ["L0-dae", "L1-cosim", "L2-continuum", "L3-surrogate"] as const,
          },
          liveSamples: {
            type: "array",
            required: true,
            items: {
              type: "object",
              properties: {
                timeSec: { type: "number", required: true },
                powerKw: { type: "number" },
                cuttingForceN: { type: "number" },
                temperatureK: { type: "number" },
                spindleRpm: { type: "number" },
              },
            },
          },
          calibrateOverlay: { type: "boolean" },
          overlayPackageName: { type: "string" },
          overlayVersion: { type: "string" },
        },
      } as const,
      responses: {
        200: {
          description: "Shadow twin sync report and optional calibrated overlay",
          schema: {
            type: "object",
            properties: {
              twinReport: { type: "object", properties: {}, additionalProperties: true, required: true },
              calibration: { type: "object", properties: {}, additionalProperties: true },
            },
          } as const,
        },
      },
    },
    ({ req, body, res, send }) => {
      if (!req.user?.id) {
        res.status(401).json({ error: "Authentication required" });
        return;
      }

      const rawBody = body as Record<string, unknown> | undefined;
      if (!rawBody || !Array.isArray(rawBody["liveSamples"])) {
        res.status(400).json({ error: "liveSamples array is required" });
        return;
      }

      const allowedFidelities = new Set<ManufacturingFidelity>(["L0-dae", "L1-cosim", "L2-continuum", "L3-surrogate"]);
      const rawFidelity = rawBody["fidelity"];
      let selectedFidelity: ManufacturingFidelity = "L0-dae";
      if (rawFidelity !== undefined) {
        if (typeof rawFidelity !== "string" || !allowedFidelities.has(rawFidelity as ManufacturingFidelity)) {
          res.status(400).json({ error: "Invalid fidelity; expected L0-dae, L1-cosim, L2-continuum, or L3-surrogate" });
          return;
        }
        selectedFidelity = rawFidelity as ManufacturingFidelity;
      }

      const normalizedSamples: LiveEquipmentSample[] = [];
      for (const rawSample of rawBody["liveSamples"]) {
        if (!rawSample || typeof rawSample !== "object" || Array.isArray(rawSample)) {
          res.status(400).json({ error: "Each item in liveSamples must be an object" });
          return;
        }
        const s = rawSample as Record<string, unknown>;
        if (typeof s["timeSec"] !== "number" || !Number.isFinite(s["timeSec"])) {
          res.status(400).json({ error: "Each liveSample must include a finite numeric timeSec" });
          return;
        }
        const sample: LiveEquipmentSample = { timeSec: s["timeSec"] };
        if (typeof s["powerKw"] === "number" && Number.isFinite(s["powerKw"])) {
          sample.powerKw = s["powerKw"];
        }
        if (typeof s["cuttingForceN"] === "number" && Number.isFinite(s["cuttingForceN"])) {
          sample.cuttingForceN = s["cuttingForceN"];
        }
        if (typeof s["temperatureK"] === "number" && Number.isFinite(s["temperatureK"])) {
          sample.temperatureK = s["temperatureK"];
        }
        if (typeof s["spindleRpm"] === "number" && Number.isFinite(s["spindleRpm"])) {
          sample.spindleRpm = s["spindleRpm"];
        }
        normalizedSamples.push(sample);
      }

      const workpiece = createWorkpieceState({
        id: "wp-mfg-sync-1",
        partNumber: "BRK-600",
        revision: "A",
        geometry: { format: "step", uri: "cad://bracket.step", volumeMm3: 44500, massKg: 0.197 },
        materialState: {
          materialPackage: REFERENCE_MATERIALS.ti6Al4V.name,
          alloyOrGrade: "Ti-6Al-4V",
          temperatureK: 293.15,
        },
        features: [
          {
            featureId: "bore_main",
            nominalMm: 16.0,
            tolerancePlusMm: 0.025,
            toleranceMinusMm: 0.025,
          },
        ],
      });

      const umpRequest: UmpExecutionRequest = {
        stepId: "op-30-finish-cnc",
        binding: {
          ump: REFERENCE_UMPS.cnc3AxisMilling,
          materials: { workpieceMaterial: REFERENCE_MATERIALS.ti6Al4V },
          tools: { machineTool: REFERENCE_TOOLS.haasVf2Carbide10mm },
        },
        workpiece,
        fidelity: selectedFidelity,
        parameters: {
          spindleRpm: 4500,
          feedMmMin: 600,
          axialDepthMm: 1.5,
        },
      };

      try {
        const twinReport = runShadowTwinSync(umpRequest, normalizedSamples, { fidelity: selectedFidelity });
        let calibration: CalibrationResult | undefined;
        if (rawBody["calibrateOverlay"] === true) {
          const pkgName =
            typeof rawBody["overlayPackageName"] === "string" && rawBody["overlayPackageName"].trim().length > 0
              ? rawBody["overlayPackageName"].trim()
              : "@mfg-overlay/ti-6al-4v-calibrated";
          const pkgVersion =
            typeof rawBody["overlayVersion"] === "string" && rawBody["overlayVersion"].trim().length > 0
              ? rawBody["overlayVersion"].trim()
              : "0.1.0-cal.1";
          calibration = calibrateManufacturingOverlay({
            baseManifest: REFERENCE_MATERIALS.ti6Al4V,
            overlayPackageName: pkgName,
            overlayVersion: pkgVersion,
            twinReport,
            workpiece,
          });
        }

        send(200, {
          twinReport: twinReport as unknown as Record<string, unknown>,
          ...(calibration ? { calibration: calibration as unknown as Record<string, unknown> } : {}),
        });
      } catch (err: unknown) {
        res.status(500).json({ error: publicErrorMessage(err, "Failed to synchronize manufacturing shadow twin") });
      }
    },
  );

  return router;
}
