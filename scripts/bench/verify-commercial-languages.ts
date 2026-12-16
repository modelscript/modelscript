// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Commercial & Legacy-Deck Simulation Language Verification Runner
 *
 * Verifies all 35 commercial / legacy-deck simulation languages under `languages/*`
 * that export `solve*`, `simulate*`, or EMT simulation APIs and are not already
 * covered by `scripts/bench/verify-golden-io.ts` (Phases 1–10).
 *
 * Pipeline per language:
 *   Parse canonical deck/model -> Lint diagnostics check -> DAE lowering (where available)
 *   -> Solve / Simulate -> Verify finite physical, analytical, conservation, or equilibrium invariants.
 *
 * Usage:
 *   npx tsx scripts/bench/verify-commercial-languages.ts
 *   npx tsx scripts/bench/verify-commercial-languages.ts --filter=acsl,cea,pscad
 *   npx tsx scripts/bench/verify-commercial-languages.ts --strict --report-json=.cache/commercial/latest-report.json
 */

import fs from "node:fs";
import path from "node:path";

import { lintAcsl, lowerAcslToDae, parseAcsl, simulateAcsl } from "@modelscript/acsl";
import { lintAspen, lowerAspenToDae, parseAspen, solveFlashRachfordRice } from "@modelscript/aspen";
import { lintAtpCase, lowerAtpToDae, parseAtp, simulateAtpCase } from "@modelscript/atp";
import { lintCeaDeck, lookupCeaSpecies, lowerCeaToDae, parseCeaDeck, solveCeaDeck } from "@modelscript/cea";
import { lintCmg, lowerCmgToDae, parseCmg, solveCmgReservoir } from "@modelscript/cmg";
import { lintCsmp, lowerCsmpToDae, parseCsmpDeck, simulateCsmp } from "@modelscript/csmp";
import {
  AIR_CP_SI,
  AIR_DENSITY_SI,
  lintDoe2,
  lowerDoe2ToDae,
  parseDoe2,
  simulateDoe2Thermal,
  solveDoe2SteadyState,
} from "@modelscript/doe2";
import { lintDynamo, lowerDynamoToDae, parseDynamo, simulateDynamo } from "@modelscript/dynamo";
import { lintEclipse, lowerEclipseToDae, parseEclipse, solveReservoirDepletion } from "@modelscript/eclipse";
import { lintEsl, lowerEslToDae, parseEsl, simulateEsl } from "@modelscript/esl";
import {
  evaluateEn14363,
  lintGensysModel,
  lowerGensysToDae,
  parseGensysDeck,
  solveFastsim,
  solvePolach,
} from "@modelscript/gensys";
import { lintGproms, lowerGpromsToDae, parseGproms, solveGpromsProcess } from "@modelscript/gproms";
import { computeErlangC, computeMM1, lintGpss, lowerGpssToDae, parseGpss, simulateGpss } from "@modelscript/gpss";
import { lintGtModel, lowerGtSuiteToDae, parseGtmModel, simulateGtSuiteTransient } from "@modelscript/gtsuite";
import {
  computeMuskingumCoefficients,
  lintHec1Deck,
  lowerHec1ToDae,
  parseHec1Deck,
  simulateHec1Deck,
} from "@modelscript/hec1";
import {
  GRAVITY_SI,
  MANNING_PHI_SI,
  computeCriticalWsel,
  computeNormalWsel,
  lintHec2Deck,
  lowerHec2ToDae,
  parseHec2Deck,
  solveHec2Profile,
  type Hec2CrossSection,
} from "@modelscript/hec2";
import { lintIntersect, lowerIntersectToDae, parseIntersect, solveIntersectReservoir } from "@modelscript/intersect";
import { lintLandgem, lowerLandgemToDae, parseLandgem, solveBiogas } from "@modelscript/landgem";
import {
  computeMaterialCrossSections,
  lintMcnpDeck,
  lowerMcnpToDae,
  parseMcnpDeck,
  solveMcnpCriticality,
  solveMcnpFixedSource,
} from "@modelscript/mcnp";
import {
  analyticalIsothermalOxidation,
  lintMelcor,
  lowerMelcorToDae,
  parseMelcor,
  solveMelcorTransient,
} from "@modelscript/melcor";
import { lintNexus, lowerNexusToDae, parseNexus, solveCoupledNexus } from "@modelscript/nexus";
import {
  lintOlgaModel,
  lowerFlowpathToDae,
  parseOpi,
  simulateDriftFlux,
  simulateNetworkTransient,
  type OlgaModel,
} from "@modelscript/olga";
import {
  lintPowerFactoryModel,
  lowerPowerFactoryToDae,
  parsePowerFactoryText,
  solvePowerFactoryOpf,
  solvePowerFactoryQdsl,
} from "@modelscript/powerfactory";
import { extractEmtNetlist, lintPscx, parsePscx, runEmtSimulation, type EmtNetlistInput } from "@modelscript/pscad";
import {
  computeFsplDb,
  lintAntennaPatternDeck,
  lintMicrowaveLink,
  lowerRanNetworkToDae,
  parseNsmaAdf,
  solveMicrowaveLinkBudget,
  type MicrowaveLink,
} from "@modelscript/ran";
import { lintRelap5, lowerRelap5ToDae, parseRelap5, solvePointKinetics } from "@modelscript/relap5";
import {
  calculateBartzHeatTransfer,
  evaluateCombustionCEA,
  lintRocets,
  lowerRocetsToDae,
  parseRocetsDeck,
  simulateRocetsTransient,
  solveRocetsBalance,
} from "@modelscript/rocets";
import { Causality, DAEBuilder, Variability, initBltWasm } from "@modelscript/runtime";
import {
  SCALE_NUCLIDE_DATA,
  analyticalBateman3Step,
  lintScale,
  lowerScaleToDae,
  parseScale,
  solveBatemanDepletion,
  solveScaleDeck,
} from "@modelscript/scale";
import { analyzeSdlReachability, lintSdl, lowerSdlToDae, parseSdl, simulateSdl } from "@modelscript/sdl";
import {
  lintSimaProject,
  lowerSimaToDae,
  parseCardDeck,
  simulateCumminsDynamics,
  solveCatenary,
} from "@modelscript/sima";
import {
  analyzeMobility,
  lintSimpackModel,
  lowerSimpackToDae,
  parseSpckXml,
  solveLoopClosureResidual,
} from "@modelscript/simpack";
import {
  computeMMcAnalytical,
  lintSimscript,
  lowerSimscriptToDae,
  parseSimscript,
  simulateSimscript,
} from "@modelscript/simscript";
import { simulateArena } from "@modelscript/simulate";
import {
  STEFAN_BOLTZMANN,
  lintSinda,
  lowerSindaToDae,
  parseSindaDeck,
  solveSindaSteadyState,
  solveSindaTransient,
} from "@modelscript/sinda";
import { lintSlam, lowerSlamToDae, parseSlamDeck, simulateSlamModel } from "@modelscript/slam";
import {
  lintTNavigator,
  lowerTNavigatorToDae,
  parseTNavigator,
  runTNavigatorUncertaintyEnsemble,
} from "@modelscript/tnavigator";
import { lintTough, lowerToughToDae, parseTough, solveGeothermalWells } from "@modelscript/tough";
import {
  STEFAN_BOLTZMANN as TRASYS_SIGMA,
  computeGebhartExchange,
  computeViewFactors,
  lintTrasys,
  lowerTrasysToDae,
  parseTrasysDeck,
  solveTrasysThermal,
  viewFactorCoaxialDisks,
} from "@modelscript/trasys";
import { lintTrnsysDeck, lowerTrnsysToDae, parseTrnsysDeck, solveTrnsysTransient } from "@modelscript/trnsys";
import { lintTwentySim, lowerTwentySimToDae, parseTwentySim, simulateTwentySim } from "@modelscript/twentysim";

type BenchmarkStatus = "PASS" | "FAIL" | "SKIP" | "ERROR";

interface CaseResult {
  language: string;
  caseId: string;
  status: BenchmarkStatus;
  keyMetric: string;
  notes: string;
  durationMs: number;
  metrics?: Record<string, number | string | boolean>;
}

interface LanguageSummary {
  language: string;
  total: number;
  pass: number;
  fail: number;
  skip: number;
  error: number;
  durationMs: number;
}

interface CliOptions {
  filter: Set<string> | null;
  strict: boolean;
  reportJson?: string;
}

const REPO_ROOT = path.resolve(import.meta.dirname, "../..");

export const COMMERCIAL_LANGS = [
  "acsl",
  "aspen",
  "atp",
  "cea",
  "cmg",
  "csmp",
  "doe2",
  "dynamo",
  "eclipse",
  "esl",
  "gensys",
  "gproms",
  "gpss",
  "gtsuite",
  "hec1",
  "hec2",
  "intersect",
  "landgem",
  "mcnp",
  "melcor",
  "nexus",
  "olga",
  "powerfactory",
  "pscad",
  "ran",
  "relap5",
  "rocets",
  "scale",
  "sdl",
  "sima",
  "simpack",
  "simscript",
  "sinda",
  "slam",
  "tnavigator",
  "tough",
  "trasys",
  "trnsys",
  "twentysim",
] as const;

function parseCliArgs(argv: string[]): CliOptions {
  const opts: CliOptions = {
    filter: null,
    strict: false,
  };
  for (const arg of argv) {
    if (arg === "--help" || arg === "-h") {
      console.log(`Usage: npx tsx scripts/bench/verify-commercial-languages.ts [options]

Options:
  --filter=<l1,l2,...>   Comma-separated subset of: ${COMMERCIAL_LANGS.join(", ")}
  --strict               Exit with code 1 if any case reports FAIL or ERROR
  --report-json=<path>   Write JSON results summary to the given file
`);
      process.exit(0);
    } else if (arg.startsWith("--filter=")) {
      const items = arg
        .slice("--filter=".length)
        .split(",")
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean);
      opts.filter = new Set(items);
    } else if (arg === "--strict") {
      opts.strict = true;
    } else if (arg.startsWith("--report-json=")) {
      opts.reportJson = arg.slice("--report-json=".length).trim();
    }
  }
  return opts;
}

// ── Shared Numerical & Diagnostic Helpers ─────────────────────────────────────

function relErr(actual: number, expected: number): number {
  return Math.abs(actual - expected) / Math.max(1e-12, Math.abs(expected));
}

function rmse(actual: readonly number[], expected: readonly number[]): number {
  const n = Math.min(actual.length, expected.length);
  if (n === 0) return Number.NaN;
  let sumSq = 0;
  for (let i = 0; i < n; i++) {
    const d = (actual[i] ?? 0) - (expected[i] ?? 0);
    sumSq += d * d;
  }
  return Math.sqrt(sumSq / n);
}

function allFinite(values: ArrayLike<number>): boolean {
  if (values.length === 0) return false;
  for (let i = 0; i < values.length; i++) {
    if (!Number.isFinite(values[i])) return false;
  }
  return true;
}

interface DaeStats {
  totalVars: number;
  unknowns: number;
  eqCount: number;
  isSquareTotal: boolean;
  isSquareUnknowns: boolean;
}

function getDaeStats(dae: DAEBuilder): DaeStats {
  const vars = dae.variables();
  const unknowns = vars.filter(
    (v) =>
      (v.variability === Variability.Continuous || v.variability === Variability.Discrete) &&
      v.causality !== Causality.Input,
  ).length;
  return {
    totalVars: dae.varCount,
    unknowns,
    eqCount: dae.eqCount,
    isSquareTotal: dae.varCount > 0 && dae.varCount === dae.eqCount,
    isSquareUnknowns: unknowns > 0 && unknowns === dae.eqCount,
  };
}

function lowerWithBuilder(fn: (builder: DAEBuilder) => unknown): DaeStats {
  const builder = new DAEBuilder();
  fn(builder);
  return getDaeStats(builder);
}

function formatSci(val: number): string {
  if (!Number.isFinite(val)) return String(val);
  if (val === 0) return "0";
  return Math.abs(val) < 1e-2 || Math.abs(val) >= 1e4 ? val.toExponential(2) : val.toFixed(4);
}

interface GenericDiag {
  severity?: string;
  code?: string | number;
  message?: string;
}

function countLintErrors(diags: readonly GenericDiag[]): number {
  return diags.filter((d) => d.severity === "error").length;
}

async function runCase(
  language: string,
  caseId: string,
  fn: () =>
    | Promise<Omit<CaseResult, "language" | "caseId" | "durationMs">>
    | Omit<CaseResult, "language" | "caseId" | "durationMs">,
): Promise<CaseResult> {
  const t0 = performance.now();
  try {
    const out = await fn();
    return {
      language,
      caseId,
      ...out,
      durationMs: Math.round(performance.now() - t0),
    };
  } catch (err) {
    return {
      language,
      caseId,
      status: "ERROR",
      keyMetric: "-",
      notes: err instanceof Error ? err.message : String(err),
      durationMs: Math.round(performance.now() - t0),
    };
  }
}

// ── Per-Language Verification Suites ──────────────────────────────────────────

async function verifyAcsl(): Promise<CaseResult[]> {
  return [
    await runCase("acsl", "acsl/harmonic-oscillator-rk4", () => {
      const w = 2.5;
      const src = `
PROGRAM HARMONIC_OSC
  INITIAL
    CONSTANT w = 2.5, x0 = 1.0, v0 = 0.0
    CINTERVAL cint = 0.05
    MAXTERVAL maxt = 0.005
  END
  DYNAMIC
    DERIVATIVE
      a = -w**2 * x
      v = INTEG(a, v0)
      x = INTEG(v, x0)
    END
    TERMT(t .GE. 6.0)
  END
END
`;
      const prog = parseAcsl(src);
      const lintErrs = countLintErrors(lintAcsl(prog));
      const dae = lowerWithBuilder((b) => lowerAcslToDae(b, prog));
      const res = simulateAcsl(src, { tEnd: 6.0, method: "rk4" });
      const xSim = res.series["x"] ?? [];
      const vSim = res.series["v"] ?? [];
      const refX = res.times.map((t) => Math.cos(w * t));
      const errX = rmse(xSim, refX);
      const energy0 = 0.5 * (vSim[0]! ** 2 + (w * xSim[0]!) ** 2);
      const energyEnd = 0.5 * (vSim.at(-1)! ** 2 + (w * xSim.at(-1)!) ** 2);
      const energyDrift = relErr(energyEnd, energy0);

      const pass =
        lintErrs === 0 && dae.unknowns > 0 && dae.eqCount >= 5 && allFinite(xSim) && errX < 1e-5 && energyDrift < 1e-4;

      return {
        status: pass ? "PASS" : "FAIL",
        keyMetric: `RMSE(x)=${formatSci(errX)} dE=${formatSci(energyDrift)}`,
        notes: `lintErr=${lintErrs}, DAE=${dae.unknowns}/${dae.totalVars}x${dae.eqCount}, steps=${res.times.length}`,
        metrics: { rmseX: errX, energyDrift, daeVars: dae.totalVars, daeUnknowns: dae.unknowns, daeEqs: dae.eqCount },
      };
    }),

    await runCase("acsl", "acsl/van-der-pol-rk45", () => {
      const src = `
PROGRAM VAN_DER_POL
  INITIAL
    CONSTANT mu = 1.0
    CINTERVAL cint = 0.1
    MAXTERVAL maxt = 0.005
  END
  DYNAMIC
    DERIVATIVE
      ydot = mu * (1.0 - x**2) * y - x
      x = INTEG(y, 2.0)
      y = INTEG(ydot, 0.0)
    END
    TERMT(t .GE. 10.0)
  END
END
`;
      const rk4 = simulateAcsl(src, { tEnd: 10.0, method: "rk4", cinterval: 0.1, maxterval: 0.002 });
      const rk45 = simulateAcsl(src, {
        tEnd: 10.0,
        method: "rk45",
        cinterval: 0.1,
        maxterval: 0.05,
        rtol: 1e-8,
        atol: 1e-10,
      });
      const xRk4 = rk4.series["x"] ?? [];
      const xRk45 = rk45.series["x"] ?? [];
      const diffRmse = rmse(xRk4, xRk45);
      const peak = Math.max(...xRk45.slice(Math.floor(xRk45.length / 2)).map(Math.abs));
      const pass = allFinite(xRk45) && diffRmse < 1e-4 && peak > 1.9 && peak < 2.1;
      return {
        status: pass ? "PASS" : "FAIL",
        keyMetric: `RK4/RK45 RMSE=${formatSci(diffRmse)} peak=${peak.toFixed(4)}`,
        notes: `limit-cycle amplitude ~2.0, steps=${rk45.times.length}`,
        metrics: { diffRmse, peak },
      };
    }),
  ];
}

async function verifyAspen(): Promise<CaseResult[]> {
  return [
    await runCase("aspen", "aspen/flowsheet-dae-and-nrtl-flash", () => {
      const deckSrc = `TITLE 'METHANOL-WATER FLASH AND SEPARATION'
IN-UNITS MET
DEF-STREAMS CONV ALL

COMPONENTS
    METHANOL CH4O
    WATER    H2O

FLOWSHEET
    BLOCK FLASH1 IN=FEED OUT=VAP1 LIQ1
    BLOCK PUMP1 IN=LIQ1 OUT=PROD
    BLOCK COL1 IN=VAP1 OUT=DISTIL BOTT

PROPERTIES NRTL

STREAM FEED
    SUBSTREAM MIXED TEMP=65.0 PRES=1.5 MOLE-FLOW=100.0
    MOLE-FRAC METHANOL 0.5 / WATER 0.5

BLOCK FLASH1 FLASH2
    PARAM TEMP=75.0 PRES=1.2

BLOCK PUMP1 PUMP
    PARAM PRES=3.0

BLOCK COL1 RADFRAC
    PARAM NSTAGE=15
    FEED VAP1 8
    PRODUCTS DISTIL 1 V / BOTT 15 L
    COL-SPECS RR=2.5
`;
      const deck = parseAspen(deckSrc);
      const lintErrs = countLintErrors(lintAspen(deck));
      const dae = lowerAspenToDae(deck);

      const idealFlash = solveFlashRachfordRice({
        temperature: 75.0,
        pressure: 0.7,
        components: ["METHANOL", "WATER"],
        moleFractions: [0.5, 0.5],
        totalFlow: 100.0,
        propertyMethod: "IDEAL",
      });
      const nrtlFlash = solveFlashRachfordRice({
        temperature: 78.0,
        pressure: 0.9,
        components: ["ETHANOL", "WATER"],
        moleFractions: [0.4, 0.6],
        totalFlow: 100.0,
        propertyMethod: "NRTL",
      });

      const massBalErrIdeal = relErr(idealFlash.liquidFlow + idealFlash.vaporFlow, 100.0);
      const massBalErrNrtl = relErr(nrtlFlash.liquidFlow + nrtlFlash.vaporFlow, 100.0);
      const sumY = nrtlFlash.vaporFractions.reduce((a, b) => a + b, 0);
      const sumX = nrtlFlash.liquidFractions.reduce((a, b) => a + b, 0);

      const pass =
        lintErrs === 0 &&
        dae.varCount > 0 &&
        dae.varCount === dae.eqCount &&
        idealFlash.vaporFraction > 0 &&
        idealFlash.vaporFraction < 1 &&
        idealFlash.vaporFractions[0]! > idealFlash.liquidFractions[0]! &&
        nrtlFlash.vaporFraction > 0.1 &&
        nrtlFlash.vaporFraction < 0.9 &&
        massBalErrIdeal < 1e-6 &&
        massBalErrNrtl < 1e-6 &&
        relErr(sumY, 1.0) < 1e-6 &&
        relErr(sumX, 1.0) < 1e-6;

      return {
        status: pass ? "PASS" : "FAIL",
        keyMetric: `V_nrtl=${nrtlFlash.vaporFraction.toFixed(4)} massErr=${formatSci(massBalErrNrtl)}`,
        notes: `lintErr=${lintErrs}, DAE=${dae.varCount}x${dae.eqCount}, V_ideal=${idealFlash.vaporFraction.toFixed(3)}`,
        metrics: {
          vaporFracIdeal: idealFlash.vaporFraction,
          vaporFracNrtl: nrtlFlash.vaporFraction,
          massBalErrNrtl,
          daeVars: dae.varCount,
        },
      };
    }),
  ];
}

async function verifyAtp(): Promise<CaseResult[]> {
  return [
    await runCase("atp", "atp/rlc-surge-transient", () => {
      const atpText = `BEGIN NEW DATA CASE
C Series RLC Surge Transient Benchmark
  1.0E-5  0.01
/BRANCH
SRC     LOAD    10.0000 5.0000   2.0000
BLANK RECORD
/SWITCH
BLANK RECORD
/SOURCE
14 SRC     1000.00     60.00    0.00
BLANK RECORD
/OUTPUT
SRC LOAD
BLANK RECORD
`;
      const atpCase = parseAtp(atpText);
      const lintErrs = countLintErrors(lintAtpCase(atpCase));
      const dae = getDaeStats(lowerAtpToDae(atpCase));
      const res = simulateAtpCase(atpCase, { tolerance: 1e-3, maxSteps: 200 });
      const srcV = res.nodeVoltages.get("SRC") ?? [];
      const loadV = res.nodeVoltages.get("LOAD") ?? [];

      const pass =
        lintErrs === 0 &&
        dae.isSquareUnknowns &&
        res.converged &&
        res.stepCount === 200 &&
        res.residualMax < 1e-3 &&
        res.rmse < 1e-3 &&
        allFinite(srcV) &&
        allFinite(loadV) &&
        Math.abs(srcV[0]! - 1000.0) < 1e-4;

      return {
        status: pass ? "PASS" : "FAIL",
        keyMetric: `RMSE=${formatSci(res.rmse)} resMax=${formatSci(res.residualMax)}`,
        notes: `lintErr=${lintErrs}, DAE=${dae.unknowns}/${dae.totalVars}x${dae.eqCount}, steps=${res.stepCount}`,
        metrics: { rmse: res.rmse, residualMax: res.residualMax, steps: res.stepCount },
      };
    }),
  ];
}

async function verifyCea(): Promise<CaseResult[]> {
  return [
    await runCase("cea", "cea/ssme-rocket-equilibrium", () => {
      const src = `
problem case=SSME rocket equilibrium p,bar=200 o/f=6.0 supar=77.5
reactants
  fuel=H2(L) wt%=100 t(k)=20.27
  oxid=O2(L) wt%=100 t(k)=90.17
end
`;
      const deck = parseCeaDeck(src);
      const lintErrs = countLintErrors(lintCeaDeck(deck));
      const dae = getDaeStats(lowerCeaToDae(deck));
      const res = solveCeaDeck(deck);
      const r = res.rocket;
      if (!r) throw new Error("Missing rocket result from solveCeaDeck");

      const tc = r.chamber.state.temperatureK;
      const cStar = r.cStarMS;
      const ispVac = r.ispVacS;
      const tcErr = relErr(tc, 3600);
      const cStarErr = relErr(cStar, 2300);
      const ispErr = relErr(ispVac, 465);

      const pass =
        lintErrs === 0 &&
        dae.totalVars > 15 &&
        dae.eqCount > 15 &&
        tcErr < 0.03 &&
        cStarErr < 0.03 &&
        ispErr < 0.02 &&
        r.ispSlS > 300 &&
        r.ispSlS < r.ispVacS;

      return {
        status: pass ? "PASS" : "FAIL",
        keyMetric: `Tc=${tc.toFixed(1)}K Isp=${ispVac.toFixed(1)}s c*=${cStar.toFixed(1)}m/s`,
        notes: `lintErr=${lintErrs}, DAE=${dae.unknowns}/${dae.totalVars}x${dae.eqCount}, ispErr=${formatSci(ispErr)}`,
        metrics: { tc, cStar, ispVac, ispErr },
      };
    }),

    await runCase("cea", "cea/n2o4-mmh-mass-conservation", () => {
      const src = `
problem case=N2O4_MMH hp p,bar=10.0 o/f=1.65
reactants
  fuel=MMH wt%=100 t(k)=298.15
  oxid=N2O4 wt%=100 t(k)=298.15
end
`;
      const deck = parseCeaDeck(src);
      const res = solveCeaDeck(deck);
      const eq = res.equilibrium;
      if (!eq) throw new Error("Missing equilibrium result");

      let maxElemRelErr = 0;
      for (const [el, b0] of Object.entries(eq.elementMolesPerKg)) {
        let sum = 0;
        for (const [spName, nj] of Object.entries(eq.speciesMolesPerKg)) {
          const sp = lookupCeaSpecies(spName);
          sum += (sp?.formula[el] ?? 0) * nj;
        }
        maxElemRelErr = Math.max(maxElemRelErr, relErr(sum, b0));
      }

      const pass = eq.converged && eq.elementResidualMax < 1e-8 && maxElemRelErr < 1e-8;
      return {
        status: pass ? "PASS" : "FAIL",
        keyMetric: `T_eq=${eq.temperatureK.toFixed(1)}K elemErr=${formatSci(maxElemRelErr)}`,
        notes: `Gibbs converged=${eq.converged}, resMax=${formatSci(eq.elementResidualMax)}`,
        metrics: { temperatureK: eq.temperatureK, maxElemRelErr },
      };
    }),
  ];
}

async function verifyCsmp(): Promise<CaseResult[]> {
  return [
    await runCase("csmp", "csmp/reactor-kinetics-conservation", () => {
      const deck = `
TITLE CHEMICAL REACTOR CONSECUTIVE KINETICS
PARAM K1 = 0.8, K2 = 0.3
INCON CA0 = 1.0, CB0 = 0.0, CC0 = 0.0
DYNAMIC
SORT
  DCA = -K1 * CA
  DCB = K1 * CA - K2 * CB
  DCC = K2 * CB
  CA = INTGRL(CA0, DCA)
  CB = INTGRL(CB0, DCB)
  CC = INTGRL(CC0, DCC)
  TOTAL = CA + CB + CC
TERMINAL
  YIELD_C = CC / CA0
TIMER FINTIM = 10.0, DELT = 0.01, PRDEL = 0.2
METHOD RKSFX
PRINT CA, CB, CC, TOTAL
END
`;
      const prog = parseCsmpDeck(deck);
      const lintErrs = countLintErrors(lintCsmp(prog));
      const dae = lowerWithBuilder((b) => lowerCsmpToDae(b, prog));
      const res = simulateCsmp(prog);

      const k1 = 0.8;
      const k2 = 0.3;
      const exactCA = res.times.map((t) => Math.exp(-k1 * t));
      const exactCB = res.times.map((t) => (k1 / (k2 - k1)) * (Math.exp(-k1 * t) - Math.exp(-k2 * t)));
      const exactCC = res.times.map((_, i) => 1.0 - exactCA[i]! - exactCB[i]!);

      const errB = rmse(res.series["CB"] ?? [], exactCB);
      const errC = rmse(res.series["CC"] ?? [], exactCC);
      const maxMassErr = Math.max(...(res.series["TOTAL"] ?? []).map((tot) => Math.abs(tot - 1.0)));

      const pass = lintErrs === 0 && dae.isSquareUnknowns && errB < 1e-6 && errC < 1e-6 && maxMassErr < 1e-9;

      return {
        status: pass ? "PASS" : "FAIL",
        keyMetric: `RMSE(CB)=${formatSci(errB)} massErr=${formatSci(maxMassErr)}`,
        notes: `lintErr=${lintErrs}, DAE=${dae.unknowns}/${dae.totalVars}x${dae.eqCount}, yieldC=${(res.terminalValues["YIELD_C"] ?? 0).toFixed(4)}`,
        metrics: { rmseCB: errB, rmseCC: errC, maxMassErr },
      };
    }),
  ];
}

async function verifyDoe2(): Promise<CaseResult[]> {
  return [
    await runCase("doe2", "doe2/ashrae-steady-and-transient-rc", () => {
      const deck = `
INPUT LOADS UNITS = SI ..
"W-CON" = CONSTRUCTION TYPE = U-VALUE U-VALUE = 0.5 ..
"ZONE-A" = SPACE AREA = 100 HEIGHT = 3.0 LIGHTING-W/AREA = 10.0 AIR-CHANGES/HR = 0.5 ..
"W1" = EXTERIOR-WALL CONSTRUCTION = "W-CON" AREA = 120 ..
STOP ..
`;
      const doc = parseDoe2(deck);
      const lintErrs = countLintErrors(lintDoe2(doc));
      const dae = getDaeStats(lowerDoe2ToDae(doc));

      const steady = solveDoe2SteadyState(doc, {
        outdoorTempC: -10.0,
        zoneTempC: 20.0,
        solarIrradianceWPerM2: 0.0,
        includeInternalGains: false,
      });
      const sp = steady.spaces[0];
      if (!sp) throw new Error("No spaces returned by solveDoe2SteadyState");

      const volume = 300.0;
      const gTotal = 120.0 * 0.5 + ((0.5 * volume) / 3600.0) * AIR_DENSITY_SI * AIR_CP_SI;
      const expectedQ = gTotal * 30.0;
      const steadyErr = relErr(sp.netLoadW, expectedQ);

      const tOut = 5.0;
      const t0 = 22.0;
      const massMult = 3.0;
      const sim = simulateDoe2Thermal(doc, {
        durationHours: 24.0,
        timeStepSeconds: 300.0,
        outdoorMeanTempC: tOut,
        outdoorSwingTempC: 0.0,
        peakSolarIrradianceWPerM2: 0.0,
        initialZoneTempC: t0,
        thermalMassMultiplier: massMult,
        useWallMass: false,
        enableHvac: false,
      });

      const cZone = volume * AIR_DENSITY_SI * AIR_CP_SI * massMult;
      const tau = cZone / gTotal;
      const tEq = tOut + 1000.0 / gTotal;
      const actualTemps = sim.trajectory.map((s) => s.zoneTempsC["ZONE-A"]!);
      const expectedTemps = sim.trajectory.map((s) => tEq + (t0 - tEq) * Math.exp(-(s.timeHours * 3600.0) / tau));
      const transRmse = rmse(actualTemps, expectedTemps);

      const pass =
        lintErrs === 0 &&
        dae.totalVars >= 6 &&
        dae.eqCount >= 6 &&
        steadyErr < 1e-12 &&
        allFinite(actualTemps) &&
        transRmse < 1e-5;

      return {
        status: pass ? "PASS" : "FAIL",
        keyMetric: `Q_err=${formatSci(steadyErr)} T_rmse=${formatSci(transRmse)}C`,
        notes: `lintErr=${lintErrs}, DAE=${dae.unknowns}/${dae.totalVars}x${dae.eqCount}, steps=${sim.trajectory.length}`,
        metrics: { steadyErr, transRmse, daeVars: dae.totalVars },
      };
    }),
  ];
}

async function verifyDynamo(): Promise<CaseResult[]> {
  return [
    await runCase("dynamo", "dynamo/forrester-oscillation", () => {
      const src = `
NOTE FORRESTER INVENTORY WORKFORCE OSCILLATION
L INV.K=INV.J+(DT)*(PROD.JK-SHIP.JK)
N INV=300
L WF.K=WF.J+(DT)*(HIRE.JK)
N WF=100
R PROD.KL=WF.K
R SHIP.KL=DEMAND
R HIRE.KL=(DESINV-INV.K)/(TAUI*TAUW)-(WF.K-DEMAND)/TAUW
C DEMAND=120, DESINV=300, TAUI=2, TAUW=8
SPEC DT=0.05/LENGTH=40
RUN
`;
      const model = parseDynamo(src);
      const lintErrs = countLintErrors(lintDynamo(model));
      const dae = lowerWithBuilder((b) => lowerDynamoToDae(b, model));
      const sim = simulateDynamo(model, { integrator: "rk2" });

      const alpha = 1 / 16;
      const omega0 = 0.25;
      const wd = Math.sqrt(omega0 * omega0 - alpha * alpha);
      const exactInv = sim.times.map((t) => 300 + (-20 / wd) * Math.exp(-alpha * t) * Math.sin(wd * t));
      const invSim = sim.series["INV"] ?? [];
      const errRmse = rmse(invSim, exactInv);
      const maxErr = Math.max(...invSim.map((v, i) => relErr(v, exactInv[i]!)));

      const pass = lintErrs === 0 && dae.isSquareUnknowns && allFinite(invSim) && errRmse < 0.05 && maxErr < 1e-3;

      return {
        status: pass ? "PASS" : "FAIL",
        keyMetric: `RMSE=${formatSci(errRmse)} maxRel=${formatSci(maxErr)}`,
        notes: `lintErr=${lintErrs}, DAE=${dae.unknowns}/${dae.totalVars}x${dae.eqCount}, steps=${sim.times.length}`,
        metrics: { rmse: errRmse, maxRelErr: maxErr, daeVars: dae.totalVars },
      };
    }),
  ];
}

async function verifyEclipse(): Promise<CaseResult[]> {
  return [
    await runCase("eclipse", "eclipse/waterflood-tpfa-depletion", () => {
      const deckText = `RUNSPEC
TITLE
  Small Waterflood Reservoir Test
/
DIMENS
  4 4 2 /
FIELD
OIL
WATER
GRID
DX
  32*100.0 /
DY
  32*100.0 /
DZ
  32*20.0 /
PORO
  32*0.20 /
PERMX
  32*200.0 /
PERMY
  32*200.0 /
PERMZ
  32*40.0 /
PROPS
PVTW
  3500.0 1.0 3.0e-6 0.35 0.0 /
ROCK
  3500.0 4.0e-6 /
PVTO
  500.0  1.10 1.5 /
  3500.0 1.25 0.9 /
/
SOLUTION
PRESSURE
  32*3500.0 /
SWAT
  32*0.25 /
SOIL
  32*0.75 /
SCHEDULE
WELSPECS
  'P1' 'G1' 2 2 7000.0 'OIL' /
  'I1' 'G1' 1 1 7000.0 'WATER' /
/
COMPDAT
  'P1' 2 2 1 2 'OPEN' 2* 0.25 /
  'I1' 1 1 1 2 'OPEN' 2* 0.25 /
/
WCONPROD
  'P1' 'OPEN' 'BHP' 5* 2000.0 /
/
WCONINJE
  'I1' 'WATER' 'OPEN' 'RATE' 800.0 1* 4000.0 /
/
TSTEP
  30 30 30 /
END
`;
      const deck = parseEclipse(deckText);
      const lintErrs = countLintErrors(lintEclipse(deck));
      const dae = lowerEclipseToDae(deck);
      const res = solveReservoirDepletion(deck, { totalDays: 90.0, stepDays: 30.0 });

      const pass =
        lintErrs === 0 &&
        dae.varCount > 0 &&
        dae.varCount === dae.eqCount &&
        res.poreVolume > 0 &&
        res.stoiip > 0 &&
        res.stepsCount === 3 &&
        res.cumulativeOilProduced > 0 &&
        Number.isFinite(res.recoveryFactor);

      return {
        status: pass ? "PASS" : "FAIL",
        keyMetric: `STOIIP=${res.stoiip.toFixed(0)}bbl cumOil=${res.cumulativeOilProduced.toFixed(1)}`,
        notes: `lintErr=${lintErrs}, DAE=${dae.varCount}x${dae.eqCount}, RF=${(res.recoveryFactor * 100).toFixed(2)}%`,
        metrics: { poreVolume: res.poreVolume, stoiip: res.stoiip, cumOil: res.cumulativeOilProduced },
      };
    }),
  ];
}

async function verifyIntersect(): Promise<CaseResult[]> {
  return [
    await runCase("intersect", "intersect/ixf-ixpy-field-management", () => {
      const ixSource = `RUNSPEC
TITLE
  INTERSECT Waterflood Sector
/
DIMENS
  3 3 2 /
FIELD
OIL
WATER
GRID
DX
  18*100.0 /
DY
  18*100.0 /
DZ
  18*20.0 /
PORO
  18*0.20 /
PERMX
  18*180.0 /
PERMY
  18*180.0 /
PERMZ
  18*30.0 /
PROPS
PVTW
  3500.0 1.0 3.0e-6 0.35 0.0 /
PVDO
  500.0 1.15 1.2 /
  4000.0 1.25 0.9 /
SWOF
  0.20 0.0 1.0 0.0 /
  0.80 0.6 0.0 0.0 /
SOLUTION
EQUIL
  7000.0 3500.0 7500.0 0.0 6500.0 0.0 /
SCHEDULE
WELSPECS
  'P1' 'G1' 2 2 7000.0 'OIL' /
/
COMPDAT
  'P1' 2 2 1 2 'OPEN' 2* 0.25 /
/
WCONPROD
  'P1' 'OPEN' 'BHP' 5* 1800.0 /
/
TSTEP
  30 30 30 /
FIELD_MANAGEMENT {
  WELL_CONSTRAINT P1 { MIN_BHP = 2100.0 }
}
START_PYTHON
well = get_well("P1")
set_constraint(well, "MAX_OIL_RATE", 500.0)
END_PYTHON
`;
      const deck = parseIntersect(ixSource, "bench.ixf");
      const lintErrs = countLintErrors(lintIntersect(deck));
      const dae = lowerIntersectToDae(deck);
      const res = solveIntersectReservoir(deck, { totalDays: 90.0, stepDays: 30.0 });
      const pass =
        lintErrs === 0 &&
        dae.varCount > 0 &&
        res.stoiip > 0 &&
        res.cellPressures.length === 18 &&
        res.cumulativeOilProduced > 0;
      return {
        status: pass ? "PASS" : "FAIL",
        keyMetric: `STOIIP=${res.stoiip.toFixed(0)}bbl fmHits=${res.activeConstraintsTriggered.length}`,
        notes: `lintErr=${lintErrs}, DAE=${dae.varCount}x${dae.eqCount}, RF=${(res.recoveryFactor * 100).toFixed(2)}%`,
        metrics: { stoiip: res.stoiip, cumOil: res.cumulativeOilProduced },
      };
    }),
  ];
}

async function verifyTNavigator(): Promise<CaseResult[]> {
  return [
    await runCase("tnavigator", "tnavigator/lhs-uq-history-match", () => {
      const tnavSource = `RUNSPEC
TITLE
  tNavigator UQ Benchmark
/
DIMENS
  3 3 2 /
FIELD
OIL
WATER
GRID
DX
  18*100.0 /
DY
  18*100.0 /
DZ
  18*20.0 /
PORO
  18*0.22 /
PERMX
  18*160.0 /
PERMY
  18*160.0 /
PERMZ
  18*25.0 /
PROPS
PVDO
  500.0 1.15 1.2 /
  4000.0 1.25 0.9 /
SWOF
  0.20 0.0 1.0 0.0 /
  0.80 0.6 0.0 0.0 /
SOLUTION
EQUIL
  7000.0 3500.0 7500.0 0.0 6500.0 0.0 /
SCHEDULE
WELSPECS
  'P1' 'G1' 2 2 7000.0 'OIL' /
/
COMPDAT
  'P1' 2 2 1 2 'OPEN' 2* 0.25 /
/
WCONPROD
  'P1' 'OPEN' 'BHP' 5* 2000.0 /
/
TSTEP
  30 30 /
UNCERTAINTY
  PORO_MULT poro UNIFORM 0.85 1.15 /
  PERMX_MULT permX LOGNORMAL 0.5 2.0 1.0 0.25 /
/
HM_OBJECTIVE
  OBJ_P1 P1 WOPR 400.0 1.0 /
/
`;
      const deck = parseTNavigator(tnavSource, "bench.tnav");
      const lintErrs = countLintErrors(lintTNavigator(deck));
      const dae = lowerTNavigatorToDae(deck);
      const uq = runTNavigatorUncertaintyEnsemble(deck, { samples: 6, seed: 42, days: 60.0 });
      const pass =
        lintErrs === 0 && dae.varCount > 0 && uq.samples === 6 && uq.p50Oil > 0 && uq.meanCellPressures.length === 18;
      return {
        status: pass ? "PASS" : "FAIL",
        keyMetric: `P50=${uq.p50Oil.toFixed(1)}bbl bestRMSE=${uq.bestHmRmse.toFixed(2)}`,
        notes: `lintErr=${lintErrs}, DAE=${dae.varCount}x${dae.eqCount}, samples=${uq.samples}`,
        metrics: { p10Oil: uq.p10Oil, p50Oil: uq.p50Oil, p90Oil: uq.p90Oil },
      };
    }),
  ];
}

async function verifyCmg(): Promise<CaseResult[]> {
  return [
    await runCase("cmg", "cmg/stars-thermal-dualpor", () => {
      const cmgSource = `** CMG STARS Dual-Porosity Thermal Benchmark
*RESULTS *SIMULATOR *STARS
*INUNIT *FIELD
*GRID *CART 3 3 2
*DUALPOR
*DIFRAC *CON 10.0
*DI *CON 100.0
*DJ *CON 100.0
*DK *CON 20.0
*POR *CON 0.22
*PERMI *CON 150.0
*PERMJ *CON 150.0
*PERMK *CON 25.0
*TEMP *CON 180.0
*ROCKCP 35.0
*WELL 'PROD1'
*PRODUCER 'PROD1'
*PERF 'PROD1' 2 2 1 2
*OPERATE *BHP 1800.0
*DATE 2026 01 01
*DATE 2026 04 01
`;
      const deck = parseCmg(cmgSource, "stars.dat");
      const lintErrs = countLintErrors(lintCmg(deck));
      const dae = lowerCmgToDae(deck);
      const res = solveCmgReservoir(deck, { totalDays: 90.0, stepDays: 30.0 });
      const pass =
        lintErrs === 0 &&
        deck.mode === "STARS" &&
        dae.varCount > 0 &&
        res.stoiip > 0 &&
        (res.cellTemperatures?.length ?? 0) === 18 &&
        (res.cellMatrixPressures?.length ?? 0) === 18;
      return {
        status: pass ? "PASS" : "FAIL",
        keyMetric: `mode=${res.mode} STOIIP=${res.stoiip.toFixed(0)} T_end=${res.finalTemperature.toFixed(1)}`,
        notes: `lintErr=${lintErrs}, DAE=${dae.varCount}x${dae.eqCount}, RF=${(res.recoveryFactor * 100).toFixed(2)}%`,
        metrics: { stoiip: res.stoiip, cumOil: res.cumulativeOilProduced },
      };
    }),
  ];
}

async function verifyNexus(): Promise<CaseResult[]> {
  return [
    await runCase("nexus", "nexus/coupled-newton-network", () => {
      const nxSource = `TITLE Nexus Offshore Manifold Benchmark
ENGLISH
GRID 3 3 2
DX 100.0
DY 100.0
DZ 20.0
PORO 0.21
KX 180.0
KY 180.0
KZ 35.0
PINIT 3800.0
WELLSPEC P1
  2 2 1 0.25 0.0 15.0
  2 2 2 0.25 0.0 15.0
NODES
  WH_P1 WELLHEAD 0.0 0.0
  MANIFOLD MANIFOLD 0.0 0.0
  SEP SEPARATOR 0.0 300.0
CONNS
  LINE_1 WH_P1 MANIFOLD 0.5 1500.0
  TRUNK MANIFOLD SEP 0.8 4000.0
WELLHEAD
  P1 WH_P1
TIME 30 60 90
`;
      const deck = parseNexus(nxSource, "nexus.nx");
      const lintErrs = countLintErrors(lintNexus(deck));
      const dae = lowerNexusToDae(deck);
      const res = solveCoupledNexus(deck, { totalDays: 90.0, stepDays: 30.0 });
      const pass =
        lintErrs === 0 &&
        dae.varCount > 0 &&
        res.stoiip > 0 &&
        res.cellPressures.length === 18 &&
        res.maxNodalResidual < 1e-3 &&
        res.cumulativeOilProduced > 0;
      return {
        status: pass ? "PASS" : "FAIL",
        keyMetric: `cumOil=${res.cumulativeOilProduced.toFixed(1)}bbl newtonRes=${formatSci(res.maxNodalResidual)}`,
        notes: `lintErr=${lintErrs}, DAE=${dae.varCount}x${dae.eqCount}, avgIter=${res.avgNewtonIterations.toFixed(1)}`,
        metrics: { stoiip: res.stoiip, cumOil: res.cumulativeOilProduced, nodalRes: res.maxNodalResidual },
      };
    }),
  ];
}

async function verifyEsl(): Promise<CaseResult[]> {
  return [
    await runCase("esl", "esl/kepler-2body-orbit", () => {
      const mu = 3.986004418e14;
      const r0 = 7000e3;
      const v0 = Math.sqrt(mu / r0);
      const omega = Math.sqrt(mu / (r0 * r0 * r0));
      const period = (2.0 * Math.PI) / omega;
      const eps0 = 0.5 * v0 * v0 - mu / r0;

      const src = `
MODEL KeplerOrbit
  CONSTANT REAL: mu = 3.986004418e14;
  REAL: x, y, vx, vy, r, r3, eps;
INITIAL
  x = ${r0};
  y = 0.0;
  vx = 0.0;
  vy = ${v0};
DYNAMIC
  r = SQRT(x * x + y * y);
  r3 = r * r * r;
  eps = 0.5 * (vx * vx + vy * vy) - mu / r;
  x' = vx;
  y' = vy;
  vx' = -mu * x / r3;
  vy' = -mu * y / r3;
END MODEL KeplerOrbit
`;
      const prog = parseEsl(src);
      const lintErrs = countLintErrors(lintEsl(prog));
      const dae = lowerWithBuilder((b) => lowerEslToDae(b, prog));
      const res = simulateEsl(src, { tStart: 0.0, tEnd: period, dt: 2.0 });

      const xs = res.trajectories["x"] ?? [];
      const ys = res.trajectories["y"] ?? [];
      const vxs = res.trajectories["vx"] ?? [];
      const vys = res.trajectories["vy"] ?? [];
      let maxEnergyRel = 0;
      let maxRadiusRel = 0;
      for (let i = 0; i < res.times.length; i++) {
        const r = Math.hypot(xs[i]!, ys[i]!);
        const eps = 0.5 * (vxs[i]! ** 2 + vys[i]! ** 2) - mu / r;
        maxEnergyRel = Math.max(maxEnergyRel, relErr(eps, eps0));
        maxRadiusRel = Math.max(maxRadiusRel, relErr(r, r0));
      }

      const pass =
        lintErrs === 0 &&
        dae.unknowns >= 6 &&
        dae.eqCount >= 6 &&
        allFinite(xs) &&
        maxEnergyRel < 1e-6 &&
        maxRadiusRel < 1e-6;

      return {
        status: pass ? "PASS" : "FAIL",
        keyMetric: `dE/E=${formatSci(maxEnergyRel)} dR/R=${formatSci(maxRadiusRel)}`,
        notes: `lintErr=${lintErrs}, DAE=${dae.unknowns}/${dae.totalVars}x${dae.eqCount}, steps=${res.times.length}`,
        metrics: { maxEnergyRel, maxRadiusRel, daeVars: dae.totalVars },
      };
    }),
  ];
}

async function verifyGensys(): Promise<CaseResult[]> {
  return [
    await runCase("gensys", "gensys/manchester-benchmark-contact-and-dae", async () => {
      await initBltWasm();
      const fixturePath = path.resolve(REPO_ROOT, "languages/gensys/testsuite/ManchesterBenchmark.ins");
      const deckText = fs.readFileSync(fixturePath, "utf8");
      const model = parseGensysDeck(deckText, "ManchesterBenchmark");
      const lintErrs = countLintErrors(lintGensysModel(model));

      const en = evaluateEn14363({ lateralForceY: 18.5, verticalForceQ: 56.0, nominalAxleLoadQ0: 112.0 });
      const fastsim = solveFastsim({
        normalForce: 58000,
        longitudinalCreep: 0.002,
        lateralCreep: 0.003,
        spin: 0.04,
        ellipseSemiMajor: 0.006,
        ellipseSemiMinor: 0.005,
        shearModulus: 8.2e10,
        poissonRatio: 0.28,
        frictionCoeff: 0.38,
      });
      const polach = solvePolach({
        normalForce: 58000,
        longitudinalCreep: 0.002,
        lateralCreep: 0.003,
        wheelVelocity: 40.0,
        ellipseSemiMajor: 0.006,
        ellipseSemiMinor: 0.005,
        shearModulus: 8.2e10,
        poissonRatio: 0.28,
      });

      const dae = lowerGensysToDae(model);
      const daeStats = getDaeStats(dae);
      const carbodyZIdx = dae.lookupVariable("carbody.z");
      dae.setVarStartValue(carbodyZIdx, 0.03);
      const sim = simulateArena(dae, { startTime: 0, stopTime: 0.5, step: 0.002 });
      const zIdx = sim.states.indexOf("carbody.z");
      const finalZ = sim.y[sim.y.length - 1]?.[zIdx] ?? Number.NaN;

      const pass =
        lintErrs === 0 &&
        daeStats.totalVars === 88 &&
        daeStats.eqCount === 88 &&
        en.derailmentRiskPassed &&
        fastsim.fx > 0 &&
        polach.fx > 0 &&
        Number.isFinite(finalZ) &&
        finalZ < 0 &&
        finalZ > -1.0;

      return {
        status: pass ? "PASS" : "FAIL",
        keyMetric: `Fx=${fastsim.fx.toFixed(0)}N z_end=${finalZ.toFixed(4)}m`,
        notes: `lintErr=${lintErrs}, DAE=${daeStats.totalVars}x${daeStats.eqCount}, Y/Q=${en.yOverQ.toFixed(3)}`,
        metrics: { fastsimFx: fastsim.fx, polachFx: polach.fx, finalZ, daeVars: daeStats.totalVars },
      };
    }),
  ];
}

async function verifyGproms(): Promise<CaseResult[]> {
  return [
    await runCase("gproms", "gproms/axial-dispersion-pfr", () => {
      const src = `
DECLARE
  TYPE
    Concentration = 1.0 : 0.0 : 100.0 UNIT = "mol/L"
  END
END

MODEL AxialDispersionPFR
  PARAMETER
    v    AS REAL DEFAULT 0.5
    D_ax AS REAL DEFAULT 0.01
    k    AS REAL DEFAULT 0.4
    C_in AS REAL DEFAULT 10.0

  DISTRIBUTION_DOMAIN
    Axial AS [ 0.0 : 1.0 ] N = 11

  VARIABLE
    C AS DISTRIBUTION(Axial) OF Concentration

  BOUNDARY
    C(0.0) = C_in ;

  EQUATION
    $C = -v * PARTIAL(C, Axial) + D_ax * PARTIAL(PARTIAL(C, Axial), Axial) - k * C ;
END

PROCESS PfrSimulation
  UNIT
    T101 AS AxialDispersionPFR
  SET
    T101.v := 0.5 ;
    T101.D_ax := 0.01 ;
    T101.k := 0.4 ;
    T101.C_in := 10.0 ;
  INITIAL
    T101.C := 0.0 ;
  SOLUTIONPARAMETERS
    ReportingInterval := 0.05 ;
    TotalTime := 8.0 ;
END
`;
      const doc = parseGproms(src);
      const lintErrs = countLintErrors(lintGproms(doc));
      const dae = lowerGpromsToDae(doc);
      const sim = solveGpromsProcess(doc, { duration: 8.0, timeStep: 0.005 });
      const profile = sim.finalSpatialProfiles["C"] ?? [];
      let monotonic = profile.length === 11;
      for (let i = 1; i < profile.length; i++) {
        if (profile[i]! >= profile[i - 1]!) monotonic = false;
      }
      const outletC = sim.finalStates["C"] ?? Number.NaN;

      const pass =
        lintErrs === 0 &&
        dae.varCount >= 10 &&
        dae.varCount === dae.eqCount &&
        allFinite(profile) &&
        Math.abs((profile[0] ?? 0) - 10.0) < 1e-6 &&
        monotonic &&
        outletC > 4.0 &&
        outletC < 5.0;

      return {
        status: pass ? "PASS" : "FAIL",
        keyMetric: `C_out=${outletC.toFixed(4)}mol/L mono=${monotonic}`,
        notes: `lintErr=${lintErrs}, DAE=${dae.varCount}x${dae.eqCount}, grid=${profile.length}`,
        metrics: { outletC, monotonic, daeVars: dae.varCount },
      };
    }),
  ];
}

async function verifyGpss(): Promise<CaseResult[]> {
  return [
    await runCase("gpss", "gpss/barbershop-mm1-and-mm3", () => {
      const mm1Deck = `
* MODEL: GordonBarbershopMM1
      RMULT    1961
      GENERATE 10,FN$EXPON
      QUEUE    LINE
      SEIZE    JOE
      DEPART   LINE
      ADVANCE  7,FN$EXPON
      RELEASE  JOE
      TERMINATE 1
      START    40000
      END
`;
      const model1 = parseGpss(mm1Deck);
      const lintErrs = countLintErrors(lintGpss(model1));
      const dae = lowerWithBuilder((b) => lowerGpssToDae(b, model1));
      const sim1 = simulateGpss(model1, { seed: 1961, terminationCount: 40000, warmupTime: 2000 });
      const exact1 = computeMM1(1 / 10, 1 / 7);
      const utilErr1 = relErr(sim1.facilities["JOE"]!.utilization, exact1.utilization);
      const littlesErr1 = relErr(sim1.meanSystemCount, sim1.throughput * sim1.meanSystemTime);

      const mm3Deck = `
* MODEL: GordonBarbershopMM3
BARBERS STORAGE 3
      RMULT    2025
      GENERATE 4,FN$EXPON
      QUEUE    WAITROOM
      ENTER    BARBERS,1
      DEPART   WAITROOM
      ADVANCE  9,FN$EXPON
      LEAVE    BARBERS,1
      TERMINATE 1
      START    40000
      END
`;
      const sim3 = simulateGpss(parseGpss(mm3Deck), { seed: 2025, terminationCount: 40000, warmupTime: 2000 });
      const exact3 = computeErlangC(1 / 4, 1 / 9, 3);
      const utilErr3 = relErr(sim3.storages["BARBERS"]!.utilization, exact3.utilization);

      const pass = lintErrs === 0 && dae.isSquareUnknowns && utilErr1 < 0.03 && littlesErr1 < 0.02 && utilErr3 < 0.03;

      return {
        status: pass ? "PASS" : "FAIL",
        keyMetric: `rho1Err=${formatSci(utilErr1)} rho3Err=${formatSci(utilErr3)}`,
        notes: `lintErr=${lintErrs}, DAE=${dae.unknowns}/${dae.totalVars}x${dae.eqCount}, Little=${formatSci(littlesErr1)}`,
        metrics: { utilErr1, littlesErr1, utilErr3 },
      };
    }),
  ];
}

async function verifyGtsuite(): Promise<CaseResult[]> {
  return [
    await runCase("gtsuite", "gtsuite/turbo-si-engine-transient", () => {
      const modelText = `MODEL: GateValidationEngine
SPEED: 3000.0
LAMBDA: 1.0

COMPONENTS:
  INLET = environment_inlet (P = 101325, T = 298.15)
  COMP = turbo_compressor (PR = 2.0, EFF = 0.76, MASS_FLOW = 0.14)
  PLENUM = plenum (VOL = 0.0035, P = 175000, T = 315)
  CYL1 = cylinder (BORE = 0.0825, STROKE = 0.0928, ROD = 0.144, CR = 10.0, ANCHOR = 15, DURATION = 45)
  EXH = exhaust_runner (D = 0.040, L = 0.40)
  TURB = turbo_turbine (ER = 1.9, EFF = 0.72)
  OUTLET = environment_outlet (P = 101325, T = 298.15)

CONNECTIONS:
  INLET.out -> COMP.in
  COMP.out -> PLENUM.in
  PLENUM.port1 -> CYL1.intake
  CYL1.exhaust -> EXH.in
  EXH.out -> TURB.in
  TURB.out -> OUTLET.in
`;
      const model = parseGtmModel(modelText);
      const lintErrs = countLintErrors(lintGtModel(model));
      const dae = lowerWithBuilder((b) => lowerGtSuiteToDae(b, model));
      const sim = simulateGtSuiteTransient(model, {
        durationSeconds: 0.05,
        timeStepSeconds: 0.0002,
        engineSpeedRpm: 3000,
      });
      const s = sim.summary;

      const pass =
        lintErrs === 0 &&
        dae.isSquareTotal &&
        sim.trajectories.length > 50 &&
        Number.isFinite(s.meanTorqueNm) &&
        s.meanTorqueNm > 0 &&
        s.meanPowerKw > 0 &&
        s.maxCylinderPressureBar > 10 &&
        s.thermalEfficiency > 0.1 &&
        s.thermalEfficiency < 0.65;

      return {
        status: pass ? "PASS" : "FAIL",
        keyMetric: `T=${s.meanTorqueNm.toFixed(1)}Nm Pmax=${s.maxCylinderPressureBar.toFixed(1)}bar`,
        notes: `lintErr=${lintErrs}, DAE=${dae.totalVars}x${dae.eqCount}, BSFC=${s.meanBsfcGPerKwh.toFixed(1)}g/kWh`,
        metrics: { meanTorqueNm: s.meanTorqueNm, maxPBar: s.maxCylinderPressureBar, bsfc: s.meanBsfcGPerKwh },
      };
    }),
  ];
}

async function verifyHec1(): Promise<CaseResult[]> {
  return [
    await runCase("hec1", "hec1/two-subbasin-muskingum-watershed", () => {
      const deckText = [
        "ID FULL BENCHMARK WATERSHED",
        "IT 15 01JUN90 0000 300",
        "KK SUB1",
        "BA 5.0",
        "PI 0.2 0.6 1.2 1.5 0.8 0.3",
        "LS 0.4 80 0",
        "UC 1.5 1.2",
        "KK RCH1",
        "RM 4 1.0 0.2",
        "KK SUB2",
        "BA 3.0",
        "PI 0.2 0.6 1.2 1.5 0.8 0.3",
        "LS 0.4 80 0",
        "UD 1.0",
        "KK OUTLET",
        "HC 2",
        "ZZ",
      ].join("\n");
      const deck = parseHec1Deck(deckText);
      const lintErrs = countLintErrors(lintHec1Deck(deck));
      const dae = lowerWithBuilder((b) => lowerHec1ToDae(b, deck));
      const sim = simulateHec1Deck(deck);

      const coeffs = computeMuskingumCoefficients(2.0, 0.2, 0.5, 2);
      const sub1 = sim.stations.get("SUB1")!;
      const rch1 = sim.stations.get("RCH1")!;
      const sub2 = sim.stations.get("SUB2")!;
      const outlet = sim.stations.get("OUTLET")!;

      const reachVolErr = relErr(rch1.totalVolume, sub1.totalVolume);
      const combineVolErr = relErr(outlet.totalVolume, rch1.totalVolume + sub2.totalVolume);
      const coeffErr = relErr(coeffs.c0 + coeffs.c1 + coeffs.c2, 1.0);

      const pass =
        lintErrs === 0 &&
        dae.isSquareUnknowns &&
        rch1.peakFlow < sub1.peakFlow &&
        reachVolErr < 1e-4 &&
        combineVolErr < 1e-10 &&
        coeffErr < 1e-12;

      return {
        status: pass ? "PASS" : "FAIL",
        keyMetric: `Qpeak=${outlet.peakFlow.toFixed(1)}cfs volErr=${formatSci(combineVolErr)}`,
        notes: `lintErr=${lintErrs}, DAE=${dae.unknowns}/${dae.totalVars}x${dae.eqCount}, reachAtten=${((1 - rch1.peakFlow / sub1.peakFlow) * 100).toFixed(1)}%`,
        metrics: { outletPeakFlow: outlet.peakFlow, reachVolErr, combineVolErr },
      };
    }),
  ];
}

async function verifyHec2(): Promise<CaseResult[]> {
  return [
    await runCase("hec2", "hec2/rectangular-channel-manning-and-profile", () => {
      const b = 10.0;
      const q = 40.0;
      const n = 0.02;
      const s0 = 0.001;
      const invert = 100.0;
      const rectXs: Hec2CrossSection = {
        secno: 100,
        numst: 4,
        stchl: 0,
        stchr: b,
        xlobl: 0,
        xlobr: 0,
        xlch: 0,
        pxsecr: 0,
        pxsece: 0,
        manning: { left: n, right: n, channel: n },
        contractionCoef: 0.1,
        expansionCoef: 0.3,
        grPoints: [
          { elevation: invert + 20, station: 0 },
          { elevation: invert, station: 0 },
          { elevation: invert, station: b },
          { elevation: invert + 20, station: b },
        ],
        line: 1,
      };
      const ycExact = Math.cbrt((q / b) ** 2 / GRAVITY_SI);
      const ycErr = relErr(computeCriticalWsel(rectXs, q, "SI") - invert, ycExact);
      const ynComputed = computeNormalWsel(rectXs, q, s0, "SI") - invert;
      const area = b * ynComputed;
      const perim = b + 2 * ynComputed;
      const qCheck = (MANNING_PHI_SI / n) * area * Math.pow(area / perim, 2 / 3) * Math.sqrt(s0);
      const manningErr = relErr(qCheck, q);

      const m1Lines: string[] = [
        "T1  M1 SUBCRITICAL BACKWATER BENCHMARK (SI)",
        `J1,0,0,0,0,${0.0005},1,0,${30.0},${100.0 + 4.0}`,
        `NC,${0.02},${0.02},${0.02},0.1,0.3`,
      ];
      for (let i = 0; i < 6; i++) {
        const x = i * 400.0;
        const bed = 100.0 + 0.0005 * x;
        const reach = i === 0 ? 0 : 400.0;
        m1Lines.push(`X1,${x},4,0,${10.0},${reach},${reach},${reach}`);
        m1Lines.push(
          `GR,${(bed + 15).toFixed(4)},0,${bed.toFixed(4)},0,${bed.toFixed(4)},${10.0},${(bed + 15).toFixed(4)},${10.0}`,
        );
      }
      m1Lines.push("EJ");
      const deck = parseHec2Deck(m1Lines.join("\n"));
      const lintErrs = countLintErrors(lintHec2Deck(deck));
      const dae = getDaeStats(lowerHec2ToDae(deck));
      const prof = solveHec2Profile(deck);
      const wsels = prof.stations.map((s) => s.wsel);

      const pass =
        lintErrs === 0 &&
        dae.isSquareUnknowns &&
        ycErr < 1e-8 &&
        manningErr < 1e-8 &&
        prof.allConverged &&
        prof.maxEnergyResidual < 1e-6 &&
        allFinite(wsels) &&
        prof.stations.length === 6;

      return {
        status: pass ? "PASS" : "FAIL",
        keyMetric: `ycErr=${formatSci(ycErr)} qErr=${formatSci(manningErr)}`,
        notes: `lintErr=${lintErrs}, DAE=${dae.unknowns}/${dae.totalVars}x${dae.eqCount}, WSEL=[${wsels.map((w) => w.toFixed(3)).join(", ")}]`,
        metrics: { ycErr, manningErr, daeVars: dae.totalVars },
      };
    }),
  ];
}

async function verifyLandgem(): Promise<CaseResult[]> {
  return [
    await runCase("landgem", "landgem/first-order-lfg-kinetics", () => {
      const deck = `
SITE "SingleCohortTest"
  OPEN 2020
  CLOSE 2030
  L0 100.0
  K 0.05
  METHANE_PERCENT 50.0

WASTE_ACCEPTANCE
  2020 100000
`;
      const model = parseLandgem(deck);
      const lintErrs = countLintErrors(lintLandgem(model));
      const dae = lowerLandgemToDae(model);
      const summary = solveBiogas(model);

      const yr2020 = summary.annualLfg.find((r) => r.year === 2020);
      const yr2030 = summary.annualLfg.find((r) => r.year === 2030);
      if (!yr2020 || !yr2030) throw new Error("Missing annual LFG rows for 2020/2030");

      const err2020 = relErr(yr2020.methaneM3PerYear, 1_000_000);
      const err2030 = relErr(yr2030.methaneM3PerYear, 1_000_000 * Math.exp(-0.5));

      const pass =
        lintErrs === 0 &&
        dae.varCount > 0 &&
        dae.varCount === dae.eqCount &&
        summary.peakMethaneYear === 2020 &&
        err2020 < 1e-5 &&
        err2030 < 1e-4;

      return {
        status: pass ? "PASS" : "FAIL",
        keyMetric: `CH4(2030)err=${formatSci(err2030)}`,
        notes: `lintErr=${lintErrs}, DAE=${dae.varCount}x${dae.eqCount}, peak=${yr2020.methaneM3PerYear.toFixed(0)}m3/yr`,
        metrics: { err2020, err2030, daeVars: dae.varCount },
      };
    }),
  ];
}

async function verifyMcnp(): Promise<CaseResult[]> {
  return [
    await runCase("mcnp", "mcnp/godiva-criticality-and-beer-lambert", () => {
      const godivaSrc = `Godiva Bare HEU Criticality Benchmark (LANL HEU-MET-FAST-001)
1 1 -18.74 -1 IMP:N=1
2 0         1 IMP:N=0

1 SO 8.741

MODE N
M1 92235.80c -0.9371 92238.80c -0.0629
KCODE 2000 1.0 15 65
KSRC 0.0 0.0 0.0
F4:N 1
`;
      const godiva = parseMcnpDeck(godivaSrc);
      const lintErrs = countLintErrors(lintMcnpDeck(godiva));
      const dae = lowerMcnpToDae(godiva);
      const crit = solveMcnpCriticality(godiva, { seed: 42, groups: 1 });
      const kErr = relErr(crit.kEff, 1.0);

      const slabSrc = `Beer-Lambert Thermal B-10 Absorber Slab
1 1 -0.0025 -1 IMP:N=1
2 0          1 IMP:N=0

1 RPP 0.0 2.0 -50.0 50.0 -50.0 50.0

MODE N
M1 5010.80c 1.0
SDEF POS=0.001 0.0 0.0 VEC=1.0 0.0 0.0 DIR=1 ERG=2.53e-8 PAR=N
F1:N 1
NPS 50000
`;
      const slab = parseMcnpDeck(slabSrc);
      const xs = computeMaterialCrossSections(slab.materials.get(1)!, -0.0025, "thermal");
      const expectedTx = Math.exp(-xs.sigmaT * (2.0 - 0.001));
      const fixed = solveMcnpFixedSource(slab, { seed: 2025, spectrum: "thermal", nps: 50000 });
      const simTx = fixed.tallies.get(1)?.uncollidedMean ?? fixed.transmittedFraction;
      const txErr = relErr(simTx, expectedTx);

      const pass =
        lintErrs === 0 &&
        dae.varCount > 0 &&
        dae.varCount === dae.eqCount &&
        kErr <= 0.03 &&
        crit.kEffStdErr < 0.02 &&
        txErr <= 0.03;

      return {
        status: pass ? "PASS" : "FAIL",
        keyMetric: `keff=${crit.kEff.toFixed(4)} txErr=${formatSci(txErr)}`,
        notes: `lintErr=${lintErrs}, DAE=${dae.varCount}x${dae.eqCount}, sigma=${crit.kEffStdErr.toFixed(4)}`,
        metrics: { kEff: crit.kEff, kErr, txErr },
      };
    }),
  ];
}

async function verifyMelcor(): Promise<CaseResult[]> {
  return [
    await runCase("melcor", "melcor/two-volume-blowdown-and-oxidation", () => {
      const p1 = 4.0e6;
      const v1 = 10.0;
      const p2 = 1.0e6;
      const v2 = 30.0;
      const pEq = (p1 * v1 + p2 * v2) / (v1 + v2);

      const blowdown = parseMelcor(`MELGEN_INPUT
TITLE 'Two-Volume Blowdown Benchmark'
EXEC_INPUT
  EXEC_TSTART 0.0
  EXEC_TEND 15.0
  EXEC_DT 0.005 0.01 1.0e-5
CVH_INPUT
  CV_ID 'HighP' 100 NORMAL
  CV_THR ${p1} 550.0
  CV_PAS ${v1}
  CV_ID 'LowP' 200 NORMAL
  CV_THR ${p2} 350.0
  CV_PAS ${v2}
FL_INPUT
  FL_ID 'Orifice' 10
  FL_FT 100 200
  FL_GEO 0.04 1.0 1.0
  FL_USL 1.0 1.0
END
`);
      const lintErrs = countLintErrors(lintMelcor(blowdown));
      const dae = lowerMelcorToDae(blowdown);
      const res = solveMelcorTransient(blowdown, { dt: 0.005 });
      const p1Final = res.finalState.cv[100]?.pressurePa ?? 0;
      const p2Final = res.finalState.cv[200]?.pressurePa ?? 0;
      const pErr = Math.max(relErr(p1Final, pEq), relErr(p2Final, pEq));

      const oxDeck = parseMelcor(`MELCOR_INPUT
TITLE 'Isothermal Zircaloy Oxidation'
EXEC_INPUT
  EXEC_TSTART 0.0
  EXEC_TEND 300.0
  EXEC_DT 0.5 1.0 1.0e-4
COR_INPUT
  COR_RP 1 1 3.0e9
  COR_ZDF 80000.0 350.0 1600.0 4500.0 22000.0
  COR_PWR 0.0 3.0e9
  COR_OX ON CATHCART_PAWEL 4500.0 22000.0
END
`);
      const oxRes = solveMelcorTransient(oxDeck, { dt: 0.5, isothermalCore: true, oxidationHeating: false });
      const oxRef = analyticalIsothermalOxidation(1600.0, 4500.0, 300.0, "CATHCART_PAWEL", 22000.0);
      const h2Err = relErr(oxRes.finalState.h2GeneratedKg, oxRef.h2GeneratedKg);

      const pass =
        lintErrs === 0 &&
        dae.varCount > 0 &&
        dae.varCount === dae.eqCount &&
        res.massConservationRelErr < 1e-12 &&
        res.energyConservationRelErr < 1e-12 &&
        pErr < 1e-3 &&
        h2Err < 1e-10;

      return {
        status: pass ? "PASS" : "FAIL",
        keyMetric: `pEqErr=${formatSci(pErr)} H2err=${formatSci(h2Err)}`,
        notes: `lintErr=${lintErrs}, DAE=${dae.varCount}x${dae.eqCount}, massErr=${formatSci(res.massConservationRelErr)}`,
        metrics: { pErr, h2Err, massErr: res.massConservationRelErr, energyErr: res.energyConservationRelErr },
      };
    }),
  ];
}

async function verifyOlga(): Promise<CaseResult[]> {
  return [
    await runCase("olga", "olga/drift-flux-and-subsea-network", () => {
      const sampleOpi = `<?xml version="1.0" encoding="utf-8"?>
<Model Title="Deepwater Flowline Riser" Author="FlowAssuranceTeam">
  <Integration StartTime="0" EndTime="3600" MinDt="0.001" MaxDt="0.5" />
  <Flowpath Name="PRODUCTION_LOOP">
    <Pipe Label="SEABED_TIEBACK" Length="3500" Diameter="0.254" Elevation="-1200" Roughness="4.5e-5" Discretization="10" />
    <Pipe Label="CATENARY_RISER" Length="1400" Diameter="0.254" Elevation="1220" Roughness="4.5e-5" Discretization="8" />
    <Valve Name="TOPSIDE_CHOKE" AbsolutePosition="4850" Diameter="0.15" Opening="0.85" Cd="0.82" />
    <Source Name="WELL_A" Position="0" TotalMassRate="45.0" GasMassFraction="0.22" WaterCut="0.08" Temperature="75C" Pressure="180bar" />
  </Flowpath>
  <Node Name="WELLHEAD_MANIFOLD" Type="TERMINAL" Flowpath="PRODUCTION_LOOP" BoundaryPosition="0.0" MassRate="45.0" Temperature="75C" Pressure="180bar" />
  <Node Name="TOPSIDE_SEPARATOR" Type="PRESSURE" Flowpath="PRODUCTION_LOOP" BoundaryPosition="1.0" Pressure="32bar" Temperature="25C" />
</Model>`;
      const opiModel = parseOpi(sampleOpi);
      const lintErrs = countLintErrors(lintOlgaModel(opiModel));
      const builder = new DAEBuilder();
      const lowerRes = lowerFlowpathToDae(builder, opiModel, opiModel.flowpaths[0]!);
      const driftSim = simulateDriftFlux(opiModel, { durationSeconds: 60, timeStepSeconds: 1.0 });

      const networkModel: OlgaModel = {
        title: "CoupledSubseaGatheringNetwork",
        caseName: "CoupledSubseaGatheringNetwork",
        startTime: 0,
        endTime: 50,
        minDt: 0.01,
        maxDt: 1.0,
        tableFile: "fluid.tab",
        flowpaths: [
          {
            name: "WELL_1_TIEBACK",
            pipes: [
              { label: "W1_P1", diameter: 0.2, length: 1500.0, elevation: -30.0, roughness: 4.5e-5, discretization: 5 },
            ],
            sources: [
              {
                name: "W1_SOURCE",
                position: 0,
                totalMassRate: 30.0,
                gasMassFraction: 0.25,
                waterCut: 0.05,
                temperature: 345.15,
              },
            ],
            valves: [],
            controllers: [],
            pigs: [],
          },
          {
            name: "WELL_2_TIEBACK",
            pipes: [
              { label: "W2_P1", diameter: 0.2, length: 1200.0, elevation: -20.0, roughness: 4.5e-5, discretization: 5 },
            ],
            sources: [
              {
                name: "W2_SOURCE",
                position: 0,
                totalMassRate: 25.0,
                gasMassFraction: 0.2,
                waterCut: 0.08,
                temperature: 340.15,
              },
            ],
            valves: [],
            controllers: [],
            pigs: [],
          },
          {
            name: "GATHERING_RISER",
            pipes: [
              {
                label: "RISER_PIPE",
                diameter: 0.3,
                length: 800.0,
                elevation: 500.0,
                roughness: 4.5e-5,
                discretization: 6,
              },
            ],
            sources: [],
            valves: [{ name: "TOPSIDE_CHOKE", position: 800.0, diameter: 0.3, opening: 0.85, cd: 0.84 }],
            controllers: [],
            pigs: [],
          },
        ],
        nodes: [
          { name: "SUBSEA_MANIFOLD", flowpath: "WELL_1_TIEBACK", type: "INTERNAL", boundaryPosition: 1.0 },
          { name: "SUBSEA_MANIFOLD", flowpath: "WELL_2_TIEBACK", type: "INTERNAL", boundaryPosition: 1.0 },
          { name: "SUBSEA_MANIFOLD", flowpath: "GATHERING_RISER", type: "INTERNAL", boundaryPosition: 0.0 },
          {
            name: "PLATFORM_HOST",
            flowpath: "GATHERING_RISER",
            type: "PRESSURE",
            boundaryPosition: 1.0,
            pressure: 25.0e5,
            temperature: 285.15,
          },
        ],
      };
      const netSim = simulateNetworkTransient(networkModel, {
        durationSeconds: 40,
        timeStepSeconds: 1.0,
        pvtModel: "BLACK_OIL",
        junctionVolumeM3: 6.0,
        events: [{ timeSeconds: 20.0, action: "TRIP_WELL", flowpath: "WELL_1_TIEBACK" }],
      });
      const pTrend = netSim.junctionPressures["SUBSEA_MANIFOLD"] ?? [];
      const pBefore = pTrend[10] ?? 0;
      const pAfter = pTrend[35] ?? 0;

      const pass =
        lintErrs === 0 &&
        lowerRes.cellCount === 18 &&
        lowerRes.varIndices.length >= 72 &&
        driftSim.times.length > 0 &&
        Number.isFinite(driftSim.trends.peakLiquidSurgeVolume) &&
        pBefore > 25.0e5 &&
        pAfter < pBefore &&
        netSim.totalProductionRateKgS[35]! < netSim.totalProductionRateKgS[10]!;

      return {
        status: pass ? "PASS" : "FAIL",
        keyMetric: `P_man: ${(pBefore / 1e5).toFixed(1)}->${(pAfter / 1e5).toFixed(1)}bar`,
        notes: `lintErr=${lintErrs}, cells=${lowerRes.cellCount}, vars=${lowerRes.varIndices.length}`,
        metrics: { pBeforeBar: pBefore / 1e5, pAfterBar: pAfter / 1e5, surgeM3: driftSim.trends.peakLiquidSurgeVolume },
      };
    }),
  ];
}

async function verifyPowerFactory(): Promise<CaseResult[]> {
  return [
    await runCase("powerfactory", "powerfactory/3bus-dc-ac-opf-and-qdsl", () => {
      const xml = `<?xml version="1.0" encoding="UTF-8"?>
<PowerFactory version="2024">
  <DataObject class="ElmTerm" loc_name="Bus_1"><uknom>110.0</uknom><fnom>50.0</fnom></DataObject>
  <DataObject class="ElmTerm" loc_name="Bus_2"><uknom>110.0</uknom><fnom>50.0</fnom></DataObject>
  <DataObject class="ElmTerm" loc_name="Bus_3"><uknom>110.0</uknom><fnom>50.0</fnom></DataObject>
  <DataObject class="ElmLne" loc_name="Line_1_2"><bus1>Bus_1</bus1><bus2>Bus_2</bus2><dline>20.0</dline><r1>2.42</r1><x1>7.26</x1><b1>15.0</b1></DataObject>
  <DataObject class="ElmLne" loc_name="Line_2_3"><bus1>Bus_2</bus1><bus2>Bus_3</bus2><dline>15.0</dline><r1>1.81</r1><x1>5.44</x1><b1>12.0</b1></DataObject>
  <DataObject class="ElmLne" loc_name="Line_1_3"><bus1>Bus_1</bus1><bus2>Bus_3</bus2><dline>25.0</dline><r1>3.02</r1><x1>9.07</x1><b1>18.0</b1></DataObject>
  <DataObject class="ElmSym" loc_name="Gen_1"><bus1>Bus_1</bus1><pgini>70.0</pgini><qgini>15.0</qgini><usetp>1.02</usetp></DataObject>
  <DataObject class="ElmSym" loc_name="Gen_3"><bus1>Bus_3</bus1><pgini>30.0</pgini><qgini>10.0</qgini><usetp>1.00</usetp></DataObject>
  <DataObject class="ElmLod" loc_name="Load_2"><bus1>Bus_2</bus1><plini>80.0</plini><qlini>25.0</qlini></DataObject>
</PowerFactory>`;
      const model = parsePowerFactoryText(xml, "ThreeBusGrid");
      const lintErrs = countLintErrors(lintPowerFactoryModel(model));
      const dae = lowerPowerFactoryToDae(model);

      const dcSol = solvePowerFactoryOpf(model, {
        formulation: "dc",
        generatorCosts: new Map([
          ["1_Gen_1", { c0: 50, c1: 20.0, c2: 0.02 }],
          ["3_Gen_3", { c0: 80, c1: 50.0, c2: 0.05 }],
        ]),
        enforceThermalLimits: true,
      });
      const acSol = solvePowerFactoryOpf(model, { formulation: "ac", enforceThermalLimits: true });
      const qdsl = solvePowerFactoryQdsl(model, { durationHours: 24.0, timeStepHours: 2.0 });

      const g1 = dcSol.generators.find((g) => g.busNumber === 1)!;
      const g3 = dcSol.generators.find((g) => g.busNumber === 3)!;
      const dcBalanceErr = Math.abs(dcSol.generators.reduce((s, g) => s + g.pgMw, 0) - 80.0);

      const pass =
        lintErrs === 0 &&
        dae.varCount >= 15 &&
        dcSol.status === "OPTIMAL" &&
        acSol.status === "OPTIMAL" &&
        g1.pgMw > g3.pgMw &&
        dcBalanceErr < 1e-4 &&
        acSol.buses.every((b) => b.vm >= 0.9 && b.vm <= 1.1) &&
        qdsl.steps.length === 12 &&
        qdsl.totalEnergySuppliedMwh > 0;

      return {
        status: pass ? "PASS" : "FAIL",
        keyMetric: `DC=${dcSol.objectiveValue.toFixed(0)}$/h AC=${acSol.objectiveValue.toFixed(0)}$/h`,
        notes: `lintErr=${lintErrs}, DAE=${dae.varCount}x${dae.eqCount}, QDSL=${qdsl.totalEnergySuppliedMwh.toFixed(0)}MWh`,
        metrics: { dcCost: dcSol.objectiveValue, acCost: acSol.objectiveValue, dcBalanceErr },
      };
    }),
  ];
}

async function verifyPscad(): Promise<CaseResult[]> {
  return [
    await runCase("pscad", "pscad/pscx-lint-and-230kv-dommel-emt", () => {
      const cleanPscx = `<?xml version="1.0" encoding="UTF-8"?>
<project name="Clean230kVGrid" version="5.0.0" type="normal">
  <param name="time_step" value="50.0"/>
  <param name="time_duration" value="0.05"/>
  <param name="start_type" value="0"/>
  <param name="f_base" value="60.0"/>
  <hierarchy><call name="Main" link="10001" /></hierarchy>
  <definitions>
    <definition name="Main" type="module">
      <schematic>
        <User classid="UserCmp" defn="source_3p" id="1" x="100" y="200" orient="0">
          <param name="Name" value="Gen1"/><param name="V" value="16.5"/><param name="MVA" value="250.0"/>
          <port name="out" pos="[20, 0]"/>
        </User>
        <User classid="UserCmp" defn="xfmr-3p" id="2" x="250" y="200" orient="0">
          <param name="Name" value="T1"/><param name="MVA" value="250.0"/><param name="V1" value="16.5"/><param name="V2" value="230.0"/><param name="X" value="0.0576"/>
          <port name="P" pos="[-30, 0]"/><port name="S" pos="[30, 0]"/>
        </User>
        <Bus name="Bus1" id="B1" x="120" y="200" length="60" vbase="16.5"/>
        <Bus name="Bus2" id="B2" x="350" y="200" length="60" vbase="230.0"/>
        <Wire><vertex x="120" y="200"/><vertex x="220" y="200"/></Wire>
        <Wire><vertex x="280" y="200"/><vertex x="350" y="200"/></Wire>
      </schematic>
    </definition>
  </definitions>
</project>`;
      const project = parsePscx(cleanPscx);
      const lintErrs = countLintErrors(lintPscx(project));
      const extracted = extractEmtNetlist(project);

      const netlist: EmtNetlistInput = {
        name: "SimpleAcGrid",
        nominalFrequencyHz: 60.0,
        buses: new Map([
          ["Bus1", { id: "Bus1", baseKv: 230.0, nominalKv: 230.0, connectedBranchIds: ["Line1"] }],
          ["Bus2", { id: "Bus2", baseKv: 230.0, nominalKv: 230.0, connectedBranchIds: ["Line1"] }],
        ]),
        sources: [
          {
            id: "Src1",
            bus: "Bus1",
            voltageKv: 230.0,
            frequencyHz: 60.0,
            phaseDeg: 0.0,
            rSourceOhm: 0.5,
            lSourceHenry: 0.005,
          },
        ],
        branches: [{ id: "Line1", fromBus: "Bus1", toBus: "Bus2", rOhm: 1.2, lHenry: 0.02, cFarad: 1e-6 }],
      };

      const sim = runEmtSimulation(netlist, { timeStepSec: 50e-6, durationSec: 0.05, enableCda: true });
      const vBus2 = sim.busVoltages.get("Bus2") ?? [];
      let maxV = 0;
      for (let i = 500; i < vBus2.length; i++) {
        maxV = Math.max(maxV, Math.abs(vBus2[i] ?? 0));
      }

      const pass =
        lintErrs === 0 &&
        extracted.transformers.length === 1 &&
        sim.metrics.totalSteps === 1000 &&
        sim.metrics.luFactorizations >= 1 &&
        sim.metrics.luFactorizations <= 3 &&
        allFinite(vBus2) &&
        maxV > 150e3 &&
        maxV < 250e3;

      return {
        status: pass ? "PASS" : "FAIL",
        keyMetric: `V_peak=${(maxV / 1e3).toFixed(2)}kV LU=${sim.metrics.luFactorizations}`,
        notes: `lintErr=${lintErrs}, steps=${sim.metrics.totalSteps}, xfmrs=${extracted.transformers.length}`,
        metrics: {
          maxVKv: maxV / 1e3,
          totalSteps: sim.metrics.totalSteps,
          luFactorizations: sim.metrics.luFactorizations,
        },
      };
    }),
  ];
}

async function verifyRan(): Promise<CaseResult[]> {
  return [
    await runCase("ran", "ran/nsma-5g-and-microwave-link-budget", () => {
      const nsma = `REVNUM: 1.01
PATTYP: C
DESCR1: 5G C-Band 64T64R Massive MIMO Active Antenna
MODEL: MSX-RAN-3500-64T
GAIN: 24.5
GAINU: DBI
FRQREC: 3500.0 3800.0
POLARZ: D
DTILTE: 6.0
DTILTM: 0.0
NOAVAL: 3
0.0 0.0
30.0 12.5
180.0 32.0
NOEVAL: 3
0.0 0.0
6.0 15.0
180.0 32.0
`;
      const pat = parseNsmaAdf(nsma, "sample.adf");
      const patLintErrs = countLintErrors(lintAntennaPatternDeck(pat));

      const link: MicrowaveLink = {
        id: "MW-SITE1-SITE2",
        txSiteName: "Ridge_Tower",
        rxSiteName: "Valley_Substation",
        frequencyGhz: 11.0,
        pathLengthKm: 15.0,
        txPowerDbm: 18.0,
        txAntennaGainDbi: 38.0,
        rxAntennaGainDbi: 38.0,
        txFeederLossDb: 1.5,
        rxFeederLossDb: 1.5,
        requiredMarginDb: 20.0,
        polarization: "V",
      };
      const linkLintErrs = countLintErrors(lintMicrowaveLink(link));
      const builder = new DAEBuilder();
      lowerRanNetworkToDae(builder, [{ ...link, bandwidthMhz: 56.0, noiseFigureDb: 4.5, rxSensitivityDbm: -72.0 }]);
      const dae = getDaeStats(builder);
      const fsplExpected = 20 * Math.log10(15.0) + 20 * Math.log10(11.0) + 92.45;
      const fsplErr = relErr(computeFsplDb(11.0, 15.0), fsplExpected);
      const budget = solveMicrowaveLinkBudget(link);

      const pass =
        patLintErrs === 0 &&
        linkLintErrs === 0 &&
        dae.isSquareUnknowns &&
        fsplErr < 1e-3 &&
        Number.isFinite(budget.receivedPowerDbm) &&
        budget.fadeMarginDb > 20.0 &&
        budget.availabilityPercent >= 99.99;

      return {
        status: pass ? "PASS" : "FAIL",
        keyMetric: `Rx=${budget.receivedPowerDbm.toFixed(1)}dBm margin=${budget.fadeMarginDb.toFixed(1)}dB`,
        notes: `lintErr=${patLintErrs + linkLintErrs}, DAE=${dae.unknowns}/${dae.totalVars}x${dae.eqCount}, avail=${budget.availabilityPercent.toFixed(4)}%`,
        metrics: { rxDbm: budget.receivedPowerDbm, fadeMarginDb: budget.fadeMarginDb, fsplErr },
      };
    }),
  ];
}

async function verifyRelap5(): Promise<CaseResult[]> {
  return [
    await runCase("relap5", "relap5/6group-point-kinetics-scram", () => {
      const deckText = `100 PWR Kinetics Model
101 new transnt
201 10.0 1.0e-5 0.01 100 1000
1000000 CoreChannel pipe
1000101 4.5 3.8 17.1
1000501 1.55e7 580.0 0.0
6000000 point 2.0e-5 0.0065 3000.0e6
6000001 0.0124 0.000215
6000002 0.0305 0.001424
6000003 0.1110 0.001274
6000004 0.3010 0.002568
6000005 1.1400 0.000748
6000006 3.0100 0.000271
6000010 -2.5e-5 -1.0e-4
. end`;
      const deck = parseRelap5(deckText);
      const lintErrs = countLintErrors(lintRelap5(deck));
      const dae = lowerRelap5ToDae(deck);
      const scram = solvePointKinetics(deck, { duration: 5.0, tripScramTime: 1.0, stepSize: 0.001 });
      const doppler = solvePointKinetics(deck, { duration: 2.0, externalReactivity: 0.001, stepSize: 0.001 });

      const pass =
        lintErrs === 0 &&
        dae.varCount > 0 &&
        dae.varCount === dae.eqCount &&
        scram.initialPowerMW === 3000.0 &&
        scram.stepsCount > 50 &&
        scram.finalPowerMW < 3000.0 * 0.2 &&
        doppler.peakPowerMW > 3000.0 &&
        doppler.peakFuelTempK > 850.0;

      return {
        status: pass ? "PASS" : "FAIL",
        keyMetric: `P_scram=${scram.finalPowerMW.toFixed(1)}MW P_doppler=${doppler.peakPowerMW.toFixed(0)}MW`,
        notes: `lintErr=${lintErrs}, DAE=${dae.varCount}x${dae.eqCount}, T_fuel=${doppler.peakFuelTempK.toFixed(1)}K`,
        metrics: {
          scramFinalMW: scram.finalPowerMW,
          dopplerPeakMW: doppler.peakPowerMW,
          peakFuelTempK: doppler.peakFuelTempK,
        },
      };
    }),
  ];
}

async function verifyRocets(): Promise<CaseResult[]> {
  return [
    await runCase("rocets", "rocets/ssme-staged-combustion-balance-and-transient", () => {
      const deck = `DECK: NASA_SSME_StagedCombustion
COMPONENTS:
  MAIN_CHAMBER TYPE=CHAMBER
    PARAMS: PC=20.64E6, MR=6.03, AT=0.055, EPS=69.0, VC=0.045
  HPOTP TYPE=PUMP
    PARAMS: DELTA_P=31.0E6, ETA=0.81
  HPFTP TYPE=PUMP
    PARAMS: DELTA_P=45.0E6, ETA=0.76
  OX_TURBINE TYPE=TURBINE
    PARAMS: PR=1.55, ETA=0.78, T_IN=1030.0
  FUEL_TURBINE TYPE=TURBINE
    PARAMS: PR=1.65, ETA=0.75, T_IN=1050.0
  SHAFT_OX TYPE=SHAFT
    PARAMS: SPEED_RPM=28120.0, INERTIA=0.18
  SHAFT_FUEL TYPE=SHAFT
    PARAMS: SPEED_RPM=35000.0, INERTIA=0.22
CONNECTIONS:
  HPOTP.OUT_P -> MAIN_CHAMBER.IN_OX
  HPFTP.OUT_P -> MAIN_CHAMBER.IN_FUEL
  OX_TURBINE.OUT_P -> MAIN_CHAMBER.IN_GAS
  FUEL_TURBINE.OUT_P -> MAIN_CHAMBER.IN_GAS
`;
      const model = parseRocetsDeck(deck);
      const lintErrs = countLintErrors(lintRocets(model));
      const dae = lowerWithBuilder((b) => lowerRocetsToDae(b, model));
      const bal = solveRocetsBalance(model);
      const cea = evaluateCombustionCEA("LOX", "LH2", bal.chamberPressurePa, bal.mixtureRatio);
      const bartz = calculateBartzHeatTransfer(
        Math.sqrt((4 * 0.055) / Math.PI),
        bal.chamberPressurePa,
        cea.cStarMS,
        1.0,
      );
      const trans = simulateRocetsTransient(model, { tStart: 0, tEnd: 1.5, dt: 0.01, valveOpenTime: 0.15 });
      const finalThrust = trans.thrustN.at(-1) ?? 0;

      const pass =
        lintErrs === 0 &&
        dae.totalVars > 0 &&
        dae.eqCount >= 4 &&
        bal.converged &&
        bal.ispVacSec > 380.0 &&
        bal.thrustVacN > 1.7e6 &&
        bartz > 50000.0 &&
        allFinite(trans.thrustN) &&
        finalThrust > 1.7e6;

      return {
        status: pass ? "PASS" : "FAIL",
        keyMetric: `F_vac=${(bal.thrustVacN / 1e6).toFixed(3)}MN Isp=${bal.ispVacSec.toFixed(1)}s`,
        notes: `lintErr=${lintErrs}, DAE=${dae.unknowns}/${dae.totalVars}x${dae.eqCount}, iter=${bal.iterations}`,
        metrics: { thrustVacN: bal.thrustVacN, ispVacSec: bal.ispVacSec, finalThrust, lintErrs },
      };
    }),
  ];
}

async function verifyScale(): Promise<CaseResult[]> {
  return [
    await runCase("scale", "scale/bateman-i135-xe135-cs135-and-csas6", () => {
      const deckSrc = `=csas6
Valid Pin Cell
v7.1-252
read comp
  uo2 1 den=10.4 1.0 900.0 enrich=4.0 end
  h2o 2 den=1.0 1.0 300.0 end
end comp
read geom
  global unit 1
  cylinder 1 0.41 10.0 -10.0
  cuboid 2 0.63 -0.63 0.63 -0.63 10.0 -10.0
  media 1 1 1
  media 2 1 2 -1
  boundary 2
end geom
read bounds
  all=mirror
end bounds
end
`;
      const deck = parseScale(deckSrc);
      const lintErrs = countLintErrors(lintScale(deck));
      const dae = getDaeStats(lowerScaleToDae(deck));
      const deckSol = solveScaleDeck(deck, "expm");

      const n0 = 1.0e16;
      const k1 = SCALE_NUCLIDE_DATA["I-135"]!.decayConstant;
      const k2 = SCALE_NUCLIDE_DATA["Xe-135"]!.decayConstant;
      const k3 = SCALE_NUCLIDE_DATA["Cs-135"]!.decayConstant;
      const timesSec = [3600, 7200, 14400, 28800, 39600, 57600, 86400, 172800];
      const sol = solveBatemanDepletion({ initialAtoms: { "I-135": n0 }, timesSec, flux: 0, method: "expm" });

      let maxRel = 0;
      let maxConsErr = 0;
      for (let i = 0; i < timesSec.length; i++) {
        const ref = analyticalBateman3Step(n0, k1, k2, k3, timesSec[i]!);
        const st = sol.steps[i]!;
        maxRel = Math.max(
          maxRel,
          relErr(st.atoms["I-135"]!, ref.n1),
          relErr(st.atoms["Xe-135"]!, ref.n2),
          relErr(st.atoms["Cs-135"]!, ref.n3),
        );
        const tot = st.atoms["I-135"]! + st.atoms["Xe-135"]! + st.atoms["Cs-135"]!;
        maxConsErr = Math.max(maxConsErr, relErr(tot, ref.n1 + ref.n2 + ref.n3));
      }

      const pass =
        lintErrs === 0 &&
        dae.isSquareUnknowns &&
        deckSol.steps.length > 0 &&
        maxRel < 1e-10 &&
        maxConsErr < 1e-10 &&
        sol.finalDecayHeatWatts > 0;

      return {
        status: pass ? "PASS" : "FAIL",
        keyMetric: `batemanErr=${formatSci(maxRel)} consErr=${formatSci(maxConsErr)}`,
        notes: `lintErr=${lintErrs}, DAE=${dae.unknowns}/${dae.totalVars}x${dae.eqCount}, heat=${sol.finalDecayHeatWatts.toFixed(3)}W`,
        metrics: { maxRel, maxConsErr, decayHeatW: sol.finalDecayHeatWatts },
      };
    }),
  ];
}

async function verifySdl(): Promise<CaseResult[]> {
  return [
    await runCase("sdl", "sdl/alternating-bit-protocol", () => {
      const abpSrc = `
SYSTEM AlternatingBitProtocol;
  SIGNAL DataReq(Integer), Frame(Integer, Integer), Ack(Integer), DataInd(Integer);

  CHANNEL C_Link
    FROM SenderBlock TO ReceiverBlock WITH Frame;
    FROM ReceiverBlock TO SenderBlock WITH Ack;
  ENDCHANNEL C_Link;

  BLOCK SenderBlock;
    SIGNALROUTE SR_Sender
      FROM Sender TO ENV WITH Frame;
      FROM ENV TO Sender WITH Ack;
    CONNECT C_Link AND SR_Sender;

    PROCESS Sender(1, 1);
      DCL seq Integer := 0;
      DCL curPayload Integer := 0;
      DCL rxAck Integer := 0;
      DCL retxCount Integer := 0;
      TIMER T_retx;

      START;
        TASK seq := 0, retxCount := 0;
        NEXTSTATE Idle;

      STATE Idle;
        INPUT DataReq(curPayload);
          OUTPUT Frame(curPayload, seq) VIA SR_Sender;
          SET(NOW + 1.0, T_retx);
          NEXTSTATE WaitAck;
      ENDSTATE Idle;

      STATE WaitAck;
        INPUT Ack(rxAck);
          DECISION rxAck = seq;
            (TRUE):
              RESET(T_retx);
              TASK seq := 1 - seq;
              NEXTSTATE Idle;
            ELSE:
              NEXTSTATE WaitAck;
          ENDDECISION;
        INPUT T_retx;
          TASK retxCount := retxCount + 1;
          OUTPUT Frame(curPayload, seq) VIA SR_Sender;
          SET(NOW + 1.0, T_retx);
          NEXTSTATE WaitAck;
      ENDSTATE WaitAck;
    ENDPROCESS Sender;
  ENDBLOCK SenderBlock;

  BLOCK ReceiverBlock;
    SIGNALROUTE SR_Receiver
      FROM ENV TO Receiver WITH Frame;
      FROM Receiver TO ENV WITH Ack;
    CONNECT C_Link AND SR_Receiver;

    PROCESS Receiver(1, 1);
      DCL expected Integer := 0;
      DCL rxPayload Integer := 0;
      DCL rxSeq Integer := 0;

      START;
        TASK expected := 0;
        NEXTSTATE Ready;

      STATE Ready;
        INPUT Frame(rxPayload, rxSeq);
          DECISION rxSeq = expected;
            (TRUE):
              OUTPUT DataInd(rxPayload) TO ENV;
              OUTPUT Ack(rxSeq) VIA SR_Receiver;
              TASK expected := 1 - expected;
              NEXTSTATE Ready;
            ELSE:
              OUTPUT Ack(rxSeq) VIA SR_Receiver;
              NEXTSTATE Ready;
          ENDDECISION;
      ENDSTATE Ready;
    ENDPROCESS Receiver;
  ENDBLOCK ReceiverBlock;
ENDSYSTEM AlternatingBitProtocol;
`;
      const model = parseSdl(abpSrc);
      const lintErrs = countLintErrors(lintSdl(model));
      const dae = lowerWithBuilder((b) => lowerSdlToDae(b, model));
      const reach = analyzeSdlReachability(model);
      const payloads = [101, 202, 303, 404];
      const sim = simulateSdl(model, {
        maxTime: 20.0,
        channelDelays: { C_Link: 0.05 },
        initialSignals: payloads.map((val, idx) => ({
          time: idx * 3.0,
          targetProcess: "Sender",
          signal: "DataReq",
          args: [val],
        })),
        dropPredicate: ({ signal, transmissionIndex }) =>
          (signal === "Frame" && transmissionIndex === 1) || (signal === "Ack" && transmissionIndex === 2),
      });
      const delivered = sim.envOutputs.filter((o) => o.signal === "DataInd").map((o) => o.args[0]);
      const exactDelivery = JSON.stringify(delivered) === JSON.stringify(payloads);

      const pass =
        lintErrs === 0 &&
        dae.isSquareUnknowns &&
        reach.isDeadlockFree &&
        reach.allStatesReachable &&
        exactDelivery &&
        sim.droppedCount === 2;

      return {
        status: pass ? "PASS" : "FAIL",
        keyMetric: `delivered=${delivered.length}/4 dropped=${sim.droppedCount}`,
        notes: `lintErr=${lintErrs}, DAE=${dae.unknowns}/${dae.totalVars}x${dae.eqCount}, deadlockFree=${reach.isDeadlockFree}`,
        metrics: { deliveredCount: delivered.length, droppedCount: sim.droppedCount, daeVars: dae.totalVars },
      };
    }),
  ];
}

async function verifySima(): Promise<CaseResult[]> {
  return [
    await runCase("sima", "sima/oc4-semisub-catenary-and-cummins", () => {
      const deck = `
! SIMO / RIFLEX Benchmark: OC4 Semi-Submersible Floating Offshore Wind
SYS 200.0 1025.0 9.81
BODY semi_hull OC4_Semi 13444000 13989 0.0 0.0 -13.46 32.0 32.0 34.0 4.5 5.0
FAIRLEAD fl_1 semi_hull 40.868 0.0 -14.0
FAIRLEAD fl_2 semi_hull -20.434 35.393 -14.0
FAIRLEAD fl_3 semi_hull -20.434 -35.393 -14.0

CRS chain_type 0.137 385.5 3200 1.25e9 1.0e5 1.8e7 1.2 2.0
LINE line_1 catenary fl_1 837.6 0.0 -200.0
SEGM chain_type 835.5 1.8e7
LINE line_2 catenary fl_2 -418.8 725.4 -200.0
SEGM chain_type 835.5 1.8e7
LINE line_3 catenary fl_3 -418.8 -725.4 -200.0
SEGM chain_type 835.5 1.8e7

WAVE JONSWAP 8.0 12.5 3.3 0.0
WIND 20.0 0.0
CURR 1.2 0.0
TIME 0.05 3600.0
`;
      const model = parseCardDeck(deck);
      const lintErrs = countLintErrors(lintSimaProject(model));
      const dae = lowerSimaToDae(model);

      const cat = solveCatenary({
        waterDepth: 186.0,
        horizontalSpan: 796.732,
        lineLength: 835.5,
        submergedWeight: 385.5 * 9.81 * (1 - 1025 / 7850),
        axialStiffnessEA: 1.25e9,
      });
      const sim = simulateCumminsDynamics(model.vessels[0]!, model, { durationSeconds: 10.0, timeStepSeconds: 0.1 });

      const pass =
        lintErrs === 0 &&
        dae.varCount > 20 &&
        dae.varCount === dae.eqCount &&
        Number.isFinite(cat.fairleadTotalTension) &&
        cat.fairleadTotalTension > cat.horizontalTension &&
        sim.time.length === 100 &&
        allFinite(sim.positions[0] ?? []) &&
        sim.maxExcursion.surge >= 0;

      return {
        status: pass ? "PASS" : "FAIL",
        keyMetric: `T_fair=${(cat.fairleadTotalTension / 1e3).toFixed(1)}kN surge=${sim.maxExcursion.surge.toFixed(2)}m`,
        notes: `lintErr=${lintErrs}, DAE=${dae.varCount}x${dae.eqCount}, steps=${sim.time.length}`,
        metrics: { fairleadTensionKN: cat.fairleadTotalTension / 1e3, maxSurgeM: sim.maxExcursion.surge },
      };
    }),
  ];
}

async function verifySimpack(): Promise<CaseResult[]> {
  return [
    await runCase("simpack", "simpack/double-wishbone-kinematics-and-dae", async () => {
      await initBltWasm();
      const fixturePath = path.resolve(REPO_ROOT, "languages/simpack/testsuite/DoubleWishbone.spck");
      const xml = fs.readFileSync(fixturePath, "utf8");
      const model = parseSpckXml(xml, "DoubleWishbone");
      const lintErrs = countLintErrors(lintSimpackModel(model));
      const mobility = analyzeMobility(model);
      const dae = lowerSimpackToDae(model);
      const daeStats = getDaeStats(dae);

      const closure = solveLoopClosureResidual(
        new Map([
          ["bodyA", { x: 0, y: 0, z: 0 }],
          ["bodyB", { x: 0.4, y: 0, z: 0 }],
          ["bodyC", { x: 0.4, y: 0.3, z: 0 }],
        ]),
        ["bodyA", "bodyB", "bodyC"],
      );

      const hubZIdx = dae.lookupVariable("b_hub.z");
      dae.setVarStartValue(hubZIdx, 0.05);
      const sim = simulateArena(dae, { startTime: 0, stopTime: 0.4, step: 0.002 });
      const zIdx = sim.states.indexOf("b_hub.z");
      const y0Z = sim.y[0]?.[zIdx] ?? Number.NaN;
      const finalZ = sim.y[sim.y.length - 1]?.[zIdx] ?? Number.NaN;

      const bgDae = lowerSimpackToDae(model, undefined, { stabilization: "baumgarte" });
      const bgHubZIdx = bgDae.lookupVariable("b_hub.z");
      bgDae.setVarStartValue(bgHubZIdx, 0.05);
      const bgSim = simulateArena(bgDae, { startTime: 0, stopTime: 0.1, step: 0.002 });
      const bgZIdx = bgSim.states.indexOf("b_hub.z");
      const bgY0Z = bgSim.y[0]?.[bgZIdx] ?? Number.NaN;
      const bgFinalZ = bgSim.y[bgSim.y.length - 1]?.[bgZIdx] ?? Number.NaN;

      const closureErrNorm = Math.hypot(closure.closureError.x, closure.closureError.y, closure.closureError.z);

      const pass =
        lintErrs === 0 &&
        mobility.calculatedMobility === 9 &&
        !mobility.isOverconstrained &&
        daeStats.totalVars === 63 &&
        daeStats.eqCount === 78 &&
        Number.isFinite(closureErrNorm) &&
        sim.t.length > 100 &&
        Number.isFinite(y0Z) &&
        bgY0Z === 0.05 &&
        Number.isFinite(bgFinalZ);

      return {
        status: pass ? "PASS" : "FAIL",
        keyMetric: `DOF=${mobility.calculatedMobility} loopRes=${formatSci(closureErrNorm)}`,
        notes: `lintErr=${lintErrs}, DAE=${daeStats.totalVars}x${daeStats.eqCount}, rawEnd=${finalZ}, bgEnd=${bgFinalZ.toFixed(4)}`,
        metrics: { mobilityDof: mobility.calculatedMobility, loopResidual: closureErrNorm, y0Z, finalZ, bgFinalZ },
      };
    }),
  ];
}

async function verifySimscript(): Promise<CaseResult[]> {
  return [
    await runCase("simscript", "simscript/port-harbor-mm3", () => {
      const deck = `
'' MODEL: PortHarborBerthAllocation
PREAMBLE
  TEMPORARY ENTITIES
    EVERY SHIP BELONGS TO HARBOR.QUEUE
  PROCESSES
    INCLUDE ARRIVAL.GEN
    INCLUDE SHIP
  RESOURCES
    EVERY BERTH
  DEFINE HARBOR.QUEUE AS A FIFO SET
  ACCUMULATE AVG.BUSY.BERTHS AS THE MEAN OF N.X.BERTH
  ACCUMULATE AVG.HARBOR.QUEUE AS THE MEAN OF N.Q.BERTH
END

MAIN
  CREATE EVERY BERTH(1)
  LET U.BERTH = 3
  ACTIVATE A ARRIVAL.GEN NOW
  START SIMULATION
END

PROCESS ARRIVAL.GEN
  ACTIVATE A SHIP NOW
  ACTIVATE A ARRIVAL.GEN IN EXPONENTIAL.F(2.0, 1) HOURS
END

PROCESS SHIP
  FILE THIS SHIP IN HARBOR.QUEUE
  REQUEST 1 BERTH
  REMOVE FIRST SHIP FROM HARBOR.QUEUE
  WORK EXPONENTIAL.F(4.0, 2) HOURS
  RELINQUISH 1 BERTH
END
`;
      const model = parseSimscript(deck);
      const lintErrs = countLintErrors(lintSimscript(model));
      const dae = lowerWithBuilder((b) => lowerSimscriptToDae(b, model));
      const sim = simulateSimscript(model, { seed: 20261122, maxTime: 40000, warmupTime: 2000, maxEvents: 500000 });
      const berth = sim.resources["BERTH"]!;
      const exact = computeMMcAnalytical(0.5, 0.25, 3);
      const rhoErr = relErr(berth.utilization, exact.rho);
      const lErr = relErr(berth.meanSystemLength, exact.l);

      const pass = lintErrs === 0 && dae.isSquareUnknowns && berth.departures > 15000 && rhoErr < 0.05 && lErr < 0.08;

      return {
        status: pass ? "PASS" : "FAIL",
        keyMetric: `rhoErr=${formatSci(rhoErr)} L_err=${formatSci(lErr)}`,
        notes: `lintErr=${lintErrs}, DAE=${dae.unknowns}/${dae.totalVars}x${dae.eqCount}, departures=${berth.departures}`,
        metrics: { rhoErr, lErr, departures: berth.departures },
      };
    }),
  ];
}

async function verifySinda(): Promise<CaseResult[]> {
  return [
    await runCase("sinda", "sinda/composite-wall-and-rc-cooling", () => {
      const steadyDeck = `
HEADER OPTIONS DATA
  TITLE = "1D Composite Wall Conduction"
HEADER NODE DATA
  -1, 500.0, 0.0
   2, 400.0, 0.0
   3, 350.0, 0.0
  -4, 300.0, 0.0
HEADER CONDUCTOR DATA
  10, 1, 2, 10.0
  20, 2, 3, 5.0
  30, 3, 4, 2.5
HEADER EXECUTION
  CALL STDSTL
END OF DATA
`;
      const sModel = parseSindaDeck(steadyDeck);
      const lintErrs = countLintErrors(lintSinda(sModel));
      const dae = lowerWithBuilder((b) => lowerSindaToDae(b, sModel));
      const sRes = solveSindaSteadyState(sModel);
      const qExact = (500.0 - 300.0) / (0.1 + 0.2 + 0.4);
      const t2Exact = 500.0 - qExact * 0.1;
      const t3Exact = 500.0 - qExact * 0.3;
      const steadyErr = Math.max(
        relErr(sRes.temperatures.get(2)!, t2Exact),
        relErr(sRes.temperatures.get(3)!, t3Exact),
        relErr(sRes.conductorHeatFlows.get(10)!, qExact),
      );

      const transDeck = `
HEADER OPTIONS DATA
  TITLE = "Lumped Capacitance RC Cooling"
HEADER NODE DATA
   1, 400.0, 100.0
  -2, 300.0, 0.0
HEADER CONDUCTOR DATA
  10, 1, 2, 2.0
HEADER CONSTANTS DATA
  TIMEO = 0.0, TIMEND = 150.0, DTIMEI = 0.5
HEADER EXECUTION
  CALL CRANKN
END OF DATA
`;
      const rk4 = solveSindaTransient(parseSindaDeck(transDeck), { method: "RK4" });
      const exactT = rk4.times.map((t) => 300.0 + 100.0 * Math.exp(-t / 50.0));
      const rk4Temps = rk4.temperatures.get(1) ?? [];
      const transRmse = rmse(rk4Temps, exactT);

      // Verify Stefan-Boltzmann constant exported
      const radCheck = STEFAN_BOLTZMANN > 5.6e-8 && STEFAN_BOLTZMANN < 5.7e-8;

      const pass =
        lintErrs === 0 &&
        dae.isSquareUnknowns &&
        sRes.converged &&
        steadyErr < 1e-9 &&
        allFinite(rk4Temps) &&
        transRmse < 1e-6 &&
        radCheck;

      return {
        status: pass ? "PASS" : "FAIL",
        keyMetric: `steadyErr=${formatSci(steadyErr)} RK4_RMSE=${formatSci(transRmse)}K`,
        notes: `lintErr=${lintErrs}, DAE=${dae.unknowns}/${dae.totalVars}x${dae.eqCount}`,
        metrics: { steadyErr, transRmse },
      };
    }),
  ];
}

async function verifySlam(): Promise<CaseResult[]> {
  return [
    await runCase("slam", "slam/pritsker-tanker-refinery-hybrid", () => {
      const deck = `
; Pritsker (1979) Tanker-Refinery Combined Discrete-Continuous Benchmark
GEN, PRITSKER, TANKER_REFINERY, 1/1/1979, 1;
LIMITS, 2, 2, 50;
CONTINUOUS, 1, 0, 0.005, 0.05, 0.05;
INTLC, SS(1)=0.0, XX(1)=1.0, XX(2)=1.0;
INITIALIZE, 0.0, 2.5;

DD(1) = 300.0 * XX(1) - 150.0 * XX(2);

NETWORK;
  FULL DETECT, SS(1), XP, 150.0, 0.0001;
       ASSIGN, XX(1)=0.0;
       COLCT, TNOW, TANK_FULL_TIME;
       TERMINATE;
  LOW  DETECT, SS(1), XN, 30.0, 0.0001;
       ASSIGN, XX(2)=0.0;
       COLCT, TNOW, TANK_LOW_TIME;
       TERMINATE;
ENDNETWORK;
FIN;
`;
      const model = parseSlamDeck(deck);
      const lintErrs = countLintErrors(lintSlam(model));
      const dae = lowerWithBuilder((b) => lowerSlamToDae(b, model));
      const res = simulateSlamModel(model, { dt: 0.05 });

      const c0 = res.detectedCrossings[0];
      const c1 = res.detectedCrossings[1];
      if (!c0 || !c1) throw new Error(`Expected 2 crossings, got ${res.detectedCrossings.length}`);

      const tErr1 = relErr(c0.time, 1.0);
      const tErr2 = relErr(c1.time, 1.8);
      const ssErr = relErr(res.finalSS[1] ?? 0, 30.0);

      const pass =
        lintErrs === 0 &&
        dae.isSquareUnknowns &&
        tErr1 < 1e-3 &&
        tErr2 < 1e-3 &&
        ssErr < 1e-3 &&
        res.finalXX[1] === 0 &&
        res.finalXX[2] === 0;

      return {
        status: pass ? "PASS" : "FAIL",
        keyMetric: `t1=${c0.time.toFixed(4)}d t2=${c1.time.toFixed(4)}d`,
        notes: `lintErr=${lintErrs}, DAE=${dae.unknowns}/${dae.totalVars}x${dae.eqCount}, SS1_end=${(res.finalSS[1] ?? 0).toFixed(2)}`,
        metrics: { tErr1, tErr2, ssErr },
      };
    }),
  ];
}

async function verifyTough(): Promise<CaseResult[]> {
  return [
    await runCase("tough", "tough/geothermal-production-well-flash", () => {
      const deckSrc = `
Geothermal Production Well Test
ROCKS
SAND1    2500.0      0.20 1.0E-12 1.0E-12 1.0E-12       2.0    1000.0
ELEME
PROD1SAND1 1.0E+05
GENER
PROD1GEO01MASS      -30.0    1.8E+06
`;
      const deck = parseTough(deckSrc);
      const lintErrs = countLintErrors(lintTough(deck));
      const dae = lowerToughToDae(deck);
      const wells = solveGeothermalWells(deck);
      const w = wells[0];
      if (!w) throw new Error("No geothermal wells solved");

      const pass =
        lintErrs === 0 &&
        dae.varCount > 0 &&
        dae.varCount === dae.eqCount &&
        w.wellName === "GEO01" &&
        w.massRateKgS === 30.0 &&
        w.thermalPowerMW > 45.0 &&
        w.thermalPowerMW < 55.0 &&
        w.steamFraction > 0.5 &&
        w.steamFraction < 0.7;

      return {
        status: pass ? "PASS" : "FAIL",
        keyMetric: `Q_th=${w.thermalPowerMW.toFixed(2)}MW x_steam=${w.steamFraction.toFixed(3)}`,
        notes: `lintErr=${lintErrs}, DAE=${dae.varCount}x${dae.eqCount}`,
        metrics: { thermalPowerMW: w.thermalPowerMW, steamFraction: w.steamFraction },
      };
    }),
  ];
}

async function verifyTrasys(): Promise<CaseResult[]> {
  return [
    await runCase("trasys", "trasys/view-factors-and-leo-equilibrium", () => {
      const diskDeck = parseTrasysDeck(`
HEADER SURFACE DATA
  S D1 DISK R=1.0 NODE=1 PROP=0.5, 0.8 ACTIVE=TOP TZ=0.0
  S D2 DISK R=1.5 NODE=2 PROP=0.5, 0.6 ACTIVE=BOTTOM TZ=1.0
END OF DATA
`);
      const vf = computeViewFactors(diskDeck.surfaces, { method: "auto" });
      const f12Ref = viewFactorCoaxialDisks(1.0, 1.5, 1.0);
      const vfErr = relErr(vf.matrix[0]![1]!, f12Ref);
      const geb = computeGebhartExchange(diskDeck.surfaces, vf);
      const gebRecipErr = relErr(vf.areas[0]! * 0.8 * geb.B[0]![1]!, vf.areas[1]! * 0.6 * geb.B[1]![0]!);

      const alpha = 0.25;
      const eps = 0.85;
      const S = 1361.0;
      const qIr = 237.0;
      const altKm = 400.0;
      const Re = 6371.0;
      const fSp = 0.5 * (1 - Math.sqrt(1 - Math.pow(Re / (Re + altKm), 2)));
      const tEqRef = Math.pow((alpha * S * 0.25 + eps * qIr * fSp) / (eps * TRASYS_SIGMA) + Math.pow(2.725, 4), 0.25);

      const leoDeck = parseTrasysDeck(`
HEADER OPTIONS DATA
  MODEL = LEO_SPHERE_FULLSUN
HEADER SURFACE DATA
  S SAT SPHERE R=0.5 NODE=100 PROP=${alpha}, ${eps} ACTIVE=TOP
HEADER ORBIT DATA
  PLANET = EARTH
  ALTITUDE = ${altKm}
  BETA = 90.0
  SOLAR = ${S}
  ALBEDO = 0.30
  PLANETIR = ${qIr}
HEADER OPERATIONS DATA
  FFCAL
  RKCAL
  QCAL
END OF DATA
`);
      const lintErrs = countLintErrors(lintTrasys(leoDeck));
      const dae = lowerWithBuilder((b) => lowerTrasysToDae(b, leoDeck));
      const sol = solveTrasysThermal(leoDeck);
      const tSat = sol.temperaturesK["SAT"]!;
      const tErr = relErr(tSat, tEqRef);

      const pass =
        lintErrs === 0 &&
        dae.isSquareUnknowns &&
        vfErr < 1e-12 &&
        vf.maxReciprocityError < 1e-12 &&
        vf.maxClosureError < 1e-12 &&
        gebRecipErr < 1e-12 &&
        tErr < 1e-6;

      return {
        status: pass ? "PASS" : "FAIL",
        keyMetric: `T_eq=${tSat.toFixed(2)}K vfErr=${formatSci(vfErr)}`,
        notes: `lintErr=${lintErrs}, DAE=${dae.unknowns}/${dae.totalVars}x${dae.eqCount}, T_err=${formatSci(tErr)}`,
        metrics: { tSat, tErr, vfErr, gebRecipErr },
      };
    }),
  ];
}

async function verifyTrnsys(): Promise<CaseResult[]> {
  return [
    await runCase("trnsys", "trnsys/type4-tank-exponential-decay", () => {
      const V = 0.3;
      const H = 1.5;
      const rho = 1000.0;
      const cp = 4.19;
      const U = 1.5;
      const T0 = 60.0;
      const Tenv = 20.0;
      const r = Math.sqrt(V / (Math.PI * H));
      const ua = U * (2.0 * Math.PI * r * H + 2.0 * Math.PI * r * r);
      const tau = (rho * V * cp) / ua;

      const deck = parseTrnsysDeck(`
VERSION 18
SIMULATION 0 24 0.5
TOLERANCES 1e-6 1e-6
LIMITS 30 30 30

UNIT 1 TYPE 4 TankDecay
PARAMETERS 6
  ${V} ${cp} ${rho} ${U} ${H} 1
INPUTS 5
  0,0 0,0 0,0 0,0 0,0
  20.0 0.0 20.0 0.0 ${Tenv}
DERIVATIVES 1
  ${T0}
END
`);
      const lintErrs = countLintErrors(lintTrnsysDeck(deck));
      const dae = lowerWithBuilder((b) => lowerTrnsysToDae(b, deck));
      const sim = solveTrnsysTransient(deck);
      const tSim = sim.series[1]![6]!;
      const tExact = sim.times.map((t) => Tenv + (T0 - Tenv) * Math.exp(-t / tau));
      const errRmse = rmse(tSim, tExact);
      const maxRel = Math.max(...tSim.map((v, i) => relErr(v, tExact[i]!)));

      const pass =
        lintErrs === 0 &&
        dae.isSquareTotal &&
        sim.convergedAllSteps &&
        allFinite(tSim) &&
        errRmse < 1e-6 &&
        maxRel < 1e-6;

      return {
        status: pass ? "PASS" : "FAIL",
        keyMetric: `RMSE=${formatSci(errRmse)}C maxRel=${formatSci(maxRel)}`,
        notes: `lintErr=${lintErrs}, DAE=${dae.totalVars}x${dae.eqCount}, steps=${sim.times.length}`,
        metrics: { rmse: errRmse, maxRel, daeVars: dae.totalVars },
      };
    }),
  ];
}

async function verifyTwentySim(): Promise<CaseResult[]> {
  return [
    await runCase("twentysim", "twentysim/bond-graph-mass-spring-damper", () => {
      const msdSid = `
model MassSpringDamperBenchmark
  submodels
    Se F (effort = 2.0);
    OneJunction j1;
    I m (i = 1.0, p0 = 0.0);
    R b (r = 1.0);
    C k (c = 0.5, q0 = 0.0);
  connections
    F.p => j1.p;
    j1.p => m.p;
    j1.p => b.p;
    j1.p => k.p;
end MassSpringDamperBenchmark;
`;
      const model = parseTwentySim(msdSid);
      const lintErrs = countLintErrors(lintTwentySim(model));
      const dae = lowerWithBuilder((b) => lowerTwentySimToDae(b, model));
      const res = simulateTwentySim(msdSid, { startTime: 0, finishTime: 5.0, stepSize: 0.01 });
      const qTraj = res.variables["k_q"] ?? [];

      const alpha = 0.5;
      const wd = Math.sqrt(1.75);
      const exact = res.times.map(
        (t) => 1.0 - Math.exp(-alpha * t) * (Math.cos(wd * t) + (alpha / wd) * Math.sin(wd * t)),
      );
      const errRmse = rmse(qTraj, exact);
      const maxErr = Math.max(...qTraj.map((v, i) => Math.abs(v - exact[i]!)));

      const pass =
        lintErrs === 0 &&
        dae.eqCount === 10 &&
        dae.totalVars >= 18 &&
        allFinite(qTraj) &&
        maxErr < 1e-4 &&
        res.maxPowerResidual < 1e-12;

      return {
        status: pass ? "PASS" : "FAIL",
        keyMetric: `maxErr=${formatSci(maxErr)} pwrRes=${formatSci(res.maxPowerResidual)}`,
        notes: `lintErr=${lintErrs}, DAE=${dae.unknowns}/${dae.totalVars}x${dae.eqCount}, RMSE=${formatSci(errRmse)}`,
        metrics: { maxErr, rmse: errRmse, powerResidual: res.maxPowerResidual },
      };
    }),
  ];
}

// ── Suite Registry & Output Formatting ────────────────────────────────────────

const RUNNERS: ReadonlyArray<[string, () => Promise<CaseResult[]>]> = [
  ["acsl", verifyAcsl],
  ["aspen", verifyAspen],
  ["atp", verifyAtp],
  ["cea", verifyCea],
  ["cmg", verifyCmg],
  ["csmp", verifyCsmp],
  ["doe2", verifyDoe2],
  ["dynamo", verifyDynamo],
  ["eclipse", verifyEclipse],
  ["esl", verifyEsl],
  ["gensys", verifyGensys],
  ["gproms", verifyGproms],
  ["gpss", verifyGpss],
  ["gtsuite", verifyGtsuite],
  ["hec1", verifyHec1],
  ["hec2", verifyHec2],
  ["intersect", verifyIntersect],
  ["landgem", verifyLandgem],
  ["mcnp", verifyMcnp],
  ["melcor", verifyMelcor],
  ["nexus", verifyNexus],
  ["olga", verifyOlga],
  ["powerfactory", verifyPowerFactory],
  ["pscad", verifyPscad],
  ["ran", verifyRan],
  ["relap5", verifyRelap5],
  ["rocets", verifyRocets],
  ["scale", verifyScale],
  ["sdl", verifySdl],
  ["sima", verifySima],
  ["simpack", verifySimpack],
  ["simscript", verifySimscript],
  ["sinda", verifySinda],
  ["slam", verifySlam],
  ["tnavigator", verifyTNavigator],
  ["tough", verifyTough],
  ["trasys", verifyTrasys],
  ["trnsys", verifyTrnsys],
  ["twentysim", verifyTwentySim],
];

function padCell(s: string, width: number): string {
  return s.length >= width ? `${s.slice(0, width - 1)}…` : s + " ".repeat(width - s.length);
}

function summarizeByLanguage(results: readonly CaseResult[]): LanguageSummary[] {
  const byLang = new Map<string, CaseResult[]>();
  for (const r of results) {
    const arr = byLang.get(r.language) ?? [];
    arr.push(r);
    byLang.set(r.language, arr);
  }
  const summaries: LanguageSummary[] = [];
  for (const [language, cases] of byLang.entries()) {
    summaries.push({
      language,
      total: cases.length,
      pass: cases.filter((c) => c.status === "PASS").length,
      fail: cases.filter((c) => c.status === "FAIL").length,
      skip: cases.filter((c) => c.status === "SKIP").length,
      error: cases.filter((c) => c.status === "ERROR").length,
      durationMs: cases.reduce((acc, c) => acc + c.durationMs, 0),
    });
  }
  return summaries;
}

function printTables(results: readonly CaseResult[], summaries: readonly LanguageSummary[]): void {
  const caseCols = [
    { header: "Language", width: 13, get: (r: CaseResult) => r.language },
    { header: "Case", width: 42, get: (r: CaseResult) => r.caseId },
    { header: "Status", width: 6, get: (r: CaseResult) => r.status },
    { header: "Key Metric", width: 34, get: (r: CaseResult) => r.keyMetric },
    { header: "Time", width: 7, get: (r: CaseResult) => `${r.durationMs}ms` },
    { header: "Notes", width: 48, get: (r: CaseResult) => r.notes },
  ];

  console.log("\n=== Commercial & Legacy-Deck Case Results ===");
  console.log(caseCols.map((c) => padCell(c.header, c.width)).join(" | "));
  console.log(caseCols.map((c) => "-".repeat(c.width)).join(" | "));
  for (const r of results) {
    console.log(caseCols.map((c) => padCell(c.get(r), c.width)).join(" | "));
  }

  const sumCols = [
    { header: "Language", width: 14, get: (s: LanguageSummary) => s.language },
    { header: "Total", width: 5, get: (s: LanguageSummary) => String(s.total) },
    { header: "PASS", width: 5, get: (s: LanguageSummary) => String(s.pass) },
    { header: "FAIL", width: 5, get: (s: LanguageSummary) => String(s.fail) },
    { header: "SKIP", width: 5, get: (s: LanguageSummary) => String(s.skip) },
    { header: "ERROR", width: 5, get: (s: LanguageSummary) => String(s.error) },
    { header: "Time", width: 7, get: (s: LanguageSummary) => `${s.durationMs}ms` },
  ];

  console.log("\n=== Per-Language Summary ===");
  console.log(sumCols.map((c) => padCell(c.header, c.width)).join(" | "));
  console.log(sumCols.map((c) => "-".repeat(c.width)).join(" | "));
  for (const s of summaries) {
    console.log(sumCols.map((c) => padCell(c.get(s), c.width)).join(" | "));
  }

  const total = results.length;
  const pass = results.filter((r) => r.status === "PASS").length;
  const fail = results.filter((r) => r.status === "FAIL").length;
  const skip = results.filter((r) => r.status === "SKIP").length;
  const error = results.filter((r) => r.status === "ERROR").length;
  console.log("");
  console.log(
    `Overall (${summaries.length} languages): Total=${total} | PASS=${pass} | FAIL=${fail} | SKIP=${skip} | ERROR=${error}`,
  );
}

async function main(): Promise<void> {
  const opts = parseCliArgs(process.argv.slice(2));
  const shouldRun = (lang: string): boolean => !opts.filter || opts.filter.has(lang);

  const allResults: CaseResult[] = [];
  for (const [lang, runner] of RUNNERS) {
    if (!shouldRun(lang)) continue;
    process.stdout.write(`Verifying ${lang}...\n`);
    const res = await runner();
    allResults.push(...res);
  }

  const summaries = summarizeByLanguage(allResults);
  printTables(allResults, summaries);

  if (opts.reportJson) {
    const outPath = path.resolve(process.cwd(), opts.reportJson);
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(
      outPath,
      JSON.stringify(
        {
          generatedAt: new Date().toISOString(),
          summary: {
            languages: summaries.length,
            total: allResults.length,
            pass: allResults.filter((r) => r.status === "PASS").length,
            fail: allResults.filter((r) => r.status === "FAIL").length,
            skip: allResults.filter((r) => r.status === "SKIP").length,
            error: allResults.filter((r) => r.status === "ERROR").length,
          },
          perLanguage: summaries,
          results: allResults,
        },
        null,
        2,
      ),
      "utf8",
    );
    console.log(`JSON report written to ${outPath}`);
  }

  if (opts.strict && allResults.some((r) => r.status === "FAIL" || r.status === "ERROR")) {
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
