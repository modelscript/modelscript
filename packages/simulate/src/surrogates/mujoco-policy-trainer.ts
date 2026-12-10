// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * In-Browser Continuous-Control ReLU Policy Trainer (ARS/ES) & Closed-Loop
 * Formal Verifier for the 6-DOF Robotic Arm Demo in MuJoCo-WASM + Modelica.
 */

import type {
  CounterexampleWitnessState,
  DynamicClearanceVectorEntry,
  ReachabilityTubeSegment,
  Verification3DOverlayPayload,
} from "@modelscript/cad";
import {
  crownBoundNetwork,
  STLEvaluator,
  verifyClosedLoopNnSystem,
  type DenseReluLayer,
  type STLEvaluationResult,
  type STLFormula,
} from "@modelscript/formal";
import { DAEBuilder, Interval, type VerificationVerdict } from "@modelscript/runtime";
import { solveCbfClfQp } from "../control/cbf-clf-qp.js";
import {
  linearizeMujocoTrajectory,
  MujocoWasmSession,
  runMujocoRollout,
  type MujocoRolloutResult,
} from "../wasm/mujoco-wasm.js";
import type { SpaceAnchorManifest } from "../wasm/space-anchor.js";
import {
  ARM6DOF_GOAL_POS,
  ARM6DOF_JOINT_MAX,
  ARM6DOF_JOINT_MIN,
  ARM6DOF_JOINT_NAMES,
  ARM6DOF_KEEPOUT_MAX,
  ARM6DOF_KEEPOUT_MIN,
  ARM6DOF_MIN_CLEARANCE_M,
  computeArm6DofCapsuleClearance,
  computeArm6DofCapsuleClearanceDetail,
  computeArm6DofFkAndJacobian,
  DEFAULT_ARM6DOF_ACTUATOR_THERMAL_PARAMS,
  emitCoupledArm6DofClosedLoopModelica,
  parseArm6DofOverridesFromFiles,
  type Arm6DofActuatorThermalParams,
  type Arm6DofContractThresholds,
  type Arm6DofLinkCapsule,
} from "./arm6dof-demo-assets.js";
import { ModelicaSurrogateEmitter } from "./modelica-surrogate-emitter.js";
import { importONNXToArenaNeuralBlock } from "./onnx-importer.js";
import { exportROMToONNX, type OnnxGraphExport, type TrainedROM } from "./rom-trainer.js";
import { lowerSampledPolicyToDae, SampledPolicyController } from "./sampled-policy-block.js";

export interface PolicyTrainStepMetric {
  iteration: number;
  totalIterations: number;
  meanReward: number;
  bestReward: number;
  minClearanceM: number;
  finalGoalDistM: number;
  backend: "wasm" | "analytic";
}

export interface PolicyTrainOptions {
  iterations?: number | undefined;
  directionsPerIter?: number | undefined;
  stepSize?: number | undefined;
  noiseStd?: number | undefined;
  topK?: number | undefined;
  seed?: number | undefined;
  durationSec?: number | undefined;
  dt?: number | undefined;
  substeps?: number | undefined;
  backend?: "auto" | "wasm" | "analytic" | undefined;
  mjcfXml?: string | undefined;
  actuatorModelica?: string | undefined;
  safetySysml?: string | undefined;
  goalPos?: readonly [number, number, number] | undefined;
  keepOutMin?: readonly [number, number, number] | undefined;
  keepOutMax?: readonly [number, number, number] | undefined;
  thresholds?: Partial<Arm6DofContractThresholds> | undefined;
  onProgress?: ((metric: PolicyTrainStepMetric) => void) | undefined;
  signal?: AbortSignal | undefined;
}

export interface Arm6DofVerifyOptions {
  reluLayers: DenseReluLayer[];
  enableFault?: boolean | undefined;
  enableCbfShield?: boolean | undefined;
  backend?: "auto" | "wasm" | "analytic" | undefined;
  durationSec?: number | undefined;
  dt?: number | undefined;
  substeps?: number | undefined;
  mjcfXml?: string | undefined;
  actuatorModelica?: string | undefined;
  safetySysml?: string | undefined;
  goalPos?: readonly [number, number, number] | undefined;
  keepOutMin?: readonly [number, number, number] | undefined;
  keepOutMax?: readonly [number, number, number] | undefined;
  thresholds?: Partial<Arm6DofContractThresholds> | undefined;
  signal?: AbortSignal | undefined;
}

export interface TrainedArmPolicyBundle {
  rom: TrainedROM;
  reluLayers: DenseReluLayer[];
  onnx: OnnxGraphExport;
  modelicaCode: string;
  coupledModelicaCode: string;
  history: PolicyTrainStepMetric[];
  backendUsed: "wasm" | "analytic";
  initialRollout: MujocoRolloutResult;
  trainedRollout: MujocoRolloutResult;
  initialGoalDistM: number;
  trainedGoalDistM: number;
  initialMinClearanceM: number;
  trainedMinClearanceM: number;
  elapsedMs: number;
}

export interface Arm6DofCornerSummary {
  id: string;
  label: string;
  stlRobustness: number;
  isSafe: boolean;
  minClearanceM: number;
  finalGoalDistM: number;
  peakTorqueNm: number;
  rollout: MujocoRolloutResult;
}

export interface Arm6DofModelicaTelemetry {
  t: number[];
  tauJ2Nm: number[];
  tauJ3Nm: number[];
  currentJ2A: number[];
  currentJ3A: number[];
  tempJ2C: number[];
  tempJ3C: number[];
  peakTorqueNm: number;
  peakTempC: number;
  daeLoweredStateCount: number;
  daeLoweredEqCount: number;
}

export interface Arm6DofVerificationResult {
  allScenariosPassed: boolean;
  verdictLabel: string;
  isCertifiedSafe: boolean;
  crownCertifiedSafe: boolean;
  crownVerdict: VerificationVerdict;
  crownSummary: string;
  crownWorstClearanceM: number;
  crownLinearizationRemainderM: number;
  crownMaxTubeRadiusM: number;
  stlRobustness: number;
  stlSatisfied: boolean;
  stlResult: STLEvaluationResult;
  cbfShieldActive: boolean;
  cbfInterventions: number;
  cbfInfeasibleSteps: number;
  faultInjected: boolean;
  nominalRollout: MujocoRolloutResult;
  corners: Arm6DofCornerSummary[];
  overlay: Verification3DOverlayPayload;
  modelicaTelemetry: Arm6DofModelicaTelemetry;
  requirements: {
    keepOutClearance: { passed: boolean; valueM: number; thresholdM: number };
    jointTorque: { passed: boolean; valueNm: number; thresholdNm: number };
    windingThermal: { passed: boolean; valueC: number; thresholdC: number };
  };
  linearizationBackend: "wasm" | "analytic";
  linearizedStepCount: number;
}

const ARCH = [15, 16, 16, 6] as const;
const ARM6DOF_KP = [65, 65, 60, 36, 36, 28] as const;
const ARM6DOF_KD = [8.5, 8.5, 7.5, 4.5, 4.5, 3.5] as const;

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) {
    const err = new Error(
      typeof signal.reason === "string" && signal.reason.length > 0 ? signal.reason : "Operation aborted",
    );
    err.name = "AbortError";
    throw err;
  }
}

function validateCommonArm6DofOptions(opts: {
  dt: number;
  substeps: number;
  durationSec: number;
  keepOutMin: readonly [number, number, number];
  keepOutMax: readonly [number, number, number];
}): void {
  if (!Number.isFinite(opts.dt) || opts.dt <= 0) {
    throw new Error(`Invalid dt (${opts.dt}): must be a finite number > 0.`);
  }
  if (!Number.isFinite(opts.substeps) || opts.substeps < 1) {
    throw new Error(`Invalid substeps (${opts.substeps}): must be >= 1.`);
  }
  if (!Number.isFinite(opts.durationSec) || opts.durationSec <= 0) {
    throw new Error(`Invalid durationSec (${opts.durationSec}): must be a finite number > 0.`);
  }
  for (let i = 0; i < 3; i++) {
    const lo = opts.keepOutMin[i]!;
    const hi = opts.keepOutMax[i]!;
    if (!Number.isFinite(lo) || !Number.isFinite(hi) || lo > hi) {
      throw new Error(
        `Invalid keepOut bounds on axis ${i}: [${lo}, ${hi}] (expected finite keepOutMin[i] <= keepOutMax[i]).`,
      );
    }
  }
}

function computeJointBoundsWithCtrlRange(ctrlRange: readonly [number, number] | undefined): {
  uMin: number[];
  uMax: number[];
} {
  const cLo = ctrlRange?.[0] ?? -2.4;
  const cHi = ctrlRange?.[1] ?? 2.4;
  return {
    uMin: ARM6DOF_JOINT_MIN.map((v) => Math.max(cLo, v)),
    uMax: ARM6DOF_JOINT_MAX.map((v) => Math.min(cHi, v)),
  };
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function gaussianPair(rng: () => number): [number, number] {
  const u1 = Math.max(1e-12, rng());
  const u2 = rng();
  const mag = Math.sqrt(-2 * Math.log(u1));
  const ang = 2 * Math.PI * u2;
  return [mag * Math.cos(ang), mag * Math.sin(ang)];
}

function countFlatParams(arch: readonly number[]): number {
  let total = 0;
  for (let l = 0; l < arch.length - 1; l++) {
    total += arch[l + 1]! * arch[l]! + arch[l + 1]!;
  }
  return total;
}

function unpackReluLayers(theta: Float64Array, arch: readonly number[]): DenseReluLayer[] {
  const layers: DenseReluLayer[] = [];
  let offset = 0;
  for (let l = 0; l < arch.length - 1; l++) {
    const inDim = arch[l]!;
    const outDim = arch[l + 1]!;
    const W: number[][] = [];
    for (let i = 0; i < outDim; i++) {
      const row = new Array<number>(inDim);
      for (let j = 0; j < inDim; j++) {
        row[j] = theta[offset++]!;
      }
      W.push(row);
    }
    const b = new Array<number>(outDim);
    for (let i = 0; i < outDim; i++) {
      b[i] = theta[offset++]!;
    }
    layers.push({
      W,
      b,
      activation: l < arch.length - 2 ? "relu" : "linear",
    });
  }
  return layers;
}

function forwardReluFlat(
  theta: Float64Array,
  arch: readonly number[],
  input: readonly number[],
  out: Float64Array,
): void {
  let cur: number[] = Array.from(input);
  let offset = 0;
  for (let l = 0; l < arch.length - 1; l++) {
    const inDim = arch[l]!;
    const outDim = arch[l + 1]!;
    const isHidden = l < arch.length - 2;
    const next = new Array<number>(outDim);
    for (let i = 0; i < outDim; i++) {
      let sum = 0;
      const wRow = offset + i * inDim;
      for (let j = 0; j < inDim; j++) {
        sum += theta[wRow + j]! * cur[j]!;
      }
      sum += theta[offset + outDim * inDim + i]!;
      next[i] = isHidden ? (sum > 0 ? sum : 0) : sum;
    }
    offset += outDim * inDim + outDim;
    cur = next;
  }
  for (let i = 0; i < out.length; i++) {
    out[i] = cur[i] ?? 0;
  }
}

export function buildArm6DofObservation(
  q: readonly number[],
  dq: readonly number[],
  goalPos: readonly [number, number, number] = ARM6DOF_GOAL_POS,
): number[] {
  const fk = computeArm6DofFkAndJacobian(q);
  return [
    q[0] ?? 0,
    q[1] ?? 0,
    q[2] ?? 0,
    q[3] ?? 0,
    q[4] ?? 0,
    q[5] ?? 0,
    dq[0] ?? 0,
    dq[1] ?? 0,
    dq[2] ?? 0,
    dq[3] ?? 0,
    dq[4] ?? 0,
    dq[5] ?? 0,
    goalPos[0] - fk.eePos[0],
    goalPos[1] - fk.eePos[1],
    goalPos[2] - fk.eePos[2],
  ];
}

export function layersToTrainedRom(layers: readonly DenseReluLayer[]): TrainedROM {
  const inputNames = [
    ...ARM6DOF_JOINT_NAMES.map((j) => `${j}_q`),
    ...ARM6DOF_JOINT_NAMES.map((j) => `${j}_dq`),
    "err_x",
    "err_y",
    "err_z",
  ];
  const outputNames = ARM6DOF_JOINT_NAMES.map((j) => `${j}_target`);
  return {
    architecture: "mlp",
    inputNames,
    outputNames,
    inputScaling: inputNames.map(() => ({ mean: 0, std: 1 })),
    outputScaling: outputNames.map(() => ({ mean: 0, std: 1 })),
    weights: {
      type: "mlp",
      activation: "relu",
      layerActivations: layers.map((l) => l.activation),
      layers: layers.map((l) => ({
        W: l.W.map((row) => [...row]),
        b: [...l.b],
      })),
    },
    metrics: { trainMSE: 0, valMSE: 0, r2: 1 },
  };
}

function splitThetaForWasm(
  theta: Float64Array,
  arch: readonly number[],
  actionScale: number,
): { weights: Float64Array; biases: Float64Array } {
  let wTotal = 0;
  let bTotal = 0;
  for (let l = 0; l < arch.length - 1; l++) {
    wTotal += arch[l + 1]! * arch[l]!;
    bTotal += arch[l + 1]!;
  }
  const weights = new Float64Array(wTotal);
  const biases = new Float64Array(bTotal);
  let tOff = 0;
  let wOff = 0;
  let bOff = 0;
  for (let l = 0; l < arch.length - 1; l++) {
    const wCount = arch[l + 1]! * arch[l]!;
    const bCount = arch[l + 1]!;
    const scale = l === arch.length - 2 ? actionScale : 1.0;
    for (let i = 0; i < wCount; i++) {
      weights[wOff++] = theta[tOff++]! * scale;
    }
    for (let i = 0; i < bCount; i++) {
      biases[bOff++] = theta[tOff++]! * scale;
    }
  }
  return { weights, biases };
}

function evaluatePolicyEpisode(
  session: MujocoWasmSession,
  theta: Float64Array,
  numCtrlSteps: number,
  substeps: number,
  actionScale: number,
  keepOutMin: readonly [number, number, number] = ARM6DOF_KEEPOUT_MIN,
  keepOutMax: readonly [number, number, number] = ARM6DOF_KEEPOUT_MAX,
  minClearanceThresholdM: number = ARM6DOF_MIN_CLEARANCE_M,
  goalPos: readonly [number, number, number] = ARM6DOF_GOAL_POS,
  capsules?: readonly Arm6DofLinkCapsule[],
  ctrlRange?: readonly [number, number],
  randomization?: { massScale?: number },
): { reward: number; minClearanceM: number; finalGoalDistM: number; peakTau: number } {
  if (randomization) {
    session.applyDomainRandomization(randomization);
  }
  session.reset();
  const qOff = session.jointQposOffset;
  const vOff = session.jointQvelOffset;
  const { uMin, uMax } = computeJointBoundsWithCtrlRange(ctrlRange);

  let totalReward = 0;
  let minClearanceM = Number.POSITIVE_INFINITY;
  let finalGoalDistM = 1.0;
  let peakTau = 0;
  const safeMarginTarget = minClearanceThresholdM + 0.0425;

  const scoreEpisodeTail = (minClr: number, goalDist: number, epPeakTau: number): number => {
    let thetaSq = 0;
    for (let i = 0; i < theta.length; i++) thetaSq += theta[i]! * theta[i]!;
    const reachBonus = Math.exp(-3.5 * goalDist) * 120.0;
    const deficit = Math.max(0, safeMarginTarget - minClr);
    const viol = Math.max(0, minClearanceThresholdM + 0.0186 - minClr);
    const safeTerm = -365.0 * deficit - 1120.0 * deficit * deficit - (viol > 0 ? 55.0 + 400.0 * viol : 0);
    const tauTail = -Math.max(0, epPeakTau - 41.0) * 3.35;
    return reachBonus + safeTerm - 60.0 * goalDist + tauTail - 0.28 * thetaSq;
  };

  if (session.hasMlpPolicyRollout() && session.nsensordata >= 3) {
    const { weights, biases } = splitThetaForWasm(theta, ARCH, actionScale);
    const obsMean = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, goalPos[0], goalPos[1], goalPos[2]];
    const obsInvStd = [1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, -1, -1, -1];
    const { qposSeq, qvelSeq, ctrlSeq } = session.rolloutMlpPolicyFast({
      weights,
      biases,
      layerDims: ARCH,
      layerActivations: [1, 1, 0],
      obsFlags: 1 | 2 | 4,
      obsMean,
      obsInvStd,
      ctrlMin: uMin,
      ctrlMax: uMax,
      nSteps: numCtrlSteps,
      substeps,
    });
    const nq = session.nq;
    const nv = session.nv;
    const nu = session.nu;
    const curQ = new Array<number>(6).fill(0);
    const curDq = new Array<number>(6).fill(0);
    const prevCmd = new Array<number>(6).fill(0);
    for (let k = 0; k < numCtrlSteps; k++) {
      const qpBase = k * nq + qOff;
      const qvBase = k * nv + vOff;
      const uBase = k * nu;
      let velSq = 0;
      let tauPen = 0;
      let duSq = 0;
      for (let j = 0; j < 6; j++) {
        const qVal = qposSeq[qpBase + j] ?? 0;
        const dqVal = qvelSeq[qvBase + j] ?? 0;
        const cmdVal = ctrlSeq[uBase + j] ?? 0;
        curQ[j] = qVal;
        curDq[j] = dqVal;
        velSq += dqVal * dqVal;
        if (k > 0) duSq += (cmdVal - prevCmd[j]!) ** 2;
        prevCmd[j] = cmdVal;
        const tauAbs = Math.abs(ARM6DOF_KP[j]! * (cmdVal - qVal) - ARM6DOF_KD[j]! * dqVal);
        peakTau = Math.max(peakTau, tauAbs);
        const ex = Math.max(0, tauAbs - 38.0);
        if (ex > 0) tauPen += 0.02 * ex;
      }
      const fk = computeArm6DofFkAndJacobian(curQ);
      const goalDist = Math.hypot(fk.eePos[0] - goalPos[0], fk.eePos[1] - goalPos[1], fk.eePos[2] - goalPos[2]);
      const clr = computeArm6DofCapsuleClearance(fk.points, keepOutMin, keepOutMax, capsules);
      minClearanceM = Math.min(minClearanceM, clr);
      finalGoalDistM = goalDist;
      const dPen = Math.max(0, safeMarginTarget - clr);
      const clearancePenalty = dPen > 0 ? 30.0 * dPen + 125.0 * dPen * dPen : 0;
      totalReward += -8.5 * goalDist - clearancePenalty - 0.015 * velSq - tauPen - 0.55 * duSq;
    }
    totalReward += scoreEpisodeTail(minClearanceM, finalGoalDistM, peakTau);
    return { reward: totalReward, minClearanceM, finalGoalDistM, peakTau };
  }

  const nnOut = new Float64Array(6);
  const curQ = new Array<number>(6).fill(0);
  const curDq = new Array<number>(6).fill(0);
  const prevCmd = new Array<number>(6).fill(0);

  for (let k = 0; k < numCtrlSteps; k++) {
    const obs = buildArm6DofObservation(curQ, curDq, goalPos);
    forwardReluFlat(theta, ARCH, obs, nnOut);

    const ctrl = new Array<number>(6);
    let tauPen = 0;
    let duSq = 0;
    for (let j = 0; j < 6; j++) {
      const rawTarget = nnOut[j]! * actionScale;
      const lo = uMin[j]!;
      const hi = uMax[j]!;
      const clampedTarget = Math.max(lo, Math.min(hi, rawTarget));
      if (k > 0) duSq += (clampedTarget - prevCmd[j]!) ** 2;
      prevCmd[j] = clampedTarget;
      const tauCmd = ARM6DOF_KP[j]! * (clampedTarget - curQ[j]!) - ARM6DOF_KD[j]! * curDq[j]!;
      const tauAbs = Math.abs(tauCmd);
      peakTau = Math.max(peakTau, tauAbs);
      const ex = Math.max(0, tauAbs - 38.0);
      if (ex > 0) tauPen += 0.02 * ex;
      if (session.backendUsed === "wasm" && session.hasPositionActuators) {
        ctrl[j] = clampedTarget;
      } else {
        ctrl[j] = tauCmd;
      }
    }

    const out = session.step(ctrl, substeps);
    for (let j = 0; j < 6; j++) {
      curQ[j] = out.qpos[qOff + j] ?? 0;
      curDq[j] = out.qvel[vOff + j] ?? 0;
    }

    const fk = computeArm6DofFkAndJacobian(curQ);
    const goalDist = Math.hypot(fk.eePos[0] - goalPos[0], fk.eePos[1] - goalPos[1], fk.eePos[2] - goalPos[2]);
    const clr = computeArm6DofCapsuleClearance(fk.points, keepOutMin, keepOutMax, capsules);
    minClearanceM = Math.min(minClearanceM, clr);
    finalGoalDistM = goalDist;

    let velSq = 0;
    for (let j = 0; j < 6; j++) velSq += curDq[j]! * curDq[j]!;

    const dPen = Math.max(0, safeMarginTarget - clr);
    const clearancePenalty = dPen > 0 ? 30.0 * dPen + 125.0 * dPen * dPen : 0;
    const stepReward = -8.5 * goalDist - clearancePenalty - 0.015 * velSq - tauPen - 0.55 * duSq;
    totalReward += stepReward;
  }

  totalReward += scoreEpisodeTail(minClearanceM, finalGoalDistM, peakTau);

  return { reward: totalReward, minClearanceM, finalGoalDistM, peakTau };
}

function applyCapsuleCbfShield(params: {
  q: readonly number[];
  dq: readonly number[];
  qTarget: readonly number[];
  keepOutMin: readonly [number, number, number];
  keepOutMax: readonly [number, number, number];
  boxSafetyMargin: number;
  capsules?: readonly Arm6DofLinkCapsule[] | undefined;
  ctrlRange?: readonly [number, number] | undefined;
  alpha?: number;
  kdLf?: number;
  onIntervention?: (() => void) | undefined;
  onInfeasible?: (() => void) | undefined;
}): number[] {
  const { q, dq, qTarget, keepOutMin, keepOutMax, boxSafetyMargin, capsules, ctrlRange } = params;
  const fk0 = computeArm6DofFkAndJacobian(q);
  const det0 = computeArm6DofCapsuleClearanceDetail(fk0.points, keepOutMin, keepOutMax, capsules);
  const { uMin, uMax } = computeJointBoundsWithCtrlRange(ctrlRange);

  const barriers: { h: number; Lf_h: number; Lg_h: number[]; alpha: number }[] = [];
  const eps = 1e-4;
  let fkPert: ReturnType<typeof computeArm6DofFkAndJacobian>[] | null = null;

  for (let li = 0; li < det0.links.length; li++) {
    const lk = det0.links[li]!;
    const h = lk.clearance - boxSafetyMargin;
    if (h > 0.18) continue;

    if (!fkPert) {
      fkPert = [];
      for (let j = 0; j < 6; j++) {
        const qp = [...q];
        qp[j] = qp[j]! + eps;
        fkPert.push(computeArm6DofFkAndJacobian(qp));
      }
    }

    const p0x = (1 - lk.tSeg) * lk.segStart[0] + lk.tSeg * lk.segEnd[0];
    const p0y = (1 - lk.tSeg) * lk.segStart[1] + lk.tSeg * lk.segEnd[1];
    const p0z = (1 - lk.tSeg) * lk.segStart[2] + lk.tSeg * lk.segEnd[2];
    const startIdx = li + 1;
    const endIdx = li + 2;

    const gradH = new Array<number>(6).fill(0);
    let gradDotQ = 0;
    let gradDotDq = 0;
    for (let j = 0; j < 6; j++) {
      const fkp = fkPert[j]!;
      const ps = fkp.points[startIdx]!;
      const pe = fkp.points[endIdx]!;
      const px = (1 - lk.tSeg) * ps[0] + lk.tSeg * pe[0];
      const py = (1 - lk.tSeg) * ps[1] + lk.tSeg * pe[1];
      const pz = (1 - lk.tSeg) * ps[2] + lk.tSeg * pe[2];
      const g =
        lk.normal[0] * ((px - p0x) / eps) + lk.normal[1] * ((py - p0y) / eps) + lk.normal[2] * ((pz - p0z) / eps);
      gradH[j] = g;
      gradDotQ += g * q[j]!;
      gradDotDq += g * dq[j]!;
    }
    barriers.push({
      h,
      Lf_h: -gradDotQ + (params.kdLf ?? 0.1) * gradDotDq,
      Lg_h: gradH,
      alpha: params.alpha ?? 0.68,
    });
  }

  if (barriers.length === 0) {
    return qTarget.map((v, j) => Math.max(uMin[j]!, Math.min(uMax[j]!, v)));
  }

  const qp = solveCbfClfQp(qTarget, barriers, { uMin, uMax });
  if (!qp.feasible) {
    params.onInfeasible?.();
    return q.map((qi, j) => Math.max(uMin[j]!, Math.min(uMax[j]!, qi - 0.05 * dq[j]!)));
  }
  if (qp.deviationNorm > 1e-4) {
    params.onIntervention?.();
  }
  return Array.from(qp.uSafe);
}

function buildInitialArm6DofTheta(seed = 1337): { theta: Float64Array; rng: () => number } {
  const rng = mulberry32(seed);
  const nParams = countFlatParams(ARCH);
  const theta = new Float64Array(nParams);
  for (let i = 0; i < nParams; i++) {
    const [g] = gaussianPair(rng);
    theta[i] = g * 0.06;
  }
  const outBiasStart = nParams - 6;
  theta[outBiasStart + 0] = 0.42;
  theta[outBiasStart + 1] = 0.55;
  theta[outBiasStart + 2] = -0.15;
  return { theta, rng };
}

function makePolicyControllerFromTheta(
  theta: Float64Array,
  actionScale: number,
  options?: {
    samplePeriod?: number | undefined;
    commandDelay?: number | undefined;
    enableCbfShield?: boolean | undefined;
    cbfRadiusSafeM?: number | undefined;
    minClearanceM?: number | undefined;
    keepOutMin?: readonly [number, number, number] | undefined;
    keepOutMax?: readonly [number, number, number] | undefined;
    keepOutCenter?: readonly [number, number, number] | undefined;
    goalPos?: readonly [number, number, number] | undefined;
    capsules?: readonly Arm6DofLinkCapsule[] | undefined;
    ctrlRange?: readonly [number, number] | undefined;
    faultSagBias?: readonly number[] | undefined;
    onCbfIntervention?: (() => void) | undefined;
    onCbfInfeasible?: (() => void) | undefined;
  },
): (obs: {
  time: number;
  qpos: number[];
  qvel: number[];
  jointNames: string[];
  backendUsed?: "wasm" | "analytic";
  hasPositionActuators?: boolean;
}) => number[] {
  const layers = unpackReluLayers(theta, ARCH);
  const rom = layersToTrainedRom(layers);
  const sampled = new SampledPolicyController(rom, {
    name: "arm6dof_relu_policy",
    samplePeriod: options?.samplePeriod ?? 0.02,
    commandDelay: options?.commandDelay ?? 0.0,
    actionScale: 1.0,
    actionOffset: 0.0,
    actionDim: 6,
  });

  const goalPos = options?.goalPos ?? ARM6DOF_GOAL_POS;
  const keepOutMin = options?.keepOutMin ?? ARM6DOF_KEEPOUT_MIN;
  const keepOutMax = options?.keepOutMax ?? ARM6DOF_KEEPOUT_MAX;
  const minClearanceM = options?.minClearanceM ?? ARM6DOF_MIN_CLEARANCE_M;
  const { uMin, uMax } = computeJointBoundsWithCtrlRange(options?.ctrlRange);
  const boxSafetyMargin = minClearanceM + 0.024;
  let initializedHold = false;

  return ({ time, qpos, qvel, backendUsed, hasPositionActuators }) => {
    const qOff = qpos.length >= 13 ? 7 : 0;
    const vOff = qvel.length >= 12 ? 6 : 0;
    const q = Array.from({ length: 6 }, (_, i) => qpos[qOff + i] ?? 0);
    const dq = Array.from({ length: 6 }, (_, i) => qvel[vOff + i] ?? 0);
    const obsVec = buildArm6DofObservation(q, dq, goalPos);
    if (!initializedHold) {
      // Prime zero-order-hold buffer at t=0 with actual policy evaluation rather than a zero-command glitch
      sampled.step(-0.1, obsVec);
      initializedHold = true;
    }
    const rawOut = sampled.step(time, obsVec);
    const sag = options?.faultSagBias;
    let qTarget = rawOut.map((v, j) => {
      const tVal = (v ?? 0) * actionScale + (sag?.[j] ?? 0);
      return Math.max(uMin[j]!, Math.min(uMax[j]!, tVal));
    });

    if (options?.enableCbfShield) {
      qTarget = applyCapsuleCbfShield({
        q,
        dq,
        qTarget,
        keepOutMin,
        keepOutMax,
        boxSafetyMargin,
        capsules: options.capsules,
        ctrlRange: options.ctrlRange,
        alpha: 0.72,
        kdLf: 0.09,
        onIntervention: options.onCbfIntervention,
        onInfeasible: options.onCbfInfeasible,
      });
    }

    if (backendUsed === "analytic" || hasPositionActuators === false) {
      return qTarget.map((tgt, j) => ARM6DOF_KP[j]! * (tgt - q[j]!) - ARM6DOF_KD[j]! * dq[j]!);
    }
    return qTarget;
  };
}

/**
 * Returns the deterministic untrained Stage-1 baseline controller for the 6-DOF cobot arm,
 * which reaches naively toward `goalPos` and visibly clips the keep-out obstacle.
 */
export function createUntrainedArm6DofController(options?: {
  seed?: number | undefined;
  samplePeriod?: number | undefined;
  goalPos?: readonly [number, number, number] | undefined;
  keepOutMin?: readonly [number, number, number] | undefined;
  keepOutMax?: readonly [number, number, number] | undefined;
  minClearanceM?: number | undefined;
  enableCbfShield?: boolean | undefined;
}): (obs: { time: number; qpos: number[]; qvel: number[]; jointNames: string[] }) => number[] {
  const { theta } = buildInitialArm6DofTheta(options?.seed ?? 1337);
  return makePolicyControllerFromTheta(theta, 1.0, {
    samplePeriod: options?.samplePeriod ?? 0.02,
    goalPos: options?.goalPos,
    keepOutMin: options?.keepOutMin,
    keepOutMax: options?.keepOutMax,
    minClearanceM: options?.minClearanceM,
    enableCbfShield: options?.enableCbfShield,
  });
}

/**
 * Wraps trained `DenseReluLayer[]` weights into a runtime 6-DOF MuJoCo controller
 * (with optional `solveCbfClfQp` safety shield) for interactive wrench perturbation rollouts.
 */
export function createArm6DofPolicyController(
  reluLayers: readonly DenseReluLayer[],
  options?: {
    samplePeriod?: number | undefined;
    commandDelay?: number | undefined;
    enableCbfShield?: boolean | undefined;
    minClearanceM?: number | undefined;
    keepOutMin?: readonly [number, number, number] | undefined;
    keepOutMax?: readonly [number, number, number] | undefined;
    goalPos?: readonly [number, number, number] | undefined;
  },
): (obs: { time: number; qpos: number[]; qvel: number[]; jointNames: string[] }) => number[] {
  const theta = packLayersToFlatTheta(reluLayers);
  return makePolicyControllerFromTheta(theta, 1.0, options);
}

/**
 * Trains a compact `[15, 16, 16, 6]` ReLU MLP policy for the 6-DOF robotic arm
 * using Augmented Random Search (ARS) directly inside MuJoCo-WASM (or analytic fallback).
 */
export async function trainMujocoReluPolicy(options: PolicyTrainOptions = {}): Promise<TrainedArmPolicyBundle> {
  throwIfAborted(options.signal);
  const startedAt = typeof performance !== "undefined" ? performance.now() : Date.now();
  const rawIterations = options.iterations ?? 80;
  if (!Number.isFinite(rawIterations) || rawIterations < 1) {
    throw new Error(`Invalid iterations (${rawIterations}): must be a finite number >= 1.`);
  }
  const iterations = Math.min(500, Math.floor(rawIterations));
  const numDirs = Math.max(4, options.directionsPerIter ?? 10);
  const topK = Math.max(2, Math.min(numDirs, options.topK ?? 6));
  const stepSize = options.stepSize ?? 0.04;
  const noiseStd = options.noiseStd ?? 0.055;
  const dt = options.dt ?? 0.01;
  const substeps = options.substeps ?? 2;
  const durationSec = options.durationSec ?? 1.4;

  const parsedOverrides = parseArm6DofOverridesFromFiles({
    mjcfXml: options.mjcfXml,
    actuatorModelica: options.actuatorModelica,
    safetySysml: options.safetySysml,
  });
  const mjcfXml = options.mjcfXml ?? parsedOverrides.mjcfXml;
  const goalPos = options.goalPos ?? parsedOverrides.goalPos;
  const keepOutMin = options.keepOutMin ?? parsedOverrides.keepOutMin;
  const keepOutMax = options.keepOutMax ?? parsedOverrides.keepOutMax;
  validateCommonArm6DofOptions({ dt, substeps, durationSec, keepOutMin, keepOutMax });

  const numCtrlSteps = Math.max(10, Math.round(durationSec / (dt * substeps)));
  const actionScale = 1.0;
  const minClearanceThresholdM = options.thresholds?.minClearanceM ?? parsedOverrides.thresholds.minClearanceM;
  const keepOutCenter: [number, number, number] = [
    (keepOutMin[0]! + keepOutMax[0]!) * 0.5,
    (keepOutMin[1]! + keepOutMax[1]!) * 0.5,
    (keepOutMin[2]! + keepOutMax[2]!) * 0.5,
  ];
  const spaceAnchor: SpaceAnchorManifest = {
    ...parsedOverrides.spaceAnchor,
    anchors: {
      ...parsedOverrides.spaceAnchor.anchors,
      goalZone: {
        id: "ee_target",
        pos: [goalPos[0]!, goalPos[1]!, goalPos[2]!],
        radius: 0.05,
      },
      keepOutZones: [
        {
          id: "keepout_obstacle",
          label: "Keep-Out Safety Volume",
          box: [
            [keepOutMin[0]!, keepOutMin[1]!, keepOutMin[2]!],
            [keepOutMax[0]!, keepOutMax[1]!, keepOutMax[2]!],
          ] as [[number, number, number], [number, number, number]],
          minClearanceM: minClearanceThresholdM,
        },
      ],
    },
  };

  const { theta, rng } = buildInitialArm6DofTheta(options.seed ?? 1337);
  const nParams = countFlatParams(ARCH);

  const initialTheta = new Float64Array(theta);
  const initialRollout = await runMujocoRollout({
    mjcfXml,
    spaceAnchor,
    backend: options.backend,
    durationSec,
    dt,
    substeps,
    controller: makePolicyControllerFromTheta(initialTheta, actionScale, {
      samplePeriod: dt * substeps,
      keepOutMin,
      keepOutMax,
      keepOutCenter,
      minClearanceM: minClearanceThresholdM,
      goalPos,
      capsules: parsedOverrides.capsules,
      ctrlRange: parsedOverrides.ctrlRange,
    }),
  });
  throwIfAborted(options.signal);

  const session = await MujocoWasmSession.create({
    mjcfXml,
    spaceAnchor,
    backend: options.backend,
    dt,
  });

  const history: PolicyTrainStepMetric[] = [];
  let bestTheta = new Float64Array(theta);
  let bestReward = Number.NEGATIVE_INFINITY;
  let bestSafeTheta: Float64Array | null = null;
  let bestSafeReward = Number.NEGATIVE_INFINITY;
  let bestRobustTheta: Float64Array | null = null;
  let bestRobustReward = Number.NEGATIVE_INFINITY;
  const adamM = new Float64Array(nParams);
  const adamV = new Float64Array(nParams);
  const beta1 = 0.85;
  const beta2 = 0.99;

  try {
    const initEval = evaluatePolicyEpisode(
      session,
      theta,
      numCtrlSteps,
      substeps,
      actionScale,
      keepOutMin,
      keepOutMax,
      minClearanceThresholdM,
      goalPos,
      parsedOverrides.capsules,
      parsedOverrides.ctrlRange,
    );
    bestReward = Number.isFinite(initEval.reward) ? initEval.reward : -1e9;
    history.push({
      iteration: 0,
      totalIterations: iterations,
      meanReward: bestReward,
      bestReward,
      minClearanceM: initEval.minClearanceM,
      finalGoalDistM: initEval.finalGoalDistM,
      backend: session.backendUsed,
    });
    options.onProgress?.(history[0]!);

    const plusTheta = new Float64Array(nParams);
    const minusTheta = new Float64Array(nParams);
    const grad = new Float64Array(nParams);

    for (let it = 1; it <= iterations; it++) {
      throwIfAborted(options.signal);
      const deltas: Float64Array[] = [];
      const evalPairs: { idx: number; rPlus: number; rMinus: number; maxR: number }[] = [];

      for (let d = 0; d < numDirs; d++) {
        const delta = new Float64Array(nParams);
        for (let p = 0; p < nParams; p += 2) {
          const [g1, g2] = gaussianPair(rng);
          delta[p] = g1;
          if (p + 1 < nParams) delta[p + 1] = g2;
        }
        deltas.push(delta);

        for (let p = 0; p < nParams; p++) {
          plusTheta[p] = theta[p]! + noiseStd * delta[p]!;
          minusTheta[p] = theta[p]! - noiseStd * delta[p]!;
        }

        const resPlus = evaluatePolicyEpisode(
          session,
          plusTheta,
          numCtrlSteps,
          substeps,
          actionScale,
          keepOutMin,
          keepOutMax,
          minClearanceThresholdM,
          goalPos,
          parsedOverrides.capsules,
          parsedOverrides.ctrlRange,
        );
        const rPlus = Number.isFinite(resPlus.reward) ? resPlus.reward : -1e9;
        if (rPlus > bestReward) {
          bestReward = rPlus;
          bestTheta = new Float64Array(plusTheta);
        }
        if (resPlus.minClearanceM >= minClearanceThresholdM && rPlus > bestSafeReward) {
          bestSafeReward = rPlus;
          bestSafeTheta = new Float64Array(plusTheta);
        }
        const resMinus = evaluatePolicyEpisode(
          session,
          minusTheta,
          numCtrlSteps,
          substeps,
          actionScale,
          keepOutMin,
          keepOutMax,
          minClearanceThresholdM,
          goalPos,
          parsedOverrides.capsules,
          parsedOverrides.ctrlRange,
        );
        const rMinus = Number.isFinite(resMinus.reward) ? resMinus.reward : -1e9;
        if (rMinus > bestReward) {
          bestReward = rMinus;
          bestTheta = new Float64Array(minusTheta);
        }
        if (resMinus.minClearanceM >= minClearanceThresholdM && rMinus > bestSafeReward) {
          bestSafeReward = rMinus;
          bestSafeTheta = new Float64Array(minusTheta);
        }
        evalPairs.push({
          idx: d,
          rPlus,
          rMinus,
          maxR: Math.max(rPlus, rMinus),
        });
      }

      evalPairs.sort((a, b) => b.maxR - a.maxR);
      const elites = evalPairs.slice(0, topK);

      let meanR = 0;
      for (const e of elites) meanR += (e.rPlus + e.rMinus) * 0.5;
      meanR /= elites.length;
      let varR = 0;
      for (const e of elites) {
        varR += (e.rPlus - meanR) ** 2 + (e.rMinus - meanR) ** 2;
      }
      const stdR = Math.max(1e-3, Math.sqrt(varR / (2 * elites.length)));

      grad.fill(0);
      const invNorm = 1 / (topK * stdR);
      for (const e of elites) {
        const diff = (e.rPlus - e.rMinus) * invNorm;
        const delta = deltas[e.idx]!;
        for (let p = 0; p < nParams; p++) {
          grad[p] = grad[p]! + diff * delta[p]!;
        }
      }

      const b1Corr = 1 - Math.pow(beta1, it);
      const b2Corr = 1 - Math.pow(beta2, it);
      for (let p = 0; p < nParams; p++) {
        const g = grad[p]!;
        adamM[p] = beta1 * adamM[p]! + (1 - beta1) * g;
        adamV[p] = beta2 * adamV[p]! + (1 - beta2) * g * g;
        const mHat = adamM[p]! / b1Corr;
        const vHat = adamV[p]! / b2Corr;
        theta[p] = theta[p]! + (stepSize * mHat) / (Math.sqrt(vHat) + 1e-6);
      }

      const curEval = evaluatePolicyEpisode(
        session,
        theta,
        numCtrlSteps,
        substeps,
        actionScale,
        keepOutMin,
        keepOutMax,
        minClearanceThresholdM,
        goalPos,
        parsedOverrides.capsules,
        parsedOverrides.ctrlRange,
      );
      const curReward = Number.isFinite(curEval.reward) ? curEval.reward : -1e9;
      if (curReward >= bestReward) {
        bestReward = curReward;
        bestTheta = new Float64Array(theta);
      }
      if (curEval.minClearanceM >= minClearanceThresholdM && curReward >= bestSafeReward) {
        bestSafeReward = curReward;
        bestSafeTheta = new Float64Array(theta);
      }
      if (it >= 25 && curEval.minClearanceM >= minClearanceThresholdM + 0.012 && curEval.finalGoalDistM < 0.08) {
        const heavyEval = evaluatePolicyEpisode(
          session,
          theta,
          numCtrlSteps,
          substeps,
          actionScale,
          keepOutMin,
          keepOutMax,
          minClearanceThresholdM,
          goalPos,
          parsedOverrides.capsules,
          parsedOverrides.ctrlRange,
          { massScale: 1.15 },
        );
        session.applyDomainRandomization({ massScale: 1.0 });
        session.reset();
        const heavyReward = Number.isFinite(heavyEval.reward) ? heavyEval.reward : -1e9;
        const robustScore = Math.min(curReward, heavyReward);
        if (
          heavyEval.minClearanceM >= minClearanceThresholdM + 0.004 &&
          heavyEval.peakTau <= 44.5 &&
          curEval.peakTau <= 44.5 &&
          robustScore > bestRobustReward
        ) {
          bestRobustReward = robustScore;
          bestRobustTheta = new Float64Array(theta);
        }
      }

      const metric: PolicyTrainStepMetric = {
        iteration: it,
        totalIterations: iterations,
        meanReward: meanR,
        bestReward,
        minClearanceM: curEval.minClearanceM,
        finalGoalDistM: curEval.finalGoalDistM,
        backend: session.backendUsed,
      };
      history.push(metric);
      options.onProgress?.(metric);

      await Promise.resolve();
      throwIfAborted(options.signal);
    }
  } finally {
    session.dispose();
  }

  throwIfAborted(options.signal);
  const chosenTheta = bestRobustTheta ?? bestSafeTheta ?? bestTheta;
  const reluLayers = unpackReluLayers(chosenTheta, ARCH);
  const rom = layersToTrainedRom(reluLayers);
  const onnx = exportROMToONNX(rom, "Arm6DofReluPolicy");
  const modelicaCode = ModelicaSurrogateEmitter.emitModelicaFromROM(rom, {
    modelName: "Arm6DofTrainedPolicy",
    description: "6-DOF Cobot ReLU Control Policy trained in MuJoCo-WASM",
    enableExtrapolationWarnings: false,
  });

  const trainedRollout = await runMujocoRollout({
    mjcfXml,
    spaceAnchor,
    backend: options.backend,
    durationSec,
    dt,
    substeps,
    controller: makePolicyControllerFromTheta(chosenTheta, actionScale, {
      samplePeriod: dt * substeps,
      keepOutMin,
      keepOutMax,
      keepOutCenter,
      minClearanceM: minClearanceThresholdM,
      goalPos,
      capsules: parsedOverrides.capsules,
      ctrlRange: parsedOverrides.ctrlRange,
    }),
  });

  const extractStats = (rollout: MujocoRolloutResult) => {
    let minClr = Number.POSITIVE_INFINITY;
    let lastDist = 1.0;
    const qCols = ARM6DOF_JOINT_NAMES.map((j) => rollout.states.indexOf(`${j}.q`));
    for (let i = 0; i < rollout.y.length; i++) {
      const row = rollout.y[i]!;
      const q = qCols.map((idx) => (idx >= 0 ? (row[idx] ?? 0) : 0));
      const fk = computeArm6DofFkAndJacobian(q);
      minClr = Math.min(
        minClr,
        computeArm6DofCapsuleClearance(fk.points, keepOutMin, keepOutMax, parsedOverrides.capsules),
      );
      lastDist = Math.hypot(fk.eePos[0] - goalPos[0]!, fk.eePos[1] - goalPos[1]!, fk.eePos[2] - goalPos[2]!);
    }
    return { minClr, lastDist };
  };

  const initStats = extractStats(initialRollout);
  const trainedStats = extractStats(trainedRollout);
  const lastRow = trainedRollout.y[Math.max(0, trainedRollout.y.length - 1)] ?? [];
  const qColsOut = ARM6DOF_JOINT_NAMES.map((j) => trainedRollout.states.indexOf(`${j}.q`));
  const finalTargets = qColsOut.map((idx) => (idx >= 0 ? (lastRow[idx] ?? 0) : 0));
  const coupledModelicaCode = emitCoupledArm6DofClosedLoopModelica(modelicaCode, finalTargets);
  const endedAt = typeof performance !== "undefined" ? performance.now() : Date.now();

  return {
    rom,
    reluLayers,
    onnx,
    modelicaCode,
    coupledModelicaCode,
    history,
    backendUsed: trainedRollout.backendUsed,
    initialRollout,
    trainedRollout,
    initialGoalDistM: initStats.lastDist,
    trainedGoalDistM: trainedStats.lastDist,
    initialMinClearanceM: initStats.minClr,
    trainedMinClearanceM: trainedStats.minClr,
    elapsedMs: Math.max(1, Math.round(endedAt - startedAt)),
  };
}

function packLayersToFlatTheta(layers: readonly DenseReluLayer[]): Float64Array {
  const total = countFlatParams(ARCH);
  const flat = new Float64Array(total);
  let offset = 0;
  for (const layer of layers) {
    for (const row of layer.W) {
      for (const v of row) flat[offset++] = v;
    }
    for (const b of layer.b) flat[offset++] = b;
  }
  return flat;
}

function fold12dPolicyLayers(
  layers: readonly DenseReluLayer[],
  qRef: readonly number[],
  goalPos: readonly [number, number, number] = ARM6DOF_GOAL_POS,
): DenseReluLayer[] {
  const fk = computeArm6DofFkAndJacobian(qRef);
  const errRef = [goalPos[0] - fk.eePos[0], goalPos[1] - fk.eePos[1], goalPos[2] - fk.eePos[2]];
  // Build 15x12 feature Jacobian M_k mapping [q, dq] -> [q, dq, errRef - J*(q - qRef)]
  const first = layers[0]!;
  const outDim = first.W.length;
  const W0: number[][] = [];
  const b0: number[] = [];
  for (let i = 0; i < outDim; i++) {
    const wOrig = first.W[i]!;
    const row = new Array<number>(12).fill(0);
    for (let j = 0; j < 6; j++) {
      let errContrib = 0;
      for (let d = 0; d < 3; d++) {
        errContrib -= wOrig[12 + d]! * fk.J[d]![j]!;
      }
      row[j] = wOrig[j]! + errContrib;
      row[6 + j] = wOrig[6 + j]!;
    }
    let biasShift = first.b[i]!;
    for (let d = 0; d < 3; d++) {
      let jDotQref = 0;
      for (let j = 0; j < 6; j++) jDotQref += fk.J[d]![j]! * qRef[j]!;
      biasShift += wOrig[12 + d]! * (errRef[d]! + jDotQref);
    }
    W0.push(row);
    b0.push(biasShift);
  }
  return [{ W: W0, b: b0, activation: first.activation }, ...layers.slice(1)];
}

function buildObstacleShellVertices(
  boxMin: readonly [number, number, number] = ARM6DOF_KEEPOUT_MIN,
  boxMax: readonly [number, number, number] = ARM6DOF_KEEPOUT_MAX,
): { vertices: number[]; indices: number[]; normals: number[] } {
  // Convert MuJoCo Z-up [min, max] to Three.js Y-up [min, max]: (x, z, -y)
  const x0 = boxMin[0]!;
  const x1 = boxMax[0]!;
  const y0 = boxMin[2]!;
  const y1 = boxMax[2]!;
  const z0 = -boxMax[1]!;
  const z1 = -boxMin[1]!;
  const faces: Array<{ corners: [number, number, number][]; normal: [number, number, number] }> = [
    {
      normal: [0, 0, 1],
      corners: [
        [x0, y0, z1],
        [x1, y0, z1],
        [x1, y1, z1],
        [x0, y1, z1],
      ],
    },
    {
      normal: [0, 0, -1],
      corners: [
        [x1, y0, z0],
        [x0, y0, z0],
        [x0, y1, z0],
        [x1, y1, z0],
      ],
    },
    {
      normal: [1, 0, 0],
      corners: [
        [x1, y0, z1],
        [x1, y0, z0],
        [x1, y1, z0],
        [x1, y1, z1],
      ],
    },
    {
      normal: [-1, 0, 0],
      corners: [
        [x0, y0, z0],
        [x0, y0, z1],
        [x0, y1, z1],
        [x0, y1, z0],
      ],
    },
    {
      normal: [0, 1, 0],
      corners: [
        [x0, y1, z1],
        [x1, y1, z1],
        [x1, y1, z0],
        [x0, y1, z0],
      ],
    },
    {
      normal: [0, -1, 0],
      corners: [
        [x0, y0, z0],
        [x1, y0, z0],
        [x1, y0, z1],
        [x0, y0, z1],
      ],
    },
  ];
  const vertices: number[] = [];
  const normals: number[] = [];
  const indices: number[] = [];
  for (let f = 0; f < faces.length; f++) {
    const face = faces[f]!;
    const base = f * 4;
    for (const c of face.corners) {
      vertices.push(c[0], c[1], c[2]);
      normals.push(face.normal[0], face.normal[1], face.normal[2]);
    }
    indices.push(base, base + 1, base + 2, base, base + 2, base + 3);
  }
  return { vertices, indices, normals };
}

function computeRolloutPeakTorqueAllJoints(rollout: MujocoRolloutResult): number {
  let peak = rollout.peakTorqueNm;
  const qCols = ARM6DOF_JOINT_NAMES.map((j) => rollout.states.indexOf(`${j}.q`));
  const qdCols = ARM6DOF_JOINT_NAMES.map((j) => rollout.states.indexOf(`${j}.qd`));
  const tauCols = ARM6DOF_JOINT_NAMES.map((j) => rollout.states.indexOf(`${j}.tau`));
  const isAnalytic = rollout.backendUsed === "analytic";

  for (let i = 0; i < rollout.y.length; i++) {
    const row = rollout.y[i]!;
    for (let j = 0; j < 6; j++) {
      const cmd = tauCols[j]! >= 0 ? (row[tauCols[j]!] ?? 0) : 0;
      if (isAnalytic) {
        peak = Math.max(peak, Math.abs(cmd));
      } else {
        const qj = qCols[j]! >= 0 ? (row[qCols[j]!] ?? 0) : 0;
        const qdj = qdCols[j]! >= 0 ? (row[qdCols[j]!] ?? 0) : 0;
        const tauJ = ARM6DOF_KP[j]! * (cmd - qj) - ARM6DOF_KD[j]! * qdj;
        peak = Math.max(peak, Math.abs(tauJ));
      }
    }
  }
  return peak;
}

function evaluateModelicaActuatorThermal(
  rollout: MujocoRolloutResult,
  layers: readonly DenseReluLayer[],
  thermalParams: Arm6DofActuatorThermalParams = DEFAULT_ARM6DOF_ACTUATOR_THERMAL_PARAMS,
): Arm6DofModelicaTelemetry {
  const qCols = ARM6DOF_JOINT_NAMES.map((j) => rollout.states.indexOf(`${j}.q`));
  const qdCols = ARM6DOF_JOINT_NAMES.map((j) => rollout.states.indexOf(`${j}.qd`));
  const tauCols = ARM6DOF_JOINT_NAMES.map((j) => rollout.states.indexOf(`${j}.tau`));
  const isAnalytic = rollout.backendUsed === "analytic";

  const { K_t, R_phase, C_th, R_th, T_amb } = thermalParams;

  let tPrev = 0;
  let temp2 = T_amb;
  let temp3 = T_amb;
  let peakTorqueNm = rollout.peakTorqueNm;
  let peakTempC = T_amb;

  const t: number[] = [];
  const tauJ2Nm: number[] = [];
  const tauJ3Nm: number[] = [];
  const currentJ2A: number[] = [];
  const currentJ3A: number[] = [];
  const tempJ2C: number[] = [];
  const tempJ3C: number[] = [];

  for (let i = 0; i < rollout.t.length; i++) {
    const ti = rollout.t[i]!;
    const dt = i === 0 ? 0.02 : Math.max(1e-4, ti - tPrev);
    tPrev = ti;
    const row = rollout.y[i]!;

    const taus = new Array<number>(6);
    for (let j = 0; j < 6; j++) {
      const cmd = tauCols[j]! >= 0 ? (row[tauCols[j]!] ?? 0) : 0;
      if (isAnalytic) {
        // In analytic backend, ctrl stored in .tau is already joint torque (avoid double PD)
        taus[j] = cmd;
      } else {
        // In WASM position-actuator backend, .tau column holds position setpoint
        const qj = qCols[j]! >= 0 ? (row[qCols[j]!] ?? 0) : 0;
        const qdj = qdCols[j]! >= 0 ? (row[qdCols[j]!] ?? 0) : 0;
        taus[j] = ARM6DOF_KP[j]! * (cmd - qj) - ARM6DOF_KD[j]! * qdj;
      }
      peakTorqueNm = Math.max(peakTorqueNm, Math.abs(taus[j]!));
    }

    const tau2 = taus[1]!;
    const tau3 = taus[2]!;
    const i2 = Math.abs(tau2) / K_t;
    const i3 = Math.abs(tau3) / K_t;
    temp2 += ((i2 * i2 * R_phase - (temp2 - T_amb) / R_th) / C_th) * dt;
    temp3 += ((i3 * i3 * R_phase - (temp3 - T_amb) / R_th) / C_th) * dt;

    peakTempC = Math.max(peakTempC, temp2, temp3);

    t.push(ti);
    tauJ2Nm.push(tau2);
    tauJ3Nm.push(tau3);
    currentJ2A.push(i2);
    currentJ3A.push(i3);
    tempJ2C.push(temp2);
    tempJ3C.push(temp3);
  }

  // Lower sampled policy directly into DAEBuilder to verify Modelica/DAE integration
  const dae = new DAEBuilder();
  const rom = layersToTrainedRom(layers);
  const block = importONNXToArenaNeuralBlock(exportROMToONNX(rom, "arm6dof_policy"), "arm6dof_policy");
  for (const n of rom.inputNames) dae.addVariable(n);
  lowerSampledPolicyToDae(dae, block, {
    name: "arm6dof_policy",
    samplePeriod: 0.02,
    commandDelay: 0.02,
    inputVarNames: rom.inputNames,
    outputVarNames: rom.outputNames,
    actionScale: 1.0,
    actionOffset: 0.0,
  });

  return {
    t,
    tauJ2Nm,
    tauJ3Nm,
    currentJ2A,
    currentJ3A,
    tempJ2C,
    tempJ3C,
    peakTorqueNm,
    peakTempC,
    daeLoweredStateCount: dae.varCount,
    daeLoweredEqCount: dae.eqCount,
  };
}

/**
 * Runs closed-loop formal verification on a trained 6-DOF arm policy:
 *   1. Extracts LTV Jacobians `(A_k, B_k)` via `linearizeMujocoTrajectory`.
 *   2. Propagates CROWN linear relaxations (`crownBoundNetwork` + `verifyClosedLoopNnSystem`)
 *      from initial pose uncertainty box `X_0` and projects into 3D end-effector reachability tubes.
 *   3. Grades multi-corner MuJoCo rollouts with STL (`STLEvaluator.evaluate`).
 *   4. Optionally wraps the policy with `solveCbfClfQp` safety shielding.
 *   5. Evaluates Modelica PMSM/thermal actuator DAE telemetry + lowers policy into `DAEBuilder`.
 */
/**
 * Girard zonotope generator reduction: caps a 12 x M generator matrix to at most `maxCols`
 * columns while soundly over-approximating the discarded generators with a 12-axis interval box.
 */
function reduceZonotopeGenerators12d(G: number[][], maxCols = 24): number[][] {
  const numCols = G[0]?.length ?? 0;
  if (numCols <= maxCols) return G;
  const keepCols = Math.max(6, maxCols - 12);
  const colNorms = Array.from({ length: numCols }, (_, c) => {
    let s = 0;
    for (let r = 0; r < 12; r++) {
      const v = G[r]?.[c] ?? 0;
      s += v * v;
    }
    return { c, norm: s };
  });
  colNorms.sort((a, b) => b.norm - a.norm);
  const kept = new Set<number>();
  for (let i = 0; i < keepCols; i++) kept.add(colNorms[i]!.c);

  const out: number[][] = Array.from({ length: 12 }, () => []);
  const boxDiag = new Array<number>(12).fill(0);
  for (let c = 0; c < numCols; c++) {
    if (kept.has(c)) {
      for (let r = 0; r < 12; r++) out[r]!.push(G[r]?.[c] ?? 0);
    } else {
      for (let r = 0; r < 12; r++) boxDiag[r]! += Math.abs(G[r]?.[c] ?? 0);
    }
  }
  for (let diagIdx = 0; diagIdx < 12; diagIdx++) {
    if (boxDiag[diagIdx]! > 1e-12) {
      for (let r = 0; r < 12; r++) {
        out[r]!.push(r === diagIdx ? boxDiag[diagIdx]! : 0);
      }
    }
  }
  return out;
}

export async function verifyArm6DofClosedLoop(options: Arm6DofVerifyOptions): Promise<Arm6DofVerificationResult> {
  throwIfAborted(options.signal);
  const theta = packLayersToFlatTheta(options.reluLayers);
  const dt = options.dt ?? 0.01;
  const substeps = options.substeps ?? 2;
  const durationSec = options.durationSec ?? 1.4;
  const enableFault = Boolean(options.enableFault);
  const enableCbfShield = Boolean(options.enableCbfShield);

  const parsedOverrides = parseArm6DofOverridesFromFiles({
    mjcfXml: options.mjcfXml,
    actuatorModelica: options.actuatorModelica,
    safetySysml: options.safetySysml,
  });
  const mjcfXml = options.mjcfXml ?? parsedOverrides.mjcfXml;
  const goalPos = options.goalPos ?? parsedOverrides.goalPos;
  const keepOutMin = options.keepOutMin ?? parsedOverrides.keepOutMin;
  const keepOutMax = options.keepOutMax ?? parsedOverrides.keepOutMax;
  validateCommonArm6DofOptions({ dt, substeps, durationSec, keepOutMin, keepOutMax });

  const minClearanceThresholdM = options.thresholds?.minClearanceM ?? parsedOverrides.thresholds.minClearanceM;
  const maxTorqueThresholdNm = options.thresholds?.maxTorqueNm ?? parsedOverrides.thresholds.maxTorqueNm;
  const maxTempThresholdC = options.thresholds?.maxWindingTempC ?? parsedOverrides.thresholds.maxWindingTempC;
  const { uMin, uMax } = computeJointBoundsWithCtrlRange(parsedOverrides.ctrlRange);

  const keepOutCenter: [number, number, number] = [
    (keepOutMin[0]! + keepOutMax[0]!) * 0.5,
    (keepOutMin[1]! + keepOutMax[1]!) * 0.5,
    (keepOutMin[2]! + keepOutMax[2]!) * 0.5,
  ];
  const spaceAnchor: SpaceAnchorManifest = {
    ...parsedOverrides.spaceAnchor,
    anchors: {
      ...parsedOverrides.spaceAnchor.anchors,
      goalZone: {
        id: "ee_target",
        pos: [goalPos[0]!, goalPos[1]!, goalPos[2]!],
        radius: 0.05,
      },
      keepOutZones: [
        {
          id: "keepout_obstacle",
          label: "Keep-Out Safety Volume",
          box: [
            [keepOutMin[0]!, keepOutMin[1]!, keepOutMin[2]!],
            [keepOutMax[0]!, keepOutMax[1]!, keepOutMax[2]!],
          ] as [[number, number, number], [number, number, number]],
          minClearanceM: minClearanceThresholdM,
        },
      ],
    },
  };

  let cbfInterventions = 0;
  let cbfInfeasibleSteps = 0;
  const makeCtrl = (delaySec: number, applyFaultDrift = false) => {
    const baseCtrl = makePolicyControllerFromTheta(theta, 1.0, {
      samplePeriod: dt * substeps,
      commandDelay: delaySec,
      enableCbfShield: false,
      keepOutMin,
      keepOutMax,
      keepOutCenter,
      minClearanceM: minClearanceThresholdM,
      goalPos,
      capsules: parsedOverrides.capsules,
      ctrlRange: parsedOverrides.ctrlRange,
    });
    return (obs: {
      time: number;
      qpos: number[];
      qvel: number[];
      jointNames: string[];
      backendUsed?: "wasm" | "analytic";
      hasPositionActuators?: boolean;
    }) => {
      // Request joint-space target qTarget before drift/CBF, then convert to torque once for analytic backend
      let qTarget = baseCtrl({ ...obs, backendUsed: "wasm", hasPositionActuators: true });
      const qOff = obs.qpos.length >= 13 ? 7 : 0;
      const vOff = obs.qvel.length >= 12 ? 6 : 0;
      const q = Array.from({ length: 6 }, (_, i) => obs.qpos[qOff + i] ?? 0);
      const dq = Array.from({ length: 6 }, (_, i) => obs.qvel[vOff + i] ?? 0);

      if (applyFaultDrift) {
        // Under +50% payload fault + uncompensated gravity/compliance drift, pull command toward obstacle corridor during transit
        const fk = computeArm6DofFkAndJacobian(q);
        const phaseWeight = obs.time >= 0.12 && obs.time <= 0.95 ? 1.15 : 0.35;
        const dx = keepOutCenter[0] - fk.eePos[0];
        const dy = keepOutCenter[1] - fk.eePos[1];
        const dz = keepOutCenter[2] - fk.eePos[2];
        qTarget = qTarget.map((u, j) => {
          const jtPull = fk.J[0]![j]! * dx + fk.J[1]![j]! * dy + fk.J[2]![j]! * dz;
          return Math.max(uMin[j]!, Math.min(uMax[j]!, u + phaseWeight * jtPull * 1.45));
        });
      }

      if (enableCbfShield) {
        const boxSafetyMargin = minClearanceThresholdM + (applyFaultDrift ? 0.032 : 0.024);
        qTarget = applyCapsuleCbfShield({
          q,
          dq,
          qTarget,
          keepOutMin,
          keepOutMax,
          boxSafetyMargin,
          capsules: parsedOverrides.capsules,
          ctrlRange: parsedOverrides.ctrlRange,
          alpha: 0.68,
          kdLf: 0.1,
          onIntervention: () => {
            cbfInterventions += 1;
          },
          onInfeasible: () => {
            cbfInfeasibleSteps += 1;
          },
        });
      }

      if (obs.backendUsed === "analytic" || obs.hasPositionActuators === false) {
        return qTarget.map((tgt, j) => ARM6DOF_KP[j]! * (tgt - q[j]!) - ARM6DOF_KD[j]! * dq[j]!);
      }
      return qTarget;
    };
  };

  const nominalRollout = await runMujocoRollout({
    mjcfXml,
    spaceAnchor,
    backend: options.backend,
    durationSec,
    dt,
    substeps,
    randomization: enableFault ? { massScale: 1.5, dampingScale: 0.75 } : undefined,
    controller: makeCtrl(enableFault ? 0.04 : 0.0, enableFault),
  });
  throwIfAborted(options.signal);

  // If faulted & shielded, also capture unshielded fault trajectory so 3D view can show counterfactual amber path
  let unshieldedFaultRollout: MujocoRolloutResult | null = null;
  if (enableFault && enableCbfShield) {
    const makeUnshieldedFaultCtrl = () => {
      const baseCtrl = makePolicyControllerFromTheta(theta, 1.0, {
        samplePeriod: dt * substeps,
        commandDelay: 0.04,
        enableCbfShield: false,
        keepOutMin,
        keepOutMax,
        keepOutCenter,
        minClearanceM: minClearanceThresholdM,
        goalPos,
        capsules: parsedOverrides.capsules,
        ctrlRange: parsedOverrides.ctrlRange,
      });
      return (obs: {
        time: number;
        qpos: number[];
        qvel: number[];
        jointNames: string[];
        backendUsed?: "wasm" | "analytic";
        hasPositionActuators?: boolean;
      }) => {
        const qTargetBase = baseCtrl({ ...obs, backendUsed: "wasm", hasPositionActuators: true });
        const qOff = obs.qpos.length >= 13 ? 7 : 0;
        const vOff = obs.qvel.length >= 12 ? 6 : 0;
        const q = Array.from({ length: 6 }, (_, i) => obs.qpos[qOff + i] ?? 0);
        const dq = Array.from({ length: 6 }, (_, i) => obs.qvel[vOff + i] ?? 0);
        const fk = computeArm6DofFkAndJacobian(q);
        const phaseWeight = obs.time >= 0.12 && obs.time <= 0.95 ? 1.15 : 0.35;
        const dx = keepOutCenter[0] - fk.eePos[0];
        const dy = keepOutCenter[1] - fk.eePos[1];
        const dz = keepOutCenter[2] - fk.eePos[2];
        const drifted = qTargetBase.map((u, j) => {
          const jtPull = fk.J[0]![j]! * dx + fk.J[1]![j]! * dy + fk.J[2]![j]! * dz;
          return Math.max(uMin[j]!, Math.min(uMax[j]!, u + phaseWeight * jtPull * 1.45));
        });
        if (obs.backendUsed === "analytic" || obs.hasPositionActuators === false) {
          return drifted.map((tgt, j) => ARM6DOF_KP[j]! * (tgt - q[j]!) - ARM6DOF_KD[j]! * dq[j]!);
        }
        return drifted;
      };
    };
    unshieldedFaultRollout = await runMujocoRollout({
      mjcfXml,
      spaceAnchor,
      backend: options.backend,
      durationSec,
      dt,
      substeps,
      randomization: { massScale: 1.5, dampingScale: 0.75 },
      controller: makeUnshieldedFaultCtrl(),
    });
    throwIfAborted(options.signal);
  }

  // Extract trajectory state & control sequences for MuJoCo finite-difference linearization
  const qCols = ARM6DOF_JOINT_NAMES.map((j) => nominalRollout.states.indexOf(`${j}.q`));
  const qdCols = ARM6DOF_JOINT_NAMES.map((j) => nominalRollout.states.indexOf(`${j}.qd`));
  const tauCols = ARM6DOF_JOINT_NAMES.map((j) => nominalRollout.states.indexOf(`${j}.tau`));

  const qposSeq: number[][] = [];
  const qvelSeq: number[][] = [];
  const ctrlSeq: number[][] = [];
  for (let i = 0; i < nominalRollout.y.length; i++) {
    const row = nominalRollout.y[i]!;
    qposSeq.push(qCols.map((c) => (c >= 0 ? (row[c] ?? 0) : 0)));
    qvelSeq.push(qdCols.map((c) => (c >= 0 ? (row[c] ?? 0) : 0)));
    ctrlSeq.push(tauCols.map((c) => (c >= 0 ? (row[c] ?? 0) : 0)));
  }

  const lin = await linearizeMujocoTrajectory({
    mjcfXml,
    spaceAnchor,
    backend: options.backend,
    dt: dt * substeps,
    qposSeq,
    qvelSeq,
    ctrlSeq,
  });
  throwIfAborted(options.signal);

  // Multi-corner MuJoCo STL verification
  const cornerDefs = [
    {
      id: "nominal",
      label: enableFault ? "+50% Payload + Command Drift Fault" : "Nominal",
      rand: enableFault ? { massScale: 1.5, dampingScale: 0.75 } : undefined,
      delay: enableFault ? 0.04 : 0.0,
    },
    {
      id: "heavy_payload",
      label: enableFault ? "+50% Payload + Command Drift Fault" : "+15% Payload",
      rand: { massScale: enableFault ? 1.5 : 1.15 },
      delay: enableFault ? 0.04 : 0.01,
    },
    {
      id: "high_friction_delay",
      label: enableFault ? "High Friction + 20ms Delay + Drift Fault" : "High Friction + 20ms Delay",
      rand: { dampingScale: 1.2, frictionScale: 1.25 },
      delay: 0.02,
    },
  ];

  const corners: Arm6DofCornerSummary[] = [];
  const stlFormula: STLFormula = {
    type: "always",
    interval: [0, durationSec],
    formula: {
      type: "predicate",
      name: "KeepOutClearance",
      variable: "clearance",
      operator: ">=",
      threshold: minClearanceThresholdM,
    },
  };

  let worstStlResult: STLEvaluationResult | null = null;
  let worstCornerClearance = Number.POSITIVE_INFINITY;
  let worstPeakTorque = computeRolloutPeakTorqueAllJoints(nominalRollout);
  const nominalClearanceEntries: DynamicClearanceVectorEntry[] = [];

  for (const c of cornerDefs) {
    throwIfAborted(options.signal);
    const r =
      c.id === "nominal"
        ? nominalRollout
        : await runMujocoRollout({
            mjcfXml,
            spaceAnchor,
            backend: options.backend,
            durationSec,
            dt,
            substeps,
            randomization: c.rand,
            controller: makeCtrl(c.delay, enableFault),
          });

    const clrTrace: number[] = [];
    let minClr = Number.POSITIVE_INFINITY;
    let lastDist = 1.0;
    for (let i = 0; i < r.y.length; i++) {
      const row = r.y[i]!;
      const q = qCols.map((idx) => (idx >= 0 ? (row[idx] ?? 0) : 0));
      const fk = computeArm6DofFkAndJacobian(q);
      const det = computeArm6DofCapsuleClearanceDetail(fk.points, keepOutMin, keepOutMax, parsedOverrides.capsules);
      const clr = det.clearance;
      clrTrace.push(clr);
      minClr = Math.min(minClr, clr);
      lastDist = Math.hypot(fk.eePos[0] - goalPos[0]!, fk.eePos[1] - goalPos[1]!, fk.eePos[2] - goalPos[2]!);

      if (c.id === "nominal") {
        const ti = r.t[i] ?? i * dt * substeps;
        nominalClearanceEntries.push({
          id: `keepout_obstacle@${ti.toFixed(3)}`,
          time: ti,
          partA: det.partA,
          partB: "keepout_obstacle",
          pointA: [det.pointA[0], det.pointA[2], -det.pointA[1]],
          pointB: [det.pointB[0], det.pointB[2], -det.pointB[1]],
          distance: Number(clr.toFixed(4)),
          unit: "m",
          requiredClearance: minClearanceThresholdM,
          isViolation: clr < minClearanceThresholdM,
        });
      }
    }

    const stl = STLEvaluator.evaluate(stlFormula, r.t, { clearance: clrTrace });
    if (!worstStlResult || stl.robustness < worstStlResult.robustness) {
      worstStlResult = stl;
    }
    const cornerPeakTorque = computeRolloutPeakTorqueAllJoints(r);
    worstCornerClearance = Math.min(worstCornerClearance, minClr);
    worstPeakTorque = Math.max(worstPeakTorque, cornerPeakTorque);

    corners.push({
      id: c.id,
      label: c.label,
      stlRobustness: Number(stl.robustness.toFixed(4)),
      isSafe: stl.isSatisfied,
      minClearanceM: Number(minClr.toFixed(4)),
      finalGoalDistM: Number(lastDist.toFixed(4)),
      peakTorqueNm: Number(cornerPeakTorque.toFixed(2)),
      rollout: r,
    });
  }

  // Empirical second-order Taylor/Lagrange remainder scaled quadratically to the CROWN tube radius
  const curvatureByStep = new Array<number>(Math.max(0, lin.A.length)).fill(0.05);
  for (let k = 0; k + 1 < qposSeq.length && k < lin.A.length; k++) {
    const Ak = lin.A[k]!;
    const Bk = lin.B[k]!;
    let maxCurv = 0.05;
    for (const c of corners) {
      if (c.id === "nominal" || k + 1 >= c.rollout.y.length) continue;
      const rowK = c.rollout.y[k]!;
      const rowNext = c.rollout.y[k + 1]!;
      const dxK = [
        ...qCols.map((idx, ji) => (idx >= 0 ? (rowK[idx] ?? 0) : 0) - qposSeq[k]![ji]!),
        ...qdCols.map((idx, ji) => (idx >= 0 ? (rowK[idx] ?? 0) : 0) - qvelSeq[k]![ji]!),
      ];
      const duK = tauCols.map((idx, ji) => (idx >= 0 ? (rowK[idx] ?? 0) : 0) - ctrlSeq[k]![ji]!);
      const dxNext = [
        ...qCols.map((idx, ji) => (idx >= 0 ? (rowNext[idx] ?? 0) : 0) - qposSeq[k + 1]![ji]!),
        ...qdCols.map((idx, ji) => (idx >= 0 ? (rowNext[idx] ?? 0) : 0) - qvelSeq[k + 1]![ji]!),
      ];
      let normSq = 0;
      for (const v of dxK) normSq += v * v;
      for (const u of duK) normSq += u * u;
      if (normSq < 1e-8) continue;
      for (let i = 0; i < 6; i++) {
        let pred = 0;
        for (let j = 0; j < 12; j++) pred += (Ak[i]?.[j] ?? 0) * dxK[j]!;
        for (let p = 0; p < 6; p++) pred += (Bk[i]?.[p] ?? 0) * duK[p]!;
        const err = Math.abs(dxNext[i]! - pred);
        const curv = err / Math.max(1e-3, normSq);
        if (Number.isFinite(curv) && curv > maxCurv) maxCurv = Math.min(2.5, curv);
      }
    }
    curvatureByStep[k] = maxCurv;
  }

  // Run CROWN linear relaxation check at midpoint + closed-loop LTV zonotope CROWN propagation
  const midIdx = Math.floor(qposSeq.length / 2);
  const foldedMid = fold12dPolicyLayers(options.reluLayers, qposSeq[midIdx] ?? [0, 0, 0, 0, 0, 0], goalPos);
  const initialBox: Interval[] = Array.from({ length: 12 }, (_, i) =>
    i < 6 ? new Interval(-0.002, 0.002) : new Interval(-0.004, 0.004),
  );
  const safeStateBounds = Array.from({ length: 6 }, (_, i) => ({
    stateIndex: i,
    min: uMin[i]!,
    max: uMax[i]!,
  }));
  const crownLtiCheck = verifyClosedLoopNnSystem({
    Ad: lin.A[midIdx] ?? Array.from({ length: 12 }, (_, r) => Array.from({ length: 12 }, (__, c) => (r === c ? 1 : 0))),
    Bd: lin.B[midIdx] ?? Array.from({ length: 12 }, () => new Array<number>(6).fill(0)),
    controllerLayers: foldedMid,
    initialBox,
    horizonSteps: Math.min(20, lin.A.length),
    safeStateBounds,
  });

  // Initialize 12 x 12 zonotope generator matrix G_0 from initialBox
  let G: number[][] = Array.from({ length: 12 }, (_, r) =>
    Array.from({ length: 12 }, (__, c) => (r === c ? (initialBox[r]!.hi - initialBox[r]!.lo) * 0.5 : 0)),
  );
  const flowpipe: ReachabilityTubeSegment[] = [];
  let crownWorstClearanceM = Number.POSITIVE_INFINITY;
  let crownLinearizationRemainderM = 0;
  let crownMaxTubeRadiusM = 0;
  let crownCertifiedSafe = true;
  let crownOverflow = false;

  for (let k = 0; k < qposSeq.length; k++) {
    const qNom = qposSeq[k]!;
    const qdNom = qvelSeq[k]!;
    const fk = computeArm6DofFkAndJacobian(qNom);
    const numGen = G[0]?.length ?? 0;
    const stateRad = new Array<number>(12).fill(0);
    for (let i = 0; i < 12; i++) {
      let s = 0;
      for (let m = 0; m < numGen; m++) s += Math.abs(G[i]?.[m] ?? 0);
      if (!Number.isFinite(s) || s > 2.0) {
        crownOverflow = true;
        crownCertifiedSafe = false;
      }
      stateRad[i] = s;
    }
    if (crownOverflow) break;

    // Exact affine projection of joint zonotope generators through 3x6 EE Jacobian
    let rMx = 0.0035;
    let rMy = 0.0035;
    let rMz = 0.0035;
    for (let m = 0; m < numGen; m++) {
      let gx = 0;
      let gy = 0;
      let gz = 0;
      for (let j = 0; j < 6; j++) {
        const gjm = G[j]?.[m] ?? 0;
        gx += fk.J[0]![j]! * gjm;
        gy += fk.J[1]![j]! * gjm;
        gz += fk.J[2]![j]! * gjm;
      }
      rMx += Math.abs(gx);
      rMy += Math.abs(gy);
      rMz += Math.abs(gz);
    }

    let radNormSq = 0;
    for (let j = 0; j < 6; j++) radNormSq += stateRad[j]! * stateRad[j]!;
    const stepRemRad = Math.max(
      2e-6,
      (curvatureByStep[Math.min(k, Math.max(0, curvatureByStep.length - 1))] ?? 0.05) * radNormSq * 1.25,
    );
    let remCartK = 0;
    for (let j = 0; j < 6; j++) {
      remCartK += Math.hypot(fk.J[0]![j]!, fk.J[1]![j]!, fk.J[2]![j]!) * stepRemRad;
    }

    const maxCartRad = Math.max(rMx, rMy, rMz);
    if (!Number.isFinite(maxCartRad) || !Number.isFinite(remCartK) || maxCartRad > 2.0 || remCartK > 2.0) {
      crownOverflow = true;
      crownCertifiedSafe = false;
      break;
    }

    crownLinearizationRemainderM = Math.max(crownLinearizationRemainderM, remCartK);
    crownMaxTubeRadiusM = Math.max(crownMaxTubeRadiusM, maxCartRad);

    // Check all 5 link capsules using exact link-point Jacobians
    const detNom = computeArm6DofCapsuleClearanceDetail(fk.points, keepOutMin, keepOutMax, parsedOverrides.capsules);
    const epsJac = 1e-4;
    const fkPertJac = Array.from({ length: 6 }, (_, j) => {
      const qp = [...qNom];
      qp[j] = qp[j]! + epsJac;
      return computeArm6DofFkAndJacobian(qp);
    });

    let worstTubeClr = Number.POSITIVE_INFINITY;
    for (let li = 0; li < detNom.links.length; li++) {
      const lk = detNom.links[li]!;
      const startIdx = li + 1;
      const endIdx = li + 2;
      const p0x = (1 - lk.tSeg) * lk.segStart[0] + lk.tSeg * lk.segEnd[0];
      const p0y = (1 - lk.tSeg) * lk.segStart[1] + lk.tSeg * lk.segEnd[1];
      const p0z = (1 - lk.tSeg) * lk.segStart[2] + lk.tSeg * lk.segEnd[2];

      const jPtX = new Array<number>(6).fill(0);
      const jPtY = new Array<number>(6).fill(0);
      const jPtZ = new Array<number>(6).fill(0);
      let remPt = 0;
      for (let j = 0; j < 6; j++) {
        const ps = fkPertJac[j]!.points[startIdx]!;
        const pe = fkPertJac[j]!.points[endIdx]!;
        jPtX[j] = ((1 - lk.tSeg) * ps[0] + lk.tSeg * pe[0] - p0x) / epsJac;
        jPtY[j] = ((1 - lk.tSeg) * ps[1] + lk.tSeg * pe[1] - p0y) / epsJac;
        jPtZ[j] = ((1 - lk.tSeg) * ps[2] + lk.tSeg * pe[2] - p0z) / epsJac;
        remPt += Math.hypot(jPtX[j]!, jPtY[j]!, jPtZ[j]!) * stepRemRad;
      }

      let ptRad = 0.0025;
      for (let m = 0; m < numGen; m++) {
        let gx = 0;
        let gy = 0;
        let gz = 0;
        for (let j = 0; j < 6; j++) {
          const gjm = G[j]?.[m] ?? 0;
          gx += jPtX[j]! * gjm;
          gy += jPtY[j]! * gjm;
          gz += jPtZ[j]! * gjm;
        }
        ptRad += Math.abs(lk.normal[0] * gx + lk.normal[1] * gy + lk.normal[2] * gz);
      }
      worstTubeClr = Math.min(worstTubeClr, lk.clearance - ptRad - remPt);
    }

    crownWorstClearanceM = Math.min(crownWorstClearanceM, worstTubeClr);
    const margin = worstTubeClr - minClearanceThresholdM;
    if (margin < 0) {
      crownCertifiedSafe = false;
    }

    flowpipe.push({
      time: nominalRollout.t[k] ?? k * dt * substeps,
      center: [fk.eePos[0], fk.eePos[2], -fk.eePos[1]],
      radii: [rMx, rMz, rMy],
      robustness: Number(margin.toFixed(4)),
    });

    if (k < lin.A.length) {
      const xNom = [...qNom, ...qdNom];
      const xBoxAbs = xNom.map((xv, idx) => new Interval(xv - stateRad[idx]!, xv + stateRad[idx]!));
      const folded = fold12dPolicyLayers(options.reluLayers, qNom, goalPos);
      const crown = crownBoundNetwork(folded, xBoxAbs);
      const Ak = lin.A[k]!;
      const Bk = lin.B[k]!;

      // Closed-loop LTV matrix A_cl = A_k + B_k * K_crown, accounting for actuator saturation clamp
      const isSaturated = Array.from({ length: 6 }, (_, p) => {
        const boxP = crown.outputBox[p];
        return Boolean(boxP && (boxP.lo >= uMax[p]! || boxP.hi <= uMin[p]!));
      });
      const Kk: number[][] = Array.from({ length: 6 }, (_, p) =>
        isSaturated[p]
          ? new Array<number>(12).fill(0)
          : Array.from({ length: 12 }, (__, j) => 0.5 * ((crown.lowerA[p]?.[j] ?? 0) + (crown.upperA[p]?.[j] ?? 0))),
      );
      const Acl: number[][] = Array.from({ length: 12 }, (_, r) =>
        Array.from({ length: 12 }, (__, c) => {
          let v = Ak[r]?.[c] ?? (r === c ? 1 : 0);
          for (let p = 0; p < 6; p++) {
            v += (Bk[r]?.[p] ?? 0) * Kk[p]![c]!;
          }
          return v;
        }),
      );

      // ReLU triangle-relaxation control slack over xBoxAbs
      const uSlack = new Array<number>(6).fill(0);
      for (let p = 0; p < 6; p++) {
        if (isSaturated[p]) continue;
        let loAtNom = crown.lowerB[p] ?? 0;
        let hiAtNom = crown.upperB[p] ?? 0;
        let slopeDiff = 0;
        for (let j = 0; j < 12; j++) {
          const la = crown.lowerA[p]?.[j] ?? 0;
          const ua = crown.upperA[p]?.[j] ?? 0;
          loAtNom += la * xNom[j]!;
          hiAtNom += ua * xNom[j]!;
          slopeDiff += Math.abs(ua - la) * stateRad[j]!;
        }
        uSlack[p] = Math.max(0, 0.5 * (hiAtNom - loAtNom) + 0.5 * slopeDiff);
      }

      const nextG: number[][] = Array.from({ length: 12 }, () => []);
      for (let m = 0; m < numGen; m++) {
        for (let r = 0; r < 12; r++) {
          let acc = 0;
          for (let c = 0; c < 12; c++) acc += Acl[r]![c]! * (G[c]?.[m] ?? 0);
          nextG[r]!.push(acc);
        }
      }
      for (let p = 0; p < 6; p++) {
        if (uSlack[p]! > 1e-9) {
          for (let r = 0; r < 12; r++) {
            nextG[r]!.push((Bk[r]?.[p] ?? 0) * uSlack[p]!);
          }
        }
      }
      for (let diagIdx = 0; diagIdx < 12; diagIdx++) {
        const rem = diagIdx < 6 ? stepRemRad : stepRemRad * 2;
        for (let r = 0; r < 12; r++) {
          nextG[r]!.push(r === diagIdx ? rem : 0);
        }
      }
      G = reduceZonotopeGenerators12d(nextG, 24);
    }
  }

  if (!Number.isFinite(crownWorstClearanceM)) {
    crownWorstClearanceM = worstCornerClearance;
  }

  const finalStl = worstStlResult ?? STLEvaluator.evaluate(stlFormula, nominalRollout.t, { clearance: [0.1] });
  const modelicaTelemetry = evaluateModelicaActuatorThermal(
    nominalRollout,
    options.reluLayers,
    parsedOverrides.thermalParams,
  );
  const peakTorqueAllCornersNm = Math.max(worstPeakTorque, modelicaTelemetry.peakTorqueNm);

  // Build expanded safety-margin barrier shell [keepOutMin - thr, keepOutMax + thr] so it never Z-fights keepout_obstacle
  const expandedMin: [number, number, number] = [
    keepOutMin[0]! - minClearanceThresholdM,
    keepOutMin[1]! - minClearanceThresholdM,
    keepOutMin[2]! - minClearanceThresholdM,
  ];
  const expandedMax: [number, number, number] = [
    keepOutMax[0]! + minClearanceThresholdM,
    keepOutMax[1]! + minClearanceThresholdM,
    keepOutMax[2]! + minClearanceThresholdM,
  ];
  const shellGeom = buildObstacleShellVertices(expandedMin, expandedMax);

  const allScenariosPassed =
    finalStl.isSatisfied &&
    peakTorqueAllCornersNm <= maxTorqueThresholdNm &&
    modelicaTelemetry.peakTempC <= maxTempThresholdC;
  const isCertifiedSafe = allScenariosPassed && crownCertifiedSafe;
  const verdictLabel = allScenariosPassed ? `Passed ${corners.length} stress scenarios` : "Scenario violation";

  const crownVerdict: VerificationVerdict = {
    kind: "unknown",
    reason: crownCertifiedSafe ? "not-rigorous" : "inconclusive-enclosure",
    rigor: "heuristic",
    detail: crownOverflow
      ? `Estimated linearized CROWN reach tube (heuristic, empirical remainder ±${crownLinearizationRemainderM.toFixed(4)} m) exceeded sound enclosure bounds.`
      : crownCertifiedSafe
        ? `Estimated linearized CROWN reach tube (heuristic, empirical remainder ±${crownLinearizationRemainderM.toFixed(4)} m) maintained clearance ${crownWorstClearanceM.toFixed(3)} m across ${lin.A.length} linearized steps.`
        : `Estimated linearized CROWN reach tube (heuristic, empirical remainder ±${crownLinearizationRemainderM.toFixed(4)} m) reached clearance ${crownWorstClearanceM.toFixed(3)} m (< ${minClearanceThresholdM.toFixed(2)} m threshold).`,
  };

  // Use the unified capsule clearance metric in clearanceHistory3D
  const clearanceHistory3D: DynamicClearanceVectorEntry[] = nominalClearanceEntries;

  const counterexamples: CounterexampleWitnessState[] = [];
  const firstViol = clearanceHistory3D.find((c) => c.isViolation);
  if (firstViol) {
    counterexamples.push({
      time: firstViol.time,
      contractId: "KeepOutClearanceReq",
      metricName: "keepout_clearance_m",
      threshold: minClearanceThresholdM,
      actualValue: firstViol.distance,
      operator: ">=",
      witnessVector: firstViol.pointB,
      focusPoint: firstViol.pointA,
    });
  }

  const flowpipesMap: Record<string, ReachabilityTubeSegment[]> = {};
  if (flowpipe.length > 0) {
    flowpipesMap["ee_reachability"] = flowpipe;
  }
  if (unshieldedFaultRollout) {
    // Show counterfactual unshielded fault trajectory in amber/red so user clearly sees CBF Shield deflecting the path
    const unshieldedPipe: ReachabilityTubeSegment[] = [];
    for (let k = 0; k < unshieldedFaultRollout.y.length; k++) {
      const row = unshieldedFaultRollout.y[k]!;
      const q = qCols.map((idx) => (idx >= 0 ? (row[idx] ?? 0) : 0));
      const fk = computeArm6DofFkAndJacobian(q);
      const clr = computeArm6DofCapsuleClearance(fk.points, keepOutMin, keepOutMax, parsedOverrides.capsules);
      unshieldedPipe.push({
        time: unshieldedFaultRollout.t[k] ?? k * dt * substeps,
        center: [fk.eePos[0], fk.eePos[2], -fk.eePos[1]],
        radii: [0.008, 0.008, 0.008],
        robustness: Number((clr - minClearanceThresholdM).toFixed(4)),
      });
    }
    if (unshieldedPipe.length > 1) {
      flowpipesMap["unshielded_fault_path"] = unshieldedPipe;
    }
  }

  const overlay: Verification3DOverlayPayload = {
    version: 1,
    isCertifiedSafe,
    verdict: !allScenariosPassed ? "violated" : crownCertifiedSafe ? "passed" : "unknown",
    summary: `${verdictLabel}: STL ρ = ${finalStl.robustness >= 0 ? "+" : ""}${finalStl.robustness.toFixed(3)} m, est. CROWN min clr = ${crownWorstClearanceM.toFixed(3)} m`,
    worstMargin: Number(finalStl.robustness.toFixed(4)),
    worstCaseTime: firstViol?.time,
    flowpipes: Object.keys(flowpipesMap).length > 0 ? flowpipesMap : undefined,
    clearanceHistory: clearanceHistory3D.length > 0 ? clearanceHistory3D : undefined,
    counterexamples: counterexamples.length > 0 ? counterexamples : undefined,
    barrierShells: [
      {
        id: "keepout_safety_margin",
        label: enableCbfShield
          ? `CBF Active Barrier Envelope (≥ ${minClearanceThresholdM.toFixed(2)} m)`
          : `Keep-Out Margin Envelope (≥ ${minClearanceThresholdM.toFixed(2)} m)`,
        vertices: shellGeom.vertices,
        indices: shellGeom.indices,
        normals: shellGeom.normals,
        color: enableCbfShield ? "#10b981" : isCertifiedSafe ? "#38bdf8" : "#ef4444",
        opacity: enableCbfShield ? 0.16 : 0.09,
      },
    ],
    spatialPins: [
      {
        id: "pin-goal",
        position: [goalPos[0]!, goalPos[2]!, -goalPos[1]!],
        label: "Target Goal",
        severity: "info",
      },
    ],
  };

  return {
    allScenariosPassed,
    verdictLabel,
    isCertifiedSafe,
    crownCertifiedSafe,
    crownVerdict,
    crownSummary: crownVerdict.detail ?? crownLtiCheck.summary,
    crownWorstClearanceM: Number(crownWorstClearanceM.toFixed(4)),
    crownLinearizationRemainderM: Number(crownLinearizationRemainderM.toFixed(4)),
    crownMaxTubeRadiusM: Number(crownMaxTubeRadiusM.toFixed(4)),
    stlRobustness: Number(finalStl.robustness.toFixed(4)),
    stlSatisfied: finalStl.isSatisfied,
    stlResult: finalStl,
    cbfShieldActive: enableCbfShield,
    cbfInterventions,
    cbfInfeasibleSteps,
    faultInjected: enableFault,
    nominalRollout,
    corners,
    overlay,
    modelicaTelemetry,
    requirements: {
      keepOutClearance: {
        passed: finalStl.isSatisfied,
        valueM: Number(worstCornerClearance.toFixed(4)),
        thresholdM: minClearanceThresholdM,
      },
      jointTorque: {
        passed: peakTorqueAllCornersNm <= maxTorqueThresholdNm,
        valueNm: Number(peakTorqueAllCornersNm.toFixed(2)),
        thresholdNm: maxTorqueThresholdNm,
      },
      windingThermal: {
        passed: modelicaTelemetry.peakTempC <= maxTempThresholdC,
        valueC: Number(modelicaTelemetry.peakTempC.toFixed(2)),
        thresholdC: maxTempThresholdC,
      },
    },
    linearizationBackend: lin.backendUsed,
    linearizedStepCount: lin.A.length,
  };
}
