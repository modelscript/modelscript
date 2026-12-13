// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Compile-time symbolic expression evaluator (`evaluateArenaExpression`) over `DAEBuilder` arenas.
 */

import type { QueryDB, SymbolId } from "../../runtime.js";
import { BinOp, type DAEBuilder, ExprKind, UnaryOp, Variability } from "../wasm_dae.js";
import { evaluateArenaFunctionCall, executeArenaFunction } from "../wasm_statement_executor.js";
import { evalReduction, evaluateArrayBuiltin, evaluateBuiltinMathFunction } from "./builtins.js";
import {
  applyArenaBinaryOp,
  evalRawSubscriptIndex,
  evaluateSizeOrNdimsCall,
  resolveQueryDbSymbolValue,
  resolveRecordFieldAccess,
  resolveScalarizedArrayVariable,
} from "./symbolic_helpers.js";
import { tryEvaluateArenaExpressionWasm } from "./symbolic_wasm.js";
import { type ArenaValue, getSequenceElements, splitTopLevelIndices } from "./value_types.js";

/**
 * Recursively evaluates an expression tree stored in a {@link DAEBuilder} into a concrete {@link ArenaValue}.
 *
 * Supports scalar literals, complex name resolution (parameter overrides, inline `size(...)`
 * and bracketed array subscript names, dotted record field access, scalarized array reassembly
 * with multi-dimensional reshaping, cycle-guarded binding evaluation via `visitedVars`, and
 * fallback Salsa `QueryDB` workspace queries), unary/binary operators (including vector dot
 * products, matrix-matrix/matrix-vector multiplication, and element-wise broadcasting),
 * conditional `if`/`else`, intrinsic and user-defined function calls, array constructors,
 * ranges, 1-based subscripts, record objects, and multi-iterator array/reduction comprehensions.
 *
 * @param dae The DAE arena containing the expression node (`exprId`).
 * @param exprId The arena expression ID to evaluate (`< 0` returns `null`).
 * @param parameters Optional map of pre-evaluated parameter/iterator bindings by name.
 * @param db Optional Salsa `QueryDB` for resolving workspace symbols and CSV/modification values.
 * @param scopeId Optional lexical scope symbol ID for `db` queries.
 * @param visitedVars Set of variable indices currently being evaluated on the call stack (prevents infinite recursion on cyclic bindings).
 * @param onlyConstants If `true`, only `Variability.Constant` bindings are evaluated (skipping `Variability.Parameter`).
 * @param functionLookup Optional callback for evaluating user-defined or external functions by interned name ID.
 * @param callerDae Optional parent/caller `DAEBuilder` when evaluating expressions inside an inlined/called sub-context.
 * @param instancePrefix Optional hierarchical component prefix to prepend when looking up variables in `callerDae`.
 * @returns The evaluated {@link ArenaValue}, or `null` if the expression cannot be statically/symbolically reduced.
 */
export function evaluateArenaExpression(
  dae: DAEBuilder,
  exprId: number,
  parameters = new Map<string, ArenaValue>(),
  db?: QueryDB,
  scopeId?: SymbolId,
  visitedVars: Set<number> = new Set(),
  onlyConstants = false,
  functionLookup?: (funcNameId: number, args: ArenaValue[]) => ArenaValue | null,
  callerDae?: DAEBuilder,
  instancePrefix?: string,
): ArenaValue | null {
  if (exprId < 0) return null;

  const wasmVal = tryEvaluateArenaExpressionWasm(
    dae,
    exprId,
    parameters,
    db,
    scopeId,
    visitedVars,
    onlyConstants,
    functionLookup,
    callerDae,
    instancePrefix,
    evaluateArenaExpression,
  );
  if (wasmVal !== null) return wasmVal;

  const kind = dae.getExprKind(exprId);

  switch (kind) {
    // --- 1. Scalar Literals ---
    case ExprKind.RealLiteral:
      return dae.getExprRealValue(exprId);

    case ExprKind.IntLiteral:
      return dae.getExprData1(exprId);

    case ExprKind.BoolLiteral:
      return dae.getExprData1(exprId) !== 0;

    case ExprKind.StringLiteral:
      return dae.interner.resolve(dae.getExprData1(exprId)) ?? "";

    case ExprKind.EnumLiteral:
      return dae.getExprData1(exprId);

    // --- 2. Variable & Symbol Name Resolution ---
    case ExprKind.Name: {
      const name = dae.interner.resolve(dae.getExprData1(exprId));
      if (!name) return null;
      // 2a. Check explicit parameter/iterator bindings and slice token `:`.
      const paramVal = parameters.get(name);
      if (paramVal !== undefined) return paramVal;
      if (name === ":") return ":";
      // 2b. Handle stringified `size(v, dim)` references against parameter arrays.
      if (name.startsWith("size(") && name.endsWith(")")) {
        const inner = name.slice(5, -1).trim();
        const parts = inner.split(",").map((s) => s.trim());
        const vName = parts[0];
        const dNum = parts.length > 1 ? Number(parts[1]) : 1;
        if (vName && parameters.has(vName)) {
          const pVal = parameters.get(vName);
          if (Array.isArray(pVal)) {
            let cur: unknown = pVal;
            let d = 1;
            while (d < dNum && Array.isArray(cur) && cur.length > 0 && Array.isArray(cur[0])) {
              cur = cur[0];
              d++;
            }
            if (Array.isArray(cur)) return cur.length;
          }
        }
      }

      // 2c. Handle stringified subscripted names `arr[i, j]` by indexing into parameter arrays (1-based).
      const match = name.match(/^([^[\]]+)\[(.*)\]$/);
      if (match && match[1] && match[2]) {
        const root = match[1];
        const rawIndices = splitTopLevelIndices(match[2]);
        let rootVal: ArenaValue | null | undefined = parameters.get(root);
        if (rootVal === undefined && root.includes(".")) {
          const recRes = resolveRecordFieldAccess(
            dae,
            root,
            parameters,
            db,
            scopeId,
            visitedVars,
            onlyConstants,
            functionLookup,
            callerDae,
            instancePrefix,
            evaluateArenaExpression,
          );
          if (recRes.matched) rootVal = recRes.value;
        }
        if (rootVal === undefined && db && scopeId !== undefined) {
          rootVal = resolveQueryDbSymbolValue(db, scopeId, root, onlyConstants);
        }
        if (rootVal !== undefined && rootVal !== null && Array.isArray(rootVal)) {
          let current: ArenaValue = rootVal;
          let ok = true;
          for (const rawIdx of rawIndices) {
            const idxNum = evalRawSubscriptIndex(rawIdx, parameters, db, dae);
            if (idxNum !== undefined && Array.isArray(current) && idxNum >= 1 && idxNum <= current.length) {
              current = current[idxNum - 1] as ArenaValue;
            } else {
              ok = false;
              break;
            }
          }
          if (ok) return current;
        }
      }

      // 2d. Resolve hierarchical record field access (`recordVar.field1.field2`).
      const recordAccess = resolveRecordFieldAccess(
        dae,
        name,
        parameters,
        db,
        scopeId,
        visitedVars,
        onlyConstants,
        functionLookup,
        callerDae,
        instancePrefix,
        evaluateArenaExpression,
      );
      if (recordAccess.matched) return recordAccess.value;

      // 2e. Locate the variable in `dae` or fallback to `callerDae` (with or without `instancePrefix`).
      let effectiveName = name;
      let targetDae = dae;
      let vIdx = targetDae.getVarIdxByName(effectiveName);
      if (vIdx < 0 && !targetDae.hasArrayElements(effectiveName)) {
        const cDae = callerDae ?? dae.parentDae;
        if (cDae) {
          if (instancePrefix) {
            const prefixed = `${instancePrefix}.${name}`;
            if (cDae.getVarIdxByName(prefixed) >= 0 || cDae.hasArrayElements(prefixed)) {
              effectiveName = prefixed;
              vIdx = cDae.getVarIdxByName(prefixed);
              targetDae = cDae;
            }
          }
          if (vIdx < 0 && !targetDae.hasArrayElements(effectiveName)) {
            if (cDae.getVarIdxByName(name) >= 0 || cDae.hasArrayElements(name)) {
              effectiveName = name;
              vIdx = cDae.getVarIdxByName(name);
              targetDae = cDae;
            }
          }
        }
      }

      // 2f. Reassemble scalarized array elements (`x[1]`, `x[2]`, ...) into a (potentially reshaped N-D) array.
      if (vIdx < 0 && targetDae.hasArrayElements(effectiveName)) {
        return resolveScalarizedArrayVariable(
          targetDae,
          effectiveName,
          parameters,
          db,
          scopeId,
          visitedVars,
          onlyConstants,
          functionLookup,
          callerDae,
          instancePrefix,
          evaluateArenaExpression,
        );
      }

      // 2g. Evaluate scalar constant/parameter variable binding (guarded by `visitedVars` against cycles).
      if (vIdx >= 0) {
        const variability = targetDae.getVarVariability(vIdx);
        if (variability === Variability.Constant || (!onlyConstants && variability === Variability.Parameter)) {
          const bindingExprId = targetDae.getVarExpression(vIdx);
          if (typeof bindingExprId === "number" && bindingExprId >= 0) {
            if (visitedVars.has(vIdx)) return null;
            visitedVars.add(vIdx);
            try {
              const evalRes = evaluateArenaExpression(
                targetDae,
                bindingExprId,
                parameters,
                db,
                scopeId,
                visitedVars,
                onlyConstants,
                functionLookup,
                callerDae,
                instancePrefix,
              );
              if (evalRes !== null) return evalRes;
            } finally {
              visitedVars.delete(vIdx);
            }
          }
          return targetDae.getVarStartValue(vIdx);
        }
        if (targetDae.isVarFixed(vIdx)) {
          return targetDae.getVarStartValue(vIdx);
        }
      }

      // 2h. Fallback to Salsa `QueryDB` symbol resolution (constants, parameters, enums, extends overrides, records).
      if (db) {
        const qVal = resolveQueryDbSymbolValue(db, scopeId, name, onlyConstants);
        if (qVal !== null) return qVal;
      }

      return null;
    }

    // --- 3. Unary & Binary Operators ---
    case ExprKind.Unary: {
      const op = dae.getExprData1(exprId) as UnaryOp;
      const operand = evaluateArenaExpression(
        dae,
        dae.getExprLeft(exprId),
        parameters,
        db,
        scopeId,
        visitedVars,
        onlyConstants,
        functionLookup,
        callerDae,
        instancePrefix,
      );
      if (operand === null) return null;

      if (op === UnaryOp.Negate && typeof operand === "number") return -operand;
      if (op === UnaryOp.Not) {
        if (typeof operand === "boolean") return !operand;
        if (typeof operand === "number") return operand === 0;
      }
      return null;
    }

    case ExprKind.Binary: {
      const op = dae.getExprData1(exprId) as BinOp;
      const left = evaluateArenaExpression(
        dae,
        dae.getExprLeft(exprId),
        parameters,
        db,
        scopeId,
        visitedVars,
        onlyConstants,
        functionLookup,
        callerDae,
        instancePrefix,
      );
      const right = evaluateArenaExpression(
        dae,
        dae.getExprRight(exprId),
        parameters,
        db,
        scopeId,
        visitedVars,
        onlyConstants,
        functionLookup,
        callerDae,
        instancePrefix,
      );
      if (left === null || right === null) return null;

      if (
        Array.isArray(left) ||
        Array.isArray(right) ||
        (typeof left === "number" && typeof right === "number") ||
        (typeof left === "string" && typeof right === "string")
      ) {
        const res = applyArenaBinaryOp(left, right, op);
        if (res !== null) return res;
      }

      if (
        (typeof left === "boolean" || typeof left === "number") &&
        (typeof right === "boolean" || typeof right === "number")
      ) {
        const lBool = typeof left === "boolean" ? left : left !== 0;
        const rBool = typeof right === "boolean" ? right : right !== 0;
        switch (op) {
          case BinOp.And:
            return lBool && rBool;
          case BinOp.Or:
            return lBool || rBool;
          case BinOp.Eq:
            if (typeof left === "boolean" || typeof right === "boolean") return lBool === rBool;
            break;
          case BinOp.Neq:
            if (typeof left === "boolean" || typeof right === "boolean") return lBool !== rBool;
            break;
        }
      }
      return null;
    }

    // --- 4. Conditional & Function Call Evaluation ---
    case ExprKind.IfElse: {
      const cond = evaluateArenaExpression(
        dae,
        dae.getExprData1(exprId),
        parameters,
        db,
        scopeId,
        visitedVars,
        onlyConstants,
        functionLookup,
        callerDae,
        instancePrefix,
      );
      if (typeof cond === "boolean" || typeof cond === "number") {
        const condBool = typeof cond === "boolean" ? cond : cond !== 0;
        return condBool
          ? evaluateArenaExpression(
              dae,
              dae.getExprLeft(exprId),
              parameters,
              db,
              scopeId,
              visitedVars,
              onlyConstants,
              functionLookup,
              callerDae,
              instancePrefix,
            )
          : evaluateArenaExpression(
              dae,
              dae.getExprRight(exprId),
              parameters,
              db,
              scopeId,
              visitedVars,
              onlyConstants,
              functionLookup,
              callerDae,
              instancePrefix,
            );
      }
      return null;
    }

    case ExprKind.Call: {
      const funcName = dae.interner.resolve(dae.getExprData1(exprId));
      if (!funcName) return null;
      const argCount = dae.getExprRight(exprId);
      const firstArg = dae.getExprLeft(exprId);
      const argIds = getSequenceElements(dae, exprId, argCount, firstArg);

      // 4a. Unwrap synthetic cast pseudo-calls (`/*Real*/(x)`, `/*Integer*/(x)`).
      if (
        (funcName === "/*Real*/" ||
          funcName.startsWith("/*Real[") ||
          funcName === "/*Integer*/" ||
          funcName.startsWith("/*Integer[")) &&
        argCount === 1
      ) {
        const firstArgId = argIds[0];
        if (firstArgId !== undefined) {
          return evaluateArenaExpression(
            dae,
            firstArgId,
            parameters,
            db,
            scopeId,
            visitedVars,
            onlyConstants,
            functionLookup,
            callerDae,
            instancePrefix,
          );
        }
      }

      // 4b. Structural dimension query intrinsics (`size` and `ndims`) inspected before
      // eager argument evaluation so array variables/calls/constructors need not be fully evaluated.
      if ((funcName === "size" || funcName === "ndims") && argCount >= 1) {
        const dimRes = evaluateSizeOrNdimsCall(
          dae,
          funcName,
          argIds,
          argCount,
          parameters,
          db,
          scopeId,
          visitedVars,
          onlyConstants,
          functionLookup,
          callerDae,
          instancePrefix,
          evaluateArenaExpression,
        );
        if (dimRes.matched) return dimRes.value;
      }

      // 4c. Eagerly evaluate all call arguments; fall back to callee scope for inlined defaults when needed.
      const cleanNamePre = funcName.replace(/^\.+/, "");
      const shortNamePre = cleanNamePre.includes(".")
        ? cleanNamePre.slice(cleanNamePre.lastIndexOf(".") + 1)
        : cleanNamePre;
      const rootDaePre = callerDae ?? dae.parentDae;
      const calleeArenaPre =
        dae.functions?.get(dae.getExprData1(exprId)) ??
        dae.getFunction?.(dae.getExprData1(exprId)) ??
        dae.getFunction?.(funcName) ??
        dae.getFunction?.(cleanNamePre) ??
        dae.getFunction?.(shortNamePre) ??
        rootDaePre?.functions?.get(dae.getExprData1(exprId)) ??
        rootDaePre?.getFunction?.(funcName) ??
        rootDaePre?.getFunction?.(cleanNamePre) ??
        rootDaePre?.getFunction?.(shortNamePre);
      const calleeMeta = calleeArenaPre as
        (DAEBuilder & { db?: QueryDB; enclosingScopeId?: SymbolId; symId?: SymbolId }) | undefined;
      const calleeDb = db ?? calleeMeta?.db;
      const calleeScopeId =
        calleeMeta?.enclosingScopeId ??
        (calleeMeta?.symId !== undefined
          ? (calleeDb?.symbol(calleeMeta.symId)?.parentId ?? calleeMeta.symId)
          : undefined);
      const args = argIds.map((id) => {
        const v = evaluateArenaExpression(
          dae,
          id,
          parameters,
          db,
          scopeId,
          visitedVars,
          onlyConstants,
          functionLookup,
          callerDae,
          instancePrefix,
        );
        if (v === null && calleeDb && calleeScopeId !== undefined && calleeScopeId !== scopeId) {
          return evaluateArenaExpression(
            dae,
            id,
            parameters,
            calleeDb,
            calleeScopeId,
            visitedVars,
            onlyConstants,
            functionLookup,
            callerDae,
            instancePrefix,
          );
        }
        return v;
      });
      if (args.some((a) => a === null)) return null;

      // 4d. Dispatch to built-in math, integer division (`div`/`rem`/`mod`), type conversion,
      // `homotopy` continuation blending, `smooth`, array built-ins, or user-defined `functionLookup`.
      const cleanMathName = funcName.replace(/^(Modelica\.)?Math\./, "");
      const mathRes = evaluateBuiltinMathFunction(cleanMathName, args as ArenaValue[]);
      if (mathRes !== undefined) return mathRes;
      if (funcName === "div" && typeof args[0] === "number" && typeof args[1] === "number") {
        return args[1] !== 0 ? Math.trunc(args[0] / args[1]) : null;
      }
      if (funcName === "rem" && typeof args[0] === "number" && typeof args[1] === "number") {
        return args[1] !== 0 ? args[0] - Math.trunc(args[0] / args[1]) * args[1] : null;
      }
      if (funcName === "mod" && typeof args[0] === "number" && typeof args[1] === "number") {
        return args[1] !== 0 ? args[0] - Math.floor(args[0] / args[1]) * args[1] : null;
      }
      if (funcName === "String") return String(args[0]);
      if (funcName === "noEvent" && args.length === 1) return args[0]!;
      if (funcName === "Real" && args.length === 1) return args[0]!;
      if (funcName === "Integer" && args.length === 1) {
        if (typeof args[0] === "number") return Math.floor(args[0]);
        return args[0]!;
      }
      if (
        funcName === "homotopy" &&
        args.length >= 2 &&
        typeof dae?.homotopyLambda === "number" &&
        dae.homotopyLambda < 1.0
      ) {
        const lambda = Math.max(0, Math.min(1, dae.homotopyLambda));
        const actualVal = typeof args[0] === "number" ? args[0] : 0;
        const simplifiedVal = typeof args[1] === "number" ? args[1] : 0;
        return lambda * actualVal + (1.0 - lambda) * simplifiedVal;
      }
      if (funcName === "homotopy" && args.length >= 1) return args[0]!;
      if (funcName === "smooth" && args.length >= 2) return args[1]!;

      const arrayResult = evaluateArrayBuiltin(funcName, args as ArenaValue[]);
      if (arrayResult !== undefined) return arrayResult;

      if (
        (funcName === "Modelica.ComplexMath.fromPolar" ||
          funcName === "ComplexMath.fromPolar" ||
          funcName === "fromPolar") &&
        typeof args[0] === "number" &&
        typeof args[1] === "number"
      ) {
        return {
          __kind: "object" as const,
          fields: new Map<string, ArenaValue>([
            ["re", args[0] * Math.cos(args[1])],
            ["im", args[0] * Math.sin(args[1])],
          ]),
        };
      }

      const funcNameId = dae.getExprData1(exprId);
      if (functionLookup) {
        const userFuncResult = functionLookup(funcNameId, args as ArenaValue[]);
        if (userFuncResult !== null) {
          const fnDae = dae.functions.get(funcNameId);
          if (fnDae && Array.isArray(userFuncResult)) {
            let outCount = 0;
            for (let i = 0; i < fnDae.varCount; i++) {
              if (fnDae.getVarCausality(i) === 2 /* Output */) outCount++;
            }
            if (outCount > 1 && userFuncResult.length > 0) {
              return userFuncResult[0] as ArenaValue;
            }
          }
          return userFuncResult;
        }
      }

      if (calleeArenaPre && !calleeArenaPre.externalDecl) {
        if (!calleeArenaPre.parentDae) {
          calleeArenaPre.parentDae = rootDaePre ?? dae;
        }
        const cevalRes = evaluateArenaFunctionCall(rootDaePre ?? dae, funcNameId, args as ArenaValue[], db, scopeId);
        if (cevalRes !== null && cevalRes !== undefined) {
          if (typeof cevalRes === "number" && Number.isFinite(cevalRes)) return cevalRes;
          if (typeof cevalRes === "boolean" || typeof cevalRes === "string" || Array.isArray(cevalRes)) {
            return cevalRes as ArenaValue;
          }
        }
        if (args.every((a) => typeof a === "number" || typeof a === "boolean")) {
          const numArgs = args.map((a) => (typeof a === "boolean" ? (a ? 1 : 0) : (a as number)));
          const res = executeArenaFunction(calleeArenaPre, numArgs);
          if (res !== null && Number.isFinite(res)) return res;
        }
      }

      return null;
    }

    case ExprKind.Negate: {
      const childId = dae.getExprLeft(exprId);
      const childVal = evaluateArenaExpression(
        dae,
        childId,
        parameters,
        db,
        scopeId,
        visitedVars,
        onlyConstants,
        functionLookup,
        callerDae,
        instancePrefix,
      );
      if (typeof childVal === "number") return -childVal;
      return null;
    }

    // Dynamic state derivatives `der(x)` and discrete `pre(x)` have no static value.
    case ExprKind.Der:
    case ExprKind.Pre:
      return null;

    // --- 5. Array Constructors, Ranges, Subscripts, Objects & Comprehensions ---
    case ExprKind.ArrayCtor: {
      const count = dae.getExprData1(exprId);
      const firstElem = dae.getExprLeft(exprId);
      const elemIds = getSequenceElements(dae, exprId, count, firstElem);
      const elements = elemIds.map((id) =>
        evaluateArenaExpression(
          dae,
          id,
          parameters,
          db,
          scopeId,
          visitedVars,
          onlyConstants,
          functionLookup,
          callerDae,
          instancePrefix,
        ),
      );
      if (elements.some((e) => e === null)) return null;
      return elements as ArenaValue[];
    }

    case ExprKind.Subscript: {
      const baseId = dae.getExprData1(exprId);
      const base = evaluateArenaExpression(
        dae,
        baseId,
        parameters,
        db,
        scopeId,
        visitedVars,
        onlyConstants,
        functionLookup,
        callerDae,
        instancePrefix,
      );
      if (!Array.isArray(base)) {
        return null;
      }

      const idxCount = dae.getExprRight(exprId);
      const firstIdx = dae.getExprLeft(exprId);
      const idxIds = getSequenceElements(dae, exprId, idxCount, firstIdx);

      // Apply 1-based Modelica subscript indices across each dimension.
      let current: ArenaValue = base;
      for (const id of idxIds) {
        if (!Array.isArray(current)) {
          return null;
        }
        const idx = evaluateArenaExpression(
          dae,
          id,
          parameters,
          db,
          scopeId,
          visitedVars,
          onlyConstants,
          functionLookup,
          callerDae,
          instancePrefix,
        );
        if (typeof idx !== "number" || idx < 1 || idx > current.length) {
          return null;
        }
        current = current[idx - 1] as ArenaValue;
      }
      return current;
    }

    case ExprKind.Object: {
      const fieldCount = dae.getExprData1(exprId);
      const fields = new Map<string, ArenaValue>();
      if (fieldCount > 0) {
        const firstName = dae.interner.resolve(dae.getExprRight(exprId));
        const firstVal = evaluateArenaExpression(
          dae,
          dae.getExprLeft(exprId),
          parameters,
          db,
          scopeId,
          visitedVars,
          onlyConstants,
          functionLookup,
          callerDae,
          instancePrefix,
        );
        if (firstName && firstVal !== null) fields.set(firstName, firstVal);
        for (let i = 1; i < fieldCount; i++) {
          const fieldName = dae.interner.resolve(dae.getExprData1(exprId + i));
          const fieldVal = evaluateArenaExpression(
            dae,
            dae.getExprLeft(exprId + i),
            parameters,
            db,
            scopeId,
            visitedVars,
            onlyConstants,
            functionLookup,
            callerDae,
            instancePrefix,
          );
          if (fieldName && fieldVal !== null) fields.set(fieldName, fieldVal);
        }
      }
      return { __kind: "object" as const, fields };
    }

    case ExprKind.Comprehension: {
      const cfn = dae.interner.resolve(dae.getExprData1(exprId)) ?? "array";
      const bodyId = dae.getExprLeft(exprId);
      const iterCount = dae.getExprRight(exprId);
      if (iterCount <= 0) return null;

      // Evaluate each comprehension iterator's range expression upfront.
      const iters: { varName: string; values: ArenaValue[] }[] = [];
      for (let i = 0; i < iterCount; i++) {
        const iterNodeId = exprId + 1 + i;
        const iterVarName = dae.interner.resolve(dae.getExprData1(iterNodeId));
        const rangeExprId = dae.getExprLeft(iterNodeId);
        if (!iterVarName || rangeExprId < 0) return null;
        const rangeVal = evaluateArenaExpression(
          dae,
          rangeExprId,
          parameters,
          db,
          scopeId,
          visitedVars,
          onlyConstants,
          functionLookup,
          callerDae,
          instancePrefix,
        );
        if (!Array.isArray(rangeVal)) return null;
        iters.push({ varName: iterVarName, values: rangeVal });
      }

      // Recursively bind each iterator variable in `parameters` (restoring shadowed values in `finally`)
      // to construct nested comprehension arrays or reduction inputs (`sum`/`product`/`min`/`max`).
      const evalIterDepth = (depth: number): ArenaValue[] | null => {
        const iter = iters[depth]!;
        const prev = parameters.get(iter.varName);
        const res: ArenaValue[] = [];
        try {
          for (const v of iter.values) {
            parameters.set(iter.varName, v);
            if (depth + 1 < iters.length) {
              const sub = evalIterDepth(depth + 1);
              if (sub === null) return null;
              res.push(sub);
            } else {
              const bodyVal = evaluateArenaExpression(
                dae,
                bodyId,
                parameters,
                db,
                scopeId,
                visitedVars,
                onlyConstants,
                functionLookup,
                callerDae,
                instancePrefix,
              );
              if (bodyVal === null) return null;
              res.push(bodyVal);
            }
          }
        } finally {
          if (prev !== undefined) parameters.set(iter.varName, prev);
          else parameters.delete(iter.varName);
        }
        return res;
      };

      const compArray = evalIterDepth(0);
      if (compArray === null) return null;
      if (cfn === "array" || cfn === "{}") return compArray;
      if (cfn === "sum" || cfn === "product" || cfn === "min" || cfn === "max") {
        return evalReduction([compArray], cfn);
      }
      return compArray;
    }

    case ExprKind.PartialFunc: {
      const pfName = dae.interner.resolve(dae.getExprData1(exprId)) ?? "";
      const firstArg = dae.getExprLeft(exprId);
      const argCount = dae.getExprRight(exprId);
      const boundArgs: ArenaValue[] = [];
      if (argCount > 0 && firstArg >= 0) {
        const argIds = getSequenceElements(dae, exprId, argCount, firstArg);
        for (const aid of argIds) {
          const v = evaluateArenaExpression(
            dae,
            aid,
            parameters,
            db,
            scopeId,
            visitedVars,
            onlyConstants,
            functionLookup,
            callerDae,
            instancePrefix,
          );
          if (v === null) return null;
          boundArgs.push(v);
        }
      }
      return {
        __kind: "object",
        fields: new Map<string, ArenaValue>([
          ["__partialFunc", pfName],
          ["__boundArgs", boundArgs],
        ]),
      };
    }
    case ExprKind.Range: {
      const startVal = evaluateArenaExpression(
        dae,
        dae.getExprData1(exprId),
        parameters,
        db,
        scopeId,
        visitedVars,
        onlyConstants,
        functionLookup,
        callerDae,
        instancePrefix,
      );
      const stepId = dae.getExprLeft(exprId);
      const stepVal =
        stepId >= 0 && stepId !== 0xffffffff
          ? evaluateArenaExpression(
              dae,
              stepId,
              parameters,
              db,
              scopeId,
              visitedVars,
              onlyConstants,
              functionLookup,
              callerDae,
              instancePrefix,
            )
          : 1;
      const stopVal = evaluateArenaExpression(
        dae,
        dae.getExprRight(exprId),
        parameters,
        db,
        scopeId,
        visitedVars,
        onlyConstants,
        functionLookup,
        callerDae,
        instancePrefix,
      );
      if (typeof startVal === "number" && typeof stepVal === "number" && typeof stopVal === "number" && stepVal !== 0) {
        const arr: number[] = [];
        if (stepVal > 0) {
          for (let rv = startVal; rv <= stopVal + 1e-12; rv += stepVal) {
            arr.push(rv);
            if (arr.length > 65536) return null;
          }
        } else {
          for (let rv = startVal; rv >= stopVal - 1e-12; rv += stepVal) {
            arr.push(rv);
            if (arr.length > 65536) return null;
          }
        }
        return arr;
      }
      return null;
    }
  }

  return null;
}
