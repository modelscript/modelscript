// SPDX-License-Identifier: AGPL-3.0-or-later

import express from "express";

const MAX_PSCAD_DURATION_SEC = 5.0;
const MIN_PSCAD_TIME_STEP_SEC = 1e-6;
const MAX_PSCAD_STEPS = 50_000;
const MAX_PSCAD_NODES = 2_000;
const MAX_PSCAD_BRANCHES = 5_000;
const MAX_PSCAD_STEP_NODE_PRODUCT = 2_000_000;
const MAX_PSCAD_SOURCE_BYTES = 5 * 1024 * 1024;
const MAX_PSCAD_SOURCES = 50;

interface RequestSourceItem {
  uri?: unknown;
  text?: unknown;
}

async function buildRequestExternalDefinitions(sources: unknown) {
  if (!Array.isArray(sources) || sources.length === 0) return undefined;
  const boundedSources = sources.slice(0, MAX_PSCAD_SOURCES);
  const { buildProjectModel } = await import("@modelscript/pscad");
  type PscadProjectModel = ReturnType<typeof buildProjectModel>;
  const localModels = new Map<string, PscadProjectModel>();
  for (const s of boundedSources as RequestSourceItem[]) {
    if (s && typeof s.uri === "string" && typeof s.text === "string") {
      if (Buffer.byteLength(s.text, "utf8") > MAX_PSCAD_SOURCE_BYTES) continue;
      try {
        const m = buildProjectModel(s.text);
        if (m.name) {
          if (!localModels.has(m.name)) localModels.set(m.name, m);
          const lower = m.name.toLowerCase();
          if (!localModels.has(lower)) localModels.set(lower, m);
        }
        if (s.uri.toLowerCase().endsWith("master.pslx") && !localModels.has("master")) {
          localModels.set("master", m);
        }
      } catch {
        // Ignore unparseable companion sources in request-scoped registry
      }
    }
  }
  if (localModels.size === 0) return undefined;
  return (lib: string, name: string) =>
    localModels.get(lib)?.definitions.get(name) ?? localModels.get(lib.toLowerCase())?.definitions.get(name);
}

/**
 * REST routes for PSCAD `.pscx`/`.pslx` linting, EMT simulation, and IEEE 2800-2022 verification
 * used by ModelScript (`apps/web`).
 */
export function pscadRouter(): express.Router {
  const router = express.Router();

  const requirePscadAuth: express.RequestHandler = (req, res, next) => {
    if (process.env["NODE_ENV"] === "production" || process.env["STRICT_SIM_AUTH"] === "true") {
      const user = (req as express.Request & { user?: { id?: number | undefined } | undefined }).user;
      if (!user?.id) {
        res.status(401).json({ error: "Authentication required" });
        return;
      }
    }
    next();
  };

  // POST /api/v1/pscad/lint
  router.post("/lint", requirePscadAuth, async (req, res) => {
    try {
      const { documentText, sources } = req.body ?? {};
      if (typeof documentText !== "string" || documentText.length === 0) {
        res.status(400).json({ error: "Missing documentText" });
        return;
      }
      if (Buffer.byteLength(documentText, "utf8") > MAX_PSCAD_SOURCE_BYTES) {
        res.status(413).json({ error: `documentText exceeds maximum size of ${MAX_PSCAD_SOURCE_BYTES} bytes` });
        return;
      }
      const { parsePscx, lintPscx } = await import("@modelscript/pscad");
      const external = await buildRequestExternalDefinitions(sources);
      const project = parsePscx(documentText, external ? { external } : undefined);
      const diagnostics = lintPscx(project);
      res.json({ project: project.name, diagnostics });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      res.status(500).json({ error: message });
    }
  });

  // POST /api/v1/pscad/simulate
  router.post("/simulate", requirePscadAuth, async (req, res) => {
    try {
      const {
        documentText,
        sources,
        durationSec: rawDurationSec,
        timeStepSec: rawTimeStepSec,
        verifyIeee2800,
        strict,
        faultSpec,
        exportOut,
        exportPsout,
      } = req.body ?? {};
      if (typeof documentText !== "string" || documentText.length === 0) {
        res.status(400).json({ error: "Missing documentText" });
        return;
      }
      if (Buffer.byteLength(documentText, "utf8") > MAX_PSCAD_SOURCE_BYTES) {
        res.status(413).json({ error: `documentText exceeds maximum size of ${MAX_PSCAD_SOURCE_BYTES} bytes` });
        return;
      }

      const {
        parsePscx,
        lintPscx,
        extractEmtNetlist,
        EmtSolver,
        verifyIeee2800Compliance,
        writePscadOut,
        writePscadPsout,
      } = await import("@modelscript/pscad");
      const external = await buildRequestExternalDefinitions(sources);
      const project = parsePscx(documentText, external ? { external } : undefined);
      const timeStepSec =
        typeof rawTimeStepSec === "number" && Number.isFinite(rawTimeStepSec)
          ? rawTimeStepSec
          : Math.max(1e-6, (project.settings.timeStepUs || 50.0) * 1e-6);
      const durationSec =
        typeof rawDurationSec === "number" && Number.isFinite(rawDurationSec)
          ? rawDurationSec
          : Math.max(timeStepSec * 10, project.settings.durationSec || 0.2);

      if (timeStepSec < MIN_PSCAD_TIME_STEP_SEC || durationSec <= 0 || durationSec > MAX_PSCAD_DURATION_SEC) {
        res.status(400).json({
          error: `Simulation bounds exceeded: durationSec must be in (0, ${MAX_PSCAD_DURATION_SEC}] and timeStepSec >= ${MIN_PSCAD_TIME_STEP_SEC}`,
        });
        return;
      }
      const totalSteps = Math.ceil(durationSec / timeStepSec);
      if (totalSteps > MAX_PSCAD_STEPS) {
        res.status(400).json({
          error: `Simulation step count (${totalSteps}) exceeds cap of ${MAX_PSCAD_STEPS}`,
        });
        return;
      }

      const netlist = extractEmtNetlist(project);
      if (netlist.buses.size > MAX_PSCAD_NODES) {
        res.status(400).json({
          error: `EMT netlist node count (${netlist.buses.size}) exceeds maximum cap of ${MAX_PSCAD_NODES}`,
        });
        return;
      }
      if (netlist.branches.length > MAX_PSCAD_BRANCHES) {
        res.status(400).json({
          error: `EMT netlist branch count (${netlist.branches.length}) exceeds maximum cap of ${MAX_PSCAD_BRANCHES}`,
        });
        return;
      }
      if (totalSteps * Math.max(1, netlist.buses.size) > MAX_PSCAD_STEP_NODE_PRODUCT) {
        res.status(400).json({
          error: `EMT simulation complexity (${totalSteps} steps × ${netlist.buses.size} nodes) exceeds maximum cap of ${MAX_PSCAD_STEP_NODE_PRODUCT}`,
        });
        return;
      }
      const diagnostics = lintPscx(project, { netlist });
      if (strict && diagnostics.some((d) => d.severity === "error")) {
        res
          .status(400)
          .json({ project: project.name, settings: project.settings, diagnostics, error: "Strict linting failed" });
        return;
      }

      const effectiveNetlist =
        faultSpec && typeof faultSpec === "object"
          ? {
              ...netlist,
              faults: [...(netlist.faults ?? []), faultSpec as NonNullable<typeof netlist.faults>[number]],
            }
          : netlist;

      const solver = new EmtSolver(effectiveNetlist, {
        durationSec,
        timeStepSec,
        nominalFrequencyHz: effectiveNetlist.nominalFrequencyHz,
        initializeFromLoadFlow: true,
        enableCda: true,
        enableSwitchingInterpolation: true,
      });
      const sim = solver.solve();

      const busVoltages: Record<string, number[]> = {};
      for (const [k, v] of sim.busVoltages.entries()) {
        busVoltages[k] = Array.from(v);
      }
      const branchCurrents: Record<string, number[]> = {};
      for (const [k, v] of sim.branchCurrents.entries()) {
        branchCurrents[k] = Array.from(v);
      }

      let complianceReport: unknown;
      if (verifyIeee2800) {
        const poiBus = Array.from(effectiveNetlist.buses.keys())[0];
        const vPoi = poiBus ? sim.busVoltages.get(poiBus) : undefined;
        const firstBranch = Array.from(sim.branchCurrents.entries())[0];
        if (!poiBus || !vPoi || !firstBranch || firstBranch[1].every((val) => val === 0)) {
          res.status(422).json({
            error: "IEEE 2800 verification failed: missing non-zero measured IBR POI branch current waveform (iIbr).",
          });
          return;
        }
        const busMeta = effectiveNetlist.buses.get(poiBus);
        const vNomKv = busMeta?.baseKv ?? 230.0;
        const flt = effectiveNetlist.faults?.[0];
        const faultStartSec = flt?.startSec ?? 0.05;
        const faultDurationSec = flt ? Math.max(0.01, flt.endSec - flt.startSec) : 0.15;
        complianceReport = verifyIeee2800Compliance(
          project.name,
          effectiveNetlist,
          {
            time: sim.time,
            vPoi,
            iIbr: firstBranch[1],
            vPoiAbc: sim.busPhaseVoltages?.get(poiBus),
            iIbrAbc: sim.branchPhaseCurrents?.get(firstBranch[0]),
          },
          {
            faultStartSec,
            faultDurationSec,
            vPreFaultKv: vNomKv,
            vFaultKv: vNomKv * 0.05,
            evaluateExtendedClauses: true,
          },
        );
      }

      res.json({
        project: { name: project.name },
        settings: project.settings,
        diagnostics,
        simulationReport: {
          solver: "EmtSolver",
          status: "completed",
          steps: sim.time.length,
        },
        complianceReport,
        ...(exportOut ? { outContent: writePscadOut(sim, project.name) } : {}),
        ...(exportPsout ? { psoutBase64: Buffer.from(writePscadPsout(sim)).toString("base64") } : {}),
        simulationResult: {
          time: Array.from(sim.time),
          busVoltages,
          branchCurrents,
        },
      });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      res.status(500).json({ error: message });
    }
  });

  return router;
}
