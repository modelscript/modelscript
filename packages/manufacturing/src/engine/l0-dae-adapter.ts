// SPDX-License-Identifier: AGPL-3.0-or-later

import type { ManufacturingFidelity, ModelScriptManifest } from "@modelscript/runtime";
import type { WorkpieceQualityFeature } from "../types.js";
import { advanceWorkpieceState } from "../workpiece.js";
import type { UmpExecutionRequest, UmpExecutionResult, UmpFidelityAdapter, UmpTelemetrySample } from "./types.js";

export type UmpProcessFamily =
  "subtractive" | "additive" | "heat-treat" | "molding" | "forming" | "joining" | "generic";

export function classifyUmpFamily(ump: ModelScriptManifest): UmpProcessFamily {
  const hint = `${(ump.manufacturing?.taxonomy ?? []).join(" ")} ${ump.name}`.toLowerCase();
  if (hint.includes("molding") || hint.includes("injection") || hint.includes("din8580:1.2")) {
    return "molding";
  }
  if (hint.includes("forming") || hint.includes("stamping") || hint.includes("din8580:2")) {
    return "forming";
  }
  if (hint.includes("joining") || hint.includes("reflow") || hint.includes("solder") || hint.includes("din8580:4")) {
    return "joining";
  }
  if (hint.includes("din8580:3") || hint.includes("milling") || hint.includes("subtractive")) {
    return "subtractive";
  }
  if (hint.includes("din8580:1") || hint.includes("lpbf") || hint.includes("additive")) {
    return "additive";
  }
  if (hint.includes("din8580:6") || hint.includes("heat") || hint.includes("furnace")) {
    return "heat-treat";
  }
  return "generic";
}

export function numParam(params: Record<string, number | string | boolean>, key: string, fallback: number): number {
  const val = params[key];
  return typeof val === "number" && Number.isFinite(val) ? val : fallback;
}

function firstMaterial(req: UmpExecutionRequest): ModelScriptManifest | undefined {
  return Object.values(req.binding.materials)[0];
}

function firstTool(req: UmpExecutionRequest): ModelScriptManifest | undefined {
  return Object.values(req.binding.tools)[0];
}

function materialDensityKgM3(mat: ModelScriptManifest | undefined): number {
  return mat?.manufacturing?.envelope?.metrics?.["densityKgM3"] ?? 4430;
}

function materialMachinability(mat: ModelScriptManifest | undefined): number {
  return Math.max(0.1, mat?.manufacturing?.envelope?.metrics?.["machinabilityIndex"] ?? 0.5);
}

function defaultTimestamp(req: UmpExecutionRequest): string {
  return req.timestampIso ?? "2026-12-05T00:00:00Z";
}

function defaultCarbonIntensity(req: UmpExecutionRequest): number {
  return req.carbonIntensityKgPerKwh ?? 0.4;
}

function executeSubtractiveL0(req: UmpExecutionRequest): UmpExecutionResult {
  const mat = firstMaterial(req);
  const tool = firstTool(req);
  const p = req.parameters;

  const spindleRpm = Math.max(100, numParam(p, "spindleRpm", 4500));
  const feedMmMin = Math.max(10, numParam(p, "feedMmMin", 600));
  const axialDepthMm = Math.max(0.05, numParam(p, "axialDepthMm", 1.5));
  const radialDepthMm = Math.max(0.05, numParam(p, "radialDepthMm", 4.0));
  const toolDiameterMm = Math.max(0.5, numParam(p, "toolDiameterMm", 10));
  const flutes = Math.max(1, numParam(p, "flutes", 4));
  const volumeToRemoveMm3 = Math.max(1, numParam(p, "volumeToRemoveMm3", 2500));
  const cornerRadiusMm = Math.max(0.05, numParam(p, "cornerRadiusMm", 0.4));

  const mrrMm3Min = feedMmMin * axialDepthMm * radialDepthMm;
  const cycleTimeSec = (volumeToRemoveMm3 / mrrMm3Min) * 60;
  const density = materialDensityKgM3(mat);
  const chipsMassKg = volumeToRemoveMm3 * 1e-9 * density;

  const machinability = materialMachinability(mat);
  const kc11 = 1600 / machinability; // specific cutting pressure N/mm^2
  const feedPerToothMm = feedMmMin / (spindleRpm * flutes);
  const cuttingForceN = kc11 * axialDepthMm * Math.pow(Math.max(0.01, feedPerToothMm), 0.75);
  const cuttingSpeedMMin = (Math.PI * toolDiameterMm * spindleRpm) / 1000;
  const cuttingPowerKw = (cuttingForceN * cuttingSpeedMMin) / 60000;
  const idlePowerKw = 1.6;
  const totalPowerKw = idlePowerKw + cuttingPowerKw;
  const torqueNm = (cuttingForceN * (toolDiameterMm / 2)) / 1000;

  // Taylor-like tool wear fraction over cycle
  const toolWearFraction = Math.min(1, (cycleTimeSec / 3600) * Math.pow(cuttingSpeedMMin / 80, 2.2) * 0.15);

  // Theoretical kinematic Ra (um) clamped by machine capability
  const kinematicRaUm = (Math.pow(feedPerToothMm, 2) / (32 * cornerRadiusMm)) * 1000;
  const toolMinRa = tool?.manufacturing?.envelope?.roughnessMinUm ?? 0.4;
  const surfaceRoughnessRaUm = Math.max(toolMinRa, Math.min(3.2, Number(kinematicRaUm.toFixed(4)) || toolMinRa));

  const energyKwh = totalPowerKw * (cycleTimeSec / 3600);
  const co2Kg = energyKwh * defaultCarbonIntensity(req);
  const coolantLiters = (cycleTimeSec / 3600) * 0.25;
  const costUsd = (cycleTimeSec / 3600) * 95 + energyKwh * 0.15 + toolWearFraction * 38;

  const prevVol = req.workpiece.geometry.volumeMm3 ?? 44500;
  const nextVol = Math.max(100, prevVol - volumeToRemoveMm3);
  const nextMassKg = nextVol * 1e-9 * density;

  const updatedFeatures: WorkpieceQualityFeature[] = req.workpiece.features.map((f) => {
    const minTol = Math.min(f.tolerancePlusMm, f.toleranceMinusMm);
    const predictedValueMm = Number((f.nominalMm + Math.min(minTol * 0.35, 0.004)).toFixed(5));
    const inSpec =
      predictedValueMm >= f.nominalMm - f.toleranceMinusMm && predictedValueMm <= f.nominalMm + f.tolerancePlusMm;
    return { ...f, predictedValueMm, inSpec };
  });

  const telemetry: UmpTelemetrySample[] = [0, 0.25, 0.5, 0.75, 1].map((frac) => ({
    timeSec: Number((cycleTimeSec * frac).toFixed(2)),
    powerKw: Number((frac === 0 ? idlePowerKw : totalPowerKw).toFixed(4)),
    temperatureK: Number((295 + 65 * Math.sqrt(frac) * (1 / machinability) * 0.35).toFixed(2)),
    spindleRpm,
    cuttingForceN: Number(cuttingForceN.toFixed(2)),
    torqueNm: Number(torqueNm.toFixed(3)),
    toolWearFraction: Number((toolWearFraction * frac).toFixed(5)),
  }));

  const kpiDelta = {
    cycleTimeSec: Number(cycleTimeSec.toFixed(3)),
    energyKwh: Number(energyKwh.toFixed(5)),
    co2Kg: Number(co2Kg.toFixed(5)),
    costUsd: Number(costUsd.toFixed(4)),
    scrapMassKg: Number(chipsMassKg.toFixed(5)),
    toolWearFraction: Number(toolWearFraction.toFixed(5)),
  };

  const workpieceOut = advanceWorkpieceState(req.workpiece, {
    step: {
      stepId: req.stepId,
      umpPackage: req.binding.ump.name,
      umpVersion: req.binding.ump.version,
      toolPackage: tool?.name,
      materialPackage: mat?.name,
      timestampIso: defaultTimestamp(req),
      fidelity: "L0-dae",
      parameters: req.parameters,
    },
    geometry: {
      ...req.workpiece.geometry,
      volumeMm3: Number(nextVol.toFixed(2)),
      massKg: Number(nextMassKg.toFixed(5)),
    },
    materialState: {
      surfaceRoughnessRaUm,
      temperatureK: Number((295 + 12).toFixed(2)),
    },
    features: updatedFeatures,
    kpiDelta,
  });

  return {
    workpieceOut,
    kpiDelta,
    telemetry,
    waste: {
      chipsMassKg: kpiDelta.scrapMassKg,
      powderWasteKg: 0,
      coolantLiters: Number(coolantLiters.toFixed(4)),
      shieldGasLiters: 0,
      co2Kg: kpiDelta.co2Kg,
    },
    fidelityUsed: "L0-dae",
    solverNotes: [
      `L0 analytical Kienzle milling: MRR=${mrrMm3Min.toFixed(1)} mm3/min, Fc=${cuttingForceN.toFixed(1)} N, Ra=${surfaceRoughnessRaUm.toFixed(3)} um.`,
    ],
  };
}

function executeAdditiveL0(req: UmpExecutionRequest): UmpExecutionResult {
  const mat = firstMaterial(req);
  const tool = firstTool(req);
  const p = req.parameters;

  const laserPowerW = Math.max(50, numParam(p, "laserPowerW", 280));
  const scanSpeedMmS = Math.max(100, numParam(p, "scanSpeedMmS", 1200));
  const hatchSpacingMm = Math.max(0.02, numParam(p, "hatchSpacingMm", 0.14));
  const layerThicknessMm = Math.max(0.01, numParam(p, "layerThicknessMm", 0.03));
  const buildVolumeMm3 = Math.max(100, numParam(p, "buildVolumeMm3", req.workpiece.geometry.volumeMm3 ?? 44500));

  const buildRateMm3S = scanSpeedMmS * hatchSpacingMm * layerThicknessMm;
  const scanTimeSec = buildVolumeMm3 / buildRateMm3S;
  const recoaterOverheadSec = (buildVolumeMm3 / 2500) * 8;
  const cycleTimeSec = scanTimeSec + recoaterOverheadSec;

  const energyDensityJMm3 = laserPowerW / buildRateMm3S;
  const meltPoolDepthUm = 30 + 0.9 * energyDensityJMm3;
  const optimalEv = 55;
  const evDeviation = Math.abs(energyDensityJMm3 - optimalEv) / optimalEv;
  const porosityFraction = Math.min(0.08, 0.001 + 0.015 * Math.pow(evDeviation, 2));
  const residualStressMpa = Math.max(120, Math.min(750, 320 + 2.8 * energyDensityJMm3));
  const surfaceRoughnessRaUm = Math.max(5.0, 6.5 + 0.04 * layerThicknessMm * 1000);

  const density = materialDensityKgM3(mat);
  const partMassKg = buildVolumeMm3 * 1e-9 * density;
  const powderWasteKg = partMassKg * 0.08;
  const avgPowerKw = 2.8 + laserPowerW / 1000;
  const energyKwh = avgPowerKw * (cycleTimeSec / 3600);
  const co2Kg = energyKwh * defaultCarbonIntensity(req);
  const shieldGasLiters = (cycleTimeSec / 60) * 6.0; // Argon purge
  const costUsd = (cycleTimeSec / 3600) * 65 + partMassKg * 320 + energyKwh * 0.15;

  const telemetry: UmpTelemetrySample[] = [0, 0.25, 0.5, 0.75, 1].map((frac) => ({
    timeSec: Number((cycleTimeSec * frac).toFixed(2)),
    powerKw: Number(avgPowerKw.toFixed(4)),
    temperatureK: Number((353 + 120 * Math.sin(Math.PI * Math.min(1, frac * 0.8 + 0.1))).toFixed(2)),
    meltPoolDepthUm: Number(meltPoolDepthUm.toFixed(2)),
  }));

  const kpiDelta = {
    cycleTimeSec: Number(cycleTimeSec.toFixed(3)),
    energyKwh: Number(energyKwh.toFixed(5)),
    co2Kg: Number(co2Kg.toFixed(5)),
    costUsd: Number(costUsd.toFixed(4)),
    scrapMassKg: Number(powderWasteKg.toFixed(5)),
    toolWearFraction: 0,
  };

  const workpieceOut = advanceWorkpieceState(req.workpiece, {
    step: {
      stepId: req.stepId,
      umpPackage: req.binding.ump.name,
      umpVersion: req.binding.ump.version,
      toolPackage: tool?.name,
      materialPackage: mat?.name,
      timestampIso: defaultTimestamp(req),
      fidelity: "L0-dae",
      parameters: req.parameters,
    },
    geometry: {
      ...req.workpiece.geometry,
      volumeMm3: Number(buildVolumeMm3.toFixed(2)),
      massKg: Number(partMassKg.toFixed(5)),
    },
    materialState: {
      temperatureK: 373.15,
      residualStressMpa: Number(residualStressMpa.toFixed(2)),
      surfaceRoughnessRaUm: Number(surfaceRoughnessRaUm.toFixed(3)),
      porosityFraction: Number(porosityFraction.toFixed(6)),
    },
    kpiDelta,
  });

  return {
    workpieceOut,
    kpiDelta,
    telemetry,
    waste: {
      chipsMassKg: 0,
      powderWasteKg: kpiDelta.scrapMassKg,
      coolantLiters: 0,
      shieldGasLiters: Number(shieldGasLiters.toFixed(2)),
      co2Kg: kpiDelta.co2Kg,
    },
    fidelityUsed: "L0-dae",
    solverNotes: [
      `L0 Rosenthal LPBF: Ev=${energyDensityJMm3.toFixed(1)} J/mm3, meltPool=${meltPoolDepthUm.toFixed(1)} um, stress=${residualStressMpa.toFixed(1)} MPa.`,
    ],
  };
}

function executeHeatTreatL0(req: UmpExecutionRequest): UmpExecutionResult {
  const mat = firstMaterial(req);
  const tool = firstTool(req);
  const p = req.parameters;

  const soakTempK = Math.max(400, numParam(p, "soakTempK", 1003));
  const soakTimeMin = Math.max(5, numParam(p, "soakTimeMin", 120));
  const rampRateKMin = Math.max(1, numParam(p, "rampRateKMin", 10));

  const startTempK = req.workpiece.materialState.temperatureK || 293.15;
  const heatTimeSec = (Math.abs(soakTempK - startTempK) / rampRateKMin) * 60;
  const soakTimeSec = soakTimeMin * 60;
  const coolTimeSec = (Math.abs(soakTempK - 298.15) / (rampRateKMin * 0.8)) * 60;
  const cycleTimeSec = heatTimeSec + soakTimeSec + coolTimeSec;

  const sigmaIn = req.workpiece.materialState.residualStressMpa ?? 400;
  const activationRatio = Math.exp(-3200 / soakTempK);
  const relaxationFactor = Math.exp(-0.008 * activationRatio * soakTimeSec);
  const residualStressMpa = Math.max(5, sigmaIn * relaxationFactor);

  const avgPowerKw = 14 + 0.012 * (soakTempK - 293);
  const energyKwh = avgPowerKw * (cycleTimeSec / 3600);
  const co2Kg = energyKwh * defaultCarbonIntensity(req);
  const costUsd = (cycleTimeSec / 3600) * 35 + energyKwh * 0.15;

  const phaseFractions = soakTempK >= 950 ? { alpha: 0.92, beta: 0.08 } : req.workpiece.materialState.phaseFractions;

  const telemetry: UmpTelemetrySample[] = [0, 0.25, 0.5, 0.75, 1].map((frac) => {
    const tempK =
      frac < 0.25
        ? startTempK + (soakTempK - startTempK) * (frac / 0.25)
        : frac <= 0.75
          ? soakTempK
          : soakTempK - (soakTempK - 298.15) * ((frac - 0.75) / 0.25);
    return {
      timeSec: Number((cycleTimeSec * frac).toFixed(2)),
      powerKw: Number((frac > 0.75 ? 2.5 : avgPowerKw).toFixed(4)),
      temperatureK: Number(tempK.toFixed(2)),
    };
  });

  const kpiDelta = {
    cycleTimeSec: Number(cycleTimeSec.toFixed(3)),
    energyKwh: Number(energyKwh.toFixed(5)),
    co2Kg: Number(co2Kg.toFixed(5)),
    costUsd: Number(costUsd.toFixed(4)),
    scrapMassKg: 0,
    toolWearFraction: 0,
  };

  const workpieceOut = advanceWorkpieceState(req.workpiece, {
    step: {
      stepId: req.stepId,
      umpPackage: req.binding.ump.name,
      umpVersion: req.binding.ump.version,
      toolPackage: tool?.name,
      materialPackage: mat?.name,
      timestampIso: defaultTimestamp(req),
      fidelity: "L0-dae",
      parameters: req.parameters,
    },
    materialState: {
      temperatureK: 298.15,
      residualStressMpa: Number(residualStressMpa.toFixed(2)),
      ...(phaseFractions ? { phaseFractions } : {}),
    },
    kpiDelta,
  });

  return {
    workpieceOut,
    kpiDelta,
    telemetry,
    waste: {
      chipsMassKg: 0,
      powderWasteKg: 0,
      coolantLiters: 0,
      shieldGasLiters: 25,
      co2Kg: kpiDelta.co2Kg,
    },
    fidelityUsed: "L0-dae",
    solverNotes: [
      `L0 Arrhenius stress-relief: T=${soakTempK.toFixed(1)} K, residualStress ${sigmaIn.toFixed(1)} -> ${residualStressMpa.toFixed(1)} MPa.`,
    ],
  };
}

function executeMoldingL0(req: UmpExecutionRequest): UmpExecutionResult {
  const mat = firstMaterial(req);
  const tool = firstTool(req);
  const p = req.parameters;

  const projectedAreaCm2 = Math.max(1, numParam(p, "projectedAreaCm2", 45));
  const cavityPressureMpa = Math.max(10, numParam(p, "cavityPressureMpa", 65));
  const shotVolumeCm3 = Math.max(1, numParam(p, "shotVolumeCm3", 28));
  const injectionRateCm3S = Math.max(1, numParam(p, "injectionRateCm3S", 35));
  const wallThicknessMm = Math.max(0.4, numParam(p, "wallThicknessMm", 2.5));
  const meltTempK = Math.max(
    420,
    numParam(p, "meltTempK", mat?.manufacturing?.envelope?.metrics?.["meltTempK"] ?? 653),
  );
  const moldTempK = Math.max(
    300,
    numParam(p, "moldTempK", mat?.manufacturing?.envelope?.metrics?.["moldTempK"] ?? 453),
  );
  const ejectTempK = Math.max(320, numParam(p, "ejectTempK", 493));
  const holdTimeSec = Math.max(0.5, numParam(p, "holdTimeSec", 6));
  const moldOpenCloseSec = Math.max(1, numParam(p, "moldOpenCloseSec", 4.5));

  const clampForceKn = projectedAreaCm2 * cavityPressureMpa * 0.1;
  const fillTimeSec = shotVolumeCm3 / injectionRateCm3S;
  const thermalDiffusivityMm2S = 0.14;
  const tempRatio = Math.max(1.1, (4 / Math.PI) * ((meltTempK - moldTempK) / Math.max(10, ejectTempK - moldTempK)));
  const coolingTimeSec =
    (Math.pow(wallThicknessMm, 2) / (Math.PI * Math.PI * thermalDiffusivityMm2S)) * Math.log(tempRatio);
  const cycleTimeSec = fillTimeSec + holdTimeSec + coolingTimeSec + moldOpenCloseSec;

  const nominalShrinkage = mat?.manufacturing?.envelope?.metrics?.["shrinkageFraction"] ?? 0.012;
  const shrinkageFraction = nominalShrinkage * Math.max(0.4, 1 - 0.003 * (cavityPressureMpa - 50));
  const toolMinRa = tool?.manufacturing?.envelope?.roughnessMinUm ?? 0.4;
  const surfaceRoughnessRaUm = Math.max(toolMinRa, Number((0.6 + 0.008 * wallThicknessMm * 10).toFixed(4)));
  const residualStressMpa = Math.max(8, Number((18 + 0.15 * cavityPressureMpa).toFixed(2)));

  const density = mat?.manufacturing?.envelope?.metrics?.["densityKgM3"] ?? 1300;
  const partVolumeMm3 = shotVolumeCm3 * 1000;
  const partMassKg = partVolumeMm3 * 1e-9 * density;
  const runnerScrapKg = partMassKg * 0.06;

  const avgPowerKw = 6.5 + (clampForceKn / 1000) * 14;
  const energyKwh = avgPowerKw * (cycleTimeSec / 3600);
  const co2Kg = energyKwh * defaultCarbonIntensity(req);
  const costUsd = (cycleTimeSec / 3600) * 55 + partMassKg * 95 + energyKwh * 0.15;

  const telemetry: UmpTelemetrySample[] = [0, 0.25, 0.5, 0.75, 1].map((frac) => ({
    timeSec: Number((cycleTimeSec * frac).toFixed(2)),
    powerKw: Number((frac < 0.25 ? avgPowerKw * 1.35 : avgPowerKw * 0.85).toFixed(4)),
    temperatureK: Number((meltTempK - (meltTempK - ejectTempK) * Math.min(1, frac / 0.85)).toFixed(2)),
  }));

  const kpiDelta = {
    cycleTimeSec: Number(cycleTimeSec.toFixed(3)),
    energyKwh: Number(energyKwh.toFixed(5)),
    co2Kg: Number(co2Kg.toFixed(5)),
    costUsd: Number(costUsd.toFixed(4)),
    scrapMassKg: Number(runnerScrapKg.toFixed(5)),
    toolWearFraction: 0,
  };

  const updatedFeatures: WorkpieceQualityFeature[] = req.workpiece.features.map((f) => {
    const predictedValueMm = Number((f.nominalMm * (1 - shrinkageFraction * 0.08)).toFixed(5));
    const inSpec =
      predictedValueMm >= f.nominalMm - f.toleranceMinusMm && predictedValueMm <= f.nominalMm + f.tolerancePlusMm;
    return { ...f, predictedValueMm, inSpec };
  });

  const workpieceOut = advanceWorkpieceState(req.workpiece, {
    step: {
      stepId: req.stepId,
      umpPackage: req.binding.ump.name,
      umpVersion: req.binding.ump.version,
      toolPackage: tool?.name,
      materialPackage: mat?.name,
      timestampIso: defaultTimestamp(req),
      fidelity: "L0-dae",
      parameters: req.parameters,
    },
    geometry: {
      ...req.workpiece.geometry,
      volumeMm3: Number(partVolumeMm3.toFixed(2)),
      massKg: Number(partMassKg.toFixed(5)),
    },
    materialState: {
      temperatureK: ejectTempK,
      residualStressMpa,
      surfaceRoughnessRaUm,
    },
    features: updatedFeatures,
    kpiDelta,
  });

  return {
    workpieceOut,
    kpiDelta,
    telemetry,
    waste: {
      chipsMassKg: 0,
      powderWasteKg: kpiDelta.scrapMassKg,
      coolantLiters: 0,
      shieldGasLiters: 0,
      co2Kg: kpiDelta.co2Kg,
    },
    fidelityUsed: "L0-dae",
    solverNotes: [
      `L0 injection molding: F_clamp=${clampForceKn.toFixed(1)} kN, t_fill=${fillTimeSec.toFixed(2)} s, t_cool=${coolingTimeSec.toFixed(2)} s, shrinkage=${(shrinkageFraction * 100).toFixed(2)}%, Ra=${surfaceRoughnessRaUm.toFixed(3)} um.`,
    ],
  };
}

function executeFormingL0(req: UmpExecutionRequest): UmpExecutionResult {
  const mat = firstMaterial(req);
  const tool = firstTool(req);
  const p = req.parameters;

  const blankAreaMm2 = Math.max(100, numParam(p, "blankAreaMm2", 12000));
  const sheetThicknessMm = Math.max(0.2, numParam(p, "sheetThicknessMm", 2.0));
  const bendLengthMm = Math.max(5, numParam(p, "bendLengthMm", 120));
  const bendRadiusMm = Math.max(0.5, numParam(p, "bendRadiusMm", 6.0));
  const bendAngleDeg = Math.max(5, numParam(p, "bendAngleDeg", 90));
  const strokeMm = Math.max(10, numParam(p, "strokeMm", 80));
  const strokesPerMin = Math.max(1, numParam(p, "strokesPerMin", 24));

  const yieldMpa = mat?.manufacturing?.envelope?.metrics?.["yieldStrengthMpa"] ?? 193;
  const utsMpa = mat?.manufacturing?.envelope?.metrics?.["utsMpa"] ?? 228;
  const elasticModulusGpa = mat?.manufacturing?.envelope?.metrics?.["elasticModulusGpa"] ?? 70.3;
  const density = mat?.manufacturing?.envelope?.metrics?.["densityKgM3"] ?? 2680;

  const dieOpeningMm = Math.max(8 * sheetThicknessMm, 12);
  const bendingForceN = (1.33 * utsMpa * bendLengthMm * Math.pow(sheetThicknessMm, 2)) / dieOpeningMm;
  const blankHoldingForceN = 0.08 * utsMpa * blankAreaMm2;
  const pressForceKn = (bendingForceN + blankHoldingForceN) / 1000;
  const pressTonnageTons = pressForceKn / 9.80665;

  const springbackRatio = 3 * (yieldMpa / (elasticModulusGpa * 1000)) * (bendRadiusMm / sheetThicknessMm);
  const springbackAngleDeg = Math.max(0.1, bendAngleDeg * springbackRatio);
  const residualStressMpa = Math.max(15, 0.45 * yieldMpa * (1 + sheetThicknessMm / (2 * bendRadiusMm)));

  const cycleTimeSec = 60 / strokesPerMin;
  const formingWorkJ = pressForceKn * 1000 * (strokeMm / 1000) * 0.35;
  const avgPowerKw = 4.2 + formingWorkJ / cycleTimeSec / 1000;
  const energyKwh = avgPowerKw * (cycleTimeSec / 3600);
  const co2Kg = energyKwh * defaultCarbonIntensity(req);

  const partVolumeMm3 = blankAreaMm2 * sheetThicknessMm;
  const partMassKg = partVolumeMm3 * 1e-9 * density;
  const trimScrapKg = partMassKg * 0.12;
  const costUsd = (cycleTimeSec / 3600) * 75 + trimScrapKg * 4.5 + energyKwh * 0.15;

  const telemetry: UmpTelemetrySample[] = [0, 0.25, 0.5, 0.75, 1].map((frac) => ({
    timeSec: Number((cycleTimeSec * frac).toFixed(2)),
    powerKw: Number((frac === 0.5 ? avgPowerKw * 1.6 : avgPowerKw * 0.75).toFixed(4)),
    temperatureK: Number((295 + 13 * Math.sin(Math.PI * frac)).toFixed(2)),
  }));

  const kpiDelta = {
    cycleTimeSec: Number(cycleTimeSec.toFixed(3)),
    energyKwh: Number(energyKwh.toFixed(5)),
    co2Kg: Number(co2Kg.toFixed(5)),
    costUsd: Number(costUsd.toFixed(4)),
    scrapMassKg: Number(trimScrapKg.toFixed(5)),
    toolWearFraction: Number(Math.min(1, 0.0002 * (pressForceKn / 500)).toFixed(6)),
  };

  const workpieceOut = advanceWorkpieceState(req.workpiece, {
    step: {
      stepId: req.stepId,
      umpPackage: req.binding.ump.name,
      umpVersion: req.binding.ump.version,
      toolPackage: tool?.name,
      materialPackage: mat?.name,
      timestampIso: defaultTimestamp(req),
      fidelity: "L0-dae",
      parameters: req.parameters,
    },
    geometry: {
      ...req.workpiece.geometry,
      volumeMm3: Number(partVolumeMm3.toFixed(2)),
      massKg: Number(partMassKg.toFixed(5)),
    },
    materialState: {
      temperatureK: 308.15,
      residualStressMpa: Number(residualStressMpa.toFixed(2)),
    },
    kpiDelta,
  });

  return {
    workpieceOut,
    kpiDelta,
    telemetry,
    waste: {
      chipsMassKg: kpiDelta.scrapMassKg,
      powderWasteKg: 0,
      coolantLiters: 0,
      shieldGasLiters: 0,
      co2Kg: kpiDelta.co2Kg,
    },
    fidelityUsed: "L0-dae",
    solverNotes: [
      `L0 sheet-metal stamping: tonnage=${pressTonnageTons.toFixed(2)} t (${pressForceKn.toFixed(1)} kN), springback=${springbackAngleDeg.toFixed(2)} deg, residualStress=${residualStressMpa.toFixed(1)} MPa.`,
    ],
  };
}

function executeJoiningL0(req: UmpExecutionRequest): UmpExecutionResult {
  const mat = firstMaterial(req);
  const tool = firstTool(req);
  const p = req.parameters;

  const conveyorSpeedMmMin = Math.max(100, numParam(p, "conveyorSpeedMmMin", 750));
  const heatedLengthMm = Math.max(500, numParam(p, "heatedLengthMm", 3200));
  const peakReflowTempK = Math.max(480, numParam(p, "peakTempK", 518.15));
  const liquidusTempK = Math.max(
    450,
    numParam(p, "liquidusTempK", mat?.manufacturing?.envelope?.metrics?.["liquidusTempK"] ?? 493.15),
  );

  const cycleTimeSec = (heatedLengthMm / conveyorSpeedMmMin) * 60;
  const superheatK = Math.max(0, peakReflowTempK - liquidusTempK);
  const timeAboveLiquidusSec =
    superheatK > 0 ? Math.max(10, Math.min(cycleTimeSec * 0.45, (superheatK / 25) * cycleTimeSec * 0.22)) : 0;

  const talDeviation = Math.abs(timeAboveLiquidusSec - 60) / 60;
  const voidFraction = Math.min(0.25, Math.max(0.005, 0.015 + 0.03 * Math.pow(talDeviation, 2)));

  const avgPowerKw = 9.5 + 0.035 * (peakReflowTempK - 298.15);
  const energyKwh = avgPowerKw * (cycleTimeSec / 3600);
  const co2Kg = energyKwh * defaultCarbonIntensity(req);
  const shieldGasLiters = (cycleTimeSec / 60) * 18;
  const costUsd = (cycleTimeSec / 3600) * 42 + energyKwh * 0.15;

  const zoneTempsK = [298.15, 423.15, 453.15, peakReflowTempK, 323.15];
  const telemetry: UmpTelemetrySample[] = [0, 0.25, 0.5, 0.75, 1].map((frac, idx) => ({
    timeSec: Number((cycleTimeSec * frac).toFixed(2)),
    powerKw: Number((frac === 1 ? avgPowerKw * 0.5 : avgPowerKw).toFixed(4)),
    temperatureK: Number((zoneTempsK[idx] ?? 323.15).toFixed(2)),
  }));

  const kpiDelta = {
    cycleTimeSec: Number(cycleTimeSec.toFixed(3)),
    energyKwh: Number(energyKwh.toFixed(5)),
    co2Kg: Number(co2Kg.toFixed(5)),
    costUsd: Number(costUsd.toFixed(4)),
    scrapMassKg: 0,
    toolWearFraction: 0,
  };

  const workpieceOut = advanceWorkpieceState(req.workpiece, {
    step: {
      stepId: req.stepId,
      umpPackage: req.binding.ump.name,
      umpVersion: req.binding.ump.version,
      toolPackage: tool?.name,
      materialPackage: mat?.name,
      timestampIso: defaultTimestamp(req),
      fidelity: "L0-dae",
      parameters: req.parameters,
    },
    materialState: {
      temperatureK: 323.15,
      porosityFraction: Number(voidFraction.toFixed(5)),
    },
    kpiDelta,
  });

  return {
    workpieceOut,
    kpiDelta,
    telemetry,
    waste: {
      chipsMassKg: 0,
      powderWasteKg: 0,
      coolantLiters: 0,
      shieldGasLiters: Number(shieldGasLiters.toFixed(2)),
      co2Kg: kpiDelta.co2Kg,
    },
    fidelityUsed: "L0-dae",
    solverNotes: [
      `L0 SMT reflow soldering: T_peak=${peakReflowTempK.toFixed(2)} K, TAL=${timeAboveLiquidusSec.toFixed(1)} s, voiding=${(voidFraction * 100).toFixed(2)}%.`,
    ],
  };
}

function executeGenericL0(req: UmpExecutionRequest): UmpExecutionResult {
  const mat = firstMaterial(req);
  const tool = firstTool(req);
  const cycleTimeSec = Math.max(1, numParam(req.parameters, "cycleTimeSec", 60));
  const powerKw = Math.max(0.1, numParam(req.parameters, "powerKw", 5));
  const energyKwh = powerKw * (cycleTimeSec / 3600);
  const co2Kg = energyKwh * defaultCarbonIntensity(req);
  const kpiDelta = {
    cycleTimeSec,
    energyKwh,
    co2Kg,
    costUsd: (cycleTimeSec / 3600) * 50,
    scrapMassKg: 0,
    toolWearFraction: 0,
  };
  const workpieceOut = advanceWorkpieceState(req.workpiece, {
    step: {
      stepId: req.stepId,
      umpPackage: req.binding.ump.name,
      umpVersion: req.binding.ump.version,
      toolPackage: tool?.name,
      materialPackage: mat?.name,
      timestampIso: defaultTimestamp(req),
      fidelity: "L0-dae",
      parameters: req.parameters,
    },
    kpiDelta,
  });

  return {
    workpieceOut,
    kpiDelta,
    telemetry: [
      { timeSec: 0, powerKw, temperatureK: req.workpiece.materialState.temperatureK },
      { timeSec: cycleTimeSec, powerKw, temperatureK: req.workpiece.materialState.temperatureK },
    ],
    waste: { chipsMassKg: 0, powderWasteKg: 0, coolantLiters: 0, shieldGasLiters: 0, co2Kg },
    fidelityUsed: "L0-dae",
    solverNotes: [`L0 generic process execution: ${cycleTimeSec}s at ${powerKw} kW.`],
  };
}

/** Analytical/parametric L0 DAE solver adapter for Unit Manufacturing Processes. */
export class L0DaeAdapter implements UmpFidelityAdapter {
  readonly fidelity: ManufacturingFidelity = "L0-dae";

  execute(req: UmpExecutionRequest): UmpExecutionResult {
    const family = classifyUmpFamily(req.binding.ump);
    let base: UmpExecutionResult;
    switch (family) {
      case "subtractive":
        base = executeSubtractiveL0(req);
        break;
      case "additive":
        base = executeAdditiveL0(req);
        break;
      case "heat-treat":
        base = executeHeatTreatL0(req);
        break;
      case "molding":
        base = executeMoldingL0(req);
        break;
      case "forming":
        base = executeFormingL0(req);
        break;
      case "joining":
        base = executeJoiningL0(req);
        break;
      default:
        base = executeGenericL0(req);
        break;
    }

    const hookOverride = req.daeSolverHook?.(req);
    if (!hookOverride) {
      return base;
    }

    const mergedUncertainty = hookOverride.uncertaintyBounds ?? base.uncertaintyBounds;
    const mergedDeck = hookOverride.continuumDeck ?? base.continuumDeck;
    return {
      workpieceOut: hookOverride.workpieceOut ?? base.workpieceOut,
      kpiDelta: hookOverride.kpiDelta ?? base.kpiDelta,
      telemetry: hookOverride.telemetry ?? base.telemetry,
      waste: hookOverride.waste ?? base.waste,
      fidelityUsed: hookOverride.fidelityUsed ?? base.fidelityUsed,
      solverNotes: [...base.solverNotes, ...(hookOverride.solverNotes ?? [])],
      ...(mergedUncertainty !== undefined ? { uncertaintyBounds: mergedUncertainty } : {}),
      ...(mergedDeck !== undefined ? { continuumDeck: mergedDeck } : {}),
    };
  }
}
