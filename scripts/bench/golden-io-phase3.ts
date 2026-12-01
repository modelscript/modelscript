// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Public Golden Input/Output Benchmark Verification Runner (Phase 3)
 *
 * Implements Phase 3 public Golden I/O verification suites for:
 *   touchstone, cplex-lp, cellml, bngl, swmm, jsbsim, nmodl, chemkin
 *
 * Each suite fetches real, publicly available benchmark inputs into
 * `.cache/golden-io/<lang>/...` via `helpers.fetchCachedText`, runs
 * ModelScript's native parser + solver/evaluator APIs, and verifies
 * mathematical & physical invariants without loosening tolerances.
 */

import { parseBngl, solveBngl } from "@modelscript/bngl";
import { parseCellml, solveCellml } from "@modelscript/cellml";
import { parseChemkin, solveChemkinReactor } from "@modelscript/chemkin";
import { parseCplexLp, solveCplexLp, solveLpSimplex, type CplexLpModel } from "@modelscript/cplex-lp";
import { linearizeFlightDynamics, parseJsbsim, solveFlightDynamics, trimFlightCondition } from "@modelscript/jsbsim";
import { parseNmodl, solveNmodlActionPotential } from "@modelscript/nmodl";
import { parseSwmm, solveSwmmHydraulics } from "@modelscript/swmm";
import { checkTouchstonePassivity, computeMaxSingularValue, parseTouchstone } from "@modelscript/touchstone";

export type BenchmarkStatus = "PASS" | "FAIL" | "SKIP" | "ERROR";

export interface CaseResult {
  language: string;
  caseId: string;
  source: string;
  status: BenchmarkStatus;
  keyMetric: string;
  notes: string;
  durationMs: number;
  cached?: boolean;
  metrics?: Record<string, number | string | boolean>;
}

export interface Phase3Helpers {
  fetchCachedText: (relCachePath: string, url: string, force: boolean) => Promise<{ text: string; cached: boolean }>;
  formatSci: (val: number) => string;
}

export const PHASE3_LANGS = ["touchstone", "cplex-lp", "cellml", "bngl", "swmm", "jsbsim", "nmodl", "chemkin"] as const;

function errorResult(language: string, caseId: string, source: string, t0: number, err: unknown): CaseResult {
  return {
    language,
    caseId,
    source,
    status: "ERROR",
    keyMetric: "-",
    notes: err instanceof Error ? err.message : String(err),
    durationMs: Math.round(performance.now() - t0),
  };
}

// ── Suite 16: Touchstone (scikit-rf ntwk1.s2p 2-Port S-Parameters) ───────────

async function runTouchstoneSuite(helpers: Phase3Helpers, force: boolean): Promise<CaseResult[]> {
  const t0 = performance.now();
  const url = "https://raw.githubusercontent.com/scikit-rf/scikit-rf/master/skrf/data/ntwk1.s2p";
  const caseId = "skrf/ntwk1.s2p";
  const source = "scikit-rf/scikit-rf";

  try {
    const res = await helpers.fetchCachedText("touchstone/ntwk1.s2p", url, force);
    const deck = parseTouchstone(res.text, "ntwk1.s2p");
    const passivity = checkTouchstonePassivity(deck, 1e-4);

    let monotonicFreq = deck.points.length > 1;
    let prevF = -Infinity;
    let maxMag = 0;
    let maxReciprocityErr = 0;
    let maxSingularVal = 0;
    let allFinite = true;

    for (const pt of deck.points) {
      if (!Number.isFinite(pt.frequencyHz) || pt.frequencyHz <= prevF) {
        monotonicFreq = false;
      }
      prevF = pt.frequencyHz;

      if (pt.matrix.length !== deck.numPorts) {
        allFinite = false;
        continue;
      }
      for (let i = 0; i < deck.numPorts; i++) {
        const row = pt.matrix[i]!;
        if (row.length !== deck.numPorts) {
          allFinite = false;
          continue;
        }
        for (let j = 0; j < deck.numPorts; j++) {
          const entry = row[j]!;
          if (!Number.isFinite(entry.re) || !Number.isFinite(entry.im)) {
            allFinite = false;
          } else {
            const mag = Math.hypot(entry.re, entry.im);
            if (mag > maxMag) maxMag = mag;
          }
        }
      }

      if (deck.numPorts === 2) {
        const s12 = pt.matrix[0]![1]!;
        const s21 = pt.matrix[1]![0]!;
        const recErr = Math.hypot(s12.re - s21.re, s12.im - s21.im);
        if (recErr > maxReciprocityErr) maxReciprocityErr = recErr;
      }

      const sigmaMax = computeMaxSingularValue(pt.matrix, deck.numPorts);
      if (!Number.isFinite(sigmaMax)) allFinite = false;
      else if (sigmaMax > maxSingularVal) maxSingularVal = sigmaMax;
    }

    const f0 = deck.points[0]?.frequencyHz ?? Number.NaN;
    const fEnd = deck.points[deck.points.length - 1]?.frequencyHz ?? Number.NaN;
    const invalidTokens = deck.invalidTokens?.length ?? 0;
    const incompleteRows = deck.incompleteRows?.length ?? 0;

    const pass =
      allFinite &&
      deck.numPorts === 2 &&
      deck.points.length === 91 &&
      deck.options.parameterType === "S" &&
      Math.abs(deck.options.referenceResistance - 50) < 1e-9 &&
      monotonicFreq &&
      Math.abs(f0 - 1e9) < 1 &&
      Math.abs(fEnd - 10e9) < 1 &&
      invalidTokens === 0 &&
      incompleteRows === 0 &&
      passivity.isPassive &&
      maxSingularVal <= 1.0 + 1e-6 &&
      maxMag <= 1.0 + 1e-6 &&
      maxReciprocityErr < 1e-9;

    return [
      {
        language: "touchstone",
        caseId,
        source,
        status: pass ? "PASS" : "FAIL",
        keyMetric: `maxSigma=${maxSingularVal.toFixed(6)} |S12-S21|=${helpers.formatSci(maxReciprocityErr)}`,
        notes: `${deck.numPorts}-port, ${deck.points.length} pts (1..10 GHz), passive=${passivity.isPassive}, max|Sij|=${maxMag.toFixed(4)}`,
        durationMs: Math.round(performance.now() - t0),
        cached: res.cached,
        metrics: {
          numPorts: deck.numPorts,
          numPoints: deck.points.length,
          fStartHz: f0,
          fStopHz: fEnd,
          isPassive: passivity.isPassive,
          maxSingularValue: maxSingularVal,
          maxEntryMag: maxMag,
          maxReciprocityErr,
        },
      },
    ];
  } catch (err) {
    return [errorResult("touchstone", caseId, source, t0, err)];
  }
}

// ── Suite 17: CPLEX-LP (MathOptInterface model1.lp) ──────────────────────────

function checkLpConstraintsAndBounds(
  model: CplexLpModel,
  values: Record<string, number>,
  checkIntegrality: boolean,
): { maxViolation: number; allIntegral: boolean } {
  let maxViolation = 0;
  let allIntegral = true;

  for (const vName of model.variableOrder) {
    const info = model.variables.get(vName)!;
    const val = values[vName] ?? 0;
    if (!Number.isFinite(val)) return { maxViolation: Infinity, allIntegral: false };

    let lb = info.lower;
    let ub = info.upper;
    if (info.domain === "binary") {
      lb = Math.max(0, lb);
      ub = Math.min(1, ub);
    }
    if (Number.isFinite(lb) && lb - val > maxViolation) maxViolation = lb - val;
    if (Number.isFinite(ub) && val - ub > maxViolation) maxViolation = val - ub;

    if (checkIntegrality && (info.domain === "general" || info.domain === "binary")) {
      const frac = Math.abs(val - Math.round(val));
      if (frac > 1e-6) allIntegral = false;
    }
  }

  for (const con of model.constraints) {
    let lhs = 0;
    for (const term of con.linearTerms) {
      lhs += term.coeff * (values[term.variable] ?? 0);
    }
    let viol = 0;
    if (con.sense === "<=") viol = Math.max(0, lhs - con.rhs);
    else if (con.sense === ">=") viol = Math.max(0, con.rhs - lhs);
    else viol = Math.abs(lhs - con.rhs);
    if (viol > maxViolation) maxViolation = viol;
  }

  return { maxViolation, allIntegral };
}

async function runCplexLpSuite(helpers: Phase3Helpers, force: boolean): Promise<CaseResult[]> {
  const t0 = performance.now();
  const url =
    "https://raw.githubusercontent.com/jump-dev/MathOptInterface.jl/master/test/FileFormats/LP/models/model1.lp";
  const caseId = "moi/model1.lp";
  const source = "jump-dev/MathOptInterface.jl";

  try {
    const res = await helpers.fetchCachedText("cplex-lp/model1.lp", url, force);
    const model = parseCplexLp(res.text, "model1.lp");

    // Continuous LP relaxation: max (-V4 + V5) s.t. V4 >= 5.5, V5 + V6 + V7 <= 1, V5 <= 1 -> V4=5.5, V5=1 => -4.5
    const lpSol = solveLpSimplex(model);
    const lpCheck = checkLpConstraintsAndBounds(model, lpSol.values, false);

    // MILP (with General V4, Binary V8, linear constraints): V4=6, V5=1 => -5.0
    const milpSol = solveCplexLp(model);
    const milpCheck = checkLpConstraintsAndBounds(model, milpSol.values, true);

    const expectedLpObj = -4.5;
    const expectedMilpObj = -5.0;
    const lpObjErr = Math.abs(lpSol.objectiveValue - expectedLpObj);
    const milpObjErr = Math.abs(milpSol.objectiveValue - expectedMilpObj);

    const pass =
      model.parseErrors.length === 0 &&
      lpSol.status === "optimal" &&
      milpSol.status === "optimal" &&
      lpObjErr < 1e-6 &&
      milpObjErr < 1e-6 &&
      lpCheck.maxViolation < 1e-6 &&
      milpCheck.maxViolation < 1e-6 &&
      milpCheck.allIntegral;

    return [
      {
        language: "cplex-lp",
        caseId,
        source,
        status: pass ? "PASS" : "FAIL",
        keyMetric: `LP=${lpSol.objectiveValue.toFixed(2)} MILP=${milpSol.objectiveValue.toFixed(2)} errs=${model.parseErrors.length}`,
        notes: `V4=${milpSol.values["V4"]} V5=${milpSol.values["V5"]} maxViol=${helpers.formatSci(Math.max(lpCheck.maxViolation, milpCheck.maxViolation))} parseErrs=${model.parseErrors.length} sos=${model.sos.length}`,
        durationMs: Math.round(performance.now() - t0),
        cached: res.cached,
        metrics: {
          parseErrors: model.parseErrors.length,
          lpObjective: lpSol.objectiveValue,
          expectedLpObjective: expectedLpObj,
          milpObjective: milpSol.objectiveValue,
          expectedMilpObjective: expectedMilpObj,
          lpMaxViolation: lpCheck.maxViolation,
          milpMaxViolation: milpCheck.maxViolation,
          sosParsed: model.sos.length,
        },
      },
    ];
  } catch (err) {
    return [errorResult("cplex-lp", caseId, source, t0, err)];
  }
}

// ── Suite 18: CellML (Noble 1962 Cardiac Purkinje Fibre Action Potential) ────

async function runCellmlSuite(helpers: Phase3Helpers, force: boolean): Promise<CaseResult[]> {
  const t0 = performance.now();
  const url = "https://raw.githubusercontent.com/opencor/opencor/master/models/noble_model_1962.cellml";
  const caseId = "opencor/noble_1962";
  const source = "opencor/opencor";

  try {
    const res = await helpers.fetchCachedText("cellml/noble_model_1962.cellml", url, force);
    const doc = parseCellml(res.text, "noble_model_1962.cellml");
    const sim = solveCellml(doc, { duration: 1000, dt: 0.05, method: "rush-larsen" });

    const vSeries = sim.states["V"] ?? sim.states["membrane.V"] ?? [];
    let minV = Infinity;
    let maxV = -Infinity;
    let allFinite = vSeries.length > 100;

    for (const v of vSeries) {
      if (!Number.isFinite(v)) {
        allFinite = false;
      } else {
        if (v < minV) minV = v;
        if (v > maxV) maxV = v;
      }
    }

    let gatingBounded = true;
    for (const gateName of ["m", "h", "n"]) {
      const series = sim.states[gateName] ?? [];
      if (series.length !== vSeries.length) gatingBounded = false;
      for (const g of series) {
        if (!Number.isFinite(g) || g < -1e-6 || g > 1 + 1e-6) {
          gatingBounded = false;
        }
      }
    }

    const amplitude = maxV - minV;
    const pass = allFinite && gatingBounded && minV >= -100 && maxV <= 60 && maxV > 0 && amplitude > 50;

    return [
      {
        language: "cellml",
        caseId,
        source,
        status: pass ? "PASS" : "FAIL",
        keyMetric: `V=[${minV.toFixed(1)}, ${maxV.toFixed(1)}] mV`,
        notes: `${sim.stepsCount} Rush-Larsen steps, dV=${amplitude.toFixed(1)} mV, gatesBounded=${gatingBounded}`,
        durationMs: Math.round(performance.now() - t0),
        cached: res.cached,
        metrics: {
          stepsCount: sim.stepsCount,
          minVmV: minV,
          maxVmV: maxV,
          amplitudeMv: amplitude,
          gatingBounded,
          allFinite,
        },
      },
    ];
  } catch (err) {
    return [errorResult("cellml", caseId, source, t0, err)];
  }
}

// ── Suite 19: BNGL (BioNetGen egfr_net.bngl Rule-Based EGFR Signaling) ───────

async function runBnglSuite(helpers: Phase3Helpers, force: boolean): Promise<CaseResult[]> {
  const t0 = performance.now();
  const url = "https://raw.githubusercontent.com/RuleWorld/bionetgen/master/bng2/Validate/egfr_net.bngl";
  const caseId = "bionetgen/egfr_net";
  const source = "RuleWorld/bionetgen";

  try {
    const res = await helpers.fetchCachedText("bngl/egfr_net.bngl", url, force);
    const doc = parseBngl(res.text, "egfr_net.bngl");
    const sim = solveBngl(doc, {
      duration: 0.5,
      timeStep: 0.005,
      maxIterations: 15,
      maxSpecies: 500,
    });

    let allFinite = sim.trajectory.length > 10 && sim.network.species.length > 0;
    let minConc = Infinity;
    let maxConc = -Infinity;

    for (const step of sim.trajectory) {
      for (const sp of sim.network.species) {
        const val = step.concentrations[sp.id] ?? Number.NaN;
        if (!Number.isFinite(val)) {
          allFinite = false;
        } else {
          if (val < minConc) minConc = val;
          if (val > maxConc) maxConc = val;
        }
      }
    }

    const totalObsNames = ["Efgr_total", "Shc_total", "Sos_total", "Grb2_total"];
    let maxConsErr = 0;
    let checkedTotals = 0;
    for (const name of totalObsNames) {
      const initVal = sim.initialObservables[name];
      const finalVal = sim.finalObservables[name];
      if (initVal !== undefined && finalVal !== undefined && initVal > 0) {
        checkedTotals++;
        const relErr = Math.abs(finalVal - initVal) / initVal;
        if (!Number.isFinite(relErr) || relErr > maxConsErr) {
          maxConsErr = Number.isFinite(relErr) ? relErr : Infinity;
        }
      }
    }

    const dimersEnd = sim.finalObservables["Dimers"] ?? 0;
    const rpEnd = sim.finalObservables["RP"] ?? 0;

    const pass =
      allFinite && minConc >= -1e-9 && checkedTotals === 4 && maxConsErr < 1e-6 && dimersEnd > 0 && rpEnd > 0;

    return [
      {
        language: "bngl",
        caseId,
        source,
        status: pass ? "PASS" : "FAIL",
        keyMetric: `consErr=${helpers.formatSci(maxConsErr)} Dimers=${dimersEnd.toFixed(1)}`,
        notes: `${sim.network.species.length} species, ${sim.network.reactions.length} rxns, ${sim.stepsCount} steps, minC=${minConc.toFixed(2)}`,
        durationMs: Math.round(performance.now() - t0),
        cached: res.cached,
        metrics: {
          speciesCount: sim.network.species.length,
          reactionsCount: sim.network.reactions.length,
          stepsCount: sim.stepsCount,
          minConcentration: minConc,
          maxConcentration: maxConc,
          maxConservationRelErr: maxConsErr,
          finalDimers: dimersEnd,
          finalRP: rpEnd,
        },
      },
    ];
  } catch (err) {
    return [errorResult("bngl", caseId, source, t0, err)];
  }
}

// ── Suite 20: SWMM (pyswmm model_weir_setting.inp Dynamic Wave Hydraulics) ────

async function runSwmmSuite(helpers: Phase3Helpers, force: boolean): Promise<CaseResult[]> {
  const t0 = performance.now();
  const url = "https://raw.githubusercontent.com/pyswmm/pyswmm/main/pyswmm/tests/data/model_weir_setting.inp";
  const caseId = "pyswmm/weir_setting";
  const source = "pyswmm/pyswmm";

  try {
    const res = await helpers.fetchCachedText("swmm/model_weir_setting.inp", url, force);
    const deck = parseSwmm(res.text);
    const sol = solveSwmmHydraulics(deck, { durationSeconds: 300, timeStepSeconds: 5 });

    let allFinite = sol.nodes.size > 0 && sol.conduits.size > 0;
    let maxNodeDepth = 0;
    let maxOverflow = 0;

    for (const node of sol.nodes.values()) {
      if (!Number.isFinite(node.head) || !Number.isFinite(node.depth) || !Number.isFinite(node.overflow)) {
        allFinite = false;
      } else {
        if (node.depth > maxNodeDepth) maxNodeDepth = node.depth;
        if (node.overflow > maxOverflow) maxOverflow = node.overflow;
      }
    }
    for (const cond of sol.conduits.values()) {
      if (!Number.isFinite(cond.flowRate) || !Number.isFinite(cond.velocity) || !Number.isFinite(cond.depth)) {
        allFinite = false;
      }
    }

    // Physical continuity & capacity check: with active inflow (>0), outfall must discharge (>0)
    // and junctions must not experience massive unbounded flooding (depth > 100 ft).
    const pass =
      allFinite &&
      Number.isFinite(sol.totalInflow) &&
      Number.isFinite(sol.totalOutflow) &&
      sol.totalInflow > 0 &&
      sol.totalOutflow > 0 &&
      !sol.isFlooding &&
      maxOverflow <= 0;

    return [
      {
        language: "swmm",
        caseId,
        source,
        status: pass ? "PASS" : "FAIL",
        keyMetric: `Qout=${sol.totalOutflow.toFixed(2)}/${sol.totalInflow.toFixed(2)} cfs maxD=${maxNodeDepth.toFixed(1)}ft`,
        notes: `flooding=${sol.isFlooding} maxOverflow=${maxOverflow.toFixed(1)}ft (weirs=${deck.weirs.size} unrouted to outfall)`,
        durationMs: Math.round(performance.now() - t0),
        cached: res.cached,
        metrics: {
          junctions: deck.junctions.size,
          outfalls: deck.outfalls.size,
          conduits: deck.conduits.size,
          weirs: deck.weirs.size,
          totalInflowCfs: sol.totalInflow,
          totalOutflowCfs: sol.totalOutflow,
          maxNodeDepthFt: maxNodeDepth,
          maxOverflowFt: maxOverflow,
          isFlooding: sol.isFlooding,
        },
      },
    ];
  } catch (err) {
    return [errorResult("swmm", caseId, source, t0, err)];
  }
}

// ── Suite 21: JSBSim (Cessna 172P Flight Trim, Linearization & 6-DOF Sim) ─────

async function runJsbsimSuite(helpers: Phase3Helpers, force: boolean): Promise<CaseResult[]> {
  const t0 = performance.now();
  const url = "https://raw.githubusercontent.com/JSBSim-Team/jsbsim/master/aircraft/c172p/c172p.xml";
  const caseId = "jsbsim/c172p";
  const source = "JSBSim-Team/jsbsim";

  try {
    const res = await helpers.fetchCachedText("jsbsim/c172p.xml", url, force);
    const doc = parseJsbsim(res.text, "c172p.xml");

    const trim = trimFlightCondition(doc, { speedFps: 180.0, altitudeFt: 5000.0 });
    const lin = linearizeFlightDynamics(doc, { speedFps: 180.0, altitudeFt: 5000.0 });
    const sim = solveFlightDynamics(doc, {
      duration: 10.0,
      timeStep: 0.02,
      initialSpeedFps: 180.0,
      initialAltitudeFt: 5000.0,
      throttle: Math.max(0, Math.min(1, trim.throttle)),
    });

    const finiteTrajectory =
      sim.trajectory.length > 10 &&
      sim.trajectory.every(
        (s) => Number.isFinite(s.altitudeFt) && Number.isFinite(s.speedFps) && Number.isFinite(s.pitchDeg),
      );

    const modalOrderOk =
      Number.isFinite(lin.shortPeriod.naturalFrequencyRadSec) &&
      Number.isFinite(lin.phugoid.naturalFrequencyRadSec) &&
      lin.shortPeriod.naturalFrequencyRadSec > lin.phugoid.naturalFrequencyRadSec &&
      lin.shortPeriod.dampingRatio > 0;

    // Steady cruise trim for Cessna 172P at 180 fps / 5000 ft must converge within physical throttle [0, 1]
    const pass =
      finiteTrajectory &&
      modalOrderOk &&
      trim.converged &&
      trim.residualNorm < 1e-4 &&
      trim.throttle > 0.0 &&
      trim.throttle <= 1.0;

    return [
      {
        language: "jsbsim",
        caseId,
        source,
        status: pass ? "PASS" : "FAIL",
        keyMetric: `trimConv=${trim.converged} res=${helpers.formatSci(trim.residualNorm)} thr=${trim.throttle.toFixed(2)}`,
        notes: `cdTrim=${trim.cdTrim.toFixed(3)} alt=${sim.initialAltitude.toFixed(0)}->${sim.finalAltitude.toFixed(0)}ft wn_sp=${lin.shortPeriod.naturalFrequencyRadSec.toFixed(2)}`,
        durationMs: Math.round(performance.now() - t0),
        cached: res.cached,
        metrics: {
          trimConverged: trim.converged,
          trimIterations: trim.iterations,
          trimResidualNorm: trim.residualNorm,
          trimThrottle: trim.throttle,
          cdTrim: trim.cdTrim,
          shortPeriodWn: lin.shortPeriod.naturalFrequencyRadSec,
          phugoidWn: lin.phugoid.naturalFrequencyRadSec,
          finalAltitudeFt: sim.finalAltitude,
          finalSpeedFps: sim.finalSpeed,
        },
      },
    ];
  } catch (err) {
    return [errorResult("jsbsim", caseId, source, t0, err)];
  }
}

// ── Suite 22: NMODL (NEURON Standard Hodgkin-Huxley hh.mod) ──────────────────

async function runNmodlSuite(helpers: Phase3Helpers, force: boolean): Promise<CaseResult[]> {
  const t0 = performance.now();
  const url = "https://raw.githubusercontent.com/neuronsimulator/nrn/master/src/nrnoc/hh.mod";
  const caseId = "neuron/hh.mod";
  const source = "neuronsimulator/nrn";

  try {
    const res = await helpers.fetchCachedText("nmodl/hh.mod", url, force);
    const doc = parseNmodl(res.text);
    const sim = solveNmodlActionPotential(doc, {
      tEnd: 50.0,
      dt: 0.025,
      stimAmp: 10.0,
      stimStart: 5.0,
      stimDuration: 35.0,
    });

    const allFinite =
      sim.v.length > 100 &&
      sim.v.every((v) => Number.isFinite(v)) &&
      Number.isFinite(sim.vPeak) &&
      Number.isFinite(sim.vRest);

    const gnabarParsed = doc.model.parameters.find((p) => p.name.toLowerCase() === "gnabar")?.val ?? Number.NaN;

    // Classical squid giant axon HH action potential under 10 uA/cm2 current clamp must fire >= 1 spike with vPeak > 0 mV
    const pass =
      allFinite &&
      Math.abs(gnabarParsed - 0.12) < 1e-6 &&
      sim.spikeCount >= 1 &&
      sim.vPeak > 0 &&
      sim.vPeak < 60 &&
      sim.vRest >= -80 &&
      sim.vRest <= -50;

    return [
      {
        language: "nmodl",
        caseId,
        source,
        status: pass ? "PASS" : "FAIL",
        keyMetric: `spikes=${sim.spikeCount} vPeak=${sim.vPeak.toFixed(1)}mV`,
        notes: `parsed gnabar=${gnabarParsed} (expected 0.12 S/cm2), vRest=${sim.vRest.toFixed(1)}mV`,
        durationMs: Math.round(performance.now() - t0),
        cached: res.cached,
        metrics: {
          parsedGnabar: gnabarParsed,
          spikeCount: sim.spikeCount,
          firingRateHz: sim.firingRateHz,
          vPeakMv: sim.vPeak,
          vRestMv: sim.vRest,
        },
      },
    ];
  } catch (err) {
    return [errorResult("nmodl", caseId, source, t0, err)];
  }
}

// ── Suite 23: CHEMKIN (Cantera h2o2.inp H2/O2 Constant-Volume Ignition) ──────

function countFormulaElement(species: string, element: "H" | "O"): number {
  let total = 0;
  for (let i = 0; i < species.length; i++) {
    if (species[i] !== element) continue;
    let j = i + 1;
    let digits = "";
    while (j < species.length && species[j]! >= "0" && species[j]! <= "9") {
      digits += species[j]!;
      j++;
    }
    total += digits.length > 0 ? Number(digits) : 1;
  }
  return total;
}

async function runChemkinSuite(helpers: Phase3Helpers, force: boolean): Promise<CaseResult[]> {
  const t0 = performance.now();
  const url = "https://raw.githubusercontent.com/Cantera/cantera/main/test/data/h2o2.inp";
  const caseId = "cantera/h2o2.inp";
  const source = "Cantera/cantera";

  try {
    const res = await helpers.fetchCachedText("chemkin/h2o2.inp", url, force);
    const doc = parseChemkin(res.text, "h2o2.inp");
    const sim = solveChemkinReactor(doc, {
      mode: "constant-volume",
      temperature: 1200,
      pressure: 101325,
      moleFractions: { H2: 2 / 3, O2: 1 / 3 },
      tEnd: 1e-3,
    });

    const lastIdx = sim.time.length - 1;
    const tEndVal = sim.temperature[lastIdx] ?? Number.NaN;
    const pEndVal = sim.pressure[lastIdx] ?? Number.NaN;
    const xH2O = sim.moleFractions["H2O"]?.[lastIdx] ?? 0;

    let h0 = 0;
    let h1 = 0;
    let o0 = 0;
    let o1 = 0;
    for (const sp of sim.species) {
      const c0 = sim.concentrations[sp]?.[0] ?? 0;
      const c1 = sim.concentrations[sp]?.[lastIdx] ?? 0;
      const nH = countFormulaElement(sp, "H");
      const nO = countFormulaElement(sp, "O");
      h0 += c0 * nH;
      h1 += c1 * nH;
      o0 += c0 * nO;
      o1 += c1 * nO;
    }

    const hRelErr = h0 > 0 ? Math.abs(h1 - h0) / h0 : 1;
    const oRelErr = o0 > 0 ? Math.abs(o1 - o0) / o0 : 1;
    const maxElemErr = Math.max(hRelErr, oRelErr);
    const allFinite =
      sim.time.length > 10 &&
      sim.temperature.every((v) => Number.isFinite(v)) &&
      sim.pressure.every((v) => Number.isFinite(v));

    const pass =
      doc.mechanism.parseErrors.length === 0 &&
      allFinite &&
      Number.isFinite(maxElemErr) &&
      maxElemErr < 1e-6 &&
      tEndVal > 2000 &&
      xH2O > 0.4 &&
      sim.ignitionDelayTime !== undefined &&
      sim.ignitionDelayTime > 0 &&
      sim.ignitionDelayTime < 1e-3;

    return [
      {
        language: "chemkin",
        caseId,
        source,
        status: pass ? "PASS" : "FAIL",
        keyMetric: `T_end=${tEndVal.toFixed(1)}K X(H2O)=${xH2O.toFixed(3)}`,
        notes: `${sim.stepsTaken} steps, tau=${helpers.formatSci(sim.ignitionDelayTime ?? NaN)}s, elemErr=${helpers.formatSci(maxElemErr)}`,
        durationMs: Math.round(performance.now() - t0),
        cached: res.cached,
        metrics: {
          speciesCount: doc.mechanism.species.size,
          reactionsCount: doc.mechanism.reactions.length,
          stepsTaken: sim.stepsTaken,
          finalTemperatureK: tEndVal,
          finalPressurePa: pEndVal,
          finalXH2O: xH2O,
          ignitionDelaySec: sim.ignitionDelayTime ?? Number.NaN,
          maxElemRelErr: maxElemErr,
        },
      },
    ];
  } catch (err) {
    return [errorResult("chemkin", caseId, source, t0, err)];
  }
}

export function createPhase3Runners(
  helpers: Phase3Helpers,
): Array<[string, (force: boolean) => Promise<CaseResult[]>]> {
  return [
    ["touchstone", (force) => runTouchstoneSuite(helpers, force)],
    ["cplex-lp", (force) => runCplexLpSuite(helpers, force)],
    ["cellml", (force) => runCellmlSuite(helpers, force)],
    ["bngl", (force) => runBnglSuite(helpers, force)],
    ["swmm", (force) => runSwmmSuite(helpers, force)],
    ["jsbsim", (force) => runJsbsimSuite(helpers, force)],
    ["nmodl", (force) => runNmodlSuite(helpers, force)],
    ["chemkin", (force) => runChemkinSuite(helpers, force)],
  ];
}
