// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  exportRichFactoryUsda,
  extractStepBrepFeatures,
  toManufacturingAssemblySpec,
  type FactoryUsdAnimationInput,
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
  getExpandedIndustrialCatalog,
  getIndustrialMachineFootprint,
  optimizeFactoryLayout,
  placeFactoryCells,
  routeFactoryMaterialHandling,
  runHybridFactorySimulation,
  runReplicatedExperiment,
  specializeProcessPlan,
  synthesizeAbstractProcessPlan,
  type AbstractProcessPlan,
  type BrownfieldObstacle,
  type ConveyorConfig,
  type FactoryAnimationBundle,
  type FactoryFlowEdge,
  type FactoryLayoutModel,
  type FactoryStationInput,
  type HybridAgvFleetOptions,
  type HybridAsrsOptions,
  type HybridAssemblyMerge,
  type HybridFactorySimResult,
  type HybridFlowEdge,
  type HybridStationSpec,
  type MachineFootprintSpec,
  type ProductAssemblySpec,
  type ReplicatedExperimentResult,
  type SpecializedFactoryPlan,
  type SpecializedStationAllocation,
  type UmpBinding,
} from "@modelscript/manufacturing";
import type { ManufacturingFidelity, ModelScriptManifest } from "@modelscript/runtime";
import {
  ModbusTcpDriver,
  PlcScanCycleEmulator,
  type DriverHealthStatus,
  type PlcEmulationTickResult,
  type PlcIoBinding,
} from "@modelscript/scada";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { Argv, CommandModule } from "yargs";
import { CliError, isCliError } from "../util/cli-error.js";

export type FactoryAction = "plan" | "layout" | "simulate" | "optimize" | "animate" | "emulate";

export type FactoryTransportMode = "direct" | "conveyor" | "agv" | "asrs";

export interface FactoryArgs {
  action: FactoryAction;
  target?: string | undefined;
  unitsPerYear?: number | undefined;
  fidelity?: ManufacturingFidelity | undefined;
  horizonHours?: number | undefined;
  optimize?: boolean | undefined;
  obstacles?: string | undefined;
  transport?: FactoryTransportMode | undefined;
  out?: string | undefined;
  json?: boolean | undefined;
}

export interface FactoryActionOutcome {
  exitCode: number;
  payload: unknown;
  text: string;
}

async function loadAssemblySpec(target: string | undefined, unitsPerYear?: number): Promise<ProductAssemblySpec> {
  const cleaned = target?.trim();
  const hasUnitsOverride = typeof unitsPerYear === "number" && Number.isFinite(unitsPerYear) && unitsPerYear > 0;
  const targetUnits = hasUnitsOverride ? Math.floor(unitsPerYear) : undefined;

  let spec: ProductAssemblySpec;
  if (!cleaned || cleaned === "reference") {
    spec = createReferenceDroneAssemblySpec();
  } else if (/\.(step|stp)$/i.test(cleaned)) {
    const resolved = path.resolve(cleaned);
    if (!existsSync(resolved)) {
      throw new Error(`Product assembly spec target not found: ${resolved}`);
    }
    const stepText = readFileSync(resolved, "utf-8");
    const brep = await extractStepBrepFeatures(stepText);
    const brepSpec = toManufacturingAssemblySpec(
      brep,
      targetUnits !== undefined ? { annualVolume: targetUnits } : undefined,
    );
    spec = {
      assemblyId: brepSpec.assemblyId,
      name: brepSpec.name,
      targetUnitsPerYear: brepSpec.targetUnitsPerYear,
      shiftsPerDay: brepSpec.shiftsPerDay > 0 ? brepSpec.shiftsPerDay : 2,
      operatingDaysPerYear: brepSpec.operatingDaysPerYear > 0 ? brepSpec.operatingDaysPerYear : 250,
      parts: brepSpec.parts.map((part) => ({
        ...part,
        tightestToleranceMm:
          Number.isFinite(part.tightestToleranceMm) && part.tightestToleranceMm > 0 ? part.tightestToleranceMm : 0.05,
        targetRoughnessRaUm:
          Number.isFinite(part.targetRoughnessRaUm) && part.targetRoughnessRaUm > 0 ? part.targetRoughnessRaUm : 1.6,
      })),
      joins: (brepSpec.joins ?? []).map((j) => ({
        joinId: j.joinId,
        parentPartId: j.parentPartId,
        childPartId: j.childPartId,
        joinKind: j.joinKind,
      })),
    };
  } else {
    const resolved = path.resolve(cleaned);
    if (!existsSync(resolved)) {
      throw new Error(`Product assembly spec target not found: ${resolved}`);
    }
    const parsed = JSON.parse(readFileSync(resolved, "utf-8")) as
      ProductAssemblySpec | { assembly: ProductAssemblySpec };
    if ("assembly" in parsed && parsed.assembly) {
      spec = parsed.assembly;
    } else {
      spec = parsed as ProductAssemblySpec;
    }
  }

  if (targetUnits !== undefined) {
    return {
      ...spec,
      targetUnitsPerYear: targetUnits,
      parts: spec.parts.map((part) => ({ ...part, annualVolume: targetUnits })),
    };
  }
  return spec;
}

function buildFootprintForAllocation(alloc: SpecializedStationAllocation): MachineFootprintSpec {
  try {
    const base = getIndustrialMachineFootprint(alloc.toolManifest.name);
    return {
      ...base,
      powerKw: base.powerKw > 0 ? base.powerKw : alloc.footprintPowerKw,
    };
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

function bundleToUsdInput(bundle: FactoryAnimationBundle, fps = 30): FactoryUsdAnimationInput {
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

function writeFileEnsuringDir(filePath: string, content: string): string {
  const resolved = path.resolve(filePath);
  mkdirSync(path.dirname(resolved), { recursive: true });
  writeFileSync(resolved, content, "utf-8");
  return resolved;
}

function parseObstaclesFile(obstaclesPath: string): readonly BrownfieldObstacle[] {
  const resolved = path.resolve(obstaclesPath);
  if (!existsSync(resolved)) {
    throw new Error(`Brownfield obstacles file not found: ${resolved}`);
  }
  const parsed = JSON.parse(readFileSync(resolved, "utf-8")) as
    BrownfieldObstacle[] | { obstacles: BrownfieldObstacle[] };
  return Array.isArray(parsed) ? parsed : parsed.obstacles;
}

function buildSimulationIntralogistics(
  abstractPlan: AbstractProcessPlan,
  specializedPlan: SpecializedFactoryPlan,
  hybridStations: readonly HybridStationSpec[],
  requestedTransport?: FactoryTransportMode,
): {
  edges?: readonly HybridFlowEdge[] | undefined;
  assemblyMerges?: readonly HybridAssemblyMerge[] | undefined;
  conveyors?: readonly ConveyorConfig[] | undefined;
  agvFleet?: HybridAgvFleetOptions | undefined;
  asrs?: HybridAsrsOptions | undefined;
} {
  const hasMultiBranchDag = abstractPlan.steps.some((step) => step.dependsOn.length > 1);
  const useDagIntralogistics =
    (requestedTransport !== undefined && requestedTransport !== "direct") || hasMultiBranchDag;

  if (!useDagIntralogistics) {
    return {};
  }

  const transport: FactoryTransportMode = requestedTransport ?? "direct";
  const { stations, flows } = buildStationsAndFlows(abstractPlan, specializedPlan);
  const placed = placeFactoryCells({
    factoryId: abstractPlan.assemblyId,
    stations,
    flows,
  });
  const stationPositions = new Map<string, [number, number, number]>();
  for (const st of placed.stations) {
    if (!stationPositions.has(st.stationId)) {
      stationPositions.set(st.stationId, st.positionMm);
    }
  }

  const edges: HybridFlowEdge[] = [];
  for (const step of abstractPlan.steps) {
    for (const depId of step.dependsOn) {
      const fromPos = stationPositions.get(depId);
      const toPos = stationPositions.get(step.stepId);
      const distanceMm =
        fromPos && toPos
          ? Math.max(1500, Math.round(Math.abs(toPos[0] - fromPos[0]) + Math.abs(toPos[1] - fromPos[1])))
          : 4000;
      const conveyorId = transport === "conveyor" ? `conv-${depId}-to-${step.stepId}` : undefined;
      edges.push({
        fromStationId: depId,
        toStationId: step.stepId,
        transport,
        ...(conveyorId ? { conveyorId } : {}),
        distanceMm,
      });
    }
  }

  const assemblyMerges: HybridAssemblyMerge[] = abstractPlan.steps
    .filter((step) => step.dependsOn.length > 1)
    .map((step) => ({
      targetStationId: step.stepId,
      requiredUpstreamStationIds: step.dependsOn,
    }));

  const conveyors: readonly ConveyorConfig[] | undefined =
    transport === "conveyor"
      ? edges.map((edge) => ({
          id: edge.conveyorId ?? `conv-${edge.fromStationId}-to-${edge.toStationId}`,
          lengthMm: edge.distanceMm ?? 4000,
          speedMmSec: 500,
          itemSpacingMm: 600,
          accumulating: true,
          maxCapacity: 25,
        }))
      : undefined;

  const entryNode =
    abstractPlan.steps.find((step) => step.dependsOn.length === 0)?.stepId ?? hybridStations[0]?.stationId ?? "N0";
  const agvFleet: HybridAgvFleetOptions | undefined =
    transport === "agv"
      ? {
          vehicles: [
            {
              id: "agv-1",
              currentNode: entryNode,
              batteryFraction: 0.9,
              busyUntilSec: 0,
              charging: false,
            },
            {
              id: "agv-2",
              currentNode: "CHARGER",
              batteryFraction: 0.95,
              busyUntilSec: 0,
              charging: false,
            },
          ],
          speedMmSec: 1200,
          chargerNode: "CHARGER",
          drainPerMm: 0.000015,
          chargeDurationSec: 60,
        }
      : undefined;

  const asrs: HybridAsrsOptions | undefined =
    transport === "asrs"
      ? {
          config: {
            id: "main-asrs",
            bays: 8,
            levels: 4,
            craneSpeedMmSec: 1500,
            bayPitchMm: 1000,
            levelPitchMm: 800,
            handlingSec: 3,
          },
        }
      : undefined;

  return {
    ...(edges.length > 0 ? { edges } : {}),
    ...(assemblyMerges.length > 0 ? { assemblyMerges } : {}),
    ...(conveyors && conveyors.length > 0 ? { conveyors } : {}),
    ...(agvFleet ? { agvFleet } : {}),
    ...(asrs ? { asrs } : {}),
  };
}

function mapStationToSimReadyAssetKind(umpKind: string, machinePackage: string): SimReadyAssetKind {
  const pkg = machinePackage.toLowerCase();
  switch (umpKind.toLowerCase()) {
    case "lpbf":
      return "lpbf-printer";
    case "heat-treat":
      return "vacuum-furnace";
    case "molding":
      return "injection-molder";
    case "forming":
      return "stamping-press";
    case "joining":
      if (
        pkg.includes("robot") ||
        pkg.includes("kuka") ||
        pkg.includes("fanuc") ||
        pkg.includes("laser") ||
        pkg.includes("assembly")
      ) {
        return "robot-6dof";
      }
      return "smt-reflow";
    case "cnc":
      if (
        pkg.includes("5axis") ||
        pkg.includes("dmu50") ||
        pkg.includes("variaxis") ||
        pkg.includes("c400") ||
        pkg.includes("a51nx") ||
        pkg.includes("multus")
      ) {
        return "cnc-5axis";
      }
      return "cnc-3axis";
    case "inspect":
    default:
      return "cnc-3axis";
  }
}

function buildRichRobotCycles(layout: FactoryLayoutModel): RichFactoryRobotCycle[] {
  const stationByInstance = new Map(layout.stations.map((s) => [s.instanceId, s]));
  const cycles: RichFactoryRobotCycle[] = [];

  for (const robot of layout.robots) {
    const served = robot.servedStationIds
      .map((id) => stationByInstance.get(id))
      .filter((s): s is NonNullable<typeof s> => s !== undefined);

    const first = served[0] ?? layout.stations[0];
    if (!first) continue;

    let second = served[1];
    if (!second) {
      let bestDist = Number.POSITIVE_INFINITY;
      for (const cand of layout.stations) {
        if (cand.instanceId === first.instanceId) continue;
        const dist = Math.hypot(cand.positionMm[0] - robot.positionMm[0], cand.positionMm[1] - robot.positionMm[1]);
        if (dist < bestDist) {
          bestDist = dist;
          second = cand;
        }
      }
    }

    const pickMm: [number, number, number] = [
      first.positionMm[0],
      first.positionMm[1],
      Math.min(750, Math.max(350, first.footprint.heightMm * 0.3)),
    ];
    const placeMm: [number, number, number] = second
      ? [second.positionMm[0], second.positionMm[1], Math.min(750, Math.max(350, second.footprint.heightMm * 0.3))]
      : [robot.positionMm[0] + 650, robot.positionMm[1], 500];

    cycles.push({
      robotId: robot.robotId,
      baseMm: robot.positionMm,
      pickMm,
      placeMm,
      sampleCount: 13,
      assetKind: "robot-6dof",
    });
  }

  if (cycles.length === 0 && layout.stations.length > 0) {
    const firstStation = layout.stations[0]!;
    const baseMm: [number, number, number] = [
      firstStation.positionMm[0],
      Math.max(200, firstStation.positionMm[1] - firstStation.footprint.depthMm / 2 - 400),
      0,
    ];
    cycles.push({
      robotId: "robot-1",
      baseMm,
      pickMm: [baseMm[0] - 600, baseMm[1], 450],
      placeMm: [firstStation.positionMm[0], firstStation.positionMm[1], 550],
      sampleCount: 13,
      assetKind: "robot-6dof",
    });
  }

  return cycles;
}

interface OptimizeCandidateEvaluation {
  label: string;
  controlPolicy: "PUSH" | "CONWIP";
  wipCap: number | null;
  capacityScale: number;
  totalMachines: number;
  experiment: ReplicatedExperimentResult;
  meanWip: number;
  meanOee: number;
  score: number;
}

/** Executes a factory engineering action programmatically and returns structured output + exit code. */
export async function runFactoryAction(args: FactoryArgs): Promise<FactoryActionOutcome> {
  const fidelity: ManufacturingFidelity = args.fidelity ?? "L0-dae";
  const horizonHours =
    typeof args.horizonHours === "number" && Number.isFinite(args.horizonHours) && args.horizonHours > 0
      ? args.horizonHours
      : 8;

  if (args.action === "emulate") {
    const assembly = await loadAssemblySpec(args.target, args.unitsPerYear);
    const driver = new ModbusTcpDriver();
    void driver.connect();

    const bindings: PlcIoBinding[] = [
      { tagId: "DI.PartPresent", direction: "input", initialValue: false },
      { tagId: "DI.SafetyInterlockOk", direction: "input", initialValue: true },
      { tagId: "DI.EStop", direction: "input", initialValue: false },
      { tagId: "DO.CycleActive", direction: "output", initialValue: false },
      { tagId: "DO.ConveyorRun", direction: "output", initialValue: false },
      { tagId: "DO.RobotLoadCmd", direction: "output", initialValue: false },
      { tagId: "DO.AlarmFault", direction: "output", initialValue: false },
    ];

    const emulator = new PlcScanCycleEmulator(driver, { scanIntervalMs: 20, bindings }, (inputs, state) => {
      const partPresent = inputs["DI.PartPresent"] === true;
      const interlockOk = inputs["DI.SafetyInterlockOk"] === true;
      const eStop = inputs["DI.EStop"] === true;
      const prevPresent = state["prevPartPresent"] === true;
      const risingEdge = partPresent && !prevPresent;
      state["prevPartPresent"] = partPresent;

      if (eStop || !interlockOk) {
        state["latched"] = false;
        return {
          "DO.CycleActive": false,
          "DO.ConveyorRun": false,
          "DO.RobotLoadCmd": false,
          "DO.AlarmFault": true,
        };
      }

      if (risingEdge) {
        state["latched"] = true;
      }
      const active = state["latched"] === true;
      return {
        "DO.CycleActive": active,
        "DO.ConveyorRun": active,
        "DO.RobotLoadCmd": risingEdge,
        "DO.AlarmFault": false,
      };
    });

    const ticks: PlcEmulationTickResult[] = [];
    // Cycle 1: idle check
    ticks.push(emulator.stepScanCycle());
    // Cycle 2: part arrives -> rising edge triggers robot load & latches cycle/conveyor
    emulator.setInput("DI.PartPresent", true);
    ticks.push(emulator.stepScanCycle());
    // Cycle 3-4: sensor clears while cycle/conveyor stay latched
    emulator.setInput("DI.PartPresent", false);
    ticks.push(emulator.stepScanCycle());
    ticks.push(emulator.stepScanCycle());
    // Cycle 5: E-Stop engaged -> fail-safe shutdown + alarm
    emulator.setInput("DI.EStop", true);
    ticks.push(emulator.stepScanCycle());

    const health: DriverHealthStatus = driver.health();
    const finalOutputs = emulator.getOutputs();
    const payload = {
      factoryId: assembly.assemblyId,
      protocol: driver.protocol,
      endpoint: driver.endpoint,
      health,
      cycleCount: ticks.length,
      ticks,
      finalOutputs,
    };

    return {
      exitCode: 0,
      payload,
      text: `✓ Emulated ${ticks.length} closed-loop PLC scan cycles over ${driver.protocol} (${driver.endpoint}) for '${assembly.assemblyId}'.`,
    };
  }

  const assembly = await loadAssemblySpec(args.target, args.unitsPerYear);
  const abstractPlan = synthesizeAbstractProcessPlan(assembly);
  const expandedCatalog = getExpandedIndustrialCatalog();
  const catalogMaterials = expandedCatalog.filter((m) => m.manufacturing?.kind === "material");
  const catalogTools = expandedCatalog.filter((m) => m.manufacturing?.kind === "tool");
  const specializedPlan = specializeProcessPlan(abstractPlan, {
    catalogMaterials,
    catalogTools,
    fidelity,
  });

  switch (args.action) {
    case "plan": {
      const payload = {
        assembly,
        abstractPlan,
        specializedPlan,
      };
      return {
        exitCode: 0,
        payload,
        text: `✓ Synthesized & specialized factory plan for '${assembly.name}': ${abstractPlan.steps.length} process step(s), ${specializedPlan.totalMachines} total machine(s), takt=${specializedPlan.taktTimeSec}s, energy=${specializedPlan.totalEnergyKwhPerAssembly} kWh/unit.`,
      };
    }

    case "layout": {
      const { stations, flows } = buildStationsAndFlows(abstractPlan, specializedPlan);
      const placed = placeFactoryCells({
        factoryId: assembly.assemblyId,
        stations,
        flows,
      });

      let layout: FactoryLayoutModel;
      let optimizationSummary:
        | {
            initialScore: number;
            optimizedScore: number;
            improvementPct: number;
            acceptedMoves: number;
            obstacleViolations: number;
            drcViolations: number;
          }
        | undefined;

      if (args.optimize || args.obstacles) {
        const obstacles = args.obstacles ? parseObstaclesFile(args.obstacles) : undefined;
        const opt = optimizeFactoryLayout(stations, flows, placed.shell, obstacles ? { obstacles } : undefined);
        layout = opt.optimizedLayout;
        optimizationSummary = {
          initialScore: opt.initialScore,
          optimizedScore: opt.optimizedScore,
          improvementPct: opt.improvementPct,
          acceptedMoves: opt.acceptedMoves,
          obstacleViolations: opt.obstacleViolations,
          drcViolations: opt.drcViolations,
        };
      } else {
        layout = routeFactoryMaterialHandling(placed, flows);
      }

      const usda = exportFactoryLayoutToUsda(layout);
      const aml = exportFactoryLayoutToAml(layout);
      const writtenFiles: string[] = [];

      if (args.out) {
        const outDir = path.resolve(args.out);
        writtenFiles.push(writeFileEnsuringDir(path.join(outDir, `${layout.factoryId}.usda`), usda));
        writtenFiles.push(writeFileEnsuringDir(path.join(outDir, `${layout.factoryId}.aml`), aml));
      }

      const drcErrors = layout.drcViolations.filter((v) => v.severity === "error");
      const optNote = optimizationSummary
        ? `, opt=${optimizationSummary.initialScore.toFixed(1)}->${optimizationSummary.optimizedScore.toFixed(1)} (${optimizationSummary.improvementPct.toFixed(1)}%, obsViol=${optimizationSummary.obstacleViolations})`
        : "";
      return {
        exitCode: drcErrors.length === 0 ? 0 : 1,
        payload: {
          specializedPlan,
          layout,
          drcValid: drcErrors.length === 0,
          writtenFiles,
          usdaBytes: Buffer.byteLength(usda, "utf-8"),
          amlBytes: Buffer.byteLength(aml, "utf-8"),
          ...(optimizationSummary ? { optimization: optimizationSummary } : {}),
        },
        text: `✓ Factory layout '${layout.factoryId}': ${layout.stations.length} machine(s), ${layout.robots.length} robot(s), ${layout.buffers.length} buffer(s), ${layout.agvPaths.length} AGV edge(s), power=${layout.totalPowerKw.toFixed(1)} kW, DRC violations=${layout.drcViolations.length}${optNote}${writtenFiles.length > 0 ? ` -> ${args.out}` : ""}.`,
      };
    }

    case "simulate": {
      const hybridStations = buildHybridStations(specializedPlan, 1);
      const interarrivalSec = Math.max(60, Math.min(3600, specializedPlan.taktTimeSec));
      const intralogistics = buildSimulationIntralogistics(
        abstractPlan,
        specializedPlan,
        hybridStations,
        args.transport,
      );
      const simResult: HybridFactorySimResult = runHybridFactorySimulation({
        factoryId: assembly.assemblyId,
        stations: hybridStations,
        horizonHours,
        interarrivalSec,
        controlPolicy: "PUSH",
        dispatchRule: "FIFO",
        fidelity,
        seed: 42,
        reworkProbability: 0.05,
        ...intralogistics,
      });

      const il = simResult.intralogisticsMetrics;
      const ilNote =
        il && (il.agvTrips > 0 || il.conveyorTransfers > 0 || il.asrsOps > 0 || il.assemblyMergesCompleted > 0)
          ? `, intralogistics(merges=${il.assemblyMergesCompleted}, conv=${il.conveyorTransfers}, agv=${il.agvTrips}, asrs=${il.asrsOps})`
          : "";

      return {
        exitCode: 0,
        payload: {
          specializedPlan,
          simulation: simResult,
          ...(il ? { intralogisticsMetrics: il } : {}),
        },
        text: `✓ Simulated '${simResult.factoryId}' (${horizonHours}h, ${fidelity}): started=${simResult.partsStarted}, completed=${simResult.partsCompleted}, throughput=${simResult.throughputPerHour.toFixed(2)}/hr, meanWIP=${simResult.meanWip.toFixed(2)}, OEE=${(simResult.oee * 100).toFixed(1)}%, bottleneck='${simResult.bottleneckStationId}'${ilNote}.`,
      };
    }

    case "optimize": {
      const interarrivalSec = Math.max(60, Math.min(3600, specializedPlan.taktTimeSec));
      const candidateConfigs: Array<{
        label: string;
        controlPolicy: "PUSH" | "CONWIP";
        wipCap: number | null;
        capacityScale: number;
      }> = [
        { label: "PUSH-cap1x", controlPolicy: "PUSH", wipCap: null, capacityScale: 1 },
        { label: "CONWIP-wip4-cap1x", controlPolicy: "CONWIP", wipCap: 4, capacityScale: 1 },
        { label: "CONWIP-wip8-cap1x", controlPolicy: "CONWIP", wipCap: 8, capacityScale: 1 },
        { label: "CONWIP-wip8-cap2x", controlPolicy: "CONWIP", wipCap: 8, capacityScale: 2 },
      ];

      const evaluations: OptimizeCandidateEvaluation[] = [];
      for (const cfg of candidateConfigs) {
        const stations = buildHybridStations(specializedPlan, cfg.capacityScale);
        const totalMachines = stations.reduce((sum, s) => sum + s.parallelMachines, 0);
        let wipSum = 0;
        let oeeSum = 0;
        let sampleCount = 0;

        const experiment = runReplicatedExperiment(
          (seed) => {
            const res = runHybridFactorySimulation({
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
            wipSum += res.meanWip;
            oeeSum += res.oee;
            sampleCount += 1;
            return res.throughputPerHour;
          },
          { minReplications: 3, maxReplications: 5, targetHalfWidthRatio: 0.05, baseSeed: 100 },
        );

        const meanWip = wipSum / Math.max(1, sampleCount);
        const meanOee = oeeSum / Math.max(1, sampleCount);
        // Balance throughput and WIP efficiency while penalizing excess machine count slightly
        const score = experiment.mean * 10 - meanWip * 0.25 - totalMachines * 0.01;

        evaluations.push({
          label: cfg.label,
          controlPolicy: cfg.controlPolicy,
          wipCap: cfg.wipCap,
          capacityScale: cfg.capacityScale,
          totalMachines,
          experiment,
          meanWip: Number(meanWip.toFixed(3)),
          meanOee: Number(meanOee.toFixed(4)),
          score: Number(score.toFixed(4)),
        });
      }

      const pushBaseline = evaluations.find((e) => e.controlPolicy === "PUSH");
      const conwipEvaluations = evaluations.filter((e) => e.controlPolicy === "CONWIP");
      const sortedAll = [...evaluations].sort((a, b) => b.score - a.score);
      const optimal = sortedAll[0];

      return {
        exitCode: 0,
        payload: {
          factoryId: assembly.assemblyId,
          horizonHours,
          pushBaseline,
          conwipEvaluations,
          evaluations,
          optimal,
        },
        text: `✓ Optimized '${assembly.assemblyId}' (${evaluations.length} PUSH/CONWIP configs): optimal='${optimal?.label ?? "none"}' (policy=${optimal?.controlPolicy}, wipCap=${optimal?.wipCap ?? "unlimited"}, capacityScale=${optimal?.capacityScale}x, throughput=${optimal?.experiment.mean.toFixed(3)}/hr, meanWIP=${optimal?.meanWip.toFixed(2)}).`,
      };
    }

    case "animate": {
      const { stations, flows } = buildStationsAndFlows(abstractPlan, specializedPlan);
      const placed = placeFactoryCells({
        factoryId: assembly.assemblyId,
        stations,
        flows,
      });
      const layout = routeFactoryMaterialHandling(placed, flows);

      const hybridStations = buildHybridStations(specializedPlan, 1);
      const interarrivalSec = Math.max(60, Math.min(3600, specializedPlan.taktTimeSec));
      const simResult = runHybridFactorySimulation({
        factoryId: assembly.assemblyId,
        stations: hybridStations,
        horizonHours,
        interarrivalSec,
        controlPolicy: "CONWIP",
        wipCap: 6,
        dispatchRule: "FIFO",
        fidelity,
        seed: 42,
        reworkProbability: 0.05,
      });

      const bundle = compileFactoryAnimationBundle(layout, simResult.animationEvents);
      const usdInput = bundleToUsdInput(bundle, 30);
      const richStations: RichFactoryStationPlacement[] = layout.stations.map((st) => ({
        stationId: st.instanceId,
        assetKind: mapStationToSimReadyAssetKind(st.umpKind, st.machinePackage),
        positionMm: st.positionMm,
        rotationDegZ: 0,
      }));
      const richRobots = buildRichRobotCycles(layout);
      const animatedUsda = exportRichFactoryUsda({
        stageName: usdInput.stageName,
        ...(usdInput.fps !== undefined ? { fps: usdInput.fps } : {}),
        durationSec: usdInput.durationSec,
        stations: richStations,
        robots: richRobots,
        ...(usdInput.animatedPrims !== undefined ? { animatedPrims: usdInput.animatedPrims } : {}),
        includeStudioLighting: true,
      });

      let writtenFile: string | undefined;
      if (args.out) {
        const targetFile = args.out.endsWith(".usda")
          ? args.out
          : path.join(path.resolve(args.out), `${layout.factoryId}.animated.usda`);
        writtenFile = writeFileEnsuringDir(targetFile, animatedUsda);
      }

      return {
        exitCode: 0,
        payload: {
          factoryId: layout.factoryId,
          durationSec: bundle.durationSec,
          trackCount: bundle.tracks.length,
          eventCount: simResult.animationEvents.length,
          usdaBytes: Buffer.byteLength(animatedUsda, "utf-8"),
          ...(writtenFile ? { writtenFile } : {}),
          animatedUsda,
        },
        text: `✓ Animated '${layout.factoryId}': ${bundle.tracks.length} entity track(s), ${simResult.animationEvents.length} event(s), duration=${bundle.durationSec.toFixed(1)}s${writtenFile ? ` -> ${writtenFile}` : ""}.`,
      };
    }
  }
}

const VALID_FACTORY_ACTIONS: readonly FactoryAction[] = [
  "plan",
  "layout",
  "simulate",
  "optimize",
  "animate",
  "emulate",
];

export const Factory: CommandModule<{}, FactoryArgs> = {
  command: "factory <action> [target]",
  describe: "Synthesize, lay out, simulate, optimize, animate, and virtually commission complete factories",
  builder: (yargs) => {
    return yargs
      .positional("action", {
        description: "Factory engineering workflow action",
        choices: VALID_FACTORY_ACTIONS,
        demandOption: true,
      })
      .positional("target", {
        description:
          "Path to ProductAssemblySpec JSON, STEP (.step/.stp) CAD file, or 'reference' for the 3-part drone assembly",
        type: "string",
        default: "reference",
      })
      .option("units-per-year", {
        description: "Override annual target production volume (units/year)",
        type: "number",
      })
      .option("fidelity", {
        description: "UMP physics simulation fidelity level",
        choices: ["L0-dae", "L1-cosim", "L2-continuum", "L3-surrogate"] as const,
        default: "L0-dae" as const,
      })
      .option("horizon-hours", {
        description: "Discrete-event simulation horizon in hours",
        type: "number",
        default: 8,
      })
      .option("optimize", {
        description: "Run simulated-annealing factory layout optimization (for 'layout')",
        type: "boolean",
        default: false,
      })
      .option("obstacles", {
        description: "Path to JSON file containing BrownfieldObstacle[] (for 'layout')",
        type: "string",
      })
      .option("transport", {
        description: "Intralogistics transport mode for 'simulate'",
        choices: ["direct", "conveyor", "agv", "asrs"] as const,
      })
      .option("out", {
        alias: "o",
        description: "Output directory or file path for 'layout' (.usda + .aml) or 'animate' (.animated.usda)",
        type: "string",
      })
      .option("json", {
        description: "Print structured JSON output",
        type: "boolean",
        default: false,
      }) as unknown as Argv<FactoryArgs>;
  },
  handler: async (args) => {
    try {
      const outcome = await runFactoryAction(args);
      if (args.json) {
        console.log(JSON.stringify(outcome.payload, null, 2));
      } else {
        console.log(outcome.text);
      }
      if (outcome.exitCode !== 0) {
        process.exitCode = outcome.exitCode;
        return;
      }
    } catch (err) {
      if (isCliError(err)) throw err;
      throw new CliError(`Error: ${err instanceof Error ? err.message : String(err)}`, {
        exitCode: 1,
        code: "FACTORY_ERROR",
        cause: err,
      });
    }
  },
};
