// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/zener — Direct Linear-Memory `DAEBuilder` MNA Lowering.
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
import { evaluateZener, type ZenerEvalOptions } from "../evaluator.js";
import type { ZenerElaborationResult } from "../types.js";

export interface ZenerDaeOptions extends ZenerEvalOptions {
  groundOverride?: string | undefined;
}

export interface ZenerDaeResult {
  arena: DAEBuilder;
  interner: StringInterner;
  elaboration: ZenerElaborationResult;
  groundNet: string;
  nodeCount: number;
  loweredComponentCount: number;
}

function sanitizeIdent(raw: string): string {
  return raw.replace(/[^A-Za-z0-9_]/g, "_");
}

/**
 * Elaborates a Zener (`.zen`) circuit and lowers passive components and power
 * rails directly into ModelScript's linear-memory `DAEBuilder` via Modified
 * Nodal Analysis (MNA).
 */
export function lowerZenerToDAE(source: string, options?: ZenerDaeOptions): ZenerDaeResult {
  const interner = new StringInterner();
  const arena = new DAEBuilder(interner, options?.moduleName ?? "ZenerBoard");
  const elaboration = evaluateZener(source, options);

  const netNames = elaboration.nets.map((n) => n.name);
  const groundNet =
    options?.groundOverride ??
    elaboration.nets.find((n) => n.kind === "ground")?.name ??
    netNames.find((n) => ["GND", "0", "VSS", "AGND", "DGND"].includes(n.toUpperCase())) ??
    netNames[0] ??
    "GND";

  const zeroExpr = arena.addRealLiteral(0.0);
  const nodeVarExpr = new Map<string, number>();
  const kclTerms = new Map<string, number[]>();

  for (const net of netNames) {
    const vNameId = interner.intern(`v_${sanitizeIdent(net)}`);
    arena.addVariable(vNameId, VarType.Real, Variability.Continuous, Causality.Local, 0.0, 0);
    nodeVarExpr.set(net, arena.addExpression(ExprKind.Name, vNameId));
    kclTerms.set(net, []);
  }

  if (netNames.length === 0) {
    // Ensure comment-only or empty `.zen` modules still lower to a well-formed reference DAE arena
    const compCountId = interner.intern("component_count");
    arena.addVariable(
      compCountId,
      VarType.Integer,
      Variability.Discrete,
      Causality.Local,
      elaboration.components.length,
      0,
    );
    const netCountId = interner.intern("net_count");
    arena.addVariable(netCountId, VarType.Integer, Variability.Discrete, Causality.Local, 0, 0);
    const gndVarId = interner.intern(`v_${sanitizeIdent(groundNet)}`);
    arena.addVariable(gndVarId, VarType.Real, Variability.Continuous, Causality.Local, 0.0, 0);
    arena.addEquation(EqKind.Simple, arena.addExpression(ExprKind.Name, gndVarId), zeroExpr);
  }

  const gndExpr = nodeVarExpr.get(groundNet);
  if (gndExpr !== undefined) {
    arena.addEquation(EqKind.Simple, gndExpr, zeroExpr);
  }

  // Clamp power rails with explicit voltageV to their DC rail equation v_rail = V
  for (const net of elaboration.nets) {
    if (net.kind === "power" && net.voltageV !== undefined && net.name !== groundNet) {
      const railExpr = nodeVarExpr.get(net.name);
      if (railExpr !== undefined) {
        const railParamId = interner.intern(`V_${sanitizeIdent(net.name)}`);
        arena.addVariable(railParamId, VarType.Real, Variability.Parameter, Causality.Local, net.voltageV, 0);
        arena.addEquation(EqKind.Simple, railExpr, arena.addExpression(ExprKind.Name, railParamId));
      }
    }
  }

  const addKcl = (net: string, expr: number) => {
    if (net === groundNet) return;
    kclTerms.get(net)?.push(expr);
  };

  let loweredComponentCount = 0;

  for (const comp of elaboration.components) {
    if (comp.pins.length < 2) continue;
    const netP = comp.connections[comp.pins[0]!];
    const netN = comp.connections[comp.pins[1]!];
    if (!netP || !netN) continue;

    const k = comp.kind.toLowerCase();
    let branchKind: "R" | "C" | "L" | null = null;
    if (k.includes("resistor")) branchKind = "R";
    else if (k.includes("capacitor")) branchKind = "C";
    else if (k.includes("inductor")) branchKind = "L";

    const val = comp.physicalValue?.nominal;
    if (!branchKind || val === undefined || !Number.isFinite(val)) continue;

    const vP = nodeVarExpr.get(netP) ?? zeroExpr;
    const vN = nodeVarExpr.get(netN) ?? zeroExpr;
    const vDiff = arena.addBinaryExpr(BinOp.Sub, vP, vN);
    const id = sanitizeIdent(comp.refDes);

    const iNameId = interner.intern(`i_${id}`);
    arena.addVariable(iNameId, VarType.Real, Variability.Continuous, Causality.Local, 0.0, 0);
    const iExpr = arena.addExpression(ExprKind.Name, iNameId);

    const pNameId = interner.intern(`${branchKind}_${id}`);
    arena.addVariable(pNameId, VarType.Real, Variability.Parameter, Causality.Local, val, 0);
    const pExpr = arena.addExpression(ExprKind.Name, pNameId);

    if (branchKind === "R") {
      arena.addEquation(EqKind.Simple, vDiff, arena.addBinaryExpr(BinOp.Mul, pExpr, iExpr));
    } else if (branchKind === "C") {
      const vcNameId = interner.intern(`v_C_${id}`);
      arena.addVariable(vcNameId, VarType.Real, Variability.Continuous, Causality.Local, 0.0, 0);
      const vcExpr = arena.addExpression(ExprKind.Name, vcNameId);
      arena.addEquation(EqKind.Simple, vcExpr, vDiff);
      arena.addEquation(
        EqKind.Simple,
        iExpr,
        arena.addBinaryExpr(BinOp.Mul, pExpr, arena.addCallExpr("der", [vcExpr])),
      );
    } else {
      arena.addEquation(EqKind.Simple, vDiff, arena.addBinaryExpr(BinOp.Mul, pExpr, arena.addCallExpr("der", [iExpr])));
    }

    addKcl(netP, iExpr);
    addKcl(netN, arena.addBinaryExpr(BinOp.Sub, zeroExpr, iExpr));
    loweredComponentCount++;
  }

  for (const [net, terms] of kclTerms) {
    if (net === groundNet || terms.length === 0) continue;
    let sum = terms[0]!;
    for (let i = 1; i < terms.length; i++) {
      sum = arena.addBinaryExpr(BinOp.Add, sum, terms[i]!);
    }
    arena.addEquation(EqKind.Simple, sum, zeroExpr);
  }

  return {
    arena,
    interner,
    elaboration,
    groundNet,
    nodeCount: netNames.length,
    loweredComponentCount,
  };
}

/** Canonical camelCase alias discovered by the polyglot DAE/simulation dispatcher. */
export const lowerZenerToDae = lowerZenerToDAE;
