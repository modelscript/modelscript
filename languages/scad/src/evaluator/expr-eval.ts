// SPDX-License-Identifier: AGPL-3.0-or-later

import type { ScadCstNode } from "../patcher.js";
import { findChildByType, isExpressionChild } from "./cst-helpers.js";
import { Scope, type ScadValue } from "./types.js";

export interface ExprEvalContext {
  callDepth: number;
  readonly maxCallDepth: number;
  readonly maxRangeElements: number;
}

/**
 * Evaluates an OpenSCAD expression CST node (literals, vectors, ranges, arithmetic, conditionals,
 * built-in math/vector/string functions, and user-defined function calls) within `scope`.
 */
export function evaluateScadExpression(exprNode: ScadCstNode, scope: Scope, ctx: ExprEvalContext): ScadValue {
  const type = exprNode.type;

  if (type === "Expression" || type === "PrimaryExpression") {
    if (exprNode.childCount === 0) {
      const text = exprNode.text.trim();
      if (/^[+-]?[0-9]+(\.[0-9]+)?([eE][+-]?[0-9]+)?$/.test(text)) {
        return parseFloat(text);
      }
      if (text === "true") return true;
      if (text === "false") return false;
      if (text === "undef") return undefined;
      return scope.getVar(text);
    }
    const inner = exprNode.child(0);
    return inner ? evaluateScadExpression(inner, scope, ctx) : undefined;
  }

  if (type === "NUMBER") {
    return parseFloat(exprNode.text);
  }

  if (type === "STRING") {
    const raw = exprNode.text;
    return raw.slice(1, -1).replace(/\\"/g, '"');
  }

  if (type === "BOOLEAN") {
    return exprNode.text === "true";
  }

  if (type === "UNDEF") {
    return undefined;
  }

  if (type === "IDENTIFIER") {
    const name = exprNode.text.trim();
    return scope.getVar(name);
  }

  if (type === "LetExpression") {
    const letScope = new Scope(scope);
    const argList = findChildByType(exprNode, "ArgumentList");
    if (argList) {
      for (let i = 0; i < argList.childCount; i++) {
        const arg = argList.child(i);
        if (!arg || arg.type !== "Argument") continue;
        const nameNode = findChildByType(arg, "IDENTIFIER");
        const valNode = findChildByType(arg, "Expression");
        if (nameNode && valNode) {
          letScope.setVar(nameNode.text.trim(), evaluateScadExpression(valNode, letScope, ctx));
        }
      }
    }
    let bodyExpr: ScadCstNode | null = null;
    for (let i = exprNode.childCount - 1; i >= 0; i--) {
      const c = exprNode.child(i);
      if (c && (c.type === "Expression" || c.type.endsWith("Expression"))) {
        bodyExpr = c;
        break;
      }
    }
    return bodyExpr ? evaluateScadExpression(bodyExpr, letScope, ctx) : undefined;
  }

  if (type === "ListComprehension") {
    const bindings: Array<{ varName: string; rangeNode: ScadCstNode }> = [];
    const trailingExprs: ScadCstNode[] = [];
    let pendingVar: string | null = null;
    let hasClosingParen = false;
    let hasIfToken = false;
    for (let i = 0; i < exprNode.childCount; i++) {
      const c = exprNode.child(i);
      if (c && c.childCount === 0 && c.text.trim() === ")") {
        hasClosingParen = true;
        break;
      }
    }
    let closedBindings = !hasClosingParen;
    for (let i = 0; i < exprNode.childCount; i++) {
      const c = exprNode.child(i);
      if (!c) continue;
      if (hasClosingParen && !closedBindings && c.childCount === 0 && c.text.trim() === ")") {
        closedBindings = true;
        continue;
      }
      if (!closedBindings || (!hasClosingParen && (c.type === "IDENTIFIER" || pendingVar !== null))) {
        if (c.type === "IDENTIFIER") {
          pendingVar = c.text.trim();
        } else if (pendingVar && (c.type === "Expression" || c.type.endsWith("Expression"))) {
          bindings.push({ varName: pendingVar, rangeNode: c });
          pendingVar = null;
        }
      } else {
        if (c.type === "if" || (c.childCount === 0 && c.text.trim() === "if")) {
          hasIfToken = true;
        } else if (c.type === "Expression" || c.type.endsWith("Expression")) {
          trailingExprs.push(c);
        }
      }
    }
    const condNode = hasClosingParen
      ? trailingExprs.length >= 2 && hasIfToken
        ? trailingExprs[0]
        : undefined
      : trailingExprs[1];
    const bodyNode = hasClosingParen
      ? trailingExprs.length >= 2 && hasIfToken
        ? trailingExprs[1]
        : trailingExprs[0]
      : trailingExprs[0];
    if (bindings.length === 0 || !bodyNode) return [];
    const out: ScadValue[] = [];
    const runComp = (idx: number, currentScope: Scope): void => {
      if (idx >= bindings.length) {
        if (condNode && !evaluateScadExpression(condNode, currentScope, ctx)) return;
        out.push(evaluateScadExpression(bodyNode, currentScope, ctx));
        return;
      }
      const b = bindings[idx]!;
      const rangeVal = evaluateScadExpression(b.rangeNode, currentScope, ctx);
      if (!Array.isArray(rangeVal)) return;
      const nextScope = new Scope(currentScope);
      for (const item of rangeVal) {
        nextScope.setVar(b.varName, item);
        runComp(idx + 1, nextScope);
      }
    };
    runComp(0, scope);
    return out;
  }

  if (type === "VectorLiteral") {
    const elements: ScadValue[] = [];
    for (let i = 0; i < exprNode.childCount; i++) {
      const c = exprNode.child(i);
      if (isExpressionChild(c)) {
        if (c.type === "ListComprehension") {
          const compVals = evaluateScadExpression(c, scope, ctx);
          if (Array.isArray(compVals)) elements.push(...compVals);
        } else {
          elements.push(evaluateScadExpression(c, scope, ctx));
        }
      }
    }
    return elements;
  }

  if (type === "RangeLiteral") {
    const exprs: ScadValue[] = [];
    for (let i = 0; i < exprNode.childCount; i++) {
      const c = exprNode.child(i);
      if (isExpressionChild(c)) {
        exprs.push(evaluateScadExpression(c, scope, ctx));
      }
    }
    const start = Number(exprs[0] ?? 0);
    let step = 1;
    let end = start;
    if (exprs.length === 2) {
      end = Number(exprs[1]);
      if (end < start) step = -1;
    } else if (exprs.length >= 3) {
      step = Number(exprs[1]);
      end = Number(exprs[2]);
    }
    const result: number[] = [];
    const maxElements = ctx.maxRangeElements;
    const tooLarge = (): never => {
      throw new RangeError(`OpenSCAD range [${start}:${step}:${end}] exceeds ${maxElements} elements.`);
    };
    if (!Number.isFinite(start) || !Number.isFinite(end) || !Number.isFinite(step)) return result;
    if (step > 0) {
      for (let v = start; v <= end + 1e-9; v += step) {
        if (result.length >= maxElements) tooLarge();
        result.push(Math.abs(v - Math.round(v)) < 1e-9 ? Math.round(v) : v);
      }
    } else if (step < 0) {
      for (let v = start; v >= end - 1e-9; v += step) {
        if (result.length >= maxElements) tooLarge();
        result.push(Math.abs(v - Math.round(v)) < 1e-9 ? Math.round(v) : v);
      }
    }
    return result;
  }

  if (type === "BinaryExpression") {
    const exprs: ScadValue[] = [];
    let op = "";
    for (let i = 0; i < exprNode.childCount; i++) {
      const c = exprNode.child(i);
      if (!c) continue;
      const trimmed = c.text.trim();
      if (c.childCount === 0 && /^(\+|-|\*|\/|%|\^|==|!=|<|<=|>|>=|&&|\|\|)$/.test(trimmed)) {
        op = trimmed;
      } else if (isExpressionChild(c)) {
        exprs.push(evaluateScadExpression(c, scope, ctx));
      }
    }
    const left = exprs[0];
    const right = exprs[1];

    // Vector arithmetic support
    if (Array.isArray(left) && Array.isArray(right) && left.length === right.length) {
      if (op === "+") return left.map((v, i) => Number(v) + Number(right[i]));
      if (op === "-") return left.map((v, i) => Number(v) - Number(right[i]));
      if (op === "*") return left.map((v, i) => Number(v) * Number(right[i]));
      if (op === "/") return left.map((v, i) => Number(v) / Number(right[i]));
    }
    if (Array.isArray(left) && typeof right === "number") {
      if (op === "*") return left.map((v) => Number(v) * right);
      if (op === "/") return left.map((v) => Number(v) / right);
      if (op === "+") return left.map((v) => Number(v) + right);
      if (op === "-") return left.map((v) => Number(v) - right);
    }
    if (typeof left === "number" && Array.isArray(right)) {
      if (op === "*") return right.map((v) => left * Number(v));
    }

    const lNum = Number(left);
    const rNum = Number(right);

    switch (op) {
      case "+":
        return typeof left === "string" || typeof right === "string" ? `${left ?? ""}${right ?? ""}` : lNum + rNum;
      case "-":
        return lNum - rNum;
      case "*":
        return lNum * rNum;
      case "/":
        return rNum !== 0 ? lNum / rNum : 0;
      case "%":
        return lNum % rNum;
      case "^":
        return Math.pow(lNum, rNum);
      case "==":
        return left === right;
      case "!=":
        return left !== right;
      case "<":
        return lNum < rNum;
      case "<=":
        return lNum <= rNum;
      case ">":
        return lNum > rNum;
      case ">=":
        return lNum >= rNum;
      case "&&":
        return Boolean(left && right);
      case "||":
        return Boolean(left || right);
      default:
        return left;
    }
  }

  if (type === "UnaryExpression") {
    const op = exprNode.child(0)?.text.trim() ?? "";
    const valNode = findChildByType(exprNode, "Expression") ?? exprNode.child(1);
    const val = valNode ? evaluateScadExpression(valNode, scope, ctx) : 0;
    if (op === "!") return !val;
    if (op === "-") return Array.isArray(val) ? val.map((v) => -Number(v)) : -Number(val);
    if (op === "+") return Array.isArray(val) ? val.map((v) => Number(v)) : Number(val);
    return val;
  }

  if (type === "ConditionalExpression" || type === "TernaryExpression") {
    const exprs: ScadCstNode[] = [];
    for (let i = 0; i < exprNode.childCount; i++) {
      const c = exprNode.child(i);
      if (isExpressionChild(c)) {
        exprs.push(c);
      }
    }
    const cond = exprs[0] ? evaluateScadExpression(exprs[0], scope, ctx) : false;
    if (cond && exprs[1]) return evaluateScadExpression(exprs[1], scope, ctx);
    if (!cond && exprs[2]) return evaluateScadExpression(exprs[2], scope, ctx);
    return undefined;
  }

  if (type === "PostfixExpression") {
    const first = exprNode.child(0);
    if (!first) return undefined;

    const second = exprNode.child(1);
    if (second?.text === "[") {
      const target = evaluateScadExpression(first, scope, ctx);
      const idxNode = findChildByType(exprNode, "Expression") ?? exprNode.child(2);
      const idx = idxNode ? evaluateScadExpression(idxNode, scope, ctx) : 0;
      if (Array.isArray(target)) return target[Number(idx)];
      if (typeof target === "string") return target[Number(idx)];
      return undefined;
    }

    if (second?.text === ".") {
      const target = evaluateScadExpression(first, scope, ctx);
      const prop = exprNode.child(2)?.text.trim();
      if (Array.isArray(target)) {
        if (prop === "x") return target[0];
        if (prop === "y") return target[1];
        if (prop === "z") return target[2];
      }
      return undefined;
    }

    if (second?.text === "(") {
      const funcName = first.text.trim();
      const argListNode = findChildByType(exprNode, "ArgumentList");
      const args = evaluateArgumentList(argListNode, scope, ctx);

      // Built-in math functions (degrees for trig)
      const rad = (d: number) => (d * Math.PI) / 180;
      const deg = (r: number) => (r * 180) / Math.PI;
      const x = args.positional[0];
      const xNum = Number(x);
      const yNum = Number(args.positional[1]);
      const posNums = args.positional.map((v) => Number(v));

      switch (funcName) {
        case "sin":
          return Math.sin(rad(xNum));
        case "cos":
          return Math.cos(rad(xNum));
        case "tan":
          return Math.tan(rad(xNum));
        case "asin":
          return deg(Math.asin(xNum));
        case "acos":
          return deg(Math.acos(xNum));
        case "atan":
          return deg(Math.atan(xNum));
        case "atan2":
          return deg(Math.atan2(xNum, yNum));
        case "sqrt":
          return Math.sqrt(xNum);
        case "pow":
          return Math.pow(xNum, yNum);
        case "abs":
          return Math.abs(xNum);
        case "min":
          return Math.min(...posNums);
        case "max":
          return Math.max(...posNums);
        case "floor":
          return Math.floor(xNum);
        case "ceil":
          return Math.ceil(xNum);
        case "round":
          return Math.round(xNum);
        case "ln":
          return Math.log(xNum);
        case "log":
          return Math.log10(xNum);
        case "exp":
          return Math.exp(xNum);
        case "sign":
          return Math.sign(xNum);
        case "len":
          return Array.isArray(x) || typeof x === "string" ? x.length : 0;
        case "norm":
          return Array.isArray(x) ? Math.hypot(...x.map((v: ScadValue) => Number(v) || 0)) : Math.abs(Number(x) || 0);
        case "cross": {
          const b = args.positional[1];
          if (Array.isArray(x) && Array.isArray(b)) {
            if (x.length === 3 && b.length === 3) {
              return [
                Number(x[1]) * Number(b[2]) - Number(x[2]) * Number(b[1]),
                Number(x[2]) * Number(b[0]) - Number(x[0]) * Number(b[2]),
                Number(x[0]) * Number(b[1]) - Number(x[1]) * Number(b[0]),
              ];
            }
            if (x.length === 2 && b.length === 2) {
              return Number(x[0]) * Number(b[1]) - Number(x[1]) * Number(b[0]);
            }
          }
          return [0, 0, 0];
        }
        case "concat": {
          const out: ScadValue[] = [];
          for (const item of args.positional) {
            if (Array.isArray(item)) out.push(...item);
            else if (item !== undefined) out.push(item);
          }
          return out;
        }
        case "lookup": {
          const key = Number(x);
          const table = args.positional[1];
          if (!Array.isArray(table) || table.length === 0) return 0;
          const sorted = [...table]
            .filter((row): row is ScadValue[] => Array.isArray(row) && row.length >= 2)
            .sort((a, b) => Number(a[0]) - Number(b[0]));
          if (sorted.length === 0) return 0;
          const firstRow = sorted[0]!;
          const lastRow = sorted[sorted.length - 1]!;
          if (key <= Number(firstRow[0])) return Number(firstRow[1]);
          if (key >= Number(lastRow[0])) return Number(lastRow[1]);
          for (let i = 0; i < sorted.length - 1; i++) {
            const r0 = sorted[i]!;
            const r1 = sorted[i + 1]!;
            const x0 = Number(r0[0]);
            const y0 = Number(r0[1]);
            const x1 = Number(r1[0]);
            const y1 = Number(r1[1]);
            if (key >= x0 && key <= x1) {
              if (x1 === x0) return y0;
              return y0 + ((key - x0) / (x1 - x0)) * (y1 - y0);
            }
          }
          return 0;
        }
        case "str":
          return args.positional.map((v) => (v === undefined ? "undef" : String(v))).join("");
        case "chr":
          return args.positional
            .flat()
            .map((code) => String.fromCharCode(Number(code) || 0))
            .join("");
        case "ord":
          return typeof x === "string" && x.length > 0 ? x.charCodeAt(0) : undefined;
        case "search": {
          const matchVal = x;
          const target = args.positional[1];
          if (typeof matchVal === "string" && typeof target === "string") {
            const idx = target.indexOf(matchVal);
            return idx >= 0 ? [idx] : [];
          }
          if (Array.isArray(target)) {
            const indices: number[] = [];
            for (let i = 0; i < target.length; i++) {
              const elem = target[i];
              if (elem === matchVal || (Array.isArray(elem) && elem[0] === matchVal)) {
                indices.push(i);
                break;
              }
            }
            return indices;
          }
          return [];
        }
        case "version":
          return [2024, 1, 0];
        case "version_num":
          return 20240100;
        case "is_undef":
          return x === undefined;
        case "is_bool":
          return typeof x === "boolean";
        case "is_num":
          return typeof x === "number" && !Number.isNaN(x);
        case "is_string":
          return typeof x === "string";
        case "is_list":
          return Array.isArray(x);
        case "is_function":
          return typeof x === "function";
        case "rands": {
          const minVal = Number(x) || 0;
          const maxVal = Number(args.positional[1]) || 1;
          const count = Math.max(0, Math.floor(Number(args.positional[2]) || 0));
          let seed = Number(args.positional[3] ?? 12345) || 12345;
          const out: number[] = [];
          for (let i = 0; i < count; i++) {
            seed = (seed * 1664525 + 1013904223) >>> 0;
            const u = seed / 0xffffffff;
            out.push(minVal + u * (maxVal - minVal));
          }
          return out;
        }
      }

      const userFunc = scope.getFunc(funcName);
      if (userFunc) {
        if (ctx.callDepth >= ctx.maxCallDepth) {
          return undefined;
        }
        const fnScope = new Scope(userFunc.scope);
        for (let i = 0; i < userFunc.params.length; i++) {
          const p = userFunc.params[i]!;
          let v = args.positional[i];
          if (v === undefined && args.named.has(p)) v = args.named.get(p);
          if (v === undefined && userFunc.defaults.has(p)) v = userFunc.defaults.get(p);
          const defExpr = userFunc.defaultExprs?.get(p);
          if (v === undefined && defExpr) {
            v = evaluateScadExpression(defExpr, fnScope, ctx);
          }
          fnScope.setVar(p, v);
        }
        ctx.callDepth++;
        try {
          return evaluateScadExpression(userFunc.bodyNode, fnScope, ctx);
        } finally {
          ctx.callDepth--;
        }
      }
    }
  }

  if (type === "ParenthesizedExpression") {
    const inner = findChildByType(exprNode, "Expression");
    return inner ? evaluateScadExpression(inner, scope, ctx) : undefined;
  }

  return undefined;
}

/**
 * Evaluates an `ArgumentList` CST node into positional values and named `key = value` bindings.
 */
export function evaluateArgumentList(
  argListNode: ScadCstNode | null | undefined,
  scope: Scope,
  ctx: ExprEvalContext,
): { positional: ScadValue[]; named: Map<string, ScadValue> } {
  const positional: ScadValue[] = [];
  const named = new Map<string, ScadValue>();
  if (!argListNode) return { positional, named };

  for (let i = 0; i < argListNode.childCount; i++) {
    const arg = argListNode.child(i);
    if (!arg || arg.type !== "Argument") continue;

    const nameNode = findChildByType(arg, "IDENTIFIER");
    const exprNode = findChildByType(arg, "Expression") ?? findChildByType(arg, "PrimaryExpression");
    if (nameNode && exprNode && arg.childCount >= 3 && arg.child(1)?.text === "=") {
      named.set(nameNode.text.trim(), evaluateScadExpression(exprNode, scope, ctx));
    } else if (exprNode) {
      positional.push(evaluateScadExpression(exprNode, scope, ctx));
    }
  }

  return { positional, named };
}

/**
 * Parses a `ParameterList` CST node into ordered parameter names and evaluated default values.
 */
export function parseParameters(
  paramListNode: ScadCstNode | null | undefined,
  scope: Scope,
  ctx: ExprEvalContext,
): { params: string[]; defaults: Map<string, ScadValue>; defaultExprs: Map<string, ScadCstNode> } {
  const params: string[] = [];
  const defaults = new Map<string, ScadValue>();
  const defaultExprs = new Map<string, ScadCstNode>();
  if (!paramListNode) return { params, defaults, defaultExprs };

  for (let i = 0; i < paramListNode.childCount; i++) {
    const p = paramListNode.child(i);
    if (!p || p.type !== "Parameter") continue;

    const nameNode = findChildByType(p, "IDENTIFIER");
    const defNode = findChildByType(p, "Expression");
    if (nameNode) {
      const name = nameNode.text.trim();
      params.push(name);
      if (defNode) {
        defaultExprs.set(name, defNode);
        const evaluated = evaluateScadExpression(defNode, scope, ctx);
        if (evaluated !== undefined) {
          defaults.set(name, evaluated);
        }
      }
    }
  }

  return { params, defaults, defaultExprs };
}
