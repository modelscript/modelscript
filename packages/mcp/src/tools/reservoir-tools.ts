// SPDX-License-Identifier: AGPL-3.0-or-later

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { parseEclipse, solveReservoirDepletion } from "@modelscript/eclipse";
import {
  computeProbabilisticForecastEconomics,
  designArtificialLift,
  evaluateWorkoverCandidates,
  generateAnnualRmp,
  generateFdpReport,
  generateSpePrmsReservesAudit,
  runEsMdaHistoryMatch,
  runReservoirUqAnalysis,
  screenEorStrategies,
  upscaleDfnToDualPorosity,
  type DfnFracture,
  type EconomicsAssumptions,
  type HistoryMatchParamSpec,
  type UncertaintyParamSpec,
  type WorkoverCandidate,
} from "@modelscript/reservoir";
import { z } from "zod";
import { withSandbox } from "../sandbox.js";
import type { ServerContext } from "../types.js";
import { getErrorMessage, jsonToolResult, resolveSourceOrWorkspaceFile } from "./shared.js";

const DEFAULT_ECON: EconomicsAssumptions = {
  oilPriceUsdPerBbl: 75,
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

export function registerReservoirTools(server: McpServer, _ctx: ServerContext): void {
  server.tool(
    "reservoir_upscale_dfn",
    "Upscale Discrete Fracture Network (DFN) data into dual-porosity/dual-permeability grid properties (Oda crack tensor + Kazemi/Gilman-Kazemi/Coats sigma) and emit ECLIPSE/CMG snippets.",
    {
      fractures: z.array(
        z.object({
          id: z.string(),
          x: z.number(),
          y: z.number(),
          z: z.number(),
          strikeDeg: z.number(),
          dipDeg: z.number(),
          length: z.number(),
          height: z.number(),
          apertureMm: z.number(),
          permeabilityMd: z.number().optional(),
        }),
      ),
      nx: z.number().int().positive(),
      ny: z.number().int().positive(),
      nz: z.number().int().positive(),
      dx: z.number().positive(),
      dy: z.number().positive(),
      dz: z.number().positive(),
      formulation: z.enum(["kazemi", "gilman-kazemi", "coats"]).optional(),
    },
    withSandbox("reservoir_upscale_dfn", async ({ fractures, nx, ny, nz, dx, dy, dz, formulation }) => {
      try {
        const res = upscaleDfnToDualPorosity(fractures as DfnFracture[], {
          nx,
          ny,
          nz,
          dx,
          dy,
          dz,
          formulation,
        });
        return jsonToolResult({ ...res });
      } catch (err: unknown) {
        return jsonToolResult({ error: getErrorMessage(err) }, true);
      }
    }),
  );

  server.tool(
    "reservoir_history_match",
    "Run ES-MDA (Ensemble Smoother with Multiple Data Assimilation) history matching on an ECLIPSE reservoir deck against historical well observations.",
    {
      source: z.string().describe("ECLIPSE .DATA deck source or workspace file path"),
      observations: z.array(
        z.object({
          timeDays: z.number(),
          wellName: z.string().optional(),
          oilRate: z.number().optional(),
          waterCut: z.number().optional(),
          gor: z.number().optional(),
          bhp: z.number().optional(),
        }),
      ),
      ensembleSize: z.number().int().positive().optional(),
      iterations: z.number().int().positive().optional(),
      seed: z.number().int().optional(),
    },
    withSandbox("reservoir_history_match", async ({ source, observations, ensembleSize, iterations, seed }) => {
      try {
        const content = resolveSourceOrWorkspaceFile(source);
        const deck = parseEclipse(content);
        const params: HistoryMatchParamSpec[] = [
          { name: "permX", target: "permX", priorMean: 0.9, priorStd: 0.25, min: 0.25, max: 3.0 },
          { name: "poro", target: "poro", priorMean: 0.95, priorStd: 0.1, min: 0.6, max: 1.3 },
        ];
        const res = runEsMdaHistoryMatch(deck, params, observations, {
          ensembleSize: ensembleSize ?? 16,
          iterations: iterations ?? 3,
          seed: seed ?? 42,
        });
        return jsonToolResult({ ...res });
      } catch (err: unknown) {
        return jsonToolResult({ error: getErrorMessage(err) }, true);
      }
    }),
  );

  server.tool(
    "reservoir_screen_eor",
    "Screen EOR/IOR strategies (waterflood, miscible CO2, WAG, thermal steam) for sweep efficiency, fracture-bypass ratio, and NPV.",
    {
      source: z.string().describe("ECLIPSE .DATA deck source or workspace file path"),
      oilPriceUsdPerBbl: z.number().positive().optional(),
      totalDays: z.number().positive().optional(),
    },
    withSandbox("reservoir_screen_eor", async ({ source, oilPriceUsdPerBbl, totalDays }) => {
      try {
        const deck = parseEclipse(resolveSourceOrWorkspaceFile(source));
        const econ: EconomicsAssumptions = {
          ...DEFAULT_ECON,
          oilPriceUsdPerBbl: oilPriceUsdPerBbl ?? DEFAULT_ECON.oilPriceUsdPerBbl,
        };
        return jsonToolResult({
          strategies: screenEorStrategies(deck, econ, { totalDays: totalDays ?? 730, stepDays: 60 }),
        });
      } catch (err: unknown) {
        return jsonToolResult({ error: getErrorMessage(err) }, true);
      }
    }),
  );

  server.tool(
    "reservoir_eval_workover",
    "Evaluate well intervention and workover candidates (water/gas shutoff, acidizing, reperforation) for incremental oil, water-cut reduction, and NPV.",
    {
      source: z.string().describe("ECLIPSE .DATA deck source or workspace file path"),
      candidates: z.array(
        z.object({
          id: z.string(),
          wellName: z.string(),
          kind: z.enum(["water-shutoff", "gas-shutoff", "acidizing", "reperforation"]),
          targetLayers: z.array(z.number().int().positive()).optional(),
          skinAfter: z.number().optional(),
          capexUsd: z.number().nonnegative(),
        }),
      ),
      oilPriceUsdPerBbl: z.number().positive().optional(),
    },
    withSandbox("reservoir_eval_workover", async ({ source, candidates, oilPriceUsdPerBbl }) => {
      try {
        const deck = parseEclipse(resolveSourceOrWorkspaceFile(source));
        const econ: EconomicsAssumptions = {
          ...DEFAULT_ECON,
          oilPriceUsdPerBbl: oilPriceUsdPerBbl ?? DEFAULT_ECON.oilPriceUsdPerBbl,
        };
        return jsonToolResult({
          candidates: evaluateWorkoverCandidates(deck, candidates as WorkoverCandidate[], econ),
        });
      } catch (err: unknown) {
        return jsonToolResult({ error: getErrorMessage(err) }, true);
      }
    }),
  );

  server.tool(
    "reservoir_design_lift",
    "Design PROSPER-compatible artificial lift (ESP or Gas-Lift) with VFPPROD tables and lift-onset year detection.",
    {
      wells: z.array(
        z.object({
          wellName: z.string(),
          reservoirPressurePsi: z.number().positive(),
          productivityIndexBpdPsi: z.number().positive(),
          targetLiquidRateBpd: z.number().positive(),
          waterCut: z.number().min(0).max(1),
          gorScfStb: z.number().nonnegative(),
          tvdFt: z.number().positive(),
          whpPsi: z.number().nonnegative(),
          tubingIdIn: z.number().positive(),
        }),
      ),
      reservoirPressureTrajectoryPsi: z.array(z.number().positive()).optional(),
    },
    withSandbox("reservoir_design_lift", async ({ wells, reservoirPressureTrajectoryPsi }) => {
      try {
        return jsonToolResult({ designs: designArtificialLift(wells, reservoirPressureTrajectoryPsi) });
      } catch (err: unknown) {
        return jsonToolResult({ error: getErrorMessage(err) }, true);
      }
    }),
  );

  server.tool(
    "reservoir_audit_reserves",
    "Run P10/P50/P90 LHS UQ + economics and generate an Ed25519-signed SPE-PRMS / SEC 1P/2P/3P reserves audit report.",
    {
      source: z.string().describe("ECLIPSE .DATA deck source or workspace file path"),
      standard: z.enum(["SPE-PRMS", "SEC"]).optional(),
      samples: z.number().int().positive().optional(),
      days: z.number().positive().optional(),
      oilPriceUsdPerBbl: z.number().positive().optional(),
    },
    withSandbox("reservoir_audit_reserves", async ({ source, standard, samples, days, oilPriceUsdPerBbl }) => {
      try {
        const content = resolveSourceOrWorkspaceFile(source);
        const deck = parseEclipse(content);
        const sim = solveReservoirDepletion(deck, { totalDays: days ?? 730, stepDays: 60 });
        const uq = runReservoirUqAnalysis(deck, DEFAULT_UQ_PARAMS, {
          samples: samples ?? 18,
          seed: 42,
          days: days ?? 730,
        });
        const econRep = computeProbabilisticForecastEconomics(uq.profile, {
          ...DEFAULT_ECON,
          oilPriceUsdPerBbl: oilPriceUsdPerBbl ?? DEFAULT_ECON.oilPriceUsdPerBbl,
        });
        const audit = generateSpePrmsReservesAudit({
          fieldTitle: deck.title || "ReservoirField",
          standard: standard ?? "SPE-PRMS",
          stoiipBbl: sim.stoiip,
          economicsReport: econRep,
          modelSourceText: content,
          seed: 42,
        });
        return jsonToolResult({ ...audit });
      } catch (err: unknown) {
        return jsonToolResult({ error: getErrorMessage(err) }, true);
      }
    }),
  );

  server.tool(
    "reservoir_generate_fdp_rmp",
    "Generate an executive Field Development Plan (FDP) and Value-of-Information Annual Reservoir Management Plan (RMP).",
    {
      source: z.string().describe("ECLIPSE .DATA deck source or workspace file path"),
      year: z.number().int().optional(),
      samples: z.number().int().positive().optional(),
      days: z.number().positive().optional(),
    },
    withSandbox("reservoir_generate_fdp_rmp", async ({ source, year, samples, days }) => {
      try {
        const content = resolveSourceOrWorkspaceFile(source);
        const deck = parseEclipse(content);
        const sim = solveReservoirDepletion(deck, { totalDays: days ?? 730, stepDays: 60 });
        const uq = runReservoirUqAnalysis(deck, DEFAULT_UQ_PARAMS, {
          samples: samples ?? 16,
          seed: 42,
          days: days ?? 730,
        });
        const economics = computeProbabilisticForecastEconomics(uq.profile, DEFAULT_ECON);
        const reserves = generateSpePrmsReservesAudit({
          fieldTitle: deck.title || "ReservoirField",
          standard: "SPE-PRMS",
          stoiipBbl: sim.stoiip,
          economicsReport: economics,
          modelSourceText: content,
          seed: 42,
        });
        const eorOptions = screenEorStrategies(deck, DEFAULT_ECON, { totalDays: days ?? 730, stepDays: 60 });
        const fdp = generateFdpReport({
          fieldTitle: deck.title || "ReservoirField",
          eorOptions,
          reserves,
          economics,
        });
        const rmp = generateAnnualRmp({
          year: year ?? 2027,
          fieldTitle: deck.title || "ReservoirField",
          sensitivities: uq.tornado,
          targetWells: Array.from(deck.wells.keys()),
        });
        return jsonToolResult({ fdp, rmp });
      } catch (err: unknown) {
        return jsonToolResult({ error: getErrorMessage(err) }, true);
      }
    }),
  );
}
