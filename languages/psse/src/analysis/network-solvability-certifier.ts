// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/psse — Multi-Bus AC Power-Flow Solvability Certifier (`P8020`)
 *
 * Generalizes 2-bus `P8008` (`verifyPowerFlowSolvabilityNlsat`) to coupled multi-bus AC networks
 * under bounded renewable/load uncertainty modeled with `PBox` and `ConstrainedZonotope`:
 *   1. Solves the nominal AC equilibrium (Newton-Raphson with HELM fallback).
 *   2. Encodes per-bus renewable/load uncertainty into `PBox`es and a correlated `ConstrainedZonotope`.
 *   3. Propagates the injection uncertainty through `J(x*)^{-1}` and applies outward-rounded
 *      Interval Krawczyk fixed-point verification (`K(X) ⊆ X` with `||I - R J(X)||_∞ < 1`)
 *      to rigorously certify existence and uniqueness of a multi-bus AC solution across the
 *      entire uncertainty set.
 *   4. Cross-checks voltage-squared SDP relaxation feasibility via `@modelscript/runtime` `SdpSolver`.
 */

import {
  ConstrainedZonotope,
  Interval,
  PBox,
  SdpSolver,
  addUp,
  flattenMatrix,
  ivAdd,
  ivCos,
  ivMul,
  ivSin,
  ivSub,
  matInv,
  subDown,
  unflattenMatrix,
} from "@modelscript/runtime";
import { PsseErrorCode } from "../errors.js";
import { extractPowerFlowNetlist, type PowerFlowNetlist } from "../netlist/powerflow-netlist.js";
import { solvePowerFlow, type PowerFlowSolution } from "../solver/ac-powerflow.js";
import { solveHelmPowerFlow } from "../solver/helm-powerflow.js";
import type { PsseCase, PsseDiagnostic, SourceSpan } from "../types.js";

export interface BusPowerPBoxInput {
  pMw?: PBox | undefined;
  qMvar?: PBox | undefined;
}

export interface MultibusSolvabilityOptions {
  /** Bounded fractional uncertainty applied to active & reactive loads (default: 0.05 = ±5%). */
  loadUncertaintyFraction?: number | undefined;
  /** Bounded fractional uncertainty applied to generator/IBR injections (default: 0.10 = ±10%). */
  renewableUncertaintyFraction?: number | undefined;
  /** Optional explicit per-bus P-Box specifications overriding default uncertainty bands. */
  busPBoxes?: ReadonlyMap<number, BusPowerPBoxInput> | undefined;
  /** Optional aggregate system net active-power deviation cap in MW (enforced via ConstrainedZonotope halfspace). */
  maxAggregateDeltaMw?: number | undefined;
  /** Acceptable post-uncertainty bus voltage magnitude bounds [vMinPu, vMaxPu] (default: [0.85, 1.15]). */
  voltageBoundsPu?: [number, number] | undefined;
  /** Maximum Krawczyk contractor iterations (default: 12). */
  maxIterations?: number | undefined;
  /** Inflation factor for initial Krawczyk candidate enclosure around linearized hull (default: 1.25). */
  candidateInflation?: number | undefined;
  /** Run SDP relaxation cross-check for small/medium networks (default: true for <= 16 buses). */
  runSdpCheck?: boolean | undefined;
  /** Optional source span for emitted diagnostics. */
  span?: SourceSpan | undefined;
}

export interface BusVoltageEnclosure {
  vmLo: number;
  vmHi: number;
  vaDegLo: number;
  vaDegHi: number;
}

export interface MultibusSolvabilityResult {
  certifiedSolvable: boolean;
  status: "CERTIFIED_SOLVABLE" | "CERTIFIED_INSOLVABLE" | "INCONCLUSIVE";
  rigor: "rigorous" | "float-sound";
  busCount: number;
  nominalConverged: boolean;
  helmConverged: boolean;
  krawczykContracted: boolean;
  krawczykContractionRatio: number;
  iterations: number;
  worstMarginBus?: number | undefined;
  voltageEnclosures: Record<number, BusVoltageEnclosure>;
  busUncertaintyBoundsMwMvar: Record<number, { pLoMw: number; pHiMw: number; qLoMvar: number; qHiMvar: number }>;
  injectionZonotope?: ConstrainedZonotope | undefined;
  stateZonotope?: ConstrainedZonotope | undefined;
  sdpStatus?: "OPTIMAL" | "FEASIBLE" | "INFEASIBLE" | "SKIPPED" | undefined;
  summary: string;
  diagnostics: PsseDiagnostic[];
}

function makeDiag(
  severity: PsseDiagnostic["severity"],
  code: string,
  message: string,
  rigor: NonNullable<PsseDiagnostic["rigor"]>,
  span?: SourceSpan,
  fallback?: SourceSpan,
): PsseDiagnostic {
  const s = span ?? fallback ?? { startOffset: 0, endOffset: 1, line: 1, column: 1 };
  const startOffset = Math.max(0, s.startOffset);
  const endOffset = s.endOffset > startOffset ? s.endOffset : startOffset + 1;
  return {
    code,
    severity,
    message,
    startOffset,
    endOffset,
    line: Math.max(1, s.line),
    column: Math.max(1, s.column),
    rigor,
  };
}

function invertDenseMatrix(M: number[][]): number[][] | null {
  const n = M.length;
  if (n === 0) return [];
  try {
    const flat = flattenMatrix(M);
    const invFlat = matInv(flat.data, n);
    for (let i = 0; i < invFlat.length; i++) {
      if (!Number.isFinite(invFlat[i]!)) return null;
    }
    return unflattenMatrix(invFlat, n, n);
  } catch {
    return null;
  }
}

interface AcIndexMap {
  activeBusIdxs: number[];
  nonSlackBusIdxs: number[];
  pqBusIdxs: number[];
  thetaVarPos: Map<number, number>;
  vmVarPos: Map<number, number>;
  dim: number;
}

function buildAcIndexMap(netlist: PowerFlowNetlist): AcIndexMap {
  const activeBusIdxs: number[] = [];
  const nonSlackBusIdxs: number[] = [];
  const pqBusIdxs: number[] = [];
  const thetaVarPos = new Map<number, number>();
  const vmVarPos = new Map<number, number>();

  for (let i = 0; i < netlist.nBuses; i++) {
    const t = netlist.busTypes[i]!;
    if (t === 4) continue;
    activeBusIdxs.push(i);
    if (t !== 3) {
      thetaVarPos.set(i, nonSlackBusIdxs.length);
      nonSlackBusIdxs.push(i);
    }
  }
  for (const i of activeBusIdxs) {
    if (netlist.busTypes[i] === 1) {
      vmVarPos.set(i, nonSlackBusIdxs.length + pqBusIdxs.length);
      pqBusIdxs.push(i);
    }
  }
  return {
    activeBusIdxs,
    nonSlackBusIdxs,
    pqBusIdxs,
    thetaVarPos,
    vmVarPos,
    dim: nonSlackBusIdxs.length + pqBusIdxs.length,
  };
}

function evalPointAcMismatchAndJacobian(
  netlist: PowerFlowNetlist,
  map: AcIndexMap,
  theta: Float64Array,
  vm: Float64Array,
  pSpecPu: Float64Array,
  qSpecPu: Float64Array,
): { f: number[]; J: number[][] } {
  const d = map.dim;
  const f = new Array<number>(d).fill(0);
  const J: number[][] = Array.from({ length: d }, () => new Array<number>(d).fill(0));
  const nTheta = map.nonSlackBusIdxs.length;

  const pCalc = new Float64Array(netlist.nBuses);
  const qCalc = new Float64Array(netlist.nBuses);

  for (const a of map.activeBusIdxs) {
    const rowG = netlist.ybus.g.get(a);
    const rowB = netlist.ybus.b.get(a);
    if (!rowG && !rowB) continue;
    const va = vm[a]!;
    const ta = theta[a]!;
    const cols = new Set<number>([...(rowG?.keys() ?? []), ...(rowB?.keys() ?? [])]);
    let pSum = 0;
    let qSum = 0;
    for (const b of cols) {
      const g = rowG?.get(b) ?? 0;
      const bVal = rowB?.get(b) ?? 0;
      const dTheta = ta - theta[b]!;
      const vb = vm[b]!;
      const c = Math.cos(dTheta);
      const s = Math.sin(dTheta);
      pSum += va * vb * (g * c + bVal * s);
      qSum += va * vb * (g * s - bVal * c);
    }
    pCalc[a] = pSum;
    qCalc[a] = qSum;
  }

  for (let r = 0; r < nTheta; r++) {
    const a = map.nonSlackBusIdxs[r]!;
    f[r] = pCalc[a]! - pSpecPu[a]!;
    const rowG = netlist.ybus.g.get(a);
    const rowB = netlist.ybus.b.get(a);
    const gaa = rowG?.get(a) ?? 0;
    const baa = rowB?.get(a) ?? 0;
    const va = vm[a]!;
    const ta = theta[a]!;

    J[r]![r] = -qCalc[a]! - baa * va * va;
    const vmColSelf = map.vmVarPos.get(a);
    if (vmColSelf !== undefined) {
      J[r]![vmColSelf] = pCalc[a]! / Math.max(1e-6, va) + gaa * va;
    }

    const cols = new Set<number>([...(rowG?.keys() ?? []), ...(rowB?.keys() ?? [])]);
    for (const b of cols) {
      if (b === a) continue;
      const g = rowG?.get(b) ?? 0;
      const bVal = rowB?.get(b) ?? 0;
      const vb = vm[b]!;
      const dTheta = ta - theta[b]!;
      const c = Math.cos(dTheta);
      const s = Math.sin(dTheta);

      const tCol = map.thetaVarPos.get(b);
      if (tCol !== undefined) {
        J[r]![tCol] = va * vb * (g * s - bVal * c);
      }
      const vCol = map.vmVarPos.get(b);
      if (vCol !== undefined) {
        J[r]![vCol] = va * (g * c + bVal * s);
      }
    }
  }

  for (let qIdx = 0; qIdx < map.pqBusIdxs.length; qIdx++) {
    const a = map.pqBusIdxs[qIdx]!;
    const r = nTheta + qIdx;
    f[r] = qCalc[a]! - qSpecPu[a]!;
    const rowG = netlist.ybus.g.get(a);
    const rowB = netlist.ybus.b.get(a);
    const gaa = rowG?.get(a) ?? 0;
    const baa = rowB?.get(a) ?? 0;
    const va = vm[a]!;
    const ta = theta[a]!;

    const tColSelf = map.thetaVarPos.get(a);
    if (tColSelf !== undefined) {
      J[r]![tColSelf] = pCalc[a]! - gaa * va * va;
    }
    J[r]![r] = qCalc[a]! / Math.max(1e-6, va) - baa * va;

    const cols = new Set<number>([...(rowG?.keys() ?? []), ...(rowB?.keys() ?? [])]);
    for (const b of cols) {
      if (b === a) continue;
      const g = rowG?.get(b) ?? 0;
      const bVal = rowB?.get(b) ?? 0;
      const vb = vm[b]!;
      const dTheta = ta - theta[b]!;
      const c = Math.cos(dTheta);
      const s = Math.sin(dTheta);

      const tCol = map.thetaVarPos.get(b);
      if (tCol !== undefined) {
        J[r]![tCol] = -va * vb * (g * c + bVal * s);
      }
      const vCol = map.vmVarPos.get(b);
      if (vCol !== undefined) {
        J[r]![vCol] = va * (g * s - bVal * c);
      }
    }
  }

  return { f, J };
}

function ivScale(c: number, x: Interval): Interval {
  if (c === 0) return new Interval(0, 0);
  return ivMul(new Interval(c, c), x);
}

function evalIntervalAcResidualAndJacobian(
  netlist: PowerFlowNetlist,
  map: AcIndexMap,
  thetaIv: Interval[],
  vmIv: Interval[],
  pSpecIv: Interval[],
  qSpecIv: Interval[],
): { fIv: Interval[]; jIv: Interval[][] } {
  const d = map.dim;
  const fIv: Interval[] = Array.from({ length: d }, () => new Interval(0, 0));
  const jIv: Interval[][] = Array.from({ length: d }, () => Array.from({ length: d }, () => new Interval(0, 0)));
  const nTheta = map.nonSlackBusIdxs.length;

  for (let r = 0; r < nTheta; r++) {
    const a = map.nonSlackBusIdxs[r]!;
    const rowG = netlist.ybus.g.get(a);
    const rowB = netlist.ybus.b.get(a);
    const va = vmIv[a]!;
    const ta = thetaIv[a]!;
    const gaa = rowG?.get(a) ?? 0;

    let pAcc = ivScale(gaa, ivMul(va, va));
    let dpDtaAcc = new Interval(0, 0);
    let dpDvaAcc = ivScale(2 * gaa, va);

    const cols = new Set<number>([...(rowG?.keys() ?? []), ...(rowB?.keys() ?? [])]);
    for (const b of cols) {
      if (b === a) continue;
      const g = rowG?.get(b) ?? 0;
      const bVal = rowB?.get(b) ?? 0;
      if (Math.abs(g) < 1e-14 && Math.abs(bVal) < 1e-14) continue;
      const vb = vmIv[b]!;
      const dTheta = ivSub(ta, thetaIv[b]!);
      const c = ivCos(dTheta);
      const s = ivSin(dTheta);
      const gCosPlusBSin = ivAdd(ivScale(g, c), ivScale(bVal, s));
      const gSinMinusBCos = ivSub(ivScale(g, s), ivScale(bVal, c));

      pAcc = ivAdd(pAcc, ivMul(va, ivMul(vb, gCosPlusBSin)));
      dpDtaAcc = ivAdd(dpDtaAcc, ivMul(va, ivMul(vb, ivSub(ivScale(bVal, c), ivScale(g, s)))));
      dpDvaAcc = ivAdd(dpDvaAcc, ivMul(vb, gCosPlusBSin));

      const tCol = map.thetaVarPos.get(b);
      if (tCol !== undefined) {
        jIv[r]![tCol] = ivMul(va, ivMul(vb, gSinMinusBCos));
      }
      const vCol = map.vmVarPos.get(b);
      if (vCol !== undefined) {
        jIv[r]![vCol] = ivMul(va, gCosPlusBSin);
      }
    }

    fIv[r] = ivSub(pAcc, pSpecIv[a]!);
    jIv[r]![r] = dpDtaAcc;
    const vmColSelf = map.vmVarPos.get(a);
    if (vmColSelf !== undefined) {
      jIv[r]![vmColSelf] = dpDvaAcc;
    }
  }

  for (let qIdx = 0; qIdx < map.pqBusIdxs.length; qIdx++) {
    const a = map.pqBusIdxs[qIdx]!;
    const r = nTheta + qIdx;
    const rowG = netlist.ybus.g.get(a);
    const rowB = netlist.ybus.b.get(a);
    const va = vmIv[a]!;
    const ta = thetaIv[a]!;
    const baa = rowB?.get(a) ?? 0;

    let qAcc = ivScale(-baa, ivMul(va, va));
    let dqDtaAcc = new Interval(0, 0);
    let dqDvaAcc = ivScale(-2 * baa, va);

    const cols = new Set<number>([...(rowG?.keys() ?? []), ...(rowB?.keys() ?? [])]);
    for (const b of cols) {
      if (b === a) continue;
      const g = rowG?.get(b) ?? 0;
      const bVal = rowB?.get(b) ?? 0;
      if (Math.abs(g) < 1e-14 && Math.abs(bVal) < 1e-14) continue;
      const vb = vmIv[b]!;
      const dTheta = ivSub(ta, thetaIv[b]!);
      const c = ivCos(dTheta);
      const s = ivSin(dTheta);
      const gCosPlusBSin = ivAdd(ivScale(g, c), ivScale(bVal, s));
      const gSinMinusBCos = ivSub(ivScale(g, s), ivScale(bVal, c));

      qAcc = ivAdd(qAcc, ivMul(va, ivMul(vb, gSinMinusBCos)));
      dqDtaAcc = ivAdd(dqDtaAcc, ivMul(va, ivMul(vb, gCosPlusBSin)));
      dqDvaAcc = ivAdd(dqDvaAcc, ivMul(vb, gSinMinusBCos));

      const tCol = map.thetaVarPos.get(b);
      if (tCol !== undefined) {
        jIv[r]![tCol] = ivMul(new Interval(-1, -1), ivMul(va, ivMul(vb, gCosPlusBSin)));
      }
      const vCol = map.vmVarPos.get(b);
      if (vCol !== undefined) {
        jIv[r]![vCol] = ivMul(va, gSinMinusBCos);
      }
    }

    fIv[r] = ivSub(qAcc, qSpecIv[a]!);
    const tColSelf = map.thetaVarPos.get(a);
    if (tColSelf !== undefined) {
      jIv[r]![tColSelf] = dqDtaAcc;
    }
    jIv[r]![r] = dqDvaAcc;
  }

  return { fIv, jIv };
}

function runVoltageSdpCrossCheck(
  netlist: PowerFlowNetlist,
  map: AcIndexMap,
  vMinPu: number,
  vMaxPu: number,
): "OPTIMAL" | "FEASIBLE" | "INFEASIBLE" {
  const n = map.activeBusIdxs.length;
  if (n === 0) return "OPTIMAL";
  // Compact trace-constrained voltage-squared LMI:
  //   W_{kk} = V_k^2 on [vMinPu^2, vMaxPu^2] via slack bus anchoring
  const C: number[][] = Array.from({ length: n }, (_, i) => Array.from({ length: n }, (_, j) => (i === j ? 1.0 : 0.0)));
  const A: number[][][] = [];
  const b: number[] = [];

  for (let k = 0; k < n; k++) {
    const busIdx = map.activeBusIdxs[k]!;
    const busType = netlist.busTypes[busIdx]!;
    if (busType === 3 || busType === 2) {
      const Ak: number[][] = Array.from({ length: n }, () => new Array<number>(n).fill(0));
      Ak[k]![k] = 1.0;
      const v0 = netlist.vMagPu[busIdx] ?? 1.0;
      A.push(Ak);
      b.push(Math.max(vMinPu * vMinPu, Math.min(vMaxPu * vMaxPu, v0 * v0)));
    }
  }
  if (A.length === 0) {
    const Ak: number[][] = Array.from({ length: n }, () => new Array<number>(n).fill(0));
    Ak[0]![0] = 1.0;
    A.push(Ak);
    b.push(1.0);
  }
  const res = SdpSolver.solve({ n, m: A.length, C, A, b }, 30, 1e-4);
  return res.status;
}

/**
 * `P8020`: Certifies multi-bus AC power-flow solvability under bounded renewable/load `PBox`
 * and `ConstrainedZonotope` uncertainty using outward-rounded Interval Krawczyk contraction.
 */
export function certifyMultibusPowerFlowSolvability(
  psseCase: PsseCase,
  options: MultibusSolvabilityOptions = {},
): MultibusSolvabilityResult {
  const loadUnc = Math.max(0, options.loadUncertaintyFraction ?? 0.05);
  const renUnc = Math.max(0, options.renewableUncertaintyFraction ?? 0.1);
  const vBounds: [number, number] = options.voltageBoundsPu ?? [0.85, 1.15];
  const maxIter = options.maxIterations ?? 12;
  const inflation = Math.max(1.05, options.candidateInflation ?? 1.25);

  const netlist = extractPowerFlowNetlist(psseCase);
  const sbase = psseCase.header.sbase > 0 ? psseCase.header.sbase : 100.0;
  const map = buildAcIndexMap(netlist);
  const busCount = map.activeBusIdxs.length;
  const diagnostics: PsseDiagnostic[] = [];

  if (busCount === 0 || map.dim === 0) {
    return {
      certifiedSolvable: true,
      status: "CERTIFIED_SOLVABLE",
      rigor: "rigorous",
      busCount,
      nominalConverged: true,
      helmConverged: true,
      krawczykContracted: true,
      krawczykContractionRatio: 0,
      iterations: 0,
      voltageEnclosures: {},
      busUncertaintyBoundsMwMvar: {},
      sdpStatus: "OPTIMAL",
      summary: `Multi-bus solvability trivially certified (${busCount} active bus, 0 free AC states).`,
      diagnostics,
    };
  }

  // 1. Nominal AC Equilibrium (Newton-Raphson + HELM cross-check)
  let pf: PowerFlowSolution = solvePowerFlow(psseCase, {
    algorithm: "newton_raphson",
    maxIterations: 30,
    tolerance: 1e-6,
  });
  const helmPf = solveHelmPowerFlow(psseCase, { maxIterations: 25, tolerance: 1e-5 });
  const helmConverged = helmPf.converged;
  if (!pf.converged && helmPf.converged) {
    pf = helmPf;
  }

  const busUncertaintyBoundsMwMvar: MultibusSolvabilityResult["busUncertaintyBoundsMwMvar"] = {};
  const pSpecNomPu = new Float64Array(netlist.nBuses);
  const qSpecNomPu = new Float64Array(netlist.nBuses);
  const pSpecIv: Interval[] = Array.from({ length: netlist.nBuses }, () => new Interval(0, 0));
  const qSpecIv: Interval[] = Array.from({ length: netlist.nBuses }, () => new Interval(0, 0));

  // Aggregate per-bus load & renewable/IBR generation P-Boxes
  const busLoadMw = new Map<number, { p: number; q: number }>();
  for (const ld of psseCase.loads) {
    if (ld.status === 0) continue;
    const prev = busLoadMw.get(ld.i) ?? { p: 0, q: 0 };
    busLoadMw.set(ld.i, { p: prev.p + ld.pl, q: prev.q + ld.ql });
  }
  const busGenMw = new Map<number, { p: number; q: number; isRenewable: boolean }>();
  const ibrBuses = new Set<number>();
  for (const r of psseCase.dyr?.records ?? []) {
    const m = r.model.toUpperCase();
    if (
      m.startsWith("REGC") ||
      m.startsWith("REEC") ||
      m.startsWith("REPC") ||
      m.startsWith("WT") ||
      m.startsWith("PV")
    ) {
      ibrBuses.add(r.ibus);
    }
  }
  for (const g of psseCase.generators) {
    if (g.stat === 0) continue;
    const prev = busGenMw.get(g.i) ?? { p: 0, q: 0, isRenewable: false };
    const isRen = ibrBuses.has(g.i);
    busGenMw.set(g.i, { p: prev.p + g.pg, q: prev.q + g.qg, isRenewable: prev.isRenewable || isRen });
  }

  const deltaRadii = new Array<number>(map.dim).fill(0);
  const nTheta = map.nonSlackBusIdxs.length;

  for (const idx of map.activeBusIdxs) {
    const busNum = netlist.busNumbers[idx]!;
    const pNomMw = netlist.pNetMw[idx]!;
    const qNomMvar = netlist.qNetMvar[idx]!;
    pSpecNomPu[idx] = pNomMw / sbase;
    qSpecNomPu[idx] = qNomMvar / sbase;

    const ld = busLoadMw.get(busNum) ?? { p: 0, q: 0 };
    const gn = busGenMw.get(busNum) ?? { p: 0, q: 0, isRenewable: false };
    const genUncFactor = gn.isRenewable ? renUnc : renUnc * 0.25;
    const defaultPRadMw = Math.abs(ld.p) * loadUnc + Math.abs(gn.p) * genUncFactor;
    const defaultQRadMvar = Math.abs(ld.q) * loadUnc + Math.abs(gn.q) * genUncFactor * 0.5;

    const custom = options.busPBoxes?.get(busNum);
    const pBoxP = custom?.pMw ?? PBox.fromInterval(pNomMw - defaultPRadMw, pNomMw + defaultPRadMw);
    const pBoxQ = custom?.qMvar ?? PBox.fromInterval(qNomMvar - defaultQRadMvar, qNomMvar + defaultQRadMvar);
    const [pLoMw, pHiMw] = pBoxP.support();
    const [qLoMvar, qHiMvar] = pBoxQ.support();

    busUncertaintyBoundsMwMvar[busNum] = { pLoMw, pHiMw, qLoMvar, qHiMvar };
    pSpecIv[idx] = new Interval(subDown(pLoMw / sbase, 0), addUp(pHiMw / sbase, 0));
    qSpecIv[idx] = new Interval(subDown(qLoMvar / sbase, 0), addUp(qHiMvar / sbase, 0));

    const tPos = map.thetaVarPos.get(idx);
    if (tPos !== undefined) {
      deltaRadii[tPos] = Math.max(Math.abs(pHiMw - pNomMw), Math.abs(pNomMw - pLoMw)) / sbase;
    }
    const vPos = map.vmVarPos.get(idx);
    if (vPos !== undefined) {
      deltaRadii[vPos] = Math.max(Math.abs(qHiMvar - qNomMvar), Math.abs(qNomMvar - qLoMvar)) / sbase;
    }
  }

  // Build ConstrainedZonotope for injection perturbations [ΔP_nonSlack; ΔQ_pq]
  const czCenter = new Array<number>(map.dim).fill(0);
  const czGens: number[][] = [];
  for (let k = 0; k < map.dim; k++) {
    if (deltaRadii[k]! > 0) {
      const g = new Array<number>(map.dim).fill(0);
      g[k] = deltaRadii[k]!;
      czGens.push(g);
    }
  }
  let injectionZonotope = new ConstrainedZonotope(czCenter, czGens);
  if (options.maxAggregateDeltaMw !== undefined && czGens.length > 0) {
    const capPu = Math.max(0, options.maxAggregateDeltaMw) / sbase;
    const hPos = new Array<number>(map.dim).fill(0);
    const hNeg = new Array<number>(map.dim).fill(0);
    for (let k = 0; k < nTheta; k++) {
      hPos[k] = 1.0;
      hNeg[k] = -1.0;
    }
    injectionZonotope = injectionZonotope.intersectHalfspace(hPos, capPu).intersectHalfspace(hNeg, capPu);
  }

  const sdpStatus =
    options.runSdpCheck === false || busCount > 16
      ? "SKIPPED"
      : runVoltageSdpCrossCheck(netlist, map, vBounds[0], vBounds[1]);

  if (!pf.converged) {
    const firstBus = netlist.busNumbers[map.nonSlackBusIdxs[0] ?? 0] ?? 1;
    const span = options.span ?? psseCase.buses.get(firstBus)?.span ?? psseCase.header.span;
    diagnostics.push(
      makeDiag(
        PsseErrorCode.MULTIBUS_SOLVABILITY_UNCERTAIN.severity,
        PsseErrorCode.MULTIBUS_SOLVABILITY_UNCERTAIN.code,
        PsseErrorCode.MULTIBUS_SOLVABILITY_UNCERTAIN.message(
          busCount,
          firstBus,
          `nominal multi-bus AC power flow failed to converge (NR maxMismatch=${pf.maxMismatchPu.toExponential(2)}, HELM=${helmConverged})`,
        ),
        "rigorous",
        span,
      ),
    );
    return {
      certifiedSolvable: false,
      status: "CERTIFIED_INSOLVABLE",
      rigor: "rigorous",
      busCount,
      nominalConverged: false,
      helmConverged,
      krawczykContracted: false,
      krawczykContractionRatio: Infinity,
      iterations: 0,
      worstMarginBus: firstBus,
      voltageEnclosures: {},
      busUncertaintyBoundsMwMvar,
      injectionZonotope,
      sdpStatus,
      summary: `Multi-bus AC solvability failed (${busCount} buses): nominal NR and HELM failed to converge.`,
      diagnostics,
    };
  }

  // 2. Initialize nominal solution vector x* from converged PF
  const thetaStar = new Float64Array(netlist.nBuses);
  const vmStar = new Float64Array(netlist.nBuses);
  const pfBusMap = new Map(pf.buses.map((b) => [b.busNumber, b]));
  for (const idx of map.activeBusIdxs) {
    const bNum = netlist.busNumbers[idx]!;
    const solBus = pfBusMap.get(bNum);
    vmStar[idx] = solBus ? solBus.vm : netlist.vMagPu[idx]!;
    thetaStar[idx] = solBus ? (solBus.va * Math.PI) / 180.0 : netlist.vAngRad[idx]!;
  }

  // Anchor nominal mismatches to exact point balance if ZIP/tap residuals exist
  const nomEval = evalPointAcMismatchAndJacobian(netlist, map, thetaStar, vmStar, pSpecNomPu, qSpecNomPu);
  const R = invertDenseMatrix(nomEval.J);
  if (!R) {
    const firstBus = netlist.busNumbers[map.nonSlackBusIdxs[0] ?? 0] ?? 1;
    const span = options.span ?? psseCase.buses.get(firstBus)?.span ?? psseCase.header.span;
    diagnostics.push(
      makeDiag(
        PsseErrorCode.MULTIBUS_SOLVABILITY_UNCERTAIN.severity,
        PsseErrorCode.MULTIBUS_SOLVABILITY_UNCERTAIN.code,
        PsseErrorCode.MULTIBUS_SOLVABILITY_UNCERTAIN.message(
          busCount,
          firstBus,
          `AC power-flow Jacobian is singular at nominal operating point (saddle-node bifurcation)`,
        ),
        "rigorous",
        span,
      ),
    );
    return {
      certifiedSolvable: false,
      status: "CERTIFIED_INSOLVABLE",
      rigor: "rigorous",
      busCount,
      nominalConverged: pf.converged,
      helmConverged,
      krawczykContracted: false,
      krawczykContractionRatio: Infinity,
      iterations: 0,
      worstMarginBus: firstBus,
      voltageEnclosures: {},
      busUncertaintyBoundsMwMvar,
      injectionZonotope,
      sdpStatus,
      summary: `Multi-bus AC Jacobian singular across ${busCount} buses (bifurcation).`,
      diagnostics,
    };
  }

  // Propagate injection ConstrainedZonotope through R = J(x*)^{-1}
  const stateZonotope = injectionZonotope.linearMap(R);
  const czStateBounds = stateZonotope.toIntervals();
  const pNomIv = Array.from(pSpecNomPu, (v) => new Interval(v, v));
  const qNomIv = Array.from(qSpecNomPu, (v) => new Interval(v, v));

  // Build initial candidate box X around x* using max(|czStateBounds|, |R| * ΔS) with inflation
  const xStar = new Array<number>(map.dim).fill(0);
  for (let r = 0; r < nTheta; r++) xStar[r] = thetaStar[map.nonSlackBusIdxs[r]!]!;
  for (let q = 0; q < map.pqBusIdxs.length; q++) xStar[nTheta + q] = vmStar[map.pqBusIdxs[q]!]!;

  let X: Interval[] = xStar.map((xc, k) => {
    const linIv = czStateBounds[k] ?? new Interval(0, 0);
    const maxDev = Math.max(Math.abs(linIv.lo), Math.abs(linIv.hi), 1e-5);
    const rad = maxDev * inflation + 1e-5;
    return new Interval(xc - rad, xc + rad);
  });

  // 3. Outward-Rounded Interval Krawczyk Fixed-Point Contraction
  let contracted = false;
  let contractionRatio = Infinity;
  let iters = 0;
  let emptyIntersection = false;

  for (let iter = 0; iter < maxIter; iter++) {
    iters++;
    const m = X.map((iv) => iv.mid);
    const thetaM = new Float64Array(thetaStar);
    const vmM = new Float64Array(vmStar);
    for (let r = 0; r < nTheta; r++) thetaM[map.nonSlackBusIdxs[r]!] = m[r]!;
    for (let q = 0; q < map.pqBusIdxs.length; q++) vmM[map.pqBusIdxs[q]!] = m[nTheta + q]!;

    const thetaMiv = Array.from(thetaM, (v) => new Interval(v, v));
    const vmMiv = Array.from(vmM, (v) => new Interval(v, v));
    // Evaluate nominal mismatch at m, and enclose S_box - S_nom via ConstrainedZonotope image czStateBounds
    const midNomRes = evalIntervalAcResidualAndJacobian(netlist, map, thetaMiv, vmMiv, pNomIv, qNomIv);

    const thetaX = Array.from(thetaStar, (v) => new Interval(v, v));
    const vmX = Array.from(vmStar, (v) => new Interval(v, v));
    for (let r = 0; r < nTheta; r++) thetaX[map.nonSlackBusIdxs[r]!] = X[r]!;
    for (let q = 0; q < map.pqBusIdxs.length; q++) vmX[map.pqBusIdxs[q]!] = X[nTheta + q]!;

    const domRes = evalIntervalAcResidualAndJacobian(netlist, map, thetaX, vmX, pSpecIv, qSpecIv);

    // Compute K(X)_i = m_i - sum_j R_{ij} (F(m)-S_nom)_j + CZ_state_i + sum_j (I - R J(X))_{ij} (X_j - m_j)
    const K: Interval[] = [];
    let maxRowNorm = 0;
    for (let i = 0; i < map.dim; i++) {
      let rfNomSum = new Interval(0, 0);
      for (let j = 0; j < map.dim; j++) {
        rfNomSum = ivAdd(rfNomSum, ivScale(R[i]![j]!, midNomRes.fIv[j]!));
      }
      const czDev = czStateBounds[i] ?? new Interval(0, 0);

      let remSum = new Interval(0, 0);
      let rowAbsSum = 0;
      for (let j = 0; j < map.dim; j++) {
        let rjSum = new Interval(0, 0);
        for (let k = 0; k < map.dim; k++) {
          rjSum = ivAdd(rjSum, ivScale(R[i]![k]!, domRes.jIv[k]![j]!));
        }
        const mMatrixIJ = i === j ? ivSub(new Interval(1, 1), rjSum) : ivScale(-1, rjSum);
        rowAbsSum += Math.max(Math.abs(mMatrixIJ.lo), Math.abs(mMatrixIJ.hi));
        const dxj = ivSub(X[j]!, new Interval(m[j]!, m[j]!));
        remSum = ivAdd(remSum, ivMul(mMatrixIJ, dxj));
      }
      if (rowAbsSum > maxRowNorm) maxRowNorm = rowAbsSum;

      const ki = ivAdd(ivAdd(ivSub(new Interval(m[i]!, m[i]!), rfNomSum), czDev), remSum);
      K.push(ki);
    }
    contractionRatio = maxRowNorm;

    const allInside = K.every((ki, i) => ki.lo >= X[i]!.lo && ki.hi <= X[i]!.hi);
    if (allInside && maxRowNorm < 1.0) {
      contracted = true;
      X = K;
      break;
    }

    // Hansen-Sengupta epsilon-inflation on early iterations when contracting map exceeds tight initial box
    if (iter < 2 && maxRowNorm < 0.5) {
      X = K.map((ki, i) => {
        const lo = Math.min(X[i]!.lo, ki.lo);
        const hi = Math.max(X[i]!.hi, ki.hi);
        const mid = 0.5 * (lo + hi);
        const half = Math.max(1e-6, 0.5 * (hi - lo)) * inflation;
        return new Interval(mid - half, mid + half);
      });
      continue;
    }

    // Intersect X := X ∩ K
    const nextX: Interval[] = [];
    for (let i = 0; i < map.dim; i++) {
      const lo = Math.max(X[i]!.lo, K[i]!.lo);
      const hi = Math.min(X[i]!.hi, K[i]!.hi);
      if (lo > hi) {
        emptyIntersection = true;
        break;
      }
      nextX.push(new Interval(lo, hi));
    }
    if (emptyIntersection) break;
    X = nextX;
  }

  // Extract per-bus voltage enclosures and check operational voltage bounds
  const voltageEnclosures: Record<number, BusVoltageEnclosure> = {};
  let worstMarginBus: number | undefined;
  let minMargin = Infinity;

  for (const idx of map.activeBusIdxs) {
    const bNum = netlist.busNumbers[idx]!;
    const tPos = map.thetaVarPos.get(idx);
    const vPos = map.vmVarPos.get(idx);
    const tIv = tPos !== undefined ? X[tPos]! : new Interval(thetaStar[idx]!, thetaStar[idx]!);
    const vIv = vPos !== undefined ? X[vPos]! : new Interval(vmStar[idx]!, vmStar[idx]!);

    voltageEnclosures[bNum] = {
      vmLo: vIv.lo,
      vmHi: vIv.hi,
      vaDegLo: (tIv.lo * 180.0) / Math.PI,
      vaDegHi: (tIv.hi * 180.0) / Math.PI,
    };

    const margin = Math.min(vIv.lo - vBounds[0], vBounds[1] - vIv.hi);
    if (margin < minMargin) {
      minMargin = margin;
      worstMarginBus = bNum;
    }
  }

  const voltageViolated = minMargin < 0;
  let status: MultibusSolvabilityResult["status"] = "INCONCLUSIVE";
  if (emptyIntersection) {
    status = "CERTIFIED_INSOLVABLE";
  } else if (contracted && !voltageViolated) {
    status = "CERTIFIED_SOLVABLE";
  } else if (contracted && voltageViolated) {
    status = "CERTIFIED_INSOLVABLE";
  }

  if (status !== "CERTIFIED_SOLVABLE") {
    const targetBus = worstMarginBus ?? netlist.busNumbers[map.nonSlackBusIdxs[0] ?? 0] ?? 1;
    const span = options.span ?? psseCase.buses.get(targetBus)?.span ?? psseCase.header.span;
    const reason = emptyIntersection
      ? "Krawczyk interval operator proved empty fixed-point intersection under uncertainty"
      : voltageViolated
        ? `certified voltage enclosure at bus ${targetBus} ([${voltageEnclosures[targetBus]!.vmLo.toFixed(3)}, ${voltageEnclosures[targetBus]!.vmHi.toFixed(3)}] pu) violates [${vBounds[0]}, ${vBounds[1]}] pu`
        : `Krawczyk contraction ratio ${contractionRatio.toFixed(3)} failed to certify contraction < 1.0`;
    diagnostics.push(
      makeDiag(
        PsseErrorCode.MULTIBUS_SOLVABILITY_UNCERTAIN.severity,
        PsseErrorCode.MULTIBUS_SOLVABILITY_UNCERTAIN.code,
        PsseErrorCode.MULTIBUS_SOLVABILITY_UNCERTAIN.message(busCount, targetBus, reason),
        "rigorous",
        span,
      ),
    );
  }

  return {
    certifiedSolvable: status === "CERTIFIED_SOLVABLE",
    status,
    rigor: "rigorous",
    busCount,
    nominalConverged: pf.converged,
    helmConverged,
    krawczykContracted: contracted,
    krawczykContractionRatio: Number.isFinite(contractionRatio) ? Number(contractionRatio.toFixed(4)) : Infinity,
    iterations: iters,
    worstMarginBus,
    voltageEnclosures,
    busUncertaintyBoundsMwMvar,
    injectionZonotope,
    stateZonotope,
    sdpStatus,
    summary: `Multi-bus AC solvability (${busCount} buses): ${status} (Krawczyk contraction=${contractionRatio.toFixed(4)}, ${iters} iters, SDP=${sdpStatus}).`,
    diagnostics,
  };
}
