// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Public Golden Input/Output Benchmark Verification Runner (Phase 8A)
 *
 * Implements Phase 8A public Golden I/O verification suites for:
 *   antimony, gams, ieee-cdf, lustre, febio
 *
 * Each suite fetches real, publicly available benchmark inputs into
 * `.cache/golden-io/<lang>/...` via `helpers.fetchCachedText`, runs
 * ModelScript's native parser + linter + solver/simulator APIs, and
 * verifies mathematical, physical, and semantic invariants without
 * loosening tolerances or masking real parser/solver bugs.
 */

import { lintAntimony, lowerAntimonyToDae, parseAntimony, solveAntimony } from "@modelscript/antimony";
import { lintFebioDocument, lowerFebioToDae, parseFebio, solveHyperelasticMechanics } from "@modelscript/febio";
import { lintGams, parseGams, solveGams } from "@modelscript/gams";
import { lintIeeeCdf, parseIeeeCdf, solvePowerFlow } from "@modelscript/ieee-cdf";
import { lintLustre, parseLustre, simulateLustre, type LustreStepInputs } from "@modelscript/lustre";
import type { CaseResult, Phase3Helpers } from "./golden-io-phase3.js";

export const PHASE8A_LANGS = ["antimony", "gams", "ieee-cdf", "lustre", "febio"] as const;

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

async function fetchCachedTextWithFallback(
  helpers: Phase3Helpers,
  relCachePath: string,
  urls: readonly string[],
  force: boolean,
): Promise<{ text: string; cached: boolean; usedUrl: string }> {
  let lastErr: unknown;
  for (const url of urls) {
    try {
      const res = await helpers.fetchCachedText(relCachePath, url, force);
      return { ...res, usedUrl: url };
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
}

// ── Suite 8A-1: Antimony (BioModels BIOMD0000000010 Kholodenko 2000 MAPK) ──

async function runAntimonySuite(helpers: Phase3Helpers, force: boolean): Promise<CaseResult[]> {
  const t0 = performance.now();
  const urls = [
    "https://raw.githubusercontent.com/sys-bio/antimony/develop/doc/examples/biomodels/BIOMD0000000010/BIOMD0000000010_url.txt",
  ] as const;
  const caseId = "biomodels/BIOMD0000000010_url.txt";
  const source = "sys-bio/antimony";

  try {
    const res = await fetchCachedTextWithFallback(helpers, "antimony/BIOMD0000000010_url.txt", urls, force);
    const doc = parseAntimony(res.text, "BIOMD0000000010_url.txt");
    const diags = lintAntimony(doc);
    const errorDiags = diags.filter((d) => d.severity === "error");

    // Simulate 100 s with dt = 0.05 s and compare against an independent RK4 integration
    const duration = 100.0;
    const dt = 0.05;
    const expectedSteps = Math.round(duration / dt);
    const sim = solveAntimony(doc, { duration, timeStep: dt });

    // Independent RK4 reference for BIOMD0000000010 (Kholodenko 2000 MAPK cascade)
    let refState = [90, 10, 280, 10, 10, 280, 10, 10];
    const rhs = (s: readonly number[]): number[] => {
      const [mkkk, mkkkP, mkk, mkkP, mkkPP, mapk, mapkP, mapkPP] = s as [
        number,
        number,
        number,
        number,
        number,
        number,
        number,
        number,
      ];
      const j0 = (2.5 * mkkk) / ((1 + mapkPP / 9) * (10 + mkkk));
      const j1 = (0.25 * mkkkP) / (8 + mkkkP);
      const j2 = (0.025 * mkkkP * mkk) / (15 + mkk);
      const j3 = (0.025 * mkkkP * mkkP) / (15 + mkkP);
      const j4 = (0.75 * mkkPP) / (15 + mkkPP);
      const j5 = (0.75 * mkkP) / (15 + mkkP);
      const j6 = (0.025 * mkkPP * mapk) / (15 + mapk);
      const j7 = (0.025 * mkkPP * mapkP) / (15 + mapkP);
      const j8 = (0.5 * mapkPP) / (15 + mapkPP);
      const j9 = (0.5 * mapkP) / (15 + mapkP);
      return [j1 - j0, j0 - j1, j5 - j2, j2 - j3 + j4 - j5, j3 - j4, j9 - j6, j6 - j7 + j8 - j9, j7 - j8];
    };
    for (let step = 0; step < expectedSteps; step++) {
      const k1 = rhs(refState);
      const k2 = rhs(refState.map((v, i) => v + 0.5 * dt * k1[i]!));
      const k3 = rhs(refState.map((v, i) => v + 0.5 * dt * k2[i]!));
      const k4 = rhs(refState.map((v, i) => v + dt * k3[i]!));
      refState = refState.map((v, i) => v + (dt / 6) * (k1[i]! + 2 * k2[i]! + 2 * k3[i]! + k4[i]!));
    }

    const speciesOrder = ["MKKK", "MKKK_P", "MKK", "MKK_P", "MKK_PP", "MAPK", "MAPK_P", "MAPK_PP"] as const;
    let maxTrajectoryErr = 0;
    for (let i = 0; i < speciesOrder.length; i++) {
      const name = speciesOrder[i]!;
      const actual = sim.finalConcentrations[name] ?? Number.NaN;
      const err = Math.abs(actual - refState[i]!);
      if (!Number.isFinite(err) || err > maxTrajectoryErr) {
        maxTrajectoryErr = err;
      }
    }

    // solveAntimony stores downsampled snapshots (~102 points for 2000 steps) while reporting stepsCount === expectedSteps
    let maxMkkkPoolErr = 0;
    let maxMkkPoolErr = 0;
    let maxMapkPoolErr = 0;
    let allFinitePositive = sim.trajectory.length >= 2 && sim.stepsCount === expectedSteps;
    for (const step of sim.trajectory) {
      const c = step.concentrations;
      for (const s of speciesOrder) {
        const val = c[s];
        if (val === undefined || !Number.isFinite(val) || val < -1e-9) {
          allFinitePositive = false;
        }
      }
      maxMkkkPoolErr = Math.max(maxMkkkPoolErr, Math.abs((c["MKKK"] ?? 0) + (c["MKKK_P"] ?? 0) - 100.0));
      maxMkkPoolErr = Math.max(
        maxMkkPoolErr,
        Math.abs((c["MKK"] ?? 0) + (c["MKK_P"] ?? 0) + (c["MKK_PP"] ?? 0) - 300.0),
      );
      maxMapkPoolErr = Math.max(
        maxMapkPoolErr,
        Math.abs((c["MAPK"] ?? 0) + (c["MAPK_P"] ?? 0) + (c["MAPK_PP"] ?? 0) - 300.0),
      );
    }

    const dae = lowerAntimonyToDae(doc);
    const daeVars = dae.variables().length;
    const daeEqs = dae.equations().length;

    const solverValid =
      doc.mainModule.id === "BIOMD0000000010" &&
      doc.mainModule.species.size === 8 &&
      doc.mainModule.reactions.size === 10 &&
      sim.stepsCount === expectedSteps &&
      allFinitePositive &&
      maxTrajectoryErr < 1e-6 &&
      maxMkkkPoolErr < 1e-9 &&
      maxMkkPoolErr < 1e-9 &&
      maxMapkPoolErr < 1e-9 &&
      daeVars > 0 &&
      daeVars === daeEqs;

    // Strict parse & lint check: BIOMD0000000010_url.txt defines exactly 1 module and is valid Antimony.
    const parseAndLintValid = doc.modules.size === 1 && errorDiags.length === 0;
    const pass = solverValid && parseAndLintValid;

    return [
      {
        language: "antimony",
        caseId,
        source,
        status: pass ? "PASS" : "FAIL",
        keyMetric: `modules=${doc.modules.size}/1 lintErr=${errorDiags.length} maxPoolErr=${helpers.formatSci(Math.max(maxMkkkPoolErr, maxMkkPoolErr, maxMapkPoolErr))}`,
        notes: `${doc.mainModule.species.size} species, ${doc.mainModule.reactions.size} rxns, rk4Err=${helpers.formatSci(maxTrajectoryErr)}, DAE=${daeVars}x${daeEqs}, lintErrors=${errorDiags.length}`,
        durationMs: Math.round(performance.now() - t0),
        cached: res.cached,
        metrics: {
          modulesCount: doc.modules.size,
          speciesCount: doc.mainModule.species.size,
          reactionsCount: doc.mainModule.reactions.size,
          stepsCount: sim.stepsCount,
          maxRk4ParityErr: maxTrajectoryErr,
          maxMkkkPoolErr,
          maxMkkPoolErr,
          maxMapkPoolErr,
          finalMapkPp: sim.finalConcentrations["MAPK_PP"] ?? Number.NaN,
          daeVars,
          daeEqs,
          lintErrors: errorDiags.length,
          lintTotal: diags.length,
        },
      },
    ];
  } catch (err) {
    return [errorResult("antimony", caseId, source, t0, err)];
  }
}

// ── Suite 8A-2: GAMS (GAMS Model Library trnsport.gms, SEQ=1) ─────────────────

async function runGamsSuite(helpers: Phase3Helpers, force: boolean): Promise<CaseResult[]> {
  const t0 = performance.now();
  const urls = ["https://www.gams.com/latest/gamslib_ml/trnsport.1"] as const;
  const caseId = "gamslib/trnsport.1";
  const source = "GAMS Model Library (SEQ=1)";

  try {
    const res = await fetchCachedTextWithFallback(helpers, "gams/trnsport.gms", urls, force);
    const model = parseGams(res.text);
    const diags = lintGams(model);
    const errorDiags = diags.filter((d) => d.severity === "error");
    const sol = solveGams(model);

    const x = sol.indexedValues["x"] ?? {};
    const plants = ["seattle", "san-diego"] as const;
    const markets = ["new-york", "chicago", "topeka"] as const;
    const supplyCap: Record<(typeof plants)[number], number> = {
      seattle: 350,
      "san-diego": 600,
    };
    const demandReq: Record<(typeof markets)[number], number> = {
      "new-york": 325,
      chicago: 300,
      topeka: 275,
    };
    const dist: Record<(typeof plants)[number], Record<(typeof markets)[number], number>> = {
      seattle: { "new-york": 2.5, chicago: 1.7, topeka: 1.8 },
      "san-diego": { "new-york": 2.5, chicago: 1.8, topeka: 1.4 },
    };

    let nonNegative = true;
    let recomputedCost = 0;
    for (const p of plants) {
      for (const m of markets) {
        const val = x[`${p}.${m}`] ?? Number.NaN;
        if (!Number.isFinite(val) || val < -1e-9) {
          nonNegative = false;
        } else {
          recomputedCost += 0.09 * dist[p][m] * val;
        }
      }
    }

    let maxSupplySlackViolation = 0;
    for (const p of plants) {
      const shipped = markets.reduce((acc, m) => acc + (x[`${p}.${m}`] ?? 0), 0);
      maxSupplySlackViolation = Math.max(maxSupplySlackViolation, shipped - supplyCap[p]);
    }

    let maxDemandErr = 0;
    for (const m of markets) {
      const received = plants.reduce((acc, p) => acc + (x[`${p}.${m}`] ?? 0), 0);
      maxDemandErr = Math.max(maxDemandErr, Math.abs(received - demandReq[m]));
    }

    const objErr = Math.abs(sol.objectiveValue - 153.675);
    const zErr = Math.abs((sol.variableValues["z"] ?? Number.NaN) - 153.675);
    const costParityErr = Math.abs(recomputedCost - sol.objectiveValue);

    const pass =
      model.syntaxErrors.length === 0 &&
      errorDiags.length === 0 &&
      sol.status === "optimal" &&
      nonNegative &&
      objErr < 1e-6 &&
      zErr < 1e-6 &&
      costParityErr < 1e-6 &&
      maxSupplySlackViolation <= 1e-6 &&
      maxDemandErr <= 1e-6;

    return [
      {
        language: "gams",
        caseId,
        source,
        status: pass ? "PASS" : "FAIL",
        keyMetric: `Z=${sol.objectiveValue.toFixed(6)} (ref=153.675) err=${helpers.formatSci(objErr)}`,
        notes: `status=${sol.status}, iters=${sol.iterations}, maxDemandErr=${helpers.formatSci(maxDemandErr)}, lintErr=${errorDiags.length}`,
        durationMs: Math.round(performance.now() - t0),
        cached: res.cached,
        metrics: {
          syntaxErrors: model.syntaxErrors.length,
          lintErrors: errorDiags.length,
          objectiveValue: sol.objectiveValue,
          zValue: sol.variableValues["z"] ?? Number.NaN,
          objectiveError: objErr,
          costParityError: costParityErr,
          maxSupplySlackViolation,
          maxDemandErr,
          iterations: sol.iterations,
        },
      },
    ];
  } catch (err) {
    return [errorResult("gams", caseId, source, t0, err)];
  }
}

// ── Suite 8A-3: IEEE-CDF (UW Archive IEEE 14-Bus Common Data Format) ──────────

const IEEE_14_BUS_REFERENCE: Record<number, { vm: number; vaDeg: number }> = {
  1: { vm: 1.06, vaDeg: 0.0 },
  2: { vm: 1.045, vaDeg: -4.9826 },
  3: { vm: 1.01, vaDeg: -12.7251 },
  4: { vm: 1.017671, vaDeg: -10.3129 },
  5: { vm: 1.019514, vaDeg: -8.7739 },
  6: { vm: 1.07, vaDeg: -14.2209 },
  7: { vm: 1.06152, vaDeg: -13.3596 },
  8: { vm: 1.09, vaDeg: -13.3596 },
  9: { vm: 1.055932, vaDeg: -14.9385 },
  10: { vm: 1.050985, vaDeg: -15.0973 },
  11: { vm: 1.056907, vaDeg: -14.7906 },
  12: { vm: 1.055189, vaDeg: -15.0756 },
  13: { vm: 1.050382, vaDeg: -15.1563 },
  14: { vm: 1.03553, vaDeg: -16.0336 },
};

async function runIeeeCdfSuite(helpers: Phase3Helpers, force: boolean): Promise<CaseResult[]> {
  const t0 = performance.now();
  const urls = ["https://labs.ece.uw.edu/pstca/pf14/ieee14cdf.txt"] as const;
  const caseId = "uw-pstca/ieee14cdf.txt";
  const source = "UW Power Systems Test Case Archive";

  try {
    const res = await fetchCachedTextWithFallback(helpers, "ieee-cdf/ieee14cdf.txt", urls, force);
    const net = parseIeeeCdf(res.text);
    const diags = lintIeeeCdf(net);
    const errorDiags = diags.filter((d) => d.severity === "error");
    const pf = solvePowerFlow(net, { tolerance: 1e-11, enforceQLimits: true });

    let maxAbsDVm = 0;
    let maxRelDVm = 0;
    let maxAbsDVaDeg = 0;
    let allBusesMatched = pf.buses.length === 14;

    for (const bus of pf.buses) {
      const ref = IEEE_14_BUS_REFERENCE[bus.busNumber];
      if (!ref) {
        allBusesMatched = false;
        continue;
      }
      const dVm = Math.abs(bus.vmPu - ref.vm);
      const relVm = dVm / Math.abs(ref.vm);
      const dVa = Math.abs(bus.vaDeg - ref.vaDeg);
      if (dVm > maxAbsDVm) maxAbsDVm = dVm;
      if (relVm > maxRelDVm) maxRelDVm = relVm;
      if (dVa > maxAbsDVaDeg) maxAbsDVaDeg = dVa;
    }

    const powerBalanceErrMw = Math.abs(pf.totalGenMw - (pf.totalLoadMw + pf.totalLossMw));
    const lossErrMw = Math.abs(pf.totalLossMw - 13.393272);

    const pass =
      net.format === "ieee-cdf" &&
      net.parseIssues.length === 0 &&
      net.buses.length === 14 &&
      net.branches.length === 20 &&
      errorDiags.length === 0 &&
      pf.converged &&
      pf.iterations <= 15 &&
      pf.maxMismatchPu < 1e-8 &&
      allBusesMatched &&
      maxAbsDVm < 1e-4 &&
      maxAbsDVaDeg < 1e-3 &&
      powerBalanceErrMw < 1e-5 &&
      lossErrMw < 0.05;

    return [
      {
        language: "ieee-cdf",
        caseId,
        source,
        status: pass ? "PASS" : "FAIL",
        keyMetric: `max|dVm|=${helpers.formatSci(maxAbsDVm)} pu, loss=${pf.totalLossMw.toFixed(3)}MW`,
        notes: `${pf.iterations} NR iters, maxMismatch=${helpers.formatSci(pf.maxMismatchPu)}, max|dVa|=${maxAbsDVaDeg.toFixed(4)}deg, lintErr=${errorDiags.length}`,
        durationMs: Math.round(performance.now() - t0),
        cached: res.cached,
        metrics: {
          busesCount: net.buses.length,
          branchesCount: net.branches.length,
          parseIssues: net.parseIssues.length,
          lintErrors: errorDiags.length,
          converged: pf.converged,
          iterations: pf.iterations,
          maxMismatchPu: pf.maxMismatchPu,
          maxAbsDVm,
          maxRelDVm,
          maxAbsDVaDeg,
          totalGenMw: pf.totalGenMw,
          totalLoadMw: pf.totalLoadMw,
          totalLossMw: pf.totalLossMw,
          powerBalanceErrMw,
        },
      },
    ];
  } catch (err) {
    return [errorResult("ieee-cdf", caseId, source, t0, err)];
  }
}

// ── Suite 8A-4: Lustre (Kind2 tests/lustre/stopwatch.lus) ────────────────────

async function runLustreSuite(helpers: Phase3Helpers, force: boolean): Promise<CaseResult[]> {
  const t0 = performance.now();
  const urls = ["https://raw.githubusercontent.com/kind2-mc/kind2/main/tests/lustre/stopwatch.lus"] as const;
  const caseId = "kind2/tests/lustre/stopwatch.lus";
  const source = "kind2-mc/kind2";

  try {
    const res = await fetchCachedTextWithFallback(helpers, "lustre/stopwatch.lus", urls, force);
    const prog = parseLustre(res.text);
    const diags = lintLustre(prog);
    const errorDiags = diags.filter((d) => d.severity === "error");

    const trace: LustreStepInputs[] = [
      { on_off: false, reset: false, freeze: false },
      { on_off: true, reset: false, freeze: false },
      { on_off: false, reset: false, freeze: false },
      { on_off: false, reset: false, freeze: true },
      { on_off: false, reset: false, freeze: false },
      { on_off: false, reset: false, freeze: true },
      { on_off: true, reset: false, freeze: false },
      { on_off: false, reset: true, freeze: false },
    ];
    const expectedTimes = [0, 1, 2, 2, 2, 5, 5, 0];

    const sim = simulateLustre(prog, trace, { nodeName: "Stopwatch" });
    const actualTimes = sim.outputs.map((o) => o["time"]);
    const traceMatch =
      actualTimes.length === expectedTimes.length && expectedTimes.every((exp, idx) => actualTimes[idx] === exp);

    const hasExpectedNodes =
      prog.nodes.some((n) => n.name === "Switch") &&
      prog.nodes.some((n) => n.name === "Count") &&
      prog.nodes.some((n) => n.name === "Stopwatch");

    const pass =
      prog.syntaxErrors.length === 0 &&
      errorDiags.length === 0 &&
      prog.nodes.length === 3 &&
      hasExpectedNodes &&
      sim.assertionsPassed &&
      sim.steps.length === expectedTimes.length &&
      traceMatch;

    return [
      {
        language: "lustre",
        caseId,
        source,
        status: pass ? "PASS" : "FAIL",
        keyMetric: `ticks=${sim.steps.length} time=[${actualTimes.join(",")}]`,
        notes: `${prog.nodes.length} nodes (Switch/Count/Stopwatch), assertionsPassed=${sim.assertionsPassed}, lintErr=${errorDiags.length}, lintWarn=${diags.length - errorDiags.length}`,
        durationMs: Math.round(performance.now() - t0),
        cached: res.cached,
        metrics: {
          nodesCount: prog.nodes.length,
          syntaxErrors: prog.syntaxErrors.length,
          lintErrors: errorDiags.length,
          lintTotal: diags.length,
          ticks: sim.steps.length,
          traceMatch,
          assertionsPassed: sim.assertionsPassed,
        },
      },
    ];
  } catch (err) {
    return [errorResult("lustre", caseId, source, t0, err)];
  }
}

// ── Suite 8A-5: FEBio (febiosoftware/TestSuite/Verify/te02.feb) ──────────────

async function runFebioSuite(helpers: Phase3Helpers, force: boolean): Promise<CaseResult[]> {
  const t0 = performance.now();
  const urls = ["https://raw.githubusercontent.com/febiosoftware/TestSuite/master/Verify/te02.feb"] as const;
  const caseId = "febio-Verify/te02.feb";
  const source = "febiosoftware/TestSuite";

  try {
    const res = await fetchCachedTextWithFallback(helpers, "febio/te02.feb", urls, force);
    const doc = parseFebio(res.text);
    const diags = lintFebioDocument(doc);
    const errorDiags = diags.filter((d) => d.severity === "error");
    const mech = solveHyperelasticMechanics(doc);
    const dae = lowerFebioToDae(doc);

    const mat = mech.materials[0];
    if (!mat) {
      throw new Error("FEBio solver returned no material constitutive states");
    }

    // te02.feb: neo-Hookean cantilever beam [-5,5]x[-1,1]x[0,1] => exact volume = 20.0, E = 500, v = 0.49
    const expectedVol = 20.0;
    const expectedMu = 500.0 / (2.0 * (1.0 + 0.49));
    const expectedK = 500.0 / (3.0 * (1.0 - 2.0 * 0.49));
    const expectedC1 = expectedMu / 2.0;

    const volErr = Math.abs(mech.totalVolume - expectedVol);
    const muErr = Math.abs(mat.shearModulusMu - expectedMu);
    const kErr = Math.abs(mat.bulkModulusK - expectedK);
    const c1Err = Math.abs(mat.c1 - expectedC1);

    const daeVars = dae.getVarCount();
    const daeEqs = dae.getEqCount();

    const pass =
      doc.format === "feb" &&
      doc.version === "4.0" &&
      doc.moduleType === "solid" &&
      doc.nodes.length === 1011 &&
      doc.elements.length === 3973 &&
      doc.materials.length === 1 &&
      errorDiags.length === 0 &&
      diags.length === 0 &&
      mech.invertedElementCount === 0 &&
      volErr < 1e-9 &&
      muErr < 1e-9 &&
      kErr < 1e-7 &&
      c1Err < 1e-9 &&
      Number.isFinite(mat.strainEnergyDensityW) &&
      mat.strainEnergyDensityW > 0 &&
      Number.isFinite(mat.vonMisesStress) &&
      mat.vonMisesStress > 0 &&
      Number.isFinite(mech.maxDisplacementMagnitude) &&
      mech.maxDisplacementMagnitude > 0 &&
      daeVars > 0 &&
      daeVars === daeEqs;

    return [
      {
        language: "febio",
        caseId,
        source,
        status: pass ? "PASS" : "FAIL",
        keyMetric: `vol=${mech.totalVolume.toFixed(4)} inv=0/${doc.elements.length} vm=${mat.vonMisesStress.toFixed(4)}`,
        notes: `${doc.nodes.length} nodes, ${doc.elements.length} tet4, mu=${mat.shearModulusMu.toFixed(3)}, W=${helpers.formatSci(mat.strainEnergyDensityW)}, DAE=${daeVars}x${daeEqs}, lint=${diags.length}`,
        durationMs: Math.round(performance.now() - t0),
        cached: res.cached,
        metrics: {
          nodesCount: doc.nodes.length,
          elementsCount: doc.elements.length,
          invertedElements: mech.invertedElementCount,
          totalVolume: mech.totalVolume,
          volumeError: volErr,
          youngsModulusE: mat.youngsModulusE,
          poissonRatioNu: mat.poissonRatioNu,
          shearModulusMu: mat.shearModulusMu,
          bulkModulusK: mat.bulkModulusK,
          strainEnergyDensityW: mat.strainEnergyDensityW,
          vonMisesStress: mat.vonMisesStress,
          maxDisplacementMagnitude: mech.maxDisplacementMagnitude,
          daeVars,
          daeEqs,
          lintTotal: diags.length,
        },
      },
    ];
  } catch (err) {
    return [errorResult("febio", caseId, source, t0, err)];
  }
}

export function createPhase8ARunners(
  helpers: Phase3Helpers,
): Array<[string, (force: boolean) => Promise<CaseResult[]>]> {
  return [
    ["antimony", (force) => runAntimonySuite(helpers, force)],
    ["gams", (force) => runGamsSuite(helpers, force)],
    ["ieee-cdf", (force) => runIeeeCdfSuite(helpers, force)],
    ["lustre", (force) => runLustreSuite(helpers, force)],
    ["febio", (force) => runFebioSuite(helpers, force)],
  ];
}
