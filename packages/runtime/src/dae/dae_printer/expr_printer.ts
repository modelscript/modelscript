// SPDX-License-Identifier: AGPL-3.0-or-later

import { BinOp, ExprKind, UnaryOp } from "../wasm_dae.js";
import { printBinaryExpr } from "./binary_expr_printer.js";
import { type PrinterState, unaryOpStr } from "./types.js";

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

    case ExprKind.RealLiteral: {
      const v = a.getExprRealValue(id);
      if (v === 0) {
        state.out.write("0.0");
        break;
      }
      if (
        Number.isInteger(v) &&
        (Math.abs(v) < 1e4 ||
          (Math.abs(v) < 1e5 && Math.abs(v) % 10000 !== 0) ||
          (Math.abs(v) >= 1e5 && Math.abs(v) < 1e6 && Math.abs(v) % 100000 !== 0))
      ) {
        state.out.write(v.toFixed(1));
        break;
      }
      let s: string;
      if (Number.isInteger(v) && (Math.abs(v) >= 1e5 || (Math.abs(v) >= 1e4 && Math.abs(v) % 10000 === 0))) {
        s = v.toExponential();
      } else if (!Number.isInteger(v) && Math.abs(v) >= 1e6) s = v.toExponential();
      else if (Math.abs(v) < 0.001 && Math.abs(v) > 0)
        s = v.toExponential().replace(/^(-?\d)\.((\d)\3{14})\3e/, "$1.$2e");
      else s = v.toString();
      state.out.write(s.replace(/e\+/g, "e"));
      break;
    }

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
      const needsP =
        operand >= 0 &&
        ((a.getExprKind(operand) === ExprKind.Binary && !isPow && !isRel) ||
          a.getExprKind(operand) === ExprKind.IfElse);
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
        ((a.getExprKind(operand) === ExprKind.Binary && !isPow) || a.getExprKind(operand) === ExprKind.IfElse);
      if (needsP) state.out.write("(");
      printExpr(state, operand);
      if (needsP) state.out.write(")");
      break;
    }

    case ExprKind.Call: {
      const fname = a.interner.resolve(a.getExprData1(id));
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
      state.out.write(fname + "(");
      const printCallArg = (argExprId: number) => {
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
        printExpr(state, argExprId);
      };
      if (argCount > 0) printCallArg(a.getExprLeft(id));
      for (let i = 1; i < argCount; i++) {
        state.out.write(", ");
        printCallArg(a.getExprLeft(id + i));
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
      const pfn = a.interner.resolve(a.getExprData1(id));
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
