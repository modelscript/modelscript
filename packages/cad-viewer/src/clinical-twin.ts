// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Clinical Disease Simulation, Closed-Loop Active Medical Device Co-Simulation,
 * and Surgical Planning / Vascular Resection Risk Analysis.
 *
 * Pure, dependency-light TypeScript engine backing `AnatomyStudioPanel` and
 * the Whole-Body Human Anatomy & Physiology Digital Twin verification suite.
 */

import type { Vec3 } from "@modelscript/cad";
import type { CardioRespiratorySample, PulsatileSimOptions } from "./anatomy-animator";
import { simulatePulsatileCardioRespiratory } from "./anatomy-animator";
import { buildCoupledWalkingPhysiologyOptions } from "./gait-animator";

export type ClinicalScenarioId =
  | "healthy_rest"
  | "exercise_brisk_walk"
  | "hemorrhagic_shock"
  | "systolic_heart_failure"
  | "aortic_stenosis"
  | "septic_shock";

export interface ClinicalScenarioPreset {
  readonly id: ClinicalScenarioId;
  readonly label: string;
  readonly category: "normal" | "cardiovascular" | "critical_care";
  readonly description: string;
  readonly physiology: PulsatileSimOptions;
  readonly defaultWalkingSpeedMps: number;
}

export const CLINICAL_SCENARIO_PRESETS: Readonly<Record<ClinicalScenarioId, ClinicalScenarioPreset>> = {
  healthy_rest: {
    id: "healthy_rest",
    label: "Healthy Rest Baseline",
    category: "normal",
    description: "Normotensive resting adult (HR 72 bpm, normal Suga-Sagawa LV elastance & valve resistances).",
    defaultWalkingSpeedMps: 0,
    physiology: {
      heartRateBpm: 72,
      respiratoryRateBpm: 14,
      eMin: 0.06,
      eMax: 2.5,
      v0Ml: 10.0,
      pLaMmhg: 7.8,
      pVenMmhg: 5.0,
      rMv: 0.008,
      rAv: 0.015,
      rSys: 1.09,
      cArt: 1.4,
      vFrcL: 2.4,
      vTidalL: 0.5,
      spo2MeanPct: 97.8,
    },
  },
  exercise_brisk_walk: {
    id: "exercise_brisk_walk",
    label: "Exercise · Brisk Walk (1.5 m/s)",
    category: "normal",
    description: "OpenSim gait-coupled autonomic drive with elevated HR, SV, and tidal ventilation.",
    defaultWalkingSpeedMps: 1.5,
    physiology: {
      ...buildCoupledWalkingPhysiologyOptions(1.5),
      spo2MeanPct: 97.4,
    },
  },
  hemorrhagic_shock: {
    id: "hemorrhagic_shock",
    label: "Hemorrhagic Shock (Hypovolemia)",
    category: "critical_care",
    description: "Acute blood loss with low atrial preload, compensatory tachycardia, and peripheral vasoconstriction.",
    defaultWalkingSpeedMps: 0,
    physiology: {
      heartRateBpm: 118,
      respiratoryRateBpm: 24,
      eMin: 0.06,
      eMax: 2.6,
      v0Ml: 10.0,
      pLaMmhg: 3.2,
      pVenMmhg: 2.5,
      rMv: 0.008,
      rAv: 0.015,
      rSys: 1.45,
      cArt: 1.1,
      vFrcL: 2.4,
      vTidalL: 0.65,
      spo2MeanPct: 93.8,
    },
  },
  systolic_heart_failure: {
    id: "systolic_heart_failure",
    label: "Systolic Heart Failure (HFrEF)",
    category: "cardiovascular",
    description: "Depressed LV systolic elastance (Emax 0.85 mmHg/mL), elevated filling pressure, and low EF.",
    defaultWalkingSpeedMps: 0,
    physiology: {
      heartRateBpm: 92,
      respiratoryRateBpm: 20,
      eMin: 0.09,
      eMax: 0.85,
      v0Ml: 12.0,
      pLaMmhg: 14.5,
      pVenMmhg: 8.5,
      rMv: 0.008,
      rAv: 0.015,
      rSys: 1.25,
      cArt: 1.3,
      vFrcL: 2.3,
      vTidalL: 0.45,
      spo2MeanPct: 93.2,
    },
  },
  aortic_stenosis: {
    id: "aortic_stenosis",
    label: "Severe Aortic Stenosis",
    category: "cardiovascular",
    description: "High aortic valve resistance producing elevated LV peak pressure and transvalvular gradient.",
    defaultWalkingSpeedMps: 0,
    physiology: {
      heartRateBpm: 78,
      respiratoryRateBpm: 16,
      eMin: 0.07,
      eMax: 3.6,
      v0Ml: 10.0,
      pLaMmhg: 10.5,
      pVenMmhg: 5.5,
      rMv: 0.008,
      rAv: 0.22,
      rSys: 1.05,
      cArt: 1.2,
      vFrcL: 2.4,
      vTidalL: 0.5,
      spo2MeanPct: 96.2,
    },
  },
  septic_shock: {
    id: "septic_shock",
    label: "Septic Shock (Vasoplegia)",
    category: "critical_care",
    description: "Profound systemic vasodilation (Rsys 0.42) causing refractory hypotension despite tachycardia.",
    defaultWalkingSpeedMps: 0,
    physiology: {
      heartRateBpm: 115,
      respiratoryRateBpm: 24,
      eMin: 0.06,
      eMax: 2.2,
      v0Ml: 10.0,
      pLaMmhg: 6.5,
      pVenMmhg: 4.0,
      rMv: 0.008,
      rAv: 0.015,
      rSys: 0.42,
      cArt: 1.6,
      vFrcL: 2.4,
      vTidalL: 0.62,
      spo2MeanPct: 92.6,
    },
  },
};

export type MedicalDeviceKind = "none" | "vasopressor" | "lvad" | "pacemaker";

export interface ClinicalSafetyInvariant {
  readonly id: string;
  readonly label: string;
  readonly metric: string;
  readonly actual: number;
  readonly threshold: string;
  readonly passed: boolean;
  readonly severity: "ok" | "warning" | "critical";
}

export interface ClinicalSimulationOptions {
  readonly durationSec?: number | undefined;
  readonly dtSec?: number | undefined;
  readonly walkingSpeedMps?: number | undefined;
  readonly heartRateOverrideBpm?: number | undefined;
  readonly targetMapMmhg?: number | undefined;
  readonly pacemakerFloorBpm?: number | undefined;
  readonly lvadFlowLPerMin?: number | undefined;
}

export interface ClinicalMetricsSummary {
  readonly heartRateBpm: number;
  readonly systolicMmhg: number;
  readonly diastolicMmhg: number;
  readonly mapMmhg: number;
  readonly edvMl: number;
  readonly esvMl: number;
  readonly strokeVolumeMl: number;
  readonly ejectionFractionPct: number;
  readonly cardiacOutputLPerMin: number;
  readonly lvPeakMmhg: number;
  readonly lvAortaGradientMmhg: number;
  readonly spo2Pct: number;
}

export interface ClinicalDeviceTelemetry {
  readonly active: boolean;
  readonly description: string;
  readonly vasopressorDoseMcgKgMin?: number | undefined;
  readonly lvadPumpFlowLPerMin?: number | undefined;
  readonly pacedBpm?: number | undefined;
}

export interface ClinicalSimulationSummary {
  readonly scenarioId: ClinicalScenarioId;
  readonly deviceKind: MedicalDeviceKind;
  readonly effectiveOptions: PulsatileSimOptions;
  readonly samples: CardioRespiratorySample[];
  readonly metrics: ClinicalMetricsSummary;
  readonly deviceTelemetry: ClinicalDeviceTelemetry;
  readonly safetyVerdicts: readonly ClinicalSafetyInvariant[];
  readonly overallSafe: boolean;
}

/**
 * Integrates the Suga-Sagawa + Windkessel system with a continuous-flow parallel LVAD
 * withdrawing `qLvadMlPerSec` from the left ventricle into the ascending aorta.
 */
function runCardioSimWithLvad(opts: PulsatileSimOptions, qLvadMlPerSec: number): CardioRespiratorySample[] {
  const durationSec = Math.max(0.1, opts.durationSec ?? 4.0);
  const dt = Math.max(1e-4, Math.min(0.01, opts.dtSec ?? 0.004));
  const hr = Math.max(30, opts.heartRateBpm ?? 72);
  const rr = Math.max(4, opts.respiratoryRateBpm ?? 14);
  const eMin = opts.eMin ?? 0.06;
  const eMax = opts.eMax ?? 2.5;
  const v0 = opts.v0Ml ?? 10.0;
  const pLa = opts.pLaMmhg ?? 7.8;
  const pVen = opts.pVenMmhg ?? 5.0;
  const rMv = opts.rMv ?? 0.008;
  const rAv = opts.rAv ?? 0.015;
  const rSys = opts.rSys ?? 1.09;
  const cArt = opts.cArt ?? 1.4;
  const vFrc = opts.vFrcL ?? 2.4;
  const vTidal = opts.vTidalL ?? 0.5;
  const spo2Mean = opts.spo2MeanPct ?? 97.8;

  const tBeat = 60.0 / hr;
  const omegaResp = (2.0 * Math.PI * rr) / 60.0;
  const steps = Math.max(1, Math.round(durationSec / dt));

  const evalAlgebraic = (t: number, vLv: number, pAorta: number) => {
    const phi = (t % tBeat) / tBeat;
    const act = phi < 0.35 ? Math.sin((Math.PI * phi) / 0.35) ** 2 : 0.0;
    const eLv = eMin + (eMax - eMin) * act;
    const pLv = eLv * Math.max(0.0, vLv - v0);
    const qMitral = pLa > pLv ? (pLa - pLv) / rMv : 0.0;
    const qAortaNative = pLv > pAorta ? (pLv - pAorta) / rAv : 0.0;
    // Suction safeguard: taper pump flow smoothly if LV volume approaches unstressed v0
    const suctionFactor = Math.max(0.0, Math.min(1.0, (vLv - (v0 + 8.0)) / 18.0));
    const qPump = qLvadMlPerSec * suctionFactor;
    const qTotalOut = qAortaNative + qPump;
    const qSys = (pAorta - pVen) / rSys;
    const dvLv = qMitral - qTotalOut;
    const dpAorta = (qTotalOut - qSys) / cArt;
    const dvLung = 0.5 * vTidal * omegaResp * Math.sin(omegaResp * t);
    const spo2 = Math.min(99.5, spo2Mean + 1.2 + 0.3 * Math.sin(omegaResp * t));
    return { phi, eLv, pLv, qMitral, qAorta: qTotalOut, qSys, dvLv, dpAorta, dvLung, spo2 };
  };

  let vLv = 120.0;
  let pAorta = 82.0;
  let vLung = vFrc;
  let cumFlow = 0.0;

  const samples: CardioRespiratorySample[] = [];
  for (let s = 0; s <= steps; s++) {
    const t = Number((s * dt).toFixed(6));
    const alg = evalAlgebraic(t, vLv, pAorta);
    samples.push({
      timeSec: t,
      cardiacPhase: alg.phi,
      eLv: alg.eLv,
      vLvMl: vLv,
      pLvMmhg: alg.pLv,
      pAortaMmhg: pAorta,
      qMitralMlPerSec: alg.qMitral,
      qAortaMlPerSec: alg.qAorta,
      qSysMlPerSec: alg.qSys,
      vLungL: vLung,
      spo2Pct: alg.spo2,
      cumulativeFlowMl: cumFlow,
    });

    if (s === steps) break;

    const k1 = alg;
    const k2 = evalAlgebraic(t + 0.5 * dt, vLv + 0.5 * dt * k1.dvLv, pAorta + 0.5 * dt * k1.dpAorta);
    const k3 = evalAlgebraic(t + 0.5 * dt, vLv + 0.5 * dt * k2.dvLv, pAorta + 0.5 * dt * k2.dpAorta);
    const k4 = evalAlgebraic(t + dt, vLv + dt * k3.dvLv, pAorta + dt * k3.dpAorta);

    vLv = Math.max(v0 + 1.0, vLv + (dt / 6.0) * (k1.dvLv + 2 * k2.dvLv + 2 * k3.dvLv + k4.dvLv));
    pAorta = Math.max(pVen, pAorta + (dt / 6.0) * (k1.dpAorta + 2 * k2.dpAorta + 2 * k3.dpAorta + k4.dpAorta));
    vLung = vLung + (dt / 6.0) * (k1.dvLung + 2 * k2.dvLung + 2 * k3.dvLung + k4.dvLung);
    cumFlow += (dt / 6.0) * (k1.qAorta + 2 * k2.qAorta + 2 * k3.qAorta + k4.qAorta);
  }

  return samples;
}

function summarizeSteadyStateMetrics(
  samples: readonly CardioRespiratorySample[],
  heartRateBpm: number,
): ClinicalMetricsSummary {
  const tEnd = samples[samples.length - 1]?.timeSec ?? 4.0;
  const windowDuration = Math.max(60.0 / Math.max(30, heartRateBpm), Math.min(1.5, tEnd * 0.4));
  const tail = samples.filter((s) => s.timeSec >= tEnd - windowDuration);
  const window = tail.length > 4 ? tail : samples;

  let systolicMmhg = -Infinity;
  let diastolicMmhg = Infinity;
  let edvMl = -Infinity;
  let esvMl = Infinity;
  let lvPeakMmhg = -Infinity;
  let mapSum = 0;
  let qSysSum = 0;
  let spo2Sum = 0;

  for (const s of window) {
    if (s.pAortaMmhg > systolicMmhg) systolicMmhg = s.pAortaMmhg;
    if (s.pAortaMmhg < diastolicMmhg) diastolicMmhg = s.pAortaMmhg;
    if (s.vLvMl > edvMl) edvMl = s.vLvMl;
    if (s.vLvMl < esvMl) esvMl = s.vLvMl;
    if (s.pLvMmhg > lvPeakMmhg) lvPeakMmhg = s.pLvMmhg;
    mapSum += s.pAortaMmhg;
    qSysSum += s.qSysMlPerSec;
    spo2Sum += s.spo2Pct;
  }

  const n = Math.max(1, window.length);
  const mapMmhg = mapSum / n;
  const strokeVolumeMl = Math.max(0, edvMl - esvMl);
  const ejectionFractionPct = edvMl > 1e-6 ? (strokeVolumeMl / edvMl) * 100.0 : 0;
  const cardiacOutputLPerMin = (qSysSum / n) * 0.06; // mL/s -> L/min
  const lvAortaGradientMmhg = Math.max(0, lvPeakMmhg - systolicMmhg);
  const spo2Pct = spo2Sum / n;

  return {
    heartRateBpm,
    systolicMmhg: Number(systolicMmhg.toFixed(1)),
    diastolicMmhg: Number(diastolicMmhg.toFixed(1)),
    mapMmhg: Number(mapMmhg.toFixed(1)),
    edvMl: Number(edvMl.toFixed(1)),
    esvMl: Number(esvMl.toFixed(1)),
    strokeVolumeMl: Number(strokeVolumeMl.toFixed(1)),
    ejectionFractionPct: Number(ejectionFractionPct.toFixed(1)),
    cardiacOutputLPerMin: Number(cardiacOutputLPerMin.toFixed(2)),
    lvPeakMmhg: Number(lvPeakMmhg.toFixed(1)),
    lvAortaGradientMmhg: Number(lvAortaGradientMmhg.toFixed(1)),
    spo2Pct: Number(spo2Pct.toFixed(1)),
  };
}

/**
 * Runs a closed-loop clinical pathology + medical-device co-simulation and returns
 * steady-state hemodynamic KPIs plus ISO 14971 clinical safety invariants.
 */
export function simulateClosedLoopClinicalIntervention(
  scenarioId: ClinicalScenarioId,
  deviceKind: MedicalDeviceKind = "none",
  opts?: ClinicalSimulationOptions,
): ClinicalSimulationSummary {
  const preset = CLINICAL_SCENARIO_PRESETS[scenarioId];
  const durationSec = opts?.durationSec ?? 4.0;
  const dtSec = opts?.dtSec ?? 0.004;

  let basePhysiology: PulsatileSimOptions = {
    ...preset.physiology,
    durationSec,
    dtSec,
  };

  if (opts?.walkingSpeedMps !== undefined && (scenarioId === "healthy_rest" || scenarioId === "exercise_brisk_walk")) {
    const coupled = buildCoupledWalkingPhysiologyOptions(opts.walkingSpeedMps, { durationSec });
    basePhysiology = {
      ...basePhysiology,
      ...coupled,
      durationSec,
      dtSec,
    };
  }

  if (opts?.heartRateOverrideBpm !== undefined) {
    basePhysiology = {
      ...basePhysiology,
      heartRateBpm: opts.heartRateOverrideBpm,
    };
  }

  let effectiveOptions: PulsatileSimOptions = { ...basePhysiology };
  let samples: CardioRespiratorySample[] = [];
  let metrics: ClinicalMetricsSummary;
  let deviceTelemetry: ClinicalDeviceTelemetry = {
    active: deviceKind !== "none",
    description: "No active therapeutic device.",
  };

  if (deviceKind === "vasopressor") {
    const targetMap = opts?.targetMapMmhg ?? 72.0;
    const baseRSys = basePhysiology.rSys ?? 1.09;
    let currentRSys = baseRSys;
    samples = simulatePulsatileCardioRespiratory(effectiveOptions);
    metrics = summarizeSteadyStateMetrics(samples, effectiveOptions.heartRateBpm ?? 72);

    for (let iter = 0; iter < 6 && metrics.mapMmhg < targetMap; iter++) {
      const error = targetMap - metrics.mapMmhg;
      const factor = Math.max(1.05, Math.min(2.2, targetMap / Math.max(25.0, metrics.mapMmhg)));
      currentRSys = Math.min(2.4, currentRSys * factor + error * 0.004);
      effectiveOptions = { ...effectiveOptions, rSys: Number(currentRSys.toFixed(3)) };
      samples = simulatePulsatileCardioRespiratory(effectiveOptions);
      metrics = summarizeSteadyStateMetrics(samples, effectiveOptions.heartRateBpm ?? 72);
    }

    const deltaR = Math.max(0, currentRSys - baseRSys);
    const dose = Number(Math.min(0.6, Math.max(0.02, deltaR * 0.28)).toFixed(3));
    deviceTelemetry = {
      active: true,
      vasopressorDoseMcgKgMin: dose,
      description: `Norepinephrine closed-loop titration (${dose} mcg/kg/min) maintaining Rsys=${currentRSys.toFixed(2)}.`,
    };
  } else if (deviceKind === "lvad") {
    const lvadFlowLPerMin = opts?.lvadFlowLPerMin ?? 3.5;
    const qLvadMlPerSec = (lvadFlowLPerMin * 1000.0) / 60.0;
    effectiveOptions = {
      ...basePhysiology,
      spo2MeanPct: Math.min(98.5, (basePhysiology.spo2MeanPct ?? 95) + 1.2),
    };
    samples = runCardioSimWithLvad(effectiveOptions, qLvadMlPerSec);
    metrics = summarizeSteadyStateMetrics(samples, effectiveOptions.heartRateBpm ?? 72);
    deviceTelemetry = {
      active: true,
      lvadPumpFlowLPerMin: lvadFlowLPerMin,
      description: `Continuous-flow LVAD delivering ${lvadFlowLPerMin.toFixed(1)} L/min parallel ventricular unloading.`,
    };
  } else if (deviceKind === "pacemaker") {
    const floorBpm = opts?.pacemakerFloorBpm ?? 80;
    const pacedBpm = Math.max(basePhysiology.heartRateBpm ?? 72, floorBpm);
    effectiveOptions = {
      ...basePhysiology,
      heartRateBpm: pacedBpm,
    };
    samples = simulatePulsatileCardioRespiratory(effectiveOptions);
    metrics = summarizeSteadyStateMetrics(samples, pacedBpm);
    deviceTelemetry = {
      active: true,
      pacedBpm,
      description: `Demand VVI/DDD pacemaker enforcing lower rate limit of ${pacedBpm} bpm.`,
    };
  } else {
    samples = simulatePulsatileCardioRespiratory(effectiveOptions);
    metrics = summarizeSteadyStateMetrics(samples, effectiveOptions.heartRateBpm ?? 72);
  }

  const efOrLvadPass =
    metrics.ejectionFractionPct >= 40.0 || (deviceKind === "lvad" && metrics.cardiacOutputLPerMin >= 4.0);

  const safetyVerdicts: ClinicalSafetyInvariant[] = [
    {
      id: "map_perfusion",
      label: "Organ Perfusion Pressure (MAP)",
      metric: "MAP",
      actual: metrics.mapMmhg,
      threshold: ">= 65 mmHg",
      passed: metrics.mapMmhg >= 65.0,
      severity: metrics.mapMmhg >= 65.0 ? "ok" : metrics.mapMmhg >= 55.0 ? "warning" : "critical",
    },
    {
      id: "spo2_oxygenation",
      label: "Arterial Oxygen Saturation (SpO2)",
      metric: "SpO2",
      actual: metrics.spo2Pct,
      threshold: ">= 92%",
      passed: metrics.spo2Pct >= 92.0,
      severity: metrics.spo2Pct >= 92.0 ? "ok" : metrics.spo2Pct >= 88.0 ? "warning" : "critical",
    },
    {
      id: "ef_contractility",
      label: deviceKind === "lvad" ? "LVAD Assisted Cardiac Output" : "Systolic Ejection Fraction (EF)",
      metric: deviceKind === "lvad" ? "CO" : "EF",
      actual: deviceKind === "lvad" ? metrics.cardiacOutputLPerMin : metrics.ejectionFractionPct,
      threshold: deviceKind === "lvad" ? ">= 4.0 L/min" : ">= 40%",
      passed: efOrLvadPass,
      severity: efOrLvadPass ? "ok" : metrics.ejectionFractionPct >= 30.0 ? "warning" : "critical",
    },
    {
      id: "aortic_gradient",
      label: "Transvalvular Aortic Gradient",
      metric: "ΔP_AV",
      actual: metrics.lvAortaGradientMmhg,
      threshold: "< 40 mmHg",
      passed: metrics.lvAortaGradientMmhg < 40.0,
      severity: metrics.lvAortaGradientMmhg < 40.0 ? "ok" : "critical",
    },
  ];

  return {
    scenarioId,
    deviceKind,
    effectiveOptions,
    samples,
    metrics,
    deviceTelemetry,
    safetyVerdicts,
    overallSafe: safetyVerdicts.every((v) => v.passed),
  };
}

export interface SurgicalClearanceObstacle {
  readonly fmaId: string;
  readonly name: string;
  readonly centerRasM: Vec3;
  readonly radiusM: number;
}

/** Canonical critical organ bounding spheres in RAS coordinates [meters] relative to pelvis center. */
export const CANONICAL_SURGICAL_OBSTACLES: readonly SurgicalClearanceObstacle[] = [
  { fmaId: "FMA:7088", name: "Heart", centerRasM: [-0.025, 0.045, 0.39], radiusM: 0.055 },
  { fmaId: "FMA:3734", name: "Thoracic Aorta", centerRasM: [-0.008, -0.015, 0.36], radiusM: 0.016 },
  { fmaId: "FMA:7310", name: "Left Lung", centerRasM: [-0.085, 0.01, 0.42], radiusM: 0.07 },
  { fmaId: "FMA:7309", name: "Right Lung", centerRasM: [0.085, 0.01, 0.42], radiusM: 0.072 },
  { fmaId: "FMA:7197", name: "Liver", centerRasM: [0.06, 0.03, 0.24], radiusM: 0.068 },
  { fmaId: "FMA:7647", name: "Spinal Cord", centerRasM: [0.0, -0.075, 0.35], radiusM: 0.012 },
  { fmaId: "FMA:50801", name: "Brain", centerRasM: [0.0, 0.01, 0.78], radiusM: 0.082 },
];

export interface SurgicalClearanceItem {
  readonly fmaId: string;
  readonly name: string;
  readonly distanceMm: number;
  readonly status: "safe" | "warning" | "danger";
  readonly closestPointRasM: Vec3;
}

export interface SurgicalClearanceResult {
  readonly entryRasM: Vec3;
  readonly targetRasM: Vec3;
  readonly trajectoryLengthMm: number;
  readonly minClearanceMm: number;
  readonly overallStatus: "safe" | "warning" | "danger";
  readonly obstacles: readonly SurgicalClearanceItem[];
}

function closestPointOnSegment(p: Vec3, a: Vec3, b: Vec3): { readonly closest: Vec3; readonly distM: number } {
  const abx = b[0] - a[0];
  const aby = b[1] - a[1];
  const abz = b[2] - a[2];
  const lenSq = abx * abx + aby * aby + abz * abz;
  let t = 0;
  if (lenSq > 1e-12) {
    t = ((p[0] - a[0]) * abx + (p[1] - a[1]) * aby + (p[2] - a[2]) * abz) / lenSq;
    t = Math.max(0, Math.min(1, t));
  }
  const cx = a[0] + t * abx;
  const cy = a[1] + t * aby;
  const cz = a[2] + t * abz;
  const dx = p[0] - cx;
  const dy = p[1] - cy;
  const dz = p[2] - cz;
  return {
    closest: [Number(cx.toFixed(5)), Number(cy.toFixed(5)), Number(cz.toFixed(5))],
    distM: Math.sqrt(dx * dx + dy * dy + dz * dz),
  };
}

/**
 * Evaluates 3D surgical needle, catheter, or DBS electrode clearance (in mm) from every critical
 * organ envelope along the line segment `[entryRasM -> targetRasM]`.
 *
 * Zones:
 * - `danger`: `< 3 mm`
 * - `warning`: `3–10 mm`
 * - `safe`: `> 10 mm`
 */
export function evaluateSurgicalTrajectoryClearance(
  entryRasM: Vec3,
  targetRasM: Vec3,
  obstacles: readonly SurgicalClearanceObstacle[] = CANONICAL_SURGICAL_OBSTACLES,
): SurgicalClearanceResult {
  const dx = targetRasM[0] - entryRasM[0];
  const dy = targetRasM[1] - entryRasM[1];
  const dz = targetRasM[2] - entryRasM[2];
  const trajectoryLengthMm = Number((Math.sqrt(dx * dx + dy * dy + dz * dz) * 1000).toFixed(2));

  let minClearanceMm = Infinity;
  let overallStatus: "safe" | "warning" | "danger" = "safe";

  const items: SurgicalClearanceItem[] = obstacles.map((obs) => {
    const { closest, distM } = closestPointOnSegment(obs.centerRasM, entryRasM, targetRasM);
    const clearanceMm = Number((Math.max(0, distM - obs.radiusM) * 1000).toFixed(2));
    const status: "safe" | "warning" | "danger" =
      clearanceMm < 3.0 ? "danger" : clearanceMm <= 10.0 ? "warning" : "safe";

    if (clearanceMm < minClearanceMm) minClearanceMm = clearanceMm;
    if (status === "danger") overallStatus = "danger";
    else if (status === "warning" && overallStatus !== "danger") overallStatus = "warning";

    return {
      fmaId: obs.fmaId,
      name: obs.name,
      distanceMm: clearanceMm,
      status,
      closestPointRasM: closest,
    };
  });

  items.sort((a, b) => a.distanceMm - b.distanceMm);

  return {
    entryRasM,
    targetRasM,
    trajectoryLengthMm,
    minClearanceMm: Number.isFinite(minClearanceMm) ? minClearanceMm : 0,
    overallStatus,
    obstacles: items,
  };
}

export interface VascularSupplyEdge {
  readonly fromFmaId: string;
  readonly fromName: string;
  readonly toFmaId: string;
  readonly toName: string;
  readonly relation: "arterial_supply" | "venous_drainage" | "innervation";
}

export const CANONICAL_VASCULAR_GRAPH: readonly VascularSupplyEdge[] = [
  {
    fromFmaId: "FMA:3734",
    fromName: "Aorta",
    toFmaId: "FMA:50060",
    toName: "Coronary Artery",
    relation: "arterial_supply",
  },
  {
    fromFmaId: "FMA:50060",
    fromName: "Coronary Artery",
    toFmaId: "FMA:7088",
    toName: "Heart",
    relation: "arterial_supply",
  },
  {
    fromFmaId: "FMA:3734",
    fromName: "Aorta",
    toFmaId: "FMA:3939",
    toName: "Common Carotid Artery",
    relation: "arterial_supply",
  },
  {
    fromFmaId: "FMA:3939",
    fromName: "Common Carotid Artery",
    toFmaId: "FMA:50801",
    toName: "Brain",
    relation: "arterial_supply",
  },
  {
    fromFmaId: "FMA:3734",
    fromName: "Aorta",
    toFmaId: "FMA:14771",
    toName: "Celiac / Hepatic Artery",
    relation: "arterial_supply",
  },
  {
    fromFmaId: "FMA:14771",
    fromName: "Celiac / Hepatic Artery",
    toFmaId: "FMA:7197",
    toName: "Liver",
    relation: "arterial_supply",
  },
  {
    fromFmaId: "FMA:3734",
    fromName: "Aorta",
    toFmaId: "FMA:14751",
    toName: "Renal Artery",
    relation: "arterial_supply",
  },
  {
    fromFmaId: "FMA:14751",
    fromName: "Renal Artery",
    toFmaId: "FMA:7203",
    toName: "Kidney",
    relation: "arterial_supply",
  },
  {
    fromFmaId: "FMA:3734",
    fromName: "Aorta",
    toFmaId: "FMA:14765",
    toName: "Iliac / Femoral Artery",
    relation: "arterial_supply",
  },
  {
    fromFmaId: "FMA:14765",
    fromName: "Iliac / Femoral Artery",
    toFmaId: "FMA:24474",
    toName: "Femur & Lower Limb",
    relation: "arterial_supply",
  },
  { fromFmaId: "FMA:5731", fromName: "Vagus Nerve", toFmaId: "FMA:7088", toName: "Heart", relation: "innervation" },
  { fromFmaId: "FMA:5731", fromName: "Vagus Nerve", toFmaId: "FMA:7195", toName: "Lung", relation: "innervation" },
];

export interface AffectedOrganRisk {
  readonly fmaId: string;
  readonly name: string;
  readonly mechanism: "ischemia" | "congestion" | "denervation";
  readonly path: readonly string[];
}

export interface ResectionRiskReport {
  readonly resectedFmaIds: readonly string[];
  readonly affectedOrgans: readonly AffectedOrganRisk[];
  readonly riskLevel: "low" | "moderate" | "critical";
}

function relationToMechanism(relation: VascularSupplyEdge["relation"]): AffectedOrganRisk["mechanism"] {
  switch (relation) {
    case "arterial_supply":
      return "ischemia";
    case "venous_drainage":
      return "congestion";
    case "innervation":
      return "denervation";
  }
}

/**
 * Traverses the anatomical arterial, venous, and neural dependency graph from one or more
 * clamped/resected structures to identify every downstream organ at risk.
 */
export function evaluateVascularResectionRisk(
  resectedFmaIds: readonly string[],
  graph: readonly VascularSupplyEdge[] = CANONICAL_VASCULAR_GRAPH,
): ResectionRiskReport {
  const bySource = new Map<string, VascularSupplyEdge[]>();
  const nameById = new Map<string, string>();
  for (const edge of graph) {
    nameById.set(edge.fromFmaId, edge.fromName);
    nameById.set(edge.toFmaId, edge.toName);
    const list = bySource.get(edge.fromFmaId);
    if (list) list.push(edge);
    else bySource.set(edge.fromFmaId, [edge]);
  }

  const visited = new Set<string>(resectedFmaIds);
  const queue: Array<{ readonly fmaId: string; readonly path: string[] }> = resectedFmaIds.map((id) => ({
    fmaId: id,
    path: [nameById.get(id) ?? id],
  }));

  const affectedOrgans: AffectedOrganRisk[] = [];
  const criticalTargets = new Set(["FMA:7088", "FMA:50801", "FMA:7197", "FMA:7203", "FMA:7195"]);

  while (queue.length > 0) {
    const cur = queue.shift()!;
    const outgoing = bySource.get(cur.fmaId) ?? [];
    for (const edge of outgoing) {
      if (visited.has(edge.toFmaId)) continue;
      visited.add(edge.toFmaId);
      const nextPath = [...cur.path, edge.toName];
      affectedOrgans.push({
        fmaId: edge.toFmaId,
        name: edge.toName,
        mechanism: relationToMechanism(edge.relation),
        path: nextPath,
      });
      queue.push({ fmaId: edge.toFmaId, path: nextPath });
    }
  }

  const hitsCritical = affectedOrgans.some((o) => criticalTargets.has(o.fmaId));
  const riskLevel: ResectionRiskReport["riskLevel"] =
    hitsCritical || affectedOrgans.length >= 3 ? "critical" : affectedOrgans.length > 0 ? "moderate" : "low";

  return {
    resectedFmaIds: [...resectedFmaIds],
    affectedOrgans,
    riskLevel,
  };
}
