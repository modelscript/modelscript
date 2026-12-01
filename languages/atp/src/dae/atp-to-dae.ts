// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Direct Linear-Memory DAE Arena Lowering for Alternative Transients Program (ATP-EMTP).
 *
 * Compiles high-voltage electrical networks, RLC branches, and AC/DC sources directly into
 * ModelScript's zero-GC DAEBuilder arena for stiff numerical transient integration.
 */

import {
  BinOp,
  Causality,
  DAEBuilder,
  EqKind,
  ExprKind,
  StringInterner,
  Variability,
  VarType,
} from "@modelscript/runtime";
import { ensureBuiltInAtpLibraryRegistered, lookupAtpModelSchema } from "../catalog/library-package-adapter.js";
import type { AtpCase, AtpSource } from "../types.js";

export interface AtpDaeOptions {
  builder?: DAEBuilder | undefined;
  modelName?: string | undefined;
}

/**
 * Resolves parameter defaults for an ATP-EMTP component model from `@modelscript/atp-std-lib`,
 * merging any user-specified overrides over the cleanroom schema defaults.
 */
export function resolveAtpSchemaParamDefaults(
  modelType: string,
  overrides: Record<string, number | string | boolean> = {},
): Record<string, number | string | boolean> {
  ensureBuiltInAtpLibraryRegistered();
  const out: Record<string, number | string | boolean> = {};
  const schema = lookupAtpModelSchema(modelType);
  if (schema) {
    for (const p of schema.parameters) {
      if (p.defaultValue !== undefined) {
        out[p.key] = p.defaultValue;
      }
    }
  }
  for (const [k, v] of Object.entries(overrides)) {
    if (v !== undefined) out[k] = v;
  }
  return out;
}

const GROUND_NODES = new Set(["0", "GND", "GROUND", ""]);

function isGroundNode(node: string): boolean {
  return GROUND_NODES.has(node.trim().toUpperCase());
}

function sanitizeIdentifier(raw: string): string {
  return raw.replace(/[^a-zA-Z0-9_]/g, "_");
}

function buildVoltageDiffExpr(dae: DAEBuilder, nodeExprMap: Map<string, number>, node1: string, node2: string): number {
  const v1 = isGroundNode(node1) ? undefined : nodeExprMap.get(node1);
  const v2 = isGroundNode(node2) ? undefined : nodeExprMap.get(node2);
  if (v1 !== undefined && v2 !== undefined) {
    return dae.addBinaryExpr(BinOp.Sub, v1, v2);
  }
  if (v1 !== undefined) {
    return v1;
  }
  if (v2 !== undefined) {
    return dae.addNegateExpr(v2);
  }
  return dae.addRealLiteral(0.0);
}

function buildSourceWaveformExpr(dae: DAEBuilder, timeExpr: number, src: AtpSource): number {
  if (src.typeCode === 14 && src.frequencyHz !== 0) {
    const omega = 2.0 * Math.PI * src.frequencyHz;
    const phaseRad = (src.phaseDeg * Math.PI) / 180.0;
    const omegaTime = dae.addBinaryExpr(BinOp.Mul, dae.addRealLiteral(omega), timeExpr);
    const arg = phaseRad !== 0 ? dae.addBinaryExpr(BinOp.Add, omegaTime, dae.addRealLiteral(phaseRad)) : omegaTime;
    const cosCall = dae.addCallExpr("cos", [arg]);
    return dae.addBinaryExpr(BinOp.Mul, dae.addRealLiteral(src.amplitude), cosCall);
  }
  const amp =
    src.typeCode === 14 && src.phaseDeg !== 0
      ? src.amplitude * Math.cos((src.phaseDeg * Math.PI) / 180.0)
      : src.amplitude;
  return dae.addRealLiteral(amp);
}

interface KclTerm {
  exprId: number;
  isLeaving: boolean;
}

/**
 * Lowers an AtpCase directly into a DAEBuilder linear-memory arena.
 */
export function lowerAtpToDae(atpCase: AtpCase, options?: AtpDaeOptions): DAEBuilder {
  ensureBuiltInAtpLibraryRegistered();
  const rawName = options?.modelName ?? atpCase.title;
  const modelName = sanitizeIdentifier(rawName);
  const dae = options?.builder ?? new DAEBuilder(new StringInterner(), modelName);
  const interner = dae.interner;

  // 1. Time input & simulation parameters (parameters do not emit equations)
  dae.addVariable("time", VarType.Real, Variability.Continuous, Causality.Input, 0.0);
  const timeExpr = dae.addExpression(ExprKind.Name, interner.intern("time"));

  dae.addVariable("delta_t", VarType.Real, Variability.Parameter, Causality.Local, atpCase.control.deltaTSec);
  dae.addVariable("t_max", VarType.Real, Variability.Parameter, Causality.Local, atpCase.control.tMaxSec);

  // 2. Discover all non-ground nodes
  const nodeSet = new Set<string>();
  for (const b of atpCase.branches) {
    const n1 = b.node1.trim();
    const n2 = b.node2.trim();
    if (!isGroundNode(n1)) nodeSet.add(n1);
    if (!isGroundNode(n2)) nodeSet.add(n2);
  }
  for (const sw of atpCase.switches) {
    const n1 = sw.node1.trim();
    const n2 = sw.node2.trim();
    if (!isGroundNode(n1)) nodeSet.add(n1);
    if (!isGroundNode(n2)) nodeSet.add(n2);
  }
  for (const s of atpCase.sources) {
    const n = s.node.trim();
    if (!isGroundNode(n)) nodeSet.add(n);
  }

  const nodes = Array.from(nodeSet);

  // 3. Declare nodal voltage variables
  const nodeExprMap = new Map<string, number>();
  const nodeKcl = new Map<string, KclTerm[]>();
  for (const node of nodes) {
    const vName = `v_${sanitizeIdentifier(node)}`;
    dae.addVariable(vName, VarType.Real, Variability.Continuous, Causality.Output, 0.0);
    nodeExprMap.set(node, dae.addExpression(ExprKind.Name, interner.intern(vName)));
    nodeKcl.set(node, []);
  }

  const addTwoTerminalKcl = (n1: string, n2: string, currentExpr: number) => {
    const g1 = isGroundNode(n1);
    const g2 = isGroundNode(n2);
    if (!g1 && !g2 && n1 === n2) return;
    if (!g1) nodeKcl.get(n1)!.push({ exprId: currentExpr, isLeaving: true });
    if (!g2) nodeKcl.get(n2)!.push({ exprId: currentExpr, isLeaving: false });
  };

  // 4. Voltage source constraints (MNA source current + nodal voltage equation)
  for (let sIdx = 0; sIdx < atpCase.sources.length; sIdx++) {
    const src = atpCase.sources[sIdx]!;
    const sNode = src.node.trim();
    if (isGroundNode(sNode)) continue;

    const vExpr = nodeExprMap.get(sNode)!;
    const iSrcName = `i_source_${sIdx + 1}`;
    dae.addVariable(iSrcName, VarType.Real, Variability.Continuous, Causality.Local, 0.0);
    const iSrcExpr = dae.addExpression(ExprKind.Name, interner.intern(iSrcName));
    nodeKcl.get(sNode)!.push({ exprId: iSrcExpr, isLeaving: false });

    const waveformExpr = buildSourceWaveformExpr(dae, timeExpr, src);
    dae.addEquation(EqKind.Simple, vExpr, waveformExpr);
  }

  // 5. Branch current variables and constitutive KVL equations
  for (let bIdx = 0; bIdx < atpCase.branches.length; bIdx++) {
    const b = atpCase.branches[bIdx]!;
    const n1 = b.node1.trim();
    const n2 = b.node2.trim();
    const bName = `i_branch_${bIdx + 1}`;
    dae.addVariable(bName, VarType.Real, Variability.Continuous, Causality.Local, 0.0);
    const iBranchExpr = dae.addExpression(ExprKind.Name, interner.intern(bName));

    addTwoTerminalKcl(n1, n2, iBranchExpr);

    const rVal = b.rOhms > 0 ? b.rOhms : 0.0;
    const lH = b.lMh > 0 ? b.lMh * 1e-3 : 0.0;
    const cF = b.cUf > 0 ? b.cUf * 1e-6 : 0.0;
    const vDiffExpr = buildVoltageDiffExpr(dae, nodeExprMap, n1, n2);

    if (lH === 0 && cF === 0) {
      // Purely resistive or zero-impedance branch: v_from - v_to = R * i
      if (rVal > 0) {
        const rhs = dae.addBinaryExpr(BinOp.Mul, dae.addRealLiteral(rVal), iBranchExpr);
        dae.addEquation(EqKind.Simple, vDiffExpr, rhs);
      } else {
        dae.addEquation(EqKind.Simple, vDiffExpr, dae.addRealLiteral(0.0));
      }
    } else if (cF === 0) {
      // Inductive or series RL branch: R * i + L * der(i) = v_from - v_to
      const indTerm = dae.addBinaryExpr(BinOp.Mul, dae.addRealLiteral(lH), dae.addDerExpr(iBranchExpr));
      const lhs =
        rVal > 0
          ? dae.addBinaryExpr(BinOp.Add, dae.addBinaryExpr(BinOp.Mul, dae.addRealLiteral(rVal), iBranchExpr), indTerm)
          : indTerm;
      dae.addEquation(EqKind.Simple, lhs, vDiffExpr);
    } else if (rVal === 0 && lH === 0) {
      // Purely capacitive branch: C * der(v_from - v_to) = i
      if (isGroundNode(n1) && isGroundNode(n2)) {
        dae.addEquation(EqKind.Simple, iBranchExpr, dae.addRealLiteral(0.0));
      } else {
        const derV = dae.addDerExpr(vDiffExpr);
        const lhs = dae.addBinaryExpr(BinOp.Mul, dae.addRealLiteral(cF), derV);
        dae.addEquation(EqKind.Simple, lhs, iBranchExpr);
      }
    } else {
      // Series RC, LC, or RLC branch:
      //   C * der(v_cap) = i
      //   [R * i] [+ L * der(i)] + v_cap = v_from - v_to
      const vCapName = `v_cap_branch_${bIdx + 1}`;
      dae.addVariable(vCapName, VarType.Real, Variability.Continuous, Causality.Local, 0.0);
      const vCapExpr = dae.addExpression(ExprKind.Name, interner.intern(vCapName));

      const capLhs = dae.addBinaryExpr(BinOp.Mul, dae.addRealLiteral(cF), dae.addDerExpr(vCapExpr));
      dae.addEquation(EqKind.Simple, capLhs, iBranchExpr);

      let kvlLhs = vCapExpr;
      if (lH > 0) {
        const indTerm = dae.addBinaryExpr(BinOp.Mul, dae.addRealLiteral(lH), dae.addDerExpr(iBranchExpr));
        kvlLhs = dae.addBinaryExpr(BinOp.Add, indTerm, kvlLhs);
      }
      if (rVal > 0) {
        const resTerm = dae.addBinaryExpr(BinOp.Mul, dae.addRealLiteral(rVal), iBranchExpr);
        kvlLhs = dae.addBinaryExpr(BinOp.Add, resTerm, kvlLhs);
      }
      dae.addEquation(EqKind.Simple, kvlLhs, vDiffExpr);
    }
  }

  // 6. Time-controlled switch equations
  for (let swIdx = 0; swIdx < atpCase.switches.length; swIdx++) {
    const sw = atpCase.switches[swIdx]!;
    const n1 = sw.node1.trim();
    const n2 = sw.node2.trim();
    const swName = `i_switch_${swIdx + 1}`;
    dae.addVariable(swName, VarType.Real, Variability.Continuous, Causality.Local, 0.0);
    const iSwExpr = dae.addExpression(ExprKind.Name, interner.intern(swName));

    addTwoTerminalKcl(n1, n2, iSwExpr);

    const vDiffExpr = buildVoltageDiffExpr(dae, nodeExprMap, n1, n2);
    const condClose = dae.addBinaryExpr(BinOp.Gte, timeExpr, dae.addRealLiteral(sw.tCloseSec));
    const condOpen = dae.addBinaryExpr(BinOp.Lt, timeExpr, dae.addRealLiteral(sw.tOpenSec));
    const isClosedExpr = dae.addBinaryExpr(BinOp.And, condClose, condOpen);
    const swResidual = dae.addIfElse(isClosedExpr, vDiffExpr, iSwExpr);
    dae.addEquation(EqKind.Simple, swResidual, dae.addRealLiteral(0.0));
  }

  // 7. Kirchhoff's Current Law (KCL) balance equations at every non-ground node
  for (const node of nodes) {
    const terms = nodeKcl.get(node) ?? [];
    if (terms.length === 0) {
      dae.addEquation(EqKind.Simple, nodeExprMap.get(node)!, dae.addRealLiteral(0.0));
      continue;
    }
    let sumExpr = -1;
    for (const term of terms) {
      if (sumExpr === -1) {
        sumExpr = term.isLeaving ? term.exprId : dae.addNegateExpr(term.exprId);
      } else {
        sumExpr = dae.addBinaryExpr(term.isLeaving ? BinOp.Add : BinOp.Sub, sumExpr, term.exprId);
      }
    }
    dae.addEquation(EqKind.Simple, sumExpr, dae.addRealLiteral(0.0));
  }

  return dae;
}
