// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * High-Performance AC Power Flow Solver for PSS/E Base Cases.
 *
 * Implements:
 *   1. Full AC Newton-Raphson (NR) algorithm with analytical Jacobian assembly.
 *   2. Fast Decoupled Power Flow (FDPF, XB formulation) for rapid convergence.
 *   3. Generator reactive power (Q-limit) clamping and PV-to-PQ bus switching.
 *   4. Branch complex power flow calculation (Pij, Qij, Pji, Qji) and thermal loading.
 */

import type { FmiLsRmsCompanionInstance } from "@modelscript/exchange";
import {
  computeAmdOrdering,
  luFactorFlat,
  luSolveFlat,
  solveDenseLinear,
  solveLinearSystemSparse,
  solveSparseCCS,
  sparseLuAnalyze,
  sparseLuFactor,
  sparseLuRefactorize,
  sparseLuSolve,
  SparseTripletBuilder,
  Variability,
  type SparseCCSMatrix,
  type SparseLU,
} from "@modelscript/runtime";
import { simulateArena } from "@modelscript/simulate";
import {
  verifyCriticalClearingBarrier,
  verifyPsseTrajectoryStl,
  type PsseStlVerifyOptions,
} from "../analysis/formal-grid-checks.js";
import {
  createWasmDyrBatchSession,
  instantiateWasmDyrModelsForCase,
  type PsseLinkedDynamicInstance,
} from "../catalog/wasm-dyr-loader.js";
import { lowerPsseToDae } from "../dae/psse-to-dae.js";
import { reduceNodeBreakerToBuses } from "../netlist/node-breaker.js";
import {
  computeTransformerBranchFlows,
  extractPowerFlowNetlist,
  extractPowerFlowNetlistFromSoa,
  type PowerFlowNetlist,
} from "../netlist/powerflow-netlist.js";
import { parseRaw } from "../parser/raw-parser.js";
import { allocateWasmSoaArena, parseRawToSoa, type PsseSoaTables } from "../parser/raw-soa.js";
import { resolveDyrModelSchema } from "../schema/index.js";
import type {
  PsseCase,
  PsseConCase,
  PsseDiagnostic,
  PsseSeqCase,
  SwitchedShuntRecord,
  TransformerRecord,
} from "../types.js";
import { solveHelmPowerFlow } from "./helm-powerflow.js";
import { detectElectricalIslands, solveMultiIslandPowerFlow } from "./island-solver.js";
import type { PsseWasmMachinaDllRunner } from "./usr-dll-runner.js";

export interface PowerFlowOptions {
  /** Numerical algorithm to execute (default: "newton_raphson"). */
  algorithm?: "newton_raphson" | "fast_decoupled" | "helm";
  /** Maximum allowable non-linear iterations (default: 25). */
  maxIterations?: number;
  /** Convergence tolerance for max active/reactive mismatch in p.u. (default: 1e-4). */
  tolerance?: number;
  /** Enforce generator reactive power limits (default: true). */
  enforceQLimits?: boolean;
  /** Enable outer discrete ULTC transformer tap & phase-shifter adjustment loop (default: true). */
  adjustTaps?: boolean | undefined;
  /** Enable outer discrete switched-shunt voltage deadband stepping loop (default: true). */
  adjustSwitchedShunts?: boolean | undefined;
  /** Distribute slack active-power mismatch proportionally across online non-slack generators (default: false). */
  distributedSlack?: boolean | undefined;
  /** Automatically partition multi-island or disconnected grids via island-solver (default: false). */
  autoIslandPartition?: boolean | undefined;
  /** Enforce scheduled area MW interchange via area swing generators (default: false). */
  areaInterchange?: boolean | undefined;
  /** Enforce generator remote-bus voltage regulation via `ireg` (default: true). */
  remoteVoltageControl?: boolean | undefined;
  /** Optional Newton step damping factor in `(0, 1]` (default: `1.0`). */
  dampingFactor?: number | undefined;
  /** Low-voltage ZIP load rolloff threshold `PQBRAK` in p.u. (default: `0.5`). */
  pqbrak?: number | undefined;
  /** Optional per-iteration callback reporting the current mismatch before the solver step. */
  onIteration?: ((info: { iteration: number; maxMismatchPu: number }) => void) | undefined;
  /** Internal callback delivering the post-outer-control working `PsseCase` (taps/shunts/dispatch) when converged. */
  onAdjustedCase?: ((adjustedCase: PsseCase) => void) | undefined;
}

export interface BusPowerFlowResult {
  busNumber: number;
  name: string;
  baseKv: number;
  type: "PQ" | "PV" | "Slack";
  vm: number; // Voltage magnitude in p.u.
  va: number; // Voltage phase angle in degrees
  pgMw: number;
  qgMvar: number;
  plMw: number;
  qlMvar: number;
}

export interface BranchPowerFlowResult {
  fromBus: number;
  toBus: number;
  ckt: string;
  pFromMw: number;
  qFromMvar: number;
  pToMw: number;
  qToMvar: number;
  lossMw: number;
  lossMvar: number;
  mvaFlow: number;
  rateMva?: number | undefined;
  loadingPercent?: number | undefined;
}

export interface PowerFlowSolution {
  converged: boolean;
  iterations: number;
  maxMismatchPu: number;
  algorithm: string;
  totalGenMw: number;
  totalGenMvar: number;
  totalLoadMw: number;
  totalLoadMvar: number;
  totalLossMw: number;
  totalLossMvar: number;
  buses: BusPowerFlowResult[];
  branches: BranchPowerFlowResult[];
  controlSummary?:
    | {
        tapAdjustments: number;
        shuntAdjustments: number;
        distributedSlackPasses: number;
        islandsSolved?: number | undefined;
      }
    | undefined;
}

/**
 * Solves linear system A * x = b in-place using `@modelscript/runtime` WASM dense solver
 * (`8 <= n <= 48`), WASM linear-memory dense LU (`n < 8`), or sparse CCS LU with partial pivoting.
 */
function solveLinearSystem(A: Float64Array, b: Float64Array, n: number): boolean {
  if (n >= 8 && n <= 48) {
    try {
      const x = solveDenseLinear(A, b, n);
      for (let i = 0; i < n; i++) {
        if (!Number.isFinite(x[i]!)) return false;
      }
      b.set(x);
      return true;
    } catch {
      // Fallback to sparse solver on singular or uninitialized WASM kernel
    }
  } else if (n > 0 && n < 8) {
    try {
      const fact = luFactorFlat(A.slice(0, n * n), n);
      luSolveFlat(fact, b);
      for (let i = 0; i < n; i++) {
        if (!Number.isFinite(b[i]!)) return false;
      }
      return true;
    } catch {
      // Fallback to sparse solver on singular or uninitialized WASM kernel
    }
  }
  return solveLinearSystemSparse(A, b, n, { sparseThreshold: 30 });
}

type PowerFlowSource = { kind: "case"; psseCase: PsseCase } | { kind: "soa"; soa: PsseSoaTables };

function cloneCaseForOuterControl(psseCase: PsseCase): {
  workCase: PsseCase;
  busMap: Map<number, import("../types.js").BusRecord>;
  transformers: TransformerRecord[];
  switchedShunts: SwitchedShuntRecord[];
  generators: import("../types.js").GeneratorRecord[];
} {
  const busMap = new Map<number, import("../types.js").BusRecord>();
  for (const [k, b] of psseCase.buses) {
    busMap.set(k, { ...b });
  }
  const transformers = psseCase.transformers.map((t) => ({ ...t }));
  const switchedShunts = psseCase.switchedShunts.map((s) => ({ ...s }));
  const generators = psseCase.generators.map((g) => ({ ...g }));
  const workCase: PsseCase = {
    ...psseCase,
    buses: busMap,
    transformers,
    switchedShunts,
    generators,
  };
  return { workCase, busMap, transformers, switchedShunts, generators };
}

function collectSwitchedShuntDiscreteSteps(sw: SwitchedShuntRecord): number[] {
  const blocks: Array<[number, number]> = [
    [sw.n1, sw.b1],
    [sw.n2 ?? 0, sw.b2 ?? 0],
    [sw.n3 ?? 0, sw.b3 ?? 0],
    [sw.n4 ?? 0, sw.b4 ?? 0],
    [sw.n5 ?? 0, sw.b5 ?? 0],
    [sw.n6 ?? 0, sw.b6 ?? 0],
    [sw.n7 ?? 0, sw.b7 ?? 0],
    [sw.n8 ?? 0, sw.b8 ?? 0],
  ];
  const steps: number[] = [0];
  for (const [cntRaw, bStep] of blocks) {
    const cnt = Math.max(0, Math.trunc(cntRaw));
    if (cnt === 0 || !Number.isFinite(bStep) || Math.abs(bStep) < 1e-9) continue;
    const prevLen = steps.length;
    for (let s = 1; s <= cnt; s++) {
      for (let idx = 0; idx < prevLen; idx++) {
        steps.push(steps[idx]! + s * bStep);
      }
    }
  }
  const unique = Array.from(new Set(steps.map((v) => Number(v.toFixed(6))))).sort((a, b) => a - b);
  return unique.length > 0 ? unique : [sw.binit];
}

type VscDcExtended = import("../types.js").VscDcRecord & {
  pTransferMw?: number | undefined;
  pset?: number | undefined;
  dcset?: number | undefined;
  dcset1?: number | undefined;
  dcset2?: number | undefined;
  type1?: number | undefined;
  type2?: number | undefined;
  mode1?: number | undefined;
  mode2?: number | undefined;
  acset1?: number | undefined;
  acset2?: number | undefined;
  qset1?: number | undefined;
  qset2?: number | undefined;
  vschd?: number | undefined;
  vdc?: number | undefined;
  aloss1?: number | undefined;
  aloss2?: number | undefined;
  bloss1?: number | undefined;
  bloss2?: number | undefined;
  maxq1?: number | undefined;
  minq1?: number | undefined;
  maxq2?: number | undefined;
  minq2?: number | undefined;
};

function hydrateVscDcFields(vscRaw: import("../types.js").VscDcRecord): VscDcExtended {
  const base = vscRaw as VscDcExtended;
  const parseLine = (line: string | undefined): number[] | undefined => {
    if (!line) return undefined;
    const toks = line
      .trim()
      .split(/[\s,]+/)
      .filter(Boolean);
    return toks.length >= 2 ? toks.map((t) => Number(t)) : undefined;
  };
  const c1 = parseLine(vscRaw.conv1Line);
  const c2 = parseLine(vscRaw.conv2Line);
  const num = (existing: number | undefined, arr: number[] | undefined, idx: number): number | undefined =>
    existing !== undefined && Number.isFinite(existing)
      ? existing
      : arr && arr[idx] !== undefined && Number.isFinite(arr[idx])
        ? arr[idx]
        : undefined;
  return {
    ...base,
    ibus1: num(base.ibus1, c1, 0),
    type1: num(base.type1, c1, 1),
    mode1: num(base.mode1, c1, 2),
    dcset1: num(base.dcset1, c1, 3),
    acset1: num(base.acset1, c1, 4),
    aloss1: num(base.aloss1, c1, 5),
    bloss1: num(base.bloss1, c1, 6),
    maxq1: num(base.maxq1, c1, 11),
    minq1: num(base.minq1, c1, 12),
    ibus2: num(base.ibus2, c2, 0),
    type2: num(base.type2, c2, 1),
    mode2: num(base.mode2, c2, 2),
    dcset2: num(base.dcset2, c2, 3),
    acset2: num(base.acset2, c2, 4),
    aloss2: num(base.aloss2, c2, 5),
    bloss2: num(base.bloss2, c2, 6),
    maxq2: num(base.maxq2, c2, 11),
    minq2: num(base.minq2, c2, 12),
  };
}

function computeVscDcTerminalLoads(
  vscRaw: import("../types.js").VscDcRecord,
  workCase: PsseCase,
  sbase: number,
  vmByBus?: Map<number, number>,
  prevLoads?: Map<string, { pl: number; ql: number }>,
): { ibus1?: number | undefined; ibus2?: number | undefined; p1: number; q1: number; p2: number; q2: number } {
  const vsc = hydrateVscDcFields(vscRaw);
  const bus1 = vsc.ibus1 ? workCase.buses.get(vsc.ibus1) : undefined;
  const bus2 = vsc.ibus2 ? workCase.buses.get(vsc.ibus2) : undefined;

  // Determine scheduled active power transfer (MW) from VscDcRecord fields or DYR metadata
  let pTransfer: number;
  if (vsc.pTransferMw !== undefined && Number.isFinite(vsc.pTransferMw)) {
    pTransfer = vsc.pTransferMw;
  } else if (vsc.pset !== undefined && Number.isFinite(vsc.pset)) {
    pTransfer = vsc.pset;
  } else if (vsc.dcset !== undefined && Number.isFinite(vsc.dcset)) {
    pTransfer = vsc.dcset;
  } else if (vsc.type1 === 2 && vsc.dcset1 !== undefined && Number.isFinite(vsc.dcset1)) {
    pTransfer = vsc.dcset1;
  } else if (vsc.type2 === 2 && vsc.dcset2 !== undefined && Number.isFinite(vsc.dcset2)) {
    pTransfer = -vsc.dcset2;
  } else if (vsc.dcset2 !== undefined && Number.isFinite(vsc.dcset2)) {
    pTransfer = -vsc.dcset2;
  } else if (vsc.dcset1 !== undefined && Number.isFinite(vsc.dcset1)) {
    pTransfer = vsc.dcset1;
  } else {
    // Derive nominal MW transfer from VSC record participation f1 / sbase and angle difference if unstated
    const fScale = vsc.f1 !== undefined && vsc.f1 > 0 ? vsc.f1 : 1.0;
    const va1 = bus1 ? (bus1.va * Math.PI) / 180.0 : 0.0;
    const va2 = bus2 ? (bus2.va * Math.PI) / 180.0 : 0.0;
    const dAng = va1 - va2;
    pTransfer = Math.abs(dAng) > 1e-3 ? sbase * fScale * Math.sin(dAng) : sbase * fScale;
  }

  const vdcKv = Math.max(
    1.0,
    Math.abs(
      vsc.vdc ??
        vsc.vschd ??
        (vsc.type1 === 1 ? vsc.dcset1 : undefined) ??
        (vsc.type2 === 1 ? vsc.dcset2 : undefined) ??
        300.0,
    ),
  );
  const iDcKa = pTransfer / vdcKv;
  const fixedLoss = Math.max(0.0, vsc.aloss1 ?? 0.0) + Math.max(0.0, vsc.aloss2 ?? 0.0);
  const linLoss = (Math.max(0.0, vsc.bloss1 ?? 0.0) + Math.max(0.0, vsc.bloss2 ?? 0.0)) * Math.abs(iDcKa);
  const rLoss = iDcKa * iDcKa * Math.max(0.0, vsc.rdc);
  const pLossMw = fixedLoss + linLoss + rLoss;

  let p1: number;
  let p2: number;
  if (vsc.type2 === 2 && vsc.type1 === 1 && vsc.dcset2 !== undefined) {
    // Converter 2 controls P into DC link (`dcset2`), converter 1 balances DC bus + losses
    p2 = vsc.dcset2;
    p1 = -(vsc.dcset2 - pLossMw);
  } else {
    p1 = pTransfer;
    p2 = -(pTransfer - pLossMw);
  }

  const computeConverterQ = (
    busNum: number,
    key: string,
    mode: number | undefined,
    acset: number | undefined,
    qset: number | undefined,
    qMin: number | undefined,
    qMax: number | undefined,
  ): number => {
    const lo = qMin ?? -sbase * 2.0;
    const hi = qMax ?? sbase * 2.0;
    if (mode === 2 && acset !== undefined && Number.isFinite(acset)) {
      return -Math.max(lo, Math.min(hi, acset));
    }
    if (qset !== undefined && Number.isFinite(qset)) {
      return -Math.max(lo, Math.min(hi, qset));
    }
    if ((mode === 1 || acset !== undefined) && vmByBus) {
      const vTarget = acset !== undefined && acset > 0 ? acset : (workCase.buses.get(busNum)?.vm ?? 1.0);
      const vMeas = vmByBus.get(busNum);
      if (vMeas !== undefined) {
        const prevQInj = -(prevLoads?.get(key)?.ql ?? 0.0);
        const kVac = 5.0 * sbase;
        const nextQInj = Math.max(lo, Math.min(hi, prevQInj + 0.5 * kVac * (vTarget - vMeas)));
        return -nextQInj;
      }
    }
    return 0.0;
  };

  const q1 = computeConverterQ(
    vsc.ibus1!,
    `VSC:${vsc.name}:1:${vsc.ibus1}`,
    vsc.mode1,
    vsc.acset1,
    vsc.qset1,
    vsc.minq1,
    vsc.maxq1,
  );
  const q2 = computeConverterQ(
    vsc.ibus2!,
    `VSC:${vsc.name}:2:${vsc.ibus2}`,
    vsc.mode2,
    vsc.acset2,
    vsc.qset2,
    vsc.minq2,
    vsc.maxq2,
  );

  return { ibus1: vsc.ibus1, ibus2: vsc.ibus2, p1, q1, p2, q2 };
}

function stampHvdcConverterLoads(
  workCase: PsseCase,
  sbase: number,
  tolPu: number,
  vmByBus?: Map<number, number>,
  prevLoads?: Map<string, { pl: number; ql: number }>,
): { changed: boolean; currentLoads: Map<string, { pl: number; ql: number }> } {
  workCase.loads = workCase.loads.filter((l) => l.id !== "DC");
  const currentLoads = new Map<string, { pl: number; ql: number }>();
  let changed = false;

  const pushDcLoad = (key: string, busNum: number, pl: number, ql: number) => {
    const prev = prevLoads?.get(key);
    if (!prev || Math.abs(pl - prev.pl) / sbase > tolPu || Math.abs(ql - prev.ql) / sbase > tolPu) {
      changed = true;
    }
    currentLoads.set(key, { pl, ql });
    workCase.loads.push({
      i: busNum,
      id: "DC",
      status: 1,
      area: 1,
      zone: 1,
      pl,
      ql,
      ip: 0,
      iq: 0,
      yp: 0,
      yq: 0,
      owner: 1,
      scale: 0,
      intrct: 0,
    });
  };

  for (let idx = 0; idx < workCase.twoTerminalDc.length; idx++) {
    const dc = workCase.twoTerminalDc[idx]!;
    if (dc.mdc === 0 || !dc.ipr || !dc.ipi) continue;
    const vdc = Math.max(1.0, Math.abs(dc.vschd));
    const pRectMw = dc.mdc === 1 ? dc.setvl : (dc.setvl * vdc) / 1000.0;
    const iDcKa = pRectMw / vdc;
    const pLossMw = iDcKa * iDcKa * Math.max(0, dc.rdc);
    const pInvMw = pRectMw - pLossMw;
    const dcTag = dc.name ?? String(dc.i || idx);
    pushDcLoad(`2T:${dcTag}:R:${dc.ipr}`, dc.ipr, pRectMw, Math.abs(pRectMw) * 0.4);
    pushDcLoad(`2T:${dcTag}:I:${dc.ipi}`, dc.ipi, -pInvMw, Math.abs(pInvMw) * 0.4);
  }

  for (const vsc of workCase.vscDc) {
    if (vsc.mdc === 0) continue;
    const { ibus1, ibus2, p1, q1, p2, q2 } = computeVscDcTerminalLoads(vsc, workCase, sbase, vmByBus, prevLoads);
    if (!ibus1 || !ibus2) continue;
    pushDcLoad(`VSC:${vsc.name}:1:${ibus1}`, ibus1, p1, q1);
    pushDcLoad(`VSC:${vsc.name}:2:${ibus2}`, ibus2, p2, q2);
  }

  return { changed, currentLoads };
}

/**
 * Solves the non-linear AC Power Flow equations for a PSS/E base case.
 * Includes ZIP low-voltage C1 regularization, Iwamoto-style backtracking,
 * outer ULTC/switched-shunt discrete control loops with hysteresis, optional distributed slack,
 * automatic island partitioning, and automatic HELM fallback when `options.algorithm` is unset and `N <= 500`.
 */
export function solvePowerFlow(psseCase: PsseCase, options: PowerFlowOptions = {}): PowerFlowSolution {
  if (psseCase.substations && psseCase.substations.length > 0) {
    psseCase = reduceNodeBreakerToBuses(psseCase).reducedCase;
  }
  if (options.algorithm === "helm") {
    return solveHelmPowerFlow(psseCase, options);
  }

  if (options.autoIslandPartition) {
    const islands = detectElectricalIslands(psseCase);
    if (islands.length > 1 || (islands.length === 1 && islands[0]!.slackBusNumber === undefined)) {
      const multiSol = solveMultiIslandPowerFlow(psseCase, { ...options, autoIslandPartition: false });
      return {
        ...multiSol,
        controlSummary: {
          tapAdjustments: 0,
          shuntAdjustments: 0,
          distributedSlackPasses: 0,
          islandsSolved: multiSol.activeIslands,
        },
      };
    }
  }

  const doTaps =
    (options.adjustTaps ?? true) &&
    psseCase.transformers.some(
      (t) => t.stat !== 0 && (Math.abs(t.cod1) === 1 || Math.abs(t.cod1) === 3) && t.vma1 > t.vmi1 && t.rma1 > t.rmi1,
    );
  const doShunts =
    (options.adjustSwitchedShunts ?? true) &&
    psseCase.switchedShunts.some((s) => s.stat === 1 && s.modsw !== 0 && s.vswhi > s.vswlo);
  const doDistSlack = options.distributedSlack === true;
  const doAreaInterchange = options.areaInterchange === true && psseCase.areas.length > 0;
  const doRemoteV =
    (options.remoteVoltageControl ?? true) &&
    psseCase.generators.some((g) => g.stat === 1 && g.ireg > 0 && g.ireg !== g.i && psseCase.buses.has(g.ireg));
  const doHvdc =
    psseCase.twoTerminalDc.some((d) => d.mdc !== 0 && (d.ipr ?? 0) > 0 && (d.ipi ?? 0) > 0) ||
    psseCase.vscDc.some((v) => v.mdc !== 0 && (v.ibus1 ?? 0) > 0 && (v.ibus2 ?? 0) > 0);

  if (!doTaps && !doShunts && !doDistSlack && !doAreaInterchange && !doRemoteV && !doHvdc) {
    const netlist = extractPowerFlowNetlist(psseCase);
    let sol = solvePowerFlowFromNetlist(netlist, options, { kind: "case", psseCase });
    if (sol.converged && options.onAdjustedCase) {
      options.onAdjustedCase(psseCase);
    }
    if (!sol.converged && options.algorithm === undefined) {
      if (netlist.nBuses <= 500) {
        try {
          const helmSol = solveHelmPowerFlow(psseCase, options);
          if (helmSol.converged || helmSol.maxMismatchPu < sol.maxMismatchPu) {
            if (helmSol.converged && options.onAdjustedCase) {
              options.onAdjustedCase(psseCase);
            }
            return { ...helmSol, algorithm: "newton_raphson+helm_fallback" };
          }
        } catch {
          // Retain NR solution if HELM encounters an ungrounded/disconnected singularity
        }
      } else if (!options.autoIslandPartition) {
        // Large-grid fallback (N > 500): multi-island partitioning if disconnected
        const islands = detectElectricalIslands(psseCase);
        if (islands.length > 1 || (islands.length === 1 && islands[0]!.slackBusNumber === undefined)) {
          const multiSol = solveMultiIslandPowerFlow(psseCase, { ...options, autoIslandPartition: false });
          if (multiSol.converged || multiSol.maxMismatchPu < sol.maxMismatchPu) {
            return { ...multiSol, algorithm: "newton_raphson+island_fallback" };
          }
        }
      }
      if (!sol.converged) {
        const dampedSol = solvePowerFlowFromNetlist(
          netlist,
          {
            ...options,
            maxIterations: Math.max(40, (options.maxIterations ?? 25) * 2),
            dampingFactor: 0.5,
          },
          { kind: "case", psseCase },
        );
        if (dampedSol.converged || dampedSol.maxMismatchPu < sol.maxMismatchPu) {
          if (dampedSol.converged && options.onAdjustedCase) {
            options.onAdjustedCase(psseCase);
          }
          sol = { ...dampedSol, algorithm: "newton_raphson+damped_fallback" };
        }
      }
    }
    return sol;
  }

  const { workCase, busMap, transformers, switchedShunts, generators } = cloneCaseForOuterControl(psseCase);
  const sbase = workCase.header.sbase > 0 ? workCase.header.sbase : 100.0;
  const tolPu = options.tolerance ?? 1e-4;
  const scheduledSlackGen = new Map<number, number>();
  if (doDistSlack) {
    for (const g of generators) {
      const b = busMap.get(g.i);
      if (b?.ide === 3 && g.stat === 1) {
        scheduledSlackGen.set(g.i, (scheduledSlackGen.get(g.i) ?? 0) + g.pg);
      }
    }
  }

  let prevDcLoads = new Map<string, { pl: number; ql: number }>();
  if (doHvdc) {
    // Stamp initial HVDC / VSC-DC converter P/Q injections before outer = 0 solve
    prevDcLoads = stampHvdcConverterLoads(workCase, sbase, tolPu).currentLoads;
  }

  const tapLastDir = new Int8Array(transformers.length);
  const tapLocked = new Uint8Array(transformers.length);
  const shuntLastDir = new Int8Array(switchedShunts.length);
  const shuntLocked = new Uint8Array(switchedShunts.length);
  const shuntAllowedSteps = switchedShunts.map((s) => collectSwitchedShuntDiscreteSteps(s));

  let tapAdjustments = 0;
  let shuntAdjustments = 0;
  let distributedSlackPasses = 0;
  let sol!: PowerFlowSolution;

  for (let outer = 0; outer < 6; outer++) {
    const netlist = extractPowerFlowNetlist(workCase);
    sol = solvePowerFlowFromNetlist(netlist, options, { kind: "case", psseCase: workCase });
    if (!sol.converged) break;

    // Warm-start bus states from converged solution for fast subsequent outer passes
    const vmByBus = new Map<number, number>();
    for (const b of sol.buses) {
      vmByBus.set(b.busNumber, b.vm);
      const bRec = busMap.get(b.busNumber);
      if (bRec) {
        bRec.vm = b.vm;
        bRec.va = b.va;
      }
    }

    let anyOuterChange = false;

    if (doHvdc) {
      const dcRes = stampHvdcConverterLoads(workCase, sbase, tolPu, vmByBus, prevDcLoads);
      prevDcLoads = dcRes.currentLoads;
      if (dcRes.changed) {
        anyOuterChange = true;
      }
    }

    if (doTaps) {
      for (let ti = 0; ti < transformers.length; ti++) {
        const xf = transformers[ti]!;
        if (xf.stat === 0 || tapLocked[ti]) continue;
        const codAbs = Math.abs(xf.cod1);
        if (codAbs !== 1 && codAbs !== 3) continue;
        if (!(xf.vma1 > xf.vmi1 && xf.rma1 > xf.rmi1)) continue;

        if (codAbs === 3) {
          // Phase-shifter active power flow control (vmi1..vma1 in MW, rmi1..rma1 in deg)
          const xfCkt = xf.ckt.trim() || "T1";
          const bSol = sol.branches.find(
            (b) =>
              b.fromBus === xf.i &&
              (b.toBus === xf.j || (xf.k !== 0 && b.toBus === 0 && b.ckt.startsWith(`${xfCkt}:`))) &&
              (b.ckt.trim() === xfCkt || b.ckt.startsWith(`${xfCkt}:`)),
          );
          if (!bSol) continue;
          const pMeas = bSol.pFromMw;
          if (pMeas >= xf.vmi1 - 0.5 && pMeas <= xf.vma1 + 0.5) continue;
          const pTarget = 0.5 * (xf.vmi1 + xf.vma1);
          const xEff = Math.max(0.01, Math.abs(xf.x12));
          const dAngDeg = ((pTarget - pMeas) / sbase) * xEff * (180 / Math.PI) * 0.5;
          const nextAng = Math.max(xf.rmi1, Math.min(xf.rma1, xf.ang1 + dAngDeg));
          if (Math.abs(nextAng - xf.ang1) > 1e-3) {
            xf.ang1 = nextAng;
            tapAdjustments++;
            anyOuterChange = true;
          }
          continue;
        }

        const contBus = xf.cont1 !== 0 ? Math.abs(xf.cont1) : xf.cod1 > 0 ? xf.j : xf.i;
        const vMeas = vmByBus.get(contBus);
        if (vMeas === undefined) continue;
        const hyst = outer > 0 ? 0.002 : 0.0;
        if (vMeas >= xf.vmi1 - hyst && vMeas <= xf.vma1 + hyst) continue;

        const vTarget = 0.5 * (xf.vmi1 + xf.vma1);
        const stepSize = xf.ntp1 > 1 ? (xf.rma1 - xf.rmi1) / (xf.ntp1 - 1) : 0.00625;
        const controlsSecondary = contBus === xf.j || (xf.k !== 0 && contBus === xf.k);
        const rawSign = vMeas < xf.vmi1 ? (controlsSecondary ? -1 : 1) : controlsSecondary ? 1 : -1;
        if (tapLastDir[ti] !== 0 && tapLastDir[ti] !== rawSign) {
          tapLocked[ti] = 1;
          continue;
        }
        const ratioErr = Math.abs(vTarget - vMeas) / Math.max(0.2, vMeas);
        const stepsToMove = Math.max(1, Math.min(3, Math.round(ratioErr / Math.max(1e-4, stepSize))));
        const nextWindv1 = Math.max(xf.rmi1, Math.min(xf.rma1, xf.windv1 + rawSign * stepsToMove * stepSize));
        if (Math.abs(nextWindv1 - xf.windv1) > 1e-6) {
          xf.windv1 = nextWindv1;
          tapLastDir[ti] = rawSign;
          tapAdjustments++;
          anyOuterChange = true;
        }
      }
    }

    if (doShunts) {
      for (let si = 0; si < switchedShunts.length; si++) {
        const sw = switchedShunts[si]!;
        if (sw.stat !== 1 || sw.modsw === 0 || shuntLocked[si] || !(sw.vswhi > sw.vswlo)) continue;
        const regBus = sw.swrem > 0 ? sw.swrem : sw.i;
        const vMeas = vmByBus.get(regBus);
        if (vMeas === undefined) continue;
        const hyst = outer > 0 ? 0.002 : 0.0;
        if (vMeas >= sw.vswlo - hyst && vMeas <= sw.vswhi + hyst) continue;

        const dir = vMeas < sw.vswlo ? 1 : -1;
        if (shuntLastDir[si] !== 0 && shuntLastDir[si] !== dir) {
          shuntLocked[si] = 1;
          continue;
        }
        const steps = shuntAllowedSteps[si]!;
        const currentB = sw.binit;
        let closestIdx = 0;
        let bestDist = Infinity;
        for (let idx = 0; idx < steps.length; idx++) {
          const d = Math.abs(steps[idx]! - currentB);
          if (d < bestDist) {
            bestDist = d;
            closestIdx = idx;
          }
        }
        const nextIdx = Math.max(0, Math.min(steps.length - 1, closestIdx + dir));
        const nextB = steps[nextIdx]!;
        if (Math.abs(nextB - currentB) > 1e-6) {
          sw.binit = nextB;
          shuntLastDir[si] = dir;
          shuntAdjustments++;
          anyOuterChange = true;
        }
      }
    }

    if (doDistSlack) {
      let slackActualMw = 0;
      let slackSchedMw = 0;
      for (const b of sol.buses) {
        if (b.type === "Slack") {
          slackActualMw += b.pgMw;
          slackSchedMw += scheduledSlackGen.get(b.busNumber) ?? 0;
        }
      }
      const excessSlackMw = slackActualMw - slackSchedMw;
      if (Math.abs(excessSlackMw) > Math.max(0.5, (options.tolerance ?? 1e-4) * sbase)) {
        const participating = generators.filter((g) => g.stat === 1 && busMap.get(g.i)?.ide !== 3 && g.pt > g.pb);
        const totalWeight = participating.reduce((acc, g) => acc + Math.max(1.0, g.mbase), 0);
        if (totalWeight > 0) {
          let movedMw = 0;
          for (const g of participating) {
            const share = excessSlackMw * (Math.max(1.0, g.mbase) / totalWeight);
            const nextPg = Math.max(g.pb, Math.min(g.pt, g.pg + share));
            if (Math.abs(nextPg - g.pg) > 1e-4) {
              movedMw += Math.abs(nextPg - g.pg);
              g.pg = nextPg;
            }
          }
          if (movedMw > 1e-3) {
            distributedSlackPasses++;
            anyOuterChange = true;
          }
        }
      }
    }

    if (doAreaInterchange) {
      for (const area of workCase.areas) {
        if (area.isw <= 0) continue;
        let areaGen = 0;
        let areaLoad = 0;
        for (const b of sol.buses) {
          if (busMap.get(b.busNumber)?.area === area.i) {
            areaGen += b.pgMw;
            areaLoad += b.plMw;
          }
        }
        const netExport = areaGen - areaLoad;
        const errMw = area.pdes - netExport;
        if (Math.abs(errMw) > Math.max(0.5, area.ptol)) {
          const swingGen = generators.find((g) => g.i === area.isw && g.stat === 1 && busMap.get(g.i)?.ide !== 3);
          if (swingGen) {
            const nextPg = Math.max(swingGen.pb, Math.min(swingGen.pt, swingGen.pg + 0.8 * errMw));
            if (Math.abs(nextPg - swingGen.pg) > 1e-3) {
              swingGen.pg = nextPg;
              anyOuterChange = true;
            }
          }
        }
      }
    }

    if (doRemoteV) {
      const busVmMap = new Map<number, number>();
      for (const b of sol.buses) busVmMap.set(b.busNumber, b.vm);
      for (const g of generators) {
        if (g.stat !== 1 || g.ireg <= 0 || g.ireg === g.i) continue;
        const remoteVm = busVmMap.get(g.ireg);
        const origTarget = psseCase.generators.find((og) => og.i === g.i && og.id === g.id)?.vs ?? g.vs;
        if (remoteVm !== undefined && Math.abs(origTarget - remoteVm) > 0.002) {
          const nextVs = Math.max(0.9, Math.min(1.1, g.vs + 0.5 * (origTarget - remoteVm)));
          if (Math.abs(nextVs - g.vs) > 1e-4) {
            g.vs = nextVs;
            anyOuterChange = true;
          }
        }
      }
    }

    if (!anyOuterChange) break;
  }

  if (sol.converged && options.onAdjustedCase) {
    options.onAdjustedCase(workCase);
  }

  return {
    ...sol,
    controlSummary: {
      tapAdjustments,
      shuntAdjustments,
      distributedSlackPasses,
    },
  };
}

/**
 * Solves AC Power Flow directly from zero-GC `PsseSoaTables` without allocating `BusRecord`/`BranchRecord` Maps.
 */
export function solvePowerFlowFromSoa(soa: PsseSoaTables, options: PowerFlowOptions = {}): PowerFlowSolution {
  const netlist = extractPowerFlowNetlistFromSoa(soa);
  return solvePowerFlowFromNetlist(netlist, options, { kind: "soa", soa });
}

/**
 * Zero-GC AC Power Flow entry point parsing `.raw` text via `parseRawToSoa` and `@modelscript/runtime` WASM linear-memory arena.
 * Falls back transparently to full `parseRaw` + `solvePowerFlow` when transformers,
 * switched shunts, explicit HELM mode, outer controls, or non-converged HELM fallback are needed.
 */
export function solvePowerFlowFromRawText(rawText: string, options: PowerFlowOptions = {}): PowerFlowSolution {
  if (options.algorithm === "helm" || options.autoIslandPartition || options.distributedSlack) {
    return solvePowerFlow(parseRaw(rawText), options);
  }
  const soa = parseRawToSoa(rawText);
  allocateWasmSoaArena(soa);
  if (!soa.hasComplexRecords) {
    const soaSol = solvePowerFlowFromSoa(soa, options);
    if (soaSol.converged || options.algorithm !== undefined) {
      return soaSol;
    }
    if (soa.nBuses <= 500) {
      try {
        const fullCase = parseRaw(rawText);
        const helmSol = solveHelmPowerFlow(fullCase, options);
        if (helmSol.converged || helmSol.maxMismatchPu < soaSol.maxMismatchPu) {
          return { ...helmSol, algorithm: "newton_raphson+helm_fallback" };
        }
      } catch {
        // Keep SoA NR result
      }
    }
    return soaSol;
  }
  return solvePowerFlow(parseRaw(rawText), options);
}

function solvePowerFlowFromNetlist(
  netlist: PowerFlowNetlist,
  options: PowerFlowOptions,
  source: PowerFlowSource,
): PowerFlowSolution {
  const maxIter = options.maxIterations ?? 25;
  const tol = options.tolerance ?? 1e-4;
  const rawSbase = source.kind === "soa" ? source.soa.header.sbase : source.psseCase.header.sbase;
  const sbase = rawSbase > 0 ? rawSbase : 100.0;
  const N = netlist.nBuses;

  // Map bus index <-> bus number
  const busIndices = netlist.busIndices;

  // Identify bus types and scheduled values
  // 1: PQ, 2: PV, 3: Slack
  const busTypes = new Int8Array(N);
  const Vm = new Float64Array(N);
  const Va = new Float64Array(N);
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

  if (source.kind === "soa") {
    const { soa } = source;
    for (let i = 0; i < N; i++) {
      busTypes[i] = soa.busIde[i]!;
      Vm[i] = soa.busVm[i]! > 0 ? soa.busVm[i]! : 1.0;
      Va[i] = (soa.busVaDeg[i]! * Math.PI) / 180.0;
    }
    for (let l = 0; l < soa.nLoads; l++) {
      if (soa.loadStatus[l] === 0) continue;
      const idx = busIndices.get(soa.loadBus[l]!);
      if (idx !== undefined && idx < N) {
        Pload0[idx] = (Pload0[idx] ?? 0) + soa.loadPl[l]! / sbase;
        Qload0[idx] = (Qload0[idx] ?? 0) + soa.loadQl[l]! / sbase;
        IloadP[idx] = (IloadP[idx] ?? 0) + soa.loadIp[l]! / sbase;
        IloadQ[idx] = (IloadQ[idx] ?? 0) + soa.loadIq[l]! / sbase;
        YloadP[idx] = (YloadP[idx] ?? 0) + soa.loadYp[l]! / sbase;
        YloadQ[idx] = (YloadQ[idx] ?? 0) + soa.loadYq[l]! / sbase;
      }
    }
    for (let g = 0; g < soa.nGenerators; g++) {
      if (soa.genStat[g] === 0) continue;
      const idx = busIndices.get(soa.genBus[g]!);
      if (idx !== undefined && idx < N) {
        Pgen[idx] = (Pgen[idx] ?? 0) + soa.genPg[g]! / sbase;
        Qgen[idx] = (Qgen[idx] ?? 0) + soa.genQg[g]! / sbase;
        if (soa.genVs[g]! > 0 && busTypes[idx] === 2) {
          Vm[idx] = soa.genVs[g]!;
        }
        Qmin[idx] = (Qmin[idx] ?? 0) + soa.genQb[g]! / sbase;
        Qmax[idx] = (Qmax[idx] ?? 0) + soa.genQt[g]! / sbase;
        hasGenAtBus[idx] = 1;
      }
    }
  } else {
    const { psseCase } = source;
    for (let i = 0; i < N; i++) {
      const bNum = netlist.busNumbers[i]!;
      const bRecord = psseCase.buses.get(bNum);
      const ide = bRecord ? bRecord.ide : 1;
      busTypes[i] = ide;

      // Flat start or existing state
      Vm[i] = bRecord && bRecord.vm > 0 ? bRecord.vm : 1.0;
      Va[i] = bRecord ? (bRecord.va * Math.PI) / 180.0 : 0.0;
    }

    // Accumulate ZIP loads into Pload0, Qload0, IloadP, IloadQ, YloadP, YloadQ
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

    // Accumulate generators into Pgen, Qgen, and summed Q-limits
    for (const gen of psseCase.generators) {
      if (gen.stat === 0) continue;
      const idx = busIndices.get(gen.i);
      if (idx !== undefined && idx < N) {
        Pgen[idx] = (Pgen[idx] ?? 0) + gen.pg / sbase;
        Qgen[idx] = (Qgen[idx] ?? 0) + gen.qg / sbase;
        if (gen.vs > 0 && busTypes[idx] === 2) {
          Vm[idx] = gen.vs; // Voltage setpoint for PV buses only; preserve explicit PQ (ide === 1)
        }
        Qmin[idx] = (Qmin[idx] ?? 0) + gen.qb / sbase;
        Qmax[idx] = (Qmax[idx] ?? 0) + gen.qt / sbase;
        hasGenAtBus[idx] = 1;
      }
    }
  }

  const origBusTypes = new Int8Array(busTypes);
  const vSched = new Float64Array(Vm);
  const qClampState = new Int8Array(N); // 0=normal, +1=clamped at Qmax, -1=clamped at Qmin
  const qSwitchCount = new Uint8Array(N);

  for (let i = 0; i < N; i++) {
    if (!hasGenAtBus[i]) {
      Qmin[i] = -9999.0;
      Qmax[i] = 9999.0;
    }
  }

  // Build flat CSR structure for Ybus so power injection and Jacobian stamping run in O(nnz)
  let totalYbusNnz = 0;
  for (let i = 0; i < N; i++) {
    const rowB = netlist.ybus.b.get(i);
    const rowG = netlist.ybus.g.get(i);
    const cols = new Set<number>();
    if (rowB) for (const k of rowB.keys()) cols.add(k);
    if (rowG) for (const k of rowG.keys()) cols.add(k);
    totalYbusNnz += cols.size;
  }

  const yRowPtr = new Int32Array(N + 1);
  const yColIdx = new Int32Array(totalYbusNnz);
  const yG = new Float64Array(totalYbusNnz);
  const yB = new Float64Array(totalYbusNnz);
  const yDiagG = new Float64Array(N);
  const yDiagB = new Float64Array(N);

  let yPos = 0;
  for (let i = 0; i < N; i++) {
    yRowPtr[i] = yPos;
    const rowG = netlist.ybus.g.get(i);
    const rowB = netlist.ybus.b.get(i);
    const cols = new Set<number>();
    if (rowB) for (const k of rowB.keys()) cols.add(k);
    if (rowG) for (const k of rowG.keys()) cols.add(k);
    for (const k of cols) {
      const gVal = rowG?.get(k) ?? 0;
      const bVal = rowB?.get(k) ?? 0;
      yColIdx[yPos] = k;
      yG[yPos] = gVal;
      yB[yPos] = bVal;
      if (i === k) {
        yDiagG[i] = gVal;
        yDiagB[i] = bVal;
      }
      yPos++;
    }
  }
  yRowPtr[N] = yPos;

  // Evaluate ZIP load and derivatives at bus i with C1-smooth narrow-collar constant-Z regularization around PQBRAK
  const V_ZIP_REG = Math.max(0.05, options.pqbrak ?? 0.5);
  const V_ZIP_LOW = 0.96 * V_ZIP_REG;
  const V_ZIP_HIGH = 1.04 * V_ZIP_REG;
  const V_ZIP_SPAN = V_ZIP_HIGH - V_ZIP_LOW;
  const evalZipC1 = (p0: number, ip: number, yp: number, v: number): number => {
    if (v <= 0.0) return 0.0;
    if (v >= V_ZIP_HIGH) {
      return p0 + ip * v + yp * v * v;
    }
    const gEq = (p0 + ip * V_ZIP_REG + yp * V_ZIP_REG * V_ZIP_REG) / (V_ZIP_REG * V_ZIP_REG);
    if (v <= V_ZIP_LOW) {
      return gEq * v * v;
    }
    const t = (v - V_ZIP_LOW) / V_ZIP_SPAN;
    const t2 = t * t;
    const t3 = t2 * t;
    const f0 = gEq * V_ZIP_LOW * V_ZIP_LOW;
    const m0 = 2.0 * gEq * V_ZIP_LOW;
    const f1 = p0 + ip * V_ZIP_HIGH + yp * V_ZIP_HIGH * V_ZIP_HIGH;
    const m1 = ip + 2.0 * yp * V_ZIP_HIGH;
    return (
      (2.0 * t3 - 3.0 * t2 + 1.0) * f0 +
      (t3 - 2.0 * t2 + t) * V_ZIP_SPAN * m0 +
      (-2.0 * t3 + 3.0 * t2) * f1 +
      (t3 - t2) * V_ZIP_SPAN * m1
    );
  };
  const evalDZipC1Dv = (p0: number, ip: number, yp: number, v: number): number => {
    if (v <= 0.0) return 0.0;
    if (v >= V_ZIP_HIGH) {
      return ip + 2.0 * yp * v;
    }
    const gEq = (p0 + ip * V_ZIP_REG + yp * V_ZIP_REG * V_ZIP_REG) / (V_ZIP_REG * V_ZIP_REG);
    if (v <= V_ZIP_LOW) {
      return 2.0 * gEq * v;
    }
    const t = (v - V_ZIP_LOW) / V_ZIP_SPAN;
    const t2 = t * t;
    const f0 = gEq * V_ZIP_LOW * V_ZIP_LOW;
    const m0 = 2.0 * gEq * V_ZIP_LOW;
    const f1 = p0 + ip * V_ZIP_HIGH + yp * V_ZIP_HIGH * V_ZIP_HIGH;
    const m1 = ip + 2.0 * yp * V_ZIP_HIGH;
    return (
      ((6.0 * t2 - 6.0 * t) * f0 +
        (3.0 * t2 - 4.0 * t + 1.0) * V_ZIP_SPAN * m0 +
        (-6.0 * t2 + 6.0 * t) * f1 +
        (3.0 * t2 - 2.0 * t) * V_ZIP_SPAN * m1) /
      V_ZIP_SPAN
    );
  };
  const evalPload = (i: number): number => evalZipC1(Pload0[i]!, IloadP[i]!, YloadP[i]!, Vm[i]!);
  const evalQload = (i: number): number => evalZipC1(Qload0[i]!, IloadQ[i]!, -YloadQ[i]!, Vm[i]!);
  const evalDPloadDv = (i: number, v: number): number => evalDZipC1Dv(Pload0[i]!, IloadP[i]!, YloadP[i]!, v);
  const evalDQloadDv = (i: number, v: number): number => evalDZipC1Dv(Qload0[i]!, IloadQ[i]!, -YloadQ[i]!, v);

  // Compute Pcalc and Qcalc in O(nnz) over CSR Ybus
  const Pcalc = new Float64Array(N);
  const Qcalc = new Float64Array(N);
  const computePQCalc = (bothPQ = true): void => {
    for (let i = 0; i < N; i++) {
      const vi = Vm[i]!;
      const thetaI = Va[i]!;
      let pSum = 0;
      let qSum = 0;
      const start = yRowPtr[i]!;
      const end = yRowPtr[i + 1]!;
      for (let p = start; p < end; p++) {
        const k = yColIdx[p]!;
        const vk = Vm[k]!;
        const deltaTheta = thetaI - Va[k]!;
        const g = yG[p]!;
        const b = yB[p]!;
        const cosD = Math.cos(deltaTheta);
        const sinD = Math.sin(deltaTheta);
        if (bothPQ) {
          pSum += vk * (g * cosD + b * sinD);
        }
        qSum += vk * (g * sinD - b * cosD);
      }
      if (bothPQ) Pcalc[i] = vi * pSum;
      Qcalc[i] = vi * qSum;
    }
  };

  const useFastDecoupled = options.algorithm === "fast_decoupled";
  const enforceQ = options.enforceQLimits ?? !useFastDecoupled;

  // Helper to check PV bus reactive limits (PV->PQ switching and PQ->PV backoff)
  const checkAndSwitchPvQLimits = (QcalcVec: Float64Array, allowPqToPvBackoff = true): boolean => {
    let switched = false;
    for (let i = 0; i < N; i++) {
      if (origBusTypes[i] !== 2 || !hasGenAtBus[i] || !(Qmin[i]! < Qmax[i]!)) continue;
      if (qSwitchCount[i]! >= 6) continue;
      if (busTypes[i] === 2) {
        const qReq = QcalcVec[i]! + evalQload(i);
        if (qReq > Qmax[i]! + 1e-5) {
          Qgen[i] = Qmax[i]!;
          busTypes[i] = 1; // Switch PV -> PQ at upper limit
          qClampState[i] = 1;
          qSwitchCount[i] = (qSwitchCount[i] ?? 0) + 1;
          switched = true;
        } else if (qReq < Qmin[i]! - 1e-5) {
          Qgen[i] = Qmin[i]!;
          busTypes[i] = 1; // Switch PV -> PQ at lower limit
          qClampState[i] = -1;
          qSwitchCount[i] = (qSwitchCount[i] ?? 0) + 1;
          switched = true;
        }
      } else if (busTypes[i] === 1 && qClampState[i] !== 0 && allowPqToPvBackoff) {
        // PQ -> PV backoff when voltage crosses back past scheduled voltage setpoint
        if (
          (qClampState[i] === 1 && Vm[i]! > vSched[i]! + 1e-5) ||
          (qClampState[i] === -1 && Vm[i]! < vSched[i]! - 1e-5)
        ) {
          busTypes[i] = 2;
          Vm[i] = vSched[i]!;
          qClampState[i] = 0;
          qSwitchCount[i] = (qSwitchCount[i] ?? 0) + 1;
          switched = true;
        }
      }
    }
    if (switched) {
      cachedLu = null;
      cachedCcs = undefined;
      cachedTripletMap = undefined;
      cachedColPerm = undefined;
      cachedNVars = -1;
    }
    return switched;
  };

  const busToPIdx = new Int32Array(N);
  const busToQIdx = new Int32Array(N);
  let cachedColPerm: Int32Array | undefined;
  let cachedNVars = -1;
  let cachedCcs: SparseCCSMatrix | undefined;
  let cachedTripletMap: Int32Array | undefined;
  let cachedLu: SparseLU | null = null;
  let scratchDelta: Float64Array | undefined;
  let jTriplets: SparseTripletBuilder | undefined;
  let bpTriplets: SparseTripletBuilder | undefined;
  let bppTriplets: SparseTripletBuilder | undefined;

  // Active indices:
  // Non-slack buses participate in delta P / delta theta
  // PQ buses participate in delta Q / delta V
  const prevVa = new Float64Array(N);
  const prevVm = new Float64Array(N);
  let converged = false;
  let iter = 0;
  let maxMismatch = Infinity;

  for (; iter < maxIter; iter++) {
    // 1. Calculate Pcalc and Qcalc in O(nnz)
    computePQCalc(true);

    // PV-to-PQ Q-limit switching & PQ-to-PV backoff (starts at iter >= 2; backoff only when settling)
    if (enforceQ && iter >= 2 && checkAndSwitchPvQLimits(Qcalc, maxMismatch < 0.5)) {
      computePQCalc(true);
    }

    const nonSlackIndices: number[] = [];
    const pqIndices: number[] = [];
    busToPIdx.fill(-1);
    busToQIdx.fill(-1);

    for (let i = 0; i < N; i++) {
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
    const nVars = nP + nQ;

    // 2. Form Mismatch Vector [ΔP; ΔQ]
    const mismatch = new Float64Array(nVars);
    maxMismatch = 0;

    for (let m = 0; m < nP; m++) {
      const i = nonSlackIndices[m]!;
      const pSpec = Pgen[i]! - evalPload(i);
      const dP = pSpec - Pcalc[i]!;
      mismatch[m] = dP;
      if (Math.abs(dP) > maxMismatch) maxMismatch = Math.abs(dP);
    }

    for (let m = 0; m < nQ; m++) {
      const i = pqIndices[m]!;
      const qSpec = Qgen[i]! - evalQload(i);
      const dQ = qSpec - Qcalc[i]!;
      mismatch[nP + m] = dQ;
      if (Math.abs(dQ) > maxMismatch) maxMismatch = Math.abs(dQ);
    }
    options.onIteration?.({ iteration: iter, maxMismatchPu: maxMismatch });

    // Check convergence (ensuring no PV Q-limits are violated before accepting convergence)
    if (maxMismatch < tol) {
      if (enforceQ && checkAndSwitchPvQLimits(Qcalc)) {
        continue;
      }
      converged = true;
      break;
    }

    if (useFastDecoupled && iter >= 1) {
      // Fast Decoupled Power Flow (Stott-Alsac alternating P-theta and Q-V half-steps)
      if (!bpTriplets || bpTriplets.nRows !== nP) {
        bpTriplets = new SparseTripletBuilder(nP, nP, totalYbusNnz);
      }
      if (!bppTriplets || bppTriplets.nRows !== Math.max(1, nQ)) {
        bppTriplets = new SparseTripletBuilder(Math.max(1, nQ), Math.max(1, nQ), totalYbusNnz);
      }

      for (let sub = 0; sub < 2; sub++) {
        if (sub > 0) {
          computePQCalc(true);
        }

        bpTriplets.clear();
        const dTheta = new Float64Array(nP);
        for (let r = 0; r < nP; r++) {
          const i = nonSlackIndices[r]!;
          const vi = Vm[i]!;
          dTheta[r] = (Pgen[i]! - evalPload(i) - Pcalc[i]!) / vi;
          const start = yRowPtr[i]!;
          const end = yRowPtr[i + 1]!;
          for (let p = start; p < end; p++) {
            const k = yColIdx[p]!;
            const c = busToPIdx[k]!;
            if (c < 0) continue;
            if (i !== k) {
              const deltaTheta = Va[i]! - Va[k]!;
              const g = yG[p]!;
              const b = yB[p]!;
              bpTriplets.add(r, c, Vm[k]! * (g * Math.sin(deltaTheta) - b * Math.cos(deltaTheta)));
            } else {
              bpTriplets.add(r, c, -Qcalc[i]! / vi - yDiagB[i]! * vi);
            }
          }
        }
        if (!solveSparseCCS(bpTriplets.toCCS(), dTheta, { allowPerturbation: true })) break;
        for (let m = 0; m < nP; m++) {
          const idx = nonSlackIndices[m]!;
          const dTh = Math.max(-0.5, Math.min(0.5, dTheta[m] ?? 0));
          Va[idx] = (Va[idx] ?? 0) + dTh;
        }

        // Recompute Qcalc using updated angles Va before Q-V half-step
        computePQCalc(false);

        if (nQ > 0) {
          bppTriplets.clear();
          const dV = new Float64Array(nQ);
          for (let r = 0; r < nQ; r++) {
            const i = pqIndices[r]!;
            const vi = Vm[i]!;
            dV[r] = (Qgen[i]! - evalQload(i) - Qcalc[i]!) / vi;
            const start = yRowPtr[i]!;
            const end = yRowPtr[i + 1]!;
            for (let p = start; p < end; p++) {
              const k = yColIdx[p]!;
              const c = busToQIdx[k]!;
              if (c < 0) continue;
              if (i !== k) {
                const deltaTheta = Va[i]! - Va[k]!;
                const g = yG[p]!;
                const b = yB[p]!;
                bppTriplets.add(r, c, g * Math.sin(deltaTheta) - b * Math.cos(deltaTheta));
              } else {
                bppTriplets.add(r, c, Qcalc[i]! / (vi * vi) - yDiagB[i]! + evalDQloadDv(i, vi) / vi);
              }
            }
          }
          if (!solveSparseCCS(bppTriplets.toCCS(), dV, { allowPerturbation: true })) break;
          for (let m = 0; m < nQ; m++) {
            const idx = pqIndices[m]!;
            const stepV = Math.max(-0.2, Math.min(0.2, dV[m] ?? 0));
            Vm[idx] = Math.max(0.5, Math.min(1.5, (Vm[idx] ?? 0) + stepV));
          }
        }
      }
      continue;
    }

    // 3. Assemble Full Newton-Raphson Jacobian Matrix J directly in O(nnz) sparse triplet form
    const delta = new Float64Array(mismatch);
    let solved = false;

    if (nVars >= 24) {
      if (!jTriplets || jTriplets.nRows !== nVars) {
        jTriplets = new SparseTripletBuilder(nVars, nVars, 4 * totalYbusNnz);
      } else {
        jTriplets.clear();
      }

      for (let i = 0; i < N; i++) {
        const rP = busToPIdx[i]!;
        const rQ = busToQIdx[i]!;
        if (rP < 0 && rQ < 0) continue;

        const vi = Vm[i]!;
        const thetaI = Va[i]!;
        const start = yRowPtr[i]!;
        const end = yRowPtr[i + 1]!;

        for (let p = start; p < end; p++) {
          const k = yColIdx[p]!;
          const cP = busToPIdx[k]!;
          const cQ = busToQIdx[k]!;
          if (cP < 0 && cQ < 0) continue;

          if (i !== k) {
            const vk = Vm[k]!;
            const deltaTheta = thetaI - Va[k]!;
            const g = yG[p]!;
            const b = yB[p]!;
            const cosD = Math.cos(deltaTheta);
            const sinD = Math.sin(deltaTheta);
            const gSinMinusBCos = g * sinD - b * cosD;
            const gCosPlusBSin = g * cosD + b * sinD;

            // H_ik = ∂P_i / ∂θ_k
            if (rP >= 0 && cP >= 0) {
              jTriplets.addStructural(rP, cP, vi * vk * gSinMinusBCos);
            }
            // N_ik = ∂P_i / ∂V_k
            if (rP >= 0 && cQ >= 0) {
              jTriplets.addStructural(rP, nP + cQ, vi * gCosPlusBSin);
            }
            // M_ik = ∂Q_i / ∂θ_k
            if (rQ >= 0 && cP >= 0) {
              jTriplets.addStructural(nP + rQ, cP, -vi * vk * gCosPlusBSin);
            }
            // L_ik = ∂Q_i / ∂V_k
            if (rQ >= 0 && cQ >= 0) {
              jTriplets.addStructural(nP + rQ, nP + cQ, vi * gSinMinusBCos);
            }
          } else {
            const gii = yDiagG[i]!;
            const bii = yDiagB[i]!;
            // Diagonal H_ii = -Q_i - B_ii * V_i^2
            if (rP >= 0 && cP >= 0) {
              jTriplets.addStructural(rP, cP, -Qcalc[i]! - bii * vi * vi);
            }
            // Diagonal N_ii = P_i / V_i + G_ii * V_i + ∂Pload/∂V
            if (rP >= 0 && cQ >= 0) {
              const dPloaddV = evalDPloadDv(i, vi);
              jTriplets.addStructural(rP, nP + cQ, Pcalc[i]! / vi + gii * vi + dPloaddV);
            }
            // Diagonal M_ii = P_i - G_ii * V_i^2
            if (rQ >= 0 && cP >= 0) {
              jTriplets.addStructural(nP + rQ, cP, Pcalc[i]! - gii * vi * vi);
            }
            // Diagonal L_ii = Q_i / V_i - B_ii * V_i + ∂Qload/∂V
            if (rQ >= 0 && cQ >= 0) {
              const dQloaddV = evalDQloadDv(i, vi);
              jTriplets.addStructural(nP + rQ, nP + cQ, Qcalc[i]! / vi - bii * vi + dQloaddV);
            }
          }
        }
      }

      if (!scratchDelta || scratchDelta.length < nVars) {
        scratchDelta = new Float64Array(nVars);
      }

      if (
        cachedNVars === nVars &&
        cachedCcs &&
        cachedTripletMap &&
        cachedLu &&
        jTriplets.updateCCSValues(cachedCcs, cachedTripletMap)
      ) {
        if (sparseLuRefactorize(cachedCcs, cachedLu, { allowPerturbation: false })) {
          sparseLuSolve(cachedLu, delta, scratchDelta);
          delta.set(scratchDelta.subarray(0, nVars));
          solved = true;
        } else {
          cachedLu = sparseLuAnalyze(cachedCcs, {
            allowPerturbation: false,
            colPerm: cachedColPerm,
          });
          if (cachedLu) {
            sparseLuSolve(cachedLu, delta, scratchDelta);
            delta.set(scratchDelta.subarray(0, nVars));
            solved = true;
          }
        }
      } else {
        const built = jTriplets.buildCCSWithMap();
        cachedCcs = built.ccs;
        cachedTripletMap = built.tripletToCcsIdx;
        if (cachedNVars !== nVars || !cachedColPerm) {
          cachedColPerm = nVars >= 48 ? computeAmdOrdering(cachedCcs) : undefined;
          cachedNVars = nVars;
        }
        cachedLu = sparseLuAnalyze(cachedCcs, {
          allowPerturbation: false,
          colPerm: cachedColPerm,
        });
        if (cachedLu) {
          sparseLuSolve(cachedLu, delta, scratchDelta);
          delta.set(scratchDelta.subarray(0, nVars));
          solved = true;
        }
      }
    } else {
      const J = new Float64Array(nVars * nVars);
      for (let i = 0; i < N; i++) {
        const rP = busToPIdx[i]!;
        const rQ = busToQIdx[i]!;
        if (rP < 0 && rQ < 0) continue;
        const vi = Vm[i]!;
        const thetaI = Va[i]!;
        const start = yRowPtr[i]!;
        const end = yRowPtr[i + 1]!;
        for (let p = start; p < end; p++) {
          const k = yColIdx[p]!;
          const cP = busToPIdx[k]!;
          const cQ = busToQIdx[k]!;
          if (cP < 0 && cQ < 0) continue;
          if (i !== k) {
            const vk = Vm[k]!;
            const deltaTheta = thetaI - Va[k]!;
            const g = yG[p]!;
            const b = yB[p]!;
            const cosD = Math.cos(deltaTheta);
            const sinD = Math.sin(deltaTheta);
            if (rP >= 0 && cP >= 0) J[rP * nVars + cP] = vi * vk * (g * sinD - b * cosD);
            if (rP >= 0 && cQ >= 0) J[rP * nVars + (nP + cQ)] = vi * (g * cosD + b * sinD);
            if (rQ >= 0 && cP >= 0) J[(nP + rQ) * nVars + cP] = -vi * vk * (g * cosD + b * sinD);
            if (rQ >= 0 && cQ >= 0) J[(nP + rQ) * nVars + (nP + cQ)] = vi * (g * sinD - b * cosD);
          } else {
            const gii = yDiagG[i]!;
            const bii = yDiagB[i]!;
            if (rP >= 0 && cP >= 0) J[rP * nVars + cP] = -Qcalc[i]! - bii * vi * vi;
            if (rP >= 0 && cQ >= 0) {
              const dPloaddV = evalDPloadDv(i, vi);
              J[rP * nVars + (nP + cQ)] = Pcalc[i]! / vi + gii * vi + dPloaddV;
            }
            if (rQ >= 0 && cP >= 0) J[(nP + rQ) * nVars + cP] = Pcalc[i]! - gii * vi * vi;
            if (rQ >= 0 && cQ >= 0) {
              const dQloaddV = evalDQloadDv(i, vi);
              J[(nP + rQ) * nVars + (nP + cQ)] = Qcalc[i]! / vi - bii * vi + dQloaddV;
            }
          }
        }
      }
      solved = solveLinearSystem(J, delta, nVars);
    }

    if (!solved) break;

    const applyStep = (alpha: number): void => {
      for (let m = 0; m < nP; m++) {
        const idx = nonSlackIndices[m]!;
        let dTh = (delta[m] ?? 0) * alpha;
        if (dTh > 0.5) dTh = 0.5;
        else if (dTh < -0.5) dTh = -0.5;
        Va[idx] = (prevVa[idx] ?? 0) + dTh;
      }
      const minVoltageFloor =
        options.pqbrak !== undefined && options.pqbrak < 0.25 ? Math.max(0.05, options.pqbrak * 0.5) : 0.2;
      for (let m = 0; m < nQ; m++) {
        const idx = pqIndices[m]!;
        let dV = (delta[nP + m] ?? 0) * alpha;
        if (dV > 0.2) dV = 0.2;
        else if (dV < -0.2) dV = -0.2;
        const newV = (prevVm[idx] ?? 0) + dV;
        Vm[idx] = Math.max(minVoltageFloor, Math.min(1.5, newV));
      }
    };

    // 5. Update State with adaptive clamping & Iwamoto-style backtracking when NR step overshoots
    prevVa.set(Va);
    prevVm.set(Vm);
    const baseAlpha = options.dampingFactor !== undefined ? Math.max(0.1, Math.min(1.0, options.dampingFactor)) : 1.0;
    applyStep(baseAlpha);

    if (!useFastDecoupled && nVars > 0) {
      const evalStepMismatch = (): number => {
        computePQCalc(true);
        let mm = 0;
        for (let m = 0; m < nP; m++) {
          const idx = nonSlackIndices[m]!;
          const dP = Math.abs(Pgen[idx]! - evalPload(idx) - Pcalc[idx]!);
          if (dP > mm) mm = dP;
        }
        for (let m = 0; m < nQ; m++) {
          const idx = pqIndices[m]!;
          const dQ = Math.abs(Qgen[idx]! - evalQload(idx) - Qcalc[idx]!);
          if (dQ > mm) mm = dQ;
        }
        return mm;
      };

      const fullMm = evalStepMismatch();
      if (!Number.isFinite(fullMm) || fullMm > maxMismatch * 1.05) {
        let bestAlpha = baseAlpha;
        let currentAlpha = baseAlpha;
        let bestMm = Number.isFinite(fullMm) ? fullMm : Infinity;
        for (const alpha of [0.5 * baseAlpha, 0.25 * baseAlpha, 0.125 * baseAlpha]) {
          currentAlpha = alpha;
          applyStep(alpha);
          const mm = evalStepMismatch();
          if (Number.isFinite(mm) && mm < bestMm) {
            bestMm = mm;
            bestAlpha = alpha;
          }
          if (Number.isFinite(mm) && mm <= maxMismatch) {
            break;
          }
        }
        if (bestAlpha !== currentAlpha) {
          applyStep(bestAlpha);
        }
      }
    }
  }

  // Assemble bus results
  const busResults: BusPowerFlowResult[] = [];
  let totalGenMw = 0;
  let totalGenMvar = 0;
  let totalLoadMw = 0;
  let totalLoadMvar = 0;

  for (let i = 0; i < N; i++) {
    const bNum = netlist.busNumbers[i]!;
    let name = `BUS ${bNum}`;
    let baseKv = 138.0;
    if (source.kind === "soa") {
      const kv = source.soa.busBaseKv[i] ?? 0;
      if (kv > 0) baseKv = kv;
    } else {
      const bRecord = source.psseCase.buses.get(bNum);
      if (bRecord) {
        name = bRecord.name.trim() || name;
        if (bRecord.baseKv > 0) baseKv = bRecord.baseKv;
      }
    }

    const pl = evalPload(i) * sbase;
    const ql = evalQload(i) * sbase;

    let pg = Pgen[i]! * sbase;
    let qg = Qgen[i]! * sbase;

    // Calculate actual nodal power injection for Slack and PV buses
    if (busTypes[i] === 3 || busTypes[i] === 2) {
      let pCalc = 0;
      let qCalc = 0;
      const vi = Vm[i]!;
      const start = yRowPtr[i]!;
      const end = yRowPtr[i + 1]!;
      for (let p = start; p < end; p++) {
        const k = yColIdx[p]!;
        const deltaTheta = Va[i]! - Va[k]!;
        const g = yG[p]!;
        const b = yB[p]!;
        pCalc += vi * Vm[k]! * (g * Math.cos(deltaTheta) + b * Math.sin(deltaTheta));
        qCalc += vi * Vm[k]! * (g * Math.sin(deltaTheta) - b * Math.cos(deltaTheta));
      }
      if (busTypes[i] === 3) {
        pg = pCalc * sbase + pl;
      }
      qg = qCalc * sbase + ql;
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

  // Assemble branch power flow results (AC transmission branches + transformers)
  const branchResults: BranchPowerFlowResult[] = [];
  let totalLossMw = 0;
  let totalLossMvar = 0;

  const pushPiBranchFlow = (
    fromBus: number,
    toBus: number,
    ckt: string,
    fIdx: number,
    tIdx: number,
    r: number,
    x: number,
    bShunt: number,
    gi: number,
    bi: number,
    gj: number,
    bj: number,
    rateA: number,
  ): void => {
    const vi = Vm[fIdx]!;
    const vj = Vm[tIdx]!;
    const deltaTheta = Va[fIdx]! - Va[tIdx]!;
    const zMagSq = r * r + x * x;
    if (zMagSq <= 0) return;

    const g = r / zMagSq;
    const b = -x / zMagSq;
    const bShuntHalf = bShunt / 2;

    const pFrom = vi * vi * (g + gi) - vi * vj * (g * Math.cos(deltaTheta) + b * Math.sin(deltaTheta));
    const qFrom = -vi * vi * (b + bShuntHalf + bi) - vi * vj * (g * Math.sin(deltaTheta) - b * Math.cos(deltaTheta));

    const pTo = vj * vj * (g + gj) - vi * vj * (g * Math.cos(-deltaTheta) + b * Math.sin(-deltaTheta));
    const qTo = -vj * vj * (b + bShuntHalf + bj) - vi * vj * (g * Math.sin(-deltaTheta) - b * Math.cos(-deltaTheta));

    const pFromMw = pFrom * sbase;
    const qFromMvar = qFrom * sbase;
    const pToMw = pTo * sbase;
    const qToMvar = qTo * sbase;

    const lossMw = pFromMw + pToMw;
    const lossMvar = qFromMvar + qToMvar;
    totalLossMw += lossMw;
    totalLossMvar += lossMvar;

    const mvaFlow = Math.sqrt(pFromMw * pFromMw + qFromMvar * qFromMvar);
    const loadingPercent = rateA > 0 ? (mvaFlow / rateA) * 100.0 : undefined;

    branchResults.push({
      fromBus,
      toBus,
      ckt,
      pFromMw,
      qFromMvar,
      pToMw,
      qToMvar,
      lossMw,
      lossMvar,
      mvaFlow,
      rateMva: rateA > 0 ? rateA : undefined,
      loadingPercent,
    });
  };

  if (source.kind === "soa") {
    const { soa } = source;
    for (let idxB = 0; idxB < soa.nBranches; idxB++) {
      if (soa.brSt[idxB] === 0) continue;
      const fromBus = soa.brFrom[idxB]!;
      const toBus = Math.abs(soa.brTo[idxB]!);
      const fIdx = busIndices.get(fromBus);
      const tIdx = busIndices.get(toBus);
      if (fIdx === undefined || tIdx === undefined) continue;
      pushPiBranchFlow(
        fromBus,
        toBus,
        "1",
        fIdx,
        tIdx,
        soa.brR[idxB]!,
        soa.brX[idxB]!,
        soa.brB[idxB]!,
        soa.brGi[idxB]!,
        soa.brBi[idxB]!,
        soa.brGj[idxB]!,
        soa.brBj[idxB]!,
        soa.brRateA[idxB]!,
      );
    }
  } else {
    const { psseCase } = source;
    for (const br of psseCase.branches) {
      if (br.st === 0) continue;
      const toBus = Math.abs(br.j);
      const fIdx = busIndices.get(br.i);
      const tIdx = busIndices.get(toBus);
      if (fIdx === undefined || tIdx === undefined) continue;
      pushPiBranchFlow(
        br.i,
        toBus,
        br.ckt.trim() || "1",
        fIdx,
        tIdx,
        br.r,
        br.x,
        br.b,
        br.gi,
        br.bi,
        br.gj,
        br.bj,
        br.rateA,
      );
    }

    // Include Two-Winding & Three-Winding Transformers (with CW=1/2/3, two-sided taps, mag1/mag2, V_star)
    for (const xfFlow of computeTransformerBranchFlows(psseCase, busIndices, Vm, Va, sbase)) {
      totalLossMw += xfFlow.lossMw;
      totalLossMvar += xfFlow.lossMvar;
      branchResults.push(xfFlow);
    }
  }

  return {
    converged,
    iterations: iter,
    maxMismatchPu: maxMismatch,
    algorithm: options.algorithm ?? "newton_raphson",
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

export interface PsseDynamicEvent {
  timeSec: number;
  type:
    "bus_fault" | "clear_fault" | "branch_fault" | "trip_branch" | "trip_generator" | "shed_load" | "step_reference";
  busNumber?: number | undefined;
  toBusNumber?: number | undefined;
  ckt?: string | undefined;
  faultPositionPct?: number | undefined;
  loadScale?: number | undefined;
  pmechStepPu?: number | undefined;
  vrefStepPu?: number | undefined;
}

export interface PsseTransientOptions {
  /** Total simulation duration in seconds (default: 5.0). */
  stopTime?: number | undefined;
  /** Integration time step in seconds (default: 0.01). */
  timeStep?: number | undefined;
  /** Bus number where temporary three-phase fault is applied (default: highest-load PQ bus). */
  faultBus?: number | undefined;
  /** Fault inception time in seconds (default: 0.25). */
  faultStartSec?: number | undefined;
  /** Fault clearing time in seconds (default: 0.40). */
  faultClearSec?: number | undefined;
  /** Fault shunt susceptance in p.u. during fault (default: 5.0). */
  faultSusceptancePu?: number | undefined;
  /** Optional ordered list of dynamic disturbance/switching events. */
  events?: PsseDynamicEvent[] | undefined;
  /** Optional parsed PSS/E `.dyr` dynamic model collection. */
  dyr?: import("../types.js").PsseDyrCase | undefined;
  /**
   * Transient solver backend:
   * - `"fast_rk4"` (default): high-speed nodal RK4 with IEEE machines/exciters/governors + WASM/FMU hooks.
   * - `"dae_ida"`: full 366-model symbolic `lowerPsseToDae` + `@modelscript/simulate` BDF/IDA DAE solver.
   */
  solverMode?: "fast_rk4" | "dae_ida" | undefined;
  /** Optional compiled user-written `dsusr.dll` / `libdsusr.so` models executed via Wasm-Machina. */
  userDllModels?:
    | Array<{
        busNumber: number;
        machineId?: string | undefined;
        symbolName: string;
        runner: PsseWasmMachinaDllRunner;
        con: readonly number[];
        numStates?: number | undefined;
      }>
    | undefined;
  /** Optional linked FMU / AssemblyScript co-simulation dynamic models attached to buses/machines. */
  fmuModels?: PsseLinkedDynamicInstance[] | undefined;
  /** Optional `fmi-ls-rms` Norton-companion FMUs stamped simultaneously into the nodal matrix. */
  nortonCompanions?: FmiLsRmsCompanionInstance[] | undefined;
  /** Whether to auto-instantiate matching `.dyr` models from loaded `package.json#modelscript` WASM libraries (default: true). */
  useWasmStdLib?: boolean | undefined;
  /**
   * External boundary current injections for TS-EMT co-simulation.
   * Injects complex current (Ir + j Ii) in per-unit into the designated boundary bus.
   */
  boundaryInjections?:
    | Array<{
        busNumber: number;
        inject: (t: number, vr: number, vi: number) => { irPu: number; iiPu: number };
      }>
    | undefined;
  /** Co-simulation step callback: invoked at each macro-step with bus voltage phasors. */
  onStep?:
    | ((t: number, busVoltages: Map<number, { vmPu: number; vaRad: number; vrPu: number; viPu: number }>) => void)
    | undefined;
  /** Optional post-simulation formal verification (P8004 STL waveform compliance & P8002 critical clearing barrier). */
  verifyFormal?:
    | boolean
    | {
        stl?: PsseStlVerifyOptions | undefined;
        criticalClearing?: boolean | undefined;
      }
    | undefined;
}

export interface PsseTransientResult {
  t: number[];
  states: string[];
  y: number[][];
  variables: Record<string, number[]>;
  summary: {
    convergedPowerFlow: boolean;
    stable: boolean;
    faultBus: number;
    faultStartSec: number;
    faultClearSec: number;
    maxRotorAngleSpreadDeg: number;
    maxFreqDeviationHz: number;
    minBusVoltagePu: number;
  };
  formalVerification?:
    | {
        stl?: { robustness: number; satisfied: boolean; diagnostics: PsseDiagnostic[] } | undefined;
        clearingBarrier?:
          | { safe: boolean; minCctSec: number; criticalMachine?: string | undefined; diagnostics: PsseDiagnostic[] }
          | undefined;
        diagnostics: PsseDiagnostic[];
      }
    | undefined;
}

function clonePsseCaseForEvents(psseCase: PsseCase, dyr: PsseCase["dyr"]): PsseCase {
  return {
    ...psseCase,
    dyr: dyr ?? psseCase.dyr,
    buses: new Map(Array.from(psseCase.buses.entries()).map(([k, v]) => [k, { ...v }])),
    loads: psseCase.loads.map((l) => ({ ...l })),
    fixedShunts: psseCase.fixedShunts.map((s) => ({ ...s })),
    generators: psseCase.generators.map((g) => ({ ...g })),
    branches: psseCase.branches.map((b) => ({ ...b })),
    transformers: psseCase.transformers.map((t) => ({ ...t })),
    switchedShunts: psseCase.switchedShunts.map((s) => ({ ...s })),
  };
}

function simulatePsseTransientDae(psseCase: PsseCase, options: PsseTransientOptions): PsseTransientResult {
  const pf = solvePowerFlow(psseCase);
  const sbase = psseCase.header.sbase > 0 ? psseCase.header.sbase : 100.0;
  const f0 = psseCase.header.basfrq > 0 ? psseCase.header.basfrq : 60.0;
  const stopTime = options.stopTime ?? 5.0;
  const dt = options.timeStep ?? 0.01;

  const sortedEvents = [...(options.events ?? [])].sort((a, b) => a.timeSec - b.timeSec);
  let defaultFaultBus = options.faultBus;
  if (defaultFaultBus === undefined) {
    let maxLoad = -1;
    for (const l of psseCase.loads) {
      if (l.status === 1 && l.pl > maxLoad) {
        maxLoad = l.pl;
        defaultFaultBus = l.i;
      }
    }
    if (defaultFaultBus === undefined) {
      defaultFaultBus = psseCase.buses.keys().next().value ?? 1;
    }
  }
  const faultStart = options.faultStartSec ?? sortedEvents.find((e) => e.type === "bus_fault")?.timeSec ?? 0.25;
  const faultClear = options.faultClearSec ?? sortedEvents.find((e) => e.type === "clear_fault")?.timeSec ?? 0.4;
  const faultB = options.faultSusceptancePu ?? 4.0;

  const effectiveEvents: PsseDynamicEvent[] =
    sortedEvents.length > 0
      ? sortedEvents
      : faultStart < stopTime && faultClear > faultStart
        ? [
            { timeSec: faultStart, type: "bus_fault", busNumber: defaultFaultBus },
            { timeSec: faultClear, type: "clear_fault", busNumber: defaultFaultBus },
          ]
        : [];

  // Build piecewise time breakpoints [0, ..., stopTime]
  const breakpoints = [0];
  for (const ev of effectiveEvents) {
    if (ev.timeSec > 0 && ev.timeSec < stopTime && ev.timeSec > breakpoints[breakpoints.length - 1]!) {
      breakpoints.push(ev.timeSec);
    }
  }
  breakpoints.push(stopTime);

  const workCase = clonePsseCaseForEvents(psseCase, options.dyr);
  const tAll: number[] = [];
  const yAll: number[][] = [];
  let stateNames: string[] = [];
  const lastValues = new Map<string, number>();

  const isSingleFaultOnly =
    sortedEvents.length === 0 ||
    (sortedEvents.every((e) => e.type === "bus_fault" || e.type === "clear_fault") &&
      sortedEvents.filter((e) => e.type === "bus_fault").length <= 1);

  if (isSingleFaultOnly) {
    const dae = lowerPsseToDae(workCase, {
      mode: "transient",
      baseFrequency: f0,
      smoothLimits: false,
      ...(faultStart < stopTime && faultClear > faultStart
        ? { fault: { busNumber: defaultFaultBus, startSec: faultStart, clearSec: faultClear, susceptancePu: faultB } }
        : {}),
    });
    const outputIdSet = new Set<number>();
    for (let v = 0; v < dae.varCount; v++) {
      if (dae.getVarVariability(v) === Variability.Continuous) {
        outputIdSet.add(dae.getVarNameId(v));
      }
    }
    const segRes = simulateArena(dae, {
      startTime: 0,
      stopTime,
      step: dt,
      solver: "bdf",
      rtol: 1e-6,
      atol: 1e-6,
      skipPantelides: true,
      ...(outputIdSet.size > 0 ? { outputStringIds: Array.from(outputIdSet) } : {}),
    });
    stateNames = segRes.states;
    for (let r = 0; r < segRes.t.length; r++) {
      tAll.push(segRes.t[r]!);
      yAll.push(segRes.y[r] ?? []);
    }
  } else {
    let evIdx = 0;
    for (let seg = 0; seg < breakpoints.length - 1; seg++) {
      const t0 = breakpoints[seg]!;
      const t1 = breakpoints[seg + 1]!;
      while (evIdx < effectiveEvents.length && effectiveEvents[evIdx]!.timeSec <= t0 + 1e-9) {
        const ev = effectiveEvents[evIdx++]!;
        if (ev.type === "bus_fault" && ev.busNumber !== undefined) {
          const fb = -faultB * sbase;
          workCase.fixedShunts.push({ i: ev.busNumber, id: "FLT", status: 1, gl: 0, bl: fb });
        } else if (ev.type === "clear_fault") {
          workCase.fixedShunts = workCase.fixedShunts.filter((s) => s.id !== "FLT");
        } else if (ev.type === "shed_load" && ev.busNumber !== undefined) {
          const scale = ev.loadScale ?? 0.0;
          for (const l of workCase.loads) {
            if (l.i === ev.busNumber) {
              l.pl *= scale;
              l.ql *= scale;
              l.ip *= scale;
              l.iq *= scale;
              l.yp *= scale;
              l.yq *= scale;
            }
          }
        } else if (ev.type === "trip_branch" && ev.busNumber !== undefined && ev.toBusNumber !== undefined) {
          for (const br of workCase.branches) {
            if (
              ((br.i === ev.busNumber && Math.abs(br.j) === ev.toBusNumber) ||
                (br.i === ev.toBusNumber && Math.abs(br.j) === ev.busNumber)) &&
              (!ev.ckt || br.ckt.trim() === ev.ckt.trim())
            ) {
              br.st = 0;
            }
          }
        } else if (ev.type === "trip_generator" && ev.busNumber !== undefined) {
          for (const g of workCase.generators) {
            if (g.i === ev.busNumber && (!ev.ckt || g.id.trim() === ev.ckt.trim())) {
              g.stat = 0;
            }
          }
        }
      }

      const dae = lowerPsseToDae(workCase, { mode: "transient", baseFrequency: f0, smoothLimits: false });
      if (lastValues.size > 0) {
        for (const [name, val] of lastValues) {
          const vIdx = dae.getVarIdxByName(name);
          if (vIdx >= 0 && Number.isFinite(val)) {
            dae.setVarStartValue(vIdx, val);
          }
        }
      }
      const segOutputIdSet = new Set<number>();
      for (let v = 0; v < dae.varCount; v++) {
        if (dae.getVarVariability(v) === Variability.Continuous) {
          segOutputIdSet.add(dae.getVarNameId(v));
        }
      }

      const segRes = simulateArena(dae, {
        startTime: t0,
        stopTime: t1,
        step: dt,
        solver: "radau5",
        skipPantelides: true,
        ...(segOutputIdSet.size > 0 ? { outputStringIds: Array.from(segOutputIdSet) } : {}),
      });

      if (seg === 0) {
        stateNames = segRes.states;
      }
      const startRow = seg === 0 ? 0 : 1;
      for (let r = startRow; r < segRes.t.length; r++) {
        tAll.push(segRes.t[r]!);
        yAll.push(segRes.y[r] ?? []);
      }
      const lastRow = segRes.y[segRes.y.length - 1];
      if (lastRow) {
        for (let c = 0; c < segRes.states.length; c++) {
          lastValues.set(segRes.states[c]!, lastRow[c]!);
        }
      }
    }
  }

  const variables: Record<string, number[]> = { time: tAll };
  const stateIdxMap = new Map<string, number>();
  for (let c = 0; c < stateNames.length; c++) {
    const name = stateNames[c]!;
    stateIdxMap.set(name, c);
    variables[name] = yAll.map((row) => row[c] ?? 0);
  }

  let minBusVoltagePu = 10.0;
  const pfBusMap = new Map(pf.buses.map((b) => [b.busNumber, b]));
  for (const busNum of psseCase.buses.keys()) {
    const vrIdx = stateIdxMap.get(`V_${busNum}_r`);
    const viIdx = stateIdxMap.get(`V_${busNum}_i`);
    if (vrIdx !== undefined && viIdx !== undefined) {
      const vmArr: number[] = [];
      const vaArr: number[] = [];
      for (let r = 0; r < tAll.length; r++) {
        const vr = yAll[r]?.[vrIdx] ?? 1.0;
        const vi = yAll[r]?.[viIdx] ?? 0.0;
        const vm = Math.hypot(vr, vi);
        if (vm < minBusVoltagePu) minBusVoltagePu = vm;
        vmArr.push(vm);
        vaArr.push((Math.atan2(vi, vr) * 180) / Math.PI);
      }
      variables[`Bus_${busNum}_Vm`] = vmArr;
      variables[`Bus_${busNum}_Va`] = vaArr;
      variables[`Vm_Bus${busNum}_pu`] = vmArr;
    } else {
      const bSol = pfBusMap.get(busNum);
      const vm = bSol?.vm ?? 1.0;
      const va = bSol?.va ?? 0.0;
      if (vm < minBusVoltagePu) minBusVoltagePu = vm;
      const staticVm = new Array<number>(tAll.length).fill(vm);
      variables[`Bus_${busNum}_Vm`] = staticVm;
      variables[`Bus_${busNum}_Va`] = new Array<number>(tAll.length).fill(va);
      variables[`Vm_Bus${busNum}_pu`] = staticVm;
    }
  }

  let maxRotorAngleSpreadDeg = 0;
  const deltaSeries: number[][] = [];
  for (const name of stateNames) {
    if (name.endsWith("_delta") && variables[name]) {
      deltaSeries.push(variables[name]!);
    }
  }
  if (deltaSeries.length > 0) {
    for (let r = 0; r < tAll.length; r++) {
      let minD = Infinity;
      let maxD = -Infinity;
      for (const s of deltaSeries) {
        const deg = (s[r]! * 180) / Math.PI;
        if (deg < minD) minD = deg;
        if (deg > maxD) maxD = deg;
      }
      const spread = maxD - minD;
      if (spread > maxRotorAngleSpreadDeg) maxRotorAngleSpreadDeg = spread;
    }
  }

  let maxFreqDeviationHz = 0;
  for (const name of stateNames) {
    if (name.endsWith("_omega") && variables[name]) {
      for (const w of variables[name]!) {
        const dev = Math.abs((w - 1.0) * f0);
        if (dev > maxFreqDeviationHz) maxFreqDeviationHz = dev;
      }
    }
  }

  return {
    t: tAll,
    states: stateNames,
    y: yAll,
    variables,
    summary: {
      convergedPowerFlow: pf.converged,
      stable: maxRotorAngleSpreadDeg < 180 && Number.isFinite(minBusVoltagePu),
      faultBus: defaultFaultBus,
      faultStartSec: faultStart,
      faultClearSec: faultClear,
      maxRotorAngleSpreadDeg,
      maxFreqDeviationHz,
      minBusVoltagePu: minBusVoltagePu < 10 ? minBusVoltagePu : 1.0,
    },
  };
}

/**
 * Multi-Machine Electro-Mechanical Transient Stability Simulator for PSS/E Cases.
 *
 * Initializes synchronous machine internal EMFs E'∠δ_0 behind transient reactance x'_d
 * from the solved AC Power Flow state, then integrates the coupled classical multi-machine
 * swing equations and reduced network nodal equations using 4th-order Runge-Kutta (RK4)
 * across pre-fault, fault-on, and post-fault ringdown stages.
 */
export function simulatePsseTransient(psseCase: PsseCase, options: PsseTransientOptions = {}): PsseTransientResult {
  if (options.solverMode === "dae_ida") {
    return simulatePsseTransientDae(psseCase, options);
  }
  const pf = solvePowerFlow(psseCase);
  const netlist = extractPowerFlowNetlist(psseCase);
  const N = netlist.nBuses;
  const sbase = psseCase.header.sbase > 0 ? psseCase.header.sbase : 100.0;
  const f0 = psseCase.header.basfrq > 0 ? psseCase.header.basfrq : 60.0;
  const omega0 = 2 * Math.PI * f0;

  const stopTime = options.stopTime ?? 5.0;
  const dt = options.timeStep ?? 0.01;
  const sortedEvents = [...(options.events ?? [])].sort((a, b) => a.timeSec - b.timeSec);
  const hasExplicitEvents = sortedEvents.length > 0;
  const firstFaultEvt = sortedEvents.find((e) => e.type === "bus_fault");
  const firstClearEvt = sortedEvents.find((e) => e.type === "clear_fault");
  const faultStart = options.faultStartSec ?? firstFaultEvt?.timeSec ?? (hasExplicitEvents ? stopTime + 1 : 0.25);
  const faultClear =
    options.faultClearSec ??
    firstClearEvt?.timeSec ??
    (firstFaultEvt ? stopTime + 1 : hasExplicitEvents ? stopTime + 1 : 0.4);
  const faultB = options.faultSusceptancePu ?? 4.0;

  // Map solved bus voltages
  const Vm0 = new Float64Array(N);
  const Va0 = new Float64Array(N);
  for (let i = 0; i < N; i++) {
    const bRes = pf.buses[i];
    Vm0[i] = bRes ? bRes.vm : 1.0;
    Va0[i] = bRes ? (bRes.va * Math.PI) / 180.0 : 0.0;
  }

  // Pick fault bus: user-specified, event-specified, or highest-load PQ bus, or last bus
  let faultBusNum = options.faultBus ?? firstFaultEvt?.busNumber;
  if (faultBusNum === undefined || !netlist.busIndices.has(faultBusNum)) {
    let bestLoad = -1;
    for (const bRes of pf.buses) {
      if (bRes.type === "PQ" && bRes.plMw > bestLoad) {
        bestLoad = bRes.plMw;
        faultBusNum = bRes.busNumber;
      }
    }
    if (faultBusNum === undefined) {
      faultBusNum = netlist.busNumbers[Math.min(N - 1, 1)] ?? 1;
    }
  }
  const faultBusIdx = netlist.busIndices.get(faultBusNum) ?? 0;

  const evalPsseQuadraticSe = (u: number, s10: number, s12: number): number => {
    if (s10 <= 0.0 || s12 <= 0.0 || u <= 0.0) return 0.0;
    const a = Math.sqrt((s10 * 1.0) / (s12 * 1.2));
    if (!Number.isFinite(a) || Math.abs(a - 1.0) < 1e-9) return 0.0;
    const A = 1.2 - (1.0 - 1.2) / (a - 1.0);
    if (u <= A) return 0.0;
    const B = (s12 * 1.2 * Math.pow(a - 1.0, 2)) / Math.pow(1.0 - 1.2, 2);
    return (B * Math.pow(u - A, 2)) / u;
  };

  const evalPsseExponentialSe = (u: number, s10: number, s12: number): number => {
    if (s10 <= 0.0 || s12 <= 0.0 || u <= 0.0) return 0.0;
    const x = Math.log(s12 / s10) / Math.log(1.2);
    if (!Number.isFinite(x)) return 0.0;
    return s10 * Math.pow(u, x);
  };

  // Initialize synchronous machines from online generators
  interface MachineModel {
    label: string;
    busNum: number;
    busIdx: number;
    useSubtransient: boolean;
    isSalient: boolean;
    isExpSat: boolean;
    kis: number;
    xd: number;
    xq: number;
    xdPrime: number;
    xqPrime: number;
    xdpp: number;
    xqpp: number;
    xl: number;
    td0Prime: number;
    tq0Prime: number;
    td0pp: number;
    tq0pp: number;
    k1d: number;
    k3d: number;
    k4d: number;
    k1q: number;
    k3q: number;
    k4q: number;
    satQScale: number;
    ra: number;
    ratingScale: number;
    ygMachReal: number;
    ygMachImag: number;
    H: number;
    D: number;
    govDroopInv: number;
    tGov: number;
    pMinPu: number;
    pMaxPu: number;
    hasExciter: boolean;
    ka: number;
    ta: number;
    vRef: number;
    efd0: number;
    efdMin: number;
    efdMax: number;
    s10: number;
    s12: number;
    efdEquilibOffset: number;
    deltaOutputOffsetRad: number;
    ksPss: number;
    EprimeMag: number;
    epq0: number;
    epd0: number;
    psikd0: number;
    psikq0: number;
    delta0: number;
    Pm0: number;
    ygReal: number;
    ygImag: number;
  }

  const machines: MachineModel[] = [];
  const onlineGens = psseCase.generators.filter((g) => g.stat !== 0);
  const dyrCase = options.dyr ?? psseCase.dyr;

  // Count generators per bus to split solved bus Pg/Qg proportionally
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

    const vMag = Vm0[busIdx]!;
    const vAng = Va0[busIdx]!;
    const vr = vMag * Math.cos(vAng);
    const vi = vMag * Math.sin(vAng);

    // Terminal current I_g = (P_g - j Q_g) / V^*
    const vSq = Math.max(1e-6, vMag * vMag);
    const ir = (pgPu * vr + qgPu * vi) / vSq;
    const ii = (pgPu * vi - qgPu * vr) / vSq;

    const cleanId = g.id.trim() || "1";
    const dyrKey = `${g.i}_${cleanId}`;
    const dyrGen = dyrCase?.generatorsByBusId.get(dyrKey) ?? dyrCase?.generatorsByBusId.get(String(g.i));
    const dyrExc = dyrCase?.excitersByBusId.get(dyrKey) ?? dyrCase?.excitersByBusId.get(String(g.i));
    const dyrGov = dyrCase?.governorsByBusId.get(dyrKey) ?? dyrCase?.governorsByBusId.get(String(g.i));
    const dyrPss = dyrCase?.stabilizersByBusId.get(dyrKey) ?? dyrCase?.stabilizersByBusId.get(String(g.i));

    const genModelUpper = (dyrGen?.canonicalModel ?? dyrGen?.model ?? "").toUpperCase();
    const genSchema = dyrGen ? resolveDyrModelSchema(genModelUpper) : undefined;
    const genArch = genSchema?.daeArchetype;
    const isClassicalGen = genModelUpper === "GENCLS" || genArch === "sync_classical_2o";
    const isSalient =
      genArch === "sync_subtrans_salient_5o" ||
      genModelUpper === "GENSAL" ||
      genModelUpper === "GENSAE" ||
      genModelUpper === "GENSDO";
    const isGentpj = genArch === "sync_gentpj_6o" || genModelUpper === "GENTPJ";
    const isExpSat = genModelUpper === "GENROE" || genModelUpper === "GENSAE";
    const isRoundOrSalient =
      genArch === "sync_subtrans_round_6o" ||
      isGentpj ||
      isSalient ||
      genModelUpper === "GENROU" ||
      genModelUpper === "GENROE";

    const ratingScale = g.mbase > 0 ? g.mbase / sbase : 1.0;
    const mbaseRatio = 1.0 / ratingScale;
    const dyrXdp = dyrGen?.namedParams["Xdp"];
    const rawXdp = dyrXdp !== undefined && dyrXdp > 0 ? dyrXdp : g.zx > 0 && g.zx < 1.0 ? g.zx : 0.22;
    const xdPrime = rawXdp * mbaseRatio;
    const dyrXd = dyrGen?.namedParams["Xd"];
    const rawXd = dyrXd !== undefined && dyrXd > rawXdp ? dyrXd : rawXdp * 2.4;
    const xd = rawXd * mbaseRatio;
    const td0Prime = Math.max(0.5, dyrGen?.namedParams["Td0p"] ?? 6.0);
    const ra = Math.max(0.0, g.zr * mbaseRatio);

    // Classical single-axis internal EMF fallback
    const er = vr + ra * ir - xdPrime * ii;
    const ei = vi + ra * ii + xdPrime * ir;
    const EprimeMag = Math.sqrt(er * er + ei * ei);
    let delta0 = Math.atan2(ei, er);
    const id0Simple = ir * Math.sin(delta0) - ii * Math.cos(delta0);
    let efd0 = EprimeMag + (xd - xdPrime) * id0Simple;
    let s10 = 0.0;
    let s12 = 0.0;
    const deltaOutputOffsetRad = 0.0;
    let efdEquilibOffset = 0.08 * Math.pow(Math.max(0.0, EprimeMag - 0.8), 2);
    let Pm0 = er * ir + ei * ii;

    // Default 3rd-order Norton admittance on system base
    let zSq = ra * ra + xdPrime * xdPrime;
    let ygReal = ra / zSq;
    let ygImag = -xdPrime / zSq;

    // Full 6th-order OpenIPSL/PSS/E subtransient fields (machine base)
    let useSubtransient = false;
    let kis = 0.0;
    let xq = rawXd * 0.94;
    let xqp = rawXdp;
    let xdpp = rawXdp;
    let xqpp = rawXdp;
    let xl = rawXdp * 0.5;
    let td0pp = 0.035;
    let tq0p = 0.6;
    let tq0pp = 0.055;
    let k1d = 0.0;
    let k3d = 1.0;
    let k4d = 0.0;
    let k1q = 0.0;
    let k3q = 1.0;
    let k4q = 0.0;
    let satQScale = 1.0;
    let raMach = Math.max(0.0, g.zr);
    let ygMachReal = raMach / Math.max(1e-12, raMach * raMach + rawXdp * rawXdp);
    let ygMachImag = -rawXdp / Math.max(1e-12, raMach * raMach + rawXdp * rawXdp);
    let epq0 = EprimeMag;
    let epd0 = 0.0;
    let psikd0 = EprimeMag;
    let psikq0 = 0.0;

    if (isRoundOrSalient && dyrGen) {
      const rawXppCand = dyrGen.namedParams["Xdpp"];
      const rawXlCand = dyrGen.namedParams["Xl"];
      const validSubtransient =
        rawXppCand !== undefined &&
        rawXppCand > 0.02 &&
        rawXppCand < rawXdp - 1e-4 &&
        (!isSalient ? (dyrGen.namedParams["Xqp"] ?? rawXdp) > rawXppCand + 1e-4 : true);

      if (validSubtransient) {
        useSubtransient = true;
        kis = isGentpj ? Math.max(0.0, dyrGen.namedParams["Kis"] ?? 0.05) : 0.0;
        xdpp = rawXppCand;
        xl = Math.min(xdpp - 1e-3, Math.max(0.0, rawXlCand ?? xdpp * 0.6));
        xq = dyrGen.namedParams["Xq"] ?? rawXd * 0.94;
        xqp = isSalient ? xq : Math.max(xdpp + 1e-3, dyrGen.namedParams["Xqp"] ?? rawXdp * 1.5);
        const rawXqpp = dyrGen.namedParams["Xqpp"] ?? xdpp;
        xqpp = isSalient ? Math.max(xl + 1e-3, rawXqpp) : Math.min(xqp - 1e-4, Math.max(xl + 1e-3, rawXqpp));
        if (Math.abs(xqpp - xdpp) < 1e-6) {
          xqpp = xdpp;
        }
        td0pp = Math.max(0.005, dyrGen.namedParams["Td0pp"] ?? 0.035);
        tq0p = Math.max(0.02, dyrGen.namedParams["Tq0p"] ?? 0.6);
        tq0pp = Math.max(0.005, dyrGen.namedParams["Tq0pp"] ?? 0.055);
        s10 = Math.max(0.0, dyrGen.namedParams["S10"] ?? 0.0);
        s12 = Math.max(s10, dyrGen.namedParams["S12"] ?? 0.0);
        raMach = Math.max(0.0, dyrGen.namedParams["Ra"] ?? g.zr);

        // Machine-base power & current: I_m = conj(S_m / V)
        const p0m = pgPu * mbaseRatio;
        const q0m = qgPu * mbaseRatio;
        const irM0 = (p0m * vr + q0m * vi) / vSq;
        const iiM0 = (p0m * vi - q0m * vr) / vSq;

        const psippR = vr + raMach * irM0 - xdpp * iiM0;
        const psippI = vi + raMach * iiM0 + xdpp * irM0;
        const absPsipp0 = Math.hypot(psippR, psippI);
        const iMag0 = Math.hypot(irM0, iiM0);
        const satArg0 = kis > 0 ? absPsipp0 + kis * iMag0 : absPsipp0;
        const dsat0 = isExpSat ? evalPsseExponentialSe(satArg0, s10, s12) : evalPsseQuadraticSe(satArg0, s10, s12);
        satQScale = (xq - xl) / Math.max(1e-6, rawXd - xl);
        if (isSalient && !isExpSat) {
          delta0 = Math.atan2(psippI + (xq - xqpp) * irM0, psippR - (xq - xqpp) * iiM0);
        } else {
          const aRot = absPsipp0 * (1.0 + dsat0 * satQScale);
          const bRot = iMag0 * (xqpp - xq);
          const angPsipp0 = Math.atan2(psippI, psippR);
          const angIt = Math.atan2(iiM0, irM0);
          const angDiff = angPsipp0 - angIt;
          delta0 = Math.atan((bRot * Math.cos(angDiff)) / (bRot * Math.sin(angDiff) - aRot)) + angPsipp0;
        }

        const cosD = Math.cos(delta0);
        const sinD = Math.sin(delta0);
        const psippd0 = psippR * cosD + psippI * sinD;
        // Positive q-axis flux convention matching OpenIPSL GENROU.mo dynamic equations
        const psippq0Pos = psippR * sinD - psippI * cosD;
        const id0Q = irM0 * sinD - iiM0 * cosD;
        const iq0Q = irM0 * cosD + iiM0 * sinD;

        const dGap = Math.max(1e-6, rawXdp - xl);
        k3d = (xdpp - xl) / dGap;
        k4d = (rawXdp - xdpp) / dGap;
        k1d = ((rawXdp - xdpp) * (rawXd - rawXdp)) / (dGap * dGap);

        psikd0 = psippd0 - k3d * (rawXdp - xl) * id0Q;
        epq0 = psikd0 + (rawXdp - xl) * id0Q;

        if (!isSalient) {
          const qGap = Math.max(1e-6, xqp - xl);
          k3q = (xqpp - xl) / qGap;
          k4q = (xqp - xqpp) / qGap;
          k1q = ((xqp - xqpp) * (xq - xqp)) / (qGap * qGap);
          psikq0 = psippq0Pos + k3q * (xqp - xl) * iq0Q;
          epd0 = psikq0 - (xqp - xl) * iq0Q;
          efd0 = (1.0 + dsat0) * psippd0 + (rawXd - xdpp) * id0Q;
        } else {
          k3q = 0.0;
          k4q = 1.0;
          k1q = 0.0;
          epd0 = 0.0;
          psikq0 = psippq0Pos;
          if (isExpSat) {
            efd0 = epq0 + (rawXd - rawXdp) * id0Q + dsat0 * psippd0;
          } else {
            const satEpq0 = evalPsseQuadraticSe(epq0 + kis * iMag0, s10, s12);
            efd0 = epq0 * (1.0 + satEpq0) + (rawXd - rawXdp) * id0Q;
          }
        }
        efdEquilibOffset = 0.0;

        // Air-gap torque on system base
        const psid0 = psippd0 - xdpp * id0Q;
        const psiq0 = -psippq0Pos - xqpp * iq0Q;
        Pm0 = (psid0 * iq0Q - psiq0 * id0Q) * ratingScale;

        zSq = raMach * raMach + xdpp * xdpp;
        ygMachReal = raMach / zSq;
        ygMachImag = -xdpp / zSq;
        ygReal = ratingScale * ygMachReal;
        ygImag = ratingScale * ygMachImag;
      } else {
        s10 = Math.max(0.0, dyrGen.namedParams["S10"] ?? 0.0);
        s12 = Math.max(s10, dyrGen.namedParams["S12"] ?? 0.0);
        const sat0 =
          s10 > 0 && s12 > 0
            ? evalPsseQuadraticSe(EprimeMag, s10, s12) * EprimeMag
            : 0.08 * Math.pow(Math.max(0.0, EprimeMag - 0.8), 2);
        efdEquilibOffset = EprimeMag + sat0 + (xd - xdPrime) * id0Simple - efd0;
      }
    }

    // Inertia constant H and damping D scaled by machine rating (prefer .dyr H and D when available)
    const dyrH = dyrGen?.namedParams["H"];
    const dyrD = dyrGen?.namedParams["D"];
    const H = (dyrH !== undefined && dyrH > 0 ? dyrH : 3.5) * ratingScale;
    const D = (dyrD !== undefined && dyrD >= 0 ? dyrD : 2.0) * ratingScale;

    // Turbine-governor speed droop response (1/R) and servo time constant (TGOV1, HYGOV, GGOV1, GAST, WPID, PIDGOV, CCGOV1, DEGOV1)
    const dyrR =
      dyrGov?.namedParams["R"] ??
      dyrGov?.namedParams["Rp"] ??
      dyrGov?.namedParams["Rperm"] ??
      dyrGov?.namedParams["Droop"];
    const govDroopInv = dyrR !== undefined && dyrR > 0.005 ? (1.0 / dyrR) * ratingScale : 0.0;
    const tGov = Math.max(
      0.08,
      dyrGov?.namedParams["T1"] ??
        dyrGov?.namedParams["Tg"] ??
        dyrGov?.namedParams["Ta"] ??
        dyrGov?.namedParams["T4"] ??
        dyrGov?.namedParams["Tw"] ??
        0.3,
    );
    const govMaxRaw =
      dyrGov?.namedParams["VMAX"] ??
      dyrGov?.namedParams["GMAX"] ??
      dyrGov?.namedParams["Gmax"] ??
      dyrGov?.namedParams["Pmax"] ??
      dyrGov?.namedParams["PMAX"] ??
      dyrGov?.namedParams["Tmax"] ??
      1.2;
    const pMaxPu = Math.max(Pm0 * 1.25, (govMaxRaw * (g.mbase > 0 ? g.mbase : sbase)) / sbase);

    const pMinPu = Math.min(0.0, Pm0);

    // Automatic Voltage Regulator (EXST1 / IEEET1 / SEXS / ESAC1A / ESAC4A / ESST1A / ESST4B / EXAC1 / EXAC2 / SCRX / IEEEX1)
    const hasExciter = !isClassicalGen && Boolean(dyrExc || dyrGen);
    const excModelUpper = (dyrExc?.canonicalModel ?? dyrExc?.model ?? "").toUpperCase();
    const isEsst4b = excModelUpper === "ESST4B" && Boolean(dyrExc);
    const esst4bVb = isEsst4b
      ? Math.min(dyrExc!.namedParams["VBMAX"] ?? 8.0, Math.max(1.0, (dyrExc!.namedParams["KP"] ?? 5.0) * vMag))
      : 1.0;
    const isSexs = excModelUpper === "SEXS" && Boolean(dyrExc);
    const isIeeet1 = (excModelUpper === "IEEET1" || excModelUpper === "EXDC2") && Boolean(dyrExc);
    const rawKa = isEsst4b
      ? (dyrExc!.namedParams["KPR"] ?? 10.0) * Math.max(0.1, dyrExc!.namedParams["KPM"] ?? 1.0) * esst4bVb
      : isSexs
        ? (dyrExc!.namedParams["K"] ?? 100.0) * Math.max(0.05, dyrExc!.namedParams["TATB"] ?? 0.1)
        : (dyrExc?.namedParams["KA"] ?? dyrExc?.namedParams["KPR"] ?? dyrExc?.namedParams["K"] ?? 40.0);
    const ka = Math.min(500.0, Math.max(1.0, rawKa));
    const ta = Math.max(
      0.03,
      isIeeet1
        ? (dyrExc!.namedParams["TA"] ?? 0.05) + (dyrExc!.namedParams["TE"] ?? 0.3)
        : (dyrExc?.namedParams["TA"] ?? dyrExc?.namedParams["TE"] ?? dyrExc?.namedParams["TB"] ?? 0.06),
    );
    const efdMax = isEsst4b
      ? Math.max(efd0 + 0.5, dyrExc!.namedParams["VBMAX"] ?? 8.0)
      : Math.max(efd0 + 0.5, dyrExc?.namedParams["VRMAX"] ?? dyrExc?.namedParams["EMAX"] ?? 5.0);
    const efdMin = Math.min(0.0, dyrExc?.namedParams["VRMIN"] ?? dyrExc?.namedParams["EMIN"] ?? -2.0);
    const vRef = vMag + efd0 / ka;
    const ksPss = dyrPss?.namedParams["KS"] ?? dyrPss?.namedParams["KS1"] ?? dyrPss?.namedParams["K2"] ?? 0.0;

    const label = cleanId === "1" && count === 1 ? `Bus${g.i}` : `Bus${g.i}_${cleanId}`;

    machines.push({
      label,
      busNum: g.i,
      busIdx,
      useSubtransient,
      isSalient,
      isExpSat,
      kis,
      xd: useSubtransient ? (dyrGen?.namedParams["Xd"] ?? rawXd) : xd,
      xq,
      xdPrime: useSubtransient ? rawXdp : xdPrime,
      xqPrime: xqp,
      xdpp,
      xqpp,
      xl,
      td0Prime,
      tq0Prime: tq0p,
      td0pp,
      tq0pp,
      k1d,
      k3d,
      k4d,
      k1q,
      k3q,
      k4q,
      satQScale,
      ra: useSubtransient ? raMach : ra,
      ratingScale,
      ygMachReal,
      ygMachImag,
      H: Math.max(1.5, H),
      D: Math.max(0.0, D),
      govDroopInv,
      tGov,
      pMinPu,
      pMaxPu,
      hasExciter,
      ka,
      ta,
      vRef,
      efd0,
      efdMin,
      efdMax,
      s10,
      s12,
      efdEquilibOffset,
      deltaOutputOffsetRad,
      ksPss,
      EprimeMag,
      epq0,
      epd0,
      psikd0,
      psikq0,
      delta0,
      Pm0,
      ygReal,
      ygImag,
    });
  }

  const M = machines.length;

  // Build augmented sparse nodal admittance representation (O(nnz) instead of dense O(N^2))
  const baseDiagG = new Float64Array(N);
  const baseDiagB = new Float64Array(N);
  const offDiagI: number[] = [];
  const offDiagK: number[] = [];
  const offDiagG: number[] = [];
  const offDiagB: number[] = [];
  const offDiagVisited = new Set<number>();

  for (let i = 0; i < N; i++) {
    const rowG = netlist.ybus.g.get(i);
    const rowB = netlist.ybus.b.get(i);
    let diagGVal = rowG?.get(i) ?? 0.0;
    let diagBVal = rowB?.get(i) ?? 0.0;

    // Constant-admittance equivalent load at initial voltage Vm0[i]
    const bRes = pf.buses[i];
    if (bRes) {
      const vSq = Math.max(0.25, Vm0[i]! * Vm0[i]!);
      diagGVal += bRes.plMw / sbase / vSq;
      diagBVal += -(bRes.qlMvar / sbase) / vSq;
    }
    baseDiagG[i] = diagGVal;
    baseDiagB[i] = diagBVal;

    offDiagVisited.clear();
    if (rowG) {
      for (const [k, g] of rowG) {
        if (k === i) continue;
        offDiagVisited.add(k);
        const b = rowB?.get(k) ?? 0.0;
        if (g !== 0 || b !== 0) {
          offDiagI.push(i);
          offDiagK.push(k);
          offDiagG.push(g);
          offDiagB.push(b);
        }
      }
    }
    if (rowB) {
      for (const [k, b] of rowB) {
        if (k === i || offDiagVisited.has(k)) continue;
        if (b !== 0) {
          offDiagI.push(i);
          offDiagK.push(k);
          offDiagG.push(0.0);
          offDiagB.push(b);
        }
      }
    }
  }
  for (const m of machines) {
    const idx = m.busIdx;
    baseDiagG[idx] = (baseDiagG[idx] ?? 0) + m.ygReal;
    baseDiagB[idx] = (baseDiagB[idx] ?? 0) + m.ygImag;
  }

  // Treat any Slack bus (ide === 3) without an online generator record as an infinite-bus voltage source
  const machineBusIndices = new Set(machines.map((m) => m.busIdx));
  const slackInfiniteBuses: Array<{ busIdx: number; bInf: number; irInf: number; iiInf: number }> = [];
  for (let i = 0; i < N; i++) {
    const busNum = netlist.busNumbers[i]!;
    const busRec = psseCase.buses.get(busNum);
    if (busRec?.ide === 3 && !machineBusIndices.has(i)) {
      const bInf = -1e4;
      const vMag = Vm0[i]!;
      const vAng = Va0[i]!;
      const er = vMag * Math.cos(vAng);
      const ei = vMag * Math.sin(vAng);
      // Norton current I_N = (j * bInf) * (er + j * ei) = -bInf * ei + j * bInf * er
      const irInf = -bInf * ei;
      const iiInf = bInf * er;
      baseDiagB[i] = (baseDiagB[i] ?? 0) + bInf;
      slackInfiniteBuses.push({ busIdx: i, bInf, irInf, iiInf });
    }
  }

  // Initialize WECC CMPLDW / CLOD / CIM5 composite load induction motor states (FIDVR stalling & slip)
  interface CompositeMotorLoadState {
    busNum: number;
    busIdx: number;
    fMotor: number;
    vStallPu: number;
    tStallSec: number;
    pl0Pu: number;
    slip: number;
    stallTimerSec: number;
    isStalled: boolean;
  }
  const motorLoads: CompositeMotorLoadState[] = [];
  const motorStallShuntB = new Float64Array(N);
  const wasmInjR = new Float64Array(N);
  const wasmInjI = new Float64Array(N);
  const wasmMachTripMult = new Float64Array(M);
  wasmMachTripMult.fill(1.0);
  if (dyrCase?.loadsByBusId) {
    const seenMotorBuses = new Set<number>();
    for (const [, ldRec] of dyrCase.loadsByBusId) {
      if (seenMotorBuses.has(ldRec.ibus)) continue;
      const bIdx = netlist.busIndices.get(ldRec.ibus);
      if (bIdx === undefined) continue;
      seenMotorBuses.add(ldRec.ibus);
      const bRes = pf.buses[bIdx];
      const pl0Pu = Math.max(0.05, (bRes ? bRes.plMw : 50.0) / sbase);
      const fMotor = Math.min(
        0.95,
        Math.max(
          0.2,
          (ldRec.namedParams["FmA"] ?? 0.25) +
            (ldRec.namedParams["FmB"] ?? 0.15) +
            (ldRec.namedParams["FmC"] ?? 0.1) +
            (ldRec.namedParams["FmD"] ?? 0.2),
        ),
      );
      motorLoads.push({
        busNum: ldRec.ibus,
        busIdx: bIdx,
        fMotor,
        vStallPu: ldRec.namedParams["Vstall"] ?? 0.65,
        tStallSec: ldRec.namedParams["Tstall"] ?? 0.033,
        pl0Pu,
        slip: 0.025,
        stallTimerSec: 0.0,
        isStalled: false,
      });
    }
  }

  const lastBusVr = new Float64Array(N);
  const lastBusVi = new Float64Array(N);
  for (let i = 0; i < N; i++) {
    lastBusVr[i] = Vm0[i]! * Math.cos(Va0[i]!);
    lastBusVi[i] = Vm0[i]! * Math.sin(Va0[i]!);
  }

  const eventShuntG = new Float64Array(N);
  const eventShuntB = new Float64Array(N);
  const branchFaultB = new Float64Array(N);
  let cachedNetLu: SparseLU | null = null;
  let cachedFaultState: boolean | null = null;
  let cachedStallSum = NaN;
  let cachedNortonKey = "";
  const netSolVec = new Float64Array(2 * N);

  // Solve network voltages V_r, V_i for given machine states and fault state
  const solveNetworkVoltages = (
    deltas: Float64Array,
    eqPrimes: Float64Array,
    edPrimes: Float64Array,
    psikds: Float64Array,
    psikqs: Float64Array,
    faultActive: boolean,
    tSec: number = 0.0,
  ): {
    vr: Float64Array;
    vi: Float64Array;
    pe: Float64Array;
    id: Float64Array;
    iq: Float64Array;
    vt: Float64Array;
    xadIfd: Float64Array;
    xaqIlq: Float64Array;
    irMach: Float64Array;
    iiMach: Float64Array;
  } => {
    const dim = 2 * N;
    const rhs = new Float64Array(dim);
    const internalEr = new Float64Array(M);
    const internalEi = new Float64Array(M);
    const ppdArr = new Float64Array(M);
    const ppqArr = new Float64Array(M);

    for (let m = 0; m < M; m++) {
      const mach = machines[m]!;
      const trip = wasmMachTripMult[m] ?? 1.0;
      const d = deltas[m]!;
      const cosD = Math.cos(d);
      const sinD = Math.sin(d);
      let er: number;
      let ei: number;
      if (mach.useSubtransient) {
        const psippd = mach.k3d * eqPrimes[m]! + mach.k4d * psikds[m]!;
        const psippqPos = mach.k3q * edPrimes[m]! + mach.k4q * psikqs[m]!;
        ppdArr[m] = psippd;
        ppqArr[m] = psippqPos;
        er = psippd * cosD + psippqPos * sinD;
        ei = psippd * sinD - psippqPos * cosD;
      } else {
        const eqp = eqPrimes[m]!;
        er = eqp * cosD;
        ei = eqp * sinD;
      }
      internalEr[m] = er;
      internalEi[m] = ei;
      // Norton current I_N = trip * (ygReal + j ygImag) * (er + j ei)
      const ir = trip * (mach.ygReal * er - mach.ygImag * ei);
      const ii = trip * (mach.ygReal * ei + mach.ygImag * er);
      rhs[2 * mach.busIdx] = (rhs[2 * mach.busIdx] ?? 0) + ir;
      rhs[2 * mach.busIdx + 1] = (rhs[2 * mach.busIdx + 1] ?? 0) + ii;
    }

    for (const sb of slackInfiniteBuses) {
      rhs[2 * sb.busIdx] = (rhs[2 * sb.busIdx] ?? 0) + sb.irInf;
      rhs[2 * sb.busIdx + 1] = (rhs[2 * sb.busIdx + 1] ?? 0) + sb.iiInf;
    }

    // WASM ABI v2 FACTS / SVC / IBR reactive and complex current injections
    for (let i = 0; i < N; i++) {
      const wr = wasmInjR[i]!;
      const wi = wasmInjI[i]!;
      if (wr !== 0 || wi !== 0) {
        rhs[2 * i] = (rhs[2 * i] ?? 0) + wr;
        rhs[2 * i + 1] = (rhs[2 * i + 1] ?? 0) + wi;
      }
    }

    // External boundary current injections from TS-EMT co-simulation (using live bus phasor voltages)
    if (options.boundaryInjections) {
      for (const binj of options.boundaryInjections) {
        const bIdx = netlist.busIndices.get(binj.busNumber);
        if (bIdx !== undefined) {
          const inj = binj.inject(tSec, lastBusVr[bIdx]!, lastBusVi[bIdx]!);
          rhs[2 * bIdx] = (rhs[2 * bIdx] ?? 0) + inj.irPu;
          rhs[2 * bIdx + 1] = (rhs[2 * bIdx + 1] ?? 0) + inj.iiPu;
        }
      }
    }

    // Simultaneous `fmi-ls-rms` Norton-companion nodal stamping (G_eq, B_eq, Ir_hist, Ii_hist)
    let nortonKey = "";
    const nortonStamps: Array<{ bIdx: number; gEq: number; bEq: number }> = [];
    if (options.nortonCompanions) {
      for (const comp of options.nortonCompanions) {
        const bIdx = netlist.busIndices.get(comp.busNumber);
        if (bIdx === undefined) continue;
        const { gEq, bEq, irHist, iiHist } = comp.stampNorton(tSec, dt);
        rhs[2 * bIdx] = (rhs[2 * bIdx] ?? 0) + irHist;
        rhs[2 * bIdx + 1] = (rhs[2 * bIdx + 1] ?? 0) + iiHist;
        nortonStamps.push({ bIdx, gEq, bEq });
        nortonKey += `${bIdx}:${gEq}:${bEq};`;
      }
    }

    let stallSum = 0;
    for (let i = 0; i < N; i++) stallSum += motorStallShuntB[i]!;

    if (
      !cachedNetLu ||
      cachedFaultState !== faultActive ||
      cachedStallSum !== stallSum ||
      cachedNortonKey !== nortonKey
    ) {
      const builder = new SparseTripletBuilder(dim, dim);
      for (let idx = 0; idx < offDiagI.length; idx++) {
        const i = offDiagI[idx]!;
        const k = offDiagK[idx]!;
        const g = offDiagG[idx]!;
        const b = offDiagB[idx]!;
        builder.add(2 * i, 2 * k, g);
        builder.add(2 * i, 2 * k + 1, -b);
        builder.add(2 * i + 1, 2 * k, b);
        builder.add(2 * i + 1, 2 * k + 1, g);
      }

      const diagG = new Float64Array(N);
      const diagB = new Float64Array(N);
      for (let i = 0; i < N; i++) {
        diagG[i] = baseDiagG[i]! + eventShuntG[i]!;
        let b = baseDiagB[i]! + motorStallShuntB[i]! + eventShuntB[i]! + branchFaultB[i]!;
        if (faultActive && i === faultBusIdx) {
          b -= faultB;
        }
        diagB[i] = b;
      }
      for (const ns of nortonStamps) {
        diagG[ns.bIdx] = (diagG[ns.bIdx] ?? 0) + ns.gEq;
        diagB[ns.bIdx] = (diagB[ns.bIdx] ?? 0) + ns.bEq;
      }
      for (let i = 0; i < N; i++) {
        const g = diagG[i]!;
        const b = diagB[i]!;
        builder.add(2 * i, 2 * i, g);
        builder.add(2 * i, 2 * i + 1, -b);
        builder.add(2 * i + 1, 2 * i, b);
        builder.add(2 * i + 1, 2 * i + 1, g);
      }

      const ccs = builder.toCCS();
      cachedNetLu = sparseLuFactor(ccs, { allowPerturbation: true, useAmdOrdering: dim >= 48 });
      cachedFaultState = faultActive;
      cachedStallSum = stallSum;
      cachedNortonKey = nortonKey;
    }

    sparseLuSolve(cachedNetLu!, rhs, netSolVec);

    const vr = new Float64Array(N);
    const vi = new Float64Array(N);
    for (let i = 0; i < N; i++) {
      vr[i] = netSolVec[2 * i] ?? Vm0[i]!;
      vi[i] = netSolVec[2 * i + 1] ?? 0;
      lastBusVr[i] = vr[i]!;
      lastBusVi[i] = vi[i]!;
    }

    const pe = new Float64Array(M);
    const id = new Float64Array(M);
    const iq = new Float64Array(M);
    const vt = new Float64Array(M);
    const xadIfd = new Float64Array(M);
    const xaqIlq = new Float64Array(M);
    const irMach = new Float64Array(M);
    const iiMach = new Float64Array(M);
    for (let m = 0; m < M; m++) {
      const mach = machines[m]!;
      const trip = wasmMachTripMult[m] ?? 1.0;
      const d = deltas[m]!;
      const cosD = Math.cos(d);
      const sinD = Math.sin(d);
      const er = internalEr[m]!;
      const ei = internalEi[m]!;
      const vrm = vr[mach.busIdx]!;
      const vim = vi[mach.busIdx]!;
      vt[m] = Math.hypot(vrm, vim);
      const dvr = er - vrm;
      const dvi = ei - vim;

      if (mach.useSubtransient) {
        const irM = trip * (mach.ygMachReal * dvr - mach.ygMachImag * dvi);
        const iiM = trip * (mach.ygMachReal * dvi + mach.ygMachImag * dvr);
        irMach[m] = irM;
        iiMach[m] = iiM;
        const idM = irM * sinD - iiM * cosD;
        const iqM = irM * cosD + iiM * sinD;
        id[m] = idM;
        iq[m] = iqM;
        const psippd = ppdArr[m]!;
        const psippq = ppqArr[m]!;
        const psid = psippd - mach.xdpp * idM;
        const psiq = -psippq - mach.xqpp * iqM;
        pe[m] = (psid * iqM - psiq * idM) * mach.ratingScale;
        const psipp = Math.hypot(psippd, psippq);
        const iMag = Math.hypot(idM, iqM);
        const epqM = eqPrimes[m]!;
        const epdM = edPrimes[m]!;
        const psikdM = psikds[m]!;
        const psikqM = psikqs[m]!;
        if (mach.isSalient) {
          if (mach.isExpSat) {
            const se = evalPsseExponentialSe(psipp, mach.s10, mach.s12);
            xadIfd[m] =
              mach.k1d * (epqM - psikdM - (mach.xdPrime - mach.xl) * idM) +
              epqM +
              (mach.xd - mach.xdPrime) * idM +
              se * psippd;
            xaqIlq[m] = se * psippq * mach.satQScale;
          } else {
            const seEpq = evalPsseQuadraticSe(epqM + (mach.kis > 0 ? mach.kis * iMag : 0.0), mach.s10, mach.s12);
            xadIfd[m] =
              mach.k1d * (epqM - psikdM - (mach.xdPrime - mach.xl) * idM) +
              epqM * (1.0 + seEpq) +
              (mach.xd - mach.xdPrime) * idM;
            xaqIlq[m] = 0.0;
          }
        } else {
          const satArg = mach.kis > 0 ? psipp + mach.kis * iMag : psipp;
          const se = mach.isExpSat
            ? evalPsseExponentialSe(satArg, mach.s10, mach.s12)
            : evalPsseQuadraticSe(satArg, mach.s10, mach.s12);
          xadIfd[m] =
            mach.k1d * (epqM - psikdM - (mach.xdPrime - mach.xl) * idM) +
            epqM +
            (mach.xd - mach.xdPrime) * idM +
            se * psippd;
          xaqIlq[m] =
            mach.k1q * (epdM - psikqM + (mach.xqPrime - mach.xl) * iqM) +
            epdM -
            (mach.xq - mach.xqPrime) * iqM +
            se * psippq * mach.satQScale;
        }
      } else {
        // Machine armature current I_g = y_g * (E' - V)
        const igr = trip * (mach.ygReal * dvr - mach.ygImag * dvi);
        const igi = trip * (mach.ygReal * dvi + mach.ygImag * dvr);
        irMach[m] = igr / mach.ratingScale;
        iiMach[m] = igi / mach.ratingScale;
        pe[m] = er * igr + ei * igi;
        id[m] = igr * sinD - igi * cosD;
        iq[m] = igr * cosD + igi * sinD;
        xadIfd[m] = eqPrimes[m]! + (mach.xd - mach.xdPrime) * id[m]!;
        xaqIlq[m] = 0.0;
      }
    }

    return { vr, vi, pe, id, iq, vt, xadIfd, xaqIlq, irMach, iiMach };
  };

  // Prepare trajectory series
  const hasDyrModels = Boolean(dyrCase && dyrCase.records.length > 0);
  const stateNames: string[] = [];
  for (const m of machines) {
    stateNames.push(`delta_${m.label}_deg`);
  }
  for (const m of machines) {
    stateNames.push(`freq_${m.label}_Hz`);
  }
  for (const m of machines) {
    stateNames.push(`Pe_${m.label}_MW`);
  }
  if (hasDyrModels) {
    for (const m of machines) {
      stateNames.push(`Efd_${m.label}_pu`);
    }
    for (const m of machines) {
      stateNames.push(`Pm_${m.label}_MW`);
    }
  }
  // Include up to 10 key bus voltages so the plot remains clean on large grids
  const trackedBusIndices: number[] = [];
  for (let i = 0; i < Math.min(N, 10); i++) {
    trackedBusIndices.push(i);
    stateNames.push(`Vm_Bus${netlist.busNumbers[i]}_pu`);
  }
  for (const ml of motorLoads) {
    stateNames.push(`s_motor_Bus${ml.busNum}`);
  }

  const ySeries: number[][] = stateNames.map(() => []);
  const tArr: number[] = [];

  // State vectors per machine: delta, dOmega, eqPrime (Epq), edPrime (Epd), psikd, psikq, efd, pm
  const delta = new Float64Array(M);
  const dOmega = new Float64Array(M);
  const eqPrime = new Float64Array(M);
  const edPrime = new Float64Array(M);
  const psikd = new Float64Array(M);
  const psikq = new Float64Array(M);
  const efd = new Float64Array(M);
  const pm = new Float64Array(M);
  for (let m = 0; m < M; m++) {
    const mach = machines[m]!;
    delta[m] = mach.delta0;
    dOmega[m] = 0.0;
    eqPrime[m] = mach.useSubtransient ? mach.epq0 : mach.EprimeMag;
    edPrime[m] = mach.epd0;
    psikd[m] = mach.psikd0;
    psikq[m] = mach.psikq0;
    efd[m] = mach.efd0;
    pm[m] = mach.Pm0;
  }

  // Initialize optional Wasm-Machina user-written DLL models (`MODE = 1`)
  const dllRuntimeModels = (options.userDllModels ?? []).map((u, idx) => {
    const nSt = Math.max(1, u.numStates ?? 4);
    const state = new Float64Array(nSt);
    const dstate = new Float64Array(nSt);
    const machIdx = machines.findIndex((m) => m.busNum === u.busNumber);
    const eterm0 = machIdx >= 0 ? Vm0[machines[machIdx]!.busIdx]! : 1.0;
    const efdInit = machIdx >= 0 ? efd[machIdx]! : 1.0;
    const pmechInit = machIdx >= 0 ? pm[machIdx]! : 0.8;
    const initRes = u.runner.stepModel(u.symbolName, 1, {
      mc: idx + 1,
      islot: 1,
      time: 0.0,
      delt: dt,
      con: u.con,
      state,
      dstate,
      eterm: eterm0,
      speed: 0.0,
      efd: efdInit,
      pmech: pmechInit,
    });
    return {
      config: u,
      mc: idx + 1,
      machIdx,
      state: initRes.state,
      dstate: initRes.dstate,
    };
  });

  // Initialize zero-copy batched AssemblyScript standard-library session + optional FMU models
  const wasmCaseWithDyr = options.dyr ? { ...psseCase, dyr: options.dyr } : psseCase;
  const wasmBatchSession = options.useWasmStdLib !== false ? createWasmDyrBatchSession(wasmCaseWithDyr) : undefined;
  const initNetForWasm = wasmBatchSession
    ? solveNetworkVoltages(delta, eqPrime, edPrime, psikd, psikq, false, 0)
    : undefined;
  const wasmBatchBinding = wasmBatchSession
    ? wasmBatchSession.slots.map((slot) => {
        const machIdx = machines.findIndex((m) => m.busNum === slot.busNumber);
        const busIdx = machIdx >= 0 ? machines[machIdx]!.busIdx : (netlist.busIndices.get(slot.busNumber) ?? -1);
        const vr0 = busIdx >= 0 ? (initNetForWasm?.vr[busIdx] ?? Vm0[busIdx]! * Math.cos(Va0[busIdx]!)) : 1.0;
        const vi0 = busIdx >= 0 ? (initNetForWasm?.vi[busIdx] ?? Vm0[busIdx]! * Math.sin(Va0[busIdx]!)) : 0.0;
        const eterm0 = Math.max(0.05, Math.hypot(vr0, vi0));
        const efdInit = machIdx >= 0 ? efd[machIdx]! : 1.0;
        const pmechInit = machIdx >= 0 ? pm[machIdx]! / machines[machIdx]!.ratingScale : 0.8;
        const ifdInit = machIdx >= 0 ? (initNetForWasm?.xadIfd[machIdx] ?? efdInit) : efdInit;
        const irInit = machIdx >= 0 ? -(initNetForWasm?.irMach[machIdx] ?? 0) : 0;
        const iiInit = machIdx >= 0 ? -(initNetForWasm?.iiMach[machIdx] ?? 0) : 0;
        wasmBatchSession.writeSlotIo(slot.index, {
          eterm: eterm0,
          speedDev: 0.0,
          efd: efdInit,
          pmech: pmechInit,
          vr: vr0,
          vi: vi0,
          ifd: ifdInit,
          irMach: irInit,
          iiMach: iiInit,
        });
        return { slot, machIdx, busIdx };
      })
    : [];
  if (wasmBatchSession) {
    wasmBatchSession.initAll();
  }

  const linkedDynamicModels = [
    ...(options.fmuModels ?? []),
    ...(options.useWasmStdLib !== false && !wasmBatchSession ? instantiateWasmDyrModelsForCase(wasmCaseWithDyr) : []),
  ].map((model) => {
    const machIdx = machines.findIndex((m) => m.busNum === model.busNumber);
    const busIdx = machIdx >= 0 ? machines[machIdx]!.busIdx : (netlist.busIndices.get(model.busNumber) ?? -1);
    const eterm0 = busIdx >= 0 ? Vm0[busIdx]! : 1.0;
    const efdInit = machIdx >= 0 ? efd[machIdx]! : 1.0;
    const pmechInit = machIdx >= 0 ? pm[machIdx]! : 0.8;
    const vr0 = busIdx >= 0 ? eterm0 * Math.cos(Va0[busIdx]!) : 1.0;
    const vi0 = busIdx >= 0 ? eterm0 * Math.sin(Va0[busIdx]!) : 0.0;
    model.init({ eterm: eterm0, speedDev: 0.0, efd: efdInit, pmech: pmechInit, vr: vr0, vi: vi0 });
    return { model, machIdx, busIdx };
  });

  // Track external component ownership per machine to prevent TS RK4 from fighting WASM/DLL/FMU updates
  const hasExternalExciter = new Uint8Array(M);
  const hasExternalGovernor = new Uint8Array(M);
  const extVsPss = new Float64Array(M);
  for (const dm of dllRuntimeModels) {
    if (dm.machIdx >= 0) hasExternalExciter[dm.machIdx] = 1;
  }
  for (const b of wasmBatchBinding) {
    if (b.machIdx < 0) continue;
    if (b.slot.category === "exciter" || b.slot.category === "limiter") hasExternalExciter[b.machIdx] = 1;
    if (b.slot.category === "governor") hasExternalGovernor[b.machIdx] = 1;
  }
  for (const lm of linkedDynamicModels) {
    if (lm.machIdx < 0) continue;
    if (lm.model.category === "exciter" || lm.model.category === "limiter") hasExternalExciter[lm.machIdx] = 1;
    if (lm.model.category === "governor") hasExternalGovernor[lm.machIdx] = 1;
  }

  const nSteps = Math.max(10, Math.round(stopTime / dt));
  let maxRotorAngleSpreadDeg = 0;
  let maxFreqDeviationHz = 0;
  let minBusVoltagePu = 2.0;

  const appliedEvents = new Set<number>();

  for (let step = 0; step <= nSteps; step++) {
    const t = Number((step * dt).toFixed(4));
    for (let ei = 0; ei < sortedEvents.length; ei++) {
      if (appliedEvents.has(ei)) continue;
      const ev = sortedEvents[ei]!;
      if (t >= ev.timeSec - 1e-9) {
        appliedEvents.add(ei);
        if (ev.type === "trip_generator" && ev.busNumber !== undefined) {
          for (let m = 0; m < M; m++) {
            if (machines[m]!.busNum === ev.busNumber) {
              wasmMachTripMult[m] = 0.0;
            }
          }
        } else if (ev.type === "shed_load" && ev.busNumber !== undefined) {
          const bIdx = netlist.busIndices.get(ev.busNumber);
          if (bIdx !== undefined) {
            const scale = Math.max(0.0, Math.min(1.0, ev.loadScale ?? 0.0));
            const shedFrac = 1.0 - scale;
            const bRes = pf.buses[bIdx];
            const vm2 = Math.max(0.25, (Vm0[bIdx] ?? 1.0) * (Vm0[bIdx] ?? 1.0));
            const gLoad = (bRes?.plMw ?? 0) / sbase / vm2;
            const bLoad = -((bRes?.qlMvar ?? 0) / sbase) / vm2;
            eventShuntG[bIdx] = (eventShuntG[bIdx] ?? 0) - shedFrac * gLoad;
            eventShuntB[bIdx] = (eventShuntB[bIdx] ?? 0) - shedFrac * bLoad;
            cachedNetLu = null;
          }
        } else if (ev.type === "trip_branch" && ev.busNumber !== undefined && ev.toBusNumber !== undefined) {
          const idxA = netlist.busIndices.get(ev.busNumber);
          const idxB = netlist.busIndices.get(ev.toBusNumber);
          const cleanCkt = (ev.ckt ?? "1").trim() || "1";
          const br = psseCase.branches.find(
            (x) =>
              ((x.i === ev.busNumber && Math.abs(x.j) === ev.toBusNumber) ||
                (x.i === ev.toBusNumber && Math.abs(x.j) === ev.busNumber)) &&
              (x.ckt.trim() || "1") === cleanCkt,
          );
          if (idxA !== undefined && idxB !== undefined && br) {
            const denom = br.r * br.r + br.x * br.x;
            if (denom > 1e-12) {
              const gSer = br.r / denom;
              const bSer = -br.x / denom;
              for (let k = 0; k < offDiagI.length; k++) {
                if ((offDiagI[k] === idxA && offDiagK[k] === idxB) || (offDiagI[k] === idxB && offDiagK[k] === idxA)) {
                  offDiagG[k] = (offDiagG[k] ?? 0) + gSer;
                  offDiagB[k] = (offDiagB[k] ?? 0) + bSer;
                }
              }
              eventShuntG[idxA] = (eventShuntG[idxA] ?? 0) - gSer;
              eventShuntB[idxA] = (eventShuntB[idxA] ?? 0) - (bSer + br.b * 0.5);
              eventShuntG[idxB] = (eventShuntG[idxB] ?? 0) - gSer;
              eventShuntB[idxB] = (eventShuntB[idxB] ?? 0) - (bSer + br.b * 0.5);
              cachedNetLu = null;
            }
          }
        } else if (ev.type === "clear_fault") {
          branchFaultB.fill(0);
          cachedNetLu = null;
        } else if (ev.type === "branch_fault" && ev.busNumber !== undefined && ev.toBusNumber !== undefined) {
          const idxA = netlist.busIndices.get(ev.busNumber);
          const idxB = netlist.busIndices.get(ev.toBusNumber);
          const pct = Math.max(0.05, Math.min(0.95, (ev.faultPositionPct ?? 50) / 100));
          if (idxA !== undefined) {
            branchFaultB[idxA] = (branchFaultB[idxA] ?? 0) - faultB * (1 - pct);
            cachedNetLu = null;
          }
          if (idxB !== undefined) {
            branchFaultB[idxB] = (branchFaultB[idxB] ?? 0) - faultB * pct;
            cachedNetLu = null;
          }
        } else if (ev.type === "step_reference" && ev.busNumber !== undefined) {
          for (let m = 0; m < M; m++) {
            const mach = machines[m]!;
            if (mach.busNum === ev.busNumber) {
              if (ev.pmechStepPu !== undefined) {
                mach.Pm0 += ev.pmechStepPu;
              }
              if (ev.vrefStepPu !== undefined) {
                mach.vRef += ev.vrefStepPu;
              }
            }
          }
        }
      }
    }
    const faultActive = t >= faultStart - 1e-9 && t < faultClear - 1e-9;

    const netStep = solveNetworkVoltages(delta, eqPrime, edPrime, psikd, psikq, faultActive, t);
    const { vr, vi, pe } = netStep;

    tArr.push(t);
    let sIdx = 0;

    let minDeltaDeg = Infinity;
    let maxDeltaDeg = -Infinity;

    for (let m = 0; m < M; m++) {
      const mach = machines[m]!;
      const deg = ((delta[m]! + mach.deltaOutputOffsetRad) * 180.0) / Math.PI;
      if (deg < minDeltaDeg) minDeltaDeg = deg;
      if (deg > maxDeltaDeg) maxDeltaDeg = deg;
      ySeries[sIdx++]!.push(Number(deg.toFixed(4)));
    }
    if (M > 0 && maxDeltaDeg - minDeltaDeg > maxRotorAngleSpreadDeg) {
      maxRotorAngleSpreadDeg = maxDeltaDeg - minDeltaDeg;
    }

    for (let m = 0; m < M; m++) {
      const dfHz = dOmega[m]! / (2 * Math.PI);
      const freqHz = f0 + dfHz;
      if (Math.abs(dfHz) > maxFreqDeviationHz) maxFreqDeviationHz = Math.abs(dfHz);
      ySeries[sIdx++]!.push(Number(freqHz.toFixed(5)));
    }

    for (let m = 0; m < M; m++) {
      ySeries[sIdx++]!.push(Number((pe[m]! * sbase).toFixed(3)));
    }

    if (hasDyrModels) {
      for (let m = 0; m < M; m++) {
        ySeries[sIdx++]!.push(Number(efd[m]!.toFixed(4)));
      }
      for (let m = 0; m < M; m++) {
        ySeries[sIdx++]!.push(Number((pm[m]! * sbase).toFixed(3)));
      }
    }

    for (const bIdx of trackedBusIndices) {
      const vm = Math.sqrt(vr[bIdx]! * vr[bIdx]! + vi[bIdx]! * vi[bIdx]!);
      if (vm < minBusVoltagePu) minBusVoltagePu = vm;
      ySeries[sIdx++]!.push(Number(vm.toFixed(4)));
    }

    for (const ml of motorLoads) {
      ySeries[sIdx++]!.push(Number(ml.slip.toFixed(4)));
    }

    if (options.onStep) {
      const busMap = new Map<number, { vmPu: number; vaRad: number; vrPu: number; viPu: number }>();
      for (let i = 0; i < N; i++) {
        const bNum = netlist.busNumbers[i]!;
        const vrm = vr[i]!;
        const vim = vi[i]!;
        busMap.set(bNum, {
          vmPu: Math.hypot(vrm, vim),
          vaRad: Math.atan2(vim, vrm),
          vrPu: vrm,
          viPu: vim,
        });
      }
      options.onStep(t, busMap);
    }

    if (step === nSteps) break;

    // Step composite load induction motors (WECC CMPLDW / CLOD / CIM5 FIDVR stall & slip dynamics)
    for (const ml of motorLoads) {
      const vm = Math.hypot(vr[ml.busIdx]!, vi[ml.busIdx]!);
      if (!ml.isStalled) {
        if (vm < ml.vStallPu) {
          ml.stallTimerSec += dt;
          if (ml.stallTimerSec >= ml.tStallSec) {
            ml.isStalled = true;
            ml.slip = 1.0;
          }
        } else {
          ml.stallTimerSec = Math.max(0.0, ml.stallTimerSec - 0.5 * dt);
        }
        if (!ml.isStalled) {
          // Induction motor electromechanical slip ODE: 2*Hm * ds/dt = Tm - Te(V, s)
          const sSafe = Math.max(0.005, ml.slip);
          const tePu = (vm * vm * (sSafe / 0.025)) / (1.0 + Math.pow(sSafe / 0.12, 2));
          const tmPu = 1.0;
          const dsDt = (tmPu - tePu) / 1.2;
          ml.slip = Math.min(1.0, Math.max(0.005, ml.slip + dt * dsDt));
        }
      }
      // Locked-rotor / high-slip reactive current draw increases inductive shunt susceptance (FIDVR)
      motorStallShuntB[ml.busIdx] = ml.isStalled
        ? -3.2 * ml.fMotor * ml.pl0Pu
        : -0.6 * ml.fMotor * ml.pl0Pu * Math.max(0.0, (ml.slip - 0.025) / 0.975);
    }

    // Advance (delta, dOmega, eqPrime, efd, pm) via RK4
    const evalDerivs = (
      curDelta: Float64Array,
      curDOmega: Float64Array,
      curEqPrime: Float64Array,
      curEdPrime: Float64Array,
      curPsikd: Float64Array,
      curPsikq: Float64Array,
      curEfd: Float64Array,
      curPm: Float64Array,
      isFault: boolean,
    ) => {
      const {
        pe: curPe,
        id: curId,
        iq: curIq,
        vt: curVt,
        xadIfd: curXadIfd,
        xaqIlq: curXaqIlq,
      } = solveNetworkVoltages(curDelta, curEqPrime, curEdPrime, curPsikd, curPsikq, isFault);
      const dDelta = new Float64Array(M);
      const ddOmega = new Float64Array(M);
      const dEqPrime = new Float64Array(M);
      const dEdPrime = new Float64Array(M);
      const dPsikd = new Float64Array(M);
      const dPsikq = new Float64Array(M);
      const dEfd = new Float64Array(M);
      const dPm = new Float64Array(M);

      for (let m = 0; m < M; m++) {
        const mach = machines[m]!;
        dDelta[m] = curDOmega[m]!;
        const speedDevPu = curDOmega[m]! / omega0;

        if (!hasExternalGovernor[m]) {
          if (mach.govDroopInv <= 0) {
            dPm[m] = 0.0;
          } else {
            const pTarget = Math.min(mach.pMaxPu, Math.max(mach.pMinPu, mach.Pm0 - mach.govDroopInv * speedDevPu));
            dPm[m] = (pTarget - curPm[m]!) / mach.tGov;
          }
        }

        const pAccel = curPm[m]! - curPe[m]! - mach.D * speedDevPu;
        ddOmega[m] = (omega0 / (2 * mach.H)) * pAccel;

        if (mach.hasExciter) {
          if (!hasExternalExciter[m]) {
            const vPss = mach.ksPss * speedDevPu + extVsPss[m]!;
            const efdTarget = Math.min(mach.efdMax, Math.max(mach.efdMin, mach.ka * (mach.vRef - curVt[m]! + vPss)));
            dEfd[m] = (efdTarget - curEfd[m]!) / mach.ta;
          }
          if (mach.useSubtransient) {
            dEqPrime[m] = (curEfd[m]! - curXadIfd[m]!) / mach.td0Prime;
            dEdPrime[m] = mach.isSalient ? 0.0 : -curXaqIlq[m]! / mach.tq0Prime;
            dPsikd[m] = (curEqPrime[m]! - curPsikd[m]! - (mach.xdPrime - mach.xl) * curId[m]!) / mach.td0pp;
            dPsikq[m] = mach.isSalient
              ? (-curPsikq[m]! + (mach.xq - mach.xqpp) * curIq[m]! - (mach.isExpSat ? curXaqIlq[m]! : 0.0)) / mach.tq0pp
              : (curEdPrime[m]! - curPsikq[m]! + (mach.xqPrime - mach.xl) * curIq[m]!) / mach.tq0pp;
          } else {
            const satTerm =
              mach.s10 > 0 && mach.s12 > 0
                ? evalPsseQuadraticSe(curEqPrime[m]!, mach.s10, mach.s12) * curEqPrime[m]!
                : 0.08 * Math.pow(Math.max(0.0, curEqPrime[m]! - 0.8), 2);
            dEqPrime[m] =
              (curEfd[m]! + mach.efdEquilibOffset - curEqPrime[m]! - satTerm - (mach.xd - mach.xdPrime) * curId[m]!) /
              mach.td0Prime;
          }
        }
      }
      return { dDelta, ddOmega, dEqPrime, dEdPrime, dPsikd, dPsikq, dEfd, dPm };
    };

    const stepWasmAndFmModules = (tStart: number, hStep: number, netSnap: typeof netStep) => {
      wasmInjR.fill(0);
      wasmInjI.fill(0);
      if (wasmBatchSession) {
        for (let bi = 0; bi < wasmBatchBinding.length; bi++) {
          const b = wasmBatchBinding[bi]!;
          if (b.busIdx < 0) continue;
          const vrCur = netSnap.vr[b.busIdx] ?? 1.0;
          const viCur = netSnap.vi[b.busIdx] ?? 0.0;
          const vtCur = Math.max(0.05, Math.hypot(vrCur, viCur));
          const m = b.machIdx;
          wasmBatchSession.writeSlotIo(b.slot.index, {
            eterm: vtCur,
            speedDev: m >= 0 ? dOmega[m]! / omega0 : 0.0,
            efd: m >= 0 ? efd[m]! : 1.0,
            pmech: m >= 0 ? pm[m]! / machines[m]!.ratingScale : 0.8,
            vr: vrCur,
            vi: viCur,
            ifd: m >= 0 ? netSnap.xadIfd[m]! : 1.0,
            irMach: m >= 0 ? -netSnap.irMach[m]! : 0.0,
            iiMach: m >= 0 ? -netSnap.iiMach[m]! : 0.0,
          });
        }
        wasmBatchSession.stepAll(tStart, hStep);
        for (let bi = 0; bi < wasmBatchBinding.length; bi++) {
          const b = wasmBatchBinding[bi]!;
          if (b.busIdx < 0) continue;
          const out = wasmBatchSession.readSlotOutput(b.slot.index);
          const cat = b.slot.category;
          const m = b.machIdx;
          const mach = m >= 0 ? machines[m] : undefined;
          if (mach && m >= 0) {
            if ((cat === "exciter" || cat === "limiter") && Number.isFinite(out.efd)) {
              efd[m] = Math.min(mach.efdMax, Math.max(mach.efdMin, out.efd));
            }
            if (cat === "governor" && Number.isFinite(out.pmech)) {
              pm[m] = Math.min(mach.pMaxPu, Math.max(mach.pMinPu, out.pmech * mach.ratingScale));
            }
            if (cat === "stabilizer" && Number.isFinite(out.vsPss)) {
              if (!hasExternalExciter[m]) {
                extVsPss[m] = out.vsPss;
              } else {
                efd[m] = Math.min(mach.efdMax, Math.max(mach.efdMin, efd[m]! + out.vsPss));
              }
            }
            if (cat === "relay" && Number.isFinite(out.tripMult) && out.tripMult < 0.5) {
              wasmMachTripMult[m] = 0.0;
            }
          }
          if ((cat === "facts" || cat === "load" || cat === "hvdc") && Number.isFinite(out.qSvc)) {
            const vrCur = netSnap.vr[b.busIdx] ?? 1.0;
            const viCur = netSnap.vi[b.busIdx] ?? 0.0;
            const v2 = Math.max(0.01, vrCur * vrCur + viCur * viCur);
            wasmInjR[b.busIdx] = (wasmInjR[b.busIdx] ?? 0) + (out.qSvc * viCur) / v2;
            wasmInjI[b.busIdx] = (wasmInjI[b.busIdx] ?? 0) - (out.qSvc * vrCur) / v2;
          }
        }
      }
    };

    const advanceMachineRk4 = (hStep: number) => {
      const k1 = evalDerivs(delta, dOmega, eqPrime, edPrime, psikd, psikq, efd, pm, faultActive);
      const d2 = new Float64Array(M);
      const w2 = new Float64Array(M);
      const eq2 = new Float64Array(M);
      const ed2 = new Float64Array(M);
      const pkd2 = new Float64Array(M);
      const pkq2 = new Float64Array(M);
      const ef2 = new Float64Array(M);
      const pm2 = new Float64Array(M);
      for (let m = 0; m < M; m++) {
        d2[m] = delta[m]! + 0.5 * hStep * k1.dDelta[m]!;
        w2[m] = dOmega[m]! + 0.5 * hStep * k1.ddOmega[m]!;
        eq2[m] = eqPrime[m]! + 0.5 * hStep * k1.dEqPrime[m]!;
        ed2[m] = edPrime[m]! + 0.5 * hStep * k1.dEdPrime[m]!;
        pkd2[m] = psikd[m]! + 0.5 * hStep * k1.dPsikd[m]!;
        pkq2[m] = psikq[m]! + 0.5 * hStep * k1.dPsikq[m]!;
        ef2[m] = efd[m]! + 0.5 * hStep * k1.dEfd[m]!;
        pm2[m] = pm[m]! + 0.5 * hStep * k1.dPm[m]!;
      }
      const k2 = evalDerivs(d2, w2, eq2, ed2, pkd2, pkq2, ef2, pm2, faultActive);

      const d3 = new Float64Array(M);
      const w3 = new Float64Array(M);
      const eq3 = new Float64Array(M);
      const ed3 = new Float64Array(M);
      const pkd3 = new Float64Array(M);
      const pkq3 = new Float64Array(M);
      const ef3 = new Float64Array(M);
      const pm3 = new Float64Array(M);
      for (let m = 0; m < M; m++) {
        d3[m] = delta[m]! + 0.5 * hStep * k2.dDelta[m]!;
        w3[m] = dOmega[m]! + 0.5 * hStep * k2.ddOmega[m]!;
        eq3[m] = eqPrime[m]! + 0.5 * hStep * k2.dEqPrime[m]!;
        ed3[m] = edPrime[m]! + 0.5 * hStep * k2.dEdPrime[m]!;
        pkd3[m] = psikd[m]! + 0.5 * hStep * k2.dPsikd[m]!;
        pkq3[m] = psikq[m]! + 0.5 * hStep * k2.dPsikq[m]!;
        ef3[m] = efd[m]! + 0.5 * hStep * k2.dEfd[m]!;
        pm3[m] = pm[m]! + 0.5 * hStep * k2.dPm[m]!;
      }
      const k3 = evalDerivs(d3, w3, eq3, ed3, pkd3, pkq3, ef3, pm3, faultActive);

      const d4 = new Float64Array(M);
      const w4 = new Float64Array(M);
      const eq4 = new Float64Array(M);
      const ed4 = new Float64Array(M);
      const pkd4 = new Float64Array(M);
      const pkq4 = new Float64Array(M);
      const ef4 = new Float64Array(M);
      const pm4 = new Float64Array(M);
      for (let m = 0; m < M; m++) {
        d4[m] = delta[m]! + hStep * k3.dDelta[m]!;
        w4[m] = dOmega[m]! + hStep * k3.ddOmega[m]!;
        eq4[m] = eqPrime[m]! + hStep * k3.dEqPrime[m]!;
        ed4[m] = edPrime[m]! + hStep * k3.dEdPrime[m]!;
        pkd4[m] = psikd[m]! + hStep * k3.dPsikd[m]!;
        pkq4[m] = psikq[m]! + hStep * k3.dPsikq[m]!;
        ef4[m] = efd[m]! + hStep * k3.dEfd[m]!;
        pm4[m] = pm[m]! + hStep * k3.dPm[m]!;
      }
      const k4 = evalDerivs(d4, w4, eq4, ed4, pkd4, pkq4, ef4, pm4, faultActive);

      for (let m = 0; m < M; m++) {
        const mach = machines[m]!;
        delta[m] = delta[m]! + (hStep / 6.0) * (k1.dDelta[m]! + 2 * k2.dDelta[m]! + 2 * k3.dDelta[m]! + k4.dDelta[m]!);
        dOmega[m] =
          dOmega[m]! + (hStep / 6.0) * (k1.ddOmega[m]! + 2 * k2.ddOmega[m]! + 2 * k3.ddOmega[m]! + k4.ddOmega[m]!);
        eqPrime[m] = mach.useSubtransient
          ? eqPrime[m]! +
            (hStep / 6.0) * (k1.dEqPrime[m]! + 2 * k2.dEqPrime[m]! + 2 * k3.dEqPrime[m]! + k4.dEqPrime[m]!)
          : Math.max(
              0.2,
              eqPrime[m]! +
                (hStep / 6.0) * (k1.dEqPrime[m]! + 2 * k2.dEqPrime[m]! + 2 * k3.dEqPrime[m]! + k4.dEqPrime[m]!),
            );
        if (mach.useSubtransient) {
          edPrime[m] =
            edPrime[m]! +
            (hStep / 6.0) * (k1.dEdPrime[m]! + 2 * k2.dEdPrime[m]! + 2 * k3.dEdPrime[m]! + k4.dEdPrime[m]!);
          psikd[m] =
            psikd[m]! + (hStep / 6.0) * (k1.dPsikd[m]! + 2 * k2.dPsikd[m]! + 2 * k3.dPsikd[m]! + k4.dPsikd[m]!);
          psikq[m] =
            psikq[m]! + (hStep / 6.0) * (k1.dPsikq[m]! + 2 * k2.dPsikq[m]! + 2 * k3.dPsikq[m]! + k4.dPsikq[m]!);
        }
        efd[m] = Math.min(
          mach.efdMax,
          Math.max(
            mach.efdMin,
            efd[m]! + (hStep / 6.0) * (k1.dEfd[m]! + 2 * k2.dEfd[m]! + 2 * k3.dEfd[m]! + k4.dEfd[m]!),
          ),
        );
        pm[m] = Math.min(
          mach.pMaxPu,
          Math.max(mach.pMinPu, pm[m]! + (hStep / 6.0) * (k1.dPm[m]! + 2 * k2.dPm[m]! + 2 * k3.dPm[m]! + k4.dPm[m]!)),
        );
      }
    };

    // Symmetric 2nd-order Strang splitting for coupled WASM controls + generator RK4
    if (wasmBatchSession && dt > 1e-4) {
      stepWasmAndFmModules(t, 0.5 * dt, netStep);
      advanceMachineRk4(dt);
      const midNet = solveNetworkVoltages(delta, eqPrime, edPrime, psikd, psikq, faultActive, t + dt);
      stepWasmAndFmModules(t + 0.5 * dt, 0.5 * dt, midNet);
    } else {
      advanceMachineRk4(dt);
      if (wasmBatchSession) {
        stepWasmAndFmModules(t, dt, netStep);
      }
    }

    // Step Wasm-Machina user-written DLL models (`MODE = 2` derivatives & `MODE = 3` outputs)
    for (const dm of dllRuntimeModels) {
      if (dm.machIdx < 0) continue;
      const m = dm.machIdx;
      const mach = machines[m]!;
      const vtCur = Math.hypot(vr[mach.busIdx]!, vi[mach.busIdx]!);
      const speedCur = dOmega[m]! / omega0;
      const res2 = dm.config.runner.stepModel(dm.config.symbolName, 2, {
        mc: dm.mc,
        islot: 1,
        time: t,
        delt: dt,
        con: dm.config.con,
        state: dm.state,
        dstate: dm.dstate,
        eterm: vtCur,
        speed: speedCur,
        efd: efd[m]!,
        pmech: pm[m]!,
      });
      for (let i = 0; i < dm.state.length; i++) {
        dm.state[i] = res2.state[i]! + dt * res2.dstate[i]!;
      }
      const res3 = dm.config.runner.stepModel(dm.config.symbolName, 3, {
        mc: dm.mc,
        islot: 1,
        time: t + dt,
        delt: dt,
        con: dm.config.con,
        state: dm.state,
        dstate: res2.dstate,
        eterm: vtCur,
        speed: speedCur,
        efd: res2.efd,
        pmech: res2.pmech,
      });
      dm.state = res3.state;
      dm.dstate = res3.dstate;
      if (Number.isFinite(res3.efd) && res3.efd !== 0) {
        efd[m] = Math.min(mach.efdMax, Math.max(mach.efdMin, res3.efd));
      }
    }

    // Step linked FMU / fallback per-instance dynamic models
    for (const lm of linkedDynamicModels) {
      if (lm.busIdx < 0) continue;
      const bIdx = lm.busIdx;
      const vrCur = vr[bIdx] ?? 1.0;
      const viCur = vi[bIdx] ?? 0.0;
      const vtCur = Math.max(0.05, Math.hypot(vrCur, viCur));
      const m = lm.machIdx;
      const mach = m >= 0 ? machines[m] : undefined;
      const speedCur = m >= 0 ? dOmega[m]! / omega0 : 0.0;
      const efdIn = m >= 0 ? efd[m]! : 1.0;
      const pmIn = m >= 0 ? pm[m]! : 0.8;

      const out = lm.model.doStep(t, dt, {
        eterm: vtCur,
        speedDev: speedCur,
        efd: efdIn,
        pmech: pmIn,
        vr: vrCur,
        vi: viCur,
      });

      const cat = lm.model.category;
      if (mach && m >= 0) {
        if ((!cat || cat === "exciter" || cat === "limiter") && out.efd !== undefined && Number.isFinite(out.efd)) {
          hasExternalExciter[m] = 1;
          efd[m] = Math.min(mach.efdMax, Math.max(mach.efdMin, out.efd));
        }
        if ((!cat || cat === "governor") && out.pmech !== undefined && Number.isFinite(out.pmech)) {
          hasExternalGovernor[m] = 1;
          pm[m] = Math.min(mach.pMaxPu, Math.max(0.0, out.pmech));
        }
        if (cat === "stabilizer" && out.vsPss !== undefined && Number.isFinite(out.vsPss)) {
          if (!hasExternalExciter[m]) {
            extVsPss[m] = out.vsPss;
          } else {
            efd[m] = Math.min(mach.efdMax, Math.max(mach.efdMin, efd[m]! + out.vsPss));
          }
        }
        if (out.tripMult !== undefined && Number.isFinite(out.tripMult) && out.tripMult < 0.5) {
          wasmMachTripMult[m] = 0.0;
        }
      }
      if ((cat === "facts" || cat === "load") && out.qSvc !== undefined && Number.isFinite(out.qSvc)) {
        // Convert reactive power injection Q into complex current I = (-j Q) / V^* -> (Q*Vi, -Q*Vr)/|V|^2
        const v2 = Math.max(0.01, vrCur * vrCur + viCur * viCur);
        wasmInjR[bIdx] = (wasmInjR[bIdx] ?? 0) + (out.qSvc * viCur) / v2;
        wasmInjI[bIdx] = (wasmInjI[bIdx] ?? 0) - (out.qSvc * vrCur) / v2;
      }
    }

    // Advance `fmi-ls-rms` Norton companions with solved bus voltage phasors
    if (options.nortonCompanions) {
      for (const comp of options.nortonCompanions) {
        const bIdx = netlist.busIndices.get(comp.busNumber);
        if (bIdx === undefined) continue;
        comp.doStep(t, dt, vr[bIdx] ?? 1.0, vi[bIdx] ?? 0.0);
      }
    }
  }

  const variables: Record<string, number[]> = {};
  for (let i = 0; i < stateNames.length; i++) {
    variables[stateNames[i]!] = ySeries[i]!;
  }

  const result: PsseTransientResult = {
    t: tArr,
    states: stateNames,
    y: ySeries,
    variables,
    summary: {
      convergedPowerFlow: pf.converged,
      stable: maxRotorAngleSpreadDeg < 180.0,
      faultBus: faultBusNum,
      faultStartSec: faultStart,
      faultClearSec: faultClear,
      maxRotorAngleSpreadDeg: Number(maxRotorAngleSpreadDeg.toFixed(2)),
      maxFreqDeviationHz: Number(maxFreqDeviationHz.toFixed(4)),
      minBusVoltagePu: Number((minBusVoltagePu === 2.0 ? 1.0 : minBusVoltagePu).toFixed(4)),
    },
  };

  if (options.verifyFormal) {
    const cfg = typeof options.verifyFormal === "object" ? options.verifyFormal : {};
    const fNom = psseCase.header.basfrq > 0 ? psseCase.header.basfrq : 60.0;
    const stl = verifyPsseTrajectoryStl(result, {
      fNominalHz: fNom,
      recoveryStartSec: faultClear + 0.5,
      ...cfg.stl,
    });
    const runCct = cfg.criticalClearing ?? Boolean(options.dyr ?? psseCase.dyr);
    const clearingBarrier = runCct
      ? verifyCriticalClearingBarrier(options.dyr && !psseCase.dyr ? { ...psseCase, dyr: options.dyr } : psseCase, {
          clearingTimeSec: Math.max(0.01, faultClear - faultStart),
        })
      : undefined;
    result.formalVerification = {
      stl,
      clearingBarrier,
      diagnostics: [...stl.diagnostics, ...(clearingBarrier?.diagnostics ?? [])],
    };
  }

  return result;
}

/**
 * Formats an AC Power Flow solution into a human-readable engineering report.
 */
export function formatPowerFlowReport(
  sol: PowerFlowSolution,
  caseTitle = "PSS/E BASE CASE",
  psseCase?: PsseCase,
): string {
  const lines: string[] = [];
  lines.push(`================================================================================`);
  lines.push(`  PSS/E AC POWER FLOW SOLUTION REPORT — ${caseTitle}`);
  lines.push(`================================================================================`);
  lines.push(
    `  Status      : ${sol.converged ? "CONVERGED" : "DID NOT CONVERGE"} (${sol.iterations} iterations, algorithm: ${sol.algorithm})`,
  );
  lines.push(`  Max Mismatch: ${sol.maxMismatchPu.toExponential(3)} p.u.`);
  lines.push(`  Total Gen   : ${sol.totalGenMw.toFixed(2)} MW / ${sol.totalGenMvar.toFixed(2)} Mvar`);
  lines.push(`  Total Load  : ${sol.totalLoadMw.toFixed(2)} MW / ${sol.totalLoadMvar.toFixed(2)} Mvar`);
  lines.push(`  Total Losses: ${sol.totalLossMw.toFixed(2)} MW / ${sol.totalLossMvar.toFixed(2)} Mvar`);
  lines.push(`--------------------------------------------------------------------------------`);
  lines.push(`  BUS VOLTAGE & INJECTION SUMMARY`);
  lines.push(`  Bus   Name           Base kV  Type    Vm (pu)   Va (deg)    Pg (MW)   Qg (Mvar)   Pl (MW)   Ql (Mvar)`);
  lines.push(`  ----  -------------  -------  -----  --------  ---------  ---------  ----------  --------  ----------`);
  for (const b of sol.buses) {
    lines.push(
      `  ${String(b.busNumber).padStart(4)}  ${b.name.padEnd(13).slice(0, 13)}  ${b.baseKv.toFixed(1).padStart(7)}  ${b.type.padEnd(5)}  ${b.vm.toFixed(4).padStart(8)}  ${b.va.toFixed(3).padStart(9)}  ${b.pgMw.toFixed(2).padStart(9)}  ${b.qgMvar.toFixed(2).padStart(10)}  ${b.plMw.toFixed(2).padStart(8)}  ${b.qlMvar.toFixed(2).padStart(10)}`,
    );
  }
  lines.push(`--------------------------------------------------------------------------------`);
  lines.push(`  BRANCH & TRANSFORMER POWER FLOWS`);
  lines.push(
    `  From    To  Ckt    P_from (MW)   Q_from (Mvar)    P_to (MW)   Q_to (Mvar)   Loss (MW)   Flow (MVA)   Load (%)`,
  );
  lines.push(
    `  ----  ----  ---  -------------  --------------  -----------  ------------  ----------  -----------  ---------`,
  );
  for (const br of sol.branches) {
    const pctStr = br.loadingPercent !== undefined ? `${br.loadingPercent.toFixed(1)}%` : "-";
    lines.push(
      `  ${String(br.fromBus).padStart(4)}  ${String(br.toBus).padStart(4)}  ${br.ckt.padEnd(3).slice(0, 3)}  ${br.pFromMw.toFixed(2).padStart(13)}  ${br.qFromMvar.toFixed(2).padStart(14)}  ${br.pToMw.toFixed(2).padStart(11)}  ${br.qToMvar.toFixed(2).padStart(12)}  ${br.lossMw.toFixed(3).padStart(10)}  ${br.mvaFlow.toFixed(2).padStart(11)}  ${pctStr.padStart(9)}`,
    );
  }

  if (psseCase) {
    const tierAlerts: string[] = [];
    for (const br of sol.branches) {
      const rawBr = psseCase.branches.find(
        (x) =>
          ((x.i === br.fromBus && Math.abs(x.j) === br.toBus) || (x.i === br.toBus && Math.abs(x.j) === br.fromBus)) &&
          x.ckt.trim() === br.ckt.trim(),
      );
      const rA = rawBr?.rateA ?? br.rateMva ?? 0;
      const rB = rawBr?.rateB ?? 0;
      const rC = rawBr?.rateC ?? 0;
      const pA = rA > 0 ? (br.mvaFlow / rA) * 100 : 0;
      const pB = rB > 0 ? (br.mvaFlow / rB) * 100 : 0;
      const pC = rC > 0 ? (br.mvaFlow / rC) * 100 : 0;
      if (pA >= 80 || pB >= 100 || pC >= 100) {
        tierAlerts.push(
          `  ${br.fromBus}-${br.toBus} (${br.ckt.trim()}): ${br.mvaFlow.toFixed(1)} MVA | RateA=${pA.toFixed(1)}%${rB > 0 ? ` RateB=${pB.toFixed(1)}%` : ""}${rC > 0 ? ` RateC=${pC.toFixed(1)}%` : ""}`,
        );
      }
    }
    if (tierAlerts.length > 0) {
      lines.push(`--------------------------------------------------------------------------------`);
      lines.push(`  MULTI-TIER THERMAL LOADING ALERTS (>= 80% RATEA / RATEB / RATEC)`);
      lines.push(...tierAlerts);
    }

    const tieFlows = new Map<string, { aFrom: number; aTo: number; pMw: number; qMvar: number; count: number }>();
    for (const br of sol.branches) {
      if (br.toBus <= 0) continue;
      const a1 = psseCase.buses.get(br.fromBus)?.area ?? 1;
      const a2 = psseCase.buses.get(br.toBus)?.area ?? 1;
      if (a1 !== a2) {
        const key = `${a1}->${a2}`;
        const cur = tieFlows.get(key) ?? { aFrom: a1, aTo: a2, pMw: 0, qMvar: 0, count: 0 };
        cur.pMw += br.pFromMw;
        cur.qMvar += br.qFromMvar;
        cur.count++;
        tieFlows.set(key, cur);
      }
    }
    if (tieFlows.size > 0) {
      lines.push(`--------------------------------------------------------------------------------`);
      lines.push(`  AREA-TO-AREA TIE-LINE INTERCHANGE MATRIX`);
      lines.push(`  From Area -> To Area   Lines     Net P (MW)   Net Q (Mvar)`);
      for (const tf of tieFlows.values()) {
        lines.push(
          `  ${String(tf.aFrom).padStart(9)} -> ${String(tf.aTo).padEnd(7)}  ${String(tf.count).padStart(5)}  ${tf.pMw.toFixed(2).padStart(12)}  ${tf.qMvar.toFixed(2).padStart(14)}`,
        );
      }
    }
  }

  lines.push(`================================================================================`);
  return lines.join("\n");
}

/**
 * Single contingency screening entry for N-1 security analysis.
 */
export interface N1ContingencyCaseResult {
  contingencyId: string;
  outageType: "branch" | "transformer" | "generator";
  description: string;
  converged: boolean;
  severity: "secure" | "warning" | "violation" | "collapse";
  performanceIndex: number;
  maxBranchLoadingPct: number;
  maxLoadedBranch?: string | undefined;
  minVoltagePu: number;
  minVoltageBus?: number | undefined;
  maxVoltagePu: number;
  maxVoltageBus?: number | undefined;
  overloadedBranches: Array<{ branch: string; loadingPct: number; mvaFlow: number; rateMva: number }>;
  voltageViolations: Array<{ bus: number; name: string; vm: number; limitType: "under" | "over" }>;
}

/**
 * Full N-1 Contingency Security Screening Summary.
 */
export interface N1ContingencyAnalysisResult {
  baseCaseConverged: boolean;
  totalContingencies: number;
  secureCount: number;
  warningCount: number;
  violationCount: number;
  collapseCount: number;
  contingencies: N1ContingencyCaseResult[];
  reportText: string;
}

/**
 * Runs an automated N-1 Contingency Security Screening across all in-service
 * AC transmission lines, transformers, and non-slack generators.
 */
export function analyzeN1Contingencies(
  psseCase: PsseCase,
  options:
    | string
    | {
        vMinPu?: number | undefined;
        vMaxPu?: number | undefined;
        caseTitle?: string | undefined;
        conCase?: PsseConCase | undefined;
      } = {},
): N1ContingencyAnalysisResult {
  const opts = typeof options === "string" ? { caseTitle: options } : options;
  const vMin = opts.vMinPu ?? 0.95;
  const vMax = opts.vMaxPu ?? 1.05;
  const baseSol = solvePowerFlow(psseCase);

  const contingencies: N1ContingencyCaseResult[] = [];

  const evaluateSolution = (
    contingencyId: string,
    outageType: "branch" | "transformer" | "generator",
    description: string,
    sol: PowerFlowSolution,
  ): N1ContingencyCaseResult => {
    if (!sol.converged) {
      return {
        contingencyId,
        outageType,
        description,
        converged: false,
        severity: "collapse",
        performanceIndex: 999.0,
        maxBranchLoadingPct: 0,
        minVoltagePu: 0,
        maxVoltagePu: 0,
        overloadedBranches: [],
        voltageViolations: [],
      };
    }

    let minVoltagePu = Infinity;
    let minVoltageBus: number | undefined;
    let maxVoltagePu = -Infinity;
    let maxVoltageBus: number | undefined;
    const voltageViolations: Array<{ bus: number; name: string; vm: number; limitType: "under" | "over" }> = [];
    let piV = 0;

    for (const b of sol.buses) {
      if (b.vm < minVoltagePu) {
        minVoltagePu = b.vm;
        minVoltageBus = b.busNumber;
      }
      if (b.vm > maxVoltagePu) {
        maxVoltagePu = b.vm;
        maxVoltageBus = b.busNumber;
      }
      if (b.vm < vMin) {
        voltageViolations.push({ bus: b.busNumber, name: b.name, vm: b.vm, limitType: "under" });
        const dV = (vMin - b.vm) / 0.05;
        piV += dV * dV;
      } else if (b.vm > vMax) {
        voltageViolations.push({ bus: b.busNumber, name: b.name, vm: b.vm, limitType: "over" });
        const dV = (b.vm - vMax) / 0.05;
        piV += dV * dV;
      }
    }

    let maxBranchLoadingPct = 0;
    let maxLoadedBranch: string | undefined;
    const overloadedBranches: Array<{ branch: string; loadingPct: number; mvaFlow: number; rateMva: number }> = [];
    let piP = 0;

    for (const br of sol.branches) {
      const pct = br.loadingPercent ?? 0;
      const brLabel = `${br.fromBus}->${br.toBus} (${br.ckt})`;
      if (pct > maxBranchLoadingPct) {
        maxBranchLoadingPct = pct;
        maxLoadedBranch = brLabel;
      }
      if (pct > 100.0 && br.rateMva) {
        overloadedBranches.push({
          branch: brLabel,
          loadingPct: Number(pct.toFixed(1)),
          mvaFlow: Number(br.mvaFlow.toFixed(2)),
          rateMva: br.rateMva,
        });
      }
      if (pct > 0) {
        const ratio = pct / 100.0;
        piP += 0.5 * ratio * ratio;
      }
    }

    const performanceIndex = Number((piV + piP).toFixed(4));
    let severity: "secure" | "warning" | "violation" = "secure";
    if (overloadedBranches.length > 0 || voltageViolations.length > 0) {
      severity = "violation";
    } else if (maxBranchLoadingPct >= 85.0 || minVoltagePu < vMin + 0.01 || maxVoltagePu > vMax - 0.01) {
      severity = "warning";
    }

    return {
      contingencyId,
      outageType,
      description,
      converged: true,
      severity,
      performanceIndex,
      maxBranchLoadingPct: Number(maxBranchLoadingPct.toFixed(1)),
      maxLoadedBranch,
      minVoltagePu: Number((Number.isFinite(minVoltagePu) ? minVoltagePu : 1.0).toFixed(4)),
      minVoltageBus,
      maxVoltagePu: Number((Number.isFinite(maxVoltagePu) ? maxVoltagePu : 1.0).toFixed(4)),
      maxVoltageBus,
      overloadedBranches,
      voltageViolations,
    };
  };

  const explicitCon = (typeof options === "object" ? options.conCase : undefined) ?? psseCase.con;

  if (explicitCon && explicitCon.contingencies.length > 0) {
    for (const c of explicitCon.contingencies) {
      const restoreFns: Array<() => void> = [];
      try {
        for (const a of c.actions) {
          switch (a.type) {
            case "open_branch": {
              for (const br of psseCase.branches) {
                if (
                  ((br.i === a.fromBus && Math.abs(br.j) === a.toBus) ||
                    (br.i === a.toBus && Math.abs(br.j) === a.fromBus)) &&
                  (a.ckt === "*" || br.ckt.trim() === a.ckt.trim())
                ) {
                  const prev = br.st;
                  br.st = 0;
                  restoreFns.push(() => {
                    br.st = prev;
                  });
                }
              }
              for (const xf of psseCase.transformers) {
                if (
                  ((xf.i === a.fromBus && xf.j === a.toBus) || (xf.i === a.toBus && xf.j === a.fromBus)) &&
                  (a.ckt === "*" || xf.ckt.trim() === a.ckt.trim())
                ) {
                  const prev = xf.stat;
                  xf.stat = 0;
                  restoreFns.push(() => {
                    xf.stat = prev;
                  });
                }
              }
              break;
            }
            case "close_branch": {
              for (const br of psseCase.branches) {
                if (
                  ((br.i === a.fromBus && Math.abs(br.j) === a.toBus) ||
                    (br.i === a.toBus && Math.abs(br.j) === a.fromBus)) &&
                  (a.ckt === "*" || br.ckt.trim() === a.ckt.trim())
                ) {
                  const prev = br.st;
                  br.st = 1;
                  restoreFns.push(() => {
                    br.st = prev;
                  });
                }
              }
              break;
            }
            case "trip_generator": {
              for (const gen of psseCase.generators) {
                if (gen.i === a.bus && (a.id === "*" || gen.id.trim() === a.id.trim())) {
                  const prev = gen.stat;
                  gen.stat = 0;
                  restoreFns.push(() => {
                    gen.stat = prev;
                  });
                }
              }
              break;
            }
            case "disconnect_bus": {
              for (const br of psseCase.branches) {
                if (br.i === a.bus || Math.abs(br.j) === a.bus) {
                  const prev = br.st;
                  br.st = 0;
                  restoreFns.push(() => {
                    br.st = prev;
                  });
                }
              }
              for (const xf of psseCase.transformers) {
                if (xf.i === a.bus || xf.j === a.bus) {
                  const prev = xf.stat;
                  xf.stat = 0;
                  restoreFns.push(() => {
                    xf.stat = prev;
                  });
                }
              }
              for (const gen of psseCase.generators) {
                if (gen.i === a.bus) {
                  const prev = gen.stat;
                  gen.stat = 0;
                  restoreFns.push(() => {
                    gen.stat = prev;
                  });
                }
              }
              for (const ld of psseCase.loads) {
                if (ld.i === a.bus) {
                  const prev = ld.status;
                  ld.status = 0;
                  restoreFns.push(() => {
                    ld.status = prev;
                  });
                }
              }
              break;
            }
            case "change_rating": {
              for (const br of psseCase.branches) {
                if (
                  ((br.i === a.fromBus && Math.abs(br.j) === a.toBus) ||
                    (br.i === a.toBus && Math.abs(br.j) === a.fromBus)) &&
                  (a.ckt === "*" || br.ckt.trim() === a.ckt.trim())
                ) {
                  const prev = br.rateA;
                  br.rateA = a.rateA;
                  restoreFns.push(() => {
                    br.rateA = prev;
                  });
                }
              }
              break;
            }
            case "change_generator_pmax": {
              for (const gen of psseCase.generators) {
                if (gen.i === a.bus && (a.id === "*" || gen.id.trim() === a.id.trim())) {
                  const prev = gen.pt;
                  gen.pt = a.pMax;
                  restoreFns.push(() => {
                    gen.pt = prev;
                  });
                }
              }
              break;
            }
          }
        }
        const sol = solvePowerFlow(psseCase);
        contingencies.push(evaluateSolution(c.id, "branch", c.label ? `${c.id}: ${c.label}` : c.id, sol));
      } finally {
        for (let r = restoreFns.length - 1; r >= 0; r--) {
          restoreFns[r]!();
        }
      }
    }
  } else {
    // 1. N-1 AC Transmission Branch Outages
    for (let idx = 0; idx < psseCase.branches.length; idx++) {
      const br = psseCase.branches[idx]!;
      if (br.st === 0) continue;
      br.st = 0;
      try {
        const sol = solvePowerFlow(psseCase);
        contingencies.push(
          evaluateSolution(
            `BR_${br.i}_${Math.abs(br.j)}_${br.ckt.trim() || "1"}`,
            "branch",
            `Line ${br.i} - ${Math.abs(br.j)} Ckt ${br.ckt.trim() || "1"}`,
            sol,
          ),
        );
      } finally {
        br.st = 1;
      }
    }

    // 2. N-1 Transformer Outages
    for (let idx = 0; idx < psseCase.transformers.length; idx++) {
      const xf = psseCase.transformers[idx]!;
      if (xf.stat === 0) continue;
      xf.stat = 0;
      try {
        const sol = solvePowerFlow(psseCase);
        contingencies.push(
          evaluateSolution(
            `XF_${xf.i}_${xf.j}_${xf.ckt.trim() || "1"}`,
            "transformer",
            `Transformer ${xf.i} - ${xf.j} Ckt ${xf.ckt.trim() || "1"}`,
            sol,
          ),
        );
      } finally {
        xf.stat = 1;
      }
    }

    // 3. N-1 Generator Outages (excluding Slack bus sole generator)
    for (let idx = 0; idx < psseCase.generators.length; idx++) {
      const gen = psseCase.generators[idx]!;
      if (gen.stat === 0) continue;
      const bus = psseCase.buses.get(gen.i);
      if (bus?.ide === 3) continue; // Keep slack bus reference intact
      gen.stat = 0;
      try {
        const sol = solvePowerFlow(psseCase);
        contingencies.push(
          evaluateSolution(
            `GEN_${gen.i}_${gen.id.trim() || "1"}`,
            "generator",
            `Generator Bus ${gen.i} ID ${gen.id.trim() || "1"} (${gen.pg.toFixed(1)} MW)`,
            sol,
          ),
        );
      } finally {
        gen.stat = 1;
      }
    }
  }

  // Sort by severity and performanceIndex descending
  const severityRank: Record<N1ContingencyCaseResult["severity"], number> = {
    collapse: 4,
    violation: 3,
    warning: 2,
    secure: 1,
  };
  contingencies.sort((a, b) => {
    const rDiff = severityRank[b.severity] - severityRank[a.severity];
    if (rDiff !== 0) return rDiff;
    return b.performanceIndex - a.performanceIndex;
  });

  let secureCount = 0;
  let warningCount = 0;
  let violationCount = 0;
  let collapseCount = 0;
  for (const c of contingencies) {
    if (c.severity === "secure") secureCount++;
    else if (c.severity === "warning") warningCount++;
    else if (c.severity === "violation") violationCount++;
    else collapseCount++;
  }

  const caseTitle = opts.caseTitle || psseCase.title1 || `PSS/E Grid (Rev ${psseCase.header.rev})`;
  const partialResult = {
    baseCaseConverged: baseSol.converged,
    totalContingencies: contingencies.length,
    secureCount,
    warningCount,
    violationCount,
    collapseCount,
    contingencies,
  };

  return {
    ...partialResult,
    reportText: formatN1ContingencyReport({ ...partialResult, reportText: "" }, caseTitle),
  };
}

/**
 * Formats an N-1 Contingency Security Screening result into an engineering report.
 */
export function formatN1ContingencyReport(result: N1ContingencyAnalysisResult, caseTitle = "PSS/E BASE CASE"): string {
  const lines: string[] = [];
  lines.push(`================================================================================`);
  lines.push(`  PSS/E N-1 CONTINGENCY SECURITY SCREENING REPORT — ${caseTitle}`);
  lines.push(`================================================================================`);
  lines.push(`  Base Case Status    : ${result.baseCaseConverged ? "CONVERGED" : "DID NOT CONVERGE"}`);
  lines.push(`  Total Contingencies : ${result.totalContingencies}`);
  lines.push(
    `  Security Breakdown  : ${result.secureCount} Secure | ${result.warningCount} Warning | ${result.violationCount} Violation | ${result.collapseCount} Collapse`,
  );
  lines.push(`--------------------------------------------------------------------------------`);
  lines.push(`  Rank  Severity   Contingency Outage                Max Load (%)   Min V (pu)   Max V (pu)   PI Score`);
  lines.push(`  ----  ---------  --------------------------------  ------------  -----------  -----------  ---------`);
  for (let i = 0; i < result.contingencies.length; i++) {
    const c = result.contingencies[i]!;
    const sevStr = c.severity.toUpperCase().padEnd(9);
    const descStr = c.description.padEnd(32).slice(0, 32);
    const loadStr = c.converged ? `${c.maxBranchLoadingPct.toFixed(1)}%`.padStart(12) : "  DIVERGED  ";
    const minVStr = c.converged
      ? `${c.minVoltagePu.toFixed(4)} @B${c.minVoltageBus ?? "-"}`.padStart(11)
      : "     -     ";
    const maxVStr = c.converged
      ? `${c.maxVoltagePu.toFixed(4)} @B${c.maxVoltageBus ?? "-"}`.padStart(11)
      : "     -     ";
    const piStr = c.performanceIndex.toFixed(3).padStart(9);
    lines.push(`  ${String(i + 1).padStart(4)}  ${sevStr}  ${descStr}  ${loadStr}  ${minVStr}  ${maxVStr}  ${piStr}`);
  }
  lines.push(`================================================================================`);
  return lines.join("\n");
}

export interface ShortCircuitBusResult {
  busNumber: number;
  name: string;
  baseKv: number;
  prefaultVmPu: number;
  theveninR1Pu: number;
  theveninX1Pu: number;
  theveninX0Pu: number;
  xrRatio: number;
  ik3PhaseKa: number;
  ik1LineGroundKa: number;
  ikLineToLineKa: number;
  ik2LineGroundKa: number;
  ipPeakMakeKa: number;
  breakerDutyKa: number;
  sk3PhaseMva: number;
}

export interface ShortCircuitAnalysisResult {
  cFactor: number;
  sbaseMva: number;
  maxFaultCurrentKa: number;
  maxFaultBus: number;
  buses: ShortCircuitBusResult[];
  reportText: string;
}

/**
 * Computes IEC 60909 / ANSI C37 symmetrical ($3\Phi$) and unsymmetrical
 * ($1\text{LG}$, $2\text{L}$, $2\text{LG}$) subtransient short-circuit fault currents
 * ($I''_k$ in kA), peak make currents ($i_p$ in kA), and short-circuit MVA ($S''_k$)
 * across all buses using positive-, negative-, and zero-sequence nodal impedance matrices.
 */
export function calculateShortCircuit(
  psseCase: PsseCase,
  options:
    | string
    | {
        cFactor?: number | undefined;
        caseTitle?: string | undefined;
        seq?: PsseSeqCase | undefined;
      } = {},
): ShortCircuitAnalysisResult {
  const opts = typeof options === "string" ? { caseTitle: options } : options;
  // IEC 60909-0 Table 1: c_max = 1.10 for systems above 1 kV (1.05 for LV with +6% tolerance).
  // An explicit `cFactor` option overrides the voltage-dependent default for every bus.
  const cFactorOverride = opts.cFactor;
  const cFactor = cFactorOverride ?? 1.1;
  const sbase = psseCase.header.sbase > 0 ? psseCase.header.sbase : 100.0;
  const netlist = extractPowerFlowNetlist(psseCase);
  const pf = solvePowerFlow(psseCase);
  const N = netlist.nBuses;
  const dyrCase = psseCase.dyr;
  const seqCase = opts.seq ?? psseCase.seq;

  const caseTitle = opts.caseTitle || psseCase.title1 || `PSS/E Grid (Rev ${psseCase.header.rev})`;

  if (N === 0) {
    const emptyRes: ShortCircuitAnalysisResult = {
      cFactor,
      sbaseMva: sbase,
      maxFaultCurrentKa: 0,
      maxFaultBus: 0,
      buses: [],
      reportText: "",
    };
    emptyRes.reportText = formatShortCircuitReport(emptyRes, caseTitle);
    return emptyRes;
  }

  // Build positive-sequence (Y1), negative-sequence (Y2), and zero-sequence (Y0) nodal admittance matrices
  const Y1G = new Float64Array(N * N);
  const Y1B = new Float64Array(N * N);
  const Y2G = new Float64Array(N * N);
  const Y2B = new Float64Array(N * N);
  const Y0G = new Float64Array(N * N);
  const Y0B = new Float64Array(N * N);
  let hasDistinctY2 = false;

  for (let i = 0; i < N; i++) {
    for (let k = 0; k < N; k++) {
      const g = netlist.ybus.g.get(i)?.get(k) ?? 0;
      const b = netlist.ybus.b.get(i)?.get(k) ?? 0;
      Y1G[i * N + k] = g;
      Y1B[i * N + k] = b;
      Y2G[i * N + k] = g;
      Y2B[i * N + k] = b;
      if (!seqCase) {
        // Default heuristic when .seq file is omitted: zero-sequence impedance ~2.5x positive-sequence
        Y0G[i * N + k] = g / 2.5;
        Y0B[i * N + k] = b / 2.5;
      }
    }
    // Small shunt regularization to prevent singular Y0 on isolated zero-sequence sub-networks
    Y0B[i * N + i] = (Y0B[i * N + i] ?? 0) - 1e-4;
    Y1B[i * N + i] = (Y1B[i * N + i] ?? 0) - 1e-5;
    Y2B[i * N + i] = (Y2B[i * N + i] ?? 0) - 1e-5;
  }

  // Negative-sequence phase-shifter / Delta-Y conjugation: Y2_ij uses -ang1 (conjugate off-diagonal rotation)
  for (const xf of psseCase.transformers) {
    if (xf.stat === 0 || Math.abs(xf.ang1) < 1e-3) continue;
    const iIdx = netlist.busIndices.get(xf.i);
    const jIdx = netlist.busIndices.get(xf.j);
    if (iIdx === undefined || jIdx === undefined) continue;
    const theta = (xf.ang1 * Math.PI) / 180.0;
    const cos2 = Math.cos(-2 * theta);
    const sin2 = Math.sin(-2 * theta);
    const g12 = Y1G[iIdx * N + jIdx] ?? 0;
    const b12 = Y1B[iIdx * N + jIdx] ?? 0;
    const g21 = Y1G[jIdx * N + iIdx] ?? 0;
    const b21 = Y1B[jIdx * N + iIdx] ?? 0;
    Y2G[iIdx * N + jIdx] = g12 * cos2 - b12 * sin2;
    Y2B[iIdx * N + jIdx] = g12 * sin2 + b12 * cos2;
    Y2G[jIdx * N + iIdx] = g21 * cos2 + b21 * sin2;
    Y2B[jIdx * N + iIdx] = b21 * cos2 - g21 * sin2;
    hasDistinctY2 = true;

    if (!seqCase && Math.abs(xf.ang1) >= 15) {
      // Heuristic Delta-Y zero-sequence isolation when .seq is omitted: block pass-through and ground Wye side
      const g0 = -(Y0G[iIdx * N + jIdx] ?? 0);
      const b0 = -(Y0B[iIdx * N + jIdx] ?? 0);
      Y0G[iIdx * N + jIdx] = 0;
      Y0B[iIdx * N + jIdx] = 0;
      Y0G[jIdx * N + iIdx] = 0;
      Y0B[jIdx * N + iIdx] = 0;
      Y0G[jIdx * N + jIdx] = (Y0G[jIdx * N + jIdx] ?? 0) - g0;
      Y0B[jIdx * N + jIdx] = (Y0B[jIdx * N + jIdx] ?? 0) - b0;
    }
  }

  // If explicit .seq data is present, assemble exact zero-sequence network from branches, transformers (connection codes), and shunts
  if (seqCase) {
    const seqBranchMap = new Map<string, (typeof seqCase.branches)[number]>();
    for (const sb of seqCase.branches) {
      const ckt = sb.ckt.trim() || "1";
      const sbJ = Math.abs(sb.j);
      seqBranchMap.set(`${sb.i}_${sbJ}_${ckt}`, sb);
      seqBranchMap.set(`${sbJ}_${sb.i}_${ckt}`, sb);
    }

    for (const br of psseCase.branches) {
      if (br.st === 0) continue;
      const brJ = Math.abs(br.j);
      const iIdx = netlist.busIndices.get(br.i);
      const jIdx = netlist.busIndices.get(brJ);
      if (iIdx === undefined || jIdx === undefined) continue;
      const ckt = br.ckt.trim() || "1";
      const sb = seqBranchMap.get(`${br.i}_${brJ}_${ckt}`);
      const r0 = sb ? sb.r0 : br.r * 2.5;
      const x0 = sb && Math.abs(sb.x0) > 1e-7 ? sb.x0 : br.x * 2.5;
      const b0 = sb ? sb.b0 : br.b;
      const z0Sq = Math.max(1e-10, r0 * r0 + x0 * x0);
      const g0 = r0 / z0Sq;
      const bSeries0 = -x0 / z0Sq;
      const ggi = sb ? sb.gi0 : 0;
      const bbi = sb ? sb.bi0 : 0;
      const ggj = sb ? sb.gj0 : 0;
      const bbj = sb ? sb.bj0 : 0;

      Y0G[iIdx * N + iIdx] = (Y0G[iIdx * N + iIdx] ?? 0) + g0 + ggi;
      Y0B[iIdx * N + iIdx] = (Y0B[iIdx * N + iIdx] ?? 0) + bSeries0 + 0.5 * b0 + bbi;
      Y0G[jIdx * N + jIdx] = (Y0G[jIdx * N + jIdx] ?? 0) + g0 + ggj;
      Y0B[jIdx * N + jIdx] = (Y0B[jIdx * N + jIdx] ?? 0) + bSeries0 + 0.5 * b0 + bbj;
      Y0G[iIdx * N + jIdx] = (Y0G[iIdx * N + jIdx] ?? 0) - g0;
      Y0B[iIdx * N + jIdx] = (Y0B[iIdx * N + jIdx] ?? 0) - bSeries0;
      Y0G[jIdx * N + iIdx] = (Y0G[jIdx * N + iIdx] ?? 0) - g0;
      Y0B[jIdx * N + iIdx] = (Y0B[jIdx * N + iIdx] ?? 0) - bSeries0;
    }

    const seqXfmrMap = new Map<string, (typeof seqCase.transformers)[number]>();
    for (const st of seqCase.transformers) {
      const ckt = st.ckt.trim() || "1";
      seqXfmrMap.set(`${st.i}_${st.j}_${ckt}`, st);
      seqXfmrMap.set(`${st.j}_${st.i}_${ckt}`, st);
    }

    for (const xf of psseCase.transformers) {
      if (xf.stat === 0) continue;
      const iIdx = netlist.busIndices.get(xf.i);
      const jIdx = netlist.busIndices.get(xf.j);
      if (iIdx === undefined || jIdx === undefined) continue;
      const ckt = xf.ckt.trim() || "1";
      const st = seqXfmrMap.get(`${xf.i}_${xf.j}_${ckt}`);
      const cc = st ? st.cc : 1; // Default 1 = Yg-Yg pass-through
      const r0 = (st ? st.r01 : xf.r12) + (st ? 3.0 * st.rg1 : 0);
      const x0 = (st && Math.abs(st.x01) > 1e-7 ? st.x01 : xf.x12) + (st ? 3.0 * st.xg1 : 0);
      const z0Sq = Math.max(1e-10, r0 * r0 + x0 * x0);
      const g0 = r0 / z0Sq;
      const b0 = -x0 / z0Sq;

      if (cc === 1) {
        // Grounded Wye - Grounded Wye (series pass-through)
        Y0G[iIdx * N + iIdx] = (Y0G[iIdx * N + iIdx] ?? 0) + g0;
        Y0B[iIdx * N + iIdx] = (Y0B[iIdx * N + iIdx] ?? 0) + b0;
        Y0G[jIdx * N + jIdx] = (Y0G[jIdx * N + jIdx] ?? 0) + g0;
        Y0B[jIdx * N + jIdx] = (Y0B[jIdx * N + jIdx] ?? 0) + b0;
        Y0G[iIdx * N + jIdx] = (Y0G[iIdx * N + jIdx] ?? 0) - g0;
        Y0B[iIdx * N + jIdx] = (Y0B[iIdx * N + jIdx] ?? 0) - b0;
        Y0G[jIdx * N + iIdx] = (Y0G[jIdx * N + iIdx] ?? 0) - g0;
        Y0B[jIdx * N + iIdx] = (Y0B[jIdx * N + iIdx] ?? 0) - b0;
      } else if (cc === 2) {
        // Grounded Wye (Bus i) - Delta (Bus j): zero-sequence shunt to ground at Bus i, open at Bus j
        Y0G[iIdx * N + iIdx] = (Y0G[iIdx * N + iIdx] ?? 0) + g0;
        Y0B[iIdx * N + iIdx] = (Y0B[iIdx * N + iIdx] ?? 0) + b0;
      } else if (cc === 3) {
        // Delta (Bus i) - Grounded Wye (Bus j): zero-sequence shunt to ground at Bus j, open at Bus i
        Y0G[jIdx * N + jIdx] = (Y0G[jIdx * N + jIdx] ?? 0) + g0;
        Y0B[jIdx * N + jIdx] = (Y0B[jIdx * N + jIdx] ?? 0) + b0;
      }
      // cc >= 4 (ungrounded Wye or Delta-Delta): blocked zero-sequence path
    }

    for (const sh of seqCase.shunts) {
      const idx = netlist.busIndices.get(sh.i);
      if (idx === undefined) continue;
      Y0G[idx * N + idx] = (Y0G[idx * N + idx] ?? 0) + sh.g0 / sbase;
      Y0B[idx * N + idx] = (Y0B[idx * N + idx] ?? 0) + sh.b0 / sbase;
    }

    // Mutual zero-sequence branch couplings: invert 2x2 Z = [[Z1, Zm], [Zm, Z2]] and stamp delta Y0
    for (const m of seqCase.mutuals) {
      const i1 = netlist.busIndices.get(m.i1);
      const j1 = netlist.busIndices.get(m.j1);
      const i2 = netlist.busIndices.get(m.i2);
      const j2 = netlist.busIndices.get(m.j2);
      if (i1 === undefined || j1 === undefined || i2 === undefined || j2 === undefined) continue;
      const b1 = psseCase.branches.find(
        (b) =>
          ((b.i === m.i1 && Math.abs(b.j) === Math.abs(m.j1)) || (b.i === Math.abs(m.j1) && Math.abs(b.j) === m.i1)) &&
          (b.ckt.trim() || "1") === (m.ckt1.trim() || "1"),
      );
      const b2 = psseCase.branches.find(
        (b) =>
          ((b.i === m.i2 && Math.abs(b.j) === Math.abs(m.j2)) || (b.i === Math.abs(m.j2) && Math.abs(b.j) === m.i2)) &&
          (b.ckt.trim() || "1") === (m.ckt2.trim() || "1"),
      );
      if (!b1 || !b2 || b1.st === 0 || b2.st === 0) continue;
      const sb1 = seqBranchMap.get(`${m.i1}_${m.j1}_${m.ckt1.trim() || "1"}`);
      const sb2 = seqBranchMap.get(`${m.i2}_${m.j2}_${m.ckt2.trim() || "1"}`);
      const r1 = sb1 ? sb1.r0 : b1.r * 2.5;
      const x1 = sb1 && Math.abs(sb1.x0) > 1e-7 ? sb1.x0 : b1.x * 2.5;
      const r2 = sb2 ? sb2.r0 : b2.r * 2.5;
      const x2 = sb2 && Math.abs(sb2.x0) > 1e-7 ? sb2.x0 : b2.x * 2.5;

      const z1z2R = r1 * r2 - x1 * x2;
      const z1z2I = r1 * x2 + x1 * r2;
      const zm2R = m.rm * m.rm - m.xm * m.xm;
      const zm2I = 2 * m.rm * m.xm;
      const detR = z1z2R - zm2R;
      const detI = z1z2I - zm2I;
      if (detR * detR + detI * detI < 1e-14) continue;

      const cDiv = (ar: number, ai: number, br: number, bi: number): [number, number] => {
        const d = br * br + bi * bi;
        return [(ar * br + ai * bi) / d, (ai * br - ar * bi) / d];
      };

      const [y11R, y11I] = cDiv(r2, x2, detR, detI);
      const [y22R, y22I] = cDiv(r1, x1, detR, detI);
      const [y12R, y12I] = cDiv(-m.rm, -m.xm, detR, detI);
      const [y1SelfR, y1SelfI] = cDiv(1, 0, r1, x1);
      const [y2SelfR, y2SelfI] = cDiv(1, 0, r2, x2);

      const stampBranch = (a: number, b: number, g: number, bVal: number) => {
        Y0G[a * N + a] = (Y0G[a * N + a] ?? 0) + g;
        Y0B[a * N + a] = (Y0B[a * N + a] ?? 0) + bVal;
        Y0G[b * N + b] = (Y0G[b * N + b] ?? 0) + g;
        Y0B[b * N + b] = (Y0B[b * N + b] ?? 0) + bVal;
        Y0G[a * N + b] = (Y0G[a * N + b] ?? 0) - g;
        Y0B[a * N + b] = (Y0B[a * N + b] ?? 0) - bVal;
        Y0G[b * N + a] = (Y0G[b * N + a] ?? 0) - g;
        Y0B[b * N + a] = (Y0B[b * N + a] ?? 0) - bVal;
      };

      stampBranch(i1, j1, y11R - y1SelfR, y11I - y1SelfI);
      stampBranch(i2, j2, y22R - y2SelfR, y22I - y2SelfI);

      const addPair = (r: number, c: number, g: number, bVal: number) => {
        Y0G[r * N + c] = (Y0G[r * N + c] ?? 0) + g;
        Y0B[r * N + c] = (Y0B[r * N + c] ?? 0) + bVal;
        Y0G[c * N + r] = (Y0G[c * N + r] ?? 0) + g;
        Y0B[c * N + r] = (Y0B[c * N + r] ?? 0) + bVal;
      };
      addPair(i1, i2, y12R, y12I);
      addPair(j1, j2, y12R, y12I);
      addPair(i1, j2, -y12R, -y12I);
      addPair(j1, i2, -y12R, -y12I);
    }
  }

  const seqGenMap = new Map<string, NonNullable<typeof seqCase>["generators"][number]>();
  if (seqCase) {
    for (const sg of seqCase.generators) {
      const cleanId = sg.id.trim() || "1";
      seqGenMap.set(`${sg.i}_${cleanId}`, sg);
      seqGenMap.set(String(sg.i), sg);
    }
  }

  for (const g of psseCase.generators) {
    if (g.stat === 0) continue;
    const busIdx = netlist.busIndices.get(g.i);
    if (busIdx === undefined) continue;
    const cleanId = g.id.trim() || "1";
    const dyrGen = dyrCase?.generatorsByBusId.get(`${g.i}_${cleanId}`) ?? dyrCase?.generatorsByBusId.get(String(g.i));
    const seqGen = seqGenMap.get(`${g.i}_${cleanId}`) ?? seqGenMap.get(String(g.i));
    const mbaseRatio = g.mbase > 0 ? sbase / g.mbase : 1.0;

    const rawXdpp =
      seqGen && seqGen.zxpos > 0
        ? seqGen.zxpos
        : (dyrGen?.namedParams["Xdpp"] ?? dyrGen?.namedParams["Xdp"] ?? (g.zx > 0 && g.zx < 1.0 ? g.zx : 0.18));
    const xdpp = Math.max(0.05, rawXdpp * mbaseRatio);
    const ra = Math.max(0.002, (seqGen && seqGen.zrpos > 0 ? seqGen.zrpos : g.zr > 0 ? g.zr : 0.005) * mbaseRatio);
    const zSq = ra * ra + xdpp * xdpp;
    const yg1 = ra / zSq;
    const yb1 = -xdpp / zSq;

    Y1G[busIdx * N + busIdx] = (Y1G[busIdx * N + busIdx] ?? 0) + yg1;
    Y1B[busIdx * N + busIdx] = (Y1B[busIdx * N + busIdx] ?? 0) + yb1;

    // Negative-sequence generator admittance
    const x2 = seqGen && seqGen.zxneg > 0 ? Math.max(0.04, seqGen.zxneg * mbaseRatio) : xdpp;
    const r2 = seqGen && seqGen.zrneg > 0 ? Math.max(0.002, seqGen.zrneg * mbaseRatio) : ra;
    if (Math.abs(x2 - xdpp) > 1e-6 || Math.abs(r2 - ra) > 1e-6) {
      hasDistinctY2 = true;
    }
    const z2Sq = r2 * r2 + x2 * x2;
    Y2G[busIdx * N + busIdx] = (Y2G[busIdx * N + busIdx] ?? 0) + r2 / z2Sq;
    Y2B[busIdx * N + busIdx] = (Y2B[busIdx * N + busIdx] ?? 0) - x2 / z2Sq;

    // Zero-sequence generator + neutral grounding impedance Z0_total = (zr0 + 3*zrg) + j(zx0 + 3*zxg)
    const r0 = seqGen ? Math.max(0.001, (seqGen.zr0 + 3.0 * seqGen.zrg) * mbaseRatio) : ra;
    const x0 =
      seqGen && seqGen.zx0 > 0
        ? Math.max(0.02, (seqGen.zx0 + 3.0 * seqGen.zxg) * mbaseRatio)
        : Math.max(0.04, 0.5 * xdpp);
    const z0Sq = r0 * r0 + x0 * x0;
    Y0G[busIdx * N + busIdx] = (Y0G[busIdx * N + busIdx] ?? 0) + r0 / z0Sq;
    Y0B[busIdx * N + busIdx] = (Y0B[busIdx * N + busIdx] ?? 0) - x0 / z0Sq;
  }

  // Factorize each 2N x 2N sequence network once using Gilbert-Peierls Sparse LU + AMD ordering
  const dim = 2 * N;
  const factorizeSequenceNetwork = (YG: Float64Array, YB: Float64Array) => {
    const builder = new SparseTripletBuilder(dim, dim, Math.max(32, 16 * N));
    for (let i = 0; i < N; i++) {
      for (let k = 0; k < N; k++) {
        const g = YG[i * N + k]!;
        const b = YB[i * N + k]!;
        if (Math.abs(g) > 1e-15 || Math.abs(b) > 1e-15) {
          builder.add(2 * i, 2 * k, g);
          builder.add(2 * i, 2 * k + 1, -b);
          builder.add(2 * i + 1, 2 * k, b);
          builder.add(2 * i + 1, 2 * k + 1, g);
        }
      }
    }
    const ccs = builder.toCCS();
    return sparseLuFactor(ccs, { allowPerturbation: true, useAmdOrdering: dim >= 48 });
  };

  const lu1 = factorizeSequenceNetwork(Y1G, Y1B);
  const lu2 = hasDistinctY2 ? factorizeSequenceNetwork(Y2G, Y2B) : lu1;
  const lu0 = factorizeSequenceNetwork(Y0G, Y0B);
  const rhsScratch = new Float64Array(dim);
  const solScratch = new Float64Array(dim);

  const computeTheveninImpedance = (
    lu: ReturnType<typeof sparseLuFactor>,
    YG: Float64Array,
    YB: Float64Array,
    busIdx: number,
  ): { r: number; x: number } => {
    if (lu) {
      rhsScratch.fill(0);
      rhsScratch[2 * busIdx] = 1.0;
      sparseLuSolve(lu, rhsScratch, solScratch);
      const r = Math.max(1e-5, solScratch[2 * busIdx] ?? 0.01);
      const x = Math.max(1e-4, solScratch[2 * busIdx + 1] ?? 0.1);
      return { r, x };
    }
    const A = new Float64Array(dim * dim);
    const rhs = new Float64Array(dim);
    rhs[2 * busIdx] = 1.0;
    for (let i = 0; i < N; i++) {
      for (let k = 0; k < N; k++) {
        const g = YG[i * N + k]!;
        const b = YB[i * N + k]!;
        A[2 * i * dim + 2 * k] = g;
        A[2 * i * dim + (2 * k + 1)] = -b;
        A[(2 * i + 1) * dim + 2 * k] = b;
        A[(2 * i + 1) * dim + (2 * k + 1)] = g;
      }
    }
    solveLinearSystem(A, rhs, dim);
    const r = Math.max(1e-5, rhs[2 * busIdx] ?? 0.01);
    const x = Math.max(1e-4, rhs[2 * busIdx + 1] ?? 0.1);
    return { r, x };
  };

  const busResults: ShortCircuitBusResult[] = [];
  let maxFaultCurrentKa = 0;
  let maxFaultBus = netlist.busNumbers[0] ?? 1;

  for (let i = 0; i < N; i++) {
    const busNum = netlist.busNumbers[i]!;
    const bus = psseCase.buses.get(busNum);
    const baseKv = bus && bus.baseKv > 0 ? bus.baseKv : 138.0;
    const pfBus = pf.buses[i];
    const prefaultVm = pfBus ? pfBus.vm : bus?.vm && bus.vm > 0 ? bus.vm : 1.0;
    const vTh = (cFactorOverride ?? (baseKv > 1.0 ? 1.1 : 1.05)) * prefaultVm;

    // Base current in kA: I_base = S_base(MVA) / (sqrt(3) * V_base(kV))
    const iBaseKa = sbase / (Math.SQRT2 * Math.sqrt(1.5) * baseKv);

    const z1 = computeTheveninImpedance(lu1, Y1G, Y1B, i);
    const z2 = hasDistinctY2 ? computeTheveninImpedance(lu2, Y2G, Y2B, i) : z1;
    const z0 = computeTheveninImpedance(lu0, Y0G, Y0B, i);

    const z1Mag = Math.hypot(z1.r, z1.x);
    const z12Mag = Math.hypot(z1.r + z2.r, z1.x + z2.x);
    const z120Mag = Math.hypot(z1.r + z2.r + z0.r, z1.x + z2.x + z0.x);

    // 1. 3-Phase Symmetrical Fault Current I''_k3 = (c * Vm) / |Z1|
    const ik3Pu = vTh / Math.max(1e-5, z1Mag);
    const ik3Ka = ik3Pu * iBaseKa;
    const sk3Mva = ik3Pu * sbase;

    // 2. Single-Line-to-Ground Fault Current I''_k1 = 3 * (c * Vm) / |Z1 + Z2 + Z0|
    const ik1LgKa = ((3.0 * vTh) / Math.max(1e-5, z120Mag)) * iBaseKa;

    // 3. Line-to-Line Fault Current I''_k2 = sqrt(3) * (c * Vm) / |Z1 + Z2|
    const ikLlKa = ((Math.sqrt(3.0) * vTh) / Math.max(1e-5, z12Mag)) * iBaseKa;

    // 4. Double-Line-to-Ground Fault Current I''_k2E
    // Z_par = (Z2 * Z0) / (Z2 + Z0)
    const sumR = z2.r + z0.r;
    const sumX = z2.x + z0.x;
    const denom = Math.max(1e-8, sumR * sumR + sumX * sumX);
    const prodR = z2.r * z0.r - z2.x * z0.x;
    const prodX = z2.r * z0.x + z2.x * z0.r;
    const parR = (prodR * sumR + prodX * sumX) / denom;
    const parX = (prodX * sumR - prodR * sumX) / denom;
    const zEqMag = Math.hypot(z1.r + parR, z1.x + parX);
    const i1_2lg = vTh / Math.max(1e-5, zEqMag);
    const ik2LgKa = Math.sqrt(3.0) * i1_2lg * iBaseKa;

    // 5. IEC 60909 Peak Asymmetrical Make Current: i_p = kappa * sqrt(2) * I''_k3
    //    and ANSI C37 3-cycle (tc = 0.05s) asymmetrical breaker interrupting duty
    const xrRatio = z1.x / Math.max(1e-5, z1.r);
    const kappa = 1.02 + 0.98 * Math.exp(-3.0 / Math.max(0.1, xrRatio));
    const ipPeakKa = kappa * Math.SQRT2 * ik3Ka;
    const fBase = psseCase.header.basfrq > 0 ? psseCase.header.basfrq : 60.0;
    const tauDc = xrRatio / (2 * Math.PI * fBase);
    const breakerDutyKa = ik3Ka * Math.sqrt(1.0 + 2.0 * Math.exp((-2.0 * 0.05) / Math.max(1e-4, tauDc)));

    if (ik3Ka > maxFaultCurrentKa) {
      maxFaultCurrentKa = ik3Ka;
      maxFaultBus = busNum;
    }

    busResults.push({
      busNumber: busNum,
      name: bus?.name.trim() || `BUS ${busNum}`,
      baseKv,
      prefaultVmPu: Number(prefaultVm.toFixed(4)),
      theveninR1Pu: Number(z1.r.toFixed(5)),
      theveninX1Pu: Number(z1.x.toFixed(5)),
      theveninX0Pu: Number(z0.x.toFixed(5)),
      xrRatio: Number(xrRatio.toFixed(2)),
      ik3PhaseKa: Number(ik3Ka.toFixed(3)),
      ik1LineGroundKa: Number(ik1LgKa.toFixed(3)),
      ikLineToLineKa: Number(ikLlKa.toFixed(3)),
      ik2LineGroundKa: Number(ik2LgKa.toFixed(3)),
      ipPeakMakeKa: Number(ipPeakKa.toFixed(3)),
      breakerDutyKa: Number(breakerDutyKa.toFixed(3)),
      sk3PhaseMva: Number(sk3Mva.toFixed(1)),
    });
  }

  const partial: ShortCircuitAnalysisResult = {
    cFactor,
    sbaseMva: sbase,
    maxFaultCurrentKa: Number(maxFaultCurrentKa.toFixed(3)),
    maxFaultBus,
    buses: busResults,
    reportText: "",
  };
  partial.reportText = formatShortCircuitReport(partial, caseTitle);
  return partial;
}

/**
 * Formats an IEC 60909 / ANSI C37 short-circuit fault study into an engineering report.
 */
export function formatShortCircuitReport(result: ShortCircuitAnalysisResult, caseTitle = "PSS/E BASE CASE"): string {
  const lines: string[] = [];
  lines.push(`====================================================================================================`);
  lines.push(`  IEC 60909 / ANSI C37 SHORT-CIRCUIT FAULT DUTY REPORT — ${caseTitle}`);
  lines.push(`====================================================================================================`);
  lines.push(`  Voltage Factor (c) : ${result.cFactor.toFixed(2)}  |  System Base : ${result.sbaseMva.toFixed(1)} MVA`);
  lines.push(`  Max 3-Phase Duty   : ${result.maxFaultCurrentKa.toFixed(3)} kA at Bus ${result.maxFaultBus}`);
  lines.push(`----------------------------------------------------------------------------------------------------`);
  lines.push(
    `  Bus   Name           Base kV    X1 (pu)   X/R    I"k 3P (kA)  I"k 1LG (kA)  I"k LL (kA)   ip Peak (kA)  S"k (MVA)`,
  );
  lines.push(
    `  ----  -------------  -------  ---------  -----  -----------  ------------  -----------  -------------  ---------`,
  );
  for (const b of result.buses) {
    lines.push(
      `  ${String(b.busNumber).padStart(4)}  ${b.name.padEnd(13).slice(0, 13)}  ${b.baseKv.toFixed(2).padStart(7)}  ${b.theveninX1Pu.toFixed(5).padStart(9)}  ${b.xrRatio.toFixed(1).padStart(5)}  ${b.ik3PhaseKa.toFixed(3).padStart(11)}  ${b.ik1LineGroundKa.toFixed(3).padStart(12)}  ${b.ikLineToLineKa.toFixed(3).padStart(11)}  ${b.ipPeakMakeKa.toFixed(3).padStart(13)}  ${b.sk3PhaseMva.toFixed(1).padStart(9)}`,
    );
  }
  lines.push(`====================================================================================================`);
  return lines.join("\n");
}

/**
 * Executes AC Power Flow asynchronously (yielding to the browser UI thread or Web Worker
 * event loop prior to sparse LU factorization) so 2,000+ to 70,000+ bus cases do not
 * freeze interactive rendering.
 */
export async function solvePowerFlowAsync(
  psseCase: PsseCase,
  options: PowerFlowOptions = {},
): Promise<PowerFlowSolution> {
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
  return solvePowerFlow(psseCase, options);
}

export interface QvCurvePoint {
  vSchedPu: number;
  qMarginMvar: number;
  converged: boolean;
}

export interface QvCurveResult {
  targetBus: number;
  points: QvCurvePoint[];
  minQMvar: number;
  criticalVoltagePu: number;
  qMarginAtNominalMvar: number;
  reportText: string;
}

/**
 * Computes a Q-V Reactive Power Margin Curve at `targetBus` by sweeping scheduled
 * voltage `V_sched` via a fictitious synchronous condenser (`Qmin=-9999, Qmax=9999`).
 * Positive `qMarginMvar` is the reactive reserve before voltage collapse (`minQMvar`).
 */
export function solveQvCurve(
  psseCase: PsseCase,
  targetBus: number,
  options?: {
    vStartPu?: number | undefined;
    vEndPu?: number | undefined;
    vStepPu?: number | undefined;
    powerFlowOptions?: PowerFlowOptions | undefined;
  },
): QvCurveResult {
  const vStart = options?.vStartPu ?? 1.1;
  const vEnd = options?.vEndPu ?? 0.7;
  const vStep = Math.max(0.005, options?.vStepPu ?? 0.025);
  const pfOpts = options?.powerFlowOptions ?? { enforceQLimits: true };

  const points: QvCurvePoint[] = [];
  let minQMvar = Infinity;
  let criticalVoltagePu = vStart;
  let qMarginAtNominalMvar = 0;
  let bestNomDist = Infinity;

  for (let v = vStart; v >= vEnd - 1e-6; v -= vStep) {
    const vSched = Number(v.toFixed(4));
    const cloned = clonePsseCaseForEvents(psseCase, psseCase.dyr);
    const busRec = cloned.buses.get(targetBus);
    if (!busRec) break;
    busRec.ide = busRec.ide === 3 ? 3 : 2;
    busRec.vm = vSched;
    cloned.generators.push({
      i: targetBus,
      id: "QV",
      pg: 0,
      qg: 0,
      qt: 9999,
      qb: -9999,
      vs: vSched,
      ireg: 0,
      mbase: cloned.header.sbase > 0 ? cloned.header.sbase : 100,
      zr: 0,
      zx: 1,
      rt: 0,
      xt: 0,
      gtap: 1,
      stat: 1,
      rmpct: 100,
      pt: 9999,
      pb: -9999,
    });

    const sol = solvePowerFlow(cloned, pfOpts);
    const busSol = sol.buses.find((b) => b.busNumber === targetBus);
    // In PSS/E Q-V convention, Q_condenser = Q_req - Q_existing_gen; positive = reactive reserve margin
    const qCond = sol.converged && busSol ? busSol.qgMvar : NaN;
    const qMarginMvar = Number.isFinite(qCond) ? -qCond : 0;
    points.push({ vSchedPu: vSched, qMarginMvar, converged: sol.converged });

    if (sol.converged) {
      if (qMarginMvar < minQMvar) {
        minQMvar = qMarginMvar;
        criticalVoltagePu = vSched;
      }
      const dist = Math.abs(vSched - 1.0);
      if (dist < bestNomDist) {
        bestNomDist = dist;
        qMarginAtNominalMvar = qMarginMvar;
      }
    }
  }

  if (!Number.isFinite(minQMvar)) minQMvar = 0;

  const lines = [
    `Q-V REACTIVE POWER MARGIN CURVE — BUS ${targetBus}`,
    `  Critical Voltage : ${criticalVoltagePu.toFixed(3)} pu | Min Q Margin : ${minQMvar.toFixed(2)} MVAr`,
    `  V_sched (pu)   Q_margin (MVAr)   Status`,
    ...points.map(
      (p) =>
        `  ${p.vSchedPu.toFixed(4).padStart(12)}   ${p.qMarginMvar.toFixed(2).padStart(15)}   ${p.converged ? "CONVERGED" : "DIVERGED"}`,
    ),
  ];

  return {
    targetBus,
    points,
    minQMvar,
    criticalVoltagePu,
    qMarginAtNominalMvar,
    reportText: lines.join("\n"),
  };
}
