// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * REST API Router for Dual-Mode Electric Verified Cognitive SCADA (`/api/v1/scada/*`).
 */

import { buildElectricSldDiagram, type ElectricSldDiagram } from "@modelscript/diagram";
import {
  collapseAlarmFlood,
  compileElectricScada,
  ElectricDermsRlvrEnv,
  ElectricSafetyShield,
  ElectricTagEngine,
  ElectricZonotopeCopilot,
  evaluateFastWhatIfSurrogate,
  Isa182AlarmEngine,
  type CopilotQueryCategory,
  type DermsEpisodeCandidate,
  type ElectricScadaCompiledOutput,
  type ElectricTopologyModel,
  type FdiMeasurementFrame,
  type Isa182AlarmPriority,
  type SupervisoryCommand,
  type SwitchingOrderStep,
} from "@modelscript/scada";
import express from "express";
import { getAuthDatabase, requireAuth } from "../middleware/auth-middleware.js";
import { publicErrorMessage } from "../util/http-error.js";

export interface ScadaSessionState {
  compiled: ElectricScadaCompiledOutput | null;
  topology: ElectricTopologyModel | null;
  tagEngine: ElectricTagEngine;
  shield: ElectricSafetyShield;
  alarms: Isa182AlarmEngine;
  copilot: ElectricZonotopeCopilot;
  latestSld: ElectricSldDiagram | null;
}

export function createScadaSessionState(): ScadaSessionState {
  return {
    compiled: null,
    topology: null,
    tagEngine: new ElectricTagEngine(),
    shield: new ElectricSafetyShield({ useFullAcPowerFlow: true }),
    alarms: new Isa182AlarmEngine(),
    copilot: new ElectricZonotopeCopilot({ retrievalTau: 0.001 }),
    latestSld: null,
  };
}

function isAdminUser(user: Express.Request["user"]): boolean {
  if (!user) return false;
  return user.role === "admin" || user.accountType === "admin" || user.account_type === "admin";
}

function isScadaOperatorOrAdmin(user: Express.Request["user"]): boolean {
  if (!user) return false;
  const roles = [user.role, user.accountType, user.account_type]
    .filter((r): r is string => typeof r === "string")
    .map((r) => r.trim().toLowerCase());
  return roles.includes("admin") || roles.includes("operator");
}

function hasOperatorTokenScope(req: express.Request): boolean {
  if (!req.tokenScopes) return true;
  return req.tokenScopes.includes("*") || req.tokenScopes.includes("admin") || req.tokenScopes.includes("operator");
}

function deriveOperatorId(user: NonNullable<Express.Request["user"]>): string {
  return user.username ? `${user.username}#${user.id}` : `user:${user.id}`;
}

/**
 * Creates the Express router for `/api/v1/scada`.
 */
export function scadaRouter(externalState?: ScadaSessionState): express.Router {
  const router = express.Router();
  router.use(requireAuth);

  const tenantStates = new Map<string, ScadaSessionState>();
  let seededExternalStateUsed = false;

  const requireScadaOperator: express.RequestHandler = (req, res, next) => {
    if (!isScadaOperatorOrAdmin(req.user)) {
      res.status(403).json({ error: "Access denied: SCADA operator or administrator role required" });
      return;
    }
    if (!hasOperatorTokenScope(req)) {
      res.status(403).json({ error: "Insufficient token scope for SCADA control mutation" });
      return;
    }
    next();
  };

  function resolveScadaState(req: express.Request, res: express.Response): ScadaSessionState | null {
    const user = req.user;
    if (!user) {
      res.status(401).json({ error: "Authentication required" });
      return null;
    }

    let sessionKey = `user:${user.id}`;
    const rawOrgHeader = req.headers["x-modelscript-org-id"];
    if (typeof rawOrgHeader === "string" && rawOrgHeader.trim() !== "") {
      const trimmed = rawOrgHeader.trim();
      if (!/^\d+$/.test(trimmed)) {
        res.status(400).json({ error: "Invalid x-modelscript-org-id header" });
        return null;
      }
      const orgId = Number(trimmed);
      const db = getAuthDatabase(req);
      if (!isAdminUser(user) && (!db || !db.getOrgMemberRole(orgId, user.id))) {
        res.status(403).json({ error: "Forbidden: not a member of the requested organization" });
        return null;
      }
      sessionKey = `org:${orgId}`;
    }

    let state = tenantStates.get(sessionKey);
    if (!state) {
      if (externalState && !seededExternalStateUsed) {
        seededExternalStateUsed = true;
        state = externalState;
      } else {
        state = createScadaSessionState();
      }
      tenantStates.set(sessionKey, state);
    }
    return state;
  }

  // POST /api/v1/scada/compile — Compile SCL/DNP3/PSS/E/CGMES/Grid into live UNS + SLD + Twin
  router.post("/compile", requireScadaOperator, (req, res) => {
    try {
      const state = resolveScadaState(req, res);
      if (!state) return;

      const body = (req.body ?? {}) as {
        balancingAuthority?: string;
        substationName?: string;
        sclXml?: string;
        dnp3Source?: string;
        psseRaw?: string;
        cgmesXml?: string;
        gridModel?: ElectricTopologyModel;
      };

      const compiled = compileElectricScada(body);
      state.compiled = compiled;
      state.topology = compiled.topology;
      state.latestSld = compiled.sld;
      state.tagEngine = new ElectricTagEngine();
      state.tagEngine.registerTags(compiled.tags);

      // Seed initial VQT values from topology
      const now = Date.now();
      for (const bus of compiled.topology.buses) {
        const tagId = `${compiled.substationName}.${bus.busId}.VM_PU`;
        if (state.tagEngine.getTagDef(tagId)) {
          state.tagEngine.updateTag(tagId, bus.vmPu, { timestampMs: now, bypassDeadband: true });
        }
      }
      for (const brk of compiled.topology.breakers) {
        if (brk.tagId && state.tagEngine.getTagDef(brk.tagId)) {
          state.tagEngine.updateTag(brk.tagId, brk.closed, { timestampMs: now, bypassDeadband: true });
        }
      }
      for (const gen of compiled.topology.generators) {
        const tagId = `${compiled.substationName}.${gen.genId}.P_MW`;
        if (state.tagEngine.getTagDef(tagId)) {
          state.tagEngine.updateTag(tagId, gen.pMw, { timestampMs: now, bypassDeadband: true });
        }
      }

      res.json({
        substationName: compiled.substationName,
        tagCount: compiled.tags.length,
        daeBindingCount: compiled.daeBindings.length,
        topology: compiled.topology,
        sld: compiled.sld,
        tags: compiled.tags,
        tagValues: state.tagEngine.snapshotAll(),
        sidecarExports: compiled.sidecarExports,
        diagnostics: compiled.diagnostics,
        shieldPublicKeyPem: state.shield.publicKeyPem,
      });
    } catch (err: unknown) {
      res.status(400).json({ error: publicErrorMessage(err, "Failed to compile Electric SCADA workspace") });
    }
  });

  // GET /api/v1/scada/state — Live substation snapshot
  router.get("/state", (req, res) => {
    const state = resolveScadaState(req, res);
    if (!state) return;

    res.json({
      initialized: state.topology !== null,
      substationName: state.topology?.substationName ?? null,
      topology: state.topology,
      sld: state.latestSld,
      tags: state.tagEngine.listTags(),
      tagValues: state.tagEngine.snapshotAll(),
      activeAlarms: state.alarms.listActiveAlarms(),
      shieldPublicKeyPem: state.shield.publicKeyPem,
    });
  });

  // POST /api/v1/scada/tags/:tagId — Ingest live VQT sample
  router.post("/tags/:tagId", requireScadaOperator, (req, res) => {
    try {
      const state = resolveScadaState(req, res);
      if (!state) return;

      const tagId = String(req.params["tagId"] ?? "");
      const body = (req.body ?? {}) as { value?: number | boolean | string; quality?: string };
      if (body.value === undefined) {
        res.status(400).json({ error: "Missing value" });
        return;
      }
      const published = state.tagEngine.updateTag(tagId, body.value, {
        quality: (body.quality as "GOOD" | undefined) ?? "GOOD",
      });
      res.json({ tagId, published, current: state.tagEngine.readTag(tagId) });
    } catch (err: unknown) {
      res.status(400).json({ error: publicErrorMessage(err, "Failed to update UNS tag") });
    }
  });

  // POST /api/v1/scada/shield/verify — Formal 4-stage Safety Shield command gate
  router.post("/shield/verify", (req, res) => {
    try {
      const body = (req.body ?? {}) as {
        command?: SupervisoryCommand;
        topology?: ElectricTopologyModel;
        telemetry?: FdiMeasurementFrame;
        applyIfAllowed?: boolean;
      };
      if (body.applyIfAllowed && (!isScadaOperatorOrAdmin(req.user) || !hasOperatorTokenScope(req))) {
        res
          .status(403)
          .json({ error: "Access denied: SCADA operator or administrator role required to apply shield commands" });
        return;
      }

      const state = resolveScadaState(req, res);
      if (!state) return;

      const topo = body.topology ?? state.topology;
      if (!topo || !body.command) {
        res.status(400).json({ error: "Missing command or compiled grid topology" });
        return;
      }
      const derivedCommand: SupervisoryCommand = {
        ...body.command,
        operatorId: deriveOperatorId(req.user!),
      };
      const verdict = state.shield.verifyCommand(derivedCommand, topo, body.telemetry);
      if (verdict.allowed && body.applyIfAllowed) {
        // Apply approved change to active state & regenerate SLD
        if (derivedCommand.kind === "SETPOINT_P_MW" && typeof derivedCommand.value === "number") {
          const gen = topo.generators.find((g) => g.genId === derivedCommand.targetDeviceId);
          if (gen) gen.pMw = derivedCommand.value;
        } else if (
          (derivedCommand.kind === "BREAKER_OPEN" || derivedCommand.kind === "BREAKER_CLOSE") &&
          topo.breakers.some((b) => b.deviceId === derivedCommand.targetDeviceId)
        ) {
          const brk = topo.breakers.find((b) => b.deviceId === derivedCommand.targetDeviceId);
          if (brk) brk.closed = derivedCommand.kind === "BREAKER_CLOSE";
        }
        state.latestSld = buildElectricSldDiagram({
          substationName: topo.substationName,
          buses: topo.buses,
          branches: topo.branches,
          breakers: topo.breakers,
          generators: topo.generators,
        });
      }
      res.json({ verdict, sld: state.latestSld, topology: topo });
    } catch (err: unknown) {
      res.status(400).json({ error: publicErrorMessage(err, "Safety shield verification error") });
    }
  });

  // Alarm lifecycle endpoints (ISA-18.2 + Causal Flood Collapse)
  router.get("/alarms", (req, res) => {
    const state = resolveScadaState(req, res);
    if (!state) return;
    res.json({ alarms: state.alarms.listActiveAlarms() });
  });

  router.post("/alarms/raise", requireScadaOperator, (req, res) => {
    const state = resolveScadaState(req, res);
    if (!state) return;

    const body = (req.body ?? {}) as {
      alarmId?: string;
      tagId?: string;
      busId?: string;
      priority?: Isa182AlarmPriority;
      message?: string;
    };
    if (!body.alarmId || !body.tagId || !body.message) {
      res.status(400).json({ error: "Missing alarmId, tagId, or message" });
      return;
    }
    const alarm = state.alarms.raiseAlarm({
      alarmId: body.alarmId,
      tagId: body.tagId,
      busId: body.busId,
      priority: body.priority ?? "HIGH",
      message: body.message,
    });
    res.json({ alarm, alarms: state.alarms.listActiveAlarms() });
  });

  router.post("/alarms/:alarmId/ack", requireScadaOperator, (req, res) => {
    const state = resolveScadaState(req, res);
    if (!state) return;

    const alarmId = String(req.params["alarmId"] ?? "");
    const operatorId = deriveOperatorId(req.user!);
    const alarm = state.alarms.acknowledge(alarmId, operatorId);
    res.json({ alarm, alarms: state.alarms.listActiveAlarms() });
  });

  router.post("/alarms/:alarmId/shelve", requireScadaOperator, (req, res) => {
    try {
      const state = resolveScadaState(req, res);
      if (!state) return;

      const alarmId = String(req.params["alarmId"] ?? "");
      const body = (req.body ?? {}) as { reason?: string; durationMs?: number };
      const alarm = state.alarms.shelve(alarmId, body.reason ?? "", body.durationMs ?? 300_000);
      res.json({ alarm, alarms: state.alarms.listActiveAlarms() });
    } catch (err: unknown) {
      res.status(400).json({ error: publicErrorMessage(err, "Failed to shelve alarm") });
    }
  });

  router.post("/alarms/collapse", (req, res) => {
    const state = resolveScadaState(req, res);
    if (!state) return;

    const topo = (req.body as { topology?: ElectricTopologyModel } | undefined)?.topology ?? state.topology;
    if (!topo) {
      res.status(400).json({ error: "No active grid topology for causal alarm collapse" });
      return;
    }
    const clusters = collapseAlarmFlood(state.alarms.listActiveAlarms(), topo);
    res.json({ clusters, alarms: state.alarms.listActiveAlarms() });
  });

  // POST /api/v1/scada/copilot/query — Air-gapped Dynamic-m Zonotope Copilot
  router.post("/copilot/query", async (req, res) => {
    try {
      const state = resolveScadaState(req, res);
      if (!state) return;

      const body = (req.body ?? {}) as {
        prompt?: string;
        category?: CopilotQueryCategory;
        computeDialM?: number;
      };
      if (!body.prompt) {
        res.status(400).json({ error: "Missing prompt" });
        return;
      }
      const response = await state.copilot.analyzeQuery({
        prompt: body.prompt,
        category: body.category ?? "contingency",
        computeDialM: body.computeDialM,
      });
      res.json(response);
    } catch (err: unknown) {
      res.status(500).json({ error: publicErrorMessage(err, "Copilot query error") });
    }
  });

  // POST /api/v1/scada/copilot/switching-card — Sandboxed Pre-Verified Switching Card
  router.post("/copilot/switching-card", (req, res) => {
    try {
      const state = resolveScadaState(req, res);
      if (!state) return;

      const body = (req.body ?? {}) as {
        goal?: string;
        steps?: SwitchingOrderStep[];
        topology?: ElectricTopologyModel;
      };
      const topo = body.topology ?? state.topology;
      if (!topo || !body.goal || !Array.isArray(body.steps)) {
        res.status(400).json({ error: "Missing goal, steps, or topology" });
        return;
      }
      const card = state.copilot.draftVerifiedSwitchingCard(body.goal, body.steps, topo, state.shield);
      res.json(card);
    } catch (err: unknown) {
      res.status(400).json({ error: publicErrorMessage(err, "Switching card verification error") });
    }
  });

  // POST /api/v1/scada/what-if — Sub-millisecond HMI setpoint slider surrogate
  router.post("/what-if", (req, res) => {
    const state = resolveScadaState(req, res);
    if (!state) return;

    const body = (req.body ?? {}) as {
      genId?: string;
      deltaPMw?: number;
      horizonSteps?: number;
      topology?: ElectricTopologyModel;
    };
    const topo = body.topology ?? state.topology;
    if (!topo || !body.genId || typeof body.deltaPMw !== "number") {
      res.status(400).json({ error: "Missing genId, deltaPMw, or topology" });
      return;
    }
    const result = evaluateFastWhatIfSurrogate(topo, body.genId, body.deltaPMw, body.horizonSteps ?? 6);
    res.json(result);
  });

  // POST /api/v1/scada/rlvr/evaluate — 4-gate RLVR DERMS dispatch evaluator
  router.post("/rlvr/evaluate", (req, res) => {
    const state = resolveScadaState(req, res);
    if (!state) return;

    const body = (req.body ?? {}) as {
      candidate?: DermsEpisodeCandidate;
      topology?: ElectricTopologyModel;
    };
    const topo = body.topology ?? state.topology;
    if (!topo || !body.candidate) {
      res.status(400).json({ error: "Missing candidate or topology" });
      return;
    }
    const env = new ElectricDermsRlvrEnv(topo);
    res.json(env.evaluatePolicy(body.candidate));
  });

  return router;
}
