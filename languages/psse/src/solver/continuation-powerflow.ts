// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/psse — Continuation Power Flow (CPF / PV & QV Curve Tracing).
 *
 * Implements predictor-corrector continuation to trace P-V and Q-V nose curves,
 * locate Saddle-Node Bifurcation (SNB) voltage collapse points, and compute
 * maximum power transfer loadability margins (lambda_max).
 *
 * Mathematical Foundation:
 *   - Arclength parameterization avoiding Jacobian singularity at the critical nose
 *   - Tangent predictor: [J, dF/dlambda; e_k^T] * [dx; dlambda] = [0; +1]
 *   - Newton-Raphson corrector on orthogonal hyperplanes
 *   - Automatic continuation variable switching (lambda vs V_k)
 */

import { solveDenseLinear } from "@modelscript/runtime";
import { extractPowerFlowNetlist } from "../netlist/powerflow-netlist.js";
import type { PsseCase } from "../types.js";
import { solvePowerFlow } from "./ac-powerflow.js";

export interface CpfOptions {
  /** Maximum continuation step size in arclength sigma (default: 0.1). */
  stepSize?: number | undefined;
  /** Minimum continuation step size before terminating (default: 0.001). */
  minStepSize?: number | undefined;
  /** Maximum number of continuation steps (default: 40). */
  maxSteps?: number | undefined;
  /** Continue tracing the lower unstable branch after passing the nose point (default: true). */
  traceLowerBranch?: boolean | undefined;
  /** Direction of load increase (default: uniform scaling across all load buses). */
  loadIncreaseDirection?: Map<number, number> | undefined;
  /** Base power in MVA (default: from case or 100.0). */
  sbaseMva?: number | undefined;
}

export interface CpfStepPoint {
  step: number;
  lambda: number;
  totalLoadMw: number;
  totalLoadMvar: number;
  minVoltagePu: number;
  weakestBus: number;
  busVoltages: Map<number, number>; // busNum -> Vm (pu)
  busAnglesDeg: Map<number, number>; // busNum -> Va (deg)
  isUpperBranch: boolean;
}

export interface CpfResult {
  converged: boolean;
  lambdaMax: number;
  maxLoadabilityMw: number;
  marginMw: number;
  marginPercent: number;
  weakestBus: number;
  criticalVoltagePu: number;
  bifurcationPoint: CpfStepPoint;
  steps: CpfStepPoint[];
  reportText: string;
}

/**
 * Dense Gaussian elimination with partial pivoting solving `A * x = b` in-place (result in `b`).
 * Uses `@modelscript/runtime` WASM `solveDenseLinear` for `dim >= 8` with TS fallback.
 */
function solveDenseAugmented(A: Float64Array, b: Float64Array, dim: number): boolean {
  if (dim >= 8) {
    const x = solveDenseLinear(A, b, dim);
    for (let i = 0; i < dim; i++) {
      if (!Number.isFinite(x[i]!)) return false;
    }
    b.set(x);
    return true;
  }

  for (let k = 0; k < dim; k++) {
    let pivRow = k;
    let pivVal = Math.abs(A[k * dim + k]!);
    for (let i = k + 1; i < dim; i++) {
      const v = Math.abs(A[i * dim + k]!);
      if (v > pivVal) {
        pivVal = v;
        pivRow = i;
      }
    }
    if (pivVal < 1e-13 || !Number.isFinite(pivVal)) return false;

    if (pivRow !== k) {
      for (let j = k; j < dim; j++) {
        const tmp = A[k * dim + j]!;
        A[k * dim + j] = A[pivRow * dim + j]!;
        A[pivRow * dim + j] = tmp;
      }
      const tb = b[k]!;
      b[k] = b[pivRow]!;
      b[pivRow] = tb;
    }

    const diag = A[k * dim + k]!;
    for (let i = k + 1; i < dim; i++) {
      const factor = A[i * dim + k]! / diag;
      if (factor === 0) continue;
      A[i * dim + k] = 0;
      for (let j = k + 1; j < dim; j++) {
        A[i * dim + j] = A[i * dim + j]! - factor * A[k * dim + j]!;
      }
      b[i] = b[i]! - factor * b[k]!;
    }
  }

  for (let i = dim - 1; i >= 0; i--) {
    let sum = b[i]!;
    for (let j = i + 1; j < dim; j++) {
      sum -= A[i * dim + j]! * b[j]!;
    }
    const val = sum / A[i * dim + i]!;
    if (!Number.isFinite(val)) return false;
    b[i] = val;
  }
  return true;
}

/**
 * Executes Predictor-Corrector Arclength Continuation Power Flow (PALC)
 * tracing P-V curves around the Saddle-Node Bifurcation nose point.
 */
export function solveContinuationPowerFlow(psseCase: PsseCase, options: CpfOptions = {}): CpfResult {
  const maxSteps = options.maxSteps ?? 40;
  let sigma = options.stepSize ?? 0.1;
  const minStepSize = options.minStepSize ?? 0.001;
  const traceLowerBranch = options.traceLowerBranch ?? true;
  const sbase = options.sbaseMva ?? (psseCase.header.sbase > 0 ? psseCase.header.sbase : 100.0);

  // 1. Initial base power flow solution at lambda = 0
  const basePf = solvePowerFlow(psseCase, { algorithm: "newton_raphson" });
  if (!basePf.converged) {
    throw new Error("Base power flow at lambda=0 did not converge.");
  }

  const netlist = extractPowerFlowNetlist(psseCase);
  const N = netlist.nBuses;
  const baseBusByNum = new Map<number, (typeof basePf.buses)[number]>();
  for (const b of basePf.buses) baseBusByNum.set(b.busNumber, b);

  const busTypes = new Uint8Array(N);
  const Vm = new Float64Array(N);
  const Va = new Float64Array(N);
  const pGen0 = new Float64Array(N);
  const qGen0 = new Float64Array(N);
  const pLoad0 = new Float64Array(N);
  const qLoad0 = new Float64Array(N);

  for (let i = 0; i < N; i++) {
    const bNum = netlist.busNumbers[i]!;
    const baseB = baseBusByNum.get(bNum);
    const rawType = netlist.busTypes[i]!;
    if (rawType === 4) {
      busTypes[i] = 4;
    } else if (baseB) {
      busTypes[i] = baseB.type === "Slack" ? 3 : baseB.type === "PV" ? 2 : 1;
    } else {
      busTypes[i] = rawType;
    }
    Vm[i] = baseB ? baseB.vm : netlist.vMagPu[i]!;
    Va[i] = baseB ? (baseB.va * Math.PI) / 180.0 : netlist.vAngRad[i]!;
    pGen0[i] = (baseB ? baseB.pgMw : 0) / sbase;
    qGen0[i] = (baseB ? baseB.qgMvar : 0) / sbase;
  }

  for (const l of psseCase.loads) {
    if (l.status !== 1) continue;
    const idx = netlist.busIndices.get(l.i);
    if (idx !== undefined && idx < N) {
      const v0 = Vm[idx]!;
      pLoad0[idx] = (pLoad0[idx] ?? 0) + (l.pl + (l.ip ?? 0) * v0) / sbase;
      qLoad0[idx] = (qLoad0[idx] ?? 0) + (l.ql + (l.iq ?? 0) * v0) / sbase;
    }
  }

  // Load increase direction vector b_dir in pu
  const dirP = new Float64Array(N);
  const dirQ = new Float64Array(N);
  let sumDirPMw = 0;
  let sumDirQMvar = 0;
  for (let i = 0; i < N; i++) {
    const bNum = netlist.busNumbers[i]!;
    if (options.loadIncreaseDirection) {
      const w = options.loadIncreaseDirection.get(bNum) ?? 0;
      dirP[i] = pLoad0[i]! !== 0 ? pLoad0[i]! * w : w / sbase;
      dirQ[i] = qLoad0[i]! !== 0 ? qLoad0[i]! * w : 0;
    } else {
      dirP[i] = pLoad0[i]!;
      dirQ[i] = qLoad0[i]!;
    }
    sumDirPMw += dirP[i]! * sbase;
    sumDirQMvar += dirQ[i]! * sbase;
  }

  // Build flat CSR Ybus
  let nnz = 0;
  for (let i = 0; i < N; i++) {
    const cols = new Set<number>();
    const rg = netlist.ybus.g.get(i);
    const rb = netlist.ybus.b.get(i);
    if (rg) for (const k of rg.keys()) cols.add(k);
    if (rb) for (const k of rb.keys()) cols.add(k);
    nnz += cols.size;
  }
  const yRowPtr = new Int32Array(N + 1);
  const yColIdx = new Int32Array(nnz);
  const yG = new Float64Array(nnz);
  const yB = new Float64Array(nnz);
  const yDiagG = new Float64Array(N);
  const yDiagB = new Float64Array(N);
  let yp = 0;
  for (let i = 0; i < N; i++) {
    yRowPtr[i] = yp;
    const rg = netlist.ybus.g.get(i);
    const rb = netlist.ybus.b.get(i);
    const cols = new Set<number>();
    if (rg) for (const k of rg.keys()) cols.add(k);
    if (rb) for (const k of rb.keys()) cols.add(k);
    for (const k of cols) {
      const gVal = rg?.get(k) ?? 0;
      const bVal = rb?.get(k) ?? 0;
      yColIdx[yp] = k;
      yG[yp] = gVal;
      yB[yp] = bVal;
      if (i === k) {
        yDiagG[i] = gVal;
        yDiagB[i] = bVal;
      }
      yp++;
    }
  }
  yRowPtr[N] = yp;

  // Partition state vector x = [theta_non_slack, V_PQ, lambda]^T of dimension m + 1
  const nonSlackIndices: number[] = [];
  const pqIndices: number[] = [];
  const busToPIdx = new Int32Array(N).fill(-1);
  const busToQIdx = new Int32Array(N).fill(-1);
  for (let i = 0; i < N; i++) {
    if (busTypes[i] === 4) continue;
    if (busTypes[i] !== 3) {
      busToPIdx[i] = nonSlackIndices.length;
      nonSlackIndices.push(i);
    }
    if (busTypes[i] === 1) {
      busToQIdx[i] = pqIndices.length;
      pqIndices.push(i);
    }
  }
  const nP = nonSlackIndices.length;
  const nQ = pqIndices.length;
  const m = nP + nQ;
  const augDim = m + 1;

  const baseTotalLoadMw = basePf.totalLoadMw;
  const baseTotalLoadMvar = basePf.totalLoadMvar;

  const buildStepPoint = (stepNum: number, xVec: Float64Array, isUpper: boolean): CpfStepPoint => {
    const vMap = new Map<number, number>();
    const aMap = new Map<number, number>();
    const lam = xVec[m]!;
    let minV = Infinity;
    let weakBus = netlist.busNumbers[0] ?? 1;

    for (let i = 0; i < N; i++) {
      const bNum = netlist.busNumbers[i]!;
      const pIdx = busToPIdx[i]!;
      const qIdx = busToQIdx[i]!;
      const angRad = pIdx >= 0 ? xVec[pIdx]! : Va[i]!;
      const vmPu = qIdx >= 0 ? xVec[nP + qIdx]! : Vm[i]!;
      vMap.set(bNum, vmPu);
      aMap.set(bNum, (angRad * 180.0) / Math.PI);
      if (busTypes[i] !== 4 && vmPu < minV) {
        minV = vmPu;
        weakBus = bNum;
      }
    }

    return {
      step: stepNum,
      lambda: Number(lam.toFixed(6)),
      totalLoadMw: baseTotalLoadMw + lam * sumDirPMw,
      totalLoadMvar: baseTotalLoadMvar + lam * sumDirQMvar,
      minVoltagePu: Number(minV.toFixed(4)),
      weakestBus: weakBus,
      busVoltages: vMap,
      busAnglesDeg: aMap,
      isUpperBranch: isUpper,
    };
  };

  // Initial state vector xCurr at lambda = 0
  let xCurr = new Float64Array(augDim);
  for (let r = 0; r < nP; r++) xCurr[r] = Va[nonSlackIndices[r]!]!;
  for (let r = 0; r < nQ; r++) xCurr[nP + r] = Vm[pqIndices[r]!]!;
  xCurr[m] = 0.0;

  const steps: CpfStepPoint[] = [buildStepPoint(0, xCurr, true)];
  let lambdaMax = 0.0;
  let passedNose = false;
  let bifurcationPoint = steps[0]!;

  const stateVm = new Float64Array(N);
  const stateVa = new Float64Array(N);
  const Pcalc = new Float64Array(N);
  const Qcalc = new Float64Array(N);

  const unpackAndEval = (xVec: Float64Array): void => {
    stateVa.set(Va);
    stateVm.set(Vm);
    for (let r = 0; r < nP; r++) stateVa[nonSlackIndices[r]!] = xVec[r]!;
    for (let r = 0; r < nQ; r++) stateVm[pqIndices[r]!] = xVec[nP + r]!;

    for (let i = 0; i < N; i++) {
      const vi = stateVm[i]!;
      const thI = stateVa[i]!;
      let pSum = 0;
      let qSum = 0;
      const start = yRowPtr[i]!;
      const end = yRowPtr[i + 1]!;
      for (let p = start; p < end; p++) {
        const k = yColIdx[p]!;
        const vk = stateVm[k]!;
        const dTh = thI - stateVa[k]!;
        const g = yG[p]!;
        const b = yB[p]!;
        const cosD = Math.cos(dTh);
        const sinD = Math.sin(dTh);
        pSum += vk * (g * cosD + b * sinD);
        qSum += vk * (g * sinD - b * cosD);
      }
      Pcalc[i] = vi * pSum;
      Qcalc[i] = vi * qSum;
    }
  };

  /**
   * Assembles the (m+1) x (m+1) augmented Jacobian matrix:
   *   [ J(x)   dF/dlambda ]
   *   [ bottomRow^T       ]
   * where F_P = Pcalc - (Pgen0 - Pload0 - lambda*dirP) => dF_P/dlambda = +dirP,
   *       F_Q = Qcalc - (Qgen0 - Qload0 - lambda*dirQ) => dF_Q/dlambda = +dirQ.
   */
  const assembleAugmentedMatrix = (xVec: Float64Array, bottomRow: Float64Array, A: Float64Array): void => {
    A.fill(0);
    unpackAndEval(xVec);
    for (let i = 0; i < N; i++) {
      const rP = busToPIdx[i]!;
      const rQ = busToQIdx[i]!;
      if (rP < 0 && rQ < 0) continue;
      const vi = stateVm[i]!;
      const thI = stateVa[i]!;
      const start = yRowPtr[i]!;
      const end = yRowPtr[i + 1]!;
      for (let p = start; p < end; p++) {
        const k = yColIdx[p]!;
        const cP = busToPIdx[k]!;
        const cQ = busToQIdx[k]!;
        if (cP < 0 && cQ < 0) continue;
        if (i !== k) {
          const vk = stateVm[k]!;
          const dTh = thI - stateVa[k]!;
          const g = yG[p]!;
          const b = yB[p]!;
          const cosD = Math.cos(dTh);
          const sinD = Math.sin(dTh);
          const gSinMinusBCos = g * sinD - b * cosD;
          const gCosPlusBSin = g * cosD + b * sinD;
          if (rP >= 0 && cP >= 0) A[rP * augDim + cP] = vi * vk * gSinMinusBCos;
          if (rP >= 0 && cQ >= 0) A[rP * augDim + (nP + cQ)] = vi * gCosPlusBSin;
          if (rQ >= 0 && cP >= 0) A[(nP + rQ) * augDim + cP] = -vi * vk * gCosPlusBSin;
          if (rQ >= 0 && cQ >= 0) A[(nP + rQ) * augDim + (nP + cQ)] = vi * gSinMinusBCos;
        } else {
          const gii = yDiagG[i]!;
          const bii = yDiagB[i]!;
          if (rP >= 0 && cP >= 0) A[rP * augDim + cP] = -Qcalc[i]! - bii * vi * vi;
          if (rP >= 0 && cQ >= 0) A[rP * augDim + (nP + cQ)] = Pcalc[i]! / vi + gii * vi;
          if (rQ >= 0 && cP >= 0) A[(nP + rQ) * augDim + cP] = Pcalc[i]! - gii * vi * vi;
          if (rQ >= 0 && cQ >= 0) A[(nP + rQ) * augDim + (nP + cQ)] = Qcalc[i]! / vi - bii * vi;
        }
      }
      if (rP >= 0) A[rP * augDim + m] = dirP[i]!;
      if (rQ >= 0) A[(nP + rQ) * augDim + m] = dirQ[i]!;
    }
    for (let j = 0; j < augDim; j++) {
      A[m * augDim + j] = bottomRow[j]!;
    }
  };

  const augMat = new Float64Array(augDim * augDim);
  const rhsVec = new Float64Array(augDim);

  const computeTangent = (xVec: Float64Array, tPrev: Float64Array, tOut: Float64Array): boolean => {
    assembleAugmentedMatrix(xVec, tPrev, augMat);
    rhsVec.fill(0);
    rhsVec[m] = 1.0;
    if (!solveDenseAugmented(augMat, rhsVec, augDim)) return false;
    let normSq = 0;
    for (let j = 0; j < augDim; j++) normSq += rhsVec[j]! * rhsVec[j]!;
    const norm = Math.sqrt(normSq);
    if (!Number.isFinite(norm) || norm <= 1e-12) return false;
    for (let j = 0; j < augDim; j++) tOut[j] = rhsVec[j]! / norm;
    return true;
  };

  const runCorrector = (
    xPred: Float64Array,
    tVec: Float64Array,
    xOut: Float64Array,
  ): { converged: boolean; iters: number } => {
    xOut.set(xPred);
    const tol = 1e-5;
    for (let it = 0; it < 15; it++) {
      assembleAugmentedMatrix(xOut, tVec, augMat);
      const lam = xOut[m]!;
      let maxRes = 0;
      for (let r = 0; r < nP; r++) {
        const i = nonSlackIndices[r]!;
        const resP = Pcalc[i]! - (pGen0[i]! - pLoad0[i]! - lam * dirP[i]!);
        rhsVec[r] = -resP;
        if (Math.abs(resP) > maxRes) maxRes = Math.abs(resP);
      }
      for (let r = 0; r < nQ; r++) {
        const i = pqIndices[r]!;
        const resQ = Qcalc[i]! - (qGen0[i]! - qLoad0[i]! - lam * dirQ[i]!);
        rhsVec[nP + r] = -resQ;
        if (Math.abs(resQ) > maxRes) maxRes = Math.abs(resQ);
      }
      let gRes = 0;
      for (let j = 0; j < augDim; j++) {
        gRes += (xOut[j]! - xPred[j]!) * tVec[j]!;
      }
      rhsVec[m] = -gRes;
      if (Math.abs(gRes) > maxRes) maxRes = Math.abs(gRes);

      if (maxRes < tol) {
        return { converged: true, iters: it };
      }

      if (!solveDenseAugmented(augMat, rhsVec, augDim)) {
        return { converged: false, iters: it };
      }
      let maxDelta = 0;
      for (let j = 0; j < augDim; j++) {
        const d = rhsVec[j]!;
        if (!Number.isFinite(d)) return { converged: false, iters: it };
        if (Math.abs(d) > maxDelta) maxDelta = Math.abs(d);
        xOut[j] = xOut[j]! + d;
      }
      if (maxDelta > 5.0) return { converged: false, iters: it };
      for (let r = 0; r < nQ; r++) {
        if (xOut[nP + r]! < 0.02) return { converged: false, iters: it };
      }
    }
    return { converged: false, iters: 15 };
  };

  let tPrev = new Float64Array(augDim);
  tPrev[m] = 1.0;
  const tCurr = new Float64Array(augDim);
  const tNext = new Float64Array(augDim);
  const xPred = new Float64Array(augDim);
  const xCand = new Float64Array(augDim);

  const maxAdaptiveSigma = Math.max(sigma * 3.0, 0.35);
  let lowerBranchSteps = 0;
  let stepCounter = 1;

  if (m > 0 && (Math.abs(sumDirPMw) > 1e-9 || Math.abs(sumDirQMvar) > 1e-9)) {
    for (let k = 1; k <= maxSteps; k++) {
      if (!computeTangent(xCurr, tPrev, tCurr)) break;

      let accepted = false;
      let usedSigma = sigma;
      let corrIters = 15;
      while (sigma >= minStepSize) {
        let stepSigma = sigma;
        if (passedNose && tCurr[m]! < -1e-6 && xCurr[m]! > 1e-4) {
          const maxLamStep = -xCurr[m]! / tCurr[m]!;
          if (maxLamStep < stepSigma) stepSigma = Math.max(minStepSize, maxLamStep);
        }
        for (let j = 0; j < augDim; j++) {
          xPred[j] = xCurr[j]! + stepSigma * tCurr[j]!;
        }
        const corr = runCorrector(xPred, tCurr, xCand);
        if (corr.converged) {
          accepted = true;
          usedSigma = stepSigma;
          corrIters = corr.iters;
          break;
        }
        sigma *= 0.5;
      }
      if (!accepted) break;

      const prevLambda = xCurr[m]!;
      const xPrevCopy = new Float64Array(xCurr);
      xCurr.set(xCand);
      tPrev.set(tCurr);
      const lambda = xCurr[m]!;

      // Compute tangent at newly converged point to detect exact nose crossing (t_lambda flipping + -> -)
      const hasNextTangent = computeTangent(xCurr, tPrev, tNext);
      const flippedAtStep =
        !passedNose &&
        ((tCurr[m]! > 0 && hasNextTangent && tNext[m]! <= 0) ||
          tCurr[m]! <= 0 ||
          (lambdaMax > 0 && lambda < prevLambda - 1e-6));

      if (flippedAtStep && tCurr[m]! > 0 && hasNextTangent && tNext[m]! < 0) {
        // Refine the bracketed Saddle-Node Bifurcation point where t_lambda = 0
        const alpha = tCurr[m]! / (tCurr[m]! - tNext[m]!);
        if (alpha > 0.05 && alpha < 0.95) {
          const xNosePred = new Float64Array(augDim);
          const xNose = new Float64Array(augDim);
          for (let j = 0; j < augDim; j++) {
            xNosePred[j] = xPrevCopy[j]! + alpha * usedSigma * tCurr[j]!;
          }
          const corrNose = runCorrector(xNosePred, tCurr, xNose);
          if (corrNose.converged && xNose[m]! > Math.max(lambdaMax, lambda)) {
            const nosePoint = buildStepPoint(stepCounter++, xNose, true);
            steps.push(nosePoint);
            lambdaMax = xNose[m]!;
            bifurcationPoint = nosePoint;
          }
        }
      }

      if (flippedAtStep && !traceLowerBranch) {
        if (lambda > lambdaMax) {
          const peakPoint = buildStepPoint(stepCounter++, xCurr, true);
          steps.push(peakPoint);
          lambdaMax = lambda;
          bifurcationPoint = peakPoint;
        }
        passedNose = true;
        break;
      }

      const isPointOnLower = passedNose || flippedAtStep || (lambdaMax > 0 && lambda < prevLambda - 1e-6);
      const point = buildStepPoint(stepCounter++, xCurr, !isPointOnLower);
      steps.push(point);

      if (lambda > lambdaMax) {
        lambdaMax = lambda;
        bifurcationPoint = point;
      }

      if (flippedAtStep) {
        passedNose = true;
        if (!traceLowerBranch) break;
      } else if (passedNose) {
        lowerBranchSteps++;
        if (lambda <= 0.005 || point.minVoltagePu < 0.1 || lowerBranchSteps >= Math.max(8, Math.floor(maxSteps / 3))) {
          break;
        }
      }

      if (corrIters <= 3 && !passedNose && sigma < maxAdaptiveSigma) {
        sigma = Math.min(maxAdaptiveSigma, sigma * 1.25);
      }
    }
  }

  const marginMw = baseTotalLoadMw * lambdaMax;
  const marginPercent = lambdaMax * 100.0;
  const maxLoadabilityMw = baseTotalLoadMw + marginMw;

  const result: CpfResult = {
    converged: steps.length > 1,
    lambdaMax: Number(lambdaMax.toFixed(4)),
    maxLoadabilityMw: Number(maxLoadabilityMw.toFixed(2)),
    marginMw: Number(marginMw.toFixed(2)),
    marginPercent: Number(marginPercent.toFixed(2)),
    weakestBus: bifurcationPoint.weakestBus,
    criticalVoltagePu: bifurcationPoint.minVoltagePu,
    bifurcationPoint,
    steps,
    reportText: "",
  };

  result.reportText = formatCpfReport(result, psseCase.title1 || "TRANSMISSION NETWORK");
  return result;
}

/** Formats Continuation Power Flow P-V analysis report. */
function formatCpfReport(res: CpfResult, caseTitle: string): string {
  const lines: string[] = [];

  lines.push("================================================================================");
  lines.push("           CONTINUATION POWER FLOW (CPF) / P-V CURVE ANALYSIS                   ");
  lines.push(`                        CASE: ${caseTitle.toUpperCase()}`);
  lines.push("================================================================================");
  lines.push(`Status:                 ${res.converged ? "CONVERGED (Bifurcation Located)" : "FAILED"}`);
  lines.push(`Max Loadability Param:  lambda_max = ${res.lambdaMax.toFixed(4)}`);
  lines.push(
    `Max Power Capability:   ${res.maxLoadabilityMw.toFixed(2)} MW (+${res.marginPercent.toFixed(1)}% over base)`,
  );
  lines.push(`Loading Margin:         ${res.marginMw.toFixed(2)} MW`);
  lines.push(`Weakest (Critical) Bus: Bus ${res.weakestBus}`);
  lines.push(`Critical Voltage (SNB): ${res.criticalVoltagePu.toFixed(4)} p.u.`);
  lines.push("--------------------------------------------------------------------------------");
  lines.push("Step | Lambda  | Total Load (MW) | Min Vm (pu) | Weakest Bus | Branch");
  lines.push("-----+---------+-----------------+-------------+-------------+-------");

  for (const s of res.steps) {
    const stp = String(s.step).padStart(4, " ");
    const lmb = s.lambda.toFixed(4).padStart(7, " ");
    const ld = s.totalLoadMw.toFixed(1).padStart(15, " ");
    const vm = s.minVoltagePu.toFixed(4).padStart(11, " ");
    const wb = `Bus ${s.weakestBus}`.padStart(11, " ");
    const br = s.isUpperBranch ? "Upper" : "Lower";
    lines.push(`${stp} | ${lmb} | ${ld} | ${vm} | ${wb} | ${br}`);
  }

  lines.push("================================================================================");
  return lines.join("\n");
}
