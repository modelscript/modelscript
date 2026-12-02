// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Direct Linear-Memory DAE Arena Lowering for CAN / CAN-FD Signal Databases.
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
import { computeCanBusUtilization, type DbcLintOptions } from "../lints/dbc-linter.js";
import type { DbcDocument } from "../types.js";

export interface DbcDaeOptions extends DbcLintOptions {
  builder?: DAEBuilder | undefined;
  modelName?: string | undefined;
}

function sanitizeIdent(raw: string): string {
  const cleaned = raw.replace(/[^a-zA-Z0-9_]/g, "_");
  return /^[0-9]/.test(cleaned) ? `_${cleaned}` : cleaned;
}

/**
 * Lowers a `DbcDocument` directly into a linear-memory `DAEBuilder` arena:
 * - `can_bus_utilization_pct` parameter/output
 * - `<msg>_<sig>_raw` raw integer/real bus signals
 * - `<msg>_<sig>` scaled physical signals with `EqKind.Simple` equations:
 *   `<msg>_<sig> = <msg>_<sig>_raw * factor + offset`
 */
export function lowerDbcToDae(doc: DbcDocument, options?: DbcDaeOptions): DAEBuilder {
  const baseName = doc.filename ? doc.filename.replace(/\.[^.]+$/, "") : "CanNetwork";
  const modelName = sanitizeIdent(options?.modelName ?? baseName);
  const dae = options?.builder ?? new DAEBuilder(new StringInterner(), modelName);

  const bus = computeCanBusUtilization(doc, options);
  const declaredVars = new Set<string>();

  dae.addVariable("can_bus_utilization_pct", VarType.Real, Variability.Parameter, Causality.Output, bus.utilizationPct);
  declaredVars.add("can_bus_utilization_pct");

  for (const msg of doc.messages) {
    const safeMsg = sanitizeIdent(msg.name);
    for (const sig of msg.signals) {
      const safeSig = sanitizeIdent(sig.name);
      const physName = `${safeMsg}_${safeSig}`;
      const rawName = `${physName}_raw`;

      if (declaredVars.has(physName)) continue;
      declaredVars.add(physName);

      const initialPhys = sig.offset;
      dae.addVariable(rawName, VarType.Real, Variability.Continuous, Causality.Input, 0.0);
      dae.addVariable(physName, VarType.Real, Variability.Continuous, Causality.Output, initialPhys);

      if (sig.unit) {
        const varIdx = dae.lookupVariable(physName);
        if (varIdx >= 0) {
          dae.setVarAttr(varIdx, "unit", dae.addStringLiteral(sig.unit));
        }
      }

      const lhsExpr = dae.addNameExpr(physName);
      const rawExpr = dae.addNameExpr(rawName);
      const factorLit = dae.addRealLiteral(sig.factor);
      const offsetLit = dae.addRealLiteral(sig.offset);
      const mulExpr = dae.addBinaryExpr(BinOp.Mul, rawExpr, factorLit);
      const rhsExpr = dae.addBinaryExpr(BinOp.Add, mulExpr, offsetLit);
      dae.addEquation(EqKind.Simple, lhsExpr, rhsExpr);
      void ExprKind;
    }
  }

  return dae;
}
