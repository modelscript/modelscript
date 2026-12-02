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

/**
 * Creates the Express router for `/api/v1/scada`.
 */
export function scadaRouter(externalState?: ScadaSessionState): express.Router {
  const router = express.Router();
  const state = externalState ?? createScadaSessionState();

  // POST /api/v1/scada/compile — Compile SCL/DNP3/PSS/E/CGMES/Grid into live UNS + SLD + Twin
  router.post("/compile", (req, res) => {
    try {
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
  router.get("/state", (_req, res) => {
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
  router.post("/tags/:tagId", (req, res) => {
    try {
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
      const topo = body.topology ?? state.topology;
      if (!topo || !body.command) {
        res.status(400).json({ error: "Missing command or compiled grid topology" });
        return;
      }
      const verdict = state.shield.verifyCommand(body.command, topo, body.telemetry);
      if (verdict.allowed && body.applyIfAllowed) {
        // Apply approved change to active state & regenerate SLD
        if (body.command.kind === "SETPOINT_P_MW" && typeof body.command.value === "number") {
          const gen = topo.generators.find((g) => g.genId === body.command!.targetDeviceId);
          if (gen) gen.pMw = body.command.value;
        } else if (
          (body.command.kind === "BREAKER_OPEN" || body.command.kind === "BREAKER_CLOSE") &&
          topo.breakers.some((b) => b.deviceId === body.command!.targetDeviceId)
        ) {
          const brk = topo.breakers.find((b) => b.deviceId === body.command!.targetDeviceId);
          if (brk) brk.closed = body.command.kind === "BREAKER_CLOSE";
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
  router.get("/alarms", (_req, res) => {
    res.json({ alarms: state.alarms.listActiveAlarms() });
  });

  router.post("/alarms/raise", (req, res) => {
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

  router.post("/alarms/:alarmId/ack", (req, res) => {
    const alarmId = String(req.params["alarmId"] ?? "");
    const operatorId = String((req.body as { operatorId?: string } | undefined)?.operatorId ?? "dispatcher");
    const alarm = state.alarms.acknowledge(alarmId, operatorId);
    res.json({ alarm, alarms: state.alarms.listActiveAlarms() });
  });

  router.post("/alarms/:alarmId/shelve", (req, res) => {
    try {
      const alarmId = String(req.params["alarmId"] ?? "");
      const body = (req.body ?? {}) as { reason?: string; durationMs?: number };
      const alarm = state.alarms.shelve(alarmId, body.reason ?? "", body.durationMs ?? 300_000);
      res.json({ alarm, alarms: state.alarms.listActiveAlarms() });
    } catch (err: unknown) {
      res.status(400).json({ error: publicErrorMessage(err, "Failed to shelve alarm") });
    }
  });

  router.post("/alarms/collapse", (req, res) => {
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
