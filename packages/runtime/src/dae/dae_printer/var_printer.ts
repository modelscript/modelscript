// SPDX-License-Identifier: AGPL-3.0-or-later

import { ExprKind, Variability, VarType } from "../wasm_dae.js";
import { getNumericValue, isNumericLiteral, printExprToString } from "./expr_helpers.js";
import { printExpr } from "./expr_printer.js";
import { indent, type PrinterState } from "./types.js";

/**
 * Formats and prints a single variable or parameter declaration at index `idx`,
 * including prefixes, type, array dimensions, attributes, binding expression, and annotations.
 */
export function printVar(state: PrinterState, idx: number): void {
  const a = state.arena;
  state.out.write(indent(state));

  if (a.isVarProtected(idx)) state.out.write("protected ");

  const rawCustomType = a.getVarCustomType(idx);
  const customType = rawCustomType && rawCustomType.startsWith(".") ? rawCustomType.slice(1) : rawCustomType;

  const type = a.getVarType(idx);
  const variability = a.getVarVariability(idx);
  const isFinal = a.isVarFinal(idx);
  if (isFinal) state.out.write("final ");

  if (variability === Variability.Discrete) state.out.write("discrete ");
  else if (variability === Variability.Parameter) state.out.write("parameter ");
  else if (variability === Variability.Constant) state.out.write("constant ");

  const causality = a.getVarCausality(idx);
  const rawVarName = a.getVarName(idx);
  const isStateOutput = Boolean(
    state.insideState && (a.extensionMetadata?.outputVars as Set<string> | undefined)?.has(rawVarName),
  );
  if (causality === 1) state.out.write("input ");
  else if (causality === 2 || isStateOutput) state.out.write("output ");
  if (
    customType &&
    ((type !== VarType.Integer &&
      type !== VarType.Boolean &&
      type !== VarType.String &&
      type !== VarType.Enumeration &&
      type !== VarType.Clock) ||
      Boolean(a.getFunction(`${customType}.constructor`) || a.getFunction(`${customType}.destructor`)))
  ) {
    state.out.write(customType);
  } else if (type === VarType.Real) state.out.write(customType ?? "Real");
  else if (type === VarType.Integer) state.out.write("Integer");
  else if (type === VarType.Boolean) state.out.write("Boolean");
  else if (type === VarType.String) state.out.write("String");
  else if (type === VarType.Clock) state.out.write("Clock");
  else if (type === VarType.Enumeration) {
    const lits = a.getVarEnumerationLiterals(idx);
    if (lits) {
      state.out.write("enumeration(" + lits.map((l: { stringValue: string }) => l.stringValue).join(", ") + ")");
    } else {
      state.out.write("enumeration()");
    }
  }

  const shape = a.getVarShape(idx);
  const shapeExprs = a.getVarShapeExprs(idx);
  if (shapeExprs && shapeExprs.length > 0) {
    state.out.write("[");
    const maxDimCount = Math.max(shapeExprs.length, shape.length);
    for (let i = 0; i < maxDimCount; i++) {
      if (i > 0) state.out.write(", ");
      if (i < shapeExprs.length && shapeExprs[i] !== undefined) {
        printExpr(state, shapeExprs[i]!);
      } else if (i < shape.length) {
        state.out.write(shape[i]! <= 0 ? ":" : String(shape[i]!));
      }
    }
    state.out.write("]");
  } else if (shape.length > 0) {
    const shapeStr = shape.map((s) => (s <= 0 ? ":" : String(s))).join(", ");
    state.out.write("[" + shapeStr + "]");
  }

  let varName = rawVarName;
  if (varName.startsWith("\0")) {
    const parts = varName.split("\0");
    if (parts.length >= 3) {
      if (shape.length === 0) state.out.write(parts[1] ?? "");
      varName = parts[2] ?? "";
    }
  }
  state.out.write(" " + varName);

  const expr = a.getExplicitVarExpression(idx);
  const hasRawBindingExpr = expr != null && typeof expr === "number" && expr >= 0;
  const emittedBindingEqVars = a.extensionMetadata?.["emittedBindingEqVars"] as Set<number> | undefined;
  const hasBindingExpr = hasRawBindingExpr && !emittedBindingEqVars?.has(idx);

  const attrs = a.getVarAttrExprIds(idx);
  if (attrs && attrs.size > 0) {
    const ORDER: string[] = [
      "quantity",
      "unit",
      "displayUnit",
      "min",
      "max",
      "start",
      "fixed",
      "nominal",
      "stateSelect",
    ];
    const isStartSameAsBinding = (startId: number | undefined, bindId: number): boolean => {
      if (startId === undefined) return false;
      if (startId === bindId) return true;
      if (isNumericLiteral(a, startId) && isNumericLiteral(a, bindId)) {
        return getNumericValue(a, startId) === getNumericValue(a, bindId);
      }
      if (printExprToString(state, startId, printExpr) === printExprToString(state, bindId, printExpr)) {
        return true;
      }
      if (a.getExprKind(bindId) === ExprKind.Name && !a.extensionMetadata?.["isOldFrontend"]) {
        const bVarName = a.interner.resolve(a.getExprData1(bindId));
        if (bVarName) {
          const vIdx = a.getVarIdxByName(bVarName);
          if (vIdx >= 0) {
            const vExpr = a.getVarExpression(vIdx);
            if (vExpr !== undefined && isStartSameAsBinding(startId, vExpr)) {
              return true;
            }
          }
        }
      }
      return false;
    };
    const sortedKeys = [...attrs.keys()].filter(
      (k) =>
        k !== "unbounded" &&
        !(type === VarType.String && k === "fixed") &&
        !(
          a.classKind === "function" &&
          shape.length > 0 &&
          (k === "min" || k === "max") &&
          (a.getExprKind(attrs.get(k)!) === ExprKind.ArrayCtor ||
            printExprToString(state, attrs.get(k)!, printExpr).startsWith("{"))
        ) &&
        !(
          k === "start" &&
          hasRawBindingExpr &&
          !attrs.has("fixed") &&
          !(
            isNumericLiteral(a, attrs.get("start")!) &&
            (isNumericLiteral(a, expr) ||
              (Boolean(a.extensionMetadata?.["isOldFrontend"]) && attrs.get("start") !== a.getVarExpression(idx))) &&
            (!isStartSameAsBinding(attrs.get("start"), expr) ||
              (((Boolean(a.extensionMetadata?.["isOldFrontend"]) && a.isVarProtected(idx) && attrs.has("nominal")) ||
                (isFinal && variability === Variability.Continuous)) &&
                attrs.get("start") !== expr))
          )
        ),
    );
    const isRecordCtor =
      a.classKind === "function" && Boolean(a.description?.startsWith("Automatically generated record constructor"));
    if (!isRecordCtor) {
      sortedKeys.sort((ka, kb) => {
        const ai = ORDER.indexOf(ka);
        const bi = ORDER.indexOf(kb);
        if (ai >= 0 && bi >= 0) return ai - bi;
        if (ai >= 0) return -1;
        if (bi >= 0) return 1;
        return ka.localeCompare(kb);
      });
    }
    if (sortedKeys.length > 0) {
      state.out.write("(");
      let first = true;
      for (const key of sortedKeys) {
        if (!first) state.out.write(", ");
        first = false;
        state.out.write(key + " = ");
        const exprId = attrs.get(key);
        if (exprId !== undefined) {
          if (key === "stateSelect") {
            const k = a.getExprKind(exprId);
            if (k === ExprKind.RealLiteral || k === ExprKind.IntLiteral) {
              const val = k === ExprKind.RealLiteral ? a.getExprRealValue(exprId) : a.getExprData1(exprId);
              const ssLiterals = ["never", "avoid", "default", "prefer", "always"];
              const roundVal = Math.round(val);
              if (roundVal >= 1 && roundVal <= 5) {
                state.out.write(`StateSelect.${ssLiterals[roundVal - 1]}`);
                continue;
              }
            }
          }
          printExpr(state, exprId);
        }
      }
      state.out.write(")");
    }
  }

  if (hasBindingExpr) {
    state.out.write(" = ");
    printExpr(state, expr as number);
  }

  const desc = a.getVarDescription(idx);
  if (desc) state.out.write(' "' + desc + '"');

  const cad = a.getVarCadAnnotation(idx);
  if (cad) state.out.write(" annotation" + cad);

  state.out.write(";\n");
}
