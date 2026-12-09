// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * NIST Unit Manufacturing Process (UMP) / ASTM E3012 Kernel for Machining.
 *
 * Models machining processes as composable ASTM E3012 UMP transformations:
 * - Inputs: Raw stock geometry/mass/embodied carbon, tooling, electrical energy, coolant
 * - Product & Process Info (PPI): `MachiningProgram` toolpaths, cutting params, material specs
 * - Transformation Equations: MRR, specific cutting energy, Kienzle cutting force,
 *   spindle torque, Taylor tool life (V * T^n = C), surface roughness (Ra)
 * - Outputs: Cycle time, kWh, Scope 2 kgCO2e, swarf mass, buy-to-fly ratio, unit cost,
 *   watertight as-machined heightfield mesh export, and rapid-collision witnesses.
 */

import {
  HeightfieldMillingEngine,
  simulateMachiningTelemetry,
  type MachiningProgram,
  type MachiningTelemetryPoint,
} from "./milling-simulator.js";

export type UmpMaterialId = "6061-T6" | "7075-T6" | "304-SS" | "Ti-6Al-4V" | "FR4-PCB";

export interface UmpMaterialPreset {
  readonly id: UmpMaterialId;
  readonly name: string;
  readonly densityKgPerM3: number;
  readonly specificCuttingEnergyJPerMm3: number;
  readonly embodiedCo2KgPerKg: number;
  readonly rawStockCostUsdPerKg: number;
  /** Taylor tool-life constant C (m/min for 1-minute tool life). */
  readonly taylorC: number;
  /** Taylor tool-life exponent n. */
  readonly taylorN: number;
}

export const UMP_MATERIAL_PRESETS: Readonly<Record<UmpMaterialId, UmpMaterialPreset>> = {
  "6061-T6": {
    id: "6061-T6",
    name: "Aluminum 6061-T6",
    densityKgPerM3: 2700,
    specificCuttingEnergyJPerMm3: 1.15,
    embodiedCo2KgPerKg: 8.2,
    rawStockCostUsdPerKg: 6.5,
    taylorC: 420,
    taylorN: 0.35,
  },
  "7075-T6": {
    id: "7075-T6",
    name: "Aluminum 7075-T6",
    densityKgPerM3: 2810,
    specificCuttingEnergyJPerMm3: 1.35,
    embodiedCo2KgPerKg: 9.1,
    rawStockCostUsdPerKg: 9.8,
    taylorC: 360,
    taylorN: 0.32,
  },
  "304-SS": {
    id: "304-SS",
    name: "Stainless Steel 304",
    densityKgPerM3: 8000,
    specificCuttingEnergyJPerMm3: 3.1,
    embodiedCo2KgPerKg: 6.15,
    rawStockCostUsdPerKg: 7.4,
    taylorC: 140,
    taylorN: 0.22,
  },
  "Ti-6Al-4V": {
    id: "Ti-6Al-4V",
    name: "Titanium Ti-6Al-4V",
    densityKgPerM3: 4430,
    specificCuttingEnergyJPerMm3: 3.85,
    embodiedCo2KgPerKg: 35.0,
    rawStockCostUsdPerKg: 58.0,
    taylorC: 85,
    taylorN: 0.2,
  },
  "FR4-PCB": {
    id: "FR4-PCB",
    name: "FR-4 Epoxy Fiberglass PCB",
    densityKgPerM3: 1850,
    specificCuttingEnergyJPerMm3: 0.75,
    embodiedCo2KgPerKg: 4.5,
    rawStockCostUsdPerKg: 14.0,
    taylorC: 300,
    taylorN: 0.28,
  },
};

export interface UmpCostAndGridConfig {
  material?: UmpMaterialId | undefined;
  /** Grid carbon intensity in kg CO2e per kWh (default: 0.386 US EPA avg). */
  gridCarbonIntensityKgPerKwh?: number | undefined;
  /** Electricity price in USD/kWh (default: 0.16). */
  electricityRateUsdPerKwh?: number | undefined;
  /** CNC machine burden rate in USD/hr (default: 85). */
  machineRateUsdPerHr?: number | undefined;
  /** Average cutting tool replacement cost in USD (default: 42). */
  toolCostUsd?: number | undefined;
  /** Machine idle/controller/coolant-pump power in kW (default: 1.4). */
  idlePowerKw?: number | undefined;
  /** Spindle no-load tare power in kW (default: 0.6). */
  spindleBaseKw?: number | undefined;
  /** Rapid traverse feedrate in mm/min (default: 12000). */
  rapidFeedrateMmPerMin?: number | undefined;
  /** Flood/MQL coolant flow rate in L/min during cutting (default: 0.12 for MQL). */
  coolantFlowLPerMin?: number | undefined;
  /** Coolant/lubricant cost in USD/L (default: 6.0). */
  coolantRateUsdPerL?: number | undefined;
  /** Heightfield grid resolution for volume & collision checks (default: 96). */
  gridResolution?: number | undefined;
}

export interface UmpOperationSummary {
  readonly opLabel: string;
  readonly toolId: number;
  readonly toolDiameterMm: number;
  readonly cycleTimeSec: number;
  readonly cutTimeSec: number;
  readonly energyKwh: number;
  readonly co2Kg: number;
  readonly removedVolumeMm3: number;
  readonly peakCuttingForceN: number;
  readonly peakSpindleTorqueNm: number;
  readonly toolWearFraction: number;
  readonly surfaceRoughnessRaUm: number;
}

export interface UmpCollisionWitness {
  readonly segmentIndex: number;
  readonly sourceLine?: number | undefined;
  readonly position: readonly [number, number, number];
  readonly stockZ: number;
  readonly penetrationMm: number;
  readonly message: string;
}

export interface HeightfieldMeshExport {
  readonly vertices: Float32Array;
  readonly indices: Uint32Array;
  readonly normals: Float32Array;
  readonly vertexCount: number;
  readonly triangleCount: number;
}

export interface AstmE3012UmpResult {
  readonly standard: "ASTM E3012-20";
  readonly programName: string;
  readonly format: MachiningProgram["format"];
  readonly material: UmpMaterialPreset;
  readonly inputs: {
    readonly stockVolumeMm3: number;
    readonly stockMassKg: number;
    readonly stockEmbodiedCo2Kg: number;
    readonly electricalEnergyKwh: number;
    readonly coolantVolumeL: number;
    readonly toolCount: number;
  };
  readonly ppi: {
    readonly segmentCount: number;
    readonly cutSegmentCount: number;
    readonly rapidSegmentCount: number;
    readonly plungeSegmentCount: number;
    readonly toolIds: readonly number[];
  };
  readonly transformations: {
    readonly peakMrrCm3Min: number;
    readonly avgMrrCm3Min: number;
    readonly peakCuttingPowerKw: number;
    readonly peakCuttingForceN: number;
    readonly peakSpindleTorqueNm: number;
    readonly estimatedRaUm: number;
    readonly maxToolWearFraction: number;
  };
  readonly outputs: {
    readonly cycleTimeSec: number;
    readonly cuttingTimeSec: number;
    readonly rapidTimeSec: number;
    readonly totalEnergyKwh: number;
    readonly activeCuttingEnergyKwh: number;
    readonly idleAndSpindleEnergyKwh: number;
    readonly scope2Co2Kg: number;
    readonly swarfVolumeMm3: number;
    readonly swarfMassKg: number;
    readonly finalPartMassKg: number;
    readonly removedVolumePct: number;
    readonly buyToFlyRatio: number;
    readonly unitCostUsd: number;
    readonly energyCostUsd: number;
    readonly machineCostUsd: number;
    readonly toolWearCostUsd: number;
    readonly materialCostUsd: number;
    readonly coolantCostUsd: number;
  };
  readonly operations: readonly UmpOperationSummary[];
  readonly telemetry: readonly MachiningTelemetryPoint[];
  readonly collisions: readonly UmpCollisionWitness[];
}

function resolveMaterialPreset(program: MachiningProgram, overrideId?: UmpMaterialId): UmpMaterialPreset {
  if (overrideId && UMP_MATERIAL_PRESETS[overrideId]) {
    return UMP_MATERIAL_PRESETS[overrideId];
  }
  const stockMat = (program.stock.material ?? "").toUpperCase();
  if (stockMat.includes("7075")) return UMP_MATERIAL_PRESETS["7075-T6"];
  if (stockMat.includes("304") || stockMat.includes("STEEL")) return UMP_MATERIAL_PRESETS["304-SS"];
  if (stockMat.includes("TI") || stockMat.includes("TITANIUM")) return UMP_MATERIAL_PRESETS["Ti-6Al-4V"];
  if (program.format === "excellon" || stockMat.includes("FR4") || stockMat.includes("PCB")) {
    return UMP_MATERIAL_PRESETS["FR4-PCB"];
  }
  return UMP_MATERIAL_PRESETS["6061-T6"];
}

/**
 * Detects rapid (`G00`) moves that dip below the current uncut stock height `currentZ(x, y)`.
 */
export function detectRapidStockCollisions(
  program: MachiningProgram,
  options: { gridResolution?: number | undefined; toleranceMm?: number | undefined } = {},
): UmpCollisionWitness[] {
  const res = Math.max(24, Math.min(256, Math.floor(options.gridResolution ?? 96)));
  const tol = Math.max(0.02, options.toleranceMm ?? 0.25);
  const engine = new HeightfieldMillingEngine(program, { resolutionX: res, resolutionY: res });
  const collisions: UmpCollisionWitness[] = [];

  const minX = program.stock.min[0];
  const minY = program.stock.min[1];
  const maxX = program.stock.max[0];
  const maxY = program.stock.max[1];
  const sizeX = Math.max(1e-3, maxX - minX);
  const sizeY = Math.max(1e-3, maxY - minY);
  const total = program.segments.length;
  if (total === 0) return collisions;

  for (let i = 0; i < total; i++) {
    const seg = program.segments[i]!;
    if (seg.kind === "rapid") {
      const steps = 6;
      let worstPen = 0;
      let worstPos: [number, number, number] | null = null;
      let worstStockZ = 0;

      for (let k = 0; k <= steps; k++) {
        const u = k / steps;
        const px = seg.start[0] + (seg.end[0] - seg.start[0]) * u;
        const py = seg.start[1] + (seg.end[1] - seg.start[1]) * u;
        const pz = seg.start[2] + (seg.end[2] - seg.start[2]) * u;

        if (px < minX || px > maxX || py < minY || py > maxY) continue;
        const ix = Math.max(0, Math.min(engine.nx - 1, Math.round(((px - minX) / sizeX) * (engine.nx - 1))));
        const iy = Math.max(0, Math.min(engine.ny - 1, Math.round(((py - minY) / sizeY) * (engine.ny - 1))));
        const stockZ = engine.currentZ[iy * engine.nx + ix]!;
        const pen = stockZ - pz;
        if (pen > tol && pen > worstPen) {
          worstPen = pen;
          worstPos = [px, py, pz];
          worstStockZ = stockZ;
        }
      }

      if (worstPos) {
        collisions.push({
          segmentIndex: i,
          sourceLine: seg.sourceLine,
          position: worstPos,
          stockZ: Number(worstStockZ.toFixed(3)),
          penetrationMm: Number(worstPen.toFixed(3)),
          message: `Rapid move at segment #${i + 1}${seg.sourceLine ? ` (L${seg.sourceLine})` : ""} intersects stock by ${worstPen.toFixed(2)} mm`,
        });
      }
    }
    engine.stepToProgress((i + 1) / total, (i + 1) * 0.05);
  }

  return collisions;
}

/**
 * Evaluates a `MachiningProgram` under the NIST Unit Manufacturing Process (ASTM E3012)
 * framework, returning mass/energy/CO2e/tool-wear/cost accounts and operation summaries.
 */
export function evaluateUmpFromMachiningProgram(
  program: MachiningProgram,
  config: UmpCostAndGridConfig = {},
): AstmE3012UmpResult {
  const material = resolveMaterialPreset(program, config.material);
  const gridCarbon = Math.max(0, config.gridCarbonIntensityKgPerKwh ?? 0.386);
  const elecRate = Math.max(0, config.electricityRateUsdPerKwh ?? 0.16);
  const machineRateHr = Math.max(0, config.machineRateUsdPerHr ?? 85.0);
  const toolCost = Math.max(0, config.toolCostUsd ?? 42.0);
  const idleKw = Math.max(0, config.idlePowerKw ?? 1.4);
  const spindleBaseKw = Math.max(0, config.spindleBaseKw ?? 0.6);
  const rapidFeed = Math.max(100, config.rapidFeedrateMmPerMin ?? 12000);
  const coolantFlow = Math.max(0, config.coolantFlowLPerMin ?? 0.12);
  const coolantRate = Math.max(0, config.coolantRateUsdPerL ?? 6.0);
  const res = Math.max(24, Math.min(256, Math.floor(config.gridResolution ?? 96)));

  const sizeX = Math.max(1e-3, program.stock.max[0] - program.stock.min[0]);
  const sizeY = Math.max(1e-3, program.stock.max[1] - program.stock.min[1]);
  const sizeZ = Math.max(1e-3, program.stock.max[2] - program.stock.min[2]);
  const stockVolumeMm3 = sizeX * sizeY * sizeZ;
  const stockMassKg = stockVolumeMm3 * 1e-9 * material.densityKgPerM3;
  const stockEmbodiedCo2Kg = stockMassKg * material.embodiedCo2KgPerKg;

  const telemetry = simulateMachiningTelemetry(program, {
    specificCuttingEnergyJPerMm3: material.specificCuttingEnergyJPerMm3,
    rapidFeedrateMmPerMin: rapidFeed,
    maxSamples: 500,
  });

  const engine = new HeightfieldMillingEngine(program, { resolutionX: res, resolutionY: res });
  const segments = program.segments;
  const total = segments.length;

  interface OpAccum {
    opLabel: string;
    toolId: number;
    toolDiameterMm: number;
    cycleTimeSec: number;
    cutTimeSec: number;
    activeEnergyJ: number;
    removedVolMm3: number;
    peakForceN: number;
    peakTorqueNm: number;
    wearFraction: number;
    raSum: number;
    raCount: number;
  }

  const opMap = new Map<string, OpAccum>();
  let cutCount = 0;
  let rapidCount = 0;
  let plungeCount = 0;
  let cycleTimeSec = 0;
  let cuttingTimeSec = 0;
  let rapidTimeSec = 0;
  let activeCuttingEnergyJ = 0;
  let peakMrrCm3Min = 0;
  let mrrWeightedSum = 0;
  let peakCuttingPowerKw = 0;
  let peakCuttingForceN = 0;
  let peakSpindleTorqueNm = 0;
  let prevRemovedRatio = 0;
  let sumRaUm = 0;
  let raSamples = 0;
  const toolWearById = new Map<number, number>();
  const toolIdsSet = new Set<number>();

  for (let i = 0; i < total; i++) {
    const seg = segments[i]!;
    toolIdsSet.add(seg.toolId);
    const tool = program.tools[seg.toolId] ?? { id: seg.toolId, type: "flat" as const, diameter: 6, fluteLength: 20 };

    const length = Math.hypot(seg.end[0] - seg.start[0], seg.end[1] - seg.start[1], seg.end[2] - seg.start[2]);
    const isRapid = seg.kind === "rapid";
    if (seg.kind === "rapid") rapidCount++;
    else if (seg.kind === "plunge") plungeCount++;
    else cutCount++;

    const feed = isRapid ? rapidFeed : Math.max(10, seg.feedRate ?? 500);
    const rpm = isRapid ? 0 : Math.max(100, seg.spindleRpm ?? 6000);
    const dt = length > 1e-6 ? length / (feed / 60) : 0.01;
    cycleTimeSec += dt;

    const frame = engine.stepToProgress((i + 1) / total, cycleTimeSec);
    const deltaRemovedVolMm3 = Math.max(0, (frame.removedVolumeRatio - prevRemovedRatio) * stockVolumeMm3);
    prevRemovedRatio = frame.removedVolumeRatio;

    let powerW = 0;
    let forceN = 0;
    let torqueNm = 0;
    let mrrCm3Min = 0;
    let segWear = 0;
    let segRa = 0;

    if (!isRapid) {
      cuttingTimeSec += dt;
      const mrrMm3PerSec =
        deltaRemovedVolMm3 > 0
          ? deltaRemovedVolMm3 / dt
          : (Math.max(0.2, program.stock.max[2] - Math.min(seg.start[2], seg.end[2])) *
              Math.max(0.5, tool.diameter * 0.5) *
              feed) /
            60;
      mrrCm3Min = mrrMm3PerSec * 0.06;
      powerW = mrrMm3PerSec * material.specificCuttingEnergyJPerMm3;
      const powerKw = powerW / 1000;
      if (mrrCm3Min > peakMrrCm3Min) peakMrrCm3Min = mrrCm3Min;
      if (powerKw > peakCuttingPowerKw) peakCuttingPowerKw = powerKw;
      mrrWeightedSum += mrrCm3Min * dt;

      const cuttingSpeedMMin = Math.max(1, (Math.PI * tool.diameter * rpm) / 1000);
      const cuttingSpeedMPerSec = cuttingSpeedMMin / 60;
      forceN = powerW / Math.max(0.1, cuttingSpeedMPerSec);
      torqueNm = (powerW * 60) / (2 * Math.PI * Math.max(1, rpm));
      if (forceN > peakCuttingForceN) peakCuttingForceN = forceN;
      if (torqueNm > peakSpindleTorqueNm) peakSpindleTorqueNm = torqueNm;

      // Taylor tool life T_life_min = (C / V)^(1 / n)
      const tLifeMin = Math.pow(Math.max(0.05, material.taylorC / cuttingSpeedMMin), 1 / material.taylorN);
      segWear = dt / 60 / Math.max(0.1, tLifeMin);
      toolWearById.set(seg.toolId, (toolWearById.get(seg.toolId) ?? 0) + segWear);

      // Theoretical Ra (um): fz^2 / (32 * r_nose) * 1000
      const flutes = tool.type === "face" ? 5 : 3;
      const feedPerToothMm = feed / (rpm * flutes);
      const noseRadiusMm = Math.max(0.2, tool.cornerRadius ?? tool.diameter * 0.08);
      segRa = Math.min(12.5, Math.max(0.2, ((feedPerToothMm * feedPerToothMm) / (32 * noseRadiusMm)) * 1000));
      sumRaUm += segRa;
      raSamples++;

      activeCuttingEnergyJ += powerW * dt;
    } else {
      rapidTimeSec += dt;
    }

    const opKey = `${seg.opLabel ?? `Tool ${seg.toolId}`}::${seg.toolId}`;
    let acc = opMap.get(opKey);
    if (!acc) {
      acc = {
        opLabel: seg.opLabel ?? `T${seg.toolId} Machining`,
        toolId: seg.toolId,
        toolDiameterMm: tool.diameter,
        cycleTimeSec: 0,
        cutTimeSec: 0,
        activeEnergyJ: 0,
        removedVolMm3: 0,
        peakForceN: 0,
        peakTorqueNm: 0,
        wearFraction: 0,
        raSum: 0,
        raCount: 0,
      };
      opMap.set(opKey, acc);
    }
    acc.cycleTimeSec += dt;
    if (!isRapid) {
      acc.cutTimeSec += dt;
      acc.activeEnergyJ += powerW * dt;
      acc.removedVolMm3 += deltaRemovedVolMm3;
      if (forceN > acc.peakForceN) acc.peakForceN = forceN;
      if (torqueNm > acc.peakTorqueNm) acc.peakTorqueNm = torqueNm;
      acc.wearFraction += segWear;
      acc.raSum += segRa;
      acc.raCount++;
    }
  }

  const activeCuttingEnergyKwh = activeCuttingEnergyJ / 3_600_000;
  const idleAndSpindleEnergyKwh = (idleKw * cycleTimeSec + spindleBaseKw * cuttingTimeSec) / 3600;
  const totalEnergyKwh = activeCuttingEnergyKwh + idleAndSpindleEnergyKwh;
  const scope2Co2Kg = totalEnergyKwh * gridCarbon;

  const swarfVolumeMm3 = prevRemovedRatio * stockVolumeMm3;
  const swarfMassKg = swarfVolumeMm3 * 1e-9 * material.densityKgPerM3;
  const finalPartMassKg = Math.max(0, stockMassKg - swarfMassKg);
  const buyToFlyRatio = finalPartMassKg > 1e-6 ? stockMassKg / finalPartMassKg : 1;

  let maxToolWearFraction = 0;
  let totalToolWearSum = 0;
  for (const w of toolWearById.values()) {
    if (w > maxToolWearFraction) maxToolWearFraction = w;
    totalToolWearSum += w;
  }

  const coolantVolumeL = (cuttingTimeSec / 60) * coolantFlow;
  const energyCostUsd = totalEnergyKwh * elecRate;
  const machineCostUsd = (cycleTimeSec / 3600) * machineRateHr;
  const toolWearCostUsd = totalToolWearSum * toolCost;
  const materialCostUsd = stockMassKg * material.rawStockCostUsdPerKg;
  const coolantCostUsd = coolantVolumeL * coolantRate;
  const unitCostUsd = energyCostUsd + machineCostUsd + toolWearCostUsd + materialCostUsd + coolantCostUsd;

  const operations: UmpOperationSummary[] = [];
  for (const acc of opMap.values()) {
    const opEnergyKwh =
      acc.activeEnergyJ / 3_600_000 + (idleKw * acc.cycleTimeSec + spindleBaseKw * acc.cutTimeSec) / 3600;
    operations.push({
      opLabel: acc.opLabel,
      toolId: acc.toolId,
      toolDiameterMm: acc.toolDiameterMm,
      cycleTimeSec: Number(acc.cycleTimeSec.toFixed(3)),
      cutTimeSec: Number(acc.cutTimeSec.toFixed(3)),
      energyKwh: Number(opEnergyKwh.toFixed(5)),
      co2Kg: Number((opEnergyKwh * gridCarbon).toFixed(5)),
      removedVolumeMm3: Number(acc.removedVolMm3.toFixed(2)),
      peakCuttingForceN: Number(acc.peakForceN.toFixed(2)),
      peakSpindleTorqueNm: Number(acc.peakTorqueNm.toFixed(3)),
      toolWearFraction: Number(acc.wearFraction.toFixed(6)),
      surfaceRoughnessRaUm: Number((acc.raCount > 0 ? acc.raSum / acc.raCount : 1.6).toFixed(3)),
    });
  }

  const collisions = detectRapidStockCollisions(program, { gridResolution: res });

  return {
    standard: "ASTM E3012-20",
    programName: program.name,
    format: program.format,
    material,
    inputs: {
      stockVolumeMm3: Number(stockVolumeMm3.toFixed(2)),
      stockMassKg: Number(stockMassKg.toFixed(4)),
      stockEmbodiedCo2Kg: Number(stockEmbodiedCo2Kg.toFixed(4)),
      electricalEnergyKwh: Number(totalEnergyKwh.toFixed(5)),
      coolantVolumeL: Number(coolantVolumeL.toFixed(4)),
      toolCount: Math.max(1, Object.keys(program.tools).length),
    },
    ppi: {
      segmentCount: total,
      cutSegmentCount: cutCount,
      rapidSegmentCount: rapidCount,
      plungeSegmentCount: plungeCount,
      toolIds: Array.from(toolIdsSet).sort((a, b) => a - b),
    },
    transformations: {
      peakMrrCm3Min: Number(peakMrrCm3Min.toFixed(3)),
      avgMrrCm3Min: Number((cuttingTimeSec > 1e-6 ? mrrWeightedSum / cuttingTimeSec : 0).toFixed(3)),
      peakCuttingPowerKw: Number(peakCuttingPowerKw.toFixed(4)),
      peakCuttingForceN: Number(peakCuttingForceN.toFixed(2)),
      peakSpindleTorqueNm: Number(peakSpindleTorqueNm.toFixed(3)),
      estimatedRaUm: Number((raSamples > 0 ? sumRaUm / raSamples : 1.6).toFixed(3)),
      maxToolWearFraction: Number(maxToolWearFraction.toFixed(6)),
    },
    outputs: {
      cycleTimeSec: Number(cycleTimeSec.toFixed(3)),
      cuttingTimeSec: Number(cuttingTimeSec.toFixed(3)),
      rapidTimeSec: Number(rapidTimeSec.toFixed(3)),
      totalEnergyKwh: Number(totalEnergyKwh.toFixed(5)),
      activeCuttingEnergyKwh: Number(activeCuttingEnergyKwh.toFixed(5)),
      idleAndSpindleEnergyKwh: Number(idleAndSpindleEnergyKwh.toFixed(5)),
      scope2Co2Kg: Number(scope2Co2Kg.toFixed(5)),
      swarfVolumeMm3: Number(swarfVolumeMm3.toFixed(2)),
      swarfMassKg: Number(swarfMassKg.toFixed(4)),
      finalPartMassKg: Number(finalPartMassKg.toFixed(4)),
      removedVolumePct: Number((prevRemovedRatio * 100).toFixed(3)),
      buyToFlyRatio: Number(buyToFlyRatio.toFixed(3)),
      unitCostUsd: Number(unitCostUsd.toFixed(3)),
      energyCostUsd: Number(energyCostUsd.toFixed(4)),
      machineCostUsd: Number(machineCostUsd.toFixed(4)),
      toolWearCostUsd: Number(toolWearCostUsd.toFixed(4)),
      materialCostUsd: Number(materialCostUsd.toFixed(4)),
      coolantCostUsd: Number(coolantCostUsd.toFixed(4)),
    },
    operations,
    telemetry,
    collisions,
  };
}

/**
 * Exports a watertight indexed triangle mesh (top heightfield + 4 side skirts + bottom plate)
 * from the current `HeightfieldMillingEngine` state for FEA, CFD, and QIF deviation checks.
 */
export function exportHeightfieldToMesh(engine: HeightfieldMillingEngine): HeightfieldMeshExport {
  const { nx, ny, currentZ } = engine;
  const { min, max } = engine.program.stock;
  const minX = min[0];
  const minY = min[1];
  const minZ = min[2];
  const sizeX = Math.max(1e-3, max[0] - minX);
  const sizeY = Math.max(1e-3, max[1] - minY);
  const dx = sizeX / (nx - 1);
  const dy = sizeY / (ny - 1);

  // Top vertices: nx*ny, Bottom vertices: nx*ny (shared grid topology so side skirts close seamlessly)
  const topCount = nx * ny;
  const vertexCount = topCount * 2;
  const vertices = new Float32Array(vertexCount * 3);
  const normals = new Float32Array(vertexCount * 3);

  for (let iy = 0; iy < ny; iy++) {
    const py = minY + iy * dy;
    for (let ix = 0; ix < nx; ix++) {
      const px = minX + ix * dx;
      const idx = iy * nx + ix;
      const pz = currentZ[idx]!;

      // Top grid vertex
      const tOff = idx * 3;
      vertices[tOff] = px;
      vertices[tOff + 1] = py;
      vertices[tOff + 2] = pz;

      // Finite-difference normal on top surface
      const xl = currentZ[iy * nx + Math.max(0, ix - 1)]!;
      const xr = currentZ[iy * nx + Math.min(nx - 1, ix + 1)]!;
      const yd = currentZ[Math.max(0, iy - 1) * nx + ix]!;
      const yu = currentZ[Math.min(ny - 1, iy + 1) * nx + ix]!;
      const dzdx = (xr - xl) / (2 * dx);
      const dzdy = (yu - yd) / (2 * dy);
      const nLen = Math.hypot(-dzdx, -dzdy, 1) || 1;
      normals[tOff] = -dzdx / nLen;
      normals[tOff + 1] = -dzdy / nLen;
      normals[tOff + 2] = 1 / nLen;

      // Bottom grid vertex
      const bOff = (topCount + idx) * 3;
      vertices[bOff] = px;
      vertices[bOff + 1] = py;
      vertices[bOff + 2] = minZ;
      normals[bOff] = 0;
      normals[bOff + 1] = 0;
      normals[bOff + 2] = -1;
    }
  }

  const topTris = (nx - 1) * (ny - 1) * 2;
  const botTris = (nx - 1) * (ny - 1) * 2;
  const skirtTris = ((nx - 1) * 2 + (ny - 1) * 2) * 2;
  const triangleCount = topTris + botTris + skirtTris;
  const indices = new Uint32Array(triangleCount * 3);
  let ptr = 0;

  // Top & Bottom faces
  for (let iy = 0; iy < ny - 1; iy++) {
    for (let ix = 0; ix < nx - 1; ix++) {
      const a = iy * nx + ix;
      const b = a + 1;
      const c = (iy + 1) * nx + ix;
      const d = c + 1;
      // Top CCW (+Z normal)
      indices[ptr++] = a;
      indices[ptr++] = b;
      indices[ptr++] = d;
      indices[ptr++] = a;
      indices[ptr++] = d;
      indices[ptr++] = c;

      // Bottom CW (-Z normal)
      const ba = topCount + a;
      const bb = topCount + b;
      const bc = topCount + c;
      const bd = topCount + d;
      indices[ptr++] = ba;
      indices[ptr++] = bd;
      indices[ptr++] = bb;
      indices[ptr++] = ba;
      indices[ptr++] = bc;
      indices[ptr++] = bd;
    }
  }

  const emitSkirtQuad = (t0: number, t1: number): void => {
    const b0 = topCount + t0;
    const b1 = topCount + t1;
    indices[ptr++] = t0;
    indices[ptr++] = b0;
    indices[ptr++] = b1;
    indices[ptr++] = t0;
    indices[ptr++] = b1;
    indices[ptr++] = t1;
  };

  // South edge (iy = 0, outward -Y)
  for (let ix = 0; ix < nx - 1; ix++) emitSkirtQuad(ix, ix + 1);
  // North edge (iy = ny - 1, outward +Y)
  for (let ix = nx - 1; ix > 0; ix--) emitSkirtQuad((ny - 1) * nx + ix, (ny - 1) * nx + ix - 1);
  // East edge (ix = nx - 1, outward +X)
  for (let iy = 0; iy < ny - 1; iy++) emitSkirtQuad(iy * nx + (nx - 1), (iy + 1) * nx + (nx - 1));
  // West edge (ix = 0, outward -X)
  for (let iy = ny - 1; iy > 0; iy--) emitSkirtQuad(iy * nx, (iy - 1) * nx);

  return {
    vertices,
    indices,
    normals,
    vertexCount,
    triangleCount,
  };
}
