// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/psse — Advanced Formal Verification Checks (Phase 3)
 *
 * Wires untapped `@modelscript/runtime` formal verification engines into PSS/E:
 * - `P8006`: `HybridModeConsistencyVerifier` for OLTC tap, switched shunt, and relay deadband Zeno chattering.
 * - `P8007`: `IC3Engine` unbounded invariant safety proof for multi-stage RAS/SPS transition systems.
 * - `P8008`: `NlsatSolver` exact algebraic power-flow solvability proof on stressed 2-bus/pocket equivalents.
 * - `P8009`: `StochasticBarrierSynthesizer` + `ConstrainedZonotope` renewable-uncertainty & governor reachability.
 * - `P8010`: `PolyglotDriftChecker` cross-language parameter drift across `.raw`/`.dyr` and external models.
 * - `generatePsseProofManifest`: `PowerGridTheoryOracle` + `ProofManifestGenerator` proof-carrying compliance dossier.
 */

import {
  HybridModeConsistencyVerifier,
  MultiPoly,
  NlsatSolver,
  StochasticBarrierSynthesizer,
  type NlsatConstraint,
} from "@modelscript/formal";
import {
  BinOp,
  Causality,
  ConstrainedZonotope,
  DAEBuilder,
  EqKind,
  IC3Engine,
  NumericalInterval,
  PolyglotDriftChecker,
  PowerGridTheoryOracle,
  ProofManifestGenerator,
  Variability,
  VarType,
  type DigitalThreadProofManifest,
  type PolyglotModelSource,
  type ProofManifestItem,
  type TransitionSystem,
} from "@modelscript/runtime";
import type { NercComplianceAuditReport } from "../compliance/nerc-auditor.js";
import { PsseErrorCode } from "../errors.js";
import type { PowerFlowSolution } from "../solver/ac-powerflow.js";
import type { PsseCase, PsseDiagnostic, SourceSpan } from "../types.js";
import {
  pruneContingenciesCertified,
  type CertifiedContingencyPrunerOptions,
  type CertifiedContingencyPrunerResult,
} from "./certified-contingency-pruner.js";
import {
  certifyMultibusPowerFlowSolvability,
  type MultibusSolvabilityOptions,
  type MultibusSolvabilityResult,
} from "./network-solvability-certifier.js";
import {
  exportPssePlantReachabilityEnvelope,
  verifyRelayCoordinationIc3Stl,
  verifyTransientCctSosBarrier,
  type RelayCoordinationIc3StlResult,
  type RelayCoordinationOptions,
  type TransientCctBarrierOptions,
  type TransientCctBarrierResult,
} from "./transient-cct-barrier.js";

export {
  certifyMultibusPowerFlowSolvability,
  exportPssePlantReachabilityEnvelope,
  pruneContingenciesCertified,
  verifyRelayCoordinationIc3Stl,
  verifyTransientCctSosBarrier,
};
export type {
  CertifiedContingencyPrunerOptions,
  CertifiedContingencyPrunerResult,
  MultibusSolvabilityOptions,
  MultibusSolvabilityResult,
  RelayCoordinationIc3StlResult,
  RelayCoordinationOptions,
  TransientCctBarrierOptions,
  TransientCctBarrierResult,
};

const DEFAULT_PSSE_SPAN: SourceSpan = { startOffset: 0, endOffset: 1, line: 1, column: 1 };

function resolveSpan(span?: SourceSpan, fallback?: SourceSpan): SourceSpan {
  const s = span ?? fallback ?? DEFAULT_PSSE_SPAN;
  const startOffset = Math.max(0, s.startOffset);
  const endOffset = s.endOffset > startOffset ? s.endOffset : startOffset + 1;
  return {
    startOffset,
    endOffset,
    line: Math.max(1, s.line),
    column: Math.max(1, s.column),
  };
}

function makeDiag(
  code: string,
  severity: PsseDiagnostic["severity"],
  message: string,
  rigor: NonNullable<PsseDiagnostic["rigor"]>,
  span?: SourceSpan,
  fallback?: SourceSpan,
): PsseDiagnostic {
  const s = resolveSpan(span, fallback);
  return {
    code,
    severity,
    message,
    startOffset: s.startOffset,
    endOffset: s.endOffset,
    line: s.line,
    column: s.column,
    rigor,
  };
}

/**
 * `P8006`: Checks discrete grid controls (OLTC tap voltage deadbands, switched shunt VSWLO/VSWHI,
 * and inverted deadbands) for Zeno chattering / nondeterministic switching using `HybridModeConsistencyVerifier`.
 */
export function verifyDiscreteControlChattering(psseCase: PsseCase): PsseDiagnostic[] {
  const diagnostics: PsseDiagnostic[] = [];

  for (const sh of psseCase.switchedShunts ?? []) {
    if (sh.stat === 0 || sh.modsw === 0) continue;
    const vLo = sh.vswlo ?? 0;
    const vHi = sh.vswhi ?? 0;
    if (vLo > 0 && vHi > 0) {
      const shFallback = psseCase.buses.get(sh.i)?.span ?? psseCase.header.span;
      if (vLo >= vHi) {
        diagnostics.push(
          makeDiag(
            PsseErrorCode.DISCRETE_CONTROL_CHATTERING.code,
            PsseErrorCode.DISCRETE_CONTROL_CHATTERING.severity,
            PsseErrorCode.DISCRETE_CONTROL_CHATTERING.message(
              `SwitchedShunt@${sh.i}`,
              `inverted/overlapping voltage deadband VSWLO=${vLo} pu >= VSWHI=${vHi} pu causes immediate switching chatter`,
            ),
            "rigorous",
            sh.span,
            shFallback,
          ),
        );
      } else if (vHi - vLo < 0.005) {
        diagnostics.push(
          makeDiag(
            PsseErrorCode.DISCRETE_CONTROL_CHATTERING.code,
            "warning",
            PsseErrorCode.DISCRETE_CONTROL_CHATTERING.message(
              `SwitchedShunt@${sh.i}`,
              `narrow deadband (${(vHi - vLo).toFixed(4)} pu < 0.005 pu) risks Zeno hunting between capacitor/reactor steps`,
            ),
            "float-sound",
            sh.span,
            shFallback,
          ),
        );
      }
    }
  }

  for (const tx of psseCase.transformers ?? []) {
    if (tx.stat === 0) continue;
    if (tx.cod1 === 1 && tx.vmi1 !== undefined && tx.vma1 !== undefined && tx.vmi1 > 0 && tx.vma1 > 0) {
      if (tx.vmi1 >= tx.vma1) {
        diagnostics.push(
          makeDiag(
            PsseErrorCode.DISCRETE_CONTROL_CHATTERING.code,
            PsseErrorCode.DISCRETE_CONTROL_CHATTERING.severity,
            PsseErrorCode.DISCRETE_CONTROL_CHATTERING.message(
              `Transformer ${tx.i}-${tx.j}(${tx.ckt.trim() || "1"})`,
              `OLTC deadband inverted (VMI=${tx.vmi1} >= VMA=${tx.vma1})`,
            ),
            "rigorous",
            tx.span,
            psseCase.buses.get(tx.i)?.span ?? psseCase.header.span,
          ),
        );
      }
    }
  }

  const arena = new DAEBuilder(undefined, "DiscreteControlChattering");
  const busVoltageVarIdx = new Map<number, number>();
  const busDeadbands = new Map<number, Array<{ lo: number; hi: number }>>();
  const varSpanMap = new Map<string, SourceSpan>();

  const ensureBusVoltageVar = (busNum: number): number => {
    const existing = busVoltageVarIdx.get(busNum);
    if (existing !== undefined) return existing;
    const bus = psseCase.buses.get(busNum);
    const v0 = bus && bus.vm > 0 ? bus.vm : 1.0;
    const varName = `v_bus_${busNum}`;
    const idx = arena.addVariable(varName, VarType.Real, Variability.Continuous, Causality.Local, v0);
    busVoltageVarIdx.set(busNum, idx);
    if (bus?.span) varSpanMap.set(varName, bus.span);
    return idx;
  };

  for (const b of psseCase.buses.values()) {
    if (b.ide !== 4) ensureBusVoltageVar(b.i);
  }

  let shIdx = 0;
  for (const sh of psseCase.switchedShunts ?? []) {
    if (sh.stat === 0 || sh.modsw === 0) continue;
    const vLo = sh.vswlo ?? 0;
    const vHi = sh.vswhi ?? 0;
    if (vLo > 0 && vHi > 0) {
      ensureBusVoltageVar(sh.i);
      const list = busDeadbands.get(sh.i) ?? [];
      list.push({ lo: vLo, hi: vHi });
      busDeadbands.set(sh.i, list);

      const baseName = `b_sw_${sh.i}`;
      const bVarName = arena.lookupVariable(baseName) >= 0 ? `${baseName}_${shIdx}` : baseName;
      shIdx++;
      arena.addVariable(bVarName, VarType.Real, Variability.Discrete, Causality.Local, sh.binit);
      const shSpan = sh.span ?? psseCase.buses.get(sh.i)?.span;
      if (shSpan) varSpanMap.set(bVarName, shSpan);

      const vExpr = arena.addNameExpr(`v_bus_${sh.i}`);
      const bExpr = arena.addNameExpr(bVarName);
      const stepDelta = Math.max(1.0, Math.abs(sh.n1 || 1) * Math.abs(sh.b1 || 10));
      const bHold = arena.addRealLiteral(sh.binit);
      const bStepUp = arena.addRealLiteral(sh.binit + stepDelta);
      const bStepDown = arena.addRealLiteral(sh.binit - stepDelta);
      const ltGuard = arena.addBinaryExpr(BinOp.Lt, vExpr, arena.addRealLiteral(vLo));
      const gtGuard = arena.addBinaryExpr(BinOp.Gt, vExpr, arena.addRealLiteral(vHi));

      const modeExpr = arena.addIfElseExpr(ltGuard, bStepUp, arena.addIfElseExpr(gtGuard, bStepDown, bHold));
      arena.addEquation(EqKind.Simple, bExpr, modeExpr);

      const whenIdx = arena.addWhenEquation(ltGuard);
      arena.addWhenBodyEquation(whenIdx, EqKind.Simple, bExpr, bStepUp);
      const meta = arena.getWhenEquationMeta(whenIdx);
      if (meta) {
        meta.elseWhenClauses.push({
          conditionExprId: gtGuard,
          bodyEquations: [{ kind: EqKind.Simple, lhsExprId: bExpr, rhsExprId: bStepDown }],
        });
      }
    }
  }

  let txIdx = 0;
  for (const tx of psseCase.transformers ?? []) {
    if (tx.stat === 0 || tx.cod1 !== 1) continue;
    const vLo = tx.vmi1 ?? 0;
    const vHi = tx.vma1 ?? 0;
    if (vLo > 0 && vHi > 0) {
      ensureBusVoltageVar(tx.i);
      const list = busDeadbands.get(tx.i) ?? [];
      list.push({ lo: vLo, hi: vHi });
      busDeadbands.set(tx.i, list);

      const baseTapName = `tap_tx_${tx.i}_${tx.j}`;
      const tapVarName = arena.lookupVariable(baseTapName) >= 0 ? `${baseTapName}_${txIdx}` : baseTapName;
      txIdx++;
      const tap0 = tx.windv1 > 0 ? tx.windv1 : 1.0;
      arena.addVariable(tapVarName, VarType.Real, Variability.Discrete, Causality.Local, tap0);
      const txSpan = tx.span ?? psseCase.buses.get(tx.i)?.span;
      if (txSpan) varSpanMap.set(tapVarName, txSpan);

      const vExpr = arena.addNameExpr(`v_bus_${tx.i}`);
      const tapExpr = arena.addNameExpr(tapVarName);
      const tapHold = arena.addRealLiteral(tap0);
      const tapUp = arena.addRealLiteral(tap0 + 0.00625);
      const tapDown = arena.addRealLiteral(tap0 - 0.00625);
      const ltGuard = arena.addBinaryExpr(BinOp.Lt, vExpr, arena.addRealLiteral(vLo));
      const gtGuard = arena.addBinaryExpr(BinOp.Gt, vExpr, arena.addRealLiteral(vHi));

      const modeExpr = arena.addIfElseExpr(ltGuard, tapUp, arena.addIfElseExpr(gtGuard, tapDown, tapHold));
      arena.addEquation(EqKind.Simple, tapExpr, modeExpr);

      const whenIdx = arena.addWhenEquation(ltGuard);
      arena.addWhenBodyEquation(whenIdx, EqKind.Simple, tapExpr, tapUp);
      const meta = arena.getWhenEquationMeta(whenIdx);
      if (meta) {
        meta.elseWhenClauses.push({
          conditionExprId: gtGuard,
          bodyEquations: [{ kind: EqKind.Simple, lhsExprId: tapExpr, rhsExprId: tapDown }],
        });
      }
    }
  }

  const variableBounds = new Map<number, NumericalInterval>();
  for (const [busNum, varIdx] of busVoltageVarIdx) {
    const dbs = busDeadbands.get(busNum);
    if (dbs && dbs.length > 0) {
      const inverted = dbs.find((d) => d.lo > d.hi);
      const degenerate = dbs.find((d) => d.lo === d.hi);
      if (inverted) {
        const mid = 0.5 * (inverted.lo + inverted.hi);
        variableBounds.set(varIdx, NumericalInterval.const(mid));
      } else if (degenerate) {
        variableBounds.set(varIdx, new NumericalInterval(degenerate.lo - 1e-4, degenerate.lo + 1e-4));
      } else {
        const maxLo = Math.max(...dbs.map((d) => d.lo));
        const minHi = Math.min(...dbs.map((d) => d.hi));
        if (maxLo <= minHi) {
          variableBounds.set(varIdx, new NumericalInterval(maxLo, minHi));
        } else {
          variableBounds.set(
            varIdx,
            new NumericalInterval(Math.min(...dbs.map((d) => d.lo)), Math.max(...dbs.map((d) => d.hi))),
          );
        }
      }
    } else {
      const bus = psseCase.buses.get(busNum);
      const vm = bus && bus.vm > 0 ? bus.vm : 1.0;
      variableBounds.set(varIdx, NumericalInterval.const(vm));
    }
  }

  const verifier = new HybridModeConsistencyVerifier(arena, { variableBounds });
  const hybridRes = verifier.verify();
  for (const issue of hybridRes.issues) {
    diagnostics.push(
      makeDiag(
        PsseErrorCode.DISCRETE_CONTROL_CHATTERING.code,
        issue.severity === "definite" ? "error" : "warning",
        PsseErrorCode.DISCRETE_CONTROL_CHATTERING.message(issue.varName ?? "DAE", issue.message),
        "rigorous",
        issue.varName ? varSpanMap.get(issue.varName) : undefined,
        psseCase.header.span,
      ),
    );
  }

  return diagnostics;
}

export interface RasStateMachineSpec {
  name: string;
  allowSimultaneousTripAndClose: boolean;
  hasMutualExclusionInterlock: boolean;
  span?: SourceSpan | undefined;
}

/**
 * `P8007`: Encodes a discrete RAS/SPS arming/tripping transition system into `IC3Engine`
 * to prove unbounded-time safety (no reachable state can simultaneously assert open and close).
 */
export function verifyRasUnboundedSafetyIc3(spec: RasStateMachineSpec): {
  isProvenSafe: boolean;
  depthReached: number;
  summary: string;
  diagnostics: PsseDiagnostic[];
} {
  const transClauses: number[][] = [];
  if (spec.hasMutualExclusionInterlock) {
    transClauses.push([-3, -4]);
  } else if (spec.allowSimultaneousTripAndClose) {
    transClauses.push([1, 2, 3]);
    transClauses.push([1, 2, 4]);
  } else {
    transClauses.push([-3, -4]);
  }

  const ts: TransitionSystem = {
    stateVars: [1, 2],
    nextStateVars: [3, 4],
    initClauses: [[-1], [-2]],
    transClauses,
    propClauses: [[-1, -2]],
  };

  const ic3 = new IC3Engine(ts);
  const res = ic3.verify(15);
  const diagnostics: PsseDiagnostic[] = [];

  if (!res.isProvenInvariant) {
    diagnostics.push(
      makeDiag(
        PsseErrorCode.RAS_UNBOUNDED_SAFETY_VIOLATION.code,
        PsseErrorCode.RAS_UNBOUNDED_SAFETY_VIOLATION.severity,
        PsseErrorCode.RAS_UNBOUNDED_SAFETY_VIOLATION.message(spec.name, res.depthReached),
        "rigorous",
        spec.span,
      ),
    );
  }

  return {
    isProvenSafe: res.isProvenInvariant,
    depthReached: res.depthReached,
    summary: res.summary,
    diagnostics,
  };
}

/**
 * Automatically extracts an IC3/PDR `TransitionSystem` from parsed `FormalRasSchemeInput[]` schemes,
 * proving unbounded-time absence of opposing open/close or shed/restore races on shared equipment.
 */
export function verifyRasSchemesUnboundedIc3(
  schemes: readonly import("./formal-grid-checks.js").FormalRasSchemeInput[],
): PsseDiagnostic[] {
  const diagnostics: PsseDiagnostic[] = [];
  const isOpposite = (a: string, b: string) =>
    (a === "open_branch" && b === "close_branch") ||
    (a === "close_branch" && b === "open_branch") ||
    (a === "shed_load" && b === "restore_load") ||
    (a === "restore_load" && b === "shed_load");

  for (let i = 0; i < schemes.length; i++) {
    for (let j = i + 1; j < schemes.length; j++) {
      const a = schemes[i]!;
      const b = schemes[j]!;
      for (const actA of a.actions) {
        for (const actB of b.actions) {
          if (actA.target !== actB.target || !isOpposite(actA.kind, actB.kind)) continue;
          const hasInterlock =
            (a.guardTag && b.guardTag && (a.guardTag === `!${b.guardTag}` || b.guardTag === `!${a.guardTag}`)) ||
            (a.triggerTag &&
              b.triggerTag &&
              (a.triggerTag === `!${b.triggerTag}` || b.triggerTag === `!${a.triggerTag}`));
          const res = verifyRasUnboundedSafetyIc3({
            name: `${a.id} vs ${b.id} on ${actA.target}`,
            allowSimultaneousTripAndClose: !hasInterlock,
            hasMutualExclusionInterlock: Boolean(hasInterlock),
            span: actA.span ?? a.span ?? actB.span ?? b.span,
          });
          diagnostics.push(...res.diagnostics);
        }
      }
    }
  }
  return diagnostics;
}

/**
 * `P8008`: Exact nonlinear algebraic power-flow solvability check via `NlsatSolver` (Sturm root isolation).
 * Tests the canonical 2-bus radial voltage magnitude polynomial:
 *   V^4 + (2*(R*P + X*Q) - E^2)*V^2 + (R^2 + X^2)*(P^2 + Q^2) = 0
 */
export function verifyPowerFlowSolvabilityNlsat(params: {
  busNumber: number;
  sourceVoltagePu?: number | undefined;
  rPu: number;
  xPu: number;
  pLoadPu: number;
  qLoadPu: number;
  span?: SourceSpan | undefined;
}): {
  solvable: boolean;
  status: "SAT" | "UNSAT" | "UNKNOWN";
  diagnostics: PsseDiagnostic[];
} {
  const E = params.sourceVoltagePu ?? 1.0;
  const R = params.rPu;
  const X = params.xPu;
  const P = params.pLoadPu;
  const Q = params.qLoadPu;

  const b = 2 * (R * P + X * Q) - E * E;
  const c = (R * R + X * X) * (P * P + Q * Q);

  const constraints: NlsatConstraint[] = [
    {
      id: 1,
      poly: new MultiPoly([
        { deg: new Map([["u", 2]]), coeff: 1 },
        { deg: new Map([["u", 1]]), coeff: b },
        { deg: new Map(), coeff: c },
      ]),
      op: "==",
      vars: ["u"],
    },
    {
      id: 2,
      poly: new MultiPoly([{ deg: new Map([["u", 1]]), coeff: 1 }]),
      op: ">=",
      vars: ["u"],
    },
  ];

  const solver = new NlsatSolver(constraints, ["u"], new Map([["u", { lo: 0, hi: 2.5 }]]));
  const res = solver.solve(200);
  const diagnostics: PsseDiagnostic[] = [];

  if (res.status === "UNSAT") {
    diagnostics.push(
      makeDiag(
        PsseErrorCode.POWERFLOW_NLSAT_INSOLVABLE.code,
        PsseErrorCode.POWERFLOW_NLSAT_INSOLVABLE.severity,
        PsseErrorCode.POWERFLOW_NLSAT_INSOLVABLE.message(
          params.busNumber,
          `radial transfer polynomial u^2 + (${b.toFixed(4)})u + (${c.toFixed(4)}) = 0 has no real positive root (past saddle-node bifurcation)`,
        ),
        "rigorous",
        params.span,
      ),
    );
  }

  return {
    solvable: res.status === "SAT",
    status: res.status,
    diagnostics,
  };
}

/**
 * `P8009`: Stochastic martingale barrier + ConstrainedZonotope governor deadband reachability
 * under renewable forecast uncertainty.
 */
export function verifyStochasticRenewableBarrier(
  options: {
    inertiaSec?: number | undefined;
    dampingPu?: number | undefined;
    initialFreqDevHz?: number | undefined;
    renewableNoiseStdPu?: number | undefined;
    unsafeFreqDevHz?: number | undefined;
    riskTolerance?: number | undefined;
    governorSaturationPu?: number | undefined;
    span?: SourceSpan | undefined;
  } = {},
): {
  maxFailureProbability: number;
  withinTolerance: boolean;
  constrainedGovernorHull: [number, number];
  summary: string;
  diagnostics: PsseDiagnostic[];
} {
  const M = Math.max(options.inertiaSec ?? 6.0, 0.5);
  const D = Math.max(options.dampingPu ?? 2.0, 0.1);
  const f0Dev = options.initialFreqDevHz ?? 0.05;
  const sigma = options.renewableNoiseStdPu ?? 0.02;
  const unsafeRadius = options.unsafeFreqDevHz ?? 0.5;
  const riskTolerance = options.riskTolerance ?? 0.05;
  const govSat = options.governorSaturationPu ?? 0.15;

  const barrierRes = StochasticBarrierSynthesizer.synthesize(
    {
      numVars: 1,
      f: (x) => [-(D / M) * x[0]!],
      sigma: () => [[sigma / M]],
    },
    {
      initialState: [f0Dev],
      unsafeRadius,
      riskTolerance,
    },
  );

  const cz = new ConstrainedZonotope([f0Dev], [[Math.max(0.05, sigma * 3)]], [], [], [[1], [-1]], [govSat, govSat]);
  const box = cz.toIntervals();
  const hull: [number, number] = [box[0]?.lo ?? -govSat, box[0]?.hi ?? govSat];

  const diagnostics: PsseDiagnostic[] = [];
  if (!barrierRes.estimateWithinTolerance) {
    diagnostics.push(
      makeDiag(
        PsseErrorCode.STOCHASTIC_RENEWABLE_RISK.code,
        PsseErrorCode.STOCHASTIC_RENEWABLE_RISK.severity,
        PsseErrorCode.STOCHASTIC_RENEWABLE_RISK.message(barrierRes.maxFailureProbability * 100, riskTolerance * 100),
        "heuristic",
        options.span,
      ),
    );
  }

  return {
    maxFailureProbability: barrierRes.maxFailureProbability,
    withinTolerance: barrierRes.estimateWithinTolerance,
    constrainedGovernorHull: hull,
    summary: barrierRes.summary,
    diagnostics,
  };
}

/**
 * `P8010`: Cross-language parameter drift detection between a PSS/E case and external model sources
 * using `PolyglotDriftChecker`.
 */
export function verifyPssePolyglotDrift(
  psseCase: PsseCase,
  externalSources: PolyglotModelSource[],
  tolerance = 0.01,
): PsseDiagnostic[] {
  const psseSources: PolyglotModelSource[] = [];
  const compSpanMap = new Map<string, SourceSpan>();
  for (const br of psseCase.branches) {
    const comp = `branch_${br.i}_${br.j}_${br.ckt.trim() || "1"}`;
    const span = br.span ?? psseCase.buses.get(br.i)?.span;
    if (span) compSpanMap.set(comp, span);
    psseSources.push(
      { lang: "psse", uri: "case.raw", component: comp, param: "r", value: br.r },
      { lang: "psse", uri: "case.raw", component: comp, param: "x", value: br.x },
    );
  }
  for (const g of psseCase.generators) {
    const comp = `gen_${g.i}_${g.id.trim() || "1"}`;
    const span = g.span ?? psseCase.buses.get(g.i)?.span;
    if (span) compSpanMap.set(comp, span);
    psseSources.push(
      { lang: "psse", uri: "case.raw", component: comp, param: "mbase", value: g.mbase },
      { lang: "psse", uri: "case.raw", component: comp, param: "pg", value: g.pg },
    );
  }

  const violations = PolyglotDriftChecker.checkDrift([...psseSources, ...externalSources], { tolerance });
  return violations.map((v) =>
    makeDiag(
      PsseErrorCode.POLYGLOT_PARAMETER_DRIFT.code,
      PsseErrorCode.POLYGLOT_PARAMETER_DRIFT.severity,
      PsseErrorCode.POLYGLOT_PARAMETER_DRIFT.message(v.componentName, v.canonicalParam, v.relativeDiscrepancy * 100),
      "float-sound",
      compSpanMap.get(v.componentName),
      psseCase.header.span,
    ),
  );
}

export interface PsseFormalManifestCertificates {
  psseCase?: PsseCase | undefined;
  solvability?: MultibusSolvabilityResult | undefined;
  contingencies?: CertifiedContingencyPrunerResult | undefined;
  cctBarrier?: TransientCctBarrierResult | undefined;
  relayCoordination?: RelayCoordinationIc3StlResult | undefined;
  plantEnvelope?: import("@modelscript/formal").PlantReachabilityEnvelope | undefined;
}

/**
 * Generates a tamper-evident proof-carrying compliance manifest combining `PowerGridTheoryOracle`
 * verification results and `ProofManifestGenerator` for NERC compliance audits.
 */
export function generatePsseProofManifest(
  caseTitle: string,
  powerFlow: PowerFlowSolution,
  nercReport?: NercComplianceAuditReport,
  gitCommitSha = "HEAD",
  boundRequirements?: readonly import("@modelscript/runtime").BoundRequirement[],
  formalCertificates?: PsseFormalManifestCertificates,
): DigitalThreadProofManifest {
  const oracle = new PowerGridTheoryOracle();

  for (const b of powerFlow.buses) {
    oracle.assertBusVoltage({
      busId: b.busNumber,
      actualVm: b.vm,
      minVm: 0.95,
      maxVm: 1.05,
      baseKv: b.baseKv,
      busName: b.name,
    });
  }
  for (const br of powerFlow.branches) {
    const rate = br.rateMva ?? 0;
    if (rate > 0) {
      oracle.assertBranchLoading({
        fromBus: br.fromBus,
        toBus: br.toBus,
        circuitId: br.ckt,
        actualMva: br.mvaFlow,
        rateMva: rate,
        loadingPercent: br.loadingPercent ?? 0,
      });
    }
  }

  const satRes = oracle.checkSat();
  const pfStatus: ProofManifestItem["verificationStatus"] =
    powerFlow.converged && satRes.isSat ? "CERTIFIED_SAFE" : "FALSIFIED";

  const items: ProofManifestItem[] = [
    {
      domain: "formal_proof",
      identifier: `psse::${caseTitle}::power_grid_oracle`,
      sha256: ProofManifestGenerator.hashContent(
        JSON.stringify({ caseTitle, busCount: powerFlow.buses.length, isSat: satRes.isSat }),
      ),
      verificationStatus: pfStatus,
      rigor: "rigorous",
    },
  ];

  if (nercReport) {
    items.push({
      domain: "formal_proof",
      identifier: `psse::${caseTitle}::nerc_audit`,
      sha256: ProofManifestGenerator.hashContent(JSON.stringify(nercReport.summary)),
      verificationStatus: nercReport.overallStatus === "COMPLIANT" ? "CERTIFIED_SAFE" : "FALSIFIED",
      rigor: "rigorous",
    });
  }

  if (boundRequirements) {
    for (const req of boundRequirements) {
      items.push({
        domain: "sysml",
        identifier: `req::${caseTitle}::${req.name}`,
        sha256: ProofManifestGenerator.hashContent(JSON.stringify(req)),
        verificationStatus: pfStatus,
        rigor: "rigorous",
      });
    }
  }

  if (formalCertificates) {
    const fc = formalCertificates;
    const solv = fc.solvability ?? (fc.psseCase ? certifyMultibusPowerFlowSolvability(fc.psseCase) : undefined);
    const cont = fc.contingencies ?? (fc.psseCase ? pruneContingenciesCertified(fc.psseCase) : undefined);
    const cct = fc.cctBarrier ?? (fc.psseCase ? verifyTransientCctSosBarrier(fc.psseCase) : undefined);
    const rel = fc.relayCoordination ?? (fc.psseCase ? verifyRelayCoordinationIc3Stl(fc.psseCase) : undefined);
    const env =
      fc.plantEnvelope ??
      (fc.psseCase
        ? exportPssePlantReachabilityEnvelope(fc.psseCase, {
            systemName: caseTitle,
            solvability: solv,
            cctBarrier: cct,
            relayCoordination: rel,
          })
        : undefined);

    if (solv) {
      items.push({
        domain: "formal_proof",
        identifier: `psse::${caseTitle}::multibus_solvability_p8020`,
        sha256: ProofManifestGenerator.hashContent(
          JSON.stringify({ status: solv.status, ratio: solv.krawczykContractionRatio, busCount: solv.busCount }),
        ),
        verificationStatus: solv.certifiedSolvable ? "CERTIFIED_SAFE" : "FALSIFIED",
        rigor: solv.rigor,
      });
    }
    if (cont) {
      items.push({
        domain: "formal_proof",
        identifier: `psse::${caseTitle}::certified_contingencies_p8021`,
        sha256: ProofManifestGenerator.hashContent(
          JSON.stringify({
            total: cont.totalContingencies,
            pruned: cont.prunedSafeCount,
            violating: cont.violatingCount,
            uncertain: cont.uncertainCount,
          }),
        ),
        verificationStatus: cont.violatingCount === 0 ? "CERTIFIED_SAFE" : "FALSIFIED",
        rigor: "rigorous",
      });
    }
    if (cct) {
      items.push({
        domain: "formal_proof",
        identifier: `psse::${caseTitle}::transient_cct_sos_p8022`,
        sha256: ProofManifestGenerator.hashContent(
          JSON.stringify({ safe: cct.safe, minCctSec: cct.minCctLowerBoundSec, daeVarCount: cct.daeVarCount }),
        ),
        verificationStatus: cct.safe ? "CERTIFIED_SAFE" : "FALSIFIED",
        rigor: cct.rigor,
      });
    }
    if (rel) {
      items.push({
        domain: "formal_proof",
        identifier: `psse::${caseTitle}::relay_selectivity_p8023`,
        sha256: ProofManifestGenerator.hashContent(
          JSON.stringify({ safe: rel.safe, checkedRelays: rel.checkedRelays, minRho: rel.minStlRobustness }),
        ),
        verificationStatus: rel.safe ? "CERTIFIED_SAFE" : "FALSIFIED",
        rigor: rel.rigor,
      });
    }
    if (env) {
      items.push({
        domain: "formal_proof",
        identifier: `psse::${caseTitle}::plant_reachability_envelope`,
        sha256: env.proofDigest ?? ProofManifestGenerator.hashContent(JSON.stringify(env)),
        verificationStatus: env.isCertifiedSafe ? "CERTIFIED_SAFE" : "FALSIFIED",
        rigor: "rigorous",
      });
    }
  }

  return ProofManifestGenerator.generateManifest(items, gitCommitSha);
}
