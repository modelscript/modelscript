// SPDX-License-Identifier: AGPL-3.0-or-later

import { BinOp, Causality, type DAEBuilder, ExprKind, UnaryOp } from "../wasm_dae.js";
import { printBinaryExpr } from "./binary_expr_printer.js";
import { isNegatedLiteral, isNumericLiteral, normalizeOmcFunctionName, printOmcRealValue } from "./expr_helpers.js";
import { LOW_PREC_OPS, type PrinterState, unaryOpStr } from "./types.js";

function startsWithMinusOperand(a: DAEBuilder, operand: number): boolean {
  if (operand < 0) return false;
  const k = a.getExprKind(operand);
  return (
    k === ExprKind.Negate ||
    (k === ExprKind.Unary && a.getExprData1(operand) === UnaryOp.Negate) ||
    (k === ExprKind.IntLiteral && a.getExprData1(operand) < 0) ||
    (k === ExprKind.RealLiteral && a.getExprRealValue(operand) < 0)
  );
}

function getArrayCtorElem(a: DAEBuilder, ctorId: number, idx: number): number {
  if (idx === 0) return a.getExprLeft(ctorId);
  const redirect = a.getExprRight(ctorId);
  const baseId = redirect >= 0 ? redirect : ctorId;
  return a.getExprLeft(baseId + idx);
}

function collectRectArrayLeaves(a: DAEBuilder, nodeId: number, depth = 0): { dims: number[]; leaves: number[] } | null {
  if (nodeId < 0 || depth > 8) return null;
  if (a.getExprKind(nodeId) !== ExprKind.ArrayCtor) {
    return { dims: [], leaves: [nodeId] };
  }
  const count = a.getExprData1(nodeId);
  if (count <= 0) return null;
  let subDims: number[] | null = null;
  const leaves: number[] = [];
  for (let i = 0; i < count; i++) {
    const sub = collectRectArrayLeaves(a, getArrayCtorElem(a, nodeId, i), depth + 1);
    if (!sub) return null;
    if (subDims === null) {
      subDims = sub.dims;
    } else if (sub.dims.length !== subDims.length || !sub.dims.every((d, k) => d === subDims![k])) {
      return null;
    }
    for (const leaf of sub.leaves) {
      leaves.push(leaf);
    }
  }
  return { dims: [count, ...(subDims ?? [])], leaves };
}

function parseIndexedLeaf(
  a: DAEBuilder,
  leafId: number,
  expectedRank: number,
): { base: string; indices: number[] } | null {
  if (leafId < 0) return null;
  const kind = a.getExprKind(leafId);
  if (kind === ExprKind.Name) {
    const raw = a.interner.resolve(a.getExprData1(leafId));
    if (!raw) return null;
    const match = /^(.*)\[([0-9]+(?:,[0-9]+)*)\]$/.exec(raw);
    if (!match) return null;
    const indices = match[2]!.split(",").map(Number);
    if (indices.length !== expectedRank) return null;
    return { base: match[1]!, indices };
  }
  if (kind === ExprKind.Subscript) {
    const baseExprId = a.getExprData1(leafId);
    if (baseExprId < 0 || a.getExprKind(baseExprId) !== ExprKind.Name) return null;
    const base = a.interner.resolve(a.getExprData1(baseExprId));
    if (!base || base.includes("[")) return null;
    const scount = a.getExprRight(leafId);
    if (scount !== expectedRank) return null;
    const indices: number[] = [];
    for (let i = 0; i < scount; i++) {
      const idxExprId = a.getExprLeft(leafId + i);
      if (idxExprId < 0 || a.getExprKind(idxExprId) !== ExprKind.IntLiteral) return null;
      indices.push(a.getExprData1(idxExprId));
    }
    return { base, indices };
  }
  return null;
}

type ArrayLeafWrapper = "none" | "real" | "der";

function tryCollapseIndexedArrayCtor(
  a: DAEBuilder,
  id: number,
): { base: string; dims: number[]; wrapper: ArrayLeafWrapper } | null {
  const rect = collectRectArrayLeaves(a, id);
  if (!rect || rect.dims.length === 0) return null;
  const { dims, leaves } = rect;
  const rank = dims.length;
  let base: string | null = null;
  let wrapper: ArrayLeafWrapper | null = null;
  const expected = new Array<number>(rank);

  for (let flatIdx = 0; flatIdx < leaves.length; flatIdx++) {
    let leafId = leaves[flatIdx]!;
    let leafWrapper: ArrayLeafWrapper = "none";
    if (
      leafId >= 0 &&
      a.getExprKind(leafId) === ExprKind.Call &&
      a.getExprRight(leafId) === 1 &&
      a.interner.resolve(a.getExprData1(leafId)) === "/*Real*/"
    ) {
      leafWrapper = "real";
      leafId = a.getExprLeft(leafId);
    } else if (leafId >= 0 && a.getExprKind(leafId) === ExprKind.Der) {
      leafWrapper = "der";
      leafId = a.getExprData1(leafId);
    }
    if (wrapper === null) {
      wrapper = leafWrapper;
    } else if (wrapper !== leafWrapper) {
      return null;
    }

    const parsed = parseIndexedLeaf(a, leafId, rank);
    if (!parsed) return null;
    if (base === null) {
      base = parsed.base;
    } else if (parsed.base !== base) {
      return null;
    }

    let rem = flatIdx;
    for (let r = rank - 1; r >= 0; r--) {
      expected[r] = (rem % dims[r]!) + 1;
      rem = Math.floor(rem / dims[r]!);
    }
    for (let r = 0; r < rank; r++) {
      if (parsed.indices[r] !== expected[r]) return null;
    }
  }
  if (base && rank === 1) {
    const firstStreamIdx = a.getVarIdxByName(`${base}[1]`);
    if (firstStreamIdx >= 0 && a.getVarFlowPrefix(firstStreamIdx) === "stream") {
      return null;
    }
  }

  if (!base) return null;
  const vIdx = a.getVarIdxByName(base);
  const shape = vIdx >= 0 ? a.getVarShape(vIdx) : undefined;
  let fullMatch = false;
  if (shape && shape.length > 0) {
    fullMatch = shape.length === dims.length && shape.every((d, k) => d === dims[k]);
  } else if (a.hasArrayElements(base)) {
    const elemIds = a.getArrayElementIndices(base);
    fullMatch = elemIds.length === leaves.length && !(dims.length === 1 && a.getVarIdxByName(`${base}[1,1]`) >= 0);
  }
  if (!fullMatch) return null;
  return { base, dims, wrapper: wrapper ?? "none" };
}

/**
 * Formats an expression node from the active arena and writes it to the output stream.
 */
export function printExpr(state: PrinterState, id: number): void {
  const isDirectDivLhs = state.insideDivLhs;
  state.insideDivLhs = false;
  if (id < 0) {
    state.out.write("?");
    return;
  }
  const a = state.arena;
  switch (a.getExprKind(id)) {
    case ExprKind.Name: {
      const rawName = a.interner.resolve(a.getExprData1(id));
      if (rawName?.startsWith("\0loop\0")) {
        state.out.write(rawName.substring(6));
      } else {
        state.out.write(rawName ?? "");
      }
      break;
    }

    case ExprKind.IntLiteral:
      state.out.write(String(a.getExprData1(id)));
      break;

    case ExprKind.RealLiteral:
      printOmcRealValue(state.out, a.getExprRealValue(id));
      break;

    case ExprKind.BoolLiteral:
      state.out.write(a.getExprData1(id) !== 0 ? "true" : "false");
      break;

    case ExprKind.StringLiteral: {
      const raw = a.interner.resolve(a.getExprData1(id));
      const ind = "  ".repeat(state.depth + 1);
      const unescaped = (raw ?? "").replace(/\\(\\|"|'|\?|a|b|f|n|r|t|v)/g, (_, ch) => {
        switch (ch) {
          case "n":
            return "\n";
          case "t":
            return "\t";
          case "r":
            return "\r";
          case "\\":
            return "\\";
          case '"':
            return '"';
          default:
            return "\\" + ch;
        }
      });
      const result = unescaped
        .replace(/\\/g, "\\\\")
        .replace(/"/g, '\\"')
        .replace(/\n/g, "\n" + ind);
      state.out.write('"' + result + '"');
      break;
    }

    case ExprKind.EnumLiteral: {
      const strVal = a.interner.resolve(a.getExprLeft(id));
      state.out.write(strVal ?? "");
      break;
    }

    case ExprKind.Binary:
      printBinaryExpr(state, id, isDirectDivLhs, printExpr);
      break;

    case ExprKind.Unary: {
      const uop = unaryOpStr[a.getExprData1(id) as UnaryOp] ?? "-";
      const sep = /[a-z]/i.test(uop) ? " " : "";
      state.out.write(uop + sep);
      const operand = a.getExprLeft(id);
      const isPow =
        operand >= 0 &&
        a.getExprKind(operand) === ExprKind.Binary &&
        (a.getExprData1(operand) === BinOp.Pow || a.getExprData1(operand) === BinOp.ElemPow);
      const isRel =
        a.getExprData1(id) === UnaryOp.Not &&
        operand >= 0 &&
        a.getExprKind(operand) === ExprKind.Binary &&
        (a.getExprData1(operand) === BinOp.Eq ||
          a.getExprData1(operand) === BinOp.Neq ||
          a.getExprData1(operand) === BinOp.Lt ||
          a.getExprData1(operand) === BinOp.Lte ||
          a.getExprData1(operand) === BinOp.Gt ||
          a.getExprData1(operand) === BinOp.Gte);
      const isNegStart = a.getExprData1(id) === UnaryOp.Negate && startsWithMinusOperand(a, operand);
      const needsP =
        operand >= 0 &&
        ((a.getExprKind(operand) === ExprKind.Binary && !isPow && !isRel) ||
          a.getExprKind(operand) === ExprKind.IfElse ||
          isNegStart);
      if (needsP) state.out.write("(");
      printExpr(state, operand);
      if (needsP) state.out.write(")");
      break;
    }

    case ExprKind.Negate: {
      state.out.write("-");
      const operand = a.getExprLeft(id);
      const isPow =
        operand >= 0 &&
        a.getExprKind(operand) === ExprKind.Binary &&
        (a.getExprData1(operand) === BinOp.Pow || a.getExprData1(operand) === BinOp.ElemPow);
      const needsP =
        operand >= 0 &&
        ((a.getExprKind(operand) === ExprKind.Binary && !isPow) ||
          a.getExprKind(operand) === ExprKind.IfElse ||
          startsWithMinusOperand(a, operand));
      if (needsP) state.out.write("(");
      printExpr(state, operand);
      if (needsP) state.out.write(")");
      break;
    }

    case ExprKind.Call: {
      const rawFname = a.interner.resolve(a.getExprData1(id));
      const fname = rawFname ? normalizeOmcFunctionName(state, rawFname) : rawFname;
      const argCount = a.getExprRight(id);
      if (fname === "/*Real*/" && argCount === 1) {
        const innerId = a.getExprLeft(id);
        if (innerId >= 0 && a.getExprKind(innerId) === ExprKind.Call) {
          const innerFname = a.interner.resolve(a.getExprData1(innerId));
          const lastDot = innerFname.lastIndexOf(".");
          const innerPkg = lastDot > 0 ? innerFname.slice(0, lastDot) : "";
          const isExtObjCall =
            innerFname.endsWith(".constructor") ||
            innerFname.endsWith(".destructor") ||
            (innerPkg.length > 0 &&
              (a.getFunction(`${innerPkg}.constructor`) !== undefined ||
                a.getFunction(`${innerPkg}.destructor`) !== undefined));
          if (isExtObjCall) {
            printExpr(state, innerId);
            break;
          }
        }
      }
      const targetFn: DAEBuilder | undefined =
        state.omcCompatibility && !state.isOldFrontend && rawFname
          ? (a.getFunction(rawFname) ?? (fname ? a.getFunction(fname) : undefined))
          : undefined;
      const fnInputIndices: number[] = [];
      if (targetFn) {
        for (let v = 0; v < targetFn.varCount; v++) {
          if (!targetFn.isVarRemoved(v) && targetFn.getVarCausality(v) === Causality.Input) {
            fnInputIndices.push(v);
          }
        }
      }
      const isZeroLengthArrayArg = (argExprId: number, argIdx: number): boolean => {
        if (!targetFn || argIdx >= fnInputIndices.length) return false;
        const inIdx = fnInputIndices[argIdx]!;
        const inShape = targetFn.getVarShape(inIdx);
        const inShapeExprs = targetFn.getVarShapeExprs(inIdx);
        if ((!inShape || inShape.length === 0) && (!inShapeExprs || inShapeExprs.length === 0)) return false;
        if (argExprId < 0 || a.getExprKind(argExprId) !== ExprKind.Name) return false;
        const argName = a.interner.resolve(a.getExprData1(argExprId));
        if (!argName || argName.startsWith("\0loop\0") || argName === "time") return false;
        const vIdx = a.getVarIdxByName(argName);
        if (vIdx >= 0) {
          return a.getVarShape(vIdx).includes(0);
        }
        if (a.hasArrayElements(argName)) return false;
        const recPrefix = argName + ".";
        for (let v = 0; v < a.varCount; v++) {
          if (!a.isVarRemoved(v) && a.getVarName(v).startsWith(recPrefix)) return false;
        }
        return true;
      };
      let printFname = fname;
      if (
        state.omcCompatibility &&
        !state.isOldFrontend &&
        a.classKind !== "function" &&
        printFname === "rem" &&
        argCount === 2
      ) {
        const arg0 = a.getExprLeft(id);
        const arg1 = a.getExprLeft(id + 1);
        const arg0Op =
          arg0 >= 0 && a.getExprKind(arg0) === ExprKind.Binary ? (a.getExprData1(arg0) as BinOp) : undefined;
        const arg0NeedsP =
          arg0 >= 0 &&
          (a.getExprKind(arg0) === ExprKind.IfElse ||
            a.getExprKind(arg0) === ExprKind.Range ||
            (a.getExprKind(arg0) === ExprKind.Unary && a.getExprData1(arg0) === UnaryOp.Not) ||
            (arg0Op !== undefined &&
              LOW_PREC_OPS.has(arg0Op) &&
              arg0Op !== BinOp.Add &&
              arg0Op !== BinOp.Sub &&
              arg0Op !== BinOp.ElemAdd &&
              arg0Op !== BinOp.ElemSub));
        if (arg0NeedsP) state.out.write("(");
        printExpr(state, arg0);
        if (arg0NeedsP) state.out.write(")");
        state.out.write(" - div(");
        printExpr(state, arg0);
        state.out.write(", ");
        printExpr(state, arg1);
        state.out.write(") * ");
        const arg1Op =
          arg1 >= 0 && a.getExprKind(arg1) === ExprKind.Binary ? (a.getExprData1(arg1) as BinOp) : undefined;
        const arg1NeedsP =
          arg1 >= 0 &&
          (a.getExprKind(arg1) === ExprKind.IfElse ||
            a.getExprKind(arg1) === ExprKind.Range ||
            startsWithMinusOperand(a, arg1) ||
            (a.getExprKind(arg1) === ExprKind.Unary && a.getExprData1(arg1) === UnaryOp.Not) ||
            (arg1Op !== undefined && (LOW_PREC_OPS.has(arg1Op) || arg1Op === BinOp.Div || arg1Op === BinOp.ElemDiv)));
        if (arg1NeedsP) state.out.write("(");
        printExpr(state, arg1);
        if (arg1NeedsP) state.out.write(")");
        break;
      }
      if (
        state.omcCompatibility &&
        !state.isOldFrontend &&
        a.classKind !== "function" &&
        printFname === "previous" &&
        argCount === 1
      ) {
        const arg0 = a.getExprLeft(id);
        let arrBase: string | null = null;
        let arrLen = 0;
        if (arg0 >= 0 && a.getExprKind(arg0) === ExprKind.Name) {
          const arrName = a.interner.resolve(a.getExprData1(arg0));
          if (arrName && !arrName.includes("[") && !arrName.startsWith("\0loop\0")) {
            const vIdx = a.getVarIdxByName(arrName);
            const shape = vIdx >= 0 ? a.getVarShape(vIdx) : undefined;
            let len = shape && shape.length === 1 && shape[0]! > 0 ? shape[0]! : 0;
            if (
              len === 0 &&
              a.hasArrayElements(arrName) &&
              a.getVarIdxByName(`${arrName}[1]`) >= 0 &&
              a.getVarIdxByName(`${arrName}[1,1]`) < 0
            ) {
              len = a.getArrayElementIndices(arrName).length;
            }
            if (len > 0) {
              arrBase = arrName;
              arrLen = len;
            }
          }
        } else if (arg0 >= 0 && a.getExprKind(arg0) === ExprKind.ArrayCtor) {
          const collapsed = tryCollapseIndexedArrayCtor(a, arg0);
          if (collapsed && collapsed.dims.length === 1 && collapsed.wrapper === "none" && collapsed.dims[0]! > 0) {
            arrBase = collapsed.base;
            arrLen = collapsed.dims[0]!;
          }
        }
        if (arrBase && arrLen > 0) {
          state.out.write(`array(previous(${arrBase}[$i0]) for $i0 in 1:${arrLen})`);
          break;
        }
      }
      if (
        state.omcCompatibility &&
        !state.isOldFrontend &&
        a.classKind !== "function" &&
        fname === "Complex.'constructor'.fromReal" &&
        argCount === 2
      ) {
        const arg0 = a.getExprLeft(id);
        const arg1 = a.getExprLeft(id + 1);
        const isLit = (e: number) => e >= 0 && (isNumericLiteral(a, e) || isNegatedLiteral(a, e));
        if (isLit(arg0) && isLit(arg1)) {
          const fromRealFn = a.getFunction(fname);
          if (fromRealFn) {
            let hasExplicitOutputBinding = false;
            for (let v = 0; v < fromRealFn.varCount; v++) {
              if (!fromRealFn.isVarRemoved(v) && fromRealFn.getVarCausality(v) === Causality.Output) {
                const exp = fromRealFn.getExplicitVarExpression(v);
                if (exp !== undefined && exp >= 0) {
                  hasExplicitOutputBinding = true;
                  break;
                }
              }
            }
            if (!hasExplicitOutputBinding) {
              printFname = "Complex";
            }
          }
        }
      }
      state.out.write(printFname + "(");
      const printCallArg = (argExprId: number, argIdx: number) => {
        if (
          state.omcCompatibility &&
          state.isOldFrontend &&
          argExprId >= 0 &&
          a.getExprKind(argExprId) === ExprKind.Name
        ) {
          const argName = a.interner.resolve(a.getExprData1(argExprId));
          if (argName) {
            for (const fn of a.functions.values()) {
              const fnKey = fn.name;
              if (fnKey.includes(".") && fnKey.endsWith(`$${argName}`)) {
                const baseType = fnKey.slice(0, -(argName.length + 1));
                state.out.write(`/*.${baseType}*/(${argName})`);
                return;
              }
            }
          }
        }
        if (isZeroLengthArrayArg(argExprId, argIdx)) {
          state.out.write("{}");
          return;
        }
        if (
          state.omcCompatibility &&
          !state.isOldFrontend &&
          printFname === "reinit" &&
          argIdx === 1 &&
          argExprId >= 0 &&
          a.getExprKind(argExprId) === ExprKind.IntLiteral
        ) {
          printOmcRealValue(state.out, a.getExprData1(argExprId));
          return;
        }
        printExpr(state, argExprId);
      };
      if (argCount > 0) printCallArg(a.getExprLeft(id), 0);
      for (let i = 1; i < argCount; i++) {
        state.out.write(", ");
        printCallArg(a.getExprLeft(id + i), i);
      }
      state.out.write(")");
      break;
    }

    case ExprKind.Der:
      state.out.write("der(");
      printExpr(state, a.getExprData1(id));
      state.out.write(")");
      break;

    case ExprKind.Pre:
      state.out.write("pre(");
      printExpr(state, a.getExprData1(id));
      state.out.write(")");
      break;

    case ExprKind.AtBoundary: {
      const vId = a.getExprData1(id);
      const bIdx = a.getExprLeft(id);
      const fn = bIdx === 0 ? "atStart" : bIdx === 1 ? "atEnd" : `atPoint_${bIdx}`;
      state.out.write(`${fn}(${a.getVarName(vId)})`);
      break;
    }

    case ExprKind.Delay:
      state.out.write("delay(");
      printExpr(state, a.getExprLeft(id));
      state.out.write(", ");
      printExpr(state, a.getExprRight(id));
      state.out.write(")");
      break;

    case ExprKind.IfElse:
      state.out.write("if ");
      printExpr(state, a.getExprData1(id));
      state.out.write(" then ");
      printExpr(state, a.getExprLeft(id));
      state.out.write(" else ");
      printExpr(state, a.getExprRight(id));
      break;

    case ExprKind.Range: {
      const startId = a.getExprData1(id);
      const stepId = a.getExprLeft(id);
      const stopId = a.getExprRight(id);
      const printRangePart = (partId: number) => {
        const k = partId >= 0 ? a.getExprKind(partId) : -1;
        const isNeg =
          k === ExprKind.Negate || (k === ExprKind.Unary && (a.getExprData1(partId) as UnaryOp) === UnaryOp.Negate);
        if (isNeg) state.out.write("(");
        printExpr(state, partId);
        if (isNeg) state.out.write(")");
      };
      printRangePart(startId);
      state.out.write(":");
      if (stepId >= 0) {
        printRangePart(stepId);
        state.out.write(":");
      }
      printRangePart(stopId);
      break;
    }

    case ExprKind.ArrayCtor: {
      if (state.omcCompatibility && !state.isOldFrontend && a.classKind !== "function") {
        const collapsed = tryCollapseIndexedArrayCtor(a, id);
        if (collapsed) {
          if (collapsed.wrapper === "real") {
            state.out.write(`/*Real[${collapsed.dims.join(", ")}]*/(${collapsed.base})`);
          } else if (collapsed.wrapper === "der") {
            state.out.write(`der(${collapsed.base})`);
          } else {
            state.out.write(collapsed.base);
          }
          break;
        }
      }
      const count = a.getExprData1(id);
      const redirect = a.getExprRight(id);
      const baseId = redirect >= 0 ? redirect : id;
      state.out.write("{");
      if (count > 0) printExpr(state, a.getExprLeft(id));
      for (let i = 1; i < count; i++) {
        state.out.write(", ");
        printExpr(state, a.getExprLeft(baseId + i));
      }
      state.out.write("}");
      break;
    }

    case ExprKind.Subscript: {
      const baseId = a.getExprData1(id);
      printExpr(state, baseId);
      const scount = a.getExprRight(id);
      const sep = baseId >= 0 && a.getExprKind(baseId) === ExprKind.Call ? ", " : ",";
      state.out.write("[");
      if (scount > 0) printExpr(state, a.getExprLeft(id));
      for (let i = 1; i < scount; i++) {
        state.out.write(sep);
        printExpr(state, a.getExprLeft(id + i));
      }
      state.out.write("]");
      break;
    }

    case ExprKind.Tuple: {
      const tcount = a.getExprData1(id);
      state.out.write("(");
      if (tcount > 0) printExpr(state, a.getExprLeft(id));
      for (let i = 1; i < tcount; i++) {
        state.out.write(", ");
        printExpr(state, a.getExprLeft(id + i));
      }
      state.out.write(")");
      break;
    }

    case ExprKind.Colon:
      state.out.write(":");
      break;

    case ExprKind.Comprehension: {
      const cfn = a.interner.resolve(a.getExprData1(id));
      const bodyId = a.getExprLeft(id);
      const iterCount = a.getExprRight(id);
      state.out.write(cfn + "(");
      printExpr(state, bodyId);
      if (iterCount > 0) {
        state.out.write(" for ");
        for (let i = 0; i < iterCount; i++) {
          if (i > 0) state.out.write(", ");
          const iterNodeId = id + 1 + i;
          const iterVarName = a.interner.resolve(a.getExprData1(iterNodeId));
          const rangeExprId = a.getExprLeft(iterNodeId);
          state.out.write(iterVarName);
          if (rangeExprId >= 0) {
            state.out.write(" in ");
            printExpr(state, rangeExprId);
          }
        }
      }
      state.out.write(")");
      break;
    }

    case ExprKind.PartialFunc: {
      const rawPfn = a.interner.resolve(a.getExprData1(id));
      const pfn = rawPfn ? normalizeOmcFunctionName(state, rawPfn) : rawPfn;
      const pcount = a.getExprRight(id);
      state.out.write("function " + pfn + "(");
      for (let i = 0; i < pcount; i++) {
        if (i > 0) state.out.write(", ");
        state.out.write("#(");
        printExpr(state, a.getExprLeft(id + i));
        state.out.write(")");
      }
      state.out.write(")");
      break;
    }

    case ExprKind.Object: {
      const fieldCount = a.getExprData1(id);
      state.out.write("{");
      if (fieldCount > 0) {
        const firstName = a.interner.resolve(a.getExprRight(id));
        state.out.write(firstName + " = ");
        printExpr(state, a.getExprLeft(id));
        for (let i = 1; i < fieldCount; i++) {
          state.out.write(", ");
          const fieldName = a.interner.resolve(a.getExprData1(id + i));
          state.out.write(fieldName + " = ");
          printExpr(state, a.getExprLeft(id + i));
        }
      }
      state.out.write("}");
      break;
    }

    case ExprKind.TensorSlice: {
      const baseId = a.getExprData1(id);
      const sliceId = a.getExprLeft(id);
      const axis = a.getExprRight(id);
      printExpr(state, baseId);
      state.out.write("[");
      printExpr(state, sliceId);
      if (axis > 0) state.out.write(`, axis=${axis}`);
      state.out.write("]");
      break;
    }

    case ExprKind.TensorBroadcast: {
      const operandId = a.getExprLeft(id);
      const shape = a.getExprTensorShape?.(id);
      state.out.write("broadcast(");
      printExpr(state, operandId);
      if (shape && shape.length > 0) {
        state.out.write(`, shape=[${shape.join(", ")}]`);
      }
      state.out.write(")");
      break;
    }

    case ExprKind.TensorMatMul: {
      printExpr(state, a.getExprLeft(id));
      state.out.write(" * ");
      printExpr(state, a.getExprRight(id));
      break;
    }

    case ExprKind.TensorReduce: {
      const op = a.getExprData1(id);
      const operandId = a.getExprLeft(id);
      const axis = a.getExprRight(id);
      const opName =
        op === 0 ? "sum" : op === 1 ? "product" : op === 2 ? "max" : op === 3 ? "min" : op === 4 ? "mean" : "norm";
      state.out.write(`${opName}(`);
      printExpr(state, operandId);
      if (axis >= 0) state.out.write(`, axis=${axis}`);
      state.out.write(")");
      break;
    }

    case ExprKind.TensorMap: {
      const operandId = a.getExprLeft(id);
      state.out.write("map(");
      printExpr(state, operandId);
      state.out.write(")");
      break;
    }

    default:
      state.out.write("?");
  }
}
