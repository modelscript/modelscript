// SPDX-License-Identifier: AGPL-3.0-or-later

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  exportRichFactoryUsda,
  exportTimeSampledFactoryUsda,
  extractStepBrepFeatures,
  toManufacturingAssemblySpec,
  type RichFactoryRobotCycle,
  type RichFactoryStationPlacement,
  type SimReadyAssetKind,
  type UsdTimeSampledTransform,
} from "@modelscript/cad";
import {
  compileFactoryAnimationBundle,
  createReferenceDroneAssemblySpec,
  exportFactoryLayoutToAml,
  exportFactoryLayoutToUsda,
  extractProductSpecFromStepAndQif,
  extractProductSpecFromSysmlAndBom,
  fitDistribution,
  getExpandedIndustrialCatalog,
  getIndustrialMachineFootprint,
  optimizeFactoryLayout,
  placeFactoryCells,
  routeFactoryMaterialHandling,
  runHybridFactorySimulation,
  runReplicatedExperiment,
  specializeProcessPlan,
  synthesizeAbstractProcessPlan,
  validateFactoryDrc,
  type AbstractProcessPlan,
  type BrownfieldObstacle,
  type FactoryAnimationBundle,
  type FactoryFloorShell,
  type FactoryFlowEdge,
  type FactoryLayoutModel,
  type FactoryStationInput,
  type FittedDistribution,
  type HybridAssemblyMerge,
  type HybridFlowEdge,
  type HybridStationSpec,
  type MachineFootprintSpec,
  type PlacedRobot,
  type PlacedStation,
  type ProductAssemblySpec,
  type ProductFeatureSpec,
  type ProductPartSpec,
  type ReplicatedExperimentResult,
  type SpecializedFactoryPlan,
  type SpecializedStationAllocation,
  type UmpBinding,
} from "@modelscript/manufacturing";
import type { ManufacturingFidelity, ModelScriptManifest } from "@modelscript/runtime";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { withSandbox } from "../sandbox.js";
import type { ServerContext } from "../types.js";
import { getErrorMessage, resolveWorkspacePath } from "./shared.js";

function resolveAssemblySpec(
  assemblyInput: "reference" | Record<string, unknown> | undefined,
  targetUnitsPerYear?: number,
): ProductAssemblySpec {
  const base: ProductAssemblySpec =
    !assemblyInput || assemblyInput === "reference"
      ? createReferenceDroneAssemblySpec()
      : (assemblyInput as unknown as ProductAssemblySpec);

  if (typeof targetUnitsPerYear === "number" && Number.isFinite(targetUnitsPerYear) && targetUnitsPerYear > 0) {
    const units = Math.floor(targetUnitsPerYear);
    return {
      ...base,
      targetUnitsPerYear: units,
      parts: base.parts.map((part) => ({ ...part, annualVolume: units })),
    };
  }
  return base;
}

function specializeWithExpandedCatalog(
  abstractPlan: AbstractProcessPlan,
  options?: { targetOee?: number | undefined; fidelity?: ManufacturingFidelity | undefined },
): { specializedPlan: SpecializedFactoryPlan; catalogSize: number } {
  const catalog = getExpandedIndustrialCatalog();
  const catalogMaterials = catalog.filter((m) => m.manufacturing?.kind === "material");
  const catalogTools = catalog.filter((m) => m.manufacturing?.kind === "tool");
  const specializedPlan = specializeProcessPlan(abstractPlan, {
    catalogMaterials,
    catalogTools,
    targetOee: options?.targetOee,
    fidelity: options?.fidelity,
  });
  return { specializedPlan, catalogSize: catalog.length };
}

function mergeBrepPartsWithQif(
  brepParts: readonly ProductPartSpec[],
  qifParts: readonly ProductPartSpec[],
  hasQifXml: boolean,
): ProductPartSpec[] {
  return brepParts.map((part, idx) => {
    const qifPart = qifParts[idx] ?? qifParts[0];
    if (!qifPart) return part;

    const materialHint =
      part.materialHint === "Al-7075-T6" && qifPart.materialHint !== "Al-7075-T6"
        ? qifPart.materialHint
        : part.materialHint;

    if (!hasQifXml) {
      return { ...part, materialHint };
    }

    const qifFeatures = qifPart.features.filter((f) => f.qifCharacteristicId !== undefined);
    if (qifFeatures.length === 0) {
      return { ...part, materialHint };
    }

    const mergedFeatures: ProductFeatureSpec[] = part.features.map((f) => ({ ...f }));
    for (const qf of qifFeatures) {
      const matchIdx = mergedFeatures.findIndex(
        (f) => f.qifCharacteristicId === undefined && (f.kind === qf.kind || f.kind === "planar_face"),
      );
      const existing = matchIdx >= 0 ? mergedFeatures[matchIdx] : undefined;
      if (existing) {
        mergedFeatures[matchIdx] = {
          ...existing,
          kind: existing.kind === "planar_face" ? qf.kind : existing.kind,
          nominalMm: qf.nominalMm,
          tolerancePlusMm: Math.min(existing.tolerancePlusMm, qf.tolerancePlusMm),
          toleranceMinusMm: Math.min(existing.toleranceMinusMm, qf.toleranceMinusMm),
          qifCharacteristicId: qf.qifCharacteristicId,
          ...(qf.targetRoughnessRaUm !== undefined
            ? { targetRoughnessRaUm: qf.targetRoughnessRaUm }
            : existing.targetRoughnessRaUm !== undefined
              ? { targetRoughnessRaUm: existing.targetRoughnessRaUm }
              : {}),
        };
      } else {
        mergedFeatures.push({ ...qf });
      }
    }

    let tightestTol = Infinity;
    let minRa = Infinity;
    for (const f of mergedFeatures) {
      const t = Math.min(Math.abs(f.tolerancePlusMm), Math.abs(f.toleranceMinusMm));
      if (t > 0 && t < tightestTol) tightestTol = t;
      if (f.targetRoughnessRaUm !== undefined && f.targetRoughnessRaUm > 0 && f.targetRoughnessRaUm < minRa) {
        minRa = f.targetRoughnessRaUm;
      }
    }

    return {
      ...part,
      materialHint,
      features: mergedFeatures,
      tightestToleranceMm: Number.isFinite(tightestTol) ? tightestTol : part.tightestToleranceMm,
      targetRoughnessRaUm: Number.isFinite(minRa) ? minRa : part.targetRoughnessRaUm,
    };
  });
}

async function extractAssemblyFromStepAndQif(args: {
  assemblyName?: string | undefined;
  stepText?: string | undefined;
  qifXml?: string | undefined;
  targetUnitsPerYear?: number | undefined;
  useBrepOcct?: boolean | undefined;
}): Promise<{ assembly: ProductAssemblySpec; brepOcctUsed?: boolean }> {
  const stepQifSpec = extractProductSpecFromStepAndQif({
    assemblyName: args.assemblyName ?? "STEP-QIF Assembly",
    stepText: args.stepText,
    qifXml: args.qifXml,
    targetUnitsPerYear: args.targetUnitsPerYear,
  });

  if (args.stepText === undefined) {
    return { assembly: stepQifSpec };
  }
  if (args.useBrepOcct === false) {
    return { assembly: stepQifSpec, brepOcctUsed: false };
  }

  try {
    const brep = await extractStepBrepFeatures(args.stepText);
    const brepSpec = toManufacturingAssemblySpec(brep, {
      annualVolume: args.targetUnitsPerYear,
    });
    if (brepSpec.parts.length === 0) {
      return { assembly: stepQifSpec, brepOcctUsed: false };
    }

    const parts = mergeBrepPartsWithQif(
      brepSpec.parts as unknown as ProductPartSpec[],
      stepQifSpec.parts,
      args.qifXml !== undefined,
    );
    const assembly: ProductAssemblySpec = {
      assemblyId: args.assemblyName ? stepQifSpec.assemblyId : brepSpec.assemblyId,
      name: args.assemblyName ?? brepSpec.name,
      targetUnitsPerYear: brepSpec.targetUnitsPerYear,
      shiftsPerDay: brepSpec.shiftsPerDay,
      operatingDaysPerYear: brepSpec.operatingDaysPerYear,
      parts,
      joins: brepSpec.joins.length > 0 ? [...brepSpec.joins] : stepQifSpec.joins,
    };
    return { assembly, brepOcctUsed: brep.occtUsed };
  } catch {
    return { assembly: stepQifSpec, brepOcctUsed: false };
  }
}

function buildFootprintForAllocation(alloc: SpecializedStationAllocation): MachineFootprintSpec {
  try {
    return getIndustrialMachineFootprint(alloc.toolManifest.name);
  } catch {
    const workVol = alloc.toolManifest.manufacturing?.envelope?.workVolumeMm;
    const baseW = workVol ? Math.max(1400, Math.min(3200, workVol[0] + 1000)) : 1800;
    const baseD = workVol ? Math.max(1400, Math.min(2800, workVol[1] + 900)) : 1600;
    const baseH = workVol ? Math.max(2000, Math.min(3200, workVol[2] + 1400)) : 2300;
    const kind = alloc.umpKind.toLowerCase();

    return {
      widthMm: baseW,
      depthMm: baseD,
      heightMm: baseH,
      operatorClearanceMm: 1000,
      maintenanceClearanceMm: 500,
      powerKw: alloc.footprintPowerKw,
      ...(kind === "cnc" || kind === "inspect" ? { compressedAirLpm: 180 } : {}),
      ...(kind === "lpbf" || kind === "heat-treat" ? { inertGas: true } : {}),
      ...(kind === "lpbf" ? { exhaustCfm: 400 } : {}),
    };
  }
}

function buildStationsAndFlows(
  abstractPlan: AbstractProcessPlan,
  specializedPlan: SpecializedFactoryPlan,
): { stations: FactoryStationInput[]; flows: FactoryFlowEdge[] } {
  const stations: FactoryStationInput[] = specializedPlan.allocations.map((alloc) => ({
    stationId: alloc.stepId,
    label: `${alloc.partId}: ${alloc.idealArchetype.label}`,
    umpKind: alloc.umpKind,
    machinePackage: alloc.toolManifest.name,
    count: alloc.requiredMachines,
    footprint: buildFootprintForAllocation(alloc),
  }));

  const partsPerHour = Math.max(1, Number((3600 / Math.max(1, specializedPlan.taktTimeSec)).toFixed(2)));
  const flows: FactoryFlowEdge[] = [];
  for (const step of abstractPlan.steps) {
    for (const depId of step.dependsOn) {
      flows.push({
        fromStationId: depId,
        toStationId: step.stepId,
        partsPerHour,
      });
    }
  }

  return { stations, flows };
}

function buildBindingForAllocation(alloc: SpecializedStationAllocation): UmpBinding {
  const materials: Record<string, ModelScriptManifest> = {};
  const tools: Record<string, ModelScriptManifest> = {};
  for (const [slot, req] of Object.entries(alloc.umpManifest.manufacturing?.requires ?? {})) {
    if (req.kind === "material") {
      materials[slot] = alloc.materialManifest;
    } else if (req.kind === "tool") {
      tools[slot] = alloc.toolManifest;
    }
  }
  return {
    ump: alloc.umpManifest,
    materials,
    tools,
  };
}

function defaultParametersForAllocation(
  alloc: SpecializedStationAllocation,
): Record<string, number | string | boolean> {
  switch (alloc.umpKind) {
    case "lpbf":
      return {
        laserPowerW: 280,
        scanSpeedMmS: 1200,
        hatchSpacingMm: 0.14,
        layerThicknessMm: 0.03,
        buildVolumeMm3: 44500,
      };
    case "heat-treat":
      return {
        soakTempK: 1003,
        soakTimeMin: 120,
        rampRateKMin: 10,
      };
    case "cnc":
      return {
        spindleRpm: 4500,
        feedMmMin: 600,
        axialDepthMm: 1.2,
        radialDepthMm: 4.0,
        volumeToRemoveMm3: 2500,
      };
    case "molding":
      return {
        projectedAreaCm2: 45,
        cavityPressureMpa: 65,
        shotVolumeCm3: 32,
        injectionRateCm3S: 35,
        wallThicknessMm: 2.0,
      };
    case "forming":
      return {
        blankAreaMm2: 12000,
        sheetThicknessMm: 2.0,
        bendLengthMm: 120,
        bendRadiusMm: 6.0,
        strokesPerMin: 24,
      };
    case "joining":
      return alloc.idealArchetype.archetypeId === "IdealReflowOven"
        ? { conveyorSpeedMmMin: 750, heatedLengthMm: 3200, peakTempK: 518.15 }
        : { conveyorSpeedMmMin: 1500, heatedLengthMm: 600, peakTempK: 485 };
    default:
      return { cycleTimeSec: alloc.cycleTimeSec, powerKw: alloc.footprintPowerKw };
  }
}

function buildHybridStations(specializedPlan: SpecializedFactoryPlan, capacityScale = 1): HybridStationSpec[] {
  return specializedPlan.allocations.map((alloc) => ({
    stationId: alloc.stepId,
    name: `${alloc.partId} (${alloc.umpKind})`,
    binding: buildBindingForAllocation(alloc),
    parameters: defaultParametersForAllocation(alloc),
    parallelMachines: Math.max(1, alloc.requiredMachines * capacityScale),
    mtbfHours: 40,
    mttrMinutes: 15,
    toolChangeoverSec: alloc.umpKind === "cnc" ? 60 : 30,
  }));
}

function hexColorToRgb01(hex: string): [number, number, number] {
  const clean = hex.replace(/^#/, "");
  if (clean.length !== 6) return [0.4, 0.45, 0.55];
  const r = parseInt(clean.slice(0, 2), 16);
  const g = parseInt(clean.slice(2, 4), 16);
  const b = parseInt(clean.slice(4, 6), 16);
  if (!Number.isFinite(r) || !Number.isFinite(g) || !Number.isFinite(b)) {
    return [0.4, 0.45, 0.55];
  }
  return [Number((r / 255).toFixed(3)), Number((g / 255).toFixed(3)), Number((b / 255).toFixed(3))];
}

function mapStationToSimReadyAssetKind(station: PlacedStation): SimReadyAssetKind {
  const pkg = station.machinePackage.toLowerCase();
  const ump = station.umpKind.toLowerCase();

  if (pkg.includes("5axis") || pkg.includes("dmu50") || pkg.includes("a51nx")) return "cnc-5axis";
  if (pkg.includes("lpbf") || pkg.includes("slm") || pkg.includes("eos") || ump === "lpbf") return "lpbf-printer";
  if (pkg.includes("furnace") || ump === "heat-treat") return "vacuum-furnace";
  if (pkg.includes("molding") || pkg.includes("arburg") || pkg.includes("engel") || ump === "molding") {
    return "injection-molder";
  }
  if (pkg.includes("press") || pkg.includes("schuler") || pkg.includes("amada") || ump === "forming") {
    return "stamping-press";
  }
  if (pkg.includes("reflow") || pkg.includes("heller") || pkg.includes("fuji") || pkg.includes("smt")) {
    return "smt-reflow";
  }
  if (
    pkg.includes("weld") ||
    pkg.includes("kuka") ||
    pkg.includes("fanuc") ||
    pkg.includes("atlas") ||
    ump === "joining"
  ) {
    return "robot-6dof";
  }
  return "cnc-3axis";
}

function buildRichStations(stations: readonly PlacedStation[]): RichFactoryStationPlacement[] {
  return stations.map((st) => ({
    stationId: st.instanceId,
    assetKind: mapStationToSimReadyAssetKind(st),
    positionMm: st.positionMm,
  }));
}

function buildRichRobots(robots: readonly PlacedRobot[], stations: readonly PlacedStation[]): RichFactoryRobotCycle[] {
  const byInstanceId = new Map<string, PlacedStation>(stations.map((s) => [s.instanceId, s]));
  return robots.map((robot) => {
    const served = robot.servedStationIds
      .map((id) => byInstanceId.get(id))
      .filter((s): s is PlacedStation => s !== undefined);
    const first = served[0];
    const last = served[served.length - 1];
    const pickMm: readonly [number, number, number] = first
      ? [first.positionMm[0], first.positionMm[1], 750]
      : [robot.positionMm[0] - 800, robot.positionMm[1], 750];
    const placeMm: readonly [number, number, number] =
      served.length > 1 && last
        ? [last.positionMm[0], last.positionMm[1], 750]
        : [robot.positionMm[0] + 800, robot.positionMm[1], 750];

    return {
      robotId: robot.robotId,
      baseMm: robot.positionMm,
      pickMm,
      placeMm,
      sampleCount: 9,
      assetKind: "robot-6dof",
    };
  });
}

function bundleToUsdInput(
  bundle: FactoryAnimationBundle,
  fps: number,
): Parameters<typeof exportTimeSampledFactoryUsda>[0] {
  const stageName = bundle.factoryId.replace(/[^A-Za-z0-9_]/g, "_") || "FactoryStage";
  const animatedPrims: UsdTimeSampledTransform[] = bundle.tracks.map((track) => ({
    primPath: `/${stageName}/${track.entityKind}/${track.entityId}`,
    pbrColorRgb: hexColorToRgb01(track.keyframes[0]?.colorHex ?? "#64748B"),
    metallic: track.entityKind === "station" || track.entityKind === "robot" ? 0.7 : 0.25,
    roughness: 0.4,
    samples: track.keyframes.map((kf) => ({
      timeSec: kf.timeSec,
      translateMm: kf.positionMm,
      rotateDeg: kf.rotationDeg,
    })),
  }));

  return {
    stageName,
    fps,
    durationSec: bundle.durationSec,
    animatedPrims,
  };
}

/**
 * Registers factory-scale CAPP synthesis, spatial placement/routing/DRC, hybrid DES+UMP
 * simulation, capacity/CONWIP optimization, and time-sampled OpenUSD animation MCP tools.
 */
export function registerFactoryTools(server: McpServer, _ctx: ServerContext): void {
  server.tool(
    "factory_design_from_assembly",
    "Extracts features from 'reference', STEP/QIF, or SysML/BOM inputs, synthesizes a DIN 8580 / QIF abstract process plan, and specializes it into validated machine allocations.",
    {
      assembly: z
        .union([z.literal("reference"), z.record(z.string(), z.unknown())])
        .optional()
        .describe("ProductAssemblySpec object or 'reference' for the 3-part drone assembly"),
      assemblyName: z.string().optional().describe("Assembly name when extracting from STEP/QIF or SysML/BOM"),
      stepText: z.string().optional().describe("STEP AP242/AP214 source text for feature extraction"),
      qifXml: z.string().optional().describe("QIF 3.0 XML metrology tolerances for feature extraction"),
      sysmlText: z.string().optional().describe("SysML v2 part/connect model text for feature extraction"),
      bomRows: z
        .array(
          z.object({
            partNumber: z.string(),
            material: z.string(),
            annualVolume: z.number().positive().optional(),
            kind: z.enum(["metal", "polymer", "sheet", "pcb"]).optional(),
          }),
        )
        .optional()
        .describe("Optional BOM rows merged with SysML v2 extraction"),
      targetUnitsPerYear: z.number().positive().optional().describe("Target annual production volume"),
      targetOee: z.number().min(0.05).max(1).optional().describe("Target OEE for machine sizing (default: 0.85)"),
      fidelity: z
        .enum(["L0-dae", "L1-cosim", "L2-continuum", "L3-surrogate"])
        .optional()
        .describe("UMP specialization fidelity (default: L0-dae)"),
      useBrepOcct: z
        .boolean()
        .optional()
        .describe("Use OpenCascade B-Rep feature extraction when stepText is provided (default: true)"),
    },
    withSandbox("factory_design_from_assembly", async (args) => {
      try {
        let assembly: ProductAssemblySpec;
        let brepOcctUsed: boolean | undefined;
        if (args.stepText !== undefined || args.qifXml !== undefined) {
          const extracted = await extractAssemblyFromStepAndQif({
            assemblyName: args.assemblyName,
            stepText: args.stepText,
            qifXml: args.qifXml,
            targetUnitsPerYear: args.targetUnitsPerYear,
            useBrepOcct: args.useBrepOcct,
          });
          assembly = extracted.assembly;
          brepOcctUsed = extracted.brepOcctUsed;
        } else if (args.sysmlText !== undefined) {
          assembly = extractProductSpecFromSysmlAndBom({
            assemblyName: args.assemblyName ?? "SysML-BOM Assembly",
            sysmlText: args.sysmlText,
            bomRows: args.bomRows,
            targetUnitsPerYear: args.targetUnitsPerYear,
          });
        } else {
          assembly = resolveAssemblySpec(args.assembly, args.targetUnitsPerYear);
        }

        const abstractPlan = synthesizeAbstractProcessPlan(assembly);
        const { specializedPlan, catalogSize } = specializeWithExpandedCatalog(abstractPlan, {
          targetOee: args.targetOee,
          fidelity: args.fidelity,
        });

        return {
          content: [
            {
              type: "text" as const,
              text: JSON.stringify(
                {
                  assembly,
                  abstractPlan,
                  specializedPlan,
                  ...(brepOcctUsed !== undefined ? { brepOcctUsed } : {}),
                  catalogSize,
                },
                null,
                2,
              ),
            },
          ],
        };
      } catch (err: unknown) {
        return {
          content: [{ type: "text" as const, text: `factory_design_from_assembly error: ${getErrorMessage(err)}` }],
          isError: true,
        };
      }
    }),
  );

  server.tool(
    "factory_place_and_route",
    "Places factory cells in topological flow order, routes Fanuc tending robots & collision-free AGV paths, checks physical/power/aisle DRC rules, and optionally exports USDA/AML.",
    {
      factoryId: z.string().optional().describe("Override factory layout identifier"),
      assembly: z
        .union([z.literal("reference"), z.record(z.string(), z.unknown())])
        .optional()
        .describe("ProductAssemblySpec or 'reference' to derive stations and flows"),
      stations: z
        .array(z.record(z.string(), z.unknown()))
        .optional()
        .describe("Optional explicit FactoryStationInput[] override"),
      flows: z
        .array(
          z.object({
            fromStationId: z.string(),
            toStationId: z.string(),
            partsPerHour: z.number().positive(),
          }),
        )
        .optional()
        .describe("Optional explicit FactoryFlowEdge[] override"),
      shell: z.record(z.string(), z.unknown()).optional().describe("Optional FactoryFloorShell envelope constraints"),
      targetUnitsPerYear: z.number().positive().optional().describe("Annual production volume override"),
      exportUsda: z.boolean().optional().describe("Include SimReady OpenUSD (#usda 1.0) output (default: false)"),
      exportAml: z.boolean().optional().describe("Include AutomationML CAEX 2.15 XML output (default: false)"),
      optimize: z
        .boolean()
        .optional()
        .describe(
          "Run simulated-annealing layout optimization to minimize material-handling distance (default: false)",
        ),
      obstacles: z
        .array(
          z.object({
            id: z.string(),
            kind: z.enum(["column", "dock", "utility", "restricted"]),
            xMm: z.number(),
            yMm: z.number(),
            widthMm: z.number(),
            depthMm: z.number(),
          }),
        )
        .optional()
        .describe("Optional brownfield obstacles (columns, docks, utilities, restricted zones) to avoid"),
    },
    withSandbox("factory_place_and_route", async (args) => {
      try {
        let stations: FactoryStationInput[];
        let flows: FactoryFlowEdge[];
        let derivedFactoryId: string;

        if (args.stations && args.stations.length > 0) {
          stations = args.stations as unknown as FactoryStationInput[];
          flows = args.flows ?? [];
          derivedFactoryId = args.factoryId ?? "custom-factory";
        } else {
          const assembly = resolveAssemblySpec(args.assembly, args.targetUnitsPerYear);
          const abstractPlan = synthesizeAbstractProcessPlan(assembly);
          const specializedPlan = specializeProcessPlan(abstractPlan);
          const built = buildStationsAndFlows(abstractPlan, specializedPlan);
          stations = built.stations;
          flows = args.flows ?? built.flows;
          derivedFactoryId = args.factoryId ?? assembly.assemblyId;
        }

        const placed = placeFactoryCells({
          factoryId: derivedFactoryId,
          stations,
          flows,
          shell: args.shell as FactoryFloorShell | undefined,
        });

        let layoutBase: FactoryLayoutModel = placed;
        let optimization:
          | {
              initialScore: number;
              optimizedScore: number;
              improvementPct: number;
              acceptedMoves: number;
              obstacleViolations: number;
              drcViolations: number;
            }
          | undefined;

        const hasObstacles = args.obstacles !== undefined && args.obstacles.length > 0;
        if (args.optimize === true || hasObstacles) {
          const explicitShell: FactoryFloorShell = (args.shell as FactoryFloorShell | undefined) ?? placed.shell;
          const optResult = optimizeFactoryLayout(stations, flows, explicitShell, {
            obstacles: args.obstacles as BrownfieldObstacle[] | undefined,
          });
          layoutBase = {
            ...optResult.optimizedLayout,
            factoryId: derivedFactoryId,
          };
          optimization = {
            initialScore: optResult.initialScore,
            optimizedScore: optResult.optimizedScore,
            improvementPct: optResult.improvementPct,
            acceptedMoves: optResult.acceptedMoves,
            obstacleViolations: optResult.obstacleViolations,
            drcViolations: optResult.drcViolations,
          };
        }

        const layout: FactoryLayoutModel = routeFactoryMaterialHandling(layoutBase, flows);
        const drcViolations = validateFactoryDrc(layout);
        const usda = args.exportUsda ? exportFactoryLayoutToUsda(layout) : undefined;
        const aml = args.exportAml ? exportFactoryLayoutToAml(layout) : undefined;

        return {
          content: [
            {
              type: "text" as const,
              text: JSON.stringify(
                {
                  layout,
                  drcValid: drcViolations.filter((v) => v.severity === "error").length === 0,
                  drcViolations,
                  ...(optimization !== undefined ? { optimization } : {}),
                  ...(usda !== undefined ? { usda } : {}),
                  ...(aml !== undefined ? { aml } : {}),
                },
                null,
                2,
              ),
            },
          ],
        };
      } catch (err: unknown) {
        return {
          content: [{ type: "text" as const, text: `factory_place_and_route error: ${getErrorMessage(err)}` }],
          isError: true,
        };
      }
    }),
  );

  server.tool(
    "factory_simulate_hybrid",
    "Runs a coupled discrete-event (DES) and UMP physics factory simulation with configurable horizon, flow control policy (PUSH/KANBAN/CONWIP), WIP cap, dispatch rule, and fidelity.",
    {
      assembly: z
        .union([z.literal("reference"), z.record(z.string(), z.unknown())])
        .optional()
        .describe("ProductAssemblySpec or 'reference' (default: 'reference')"),
      targetUnitsPerYear: z.number().positive().optional().describe("Annual production volume override"),
      horizonHours: z.number().positive().optional().describe("Simulation horizon in hours (default: 8)"),
      interarrivalSec: z.number().positive().optional().describe("Mean part arrival interval in seconds"),
      controlPolicy: z.enum(["PUSH", "KANBAN", "CONWIP"]).optional().describe("WIP control policy (default: PUSH)"),
      wipCap: z.number().int().positive().optional().describe("Maximum WIP limit for CONWIP/KANBAN (default: 6)"),
      dispatchRule: z
        .enum(["FIFO", "SPT", "EDD", "CRITICAL_RATIO"])
        .optional()
        .describe("Workstation dispatch rule (default: FIFO)"),
      fidelity: z
        .enum(["L0-dae", "L1-cosim", "L2-continuum", "L3-surrogate"])
        .optional()
        .describe("UMP physics fidelity (default: L0-dae)"),
      seed: z.number().int().optional().describe("Deterministic PRNG seed (default: 42)"),
      reworkProbability: z.number().min(0).max(1).optional().describe("Final-stage rework probability (default: 0.05)"),
      enableDagIntralogistics: z
        .boolean()
        .optional()
        .describe("Enable DAG routing, assembly merge barriers, and intralogistics modeling"),
      transport: z
        .enum(["direct", "conveyor", "agv", "asrs"])
        .optional()
        .describe("Material-handling transport mode for DAG edges (implies DAG intralogistics)"),
    },
    withSandbox("factory_simulate_hybrid", async (args) => {
      try {
        const fidelity: ManufacturingFidelity = args.fidelity ?? "L0-dae";
        const assembly = resolveAssemblySpec(args.assembly, args.targetUnitsPerYear);
        const abstractPlan = synthesizeAbstractProcessPlan(assembly);
        const specializedPlan = specializeProcessPlan(abstractPlan, { fidelity });
        const stations = buildHybridStations(specializedPlan, 1);

        const horizonHours = args.horizonHours ?? 8;
        const interarrivalSec = args.interarrivalSec ?? Math.max(60, Math.min(3600, specializedPlan.taktTimeSec));

        const transportMode = args.transport ?? "direct";
        const edges: HybridFlowEdge[] = [];
        const assemblyMerges: HybridAssemblyMerge[] = [];
        for (const step of abstractPlan.steps) {
          for (const depId of step.dependsOn) {
            edges.push({
              fromStationId: depId,
              toStationId: step.stepId,
              transport: transportMode,
              ...(transportMode === "conveyor" ? { conveyorId: `conv-${depId}-to-${step.stepId}` } : {}),
              distanceMm: 4000,
            });
          }
          if (step.dependsOn.length >= 2) {
            assemblyMerges.push({
              targetStationId: step.stepId,
              requiredUpstreamStationIds: [...step.dependsOn],
            });
          }
        }

        const dagEnabled =
          args.enableDagIntralogistics === true ||
          args.transport !== undefined ||
          (args.enableDagIntralogistics !== false && assemblyMerges.length > 0);

        const conveyors =
          dagEnabled && transportMode === "conveyor"
            ? edges.map((e) => ({
                id: e.conveyorId ?? `${e.fromStationId}->${e.toStationId}`,
                lengthMm: 4000,
                speedMmSec: 500,
                itemSpacingMm: 500,
                accumulating: true,
                maxCapacity: 24,
              }))
            : undefined;

        const agvFleet =
          dagEnabled && transportMode === "agv"
            ? {
                vehicles: [
                  {
                    id: "agv-1",
                    currentNode: stations[0]?.stationId ?? "N0",
                    batteryFraction: 1.0,
                    busyUntilSec: 0,
                    charging: false,
                  },
                  {
                    id: "agv-2",
                    currentNode: "CHARGER",
                    batteryFraction: 1.0,
                    busyUntilSec: 0,
                    charging: false,
                  },
                  {
                    id: "agv-3",
                    currentNode: "CHARGER",
                    batteryFraction: 1.0,
                    busyUntilSec: 0,
                    charging: false,
                  },
                ],
                speedMmSec: 1200,
                chargerNode: "CHARGER",
                drainPerMm: 0.00001,
                chargeDurationSec: 120,
              }
            : undefined;

        const asrs =
          dagEnabled && transportMode === "asrs"
            ? {
                config: {
                  id: "factory-asrs",
                  bays: 8,
                  levels: 4,
                  craneSpeedMmSec: 1500,
                  bayPitchMm: 1000,
                  levelPitchMm: 800,
                  handlingSec: 3,
                },
              }
            : undefined;

        const sim = runHybridFactorySimulation({
          factoryId: assembly.assemblyId,
          stations,
          horizonHours,
          interarrivalSec,
          controlPolicy: args.controlPolicy ?? "PUSH",
          wipCap: args.wipCap ?? 6,
          dispatchRule: args.dispatchRule ?? "FIFO",
          fidelity,
          seed: args.seed ?? 42,
          reworkProbability: args.reworkProbability ?? 0.05,
          ...(dagEnabled ? { edges } : {}),
          ...(dagEnabled && assemblyMerges.length > 0 ? { assemblyMerges } : {}),
          ...(conveyors !== undefined ? { conveyors } : {}),
          ...(agvFleet !== undefined ? { agvFleet } : {}),
          ...(asrs !== undefined ? { asrs } : {}),
        });

        return {
          content: [
            {
              type: "text" as const,
              text: JSON.stringify(
                {
                  factoryId: sim.factoryId,
                  horizonSec: sim.horizonSec,
                  partsStarted: sim.partsStarted,
                  partsCompleted: sim.partsCompleted,
                  scrapCount: sim.scrapCount,
                  reworkCount: sim.reworkCount,
                  throughputPerHour: sim.throughputPerHour,
                  meanWip: sim.meanWip,
                  meanLeadTimeSec: sim.meanLeadTimeSec,
                  availability: sim.availability,
                  performance: sim.performance,
                  quality: sim.quality,
                  oee: sim.oee,
                  peakPowerKw: sim.peakPowerKw,
                  totalEnergyKwh: sim.totalEnergyKwh,
                  co2PerGoodPartKg: sim.co2PerGoodPartKg,
                  bottleneckStationId: sim.bottleneckStationId,
                  stationStats: sim.stationStats,
                  animationEventCount: sim.animationEvents.length,
                  ...(dagEnabled && sim.intralogisticsMetrics
                    ? { intralogisticsMetrics: sim.intralogisticsMetrics }
                    : {}),
                },
                null,
                2,
              ),
            },
          ],
        };
      } catch (err: unknown) {
        return {
          content: [{ type: "text" as const, text: `factory_simulate_hybrid error: ${getErrorMessage(err)}` }],
          isError: true,
        };
      }
    }),
  );

  server.tool(
    "factory_optimize_capacity",
    "Compares PUSH vs CONWIP WIP-cap and machine capacity configurations using adaptive replicated experiments (runReplicatedExperiment) and fits a parametric throughput distribution (fitDistribution).",
    {
      assembly: z
        .union([z.literal("reference"), z.record(z.string(), z.unknown())])
        .optional()
        .describe("ProductAssemblySpec or 'reference'"),
      targetUnitsPerYear: z.number().positive().optional().describe("Annual production volume override"),
      horizonHours: z
        .number()
        .positive()
        .optional()
        .describe("Simulation horizon per replication in hours (default: 8)"),
      wipCaps: z.array(z.number().int().positive()).optional().describe("CONWIP WIP cap candidates (default: [4, 8])"),
      capacityMultipliers: z
        .array(z.number().int().positive())
        .optional()
        .describe("Machine capacity multipliers (default: [1, 2])"),
      minReplications: z
        .number()
        .int()
        .min(2)
        .max(25)
        .optional()
        .describe("Minimum replications per scenario (default: 3)"),
      maxReplications: z
        .number()
        .int()
        .min(2)
        .max(50)
        .optional()
        .describe("Maximum replications per scenario (default: 6)"),
      fidelity: z.enum(["L0-dae", "L1-cosim", "L2-continuum", "L3-surrogate"]).optional(),
    },
    withSandbox("factory_optimize_capacity", async (args) => {
      try {
        const fidelity: ManufacturingFidelity = args.fidelity ?? "L0-dae";
        const assembly = resolveAssemblySpec(args.assembly, args.targetUnitsPerYear);
        const abstractPlan = synthesizeAbstractProcessPlan(assembly);
        const specializedPlan = specializeProcessPlan(abstractPlan, { fidelity });
        const horizonHours = args.horizonHours ?? 8;
        const interarrivalSec = Math.max(60, Math.min(3600, specializedPlan.taktTimeSec));

        const wipCaps = args.wipCaps && args.wipCaps.length > 0 ? args.wipCaps : [4, 8];
        const capacityMultipliers =
          args.capacityMultipliers && args.capacityMultipliers.length > 0 ? args.capacityMultipliers : [1, 2];
        const minReplications = args.minReplications ?? 3;
        const maxReplications = Math.max(minReplications, args.maxReplications ?? 6);

        interface ScenarioSpec {
          label: string;
          controlPolicy: "PUSH" | "CONWIP";
          wipCap: number | null;
          capacityMultiplier: number;
        }
        const configs: ScenarioSpec[] = [
          { label: "PUSH-cap1x", controlPolicy: "PUSH", wipCap: null, capacityMultiplier: 1 },
        ];
        for (const capMult of capacityMultipliers) {
          for (const wipCap of wipCaps) {
            configs.push({
              label: `CONWIP-wip${wipCap}-cap${capMult}x`,
              controlPolicy: "CONWIP",
              wipCap,
              capacityMultiplier: capMult,
            });
          }
        }

        interface ScenarioEvaluation {
          label: string;
          controlPolicy: "PUSH" | "CONWIP";
          wipCap: number | null;
          capacityMultiplier: number;
          totalMachines: number;
          meanWip: number;
          meanOee: number;
          experiment: ReplicatedExperimentResult;
          distribution: FittedDistribution;
          score: number;
        }

        const scenarios: ScenarioEvaluation[] = [];
        for (const cfg of configs) {
          const stations = buildHybridStations(specializedPlan, cfg.capacityMultiplier);
          const totalMachines = stations.reduce((sum, s) => sum + s.parallelMachines, 0);
          const throughputSamples: number[] = [];
          let wipSum = 0;
          let oeeSum = 0;

          const experiment = runReplicatedExperiment(
            (seed) => {
              const sim = runHybridFactorySimulation({
                factoryId: `${assembly.assemblyId}-${cfg.label}`,
                stations,
                horizonHours,
                interarrivalSec,
                controlPolicy: cfg.controlPolicy,
                ...(cfg.wipCap !== null ? { wipCap: cfg.wipCap } : {}),
                dispatchRule: "SPT",
                fidelity,
                seed,
                reworkProbability: 0.05,
              });
              throughputSamples.push(sim.throughputPerHour);
              wipSum += sim.meanWip;
              oeeSum += sim.oee;
              return sim.throughputPerHour;
            },
            { minReplications, maxReplications, targetHalfWidthRatio: 0.05, baseSeed: 100 },
          );

          const distribution = fitDistribution(throughputSamples);
          const meanWip = wipSum / Math.max(1, throughputSamples.length);
          const meanOee = oeeSum / Math.max(1, throughputSamples.length);
          const score = experiment.mean * 10 - meanWip * 0.25 - totalMachines * 0.01;

          scenarios.push({
            label: cfg.label,
            controlPolicy: cfg.controlPolicy,
            wipCap: cfg.wipCap,
            capacityMultiplier: cfg.capacityMultiplier,
            totalMachines,
            meanWip: Number(meanWip.toFixed(3)),
            meanOee: Number(meanOee.toFixed(4)),
            experiment,
            distribution,
            score: Number(score.toFixed(4)),
          });
        }

        const ranked = [...scenarios].sort((a, b) => b.score - a.score);
        const recommended = ranked[0];

        return {
          content: [
            {
              type: "text" as const,
              text: JSON.stringify(
                {
                  factoryId: assembly.assemblyId,
                  horizonHours,
                  recommended,
                  distributionSummary: recommended ? recommended.distribution : null,
                  scenarios,
                },
                null,
                2,
              ),
            },
          ],
        };
      } catch (err: unknown) {
        return {
          content: [{ type: "text" as const, text: `factory_optimize_capacity error: ${getErrorMessage(err)}` }],
          isError: true,
        };
      }
    }),
  );

  server.tool(
    "factory_export_usd_animation",
    "Places & routes a factory layout, simulates hybrid production events, compiles 3D keyframe tracks, and exports a time-sampled OpenUSD (.usda) animation stage.",
    {
      assembly: z
        .union([z.literal("reference"), z.record(z.string(), z.unknown())])
        .optional()
        .describe("ProductAssemblySpec or 'reference'"),
      targetUnitsPerYear: z.number().positive().optional(),
      horizonHours: z.number().positive().optional().describe("Simulation horizon in hours (default: 8)"),
      controlPolicy: z.enum(["PUSH", "KANBAN", "CONWIP"]).optional().describe("Flow control policy (default: CONWIP)"),
      wipCap: z.number().int().positive().optional().describe("WIP cap (default: 6)"),
      fidelity: z.enum(["L0-dae", "L1-cosim", "L2-continuum", "L3-surrogate"]).optional(),
      fps: z.number().positive().optional().describe("Time-sampled USD frames per second (default: 30)"),
      outPath: z.string().optional().describe("Optional workspace-relative path to write the .usda file"),
      richSimReady: z
        .boolean()
        .optional()
        .describe(
          "Emit rich SimReady prototypes, 6-DOF robot joint timeSamples, and UsdLux studio lighting (default: true)",
        ),
    },
    withSandbox("factory_export_usd_animation", async (args) => {
      try {
        const fidelity: ManufacturingFidelity = args.fidelity ?? "L0-dae";
        const fps = args.fps ?? 30;
        const horizonHours = args.horizonHours ?? 8;

        const assembly = resolveAssemblySpec(args.assembly, args.targetUnitsPerYear);
        const abstractPlan = synthesizeAbstractProcessPlan(assembly);
        const specializedPlan = specializeProcessPlan(abstractPlan, { fidelity });
        const { stations, flows } = buildStationsAndFlows(abstractPlan, specializedPlan);
        const layout = routeFactoryMaterialHandling(
          placeFactoryCells({ factoryId: assembly.assemblyId, stations, flows }),
          flows,
        );

        const hybridStations = buildHybridStations(specializedPlan, 1);
        const interarrivalSec = Math.max(60, Math.min(3600, specializedPlan.taktTimeSec));
        const sim = runHybridFactorySimulation({
          factoryId: assembly.assemblyId,
          stations: hybridStations,
          horizonHours,
          interarrivalSec,
          controlPolicy: args.controlPolicy ?? "CONWIP",
          wipCap: args.wipCap ?? 6,
          dispatchRule: "FIFO",
          fidelity,
          seed: 42,
          reworkProbability: 0.05,
        });

        const bundle = compileFactoryAnimationBundle(layout, sim.animationEvents);
        const usdInput = bundleToUsdInput(bundle, fps);
        const usda =
          args.richSimReady !== false
            ? exportRichFactoryUsda({
                stageName: usdInput.stageName,
                fps,
                durationSec: bundle.durationSec,
                stations: buildRichStations(layout.stations),
                robots: buildRichRobots(layout.robots, layout.stations),
                animatedPrims: usdInput.animatedPrims,
                includeStudioLighting: true,
              })
            : exportTimeSampledFactoryUsda(usdInput);

        let writtenPath: string | undefined;
        if (args.outPath) {
          const safeOut = resolveWorkspacePath(args.outPath);
          fs.mkdirSync(path.dirname(safeOut), { recursive: true });
          fs.writeFileSync(safeOut, usda, "utf-8");
          writtenPath = safeOut;
        }

        return {
          content: [
            {
              type: "text" as const,
              text: JSON.stringify(
                {
                  factoryId: layout.factoryId,
                  stageName: usdInput.stageName,
                  fps,
                  durationSec: bundle.durationSec,
                  trackCount: bundle.tracks.length,
                  eventCount: sim.animationEvents.length,
                  bytes: Buffer.byteLength(usda, "utf-8"),
                  ...(writtenPath ? { writtenPath } : {}),
                  usda,
                },
                null,
                2,
              ),
            },
          ],
        };
      } catch (err: unknown) {
        return {
          content: [{ type: "text" as const, text: `factory_export_usd_animation error: ${getErrorMessage(err)}` }],
          isError: true,
        };
      }
    }),
  );
}
