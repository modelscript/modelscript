// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * 3D Full-Body Anatomy Animation Driver.
 *
 * Bridges pulsatile Modelica cardio-respiratory simulations (Suga-Sagawa time-varying
 * ventricular elastance, diode mitral/aortic valves, Windkessel arterial compliance,
 * and tidal lung mechanics) to per-organ 3D deformations, systolic torsion, arterial
 * pulse distension, diaphragm excursion, blood-flow particle advection, and
 * oxygenation/pressure telemetry coloring for `CadViewer` & `AnimationController`.
 */

import type { Vec3 } from "@modelscript/cad";
import { mapPhysiologyTelemetryToColor, transformAnatomicalPoint } from "./anatomy-atlas";
import type { AnimationBinding } from "./animation-controller";

export interface PulsatileSimOptions {
  readonly durationSec?: number | undefined;
  readonly dtSec?: number | undefined;
  readonly heartRateBpm?: number | undefined;
  readonly respiratoryRateBpm?: number | undefined;
  readonly eMin?: number | undefined;
  readonly eMax?: number | undefined;
  readonly v0Ml?: number | undefined;
  readonly pLaMmhg?: number | undefined;
  readonly pVenMmhg?: number | undefined;
  readonly rMv?: number | undefined;
  readonly rAv?: number | undefined;
  readonly rSys?: number | undefined;
  readonly cArt?: number | undefined;
  readonly vFrcL?: number | undefined;
  readonly vTidalL?: number | undefined;
  readonly spo2MeanPct?: number | undefined;
}

export interface CardioRespiratorySample {
  readonly timeSec: number;
  readonly cardiacPhase: number;
  readonly eLv: number;
  readonly vLvMl: number;
  readonly pLvMmhg: number;
  readonly pAortaMmhg: number;
  readonly qMitralMlPerSec: number;
  readonly qAortaMlPerSec: number;
  readonly qSysMlPerSec: number;
  readonly vLungL: number;
  readonly spo2Pct: number;
  /** Cumulative arterial flow integral [mL] for pulsatile particle advection. */
  readonly cumulativeFlowMl: number;
}

export interface OrganFrameTransform {
  readonly fmaId: string;
  readonly organName: string;
  readonly scale: Vec3;
  readonly positionOffsetM: Vec3;
  readonly rotationDeg: Vec3;
  readonly colorRgb: Vec3;
  readonly colorHex: string;
  readonly telemetryValue: number;
  readonly telemetryUnit: string;
}

export interface BloodFlowParticleState {
  readonly index: number;
  readonly loopFraction: number;
  readonly positionThreeM: Vec3;
  readonly isArterial: boolean;
  readonly velocityMPerSec: number;
  readonly colorRgb: Vec3;
  readonly colorHex: string;
}

export interface AnatomyAnimationFrame {
  readonly timeSec: number;
  readonly sample: CardioRespiratorySample;
  readonly organs: Record<string, OrganFrameTransform>;
  readonly particles: BloodFlowParticleState[];
}

/**
 * Integrates the pulsatile Suga-Sagawa + Windkessel + tidal lung ODEs via RK4
 * (matching `pulsatile_cardio_respiratory.mo`).
 */
export function simulatePulsatileCardioRespiratory(opts?: PulsatileSimOptions): CardioRespiratorySample[] {
  const durationSec = Math.max(0.1, opts?.durationSec ?? 4.0);
  const dt = Math.max(1e-4, Math.min(0.01, opts?.dtSec ?? 0.002));
  const hr = Math.max(30, opts?.heartRateBpm ?? 72);
  const rr = Math.max(4, opts?.respiratoryRateBpm ?? 14);
  const eMin = opts?.eMin ?? 0.06;
  const eMax = opts?.eMax ?? 2.5;
  const v0 = opts?.v0Ml ?? 10.0;
  const pLa = opts?.pLaMmhg ?? 7.8;
  const pVen = opts?.pVenMmhg ?? 5.0;
  const rMv = opts?.rMv ?? 0.008;
  const rAv = opts?.rAv ?? 0.015;
  const rSys = opts?.rSys ?? 1.09;
  const cArt = opts?.cArt ?? 1.4;
  const vFrc = opts?.vFrcL ?? 2.4;
  const vTidal = opts?.vTidalL ?? 0.5;
  const spo2Mean = opts?.spo2MeanPct ?? 97.8;

  const tBeat = 60.0 / hr;
  const omegaResp = (2.0 * Math.PI * rr) / 60.0;
  const steps = Math.max(1, Math.round(durationSec / dt));

  const evalAlgebraic = (t: number, vLv: number, pAorta: number) => {
    const phi = (t % tBeat) / tBeat;
    const act = phi < 0.35 ? Math.sin((Math.PI * phi) / 0.35) ** 2 : 0.0;
    const eLv = eMin + (eMax - eMin) * act;
    const pLv = eLv * Math.max(0.0, vLv - v0);
    const qMitral = pLa > pLv ? (pLa - pLv) / rMv : 0.0;
    const qAorta = pLv > pAorta ? (pLv - pAorta) / rAv : 0.0;
    const qSys = (pAorta - pVen) / rSys;
    const dvLv = qMitral - qAorta;
    const dpAorta = (qAorta - qSys) / cArt;
    const dvLung = 0.5 * vTidal * omegaResp * Math.sin(omegaResp * t);
    const spo2 = spo2Mean + 0.3 * Math.sin(omegaResp * t);
    return { phi, eLv, pLv, qMitral, qAorta, qSys, dvLv, dpAorta, dvLung, spo2 };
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

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

function interpolateSample(
  samples: readonly CardioRespiratorySample[],
  timeSec: number,
  loop: boolean,
): CardioRespiratorySample {
  if (samples.length === 0) {
    throw new Error("Cannot evaluate anatomy animation frame from empty sample array.");
  }
  if (samples.length === 1) return samples[0]!;

  const t0 = samples[0]!.timeSec;
  const tEnd = samples[samples.length - 1]!.timeSec;
  const span = Math.max(1e-9, tEnd - t0);

  let queryT = timeSec;
  if (loop) {
    queryT = t0 + ((((timeSec - t0) % span) + span) % span);
  } else {
    queryT = Math.max(t0, Math.min(tEnd, timeSec));
  }

  // Binary search for bracketing interval
  let lo = 0;
  let hi = samples.length - 1;
  while (lo + 1 < hi) {
    const mid = (lo + hi) >>> 1;
    if (samples[mid]!.timeSec <= queryT) lo = mid;
    else hi = mid;
  }

  const s0 = samples[lo]!;
  const s1 = samples[hi]!;
  const dt = s1.timeSec - s0.timeSec;
  const u = dt > 1e-12 ? Math.max(0, Math.min(1, (queryT - s0.timeSec) / dt)) : 0;

  return {
    timeSec: queryT,
    cardiacPhase: u < 0.5 ? s0.cardiacPhase : s1.cardiacPhase,
    eLv: lerp(s0.eLv, s1.eLv, u),
    vLvMl: lerp(s0.vLvMl, s1.vLvMl, u),
    pLvMmhg: lerp(s0.pLvMmhg, s1.pLvMmhg, u),
    pAortaMmhg: lerp(s0.pAortaMmhg, s1.pAortaMmhg, u),
    qMitralMlPerSec: lerp(s0.qMitralMlPerSec, s1.qMitralMlPerSec, u),
    qAortaMlPerSec: lerp(s0.qAortaMlPerSec, s1.qAortaMlPerSec, u),
    qSysMlPerSec: lerp(s0.qSysMlPerSec, s1.qSysMlPerSec, u),
    vLungL: lerp(s0.vLungL, s1.vLungL, u),
    spo2Pct: lerp(s0.spo2Pct, s1.spo2Pct, u),
    cumulativeFlowMl: lerp(s0.cumulativeFlowMl, s1.cumulativeFlowMl, u),
  };
}

/**
 * Canonical systemic arterial -> capillary -> venous loop in RAS meters (origin at pelvis center).
 * First half (0..0.5) represents high-pressure oxygenated arterial path; second half (0.5..1.0)
 * represents low-pressure deoxygenated venous return.
 */
const CANONICAL_CIRCULATORY_LOOP_RAS_M: readonly Vec3[] = [
  [-0.03, 0.04, 0.4], // Left ventricle / aortic root
  [-0.01, 0.03, 0.49], // Ascending aorta / arch
  [-0.01, -0.02, 0.34], // Descending thoracic aorta
  [0.0, -0.01, 0.14], // Abdominal aorta
  [0.06, 0.01, -0.02], // Iliac / femoral artery
  [0.09, 0.01, -0.35], // Femoral capillary bed
  [0.08, -0.01, -0.05], // Femoral / iliac vein
  [0.02, -0.01, 0.22], // Inferior vena cava
  [0.02, 0.02, 0.42], // Right atrium / SVC junction
  [-0.01, 0.04, 0.43], // Pulmonary / left heart return
];

function sampleClosedLoopRas(fraction: number): Vec3 {
  const n = CANONICAL_CIRCULATORY_LOOP_RAS_M.length;
  const f = ((fraction % 1) + 1) % 1;
  const scaled = f * n;
  const i0 = Math.floor(scaled) % n;
  const i1 = (i0 + 1) % n;
  const t = scaled - Math.floor(scaled);
  const p0 = CANONICAL_CIRCULATORY_LOOP_RAS_M[i0]!;
  const p1 = CANONICAL_CIRCULATORY_LOOP_RAS_M[i1]!;
  return [lerp(p0[0], p1[0], t), lerp(p0[1], p1[1], t), lerp(p0[2], p1[2], t)];
}

/**
 * Evaluates all 3D organ transforms, telemetry colors, and blood-flow particle positions
 * at simulation timestamp `timeSec`.
 */
export function evaluateAnatomyAnimationFrame(
  samples: readonly CardioRespiratorySample[],
  timeSec: number,
  opts?: { readonly particleCount?: number | undefined; readonly loop?: boolean | undefined },
): AnatomyAnimationFrame {
  const loop = opts?.loop ?? true;
  const particleCount = Math.max(0, Math.floor(opts?.particleCount ?? 24));
  const sample = interpolateSample(samples, timeSec, loop);

  // Reference end-diastolic volume ~120 mL, reference FRC lung volume ~2.4 L
  const vRefLv = 120.0;
  const volRatio = Math.max(0.35, Math.min(1.25, sample.vLvMl / vRefLv));
  // Anisotropic cardiac contraction: stronger radial squeeze (r ~ V^0.38) + modest longitudinal shortening (y ~ V^0.24)
  const heartRadial = Math.pow(volRatio, 0.38);
  const heartLong = Math.pow(volRatio, 0.24);
  // Systolic apical torsion up to ~12 degrees proportional to contraction & elastance
  const systoleNorm = Math.max(0, Math.min(1, (sample.eLv - 0.06) / 2.44));
  const heartTwistDeg = 12.0 * systoleNorm;
  const heartColor = mapPhysiologyTelemetryToColor("blood_pressure_mmhg", sample.pLvMmhg, [5, 140]);

  // Aortic radial pulse distension (~ +/- 6% radial compliance relative to 80 mmHg)
  const aortaRadial = 1.0 + 0.0014 * (sample.pAortaMmhg - 80.0);
  const arterialColor = mapPhysiologyTelemetryToColor("spo2_pct", sample.spo2Pct);

  // Lung tidal inflation (reference 2.4 L -> +0.5 L inspiration expands volume ~21% -> ~6.5% linear)
  const lungRatio = Math.max(0.85, Math.min(1.35, sample.vLungL / 2.4));
  const lungLinear = Math.cbrt(lungRatio);
  const lungColor = mapPhysiologyTelemetryToColor("spo2_pct", sample.spo2Pct);

  // Diaphragm drops downward (-Y in Three.js) during lung inflation
  const tidalNorm = Math.max(0, Math.min(1, (sample.vLungL - 2.4) / 0.5));
  const diaphragmDropM = -0.025 * tidalNorm;
  const diaphragmColor = mapPhysiologyTelemetryToColor("muscle_activation", 0.15 + 0.75 * tidalNorm);

  // Venous return color (deoxygenated ~75% SpO2)
  const venousColor = mapPhysiologyTelemetryToColor("spo2_pct", 75.5);

  const organs: Record<string, OrganFrameTransform> = {
    "FMA:7088": {
      fmaId: "FMA:7088",
      organName: "Heart",
      scale: [heartRadial, heartLong, heartRadial],
      positionOffsetM: [0, -0.004 * systoleNorm, 0.003 * systoleNorm],
      rotationDeg: [0, heartTwistDeg, 0],
      colorRgb: heartColor.rgb,
      colorHex: heartColor.hex,
      telemetryValue: sample.pLvMmhg,
      telemetryUnit: "mmHg",
    },
    "FMA:3734": {
      fmaId: "FMA:3734",
      organName: "Aorta",
      scale: [aortaRadial, 1.0, aortaRadial],
      positionOffsetM: [0, 0, 0],
      rotationDeg: [0, 0, 0],
      colorRgb: arterialColor.rgb,
      colorHex: arterialColor.hex,
      telemetryValue: sample.pAortaMmhg,
      telemetryUnit: "mmHg",
    },
    "FMA:7195": {
      fmaId: "FMA:7195",
      organName: "Lung",
      scale: [lungLinear, lungLinear, lungLinear],
      positionOffsetM: [0, 0.006 * tidalNorm, 0.004 * tidalNorm],
      rotationDeg: [0, 0, 0],
      colorRgb: lungColor.rgb,
      colorHex: lungColor.hex,
      telemetryValue: sample.vLungL,
      telemetryUnit: "L",
    },
    "FMA:13295": {
      fmaId: "FMA:13295",
      organName: "Diaphragm",
      scale: [1.0 + 0.03 * tidalNorm, 1.0 - 0.12 * tidalNorm, 1.0 + 0.03 * tidalNorm],
      positionOffsetM: [0, diaphragmDropM, 0],
      rotationDeg: [0, 0, 0],
      colorRgb: diaphragmColor.rgb,
      colorHex: diaphragmColor.hex,
      telemetryValue: tidalNorm,
      telemetryUnit: "activation",
    },
    "FMA:10952": {
      fmaId: "FMA:10952",
      organName: "Inferior vena cava",
      scale: [1.0, 1.0, 1.0],
      positionOffsetM: [0, 0, 0],
      rotationDeg: [0, 0, 0],
      colorRgb: venousColor.rgb,
      colorHex: venousColor.hex,
      telemetryValue: 75.5,
      telemetryUnit: "%",
    },
  };

  // Advect blood-flow particles along circulatory loop using cumulative stroke volume (70 mL ~ 0.18 loop cycles)
  const loopAdvance = sample.cumulativeFlowMl * 0.0025;
  const arterialSpeedMPerSec = 0.05 + (sample.qAortaMlPerSec / 500.0) * 0.85;
  const venousSpeedMPerSec = 0.08 + (sample.qSysMlPerSec / 250.0) * 0.2;

  const particles: BloodFlowParticleState[] = [];
  for (let i = 0; i < particleCount; i++) {
    const f = (((i / Math.max(1, particleCount) + loopAdvance) % 1) + 1) % 1;
    const rasPt = sampleClosedLoopRas(f);
    const threePt = transformAnatomicalPoint(rasPt, "ras", "threejs");
    const isArterial = f < 0.5;
    const col = isArterial ? arterialColor : venousColor;
    particles.push({
      index: i,
      loopFraction: f,
      positionThreeM: threePt,
      isArterial,
      velocityMPerSec: isArterial ? arterialSpeedMPerSec : venousSpeedMPerSec,
      colorRgb: col.rgb,
      colorHex: col.hex,
    });
  }

  return { timeSec: sample.timeSec, sample, organs, particles };
}

/**
 * Generates `AnimationBinding[]` for `@modelscript/cad-viewer`'s `AnimationController`
 * targeting `Heart_FMA7088`, `Aorta_FMA3734`, `Lung_FMA7195`, and `Diaphragm_FMA13295`
 * using variable names emitted by `PulsatileCardioRespiratory`.
 */
export function buildAnatomyAnimationBindings(_samples?: readonly CardioRespiratorySample[]): AnimationBinding[] {
  return [
    {
      componentName: "Heart_FMA7088",
      bindings: [
        { property: "deformation", variable: "V_LV" },
        { property: "rotation", index: 1, variable: "E_LV", scaleFactor: 4.8 },
      ],
      deformation: {
        mode: "volume_radial",
        referenceVolume: 120.0,
        volumeVariable: "V_LV",
      },
    },
    {
      componentName: "Aorta_FMA3734",
      bindings: [
        { property: "scale", index: 0, variable: "P_aorta", scaleFactor: 0.0125 },
        { property: "scale", index: 2, variable: "P_aorta", scaleFactor: 0.0125 },
      ],
    },
    {
      componentName: "Lung_FMA7195",
      bindings: [{ property: "deformation", variable: "V_lung" }],
      deformation: {
        mode: "volume_radial",
        referenceVolume: 2.4,
        volumeVariable: "V_lung",
      },
    },
    {
      componentName: "Diaphragm_FMA13295",
      bindings: [{ property: "position", index: 1, variable: "V_lung", scaleFactor: -0.05 }],
    },
  ];
}
