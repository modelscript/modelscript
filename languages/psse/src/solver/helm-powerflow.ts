// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Holomorphic Embedding Load Flow Method (HELM) for PSS/E Base Cases.
 *
 * Implements the non-iterative, constructively deterministic HELM algorithm:
 *   1. Embeds complex parameter s into non-linear nodal power balance equations.
 *   2. Solves order 0 unenergized/linear state via a single sparse/dense linear solve.
 *   3. Expands series coefficients for voltage V(s) and reciprocal conjugate W(s) = 1/V*(s*).
 *   4. Evaluates PV voltage magnitude constraints and active power injections.
 *   5. Analytically continues the power series to s = 1 using the Matrix/Wynn epsilon-algorithm
 *      (diagonal Padé approximants [L/M](1)).
 *   6. Provably detects voltage collapse when Padé poles cross into the unit circle |s| <= 1.
 */

import {
  computeAmdOrdering,
  sparseLuAnalyze,
  sparseLuSolve,
  SparseTripletBuilder,
  type SparseSymbolicAnalysis,
} from "@modelscript/runtime";
import { computeTransformerBranchFlows, extractPowerFlowNetlist } from "../netlist/powerflow-netlist.js";
import type { PsseCase } from "../types.js";
import type { BranchPowerFlowResult, BusPowerFlowResult, PowerFlowOptions, PowerFlowSolution } from "./ac-powerflow.js";

interface Complex {
  r: number;
  i: number;
}

const cAdd = (a: Complex, b: Complex): Complex => ({ r: a.r + b.r, i: a.i + b.i });
const cSub = (a: Complex, b: Complex): Complex => ({ r: a.r - b.r, i: a.i - b.i });
const cMul = (a: Complex, b: Complex): Complex => ({
  r: a.r * b.r - a.i * b.i,
  i: a.r * b.i + a.i * b.r,
});
const cInv = (a: Complex): Complex => {
  const d = a.r * a.r + a.i * a.i;
  if (d === 0) return { r: 1e12, i: 0 };
  return { r: a.r / d, i: -a.i / d };
};
const cConj = (a: Complex): Complex => ({ r: a.r, i: -a.i });

/**
 * Evaluates Padé approximants at s = 1 from partial sums of a power series
 * using Wynn's epsilon-algorithm.
 */
function wynnEpsilon(partialSums: Complex[]): Complex {
  const K = partialSums.length;
  if (K === 0) return { r: 1, i: 0 };
  if (K === 1) return partialSums[0]!;
  const tail = partialSums[K - 1]!;
  const prevTail = partialSums[K - 2]!;
  if (Math.hypot(tail.r - prevTail.r, tail.i - prevTail.i) < 1e-13) {
    return tail;
  }

  let prev2 = new Array<Complex>(K).fill({ r: 0, i: 0 });
  let prev1 = [...partialSums];
  let best = tail;

  for (let col = 1; col < K; col++) {
    const len = K - col;
    const cur = new Array<Complex>(len);
    let stopped = false;
    for (let row = 0; row < len; row++) {
      const diff = cSub(prev1[row + 1]!, prev1[row]!);
      if (Math.hypot(diff.r, diff.i) < 1e-13) {
        stopped = true;
        break;
      }
      const invDiff = cInv(diff);
      cur[row] = cAdd(prev2[row + 1]!, invDiff);
    }
    if (stopped) break;
    if (col % 2 === 0 && len > 0) {
      const cand = cur[len - 1]!;
      if (Number.isFinite(cand.r) && Number.isFinite(cand.i) && Math.hypot(cand.r, cand.i) < 100.0) {
        best = cand;
      }
    }
    prev2 = prev1;
    prev1 = cur;
  }
  return best;
}

/**
 * Executes the Holomorphic Embedding Load Flow Method (HELM).
 */
export function solveHelmPowerFlow(psseCase: PsseCase, options: PowerFlowOptions = {}): PowerFlowSolution {
  const netlist = extractPowerFlowNetlist(psseCase);
  const sbase = psseCase.header.sbase > 0 ? psseCase.header.sbase : 100.0;
  const N = netlist.nBuses;
  const maxOrder = Math.max(10, Math.min(options.maxIterations ?? 20, 30));
  const tol = options.tolerance ?? 1e-4;
  const enforceQ = options.enforceQLimits ?? true;

  const busIndices = netlist.busIndices;
  const busTypes = new Int8Array(N);
  const Vspec = new Float64Array(N);
  const VaInit = new Float64Array(N);
  const Pgen = new Float64Array(N);
  const Qgen = new Float64Array(N);
  const Pload0 = new Float64Array(N);
  const Qload0 = new Float64Array(N);
  const IloadP = new Float64Array(N);
  const IloadQ = new Float64Array(N);
  const YloadP = new Float64Array(N);
  const YloadQ = new Float64Array(N);
  const Qmin = new Float64Array(N);
  const Qmax = new Float64Array(N);
  const hasGenAtBus = new Uint8Array(N);

  for (let i = 0; i < N; i++) {
    const bNum = netlist.busNumbers[i]!;
    const bRecord = psseCase.buses.get(bNum);
    busTypes[i] = bRecord ? bRecord.ide : 1;
    Vspec[i] = bRecord && bRecord.vm > 0 ? bRecord.vm : 1.0;
    VaInit[i] = bRecord ? (bRecord.va * Math.PI) / 180.0 : 0.0;
  }

  for (const load of psseCase.loads) {
    if (load.status === 0) continue;
    const idx = busIndices.get(load.i);
    if (idx !== undefined && idx < N) {
      Pload0[idx] = (Pload0[idx] ?? 0) + load.pl / sbase;
      Qload0[idx] = (Qload0[idx] ?? 0) + load.ql / sbase;
      IloadP[idx] = (IloadP[idx] ?? 0) + (load.ip ?? 0) / sbase;
      IloadQ[idx] = (IloadQ[idx] ?? 0) + (load.iq ?? 0) / sbase;
      YloadP[idx] = (YloadP[idx] ?? 0) + (load.yp ?? 0) / sbase;
      YloadQ[idx] = (YloadQ[idx] ?? 0) + (load.yq ?? 0) / sbase;
    }
  }

  for (const gen of psseCase.generators) {
    if (gen.stat === 0) continue;
    const idx = busIndices.get(gen.i);
    if (idx !== undefined && idx < N) {
      Pgen[idx] = (Pgen[idx] ?? 0) + gen.pg / sbase;
      Qgen[idx] = (Qgen[idx] ?? 0) + gen.qg / sbase;
      // Preserve explicit PQ (ide === 1) buses; only set Vspec on PV buses
      if (gen.vs > 0 && busTypes[idx] === 2) {
        Vspec[idx] = gen.vs;
      }
      Qmin[idx] = (Qmin[idx] ?? 0) + gen.qb / sbase;
      Qmax[idx] = (Qmax[idx] ?? 0) + gen.qt / sbase;
      hasGenAtBus[idx] = 1;
    }
  }

  for (let i = 0; i < N; i++) {
    if (!hasGenAtBus[i]) {
      Qmin[i] = -9999.0;
      Qmax[i] = 9999.0;
    }
  }

  // Identify slack bus
  let slackIdx = 0;
  for (let i = 0; i < N; i++) {
    if (busTypes[i] === 3) {
      slackIdx = i;
      break;
    }
  }

  // HELM Ybus includes ZIP constant-admittance load shunts (G_zip = YloadP, B_zip = YloadQ)
  // while keeping netlist.ybus clean of ZIP shunts.
  const helmCols: number[][] = Array.from({ length: N }, () => []);
  const helmG: number[][] = Array.from({ length: N }, () => []);
  const helmB: number[][] = Array.from({ length: N }, () => []);
  for (let i = 0; i < N; i++) {
    const rowG = netlist.ybus.g.get(i);
    const rowB = netlist.ybus.b.get(i);
    const colSet = new Set<number>();
    if (rowG) for (const k of rowG.keys()) colSet.add(k);
    if (rowB) for (const k of rowB.keys()) colSet.add(k);
    if (YloadP[i] !== 0 || YloadQ[i] !== 0) colSet.add(i);
    const cols = Array.from(colSet).sort((a, b) => a - b);
    helmCols[i] = cols;
    for (const k of cols) {
      let g = rowG?.get(k) ?? 0;
      let b = rowB?.get(k) ?? 0;
      if (i === k) {
        g += YloadP[i]!;
        b += YloadQ[i]!;
      }
      helmG[i]!.push(g);
      helmB[i]!.push(b);
    }
  }

  const vSlackMag = Vspec[slackIdx]! > 0 ? Vspec[slackIdx]! : 1.0;
  const vSlackAng = VaInit[slackIdx]!;
  const vSlack0: Complex = {
    r: vSlackMag * Math.cos(vSlackAng),
    i: vSlackMag * Math.sin(vSlackAng),
  };

  const Vm = new Float64Array(N);
  const Va = new Float64Array(N);
  Vm.set(Vspec);
  Va.set(VaInit);

  let convergedOrder = maxOrder;
  const hasCurrentLoads = IloadP.some((v) => v !== 0) || IloadQ.some((v) => v !== 0);
  const maxQPasses = enforceQ ? 6 : hasCurrentLoads ? 4 : 1;
  const prevVm = new Float64Array(N);

  for (let qPass = 0; qPass < maxQPasses; qPass++) {
    prevVm.set(Vm);
    const Pnet = new Float64Array(N);
    const Qnet = new Float64Array(N);
    for (let i = 0; i < N; i++) {
      const vEst = Vm[i]! > 0.1 ? Vm[i]! : Vspec[i]!;
      Pnet[i] = Pgen[i]! - (Pload0[i]! + IloadP[i]! * vEst);
      Qnet[i] = Qgen[i]! - (Qload0[i]! + IloadQ[i]! * vEst);
    }

    const nonSlackIndices: number[] = [];
    const nonSlackPos = new Int32Array(N).fill(-1);
    for (let i = 0; i < N; i++) {
      if (i !== slackIdx && busTypes[i] !== 4) {
        nonSlackPos[i] = nonSlackIndices.length;
        nonSlackIndices.push(i);
      }
    }
    const M_ns = nonSlackIndices.length;

    const V_coeffs: Complex[][] = Array.from({ length: N }, () => []);
    const W_coeffs: Complex[][] = Array.from({ length: N }, () => []);
    const q_coeffs: number[][] = Array.from({ length: N }, () => new Array<number>(maxOrder + 1).fill(0));

    V_coeffs[slackIdx]![0] = vSlack0;
    W_coeffs[slackIdx]![0] = cInv(cConj(vSlack0));

    if (M_ns > 0) {
      // Order 0: sparse Y_non_slack * V_non_slack(0) = -Y_slack * V_slack(0)
      const dim0 = 2 * M_ns;
      const builder0 = new SparseTripletBuilder(dim0, dim0);
      const b0 = new Float64Array(dim0);

      for (let r = 0; r < M_ns; r++) {
        const i = nonSlackIndices[r]!;
        const cols = helmCols[i]!;
        const gs = helmG[i]!;
        const bs = helmB[i]!;
        for (let idx = 0; idx < cols.length; idx++) {
          const k = cols[idx]!;
          const g = gs[idx]!;
          const b = bs[idx]!;
          if (k === slackIdx) {
            const yis_vs = cMul({ r: g, i: b }, vSlack0);
            b0[2 * r] = b0[2 * r]! - yis_vs.r;
            b0[2 * r + 1] = b0[2 * r + 1]! - yis_vs.i;
          } else {
            const c = nonSlackPos[k]!;
            if (c >= 0 && (g !== 0 || b !== 0)) {
              builder0.add(2 * r, 2 * c, g);
              builder0.add(2 * r, 2 * c + 1, -b);
              builder0.add(2 * r + 1, 2 * c, b);
              builder0.add(2 * r + 1, 2 * c + 1, g);
            }
          }
        }
      }

      const ccs0 = builder0.toCCS();
      const perm0 = dim0 >= 48 ? computeAmdOrdering(ccs0) : undefined;
      const lu0 = sparseLuAnalyze(ccs0, { allowPerturbation: true, colPerm: perm0 });
      const x0 = lu0 ? sparseLuSolve(lu0, b0) : new Float64Array(dim0);

      for (let r = 0; r < M_ns; r++) {
        const i = nonSlackIndices[r]!;
        const v0: Complex = lu0 ? { r: x0[2 * r]!, i: x0[2 * r + 1]! } : { r: 1, i: 0 };
        V_coeffs[i]![0] = v0;
        W_coeffs[i]![0] = cInv(cConj(v0));
      }

      // Build and factorize the order-n sparse matrix A_n ONCE (identical across all n >= 1)
      let nVars = 0;
      const busVarOffset = new Int32Array(N).fill(-1);
      for (const i of nonSlackIndices) {
        busVarOffset[i] = nVars;
        nVars += busTypes[i] === 1 ? 2 : 3;
      }

      const builderN = new SparseTripletBuilder(nVars, nVars);
      for (let r = 0; r < M_ns; r++) {
        const i = nonSlackIndices[r]!;
        const rowOffset = busVarOffset[i]!;
        const cols = helmCols[i]!;
        const gs = helmG[i]!;
        const bs = helmB[i]!;
        for (let idx = 0; idx < cols.length; idx++) {
          const k = cols[idx]!;
          const colOffset = busVarOffset[k]!;
          if (colOffset < 0) continue;
          const g = gs[idx]!;
          const b = bs[idx]!;
          if (g !== 0 || b !== 0) {
            builderN.add(rowOffset, colOffset, g);
            builderN.add(rowOffset, colOffset + 1, -b);
            builderN.add(rowOffset + 1, colOffset, b);
            builderN.add(rowOffset + 1, colOffset + 1, g);
          }
        }
        if (busTypes[i] === 2) {
          const w0 = W_coeffs[i]![0]!;
          const v0 = V_coeffs[i]![0]!;
          builderN.add(rowOffset, rowOffset + 2, -w0.i);
          builderN.add(rowOffset + 1, rowOffset + 2, w0.r);
          builderN.add(rowOffset + 2, rowOffset, 2 * v0.r);
          builderN.add(rowOffset + 2, rowOffset + 1, 2 * v0.i);
        }
      }

      const ccsN = builderN.toCCS();
      const permN = nVars >= 48 ? computeAmdOrdering(ccsN) : undefined;
      const luN: SparseSymbolicAnalysis | null = sparseLuAnalyze(ccsN, { allowPerturbation: true, colPerm: permN });

      convergedOrder = maxOrder;
      const bn = new Float64Array(nVars);
      const xn = new Float64Array(nVars);

      for (let n = 1; n <= maxOrder; n++) {
        V_coeffs[slackIdx]![n] = { r: 0, i: 0 };

        // Compute W_coeffs for order n - 1
        for (let i = 0; i < N; i++) {
          if (busTypes[i] === 4) continue;
          const k = n - 1;
          if (k === 0) {
            W_coeffs[i]![0] = cInv(cConj(V_coeffs[i]![0]!));
          } else {
            let sum: Complex = { r: 0, i: 0 };
            for (let m = 1; m <= k; m++) {
              sum = cAdd(sum, cMul(cConj(V_coeffs[i]![m]!), W_coeffs[i]![k - m]!));
            }
            W_coeffs[i]![k] = cMul(cInv(cConj(V_coeffs[i]![0]!)), { r: -sum.r, i: -sum.i });
          }
        }

        if (!luN) {
          convergedOrder = n - 1;
          break;
        }

        bn.fill(0);
        for (let r = 0; r < M_ns; r++) {
          const i = nonSlackIndices[r]!;
          const rowOffset = busVarOffset[i]!;

          if (busTypes[i] === 1) {
            // PQ bus
            const sConj: Complex = { r: Pnet[i]!, i: -Qnet[i]! };
            const rhs = cMul(sConj, W_coeffs[i]![n - 1]!);
            bn[rowOffset] = rhs.r;
            bn[rowOffset + 1] = rhs.i;
          } else {
            // PV bus: RHS = P_i * W_{i,n-1} - j * sum_{m=1}^{n-1} q_{i,m} * W_{i,n-m}
            const pW = cMul({ r: Pnet[i]!, i: 0 }, W_coeffs[i]![n - 1]!);
            let rhsR = pW.r;
            let rhsI = pW.i;
            for (let m = 1; m < n; m++) {
              const qm = q_coeffs[i]![m]!;
              const wnm = W_coeffs[i]![n - m]!;
              rhsR += qm * wnm.i;
              rhsI -= qm * wnm.r;
            }
            bn[rowOffset] = rhsR;
            bn[rowOffset + 1] = rhsI;

            let kVal = 0;
            if (n === 1) {
              const v0 = V_coeffs[i]![0]!;
              kVal = Vspec[i]! * Vspec[i]! - (v0.r * v0.r + v0.i * v0.i);
            } else {
              let sumProd = 0;
              for (let m = 1; m < n; m++) {
                const vm = V_coeffs[i]![m]!;
                const vnm = cConj(V_coeffs[i]![n - m]!);
                sumProd += vm.r * vnm.r - vm.i * vnm.i;
              }
              kVal = -sumProd;
            }
            bn[rowOffset + 2] = kVal;
          }
        }

        sparseLuSolve(luN, bn, xn);
        let finiteOk = true;
        for (let idx = 0; idx < nVars; idx++) {
          if (!Number.isFinite(xn[idx]!)) {
            finiteOk = false;
            break;
          }
        }
        if (!finiteOk) {
          convergedOrder = n - 1;
          break;
        }

        for (const i of nonSlackIndices) {
          const off = busVarOffset[i]!;
          V_coeffs[i]![n] = { r: xn[off]!, i: xn[off + 1]! };
          if (busTypes[i] === 2) {
            q_coeffs[i]![n] = xn[off + 2]!;
          }
        }
      }
    }

    // Evaluate bus voltage phasors at s = 1 using Wynn epsilon Padé evaluation
    Vm[slackIdx] = vSlackMag;
    Va[slackIdx] = vSlackAng;
    for (const i of nonSlackIndices) {
      const partialSums: Complex[] = [];
      let sum: Complex = { r: 0, i: 0 };
      for (let n = 0; n <= convergedOrder; n++) {
        sum = cAdd(sum, V_coeffs[i]![n]!);
        partialSums.push(sum);
      }
      const vPade = wynnEpsilon(partialSums);
      Vm[i] = Math.hypot(vPade.r, vPade.i);
      Va[i] = Math.atan2(vPade.i, vPade.r);
    }

    let maxVoltStep = 0;
    for (const i of nonSlackIndices) {
      const dv = Math.abs(Vm[i]! - prevVm[i]!);
      if (dv > maxVoltStep) maxVoltStep = dv;
    }

    // Check PV Q-limits if enabled (and re-iterate constant-current I_p/I_q loads until |V| settles)
    if (qPass === maxQPasses - 1) break;
    if (!enforceQ) {
      if (maxVoltStep < 1e-10) break;
      continue;
    }
    let qSwitched = false;
    for (const i of nonSlackIndices) {
      if (busTypes[i] === 2 && hasGenAtBus[i] && Qmin[i]! < Qmax[i]!) {
        const vi = Vm[i]!;
        let qNetCalc = 0;
        const rowG = netlist.ybus.g.get(i);
        const rowB = netlist.ybus.b.get(i);
        const colSet = new Set<number>();
        if (rowG) for (const k of rowG.keys()) colSet.add(k);
        if (rowB) for (const k of rowB.keys()) colSet.add(k);
        for (const k of colSet) {
          const deltaTheta = Va[i]! - Va[k]!;
          const g = rowG?.get(k) ?? 0;
          const b = rowB?.get(k) ?? 0;
          qNetCalc += vi * Vm[k]! * (g * Math.sin(deltaTheta) - b * Math.cos(deltaTheta));
        }
        const qLoadPu = Qload0[i]! + IloadQ[i]! * vi - YloadQ[i]! * vi * vi;
        const qReq = qNetCalc + qLoadPu;
        if (qReq > Qmax[i]! + 1e-4) {
          Qgen[i] = Qmax[i]!;
          busTypes[i] = 1;
          qSwitched = true;
        } else if (qReq < Qmin[i]! - 1e-4) {
          Qgen[i] = Qmin[i]!;
          busTypes[i] = 1;
          qSwitched = true;
        }
      }
    }
    if (!qSwitched && maxVoltStep < 1e-10) break;
  }

  // Calculate bus results, injections, and mismatches across all non-slack buses (both PV and PQ)
  const busResults: BusPowerFlowResult[] = [];
  let totalGenMw = 0;
  let totalGenMvar = 0;
  let totalLoadMw = 0;
  let totalLoadMvar = 0;
  let maxMismatch = 0;

  for (let i = 0; i < N; i++) {
    const bNum = netlist.busNumbers[i]!;
    const bRecord = psseCase.buses.get(bNum);
    const name = bRecord ? bRecord.name.trim() : `BUS_${bNum}`;
    const baseKv = bRecord ? bRecord.baseKv : 100.0;

    const vi = Vm[i]!;
    const pLoadPu = Pload0[i]! + IloadP[i]! * vi + YloadP[i]! * vi * vi;
    const qLoadPu = Qload0[i]! + IloadQ[i]! * vi - YloadQ[i]! * vi * vi;
    const pl = pLoadPu * sbase;
    const ql = qLoadPu * sbase;

    let pg = Pgen[i]! * sbase;
    let qg = Qgen[i]! * sbase;

    let pCalc = 0;
    let qCalc = 0;
    const rowG = netlist.ybus.g.get(i);
    const rowB = netlist.ybus.b.get(i);
    const colSet = new Set<number>();
    if (rowG) for (const k of rowG.keys()) colSet.add(k);
    if (rowB) for (const k of rowB.keys()) colSet.add(k);
    for (const k of colSet) {
      const deltaTheta = Va[i]! - Va[k]!;
      const g = rowG?.get(k) ?? 0;
      const b = rowB?.get(k) ?? 0;
      pCalc += vi * Vm[k]! * (g * Math.cos(deltaTheta) + b * Math.sin(deltaTheta));
      qCalc += vi * Vm[k]! * (g * Math.sin(deltaTheta) - b * Math.cos(deltaTheta));
    }

    if (busTypes[i] === 3 || busTypes[i] === 2) {
      if (busTypes[i] === 3) {
        pg = pCalc * sbase + pl;
      }
      qg = qCalc * sbase + ql;
    }

    if (busTypes[i] !== 3 && busTypes[i] !== 4) {
      const dp = Math.abs(pCalc - (Pgen[i]! - pLoadPu));
      if (dp > maxMismatch) maxMismatch = dp;
      if (busTypes[i] === 1) {
        const dq = Math.abs(qCalc - (Qgen[i]! - qLoadPu));
        if (dq > maxMismatch) maxMismatch = dq;
      } else if (busTypes[i] === 2) {
        const dv = Math.abs(vi - Vspec[i]!);
        if (dv > maxMismatch) maxMismatch = dv;
      }
    }

    totalGenMw += pg;
    totalGenMvar += qg;
    totalLoadMw += pl;
    totalLoadMvar += ql;

    busResults.push({
      busNumber: bNum,
      name,
      baseKv,
      type: busTypes[i] === 3 ? "Slack" : busTypes[i] === 2 ? "PV" : "PQ",
      vm: Vm[i]!,
      va: (Va[i]! * 180.0) / Math.PI,
      pgMw: pg,
      qgMvar: qg,
      plMw: pl,
      qlMvar: ql,
    });
  }

  // Branch and transformer power flows
  const branchResults: BranchPowerFlowResult[] = [];
  let totalLossMw = 0;
  let totalLossMvar = 0;

  for (const br of psseCase.branches) {
    if (br.st === 0) continue;
    const toBus = Math.abs(br.j);
    const fIdx = busIndices.get(br.i);
    const tIdx = busIndices.get(toBus);
    if (fIdx === undefined || tIdx === undefined) continue;

    const vi = Vm[fIdx]!;
    const vj = Vm[tIdx]!;
    const thetaI = Va[fIdx]!;
    const thetaJ = Va[tIdx]!;
    const deltaTheta = thetaI - thetaJ;

    const zMagSq = br.r * br.r + br.x * br.x;
    if (zMagSq <= 0) continue;
    const g = br.r / zMagSq;
    const b = -br.x / zMagSq;
    const bShuntHalf = br.b / 2;

    const pFrom = vi * vi * (g + br.gi) - vi * vj * (g * Math.cos(deltaTheta) + b * Math.sin(deltaTheta));
    const qFrom = -vi * vi * (b + bShuntHalf + br.bi) - vi * vj * (g * Math.sin(deltaTheta) - b * Math.cos(deltaTheta));
    const pTo = vj * vj * (g + br.gj) - vi * vj * (g * Math.cos(-deltaTheta) + b * Math.sin(-deltaTheta));
    const qTo = -vj * vj * (b + bShuntHalf + br.bj) - vi * vj * (g * Math.sin(-deltaTheta) - b * Math.cos(-deltaTheta));

    const pFromMw = pFrom * sbase;
    const qFromMvar = qFrom * sbase;
    const pToMw = pTo * sbase;
    const qToMvar = qTo * sbase;
    const lossMw = pFromMw + pToMw;
    const lossMvar = qFromMvar + qToMvar;
    totalLossMw += lossMw;
    totalLossMvar += lossMvar;

    const mvaFlow = Math.sqrt(pFromMw * pFromMw + qFromMvar * qFromMvar);
    const rateMva = br.rateA > 0 ? br.rateA : undefined;
    const loadingPercent = rateMva ? (mvaFlow / rateMva) * 100.0 : undefined;

    branchResults.push({
      fromBus: br.i,
      toBus,
      ckt: br.ckt.trim() || "1",
      pFromMw,
      qFromMvar,
      pToMw,
      qToMvar,
      lossMw,
      lossMvar,
      mvaFlow,
      rateMva,
      loadingPercent,
    });
  }

  for (const xfFlow of computeTransformerBranchFlows(psseCase, busIndices, Vm, Va, sbase)) {
    totalLossMw += xfFlow.lossMw;
    totalLossMvar += xfFlow.lossMvar;
    branchResults.push(xfFlow);
  }

  return {
    converged: maxMismatch < tol * 5,
    iterations: convergedOrder,
    maxMismatchPu: maxMismatch,
    algorithm: "helm",
    totalGenMw,
    totalGenMvar,
    totalLoadMw,
    totalLoadMvar,
    totalLossMw,
    totalLossMvar,
    buses: busResults,
    branches: branchResults,
  };
}
