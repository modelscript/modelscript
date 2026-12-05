// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Small-Signal Stability & Modal Analysis Engine for PSS/E Cases.
 *
 * Linearizes the coupled differential-algebraic equations (DAE) around the
 * converged AC Power Flow equilibrium operating point:
 *   dx/dt = f(x, y)
 *       0 = g(x, y)
 *
 * Eliminates the algebraic network voltages y = [Vr, Vi] to synthesize the
 * reduced electromechanical state matrix:
 *   A_red = f_x - f_y * g_y^-1 * g_x
 *
 * Computes:
 *   - Complete eigenstructure (sigma, omega_d, natural frequency, damping ratio)
 *     using Upper Hessenberg Householder reduction and Francis double-shift QR iteration.
 *   - Oscillation mode classification (Inter-Area, Local Plant, Control/AVR, Monotonic).
 *   - State participation factors p_ki = |w_ki * v_ik| / sum(|w_ji * v_ij|) to identify
 *     dominant participating machines and control loops.
 *   - Standards compliance check (damping ratio zeta >= 5% per NERC/WECC/IEEE guidelines).
 */

import {
  computeAmdOrdering,
  hessenbergQrEigenvalues,
  sparseLuAnalyze,
  sparseLuSolve,
  SparseTripletBuilder,
} from "@modelscript/runtime";
import { type LinearOperator, sparseArnoldiEigensolver } from "@modelscript/simulate";
import { extractPowerFlowNetlist } from "../netlist/powerflow-netlist.js";
import type { PsseCase, PsseDyrCase } from "../types.js";
import { solvePowerFlow } from "./ac-powerflow.js";

export interface SmallSignalOptions {
  /** Damping ratio threshold for critical oscillatory modes (default: 0.05 / 5%). */
  dampingThreshold?: number | undefined;
  /** Custom report or study title. */
  caseTitle?: string | undefined;
  /** Optional parsed PSS/E .dyr dynamic case. */
  dyr?: PsseDyrCase | undefined;
  /** Eigensolver method: 'qr' (dense Francis double-shift) | 'arnoldi' (sparse Krylov Arnoldi) | 'auto'. Default: 'auto'. */
  method?: "qr" | "arnoldi" | "auto" | undefined;
  /** Number of modes to extract when using Arnoldi (default: 20). */
  numModes?: number | undefined;
}

export interface ModalModeResult {
  modeIndex: number;
  real: number;
  imag: number;
  frequencyHz: number;
  dampingRatio: number;
  timeConstantSec: number;
  modeType: "inter_area" | "local_plant" | "control" | "monotonic";
  severity: "stable" | "marginal" | "poorly_damped" | "unstable";
  dominantState: string;
  dominantMachine: string;
  participations: Array<{ state: string; machine: string; factor: number }>;
}

export interface ModalAnalysisResult {
  modes: ModalModeResult[];
  criticalModes: ModalModeResult[];
  summary: {
    totalStates: number;
    totalMachines: number;
    stable: boolean;
    minDampingRatio: number;
    worstModeFreqHz: number;
    poorlyDampedCount: number;
    unstableCount: number;
  };
  reportText: string;
}

/**
 * Computes the eigenvalues of an n x n real matrix A via Upper Hessenberg reduction
 * followed by the Francis double-shift QR algorithm.
 */
export function computeEigenvalues(A: Float64Array, n: number): Array<{ re: number; im: number }> {
  if (n === 0) return [];
  if (n === 1) {
    return [{ re: A[0]!, im: 0 }];
  }
  if (n >= 4) {
    const res = hessenbergQrEigenvalues(A, n);
    if (res.count === n) {
      const out: Array<{ re: number; im: number }> = new Array(n);
      for (let i = 0; i < n; i++) {
        out[i] = { re: res.re[i]!, im: res.im[i]! };
      }
      return out;
    }
  }

  const H = new Float64Array(A);

  // Householder reduction to upper Hessenberg form
  for (let k = 0; k < n - 2; k++) {
    let scale = 0;
    for (let i = k + 1; i < n; i++) scale += Math.abs(H[i * n + k]!);
    if (scale === 0) continue;
    let normSq = 0;
    const v = new Float64Array(n);
    for (let i = k + 1; i < n; i++) {
      v[i] = H[i * n + k]! / scale;
      normSq += v[i]! * v[i]!;
    }
    let g = Math.sqrt(normSq);
    if (v[k + 1]! >= 0) g = -g;
    const beta = normSq - v[k + 1]! * g;
    if (beta <= 0) continue;
    v[k + 1] = v[k + 1]! - g;

    for (let j = k; j < n; j++) {
      let dot = 0;
      for (let i = k + 1; i < n; i++) dot += v[i]! * H[i * n + j]!;
      dot /= beta;
      for (let i = k + 1; i < n; i++) H[i * n + j] = H[i * n + j]! - dot * v[i]!;
    }

    for (let i = 0; i < n; i++) {
      let dot = 0;
      for (let j = k + 1; j < n; j++) dot += H[i * n + j]! * v[j]!;
      dot /= beta;
      for (let j = k + 1; j < n; j++) H[i * n + j] = H[i * n + j]! - dot * v[j]!;
    }
  }

  // Francis double-shift QR iteration with 3x3 Householder bulge chasing
  const poles: Array<{ re: number; im: number }> = [];
  let m = n - 1;
  let iter = 0;
  let stallIter = 0;
  const maxIter = 120 * n;

  while (m >= 0 && iter < maxIter) {
    if (m === 0) {
      poles.push({ re: H[0]!, im: 0 });
      break;
    }

    let l = m;
    while (l > 0) {
      const h_diag = Math.abs(H[(l - 1) * n + (l - 1)]!) + Math.abs(H[l * n + l]!);
      if (Math.abs(H[l * n + (l - 1)]!) <= 1e-12 * (h_diag === 0 ? 1 : h_diag)) {
        H[l * n + (l - 1)] = 0;
        break;
      }
      l--;
    }

    if (l === m) {
      poles.push({ re: H[m * n + m]!, im: 0 });
      m--;
      stallIter = 0;
      continue;
    }

    if (l === m - 1) {
      const a = H[(m - 1) * n + (m - 1)]!;
      const b = H[(m - 1) * n + m]!;
      const c = H[m * n + (m - 1)]!;
      const d = H[m * n + m]!;
      const tr = a + d;
      const det = a * d - b * c;
      const disc = tr * tr - 4 * det;
      if (disc < 0) {
        poles.push({ re: 0.5 * tr, im: 0.5 * Math.sqrt(-disc) });
        poles.push({ re: 0.5 * tr, im: -0.5 * Math.sqrt(-disc) });
      } else {
        const sqrtDisc = Math.sqrt(disc);
        poles.push({ re: 0.5 * (tr + sqrtDisc), im: 0 });
        poles.push({ re: 0.5 * (tr - sqrtDisc), im: 0 });
      }
      m -= 2;
      stallIter = 0;
      continue;
    }

    iter++;
    stallIter++;

    // Implicit double-shift trace (s) and determinant (t) from trailing 2x2 block
    const a = H[(m - 1) * n + (m - 1)]!;
    const b = H[(m - 1) * n + m]!;
    const c = H[m * n + (m - 1)]!;
    const d = H[m * n + m]!;
    let s = a + d;
    let t = a * d - b * c;

    // Ad-hoc Wilkinson exceptional shift every 10 stalled steps to break symmetric cycles
    if (stallIter % 10 === 0) {
      const wScale = Math.abs(c) + (m >= 2 ? Math.abs(H[(m - 1) * n + (m - 2)]!) : 0.0);
      const sd = d + 0.75 * wScale;
      s = 2.0 * sd;
      t = sd * sd + 0.4375 * wScale * wScale;
    }

    let k0 = m - 2;
    let x = 0;
    let y = 0;
    let z = 0;
    while (k0 >= l) {
      const hkk = H[k0 * n + k0]!;
      const hk1k1 = H[(k0 + 1) * n + (k0 + 1)]!;
      const hk1k = H[(k0 + 1) * n + k0]!;
      const hkk1 = H[k0 * n + (k0 + 1)]!;
      const hk2k1 = H[(k0 + 2) * n + (k0 + 1)]!;
      x = hkk * (hkk - s) + t + hkk1 * hk1k;
      y = hk1k * (hkk + hk1k1 - s);
      z = hk1k * hk2k1;
      if (k0 === l) break;
      const hk_1 = H[k0 * n + (k0 - 1)]!;
      const rhsSmall = Math.abs(x) * (Math.abs(H[(k0 - 1) * n + (k0 - 1)]!) + Math.abs(hkk) + Math.abs(hk1k1));
      const lhsSmall = Math.abs(hk_1) * (Math.abs(y) + Math.abs(z));
      if (rhsSmall > 0.0 && lhsSmall <= Number.EPSILON * rhsSmall) break;
      k0--;
    }

    for (let k = k0; k < m; k++) {
      const len3 = k < m - 1;
      const scale = Math.abs(x) + Math.abs(y) + (len3 ? Math.abs(z) : 0.0);
      if (scale > 0.0) {
        const xs = x / scale;
        const ys = y / scale;
        const zs = len3 ? z / scale : 0.0;
        let norm = Math.sqrt(xs * xs + ys * ys + zs * zs);
        if (xs < 0) norm = -norm;
        const v0 = xs + norm;
        const u1 = ys / v0;
        const u2 = len3 ? zs / v0 : 0.0;
        const tau = v0 / norm;

        if (k > k0) {
          H[k * n + (k - 1)] = -scale * norm;
          H[(k + 1) * n + (k - 1)] = 0.0;
          if (len3) H[(k + 2) * n + (k - 1)] = 0.0;
        } else if (k0 > l) {
          // Apply the left Householder reflection (1 - tau) to H[k, k - 1];
          // fill-in at (k+1, k-1) and (k+2, k-1) is <= ulp * ||H|| by the k0 break condition.
          H[k * n + (k - 1)] = H[k * n + (k - 1)]! * (1.0 - tau);
        }

        // Left reflection on columns k .. n - 1 (column k - 1 is already transformed above)
        for (let j = k; j < n; j++) {
          const r0 = H[k * n + j]!;
          const r1 = H[(k + 1) * n + j]!;
          const dot = len3 ? r0 + u1 * r1 + u2 * H[(k + 2) * n + j]! : r0 + u1 * r1;
          const td = tau * dot;
          H[k * n + j] = r0 - td;
          H[(k + 1) * n + j] = r1 - td * u1;
          if (len3) H[(k + 2) * n + j] = H[(k + 2) * n + j]! - td * u2;
        }

        const rowEnd = Math.min(m, k + 3);
        for (let i = 0; i <= rowEnd; i++) {
          const c0 = H[i * n + k]!;
          const c1 = H[i * n + (k + 1)]!;
          const dot = len3 ? c0 + u1 * c1 + u2 * H[i * n + (k + 2)]! : c0 + u1 * c1;
          const td = tau * dot;
          H[i * n + k] = c0 - td;
          H[i * n + (k + 1)] = c1 - td * u1;
          if (len3) H[i * n + (k + 2)] = H[i * n + (k + 2)]! - td * u2;
        }
      } else if (k > k0) {
        H[k * n + (k - 1)] = 0.0;
        H[(k + 1) * n + (k - 1)] = 0.0;
        if (len3) H[(k + 2) * n + (k - 1)] = 0.0;
      }

      if (k + 1 < m) {
        x = H[(k + 1) * n + k]!;
        y = H[(k + 2) * n + k]!;
        z = k + 3 <= m ? H[(k + 3) * n + k]! : 0.0;
      }
    }
  }

  return poles.sort((p1, p2) => p2.re - p1.re || Math.abs(p1.im) - Math.abs(p2.im));
}

/**
 * Executes a full Small-Signal Stability Modal Analysis on a PSS/E base case.
 */
export function analyzeSmallSignalStability(psseCase: PsseCase, options: SmallSignalOptions = {}): ModalAnalysisResult {
  const pf = solvePowerFlow(psseCase);
  const netlist = extractPowerFlowNetlist(psseCase);
  const N = netlist.nBuses;
  const sbase = psseCase.header.sbase > 0 ? psseCase.header.sbase : 100.0;
  const f0 = psseCase.header.basfrq > 0 ? psseCase.header.basfrq : 60.0;
  const omega0 = 2 * Math.PI * f0;
  const dyrCase = options.dyr ?? psseCase.dyr;
  const dampingThreshold = options.dampingThreshold ?? 0.05;
  const caseTitle = options.caseTitle || psseCase.title1 || "PSS/E BASE CASE";

  interface MachineModel {
    label: string;
    busNum: number;
    busIdx: number;
    delta0: number;
    Pm0: number;
    H: number;
    D: number;
    govDroopInv: number;
    tGov: number;
    ka: number;
    ta: number;
    vRef: number;
    efd0: number;
    efdMin: number;
    efdMax: number;
    xd: number;
    xdPrime: number;
    td0Prime: number;
    ygReal: number;
    ygImag: number;
    EprimeMag: number;
    hasExciter: boolean;
  }

  const machines: MachineModel[] = [];
  const onlineGens = psseCase.generators.filter((g) => g.stat !== 0);

  const genCountAtBus = new Map<number, number>();
  for (const g of onlineGens) {
    genCountAtBus.set(g.i, (genCountAtBus.get(g.i) ?? 0) + 1);
  }

  for (const g of onlineGens) {
    const busIdx = netlist.busIndices.get(g.i);
    if (busIdx === undefined) continue;
    const bRes = pf.buses[busIdx];
    const count = genCountAtBus.get(g.i) ?? 1;
    const pgPu = (bRes ? bRes.pgMw : g.pg) / count / sbase;
    const qgPu = (bRes ? bRes.qgMvar : g.qg) / count / sbase;
    const vMag = bRes ? bRes.vm : 1.0;
    const vAng = bRes ? (bRes.va * Math.PI) / 180.0 : 0.0;
    const vr = vMag * Math.cos(vAng);
    const vi = vMag * Math.sin(vAng);

    const vSq = Math.max(1e-6, vMag * vMag);
    const ir = (pgPu * vr + qgPu * vi) / vSq;
    const ii = (pgPu * vi - qgPu * vr) / vSq;

    const cleanId = g.id.trim() || "1";
    const dyrKey = `${g.i}_${cleanId}`;
    const dyrGen = dyrCase?.generatorsByBusId.get(dyrKey) ?? dyrCase?.generatorsByBusId.get(String(g.i));
    const dyrExc = dyrCase?.excitersByBusId.get(dyrKey) ?? dyrCase?.excitersByBusId.get(String(g.i));
    const dyrGov = dyrCase?.governorsByBusId.get(dyrKey) ?? dyrCase?.governorsByBusId.get(String(g.i));

    const mbaseRatio = g.mbase > 0 ? sbase / g.mbase : 1.0;
    const dyrXdp = dyrGen?.namedParams["Xdp"];
    const rawXdp = dyrXdp !== undefined && dyrXdp > 0 ? dyrXdp : g.zx > 0 && g.zx < 1.0 ? g.zx : 0.22;
    const xdPrime = rawXdp * mbaseRatio;
    const dyrXd = dyrGen?.namedParams["Xd"];
    const xd = (dyrXd !== undefined && dyrXd > rawXdp ? dyrXd : rawXdp * 2.4) * mbaseRatio;
    const td0Prime = Math.max(0.5, dyrGen?.namedParams["Td0p"] ?? 6.0);
    const ra = Math.max(0.002, (g.zr > 0 ? g.zr : 0.005) * mbaseRatio);

    const er = vr + ra * ir - xdPrime * ii;
    const ei = vi + ra * ii + xdPrime * ir;
    const EprimeMag = Math.hypot(er, ei);
    const delta0 = Math.atan2(ei, er);

    const id0 = ir * Math.sin(delta0) - ii * Math.cos(delta0);
    const efd0 = EprimeMag + (xd - xdPrime) * id0;

    const zSq = ra * ra + xdPrime * xdPrime;
    const ygReal = ra / zSq;
    const ygImag = -xdPrime / zSq;
    const Pm0 = er * ir + ei * ii;

    const ratingScale = g.mbase > 0 ? g.mbase / sbase : 1.0;
    const dyrH = dyrGen?.namedParams["H"];
    const dyrD = dyrGen?.namedParams["D"];
    const H = (dyrH !== undefined && dyrH > 0 ? dyrH : 3.5) * ratingScale;
    const D = (dyrD !== undefined && dyrD > 0 ? dyrD : 2.0) * ratingScale;

    const dyrR = dyrGov?.namedParams["R"];
    const govDroopInv = dyrR !== undefined && dyrR > 0.005 ? (1.0 / dyrR) * ratingScale : 0.0;
    const tGov = Math.max(0.08, dyrGov?.namedParams["T1"] ?? dyrGov?.namedParams["Tg"] ?? 0.3);

    const hasExciter = Boolean(dyrExc || dyrGen);
    const rawKa = dyrExc?.namedParams["KA"] ?? dyrExc?.namedParams["K"] ?? 40.0;
    const ka = Math.min(500.0, Math.max(1.0, rawKa));
    const ta = Math.max(0.03, dyrExc?.namedParams["TA"] ?? dyrExc?.namedParams["TE"] ?? 0.06);
    const efdMax = Math.max(efd0 + 0.5, dyrExc?.namedParams["VRMAX"] ?? dyrExc?.namedParams["EMAX"] ?? 5.0);
    const efdMin = Math.min(0.0, dyrExc?.namedParams["VRMIN"] ?? dyrExc?.namedParams["EMIN"] ?? -2.0);
    const vRef = vMag + efd0 / ka;

    const label = cleanId === "1" && count === 1 ? `Bus${g.i}` : `Bus${g.i}_${cleanId}`;

    machines.push({
      label,
      busNum: g.i,
      busIdx,
      delta0,
      Pm0,
      H,
      D,
      govDroopInv,
      tGov,
      ka,
      ta,
      vRef,
      efd0,
      efdMin,
      efdMax,
      xd,
      xdPrime,
      td0Prime,
      ygReal,
      ygImag,
      EprimeMag,
      hasExciter,
    });
  }

  const M = machines.length;

  // Assemble sparse augmented 2N x 2N nodal admittance matrix and factorize once via AMD + sparse LU
  const dimNet = 2 * N;
  const builderNet = new SparseTripletBuilder(dimNet, dimNet);
  const machDiagG = new Float64Array(N);
  const machDiagB = new Float64Array(N);
  for (const m of machines) {
    machDiagG[m.busIdx] = machDiagG[m.busIdx]! + m.ygReal;
    machDiagB[m.busIdx] = machDiagB[m.busIdx]! + m.ygImag;
  }
  const diagVisited = new Uint8Array(N);
  for (let i = 0; i < N; i++) {
    const gRow = netlist.ybus.g.get(i);
    const bRow = netlist.ybus.b.get(i);
    const bRes = pf.buses[i];
    const vSq = bRes ? Math.max(0.25, bRes.vm * bRes.vm) : 1.0;
    const extraG = (bRes ? bRes.plMw / sbase / vSq : 0.0) + machDiagG[i]!;
    const extraB = (bRes ? -(bRes.qlMvar / sbase) / vSq : 0.0) + machDiagB[i]!;

    if (gRow) {
      for (const [k, gVal] of gRow) {
        const g = k === i ? gVal + extraG : gVal;
        if (k === i) diagVisited[i] = 1;
        if (g !== 0) {
          builderNet.add(2 * i, 2 * k, g);
          builderNet.add(2 * i + 1, 2 * k + 1, g);
        }
      }
    }
    if (bRow) {
      for (const [k, bVal] of bRow) {
        const b = k === i ? bVal + extraB : bVal;
        if (k === i) diagVisited[i] = 1;
        if (b !== 0) {
          builderNet.add(2 * i, 2 * k + 1, -b);
          builderNet.add(2 * i + 1, 2 * k, b);
        }
      }
    }
    if (!diagVisited[i] && (extraG !== 0 || extraB !== 0)) {
      builderNet.add(2 * i, 2 * i, extraG);
      builderNet.add(2 * i + 1, 2 * i + 1, extraG);
      builderNet.add(2 * i, 2 * i + 1, -extraB);
      builderNet.add(2 * i + 1, 2 * i, extraB);
    }
  }
  const ccsNet = builderNet.toCCS();
  const netLu = sparseLuAnalyze(ccsNet, {
    colPerm: computeAmdOrdering(ccsNet),
    allowPerturbation: true,
  });
  const netRhs = new Float64Array(dimNet);
  const netSol = new Float64Array(dimNet);

  const solveNetwork = (deltas: Float64Array, eqPrimes: Float64Array) => {
    netRhs.fill(0);
    for (let m = 0; m < M; m++) {
      const mach = machines[m]!;
      const er = eqPrimes[m]! * Math.cos(deltas[m]!);
      const ei = eqPrimes[m]! * Math.sin(deltas[m]!);
      const ir = mach.ygReal * er - mach.ygImag * ei;
      const ii = mach.ygReal * ei + mach.ygImag * er;
      netRhs[2 * mach.busIdx] = (netRhs[2 * mach.busIdx] ?? 0) + ir;
      netRhs[2 * mach.busIdx + 1] = (netRhs[2 * mach.busIdx + 1] ?? 0) + ii;
    }

    if (netLu) {
      sparseLuSolve(netLu, netRhs, netSol);
    }

    const vr = new Float64Array(N);
    const vi = new Float64Array(N);
    for (let i = 0; i < N; i++) {
      vr[i] = netSol[2 * i]!;
      vi[i] = netSol[2 * i + 1]!;
    }

    const pe = new Float64Array(M);
    const id = new Float64Array(M);
    const vt = new Float64Array(M);
    for (let m = 0; m < M; m++) {
      const mach = machines[m]!;
      const vrm = vr[mach.busIdx]!;
      const vim = vi[mach.busIdx]!;
      vt[m] = Math.hypot(vrm, vim);
      const er = eqPrimes[m]! * Math.cos(deltas[m]!);
      const ei = eqPrimes[m]! * Math.sin(deltas[m]!);
      const igr = mach.ygReal * (er - vrm) - mach.ygImag * (ei - vim);
      const igi = mach.ygReal * (ei - vim) + mach.ygImag * (er - vrm);
      pe[m] = er * igr + ei * igi;
      id[m] = igr * Math.sin(deltas[m]!) - igi * Math.cos(deltas[m]!);
    }
    return { pe, id, vt };
  };

  const numStatesPerMach = 5;
  const numStates = M * numStatesPerMach;

  const stateNames: string[] = [];
  const stateMachines: string[] = [];
  for (const m of machines) {
    stateNames.push(`delta_${m.label}`, `omega_${m.label}`, `Eqp_${m.label}`, `Efd_${m.label}`, `Pm_${m.label}`);
    stateMachines.push(m.label, m.label, m.label, m.label, m.label);
  }

  const evalDerivs = (x: Float64Array): Float64Array => {
    const d = new Float64Array(M);
    const w = new Float64Array(M);
    const eq = new Float64Array(M);
    const ef = new Float64Array(M);
    const pm = new Float64Array(M);
    for (let m = 0; m < M; m++) {
      d[m] = x[m * 5]!;
      w[m] = x[m * 5 + 1]!;
      eq[m] = x[m * 5 + 2]!;
      ef[m] = x[m * 5 + 3]!;
      pm[m] = x[m * 5 + 4]!;
    }
    const { pe, id, vt } = solveNetwork(d, eq);
    const dxdt = new Float64Array(numStates);
    for (let m = 0; m < M; m++) {
      const mach = machines[m]!;
      const speedDevPu = w[m]! / omega0;
      dxdt[m * 5] = w[m]!;
      dxdt[m * 5 + 1] = (omega0 / (2 * mach.H)) * (pm[m]! - pe[m]! - mach.D * speedDevPu);
      dxdt[m * 5 + 2] = (ef[m]! - eq[m]! - (mach.xd - mach.xdPrime) * id[m]!) / mach.td0Prime;
      dxdt[m * 5 + 3] = (mach.ka * (mach.vRef - vt[m]!) - ef[m]!) / mach.ta;
      dxdt[m * 5 + 4] = (mach.Pm0 - mach.govDroopInv * speedDevPu - pm[m]!) / mach.tGov;
    }
    return dxdt;
  };

  const x0 = new Float64Array(numStates);
  for (let m = 0; m < M; m++) {
    const mach = machines[m]!;
    x0[m * 5] = mach.delta0;
    x0[m * 5 + 1] = 0.0;
    x0[m * 5 + 2] = mach.EprimeMag;
    x0[m * 5 + 3] = mach.efd0;
    x0[m * 5 + 4] = mach.Pm0;
  }

  // Linearize: A_red = df/dx via central difference
  const A_red = new Float64Array(numStates * numStates);
  const eps = 1e-6;
  for (let j = 0; j < numStates; j++) {
    const xp = new Float64Array(x0);
    const xm = new Float64Array(x0);
    xp[j] = (xp[j] ?? 0) + eps;
    xm[j] = (xm[j] ?? 0) - eps;
    const fp = evalDerivs(xp);
    const fm = evalDerivs(xm);
    for (let i = 0; i < numStates; i++) {
      A_red[i * numStates + j] = (fp[i]! - fm[i]!) / (2 * eps);
    }
  }

  // Compute eigenvalues via Francis double-shift QR or Sparse Krylov Arnoldi
  let poles: Array<{ re: number; im: number }>;
  if (options.method === "arnoldi" || (options.method !== "qr" && numStates > 50)) {
    const k = options.numModes ?? Math.min(numStates, 20);
    const op: LinearOperator = {
      dim: numStates,
      apply: (v: Float64Array, out: Float64Array) => {
        for (let i = 0; i < numStates; i++) {
          let sum = 0;
          for (let jj = 0; jj < numStates; jj++) sum += A_red[i * numStates + jj]! * v[jj]!;
          out[i] = sum;
        }
      },
    };
    const arnoldiRes = sparseArnoldiEigensolver(op, {
      k,
      m: Math.min(numStates, Math.max(2 * k, 24)),
      which: "LM",
    });
    poles = arnoldiRes.eigenvalues.map((e: { real: number; imag: number }) => ({ re: e.real, im: e.imag }));
  } else {
    poles = computeEigenvalues(A_red, numStates);
  }

  // Group complex conjugate pairs
  const processedModes: ModalModeResult[] = [];
  const visited = new Set<number>();
  let poorlyDampedCount = 0;
  let unstableCount = 0;
  let minDampingRatio = 1.0;
  let worstModeFreqHz = 0.0;

  for (let i = 0; i < poles.length; i++) {
    if (visited.has(i)) continue;
    const p = poles[i]!;
    visited.add(i);

    // Look for conjugate pair
    const isOscillatory = Math.abs(p.im) > 1e-4;
    if (isOscillatory) {
      for (let j = i + 1; j < poles.length; j++) {
        if (!visited.has(j)) {
          const pj = poles[j]!;
          if (Math.abs(pj.re - p.re) < 1e-4 && Math.abs(pj.im + p.im) < 1e-4) {
            visited.add(j);
            break;
          }
        }
      }
    }

    const wn = Math.hypot(p.re, p.im);
    const freqHz = Math.abs(p.im) / (2 * Math.PI);
    const zeta = wn > 1e-12 ? -p.re / wn : 1.0;
    const tau = Math.abs(p.re) > 1e-12 ? -1.0 / p.re : Infinity;

    if (zeta < minDampingRatio && isOscillatory) {
      minDampingRatio = zeta;
      worstModeFreqHz = freqHz;
    }

    let modeType: ModalModeResult["modeType"] = "monotonic";
    if (isOscillatory) {
      if (freqHz <= 0.8) {
        modeType = "inter_area";
      } else if (freqHz <= 2.0) {
        modeType = "local_plant";
      } else {
        modeType = "control";
      }
    }

    let severity: ModalModeResult["severity"] = "stable";
    if (p.re > 1e-5) {
      severity = "unstable";
      unstableCount++;
    } else if (isOscillatory && zeta < dampingThreshold) {
      severity = "poorly_damped";
      poorlyDampedCount++;
    } else if (isOscillatory && zeta < 0.08) {
      severity = "marginal";
    }

    // Compute participation factors via genuine right (v) and left (w) eigenvectors
    // from complex shifted inverse iteration on (A - (lambda+eps)I) and (A^T - (lambda+eps)I)
    const participations: Array<{ state: string; machine: string; factor: number }> = [];
    let maxFactor = -1;
    let dominantState = stateNames[0] || "delta_1";
    let dominantMachine = stateMachines[0] || "Bus1";

    const rightEig = computeModalEigenvector(A_red, numStates, p.re, p.im, false);
    const leftEig = computeModalEigenvector(A_red, numStates, p.re, p.im, true);

    for (let k = 0; k < numStates; k++) {
      // Conjugated inner product |w_k^* * v_k| where w solves A^T w = lambda^* w
      const vRe = rightEig.re[k]!;
      const vIm = rightEig.im[k]!;
      const wRe = leftEig.re[k]!;
      const wIm = leftEig.im[k]!;
      const prodMag = Math.hypot(wRe * vRe + wIm * vIm, wRe * vIm - wIm * vRe);
      const rawFactor = Number.isFinite(prodMag) ? prodMag : 0;
      participations.push({
        state: stateNames[k]!,
        machine: stateMachines[k]!,
        factor: rawFactor,
      });
    }

    // Normalize participation factors: p_ki = |v_ki * w_ki| / sum_j |v_ji * w_ji|
    const sumFactors = participations.reduce((sum, item) => sum + item.factor, 0);
    for (const item of participations) {
      item.factor = sumFactors > 1e-15 ? item.factor / sumFactors : 1.0 / Math.max(1, numStates);
      if (item.factor > maxFactor) {
        maxFactor = item.factor;
        dominantState = item.state;
        dominantMachine = item.machine;
      }
    }

    // Sort top 3 participations
    participations.sort((a, b) => b.factor - a.factor);

    processedModes.push({
      modeIndex: processedModes.length + 1,
      real: p.re,
      imag: Math.abs(p.im),
      frequencyHz: freqHz,
      dampingRatio: isOscillatory ? zeta : 1.0,
      timeConstantSec: tau,
      modeType,
      severity,
      dominantState,
      dominantMachine,
      participations: participations.slice(0, 3),
    });
  }

  // Filter critical modes (unstable or poorly damped)
  const criticalModes = processedModes.filter(
    (m) => m.severity === "unstable" || m.severity === "poorly_damped" || m.severity === "marginal",
  );

  const result: ModalAnalysisResult = {
    modes: processedModes,
    criticalModes,
    summary: {
      totalStates: numStates,
      totalMachines: M,
      stable: unstableCount === 0,
      minDampingRatio,
      worstModeFreqHz,
      poorlyDampedCount,
      unstableCount,
    },
    reportText: "",
  };

  result.reportText = formatModalAnalysisReport(result, caseTitle);
  return result;
}

/**
 * Computes a right (`transpose = false`) or left (`transpose = true`) eigenvector of real `n x n`
 * matrix `A` for eigenvalue `lambda = lambdaRe + j * lambdaIm` via complex shifted inverse iteration.
 */
function computeModalEigenvector(
  A: Float64Array,
  n: number,
  lambdaRe: number,
  lambdaIm: number,
  transpose: boolean,
): { re: Float64Array; im: Float64Array } {
  const luRe = new Float64Array(n * n);
  const luIm = new Float64Array(n * n);
  const magLambda = Math.hypot(lambdaRe, lambdaIm);
  const shiftRe = lambdaRe + 1e-6 * Math.max(1.0, magLambda);
  const shiftIm = transpose ? -lambdaIm : lambdaIm;

  for (let i = 0; i < n; i++) {
    for (let j = 0; j < n; j++) {
      luRe[i * n + j] = transpose ? A[j * n + i]! : A[i * n + j]!;
    }
    luRe[i * n + i] = luRe[i * n + i]! - shiftRe;
    luIm[i * n + i] = -shiftIm;
  }

  const piv = new Int32Array(n);
  for (let i = 0; i < n; i++) piv[i] = i;

  for (let k = 0; k < n; k++) {
    let pRow = k;
    let pMag = Math.hypot(luRe[k * n + k]!, luIm[k * n + k]!);
    for (let i = k + 1; i < n; i++) {
      const m = Math.hypot(luRe[i * n + k]!, luIm[i * n + k]!);
      if (m > pMag) {
        pMag = m;
        pRow = i;
      }
    }
    if (pRow !== k) {
      for (let j = 0; j < n; j++) {
        const tRe = luRe[k * n + j]!;
        const tIm = luIm[k * n + j]!;
        luRe[k * n + j] = luRe[pRow * n + j]!;
        luIm[k * n + j] = luIm[pRow * n + j]!;
        luRe[pRow * n + j] = tRe;
        luIm[pRow * n + j] = tIm;
      }
      const tp = piv[k]!;
      piv[k] = piv[pRow]!;
      piv[pRow] = tp;
    }

    let diagRe = luRe[k * n + k]!;
    let diagIm = luIm[k * n + k]!;
    let diagMag2 = diagRe * diagRe + diagIm * diagIm;
    if (diagMag2 < 1e-26) {
      diagRe += 1e-12;
      luRe[k * n + k] = diagRe;
      diagMag2 = diagRe * diagRe + diagIm * diagIm;
    }

    for (let i = k + 1; i < n; i++) {
      const aRe = luRe[i * n + k]!;
      const aIm = luIm[i * n + k]!;
      const fRe = (aRe * diagRe + aIm * diagIm) / diagMag2;
      const fIm = (aIm * diagRe - aRe * diagIm) / diagMag2;
      luRe[i * n + k] = fRe;
      luIm[i * n + k] = fIm;
      for (let j = k + 1; j < n; j++) {
        const uRe = luRe[k * n + j]!;
        const uIm = luIm[k * n + j]!;
        luRe[i * n + j] = luRe[i * n + j]! - (fRe * uRe - fIm * uIm);
        luIm[i * n + j] = luIm[i * n + j]! - (fRe * uIm + fIm * uRe);
      }
    }
  }

  const vRe = new Float64Array(n);
  const vIm = new Float64Array(n);
  let initNormSq = 0;
  for (let k = 0; k < n; k++) {
    vRe[k] = Math.sin((k + 1) * 1.618033988749895);
    vIm[k] = Math.cos((k + 1) * 0.618033988749895) * 0.25;
    initNormSq += vRe[k]! * vRe[k]! + vIm[k]! * vIm[k]!;
  }
  const initNorm = Math.sqrt(initNormSq) || 1.0;
  for (let k = 0; k < n; k++) {
    vRe[k] = vRe[k]! / initNorm;
    vIm[k] = vIm[k]! / initNorm;
  }

  const yRe = new Float64Array(n);
  const yIm = new Float64Array(n);

  for (let iter = 0; iter < 6; iter++) {
    for (let i = 0; i < n; i++) {
      const pi = piv[i]!;
      yRe[i] = vRe[pi]!;
      yIm[i] = vIm[pi]!;
    }
    for (let i = 0; i < n; i++) {
      let sRe = yRe[i]!;
      let sIm = yIm[i]!;
      for (let j = 0; j < i; j++) {
        const lRe = luRe[i * n + j]!;
        const lIm = luIm[i * n + j]!;
        sRe -= lRe * yRe[j]! - lIm * yIm[j]!;
        sIm -= lRe * yIm[j]! + lIm * yRe[j]!;
      }
      yRe[i] = sRe;
      yIm[i] = sIm;
    }
    for (let i = n - 1; i >= 0; i--) {
      let sRe = yRe[i]!;
      let sIm = yIm[i]!;
      for (let j = i + 1; j < n; j++) {
        const uRe = luRe[i * n + j]!;
        const uIm = luIm[i * n + j]!;
        sRe -= uRe * yRe[j]! - uIm * yIm[j]!;
        sIm -= uRe * yIm[j]! + uIm * yRe[j]!;
      }
      const dRe = luRe[i * n + i]!;
      const dIm = luIm[i * n + i]!;
      const dMag2 = dRe * dRe + dIm * dIm;
      yRe[i] = (sRe * dRe + sIm * dIm) / dMag2;
      yIm[i] = (sIm * dRe - sRe * dIm) / dMag2;
    }

    let normSq = 0;
    for (let k = 0; k < n; k++) {
      normSq += yRe[k]! * yRe[k]! + yIm[k]! * yIm[k]!;
    }
    const norm = Math.sqrt(normSq);
    if (!Number.isFinite(norm) || norm <= 1e-15) break;
    for (let k = 0; k < n; k++) {
      vRe[k] = yRe[k]! / norm;
      vIm[k] = yIm[k]! / norm;
    }
  }

  return { re: vRe, im: vIm };
}

/**
 * Formats a Small-Signal Modal Stability Analysis result into an engineering report.
 */
export function formatModalAnalysisReport(result: ModalAnalysisResult, caseTitle = "PSS/E BASE CASE"): string {
  const lines: string[] = [];
  lines.push(`================================================================================`);
  lines.push(`  PSS/E SMALL-SIGNAL STABILITY & MODAL ANALYSIS REPORT — ${caseTitle}`);
  lines.push(`================================================================================`);
  lines.push(
    `  System Status    : ${result.summary.stable ? "STABLE" : "UNSTABLE"} (${result.summary.totalMachines} machines, ${result.summary.totalStates} DAE state variables)`,
  );
  lines.push(
    `  Min Damping Ratio: ${(result.summary.minDampingRatio * 100).toFixed(2)}% (Worst Mode Frequency: ${result.summary.worstModeFreqHz.toFixed(3)} Hz)`,
  );
  lines.push(
    `  Critical Outliers: ${result.summary.unstableCount} unstable, ${result.summary.poorlyDampedCount} poorly-damped (< 5% damping)`,
  );
  lines.push(`--------------------------------------------------------------------------------`);
  lines.push(`  MODAL EIGENVALUE & OSCILLATION SPECTRUM`);
  lines.push(
    `  Mode  Real (1/s)   Imag (rad/s)   Freq (Hz)   Damping (%)   Tau (s)   Classification  Dominant Generator`,
  );
  lines.push(
    `  ----  ----------  -------------  ----------  ------------  --------  --------------  ------------------`,
  );

  for (const m of result.modes) {
    const modeTag =
      m.modeType === "inter_area"
        ? "Inter-Area"
        : m.modeType === "local_plant"
          ? "Local Plant"
          : m.modeType === "control"
            ? "Control Loop"
            : "Monotonic";

    const sevMarker = m.severity === "unstable" ? "!!" : m.severity === "poorly_damped" ? " *" : "  ";

    lines.push(
      `  ${String(m.modeIndex).padStart(4)}  ${m.real.toFixed(4).padStart(10)}  ${m.imag.toFixed(4).padStart(13)}  ${m.frequencyHz.toFixed(3).padStart(10)}  ${(m.dampingRatio * 100).toFixed(2).padStart(12)}${sevMarker}  ${(m.timeConstantSec < 100 ? m.timeConstantSec.toFixed(2) : "inf").padStart(8)}  ${modeTag.padEnd(14)}  ${m.dominantMachine} (${m.dominantState})`,
    );
  }

  if (result.criticalModes.length > 0) {
    lines.push(`--------------------------------------------------------------------------------`);
    lines.push(`  CRITICAL OSCILLATORY MODES REQUIRING PSS TUNING OR OPERATIONAL REDISPATCH`);
    for (const c of result.criticalModes) {
      lines.push(
        `  [Mode ${c.modeIndex}] ${c.frequencyHz.toFixed(3)} Hz oscillation at ${c.dominantMachine} — Damping: ${(c.dampingRatio * 100).toFixed(2)}% (${c.severity.toUpperCase()})`,
      );
      for (const p of c.participations) {
        lines.push(`     • ${p.state.padEnd(16)} (participation: ${(p.factor * 100).toFixed(1)}%)`);
      }
    }
  }

  lines.push(`================================================================================`);
  return lines.join("\n");
}
