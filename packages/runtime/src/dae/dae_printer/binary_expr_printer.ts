// SPDX-License-Identifier: AGPL-3.0-or-later

import { BinOp, ExprKind, UnaryOp, Variability } from "../wasm_dae.js";
import {
  getNumericValue,
  isNegatedLiteral,
  isNumericLiteral,
  printOmcRealValue,
  printRealValue,
} from "./expr_helpers.js";
import { ASSOCIATIVE_OPS, binOpStr, HIGH_PREC_OPS, LOW_PREC_OPS, type PrinterState } from "./types.js";

let comparisonDepth = 0;

/**
 * Formats and prints a binary expression node, including precedence parenthesization,
 * OMC canonicalization, and algebraic identity rewrites.
 */
export function printBinaryExpr(
  state: PrinterState,
  id: number,
  isDirectDivLhs: boolean,
  printExprFn: (state: PrinterState, exprId: number) => void,
): void {
  const a = state.arena;
  const op = a.getExprData1(id) as BinOp;
  const isHigh = HIGH_PREC_OPS.has(op);

  const startsWithMinus = (nid: number): boolean => {
    let cur = nid;
    for (let d = 0; d < 32 && cur >= 0; d++) {
      const k = a.getExprKind(cur);
      if (k === ExprKind.Negate) return true;
      if (k === ExprKind.Unary && (a.getExprData1(cur) as UnaryOp) === UnaryOp.Negate) return true;
      if (k === ExprKind.RealLiteral && a.getExprRealValue(cur) < 0) return true;
      if (k === ExprKind.IntLiteral && a.getExprData1(cur) < 0) return true;
      if (k === ExprKind.Binary) {
        const bop = a.getExprData1(cur) as BinOp;
        if (HIGH_PREC_OPS.has(bop)) {
          cur = a.getExprLeft(cur);
          continue;
        }
      }
      return false;
    }
    return false;
  };

  const needsParens = (childId: number, isRhs = false): boolean => {
    if (childId < 0) return false;
    const ck = a.getExprKind(childId);
    const isRelOp =
      op === BinOp.Lt || op === BinOp.Lte || op === BinOp.Gt || op === BinOp.Gte || op === BinOp.Eq || op === BinOp.Neq;
    if (ck === ExprKind.Unary) {
      const uop = a.getExprData1(childId) as UnaryOp;
      if (uop === UnaryOp.Not) {
        return op !== BinOp.And && op !== BinOp.Or;
      }
      if (uop !== UnaryOp.Negate) return true;
      if (op === BinOp.Add) return true;
      if (isRhs && isRelOp) return state.isOldFrontend || !isNegatedLiteral(a, childId);
      if (
        op === BinOp.Sub &&
        (isRhs ||
          (a.getExprKind(a.getExprLeft(childId)) === ExprKind.Binary &&
            a.getExprData1(a.getExprLeft(childId)) === BinOp.Pow))
      ) {
        return true;
      }
      if (isHigh) return isRhs || op === BinOp.Pow || op === BinOp.ElemPow || state.isOldFrontend;
      return false;
    }
    if (ck === ExprKind.Negate) {
      if (op === BinOp.Add) return true;
      if (isRhs && isRelOp) return state.isOldFrontend || !isNegatedLiteral(a, childId);
      if (
        op === BinOp.Sub &&
        (isRhs ||
          (a.getExprKind(a.getExprLeft(childId)) === ExprKind.Binary &&
            a.getExprData1(a.getExprLeft(childId)) === BinOp.Pow))
      ) {
        return true;
      }
      if (isHigh) return isRhs || op === BinOp.Pow || op === BinOp.ElemPow || state.isOldFrontend;
      return false;
    }
    if (
      !state.isOldFrontend &&
      isRhs &&
      isRelOp &&
      startsWithMinus(childId) &&
      ck !== ExprKind.RealLiteral &&
      ck !== ExprKind.IntLiteral
    ) {
      return true;
    }
    if (
      !state.isOldFrontend &&
      isRhs &&
      (op === BinOp.Add || op === BinOp.Sub || op === BinOp.ElemAdd || op === BinOp.ElemSub || isHigh) &&
      ck === ExprKind.Binary &&
      HIGH_PREC_OPS.has(a.getExprData1(childId) as BinOp) &&
      a.getExprData1(childId) !== BinOp.Pow &&
      a.getExprData1(childId) !== BinOp.ElemPow &&
      startsWithMinus(childId)
    ) {
      return true;
    }
    if (isHigh && ck === ExprKind.RealLiteral && a.getExprRealValue(childId) < 0) return true;
    if (isHigh && ck === ExprKind.IntLiteral && a.getExprData1(childId) < 0) return true;
    if ((op === BinOp.Pow || op === BinOp.ElemPow) && ck === ExprKind.Binary) return true;
    if (isHigh && ck === ExprKind.Binary && LOW_PREC_OPS.has(a.getExprData1(childId) as BinOp)) return true;
    if (isRhs && (op === BinOp.Div || op === BinOp.ElemDiv) && ck === ExprKind.Binary) {
      const childOp = a.getExprData1(childId) as BinOp;
      if (childOp !== BinOp.Pow && childOp !== BinOp.ElemPow) return true;
    }
    if (isRhs && (op === BinOp.Sub || op === BinOp.ElemSub) && ck === ExprKind.Binary) {
      const childOp = a.getExprData1(childId) as BinOp;
      if (LOW_PREC_OPS.has(childOp)) return true;
    }
    if (op === BinOp.And && ck === ExprKind.Binary && (a.getExprData1(childId) as BinOp) === BinOp.Or) {
      return true;
    }
    if (ck === ExprKind.IfElse || ck === ExprKind.Range) return true;
    return false;
  };

  const isNegatedExpr = (nid: number): boolean => {
    let cur = nid;
    for (let d = 0; d < 16 && cur >= 0; d++) {
      const k = a.getExprKind(cur);
      if (k === ExprKind.Negate) return true;
      if (k === ExprKind.Unary && (a.getExprData1(cur) as UnaryOp) === UnaryOp.Negate) return true;
      if (k === ExprKind.RealLiteral && a.getExprRealValue(cur) < 0) return true;
      if (k === ExprKind.IntLiteral && a.getExprData1(cur) < 0) return true;
      if (k === ExprKind.Binary) {
        const bop = a.getExprData1(cur) as BinOp;
        if (bop === BinOp.Mul || bop === BinOp.Div || bop === BinOp.ElemMul || bop === BinOp.ElemDiv) {
          cur = a.getExprLeft(cur);
          continue;
        }
      }
      return false;
    }
    return false;
  };

  const printUnnegatedExpr = (nid: number, inMul = false): void => {
    const k = a.getExprKind(nid);
    if (k === ExprKind.RealLiteral) {
      const v = a.getExprRealValue(nid);
      printOmcRealValue(state.out, v < 0 ? -v : v);
      return;
    }
    if (k === ExprKind.IntLiteral) {
      const v = a.getExprData1(nid);
      state.out.write(String(v < 0 ? -v : v));
      return;
    }
    if (k === ExprKind.Negate || (k === ExprKind.Unary && (a.getExprData1(nid) as UnaryOp) === UnaryOp.Negate)) {
      const inner = a.getExprLeft(nid);
      const ik = inner >= 0 ? a.getExprKind(inner) : -1;
      const iNeedP =
        (inMul &&
          ((ik === ExprKind.Binary && LOW_PREC_OPS.has(a.getExprData1(inner) as BinOp)) ||
            (inner >= 0 && startsWithMinus(inner)))) ||
        ik === ExprKind.IfElse ||
        ik === ExprKind.Range;
      if (iNeedP) state.out.write("(");
      printExprFn(state, inner);
      if (iNeedP) state.out.write(")");
      return;
    }
    if (k === ExprKind.Binary) {
      const bop = a.getExprData1(nid) as BinOp;
      if (bop === BinOp.Mul || bop === BinOp.Div || bop === BinOp.ElemMul || bop === BinOp.ElemDiv) {
        const bl = a.getExprLeft(nid);
        const br = a.getExprRight(nid);
        printUnnegatedExpr(bl, true);
        state.out.write(" " + (binOpStr[bop] ?? "*") + " ");
        const brk = br >= 0 ? a.getExprKind(br) : -1;
        const rNeedP =
          (brk === ExprKind.Binary &&
            (LOW_PREC_OPS.has(a.getExprData1(br) as BinOp) ||
              ((bop === BinOp.Div || bop === BinOp.ElemDiv) &&
                (a.getExprData1(br) as BinOp) !== BinOp.Pow &&
                (a.getExprData1(br) as BinOp) !== BinOp.ElemPow))) ||
          brk === ExprKind.IfElse ||
          brk === ExprKind.Range ||
          startsWithMinus(br);
        if (rNeedP) state.out.write("(");
        printExprFn(state, br);
        if (rNeedP) state.out.write(")");
        return;
      }
    }
    printExprFn(state, nid);
  };

  const addTermNeedsParens = (tid: number): boolean => {
    if (tid < 0) return false;
    const tk = a.getExprKind(tid);
    if (tk === ExprKind.Binary) {
      const tbop = a.getExprData1(tid) as BinOp;
      return tbop !== BinOp.Add && !HIGH_PREC_OPS.has(tbop);
    }
    return tk === ExprKind.IfElse || tk === ExprKind.Range;
  };

  // ── OMC newInst canonicalization: -(a + b) - c → -(a + b + c) ──
  if (state.omcCompatibility && !state.isOldFrontend && op === BinOp.Sub) {
    const subLhs = a.getExprLeft(id);
    const subRhs = a.getExprRight(id);
    if (
      subLhs >= 0 &&
      subRhs >= 0 &&
      a.getExprKind(subLhs) === ExprKind.Der &&
      a.getExprKind(subRhs) === ExprKind.Der
    ) {
      const argL = a.getExprData1(subLhs);
      const argR = a.getExprData1(subRhs);
      const isCompound = (eid: number): boolean =>
        eid >= 0 &&
        (a.getExprKind(eid) === ExprKind.Binary ||
          a.getExprKind(eid) === ExprKind.Unary ||
          a.getExprKind(eid) === ExprKind.Negate);
      if (isCompound(argL) || isCompound(argR)) {
        state.out.write("der(");
        if (needsParens(argL, false)) {
          state.out.write("(");
          printExprFn(state, argL);
          state.out.write(")");
        } else {
          printExprFn(state, argL);
        }
        state.out.write(" - ");
        if (needsParens(argR, true)) {
          state.out.write("(");
          printExprFn(state, argR);
          state.out.write(")");
        } else {
          printExprFn(state, argR);
        }
        state.out.write(")");
        return;
      }
    }
    const subTerms: number[] = [];
    let cur = id;
    while (cur >= 0 && a.getExprKind(cur) === ExprKind.Binary && a.getExprData1(cur) === BinOp.Sub) {
      const r = a.getExprRight(cur);
      if (startsWithMinus(r)) break;
      subTerms.unshift(r);
      cur = a.getExprLeft(cur);
    }
    const isNegNode =
      cur >= 0 &&
      (a.getExprKind(cur) === ExprKind.Negate ||
        (a.getExprKind(cur) === ExprKind.Unary && (a.getExprData1(cur) as UnaryOp) === UnaryOp.Negate));
    if (isNegNode && subTerms.length > 0) {
      const negInner = a.getExprLeft(cur);
      if (negInner >= 0 && a.getExprKind(negInner) === ExprKind.Binary && a.getExprData1(negInner) === BinOp.Add) {
        state.out.write("-(");
        printExprFn(state, negInner);
        for (const st of subTerms) {
          state.out.write(" + ");
          const sNeedP = addTermNeedsParens(st);
          if (sNeedP) state.out.write("(");
          printExprFn(state, st);
          if (sNeedP) state.out.write(")");
        }
        state.out.write(")");
        return;
      }
    }
  }

  // ── OMC algebraic identity: a - lit → -lit + a ──
  if (state.omcCompatibility && state.isOldFrontend && op === BinOp.Sub && isNumericLiteral(a, a.getExprRight(id))) {
    const lhsId = a.getExprLeft(id);
    const rhsVal = getNumericValue(a, a.getExprRight(id));
    type VirtualOperand =
      | { exprId: number; virtual?: undefined; isInt?: undefined }
      | { exprId?: undefined; virtual: number; isInt: boolean };
    const operands: VirtualOperand[] = [];
    const collectAddSub = (nodeId: number): void => {
      if (nodeId < 0) return;
      const nk = a.getExprKind(nodeId);
      if (nk === ExprKind.Binary) {
        const nop = a.getExprData1(nodeId) as BinOp;
        if (nop === BinOp.Add) {
          collectAddSub(a.getExprLeft(nodeId));
          collectAddSub(a.getExprRight(nodeId));
          return;
        }
        if (nop === BinOp.Sub && isNumericLiteral(a, a.getExprRight(nodeId))) {
          collectAddSub(a.getExprLeft(nodeId));
          operands.push({
            virtual: -getNumericValue(a, a.getExprRight(nodeId)),
            isInt: a.getExprKind(a.getExprRight(nodeId)) === ExprKind.IntLiteral,
          });
          return;
        }
      }
      operands.push({ exprId: nodeId });
    };
    collectAddSub(lhsId);
    operands.push({
      virtual: -rhsVal,
      isInt: a.getExprKind(a.getExprRight(id)) === ExprKind.IntLiteral,
    });

    if (state.omcCompatibility) {
      const literals: VirtualOperand[] = [];
      const nonLiterals: VirtualOperand[] = [];
      for (const o of operands) {
        if (o.virtual !== undefined) literals.push(o);
        else nonLiterals.push(o);
      }
      operands.length = 0;
      operands.push(...literals, ...nonLiterals);
    }

    for (let i = 0; i < operands.length; i++) {
      if (i > 0) state.out.write(" + ");
      const o = operands[i] as VirtualOperand;
      if (o.virtual !== undefined) {
        if (o.isInt) {
          state.out.write(o.virtual.toString());
        } else {
          printRealValue(state.out, o.virtual);
        }
      } else {
        const cid = o.exprId as number;
        if (needsParens(cid, i > 0)) {
          state.out.write("(");
          printExprFn(state, cid);
          state.out.write(")");
        } else {
          printExprFn(state, cid);
        }
      }
    }
    return;
  }

  // ── OMC algebraic identity: a / lit → (1/lit) * a ──
  if (
    state.omcCompatibility &&
    Boolean(a.extensionMetadata?.["isOldFrontend"]) &&
    op === BinOp.Div &&
    isNumericLiteral(a, a.getExprRight(id))
  ) {
    let lhsId = a.getExprLeft(id);
    const rhsVal = getNumericValue(a, a.getExprRight(id));
    if (rhsVal !== 0) {
      let reciprocal = 1 / rhsVal;
      if (a.getExprKind(lhsId) === ExprKind.Negate) {
        reciprocal = -reciprocal;
        lhsId = a.getExprLeft(lhsId);
      } else if (a.getExprKind(lhsId) === ExprKind.Unary && (a.getExprData1(lhsId) as UnaryOp) === UnaryOp.Negate) {
        reciprocal = -reciprocal;
        lhsId = a.getExprLeft(lhsId);
      }
      type VirtualMulOp = { exprId: number; virtual?: undefined } | { exprId?: undefined; virtual: number };
      const operands: VirtualMulOp[] = [];
      const collectMul = (nodeId: number): void => {
        if (nodeId < 0) return;
        if (a.getExprKind(nodeId) === ExprKind.Binary && a.getExprData1(nodeId) === BinOp.Mul) {
          collectMul(a.getExprLeft(nodeId));
          collectMul(a.getExprRight(nodeId));
          return;
        }
        operands.push({ exprId: nodeId });
      };
      collectMul(lhsId);
      operands.push({ virtual: reciprocal });

      if (state.omcCompatibility) {
        const literals: VirtualMulOp[] = [];
        const nonLiterals: VirtualMulOp[] = [];
        for (const o of operands) {
          if (o.virtual !== undefined) literals.push(o);
          else nonLiterals.push(o);
        }
        operands.length = 0;
        operands.push(...literals, ...nonLiterals);
      }

      for (let i = 0; i < operands.length; i++) {
        if (i > 0) state.out.write(" * ");
        const o = operands[i] as VirtualMulOp;
        if (o.virtual !== undefined) {
          if (o.virtual < 0) {
            state.out.write("(");
            printRealValue(state.out, o.virtual);
            state.out.write(")");
          } else {
            printRealValue(state.out, o.virtual);
          }
        } else {
          const cid = o.exprId as number;
          if (needsParens(cid, i > 0)) {
            state.out.write("(");
            printExprFn(state, cid);
            state.out.write(")");
          } else {
            printExprFn(state, cid);
          }
        }
      }
      return;
    }
  }

  if (state.omcCompatibility && Boolean(a.extensionMetadata?.["isOldFrontend"]) && op === BinOp.Mul) {
    const leftId = a.getExprLeft(id);
    if (leftId >= 0 && a.getExprKind(leftId) === ExprKind.Binary && a.getExprData1(leftId) === BinOp.Div) {
      const aId = a.getExprLeft(leftId);
      const bId = a.getExprRight(leftId);
      const cId = a.getExprRight(id);
      if (needsParens(aId, false)) {
        state.out.write("(");
        printExprFn(state, aId);
        state.out.write(")");
      } else {
        printExprFn(state, aId);
      }
      state.out.write(" * ");
      if (needsParens(cId, true)) {
        state.out.write("(");
        printExprFn(state, cId);
        state.out.write(")");
      } else {
        printExprFn(state, cId);
      }
      state.out.write(" / ");
      const bNeedsParens =
        needsParens(bId, true) ||
        (bId >= 0 &&
          a.getExprKind(bId) === ExprKind.Binary &&
          a.getExprData1(bId) !== BinOp.Pow &&
          a.getExprData1(bId) !== BinOp.ElemPow);
      if (bNeedsParens) {
        state.out.write("(");
        printExprFn(state, bId);
        state.out.write(")");
      } else {
        printExprFn(state, bId);
      }
      return;
    }
  }

  if (ASSOCIATIVE_OPS.has(op)) {
    const operands: number[] = [];
    const collect = (nodeId: number) => {
      if (nodeId < 0) return;
      if (a.getExprKind(nodeId) === ExprKind.Binary && a.getExprData1(nodeId) === op) {
        collect(a.getExprLeft(nodeId));
        collect(a.getExprRight(nodeId));
      } else {
        operands.push(nodeId);
      }
    };
    collect(id);

    let isStringConcat = false;
    if (op === BinOp.Add) {
      for (const childId of operands) {
        if (childId < 0) continue;
        const kind = a.getExprKind(childId);
        if (kind === ExprKind.StringLiteral) {
          isStringConcat = true;
          break;
        }
        if (kind === ExprKind.Call) {
          const nameId = a.getExprData1(childId);
          if (a.interner.resolve(nameId) === "String") {
            isStringConcat = true;
            break;
          }
        }
      }
    }

    let hasCall = false;
    for (const childId of operands) {
      if (childId >= 0 && a.getExprKind(childId) === ExprKind.Call) {
        hasCall = true;
        break;
      }
    }

    if (
      state.omcCompatibility &&
      !isStringConcat &&
      (a.classKind !== "function" || Boolean(a.extensionMetadata?.["isOldFrontend"])) &&
      (op === BinOp.Mul || state.isInsideAlgorithm || !hasCall) &&
      ((state.isOldFrontend && op === BinOp.Add) || (!state.isInsideAlgorithm && op === BinOp.Mul))
    ) {
      const literals: number[] = [];
      const nonLiterals: number[] = [];
      for (const childId of operands) {
        if (childId < 0) {
          nonLiterals.push(childId);
          continue;
        }
        const kind = a.getExprKind(childId);
        if (
          kind === ExprKind.IntLiteral ||
          kind === ExprKind.RealLiteral ||
          kind === ExprKind.BoolLiteral ||
          kind === ExprKind.StringLiteral ||
          kind === ExprKind.EnumLiteral
        ) {
          literals.push(childId);
        } else {
          nonLiterals.push(childId);
        }
      }
      const getOperandRank = (nid: number): number => {
        const kind = a.getExprKind(nid);
        if (kind === ExprKind.Name) {
          const nameId = a.getExprData1(nid);
          let vIdx = a.lookupVariable(nameId);
          if (vIdx < 0) {
            const nameStr = a.interner.resolve(nameId);
            if (nameStr) vIdx = a.getVarIdxByName(nameStr);
          }
          if (vIdx >= 0) {
            const v = a.getVarVariability(vIdx);
            if (v === Variability.Constant) return 1;
            if (v === Variability.Parameter) return 2;
            return 3;
          }
          return 4;
        }
        if (kind === ExprKind.Call) {
          const callName = a.interner.resolve(a.getExprData1(nid));
          if (callName === "$OMC$PositiveMax") return 0;
          return 10;
        }
        return 5;
      };
      const isArrayName = (nid: number): boolean => {
        if (nid < 0 || a.getExprKind(nid) !== ExprKind.Name) return false;
        const nameId = a.getExprData1(nid);
        const nameStr = a.interner.resolve(nameId);
        if (nameStr && a.hasArrayElements(nameStr)) return true;
        const vIdx = a.lookupVariable(nameId);
        if (vIdx >= 0 && (a.getVarShape(vIdx)?.length ?? 0) > 0) return true;
        return false;
      };
      if (state.isOldFrontend && op === BinOp.Mul && a.classKind !== "function" && !nonLiterals.some(isArrayName)) {
        nonLiterals.sort((x, y) => {
          const xKind = a.getExprKind(x);
          const yKind = a.getExprKind(y);
          const xIsPosMax = xKind === ExprKind.Call && a.interner.resolve(a.getExprData1(x)) === "$OMC$PositiveMax";
          const yIsPosMax = yKind === ExprKind.Call && a.interner.resolve(a.getExprData1(y)) === "$OMC$PositiveMax";
          if (xIsPosMax && yKind === ExprKind.Name) return -1;
          if (xKind === ExprKind.Name && yIsPosMax) return 1;
          if (xKind === ExprKind.Name && yKind === ExprKind.Name) {
            const nx = a.interner.resolve(a.getExprData1(x)) || "";
            const ny = a.interner.resolve(a.getExprData1(y)) || "";
            if (nx.includes("[") && ny.includes("[")) return 0;
            const rx = getOperandRank(x);
            const ry = getOperandRank(y);
            if (rx !== ry) return rx - ry;
            if (!nx.includes("[") && !ny.includes("[") && !nx.includes(".") && !ny.includes(".")) {
              return nx.localeCompare(ny);
            }
            return 0;
          }
          if (xKind === ExprKind.Call && yKind === ExprKind.Name) return 1;
          if (xKind === ExprKind.Name && yKind === ExprKind.Call) return -1;
          return 0;
        });
      }
      const keepParamMulOrder =
        op === BinOp.Mul &&
        state.isOldFrontend &&
        operands.length === 2 &&
        nonLiterals.length === 1 &&
        literals.length === 1 &&
        operands[0] === nonLiterals[0] &&
        a.getExprKind(nonLiterals[0]!) === ExprKind.Name &&
        (a.interner.resolve(a.getExprData1(nonLiterals[0]!)) ?? "").includes("[") &&
        getOperandRank(nonLiterals[0]!) === 2;
      operands.length = 0;
      if (keepParamMulOrder) {
        operands.push(nonLiterals[0]!, literals[0]!);
      } else {
        operands.push(...literals, ...nonLiterals);
      }
    }

    if (
      state.omcCompatibility &&
      !state.isOldFrontend &&
      !state.isInsideAlgorithm &&
      op === BinOp.Mul &&
      operands.length === 2
    ) {
      const op0 = operands[0]!;
      const op1 = operands[1]!;
      const isHalfReal = (nid: number): boolean =>
        nid >= 0 && a.getExprKind(nid) === ExprKind.RealLiteral && a.getExprRealValue(nid) === 0.5;
      const sumNode = isHalfReal(op0) ? op1 : isHalfReal(op1) ? op0 : -1;
      if (sumNode >= 0 && a.getExprKind(sumNode) === ExprKind.Binary) {
        const sumOp = a.getExprData1(sumNode) as BinOp;
        if (sumOp === BinOp.Add || sumOp === BinOp.Sub) {
          const innerL = a.getExprLeft(sumNode);
          const innerR = a.getExprRight(sumNode);
          if (
            innerL >= 0 &&
            innerR >= 0 &&
            a.getExprKind(innerL) === ExprKind.Binary &&
            a.getExprKind(innerR) === ExprKind.Binary
          ) {
            const termNeedsParens = (tid: number): boolean => {
              const tk = a.getExprKind(tid);
              if (tk === ExprKind.Binary) return LOW_PREC_OPS.has(a.getExprData1(tid) as BinOp) || startsWithMinus(tid);
              return tk === ExprKind.IfElse || tk === ExprKind.Range || startsWithMinus(tid);
            };
            state.out.write("0.5 * ");
            if (termNeedsParens(innerL)) {
              state.out.write("(");
              printExprFn(state, innerL);
              state.out.write(")");
            } else {
              printExprFn(state, innerL);
            }
            state.out.write(sumOp === BinOp.Add ? " + 0.5 * " : " - 0.5 * ");
            if (termNeedsParens(innerR)) {
              state.out.write("(");
              printExprFn(state, innerR);
              state.out.write(")");
            } else {
              printExprFn(state, innerR);
            }
            return;
          }
        }
      }
    }

    if (state.omcCompatibility && !state.isOldFrontend && op === BinOp.Add) {
      if (operands.length === 2) {
        const op0 = operands[0]!;
        const op1 = operands[1]!;
        const isCompound = (eid: number): boolean =>
          eid >= 0 &&
          (a.getExprKind(eid) === ExprKind.Binary ||
            a.getExprKind(eid) === ExprKind.Unary ||
            a.getExprKind(eid) === ExprKind.Negate);
        const getNegDerArg = (nid: number): number => {
          if (nid < 0) return -1;
          const k = a.getExprKind(nid);
          if (k === ExprKind.Negate || (k === ExprKind.Unary && (a.getExprData1(nid) as UnaryOp) === UnaryOp.Negate)) {
            const inner = a.getExprLeft(nid);
            if (inner >= 0 && a.getExprKind(inner) === ExprKind.Der) return a.getExprData1(inner);
          }
          return -1;
        };
        const d0 = op0 >= 0 && a.getExprKind(op0) === ExprKind.Der ? a.getExprData1(op0) : -1;
        const d1 = op1 >= 0 && a.getExprKind(op1) === ExprKind.Der ? a.getExprData1(op1) : -1;
        const nd0 = getNegDerArg(op0);
        const nd1 = getNegDerArg(op1);
        if (d0 >= 0 && nd1 >= 0 && (isCompound(d0) || isCompound(nd1))) {
          state.out.write("der(");
          printExprFn(state, d0);
          state.out.write(" - ");
          const rNeedP = a.getExprKind(nd1) === ExprKind.Binary && LOW_PREC_OPS.has(a.getExprData1(nd1) as BinOp);
          if (rNeedP) state.out.write("(");
          printExprFn(state, nd1);
          if (rNeedP) state.out.write(")");
          state.out.write(")");
          return;
        }
        if (nd0 >= 0 && d1 >= 0 && (isCompound(nd0) || isCompound(d1))) {
          state.out.write("der(");
          printExprFn(state, d1);
          state.out.write(" - ");
          const rNeedP = a.getExprKind(nd0) === ExprKind.Binary && LOW_PREC_OPS.has(a.getExprData1(nd0) as BinOp);
          if (rNeedP) state.out.write("(");
          printExprFn(state, nd0);
          if (rNeedP) state.out.write(")");
          state.out.write(")");
          return;
        }
        if (d0 >= 0 && d1 >= 0 && (isCompound(d0) || isCompound(d1))) {
          state.out.write("der(");
          printExprFn(state, d0);
          state.out.write(" + ");
          printExprFn(state, d1);
          state.out.write(")");
          return;
        }
      }
      const unnegNeedsParens = (negNode: number): boolean => {
        const nk = a.getExprKind(negNode);
        if (
          nk !== ExprKind.Negate &&
          !(nk === ExprKind.Unary && (a.getExprData1(negNode) as UnaryOp) === UnaryOp.Negate)
        ) {
          return false;
        }
        const inner = a.getExprLeft(negNode);
        const ik = inner >= 0 ? a.getExprKind(inner) : -1;
        return (
          (ik === ExprKind.Binary && LOW_PREC_OPS.has(a.getExprData1(inner) as BinOp)) ||
          ik === ExprKind.IfElse ||
          ik === ExprKind.Range ||
          (inner >= 0 && startsWithMinus(inner))
        );
      };
      const printPosTerm = (posTerm: number) => {
        const pk = a.getExprKind(posTerm);
        const pNeedP = pk === ExprKind.IfElse || pk === ExprKind.Range;
        if (pNeedP) state.out.write("(");
        printExprFn(state, posTerm);
        if (pNeedP) state.out.write(")");
      };
      const printUnnegSafe = (negNode: number) => {
        if (unnegNeedsParens(negNode)) {
          state.out.write("(");
          printUnnegatedExpr(negNode);
          state.out.write(")");
        } else {
          printUnnegatedExpr(negNode);
        }
      };
      if (operands.length === 2) {
        const op0 = operands[0]!;
        const op1 = operands[1]!;
        const tryPrintSubAsNegSum = (subNode: number, posTerm: number): boolean => {
          if (subNode < 0 || posTerm < 0) return false;
          if (startsWithMinus(posTerm)) return false;
          if (a.getExprKind(subNode) !== ExprKind.Binary || a.getExprData1(subNode) !== BinOp.Sub) return false;
          const sLeft = a.getExprLeft(subNode);
          const sRight = a.getExprRight(subNode);
          if (!isNegatedExpr(sLeft) || startsWithMinus(sRight)) return false;
          printPosTerm(posTerm);
          state.out.write(" - (");
          printUnnegatedExpr(sLeft);
          state.out.write(" + ");
          const srNeedP = addTermNeedsParens(sRight);
          if (srNeedP) state.out.write("(");
          printExprFn(state, sRight);
          if (srNeedP) state.out.write(")");
          state.out.write(")");
          return true;
        };
        const tryPrintNegPlusPos = (negNode: number, posTerm: number): boolean => {
          if (negNode < 0 || posTerm < 0) return false;
          if (startsWithMinus(posTerm) || !isNegatedExpr(negNode)) return false;
          printPosTerm(posTerm);
          state.out.write(" - ");
          printUnnegSafe(negNode);
          return true;
        };
        if (
          tryPrintSubAsNegSum(op0, op1) ||
          tryPrintSubAsNegSum(op1, op0) ||
          tryPrintNegPlusPos(op0, op1) ||
          tryPrintNegPlusPos(op1, op0)
        ) {
          return;
        }
      } else if (isDirectDivLhs && operands.length >= 3) {
        const posTerms: number[] = [];
        const negTerms: number[] = [];
        for (const t of operands) {
          if (t < 0) continue;
          if (isNegatedExpr(t)) negTerms.push(t);
          else if (!startsWithMinus(t)) posTerms.push(t);
        }
        if (posTerms.length === 1 && negTerms.length === operands.length - 1 && negTerms.length >= 2) {
          printPosTerm(posTerms[0]!);
          state.out.write(" - (");
          for (let ni = 0; ni < negTerms.length; ni++) {
            if (ni > 0) state.out.write(" + ");
            printUnnegSafe(negTerms[ni]!);
          }
          state.out.write(")");
          return;
        }
      }
    }

    if (
      state.omcCompatibility &&
      !state.isOldFrontend &&
      !state.isInsideAlgorithm &&
      comparisonDepth > 0 &&
      op === BinOp.Add &&
      !isStringConcat &&
      operands.length >= 2
    ) {
      const isPositiveLit = (nid: number): boolean => {
        if (nid < 0) return false;
        const k = a.getExprKind(nid);
        if (k === ExprKind.RealLiteral) return a.getExprRealValue(nid) >= 0;
        if (k === ExprKind.IntLiteral) return a.getExprData1(nid) >= 0;
        return false;
      };
      if (isPositiveLit(operands[0]!) && !operands.slice(1).every(isPositiveLit)) {
        const leadingLits: number[] = [];
        const rest: number[] = [];
        for (const childId of operands) {
          if (rest.length === 0 && isPositiveLit(childId)) {
            leadingLits.push(childId);
          } else {
            rest.push(childId);
          }
        }
        operands.length = 0;
        operands.push(...rest, ...leadingLits);
      }
    }

    const printAddSubOperands = state.omcCompatibility && !state.isOldFrontend && op === BinOp.Add && !isStringConcat;
    for (let i = 0; i < operands.length; i++) {
      const childId = operands[i]!;
      if (i > 0) {
        if (printAddSubOperands && isNegatedExpr(childId)) {
          state.out.write(" - ");
          const nk = a.getExprKind(childId);
          const inner =
            nk === ExprKind.Negate || (nk === ExprKind.Unary && (a.getExprData1(childId) as UnaryOp) === UnaryOp.Negate)
              ? a.getExprLeft(childId)
              : -1;
          const ik = inner >= 0 ? a.getExprKind(inner) : -1;
          const uNeedP =
            (ik === ExprKind.Binary && LOW_PREC_OPS.has(a.getExprData1(inner) as BinOp)) ||
            ik === ExprKind.IfElse ||
            ik === ExprKind.Range ||
            (inner >= 0 && startsWithMinus(inner));
          if (uNeedP) {
            state.out.write("(");
            printUnnegatedExpr(childId);
            state.out.write(")");
          } else {
            printUnnegatedExpr(childId);
          }
          continue;
        }
        state.out.write(" " + (binOpStr[op] ?? "+") + " ");
      }
      if (needsParens(childId, i > 0)) {
        state.out.write("(");
        printExprFn(state, childId);
        state.out.write(")");
      } else {
        printExprFn(state, childId);
      }
    }
    return;
  }

  const lhs = a.getExprLeft(id);
  const rhs = a.getExprRight(id);
  let finalLhs = lhs;
  let finalRhs = rhs;
  if (
    state.omcCompatibility &&
    ((state.isOldFrontend && op === BinOp.Add) || (!state.isInsideAlgorithm && op === BinOp.Mul))
  ) {
    const isArrayName = (nid: number): boolean => {
      if (nid < 0 || a.getExprKind(nid) !== ExprKind.Name) return false;
      const nameId = a.getExprData1(nid);
      const nameStr = a.interner.resolve(nameId);
      if (nameStr && a.hasArrayElements(nameStr)) return true;
      const vIdx = a.lookupVariable(nameId);
      if (vIdx >= 0 && (a.getVarShape(vIdx)?.length ?? 0) > 0) return true;
      return false;
    };
    const lKind = a.getExprKind(lhs);
    const rKind = a.getExprKind(rhs);
    const lIsLit =
      lKind === ExprKind.IntLiteral ||
      lKind === ExprKind.RealLiteral ||
      lKind === ExprKind.BoolLiteral ||
      lKind === ExprKind.StringLiteral;
    const rIsLit =
      rKind === ExprKind.IntLiteral ||
      rKind === ExprKind.RealLiteral ||
      rKind === ExprKind.BoolLiteral ||
      rKind === ExprKind.StringLiteral;
    if (rIsLit && !lIsLit && (op === BinOp.Mul || state.isInsideAlgorithm || lKind !== ExprKind.Call)) {
      finalLhs = rhs;
      finalRhs = lhs;
    } else if (
      state.isOldFrontend &&
      op === BinOp.Mul &&
      !isArrayName(lhs) &&
      !isArrayName(rhs) &&
      lKind === ExprKind.Name &&
      rKind === ExprKind.Name
    ) {
      const getRank = (nid: number): number => {
        const nameId = a.getExprData1(nid);
        let vIdx = a.lookupVariable(nameId);
        if (vIdx < 0) {
          const nameStr = a.interner.resolve(nameId);
          if (nameStr) vIdx = a.getVarIdxByName(nameStr);
        }
        if (vIdx >= 0) {
          const v = a.getVarVariability(vIdx);
          if (v === Variability.Constant) return 1;
          if (v === Variability.Parameter) return 2;
          return 3;
        }
        return 4;
      };
      const lRank = getRank(lhs);
      const rRank = getRank(rhs);
      if (lRank !== rRank) {
        if (lRank > rRank) {
          finalLhs = rhs;
          finalRhs = lhs;
        }
      } else {
        const lName = a.interner.resolve(a.getExprData1(lhs));
        const rName = a.interner.resolve(a.getExprData1(rhs));
        if (
          lName &&
          rName &&
          !lName.includes("[") &&
          !rName.includes("[") &&
          !lName.includes(".") &&
          !rName.includes(".") &&
          lName.localeCompare(rName) > 0
        ) {
          finalLhs = rhs;
          finalRhs = lhs;
        }
      }
    } else if (
      state.isOldFrontend &&
      op === BinOp.Mul &&
      !isArrayName(rhs) &&
      lKind === ExprKind.Call &&
      rKind === ExprKind.Name
    ) {
      const callName = a.interner.resolve(a.getExprData1(lhs));
      if (callName !== "$OMC$PositiveMax") {
        finalLhs = rhs;
        finalRhs = lhs;
      }
    } else if (op === BinOp.Mul && !isArrayName(lhs) && lKind === ExprKind.Name && rKind === ExprKind.Call) {
      const callName = a.interner.resolve(a.getExprData1(rhs));
      if (callName === "$OMC$PositiveMax") {
        finalLhs = rhs;
        finalRhs = lhs;
      }
    }
  }

  const isOrderedComparison = op === BinOp.Lt || op === BinOp.Lte || op === BinOp.Gt || op === BinOp.Gte;
  const prevDivLhs = state.insideDivLhs;
  if (op === BinOp.Div || op === BinOp.ElemDiv) {
    state.insideDivLhs = true;
  }
  try {
    if (needsParens(finalLhs)) {
      state.out.write("(");
      printExprFn(state, finalLhs);
      state.out.write(")");
    } else {
      printExprFn(state, finalLhs);
    }
  } finally {
    state.insideDivLhs = prevDivLhs;
  }

  if (op === BinOp.Colon) {
    state.out.write(":");
  } else {
    state.out.write(" " + (binOpStr[op] ?? "+") + " ");
  }

  let printedPowHalf = false;
  if (
    state.omcCompatibility &&
    !state.isOldFrontend &&
    !state.isInsideAlgorithm &&
    (op === BinOp.Pow || op === BinOp.ElemPow) &&
    finalRhs >= 0 &&
    a.getExprKind(finalRhs) === ExprKind.Binary &&
    a.getExprData1(finalRhs) === BinOp.Mul
  ) {
    const pL = a.getExprLeft(finalRhs);
    const pR = a.getExprRight(finalRhs);
    const isHalf = (nid: number) =>
      nid >= 0 && a.getExprKind(nid) === ExprKind.RealLiteral && a.getExprRealValue(nid) === 0.5;
    const innerSum = isHalf(pL) ? pR : isHalf(pR) ? pL : -1;
    if (
      innerSum >= 0 &&
      a.getExprKind(innerSum) === ExprKind.Binary &&
      (a.getExprData1(innerSum) === BinOp.Add || a.getExprData1(innerSum) === BinOp.Sub)
    ) {
      state.out.write("((");
      printExprFn(state, innerSum);
      state.out.write(") / 2.0)");
      printedPowHalf = true;
    }
  }
  if (!printedPowHalf) {
    if (isOrderedComparison) comparisonDepth++;
    try {
      if (needsParens(finalRhs, true)) {
        state.out.write("(");
        printExprFn(state, finalRhs);
        state.out.write(")");
      } else {
        printExprFn(state, finalRhs);
      }
    } finally {
      if (isOrderedComparison) comparisonDepth--;
    }
  }
}
