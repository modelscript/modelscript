// SPDX-License-Identifier: AGPL-3.0-or-later

import { BinOp, DAEBuilder, ExprKind, UnaryOp } from "@modelscript/runtime";
import { binaryOpToC, escapeCString, formatCDouble, mapFunctionName, sanitizeIdentifier } from "../transpiler-utils.js";

// Track compiler buffers (e.g. ring buffers for delay() or spatial distribution)
let delayBufferCounter = 0;
let spatialDistCounter = 0;

/** Reset expression-level buffer counters at the start of model.c generation. */
export function resetExprCounters(): void {
  delayBufferCounter = 0;
  spatialDistCounter = 0;
}

/** Convert a variable name to a valid C identifier representing the state reference. */
export function varToC(name: string): string {
  if (name === "time") return "time";
  return sanitizeIdentifier(name);
}

/** Recursively convert an expression ID to a C string representation. */
export function exprToC(dae: DAEBuilder, id: number): string {
  if (id < 0) return "0.0 /* null */";
  switch (dae.getExprKind(id)) {
    case ExprKind.RealLiteral:
      return formatCDouble(dae.getExprRealValue(id));
    case ExprKind.IntLiteral:
      return `${dae.getExprData1(id)}`;
    case ExprKind.BoolLiteral:
      return dae.getExprData1(id) !== 0 ? "1" : "0";
    case ExprKind.StringLiteral:
      return `"${escapeCString(dae.interner.resolve(dae.getExprData1(id)))}"`;
    case ExprKind.Name:
      return varToC(dae.interner.resolve(dae.getExprData1(id)));
    case ExprKind.Unary: {
      const uop = dae.getExprData1(id) as UnaryOp;
      const op = uop === UnaryOp.Not ? "!" : "-";
      return `(${op}${exprToC(dae, dae.getExprLeft(id))})`;
    }
    case ExprKind.Negate:
      return `(-${exprToC(dae, dae.getExprLeft(id))})`;
    case ExprKind.Der: {
      const op = dae.getExprData1(id);
      const name = dae.interner.resolve(dae.getExprData1(op));
      return varToC(`der(${name})`);
    }
    case ExprKind.Pre: {
      const op = dae.getExprData1(id);
      return exprToC(dae, op);
    }
    case ExprKind.Binary: {
      const op = dae.getExprData1(id) as BinOp;
      const lhs = exprToC(dae, dae.getExprLeft(id));
      const rhs = exprToC(dae, dae.getExprRight(id));
      const opStr = binaryOpToC(op);
      if (opStr === "pow") return `pow(${lhs}, ${rhs})`;
      return `(${lhs} ${opStr} ${rhs})`;
    }
    case ExprKind.Call: {
      const fname = dae.interner.resolve(dae.getExprData1(id));
      const argCount = dae.getExprRight(id);
      if (fname === "delay" && argCount >= 2) {
        // delay(expr, delayTime) -> delay_lookup(&inst->delayBuf[k], inst->time - delayTime, expr)
        const delayVal = exprToC(dae, dae.getExprLeft(id));
        const delayTime = exprToC(dae, dae.getExprLeft(id + 1));
        const bufIdx = delayBufferCounter++;
        return `delay_lookup(&inst->delayBuf[${bufIdx}], inst->time - (${delayTime}), ${delayVal})`;
      }
      if (fname === "pre" && argCount === 1) {
        return exprToC(dae, dae.getExprLeft(id));
      }
      if (fname === "/*Real*/" && argCount === 1) {
        return `((double)(${exprToC(dae, dae.getExprLeft(id))}))`;
      }
      if (fname === "/*Integer*/" && argCount === 1) {
        return `((int)(${exprToC(dae, dae.getExprLeft(id))}))`;
      }
      if (fname === "spatialDistribution" && argCount >= 5) {
        const outVal = exprToC(dae, dae.getExprLeft(id));
        const inVal = exprToC(dae, dae.getExprLeft(id + 1));
        const x = exprToC(dae, dae.getExprLeft(id + 2));
        const velocity = exprToC(dae, dae.getExprLeft(id + 4));
        const bufIdx = spatialDistCounter++;
        return `spatial_distribution_lookup(${bufIdx}, ${x}, ${velocity}, ${inVal}, ${outVal})`;
      }
      const args: string[] = [];
      for (let i = 0; i < argCount; i++) {
        args.push(exprToC(dae, dae.getExprLeft(id + i)));
      }
      return `${mapFunctionName(fname)}(${args.join(", ")})`;
    }
    case ExprKind.IfElse: {
      const cond = exprToC(dae, dae.getExprData1(id));
      const then = exprToC(dae, dae.getExprLeft(id));
      const els = exprToC(dae, dae.getExprRight(id));
      return `(${cond} ? ${then} : ${els})`;
    }
    default:
      return "0.0 /* unknown */";
  }
}

export function conditionToZeroCrossingC(dae: DAEBuilder, id: number): string {
  if (id < 0) return "0.0";
  if (dae.getExprKind(id) === ExprKind.Binary) {
    const op = dae.getExprData1(id) as BinOp;
    if (op === BinOp.Lt || op === BinOp.Lte || op === BinOp.Gt || op === BinOp.Gte) {
      const lhs = exprToC(dae, dae.getExprLeft(id));
      const rhs = exprToC(dae, dae.getExprRight(id));
      return `(${lhs}) - (${rhs})`;
    }
  }
  return `(${exprToC(dae, id)} ? 1.0 : -1.0)`;
}

export function extractTimeEventThresholdC(dae: DAEBuilder, id: number): string | null {
  if (id < 0) return null;
  if (dae.getExprKind(id) === ExprKind.Binary) {
    const op = dae.getExprData1(id) as BinOp;
    const lhs = dae.getExprLeft(id);
    const rhs = dae.getExprRight(id);
    if (op === BinOp.Gte || op === BinOp.Gt) {
      if (dae.getExprKind(lhs) === ExprKind.Name && dae.interner.resolve(dae.getExprData1(lhs)) === "time") {
        return exprToC(dae, rhs);
      }
    }
    if (op === BinOp.Lte || op === BinOp.Lt) {
      if (dae.getExprKind(rhs) === ExprKind.Name && dae.interner.resolve(dae.getExprData1(rhs)) === "time") {
        return exprToC(dae, lhs);
      }
    }
  }
  return null;
}

export function extractAssignmentTarget(dae: DAEBuilder, id: number): string | null {
  if (id >= 0 && dae.getExprKind(id) === ExprKind.Name) {
    return dae.interner.resolve(dae.getExprData1(id));
  }
  return null;
}

export function extractDerName(dae: DAEBuilder, exprId: number): string | null {
  if (exprId >= 0 && dae.getExprKind(exprId) === ExprKind.Der) {
    const operand = dae.getExprData1(exprId);
    if (operand >= 0 && dae.getExprKind(operand) === ExprKind.Name) {
      return dae.interner.resolve(dae.getExprData1(operand));
    }
  }
  if (exprId >= 0 && dae.getExprKind(exprId) === ExprKind.Name) {
    const name = dae.interner.resolve(dae.getExprData1(exprId));
    if (name.startsWith("der(") && name.endsWith(")")) {
      return name.substring(4, name.length - 1);
    }
  }
  return null;
}

/** Recursively collect all variable names referenced in an expression. */
export function collectReferencedNames(dae: DAEBuilder, id: number, names: Set<string>): void {
  if (id < 0) return;
  switch (dae.getExprKind(id)) {
    case ExprKind.Name: {
      const name = dae.interner.resolve(dae.getExprData1(id));
      if (name.startsWith("der(") && name.endsWith(")")) {
        names.add(name.substring(4, name.length - 1));
      } else {
        names.add(name);
      }
      break;
    }
    case ExprKind.Binary:
      collectReferencedNames(dae, dae.getExprLeft(id), names);
      collectReferencedNames(dae, dae.getExprRight(id), names);
      break;
    case ExprKind.Unary:
    case ExprKind.Negate:
      collectReferencedNames(dae, dae.getExprLeft(id), names);
      break;
    case ExprKind.Der:
    case ExprKind.Pre:
      collectReferencedNames(dae, dae.getExprData1(id), names);
      break;
    case ExprKind.Subscript: {
      collectReferencedNames(dae, dae.getExprData1(id), names);
      const scount = dae.getExprRight(id);
      for (let i = 0; i < scount; i++) {
        collectReferencedNames(dae, dae.getExprLeft(id + i), names);
      }
      break;
    }
    case ExprKind.ArrayCtor: {
      const count = dae.getExprData1(id);
      for (let i = 0; i < count; i++) {
        collectReferencedNames(dae, dae.getExprLeft(id + i), names);
      }
      break;
    }
    case ExprKind.IfElse:
      collectReferencedNames(dae, dae.getExprData1(id), names);
      collectReferencedNames(dae, dae.getExprLeft(id), names);
      collectReferencedNames(dae, dae.getExprRight(id), names);
      break;
    case ExprKind.Call: {
      const argCount = dae.getExprRight(id);
      for (let i = 0; i < argCount; i++) {
        collectReferencedNames(dae, dae.getExprLeft(id + i), names);
      }
      break;
    }
  }
}
