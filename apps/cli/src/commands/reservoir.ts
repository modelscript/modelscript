// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * ModelScript CLI: Unified Reservoir Engineering Subcommand (`msx reservoir`).
 *
 * Covers all 4 pillars across `@modelscript/reservoir`:
 * - `upscale`    DFN -> Dual-Porosity Oda/Kazemi/Coats upscaling
 * - `hm`         ES-MDA history matching
 * - `uq`         Latin Hypercube UQ + Tornado sensitivity
 * - `surveil`    Chan WOR breakthrough & Hall injector surveillance
 * - `workover`   Water shutoff / acidizing / reperforation NPV ranking
 * - `eor`        Waterflood / CO2 / WAG / Steam EOR screening
 * - `infill`     DFN-perpendicular infill well placement optimization
 * - `lift`       PROSPER-compat ESP / Gas-Lift design & VFPPROD generation
 * - `bottleneck` Nexus surface-network nodal bottleneck analysis
 * - `forecast`   P10/P50/P90 probabilistic cash-flow economics
 * - `reserves`   Ed25519-signed SPE-PRMS 1P/2P/3P reserves audit
 * - `fdp`        Executive Field Development Plan (Markdown/HTML)
 * - `rmp`        Annual Value-of-Information Reservoir Management Plan
 */

import { parseEclipse, solveReservoirDepletion, type EclipseDeck } from "@modelscript/eclipse";
import { parseNexus } from "@modelscript/nexus";
import {
  analyzeProductionSurveillance,
  analyzeSurfaceNetworkBottlenecks,
  computeProbabilisticForecastEconomics,
  designArtificialLift,
  evaluateWorkoverCandidates,
  generateAnnualRmp,
  generateFdpReport,
  generateSpePrmsReservesAudit,
  optimizeInfillPlacement,
  runEsMdaHistoryMatch,
  runReservoirUqAnalysis,
  screenEorStrategies,
  upscaleDfnToDualPorosity,
  type DfnFracture,
  type EconomicsAssumptions,
  type HistoryMatchParamSpec,
  type HistoryObservation,
  type ProductionObservationPoint,
  type UncertaintyParamSpec,
  type WellTrajectorySpec,
  type WorkoverCandidate,
} from "@modelscript/reservoir";
import fs from "node:fs";
import path from "node:path";
import type { CommandModule } from "yargs";
import { CliError } from "../util/cli-error.js";
import { writeOrPreviewTextOutput } from "../util/language-command-helpers.js";

const DEFAULT_ECON: EconomicsAssumptions = {
  oilPriceUsdPerBbl: 75.0,
  gasPriceUsdPerMscf: 3.5,
  fixedOpexUsdPerYear: 1_200_000,
  variableWaterOpexUsdPerBbl: 2.5,
  capexUsd: 12_000_000,
  royaltyFraction: 0.125,
  taxRate: 0.3,
  discountRate: 0.1,
  economicLimitBpd: 25,
};

const DEFAULT_UQ_PARAMS: UncertaintyParamSpec[] = [
  { name: "poro", target: "poro", distribution: "TRIANGULAR", min: 0.85, max: 1.15, mode: 1.0 },
  { name: "permX", target: "permX", distribution: "LOGNORMAL", min: 0.4, max: 2.5, mean: 1.0, stdDev: 0.35 },
  { name: "wellIndex", target: "wellIndex", distribution: "UNIFORM", min: 0.75, max: 1.25 },
];

function loadDeckOrError(file: string | undefined): { source: string; deck: EclipseDeck; absPath: string } {
  if (!file) {
    throw new CliError("[reservoir] Input deck or JSON file is required.", { exitCode: 1, code: "MISSING_FILE" });
  }
  const absPath = path.resolve(file);
  if (!fs.existsSync(absPath)) {
    throw new CliError(`[reservoir] File not found: ${absPath}`, { exitCode: 1, code: "FILE_NOT_FOUND" });
  }
  const source = fs.readFileSync(absPath, "utf-8");
  return { source, deck: parseEclipse(source, path.basename(absPath)), absPath };
}

function defaultFractures(): DfnFracture[] {
  return [
    { id: "F1", x: 150, y: 150, z: 30, strikeDeg: 35, dipDeg: 82, length: 240, height: 60, apertureMm: 0.45 },
    { id: "F2", x: 250, y: 200, z: 30, strikeDeg: 40, dipDeg: 85, length: 210, height: 55, apertureMm: 0.38 },
    { id: "F3", x: 350, y: 300, z: 45, strikeDeg: 125, dipDeg: 78, length: 160, height: 45, apertureMm: 0.25 },
  ];
}

export const ReservoirCommand: CommandModule<Record<string, unknown>, Record<string, unknown>> = {
  command: "reservoir <action> [file]",
  describe:
    "Run unified 4-pillar reservoir workflows (upscale, hm, uq, surveil, workover, eor, infill, lift, bottleneck, forecast, reserves, fdp, rmp)",
  builder: (yargs) =>
    yargs
      .positional("action", {
        description: "Workflow action to run",
        type: "string",
        choices: [
          "upscale",
          "hm",
          "uq",
          "surveil",
          "workover",
          "eor",
          "infill",
          "lift",
          "bottleneck",
          "forecast",
          "reserves",
          "fdp",
          "rmp",
        ],
        demandOption: true,
      })
      .positional("file", {
        description: "Reservoir deck (.data/.nx/.fcs) or JSON payload",
        type: "string",
      })
      .option("out", { alias: ["o", "output"], description: "Output report path", type: "string" })
      .option("samples", { alias: "s", description: "Monte Carlo / LHS samples (default: 24)", type: "number" })
      .option("days", { alias: "d", description: "Forecast duration in days (default: 730)", type: "number" })
      .option("oilPrice", { description: "Oil price USD/bbl (default: 75)", type: "number" })
      .option("json", { description: "Print structured JSON output", type: "boolean" }),
  handler: async (argv) => {
    const action = String(argv["action"]);
    const file = argv["file"] as string | undefined;
    const out = argv["out"] as string | undefined;
    const samples = (argv["samples"] as number | undefined) ?? 24;
    const days = (argv["days"] as number | undefined) ?? 730;
    const oilPrice = (argv["oilPrice"] as number | undefined) ?? 75.0;
    const asJson = Boolean(argv["json"]);
    const econ: EconomicsAssumptions = { ...DEFAULT_ECON, oilPriceUsdPerBbl: oilPrice };

    switch (action) {
      case "upscale": {
        const fractures =
          file && file.endsWith(".json")
            ? (JSON.parse(fs.readFileSync(path.resolve(file), "utf-8")) as DfnFracture[])
            : defaultFractures();
        const res = upscaleDfnToDualPorosity(fractures, {
          nx: 5,
          ny: 5,
          nz: 2,
          dx: 100,
          dy: 100,
          dz: 40,
          formulation: "kazemi",
        });
        if (asJson) {
          console.log(JSON.stringify(res, null, 2));
        } else {
          console.log(`\n=== DFN -> Dual-Porosity Upscaling (${res.formulation}) ===`);
          console.log(`Avg Fracture Poro: ${(res.avgFracturePoro * 100).toFixed(3)}%`);
          console.log(
            `Avg PermF (X/Y/Z): ${res.avgPermFxMd.toFixed(1)} / ${res.avgPermFyMd.toFixed(1)} / ${res.avgPermFzMd.toFixed(1)} mD`,
          );
          console.log(`Avg Sigma:         ${res.avgSigma.toFixed(5)} 1/ft^2`);
          console.log(`Dominant Strike:   ${res.dominantStrikeDeg.toFixed(1)} deg`);
        }
        break;
      }

      case "hm": {
        const { deck } = loadDeckOrError(file);
        const baseline = solveReservoirDepletion(deck, { totalDays: Math.min(days, 365), stepDays: 30 });
        const obs: HistoryObservation[] = baseline.trajectory.map((step) => ({
          timeDays: step.timeDays,
          oilRate: step.wells.reduce((a, w) => a + w.oilRate, 0) * 0.92,
          waterCut: step.waterCut,
          bhp: step.wells[0]?.bhp ?? step.averagePressure * 0.7,
        }));
        const hmParams: HistoryMatchParamSpec[] = [
          { name: "permX", target: "permX", priorMean: 0.85, priorStd: 0.25, min: 0.3, max: 2.5 },
          { name: "poro", target: "poro", priorMean: 0.95, priorStd: 0.1, min: 0.6, max: 1.3 },
        ];
        const res = runEsMdaHistoryMatch(deck, hmParams, obs, {
          ensembleSize: 16,
          iterations: 3,
          seed: 42,
          totalDays: Math.min(days, 365),
          stepDays: 30,
        });
        if (asJson) {
          console.log(JSON.stringify(res, null, 2));
        } else {
          console.log(`\n=== ES-MDA History Matching ===`);
          console.log(
            `Initial -> Final RMSE: ${res.initialRmse.toFixed(3)} -> ${res.finalRmse.toFixed(3)} (${res.improvementPct.toFixed(1)}% improvement)`,
          );
          console.log(`Calibrated Params:     ${JSON.stringify(res.calibratedParams)}`);
        }
        break;
      }

      case "uq": {
        const { deck } = loadDeckOrError(file);
        const res = runReservoirUqAnalysis(deck, DEFAULT_UQ_PARAMS, { samples, seed: 42, days });
        if (asJson) {
          console.log(JSON.stringify(res, null, 2));
        } else {
          console.log(`\n=== Reservoir UQ & Tornado Sensitivity (${res.samples} LHS samples) ===`);
          console.log(
            `P10 / P50 / P90 Cum Oil: ${res.p10CumOil.toFixed(0)} / ${res.p50CumOil.toFixed(0)} / ${res.p90CumOil.toFixed(0)}`,
          );
          for (const t of res.tornado) {
            console.log(`  - ${t.parameter}: swing=${t.swingOil.toFixed(0)}, rho=${t.rankCorrelation.toFixed(3)}`);
          }
        }
        break;
      }

      case "surveil": {
        const { deck } = loadDeckOrError(file);
        const sim = solveReservoirDepletion(deck, { totalDays: 365, stepDays: 30 });
        const predicted: ProductionObservationPoint[] = [];
        const observed: ProductionObservationPoint[] = [];
        for (const s of sim.trajectory) {
          for (const w of s.wells) {
            predicted.push({
              timeDays: s.timeDays,
              wellName: w.wellName,
              oilRate: w.oilRate,
              waterRate: w.waterRate,
              gasRate: w.gasRate,
              bhp: w.bhp,
            });
            observed.push({
              timeDays: s.timeDays,
              wellName: w.wellName,
              oilRate: w.oilRate * (s.timeDays > 180 ? 0.78 : 0.98),
              waterRate: w.waterRate + (s.timeDays > 180 ? w.oilRate * 0.45 : 5),
              gasRate: w.gasRate,
              bhp: w.bhp,
            });
          }
        }
        const rep = analyzeProductionSurveillance(predicted, observed);
        console.log(
          asJson ? JSON.stringify(rep, null, 2) : `Surveillance wells=${rep.wellCount}, alerts=${rep.alerts.length}`,
        );
        break;
      }

      case "workover": {
        const { deck } = loadDeckOrError(file);
        const firstWell = Array.from(deck.wells.keys())[0] ?? "PROD1";
        const candidates: WorkoverCandidate[] = [
          { id: "WO_ACID", wellName: firstWell, kind: "acidizing", skinAfter: -2.5, capexUsd: 350_000 },
          { id: "WO_REPERF", wellName: firstWell, kind: "reperforation", targetLayers: [1, 2], capexUsd: 550_000 },
          {
            id: "WO_WSO",
            wellName: firstWell,
            kind: "water-shutoff",
            targetLayers: [deck.dimensions.nz],
            capexUsd: 400_000,
          },
        ];
        const res = evaluateWorkoverCandidates(deck, candidates, econ, { totalDays: days, stepDays: 60 });
        console.log(JSON.stringify(res, null, 2));
        break;
      }

      case "eor": {
        const { deck } = loadDeckOrError(file);
        const res = screenEorStrategies(deck, econ, { totalDays: days, stepDays: 60 });
        console.log(JSON.stringify(res, null, 2));
        break;
      }

      case "infill": {
        const { deck } = loadDeckOrError(file);
        const cands: WellTrajectorySpec[] = [
          {
            name: "INFILL_H1",
            kind: "horizontal",
            heelI: 2,
            heelJ: 2,
            heelK: 1,
            toeI: Math.min(deck.dimensions.nx, 5),
            toeJ: Math.min(deck.dimensions.ny, 5),
            toeK: 1,
            azimuthDeg: 130,
            lateralLengthFt: 1500,
            drillingCostUsd: 6_500_000,
          },
          {
            name: "INFILL_V1",
            kind: "vertical",
            heelI: 2,
            heelJ: 2,
            heelK: 1,
            toeI: 2,
            toeJ: 2,
            toeK: deck.dimensions.nz,
            azimuthDeg: 0,
            lateralLengthFt: 150,
            drillingCostUsd: 3_500_000,
          },
        ];
        const res = optimizeInfillPlacement(deck, 40, cands, econ, { totalDays: days, stepDays: 60 });
        console.log(JSON.stringify(res, null, 2));
        break;
      }

      case "lift": {
        const { deck } = loadDeckOrError(file);
        const wells = Array.from(deck.wells.values()).map((w) => ({
          wellName: w.name,
          reservoirPressurePsi: deck.solution.initialPressure ?? 3500,
          productivityIndexBpdPsi: 2.5,
          targetLiquidRateBpd: 2200,
          waterCut: 0.25,
          gorScfStb: 650,
          tvdFt: 7500,
          whpPsi: 250,
          tubingIdIn: 2.992,
        }));
        const res = designArtificialLift(wells, [3500, 3100, 2700, 2350, 2000]);
        console.log(JSON.stringify(res, null, 2));
        break;
      }

      case "bottleneck": {
        if (!file) throw new CliError("[reservoir] Nexus deck required for bottleneck.", { exitCode: 1 });
        const src = fs.readFileSync(path.resolve(file), "utf-8");
        const nxDeck = parseNexus(src, path.basename(file));
        const res = analyzeSurfaceNetworkBottlenecks(nxDeck, { totalDays: 180, stepDays: 30 });
        console.log(JSON.stringify(res, null, 2));
        break;
      }

      case "forecast":
      case "reserves":
      case "fdp":
      case "rmp": {
        const { source, deck } = loadDeckOrError(file);
        const sim = solveReservoirDepletion(deck, { totalDays: days, stepDays: 60 });
        const uq = runReservoirUqAnalysis(deck, DEFAULT_UQ_PARAMS, { samples, seed: 42, days });
        const econRep = computeProbabilisticForecastEconomics(uq.profile, econ);
        if (action === "forecast") {
          console.log(JSON.stringify(econRep, null, 2));
          break;
        }
        const reserves = generateSpePrmsReservesAudit({
          fieldTitle: deck.title || "ReservoirField",
          standard: "SPE-PRMS",
          stoiipBbl: sim.stoiip,
          economicsReport: econRep,
          modelSourceText: source,
          seed: 42,
        });
        if (action === "reserves") {
          writeOrPreviewTextOutput(asJson ? JSON.stringify(reserves, null, 2) : reserves.markdownSummary, out, {
            writtenMessage: (p) => `[reservoir] SPE-PRMS reserves audit written to: ${p}`,
          });
          break;
        }
        if (action === "rmp") {
          const rmp = generateAnnualRmp({
            year: 2027,
            fieldTitle: deck.title || "ReservoirField",
            sensitivities: uq.tornado,
            targetWells: Array.from(deck.wells.keys()),
          });
          writeOrPreviewTextOutput(asJson ? JSON.stringify(rmp, null, 2) : rmp.markdown, out, {
            writtenMessage: (p) => `[reservoir] Annual RMP written to: ${p}`,
          });
          break;
        }
        const eorOptions = screenEorStrategies(deck, econ, { totalDays: days, stepDays: 60 });
        const fdp = generateFdpReport({
          fieldTitle: deck.title || "ReservoirField",
          eorOptions,
          reserves,
          economics: econRep,
        });
        writeOrPreviewTextOutput(asJson ? JSON.stringify(fdp, null, 2) : fdp.markdown, out, {
          writtenMessage: (p) => `[reservoir] Field Development Plan written to: ${p}`,
        });
        break;
      }
    }
  },
};
