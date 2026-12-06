// SPDX-License-Identifier: AGPL-3.0-or-later
/* eslint-disable @typescript-eslint/no-implied-eval */

import type { QueryDB, SymbolId } from "../../runtime.js";
import { evaluateMslCFunction, isMslCFunction } from "../../util/msl_ffi.js";
import { DAEBuilder, ExprKind, VarType } from "../wasm_dae.js";
import { evaluateArenaExpression, isArenaObject, type ArenaValue } from "../wasm_evaluator.js";
import { executeArenaCEvalStatements } from "./ceval_statements.js";
import {
  ArenaCEvalBreakSignal,
  ArenaCEvalReturnSignal,
  collectExprVarNames,
  createDefaultArray,
  enterCallDepth,
  exitCallDepth,
  getArrayFields,
  MAX_CALL_DEPTH,
  type DiagnosticError,
} from "./shared.js";

/**
 * Look up the synthesized record constructor DAEBuilder for a given record type name
 * or function name across the current function arena and parent/caller DAE arenas.
 */
export function lookupRecordConstructorArena(
  arena: DAEBuilder,
  typeOrFnName: string,
  callerDae?: DAEBuilder,
  visited = new Set<string>(),
): DAEBuilder | undefined {
  let start = 0;
  while (start < typeOrFnName.length && typeOrFnName.charCodeAt(start) === 46 /* '.' */) {
    start++;
  }
  let cleanName = typeOrFnName.slice(start);
  const constructorSuffix = ".'constructor'.";
  const cIdx = cleanName.indexOf(constructorSuffix);
  if (cIdx !== -1) {
    cleanName = cleanName.slice(0, cIdx);
  }
  if (!cleanName || visited.has(cleanName)) return undefined;
  visited.add(cleanName);

  const leafName = cleanName.includes(".") ? cleanName.split(".").pop()! : cleanName;
  const searchDaes: DAEBuilder[] = [];
  const addDae = (d: DAEBuilder | undefined) => {
    if (d && !searchDaes.includes(d)) searchDaes.push(d);
  };
  addDae(arena);
  addDae(callerDae);
  addDae(arena.parentDae);
  addDae(callerDae?.parentDae);

  const arenaName = (arena.name || "").replace(/^\.+/, "");
  const pkgPrefix = arenaName.includes(".") ? arenaName.slice(0, arenaName.lastIndexOf(".")) : undefined;

  const exactCandidates = [cleanName];
  if (pkgPrefix) {
    exactCandidates.push(`${pkgPrefix}.${cleanName}`);
    if (leafName !== cleanName) exactCandidates.push(`${pkgPrefix}.${leafName}`);
  }
  if (leafName !== cleanName) exactCandidates.push(leafName);

  const checkCandidateFn = (fn: DAEBuilder | undefined): DAEBuilder | undefined => {
    if (!fn) return undefined;
    if (fn.description?.includes("record constructor")) return fn;
    for (let vi = 0; vi < fn.varCount; vi++) {
      if (!fn.isVarRemoved(vi) && fn.getVarCausality(vi) === 2 /* Output */) {
        const outCustom = fn.getVarCustomType(vi);
        if (outCustom) {
          const resolved = lookupRecordConstructorArena(fn, outCustom, callerDae ?? arena, visited);
          if (resolved) return resolved;
        }
      }
    }
    return undefined;
  };

  for (const cand of exactCandidates) {
    for (const sDae of searchDaes) {
      const found = checkCandidateFn(sDae.getFunction(cand));
      if (found) return found;
    }
  }

  if (pkgPrefix) {
    for (const sDae of searchDaes) {
      for (const fn of sDae.functions.values()) {
        if (!fn.description?.includes("record constructor")) continue;
        const fName = (fn.name || "").replace(/^\.+/, "");
        if (
          fName === `${pkgPrefix}.${leafName}` ||
          (fName.startsWith(`${pkgPrefix}.`) && fName.endsWith(`.${leafName}`))
        ) {
          return fn;
        }
      }
    }
  }

  for (const sDae of searchDaes) {
    for (const fn of sDae.functions.values()) {
      if (!fn.description?.includes("record constructor")) continue;
      const fName = (fn.name || "").replace(/^\.+/, "");
      if (
        fName === cleanName ||
        fName === leafName ||
        (cleanName.includes(".") && fName.endsWith(`.${cleanName}`)) ||
        fName.endsWith(`.${leafName}`)
      ) {
        return fn;
      }
    }
  }

  for (const sDae of searchDaes) {
    for (const fn of sDae.functions.values()) {
      if (fn.description?.includes("record constructor")) continue;
      const fName = (fn.name || "").replace(/^\.+/, "");
      if (fName === cleanName || (cleanName.includes(".") && fName.endsWith(`.${cleanName}`))) {
        const found = checkCandidateFn(fn);
        if (found) return found;
      }
    }
  }

  return undefined;
}

const BUILTIN_MATH: Record<string, (...args: number[]) => number> = {
  sqrt: Math.sqrt,
  sin: Math.sin,
  cos: Math.cos,
  tan: Math.tan,
  asin: Math.asin,
  acos: Math.acos,
  atan: Math.atan,
  atan2: Math.atan2,
  sinh: Math.sinh,
  cosh: Math.cosh,
  tanh: Math.tanh,
  exp: Math.exp,
  log: Math.log,
  log10: Math.log10,
  ceil: Math.ceil,
  floor: Math.floor,
  abs: Math.abs,
  sign: Math.sign,
};

const C_MATH: Record<string, (...args: number[]) => number> = {
  sin: Math.sin,
  cos: Math.cos,
  tan: Math.tan,
  asin: Math.asin,
  acos: Math.acos,
  atan: Math.atan,
  atan2: Math.atan2,
  sinh: Math.sinh,
  cosh: Math.cosh,
  tanh: Math.tanh,
  exp: Math.exp,
  log: Math.log,
  log10: Math.log10,
  sqrt: Math.sqrt,
  ceil: Math.ceil,
  floor: Math.floor,
  fabs: Math.abs,
  abs: Math.abs,
  pow: Math.pow,
  fmod: (a: number, b: number) => a % b,
};

function splitTopLevelCommas(s: string): string[] {
  const res: string[] = [];
  let depth = 0;
  let cur = "";
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]!;
    if (ch === "(" || ch === "[" || ch === "{") depth++;
    else if (ch === ")" || ch === "]" || ch === "}") depth--;
    if (ch === "," && depth === 0) {
      res.push(cur.trim());
      cur = "";
    } else {
      cur += ch;
    }
  }
  if (cur.trim()) res.push(cur.trim());
  return res;
}

function evaluateExternalCDecl(funcArena: DAEBuilder, env: Map<string, ArenaValue>): boolean {
  const extDecl = funcArena.externalDecl!.trim();
  const extMatch = extDecl.match(/^(?:external(?:\s+"[^"]+")?\s+)?(?:(\w+)\s*=\s*)?(\w+)\s*\((.*)\)\s*;?$/);
  if (!extMatch) return false;

  const [, outName, cFuncName, argList] = extMatch;
  const cArgNames = argList ? splitTopLevelCommas(argList) : [];
  const extInclude = funcArena.externalInclude ?? "";

  if (cFuncName && C_MATH[cFuncName]) {
    const fn = C_MATH[cFuncName]!;
    const resolvedArgs = cArgNames.map((argName) => {
      const v = env.get(argName);
      return typeof v === "number" ? v : 0;
    });
    const cResult = fn(...resolvedArgs);
    if (outName) env.set(outName, cResult);
    return true;
  }

  if (cFuncName && isMslCFunction(cFuncName)) {
    const resolvedArgs = cArgNames.map((argName) => env.get(argName));
    const cResult = evaluateMslCFunction(cFuncName, resolvedArgs);
    if (outName && cResult !== null) env.set(outName, cResult as ArenaValue);
    return true;
  }

  if (cFuncName === "dgetrf" && cArgNames.length >= 6) {
    const luName = cArgNames[2]!;
    const pivotsName = cArgNames[4]!;
    const infoName = cArgNames[5]!;
    const luIn = env.get(luName);
    const firstRow = Array.isArray(luIn) ? luIn[0] : undefined;
    if (!Array.isArray(luIn) || luIn.length === 0 || !Array.isArray(firstRow)) return false;

    const M = luIn.length;
    const N = firstRow.length;
    const K = Math.min(M, N);
    const lu: number[][] = luIn.map((row) => [...(row as number[])]);
    const pivots = new Array(K).fill(0);
    let info = 0;
    for (let j = 0; j < K; j++) {
      let jp = j;
      let maxVal = Math.abs(lu[j]![j]!);
      for (let i = j + 1; i < M; i++) {
        const v = Math.abs(lu[i]![j]!);
        if (v > maxVal) {
          maxVal = v;
          jp = i;
        }
      }
      pivots[j] = jp + 1;
      if (lu[jp]![j]! !== 0) {
        if (jp !== j) {
          const tmp = lu[j]!;
          lu[j] = lu[jp]!;
          lu[jp] = tmp;
        }
        for (let i = j + 1; i < M; i++) {
          lu[i]![j]! /= lu[j]![j]!;
        }
      } else if (info === 0) {
        info = j + 1;
      }
      for (let i = j + 1; i < M; i++) {
        for (let k = j + 1; k < N; k++) {
          lu[i]![k]! -= lu[i]![j]! * lu[j]![k]!;
        }
      }
    }
    env.set(luName, lu);
    env.set(pivotsName, pivots);
    env.set(infoName, info);
    return true;
  }

  if (cFuncName === "dgetri" && cArgNames.length >= 4) {
    const invName = cArgNames[1]!;
    const pivotsName = cArgNames[3]!;
    const infoName = cArgNames[6];
    const invIn = env.get(invName);
    const pivots = env.get(pivotsName);
    if (!Array.isArray(invIn) || invIn.length === 0 || !Array.isArray(invIn[0]) || !Array.isArray(pivots)) {
      return false;
    }

    const N = invIn.length;
    const inv: number[][] = invIn.map((row) => [...(row as number[])]);
    let info = 0;
    for (let j = 0; j < N; j++) {
      if (inv[j]![j] === 0) {
        info = j + 1;
        break;
      }
      inv[j]![j] = 1.0 / inv[j]![j]!;
      const ajj = -inv[j]![j]!;
      for (let k = 0; k < j; k++) {
        const temp = inv[k]![j]!;
        for (let i = 0; i < k; i++) {
          inv[i]![j]! += temp * inv[i]![k]!;
        }
        inv[k]![j]! *= inv[k]![k]!;
      }
      for (let i = 0; i < j; i++) {
        inv[i]![j]! *= ajj;
      }
    }
    if (info === 0) {
      const work = new Array(N).fill(0.0);
      for (let j = N - 2; j >= 0; j--) {
        for (let i = j + 1; i < N; i++) {
          work[i] = inv[i]![j]!;
          inv[i]![j] = 0.0;
        }
        for (let k = j + 1; k < N; k++) {
          for (let i = 0; i < N; i++) {
            inv[i]![j]! -= inv[i]![k]! * work[k]!;
          }
        }
      }
      for (let j = N - 2; j >= 0; j--) {
        const jp = Number(pivots[j] ?? j + 1) - 1;
        if (jp !== j && jp >= 0 && jp < N) {
          for (let i = 0; i < N; i++) {
            const tmp = inv[i]![j]!;
            inv[i]![j] = inv[i]![jp]!;
            inv[i]![jp] = tmp;
          }
        }
      }
    }
    env.set(invName, inv);
    if (infoName) env.set(infoName, info);
    return true;
  }

  if (cFuncName && extInclude) {
    const macroRe = new RegExp(`#define\\s+${cFuncName}\\s*\\(([^)]*)\\)\\s*([^\\r\\n]+)`);
    const macroMatch = extInclude.match(macroRe);
    if (macroMatch && outName) {
      const macroParams = macroMatch[1]!
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      let exprStr = macroMatch[2]!.replace(/\(\s*(?:modelica_integer|modelica_real|double|int|long)\s*\)/g, "").trim();
      for (let pIdx = 0; pIdx < macroParams.length; pIdx++) {
        const pName = macroParams[pIdx]!;
        const actualArg = cArgNames[pIdx];
        const argVal = actualArg ? env.get(actualArg) : undefined;
        if (typeof argVal !== "number") return false;
        exprStr = exprStr.replace(new RegExp(`\\b${pName}\\b`, "g"), String(argVal));
      }
      if (/^[0-9.+\-*/()\s]+$/.test(exprStr)) {
        const resVal = Function(`"use strict"; return (${exprStr});`)();
        if (typeof resVal === "number" && !Number.isNaN(resVal)) {
          const outIdx = funcArena.getVarIdxByName(outName);
          const isIntOut = outIdx >= 0 && funcArena.getVarType(outIdx) === VarType.Integer;
          env.set(outName, isIntOut ? Math.trunc(resVal) : resVal);
          return true;
        }
        return false;
      }
      return false;
    }

    const voidFnRe = new RegExp(`void\\s+${cFuncName}\\s*\\(([^)]*)\\)\\s*\\{([\\s\\S]*?)\\}`);
    const voidMatch = extInclude.match(voidFnRe);
    if (voidMatch) {
      const rawDecls = splitTopLevelCommas(voidMatch[1]!);
      const formalToActual = new Map<string, string>();
      for (let pIdx = 0; pIdx < rawDecls.length; pIdx++) {
        const decl = rawDecls[pIdx]!.trim()
          .replace(/\[[^\][]*\]$/, "")
          .trimEnd();
        const idMatch = decl.match(/\b([a-zA-Z_]\w*)$/);
        if (idMatch && cArgNames[pIdx]) {
          formalToActual.set(idMatch[1]!, cArgNames[pIdx]!);
        }
      }
      const body = voidMatch[2]!;
      let assignedAny = false;
      const stmts = body.split(";");
      for (const stmt of stmts) {
        const trimmedStmt = stmt.trim();
        if (!trimmedStmt) continue;
        const eqIdx = trimmedStmt.indexOf("=");
        if (eqIdx === -1) continue;
        const lhs = trimmedStmt.slice(0, eqIdx).trim();
        const lhsMatch = /^([a-zA-Z_]\w*)\s*\[\s*(\d+)\s*\]$/.exec(lhs);
        if (!lhsMatch) continue;
        const formalArr = lhsMatch[1]!;
        const idx = Number(lhsMatch[2]!);
        let rhs = trimmedStmt.slice(eqIdx + 1).trim();
        const actualArrName = formalToActual.get(formalArr) ?? formalArr;
        const arrVal = env.get(actualArrName);
        if (!Array.isArray(arrVal)) return false;
        for (const [fName, aName] of formalToActual.entries()) {
          const v = env.get(aName);
          if (typeof v === "number") {
            rhs = rhs.replace(new RegExp(`\\b${fName}\\b`, "g"), String(v));
          }
        }
        if (/^[0-9.+\-*/()\s]+$/.test(rhs)) {
          const val = Function(`"use strict"; return (${rhs});`)();
          if (typeof val === "number" && !Number.isNaN(val)) {
            arrVal[idx] = val;
            assignedAny = true;
          }
        }
      }
      return assignedAny;
    }
  }

  return false;
}

/**
 * Evaluate a user-defined function inside the compile-time context.
 */
export function evaluateArenaFunctionCall(
  dae: DAEBuilder,
  funcNameId: number,
  argValues: ArenaValue[],
  db?: QueryDB,
  scopeId?: SymbolId,
): ArenaValue | null {
  const rawFuncName = dae.interner.resolve(funcNameId) ?? "";
  const funcName = rawFuncName.replace(/^\.+/, "");
  if (isMslCFunction(funcName)) {
    return evaluateMslCFunction(funcName, argValues);
  }

  const baseFn = funcName.replace(/^Modelica\.Math\./, "");
  if (BUILTIN_MATH[baseFn] && argValues.every((a) => typeof a === "number")) {
    return BUILTIN_MATH[baseFn]!(...(argValues as number[]));
  }

  let funcArena = dae.functions.get(funcNameId) ?? dae.getFunction(funcNameId) ?? dae.getFunction(funcName);
  if (!funcArena && dae.parentDae) {
    funcArena =
      dae.parentDae.functions.get(funcNameId) ??
      dae.parentDae.getFunction(funcNameId) ??
      dae.parentDae.getFunction(funcName);
  }
  if (!funcArena) return null;

  if (
    funcName.includes(".'constructor'.") &&
    funcArena.algorithmSections.length === 0 &&
    !funcArena.recordVarFieldExprs?.size
  ) {
    return null;
  }

  const simpleFnName = (funcArena.name || funcName).replace(/^\.+/, "");
  enterCallDepth(() => {
    const err: DiagnosticError = new Error(
      `The recursion limit (--evalRecursionLimit=${MAX_CALL_DEPTH}) was exceeded during evaluation of ${simpleFnName}.`,
    );
    err.range = funcArena!.fnRange;
    return err;
  });

  try {
    type ScopeAnnotatedDae = DAEBuilder & { db?: QueryDB; enclosingScopeId?: SymbolId; symId?: SymbolId };
    const fnExt = funcArena as ScopeAnnotatedDae;
    const daeExt = dae as ScopeAnnotatedDae;
    const parentExt = dae.parentDae as ScopeAnnotatedDae | undefined;
    const effDb = db ?? fnExt.db ?? daeExt.db ?? parentExt?.db;
    const effScopeId =
      fnExt.enclosingScopeId ??
      (fnExt.symId !== undefined ? (effDb?.symbol(fnExt.symId)?.parentId ?? fnExt.symId) : undefined) ??
      scopeId ??
      daeExt.enclosingScopeId ??
      (daeExt.symId !== undefined ? (effDb?.symbol(daeExt.symId)?.parentId ?? daeExt.symId) : undefined);

    const env = new Map<string, ArenaValue>();
    const lastDot = funcName.lastIndexOf(".");
    const instancePrefix = lastDot > 0 ? funcName.slice(0, lastDot) : undefined;

    const functionLookup = (fid: number, args: ArenaValue[]) => {
      const rawCalledName = funcArena.interner.resolve(fid);
      if (!rawCalledName) return null;
      const calledName = rawCalledName.replace(/^\.+/, "");
      const envBinding = env.get(calledName) ?? env.get(rawCalledName);
      if (envBinding && isArenaObject(envBinding) && envBinding.fields.has("__partialFunc")) {
        const pfFnName = envBinding.fields.get("__partialFunc");
        const boundArgs = envBinding.fields.get("__boundArgs");
        if (typeof pfFnName === "string") {
          const fullArgs = Array.isArray(boundArgs) ? [...args, ...boundArgs] : args;
          return evaluateArenaFunctionCall(dae, dae.interner.intern(pfFnName), fullArgs, effDb, effScopeId);
        }
      }
      const candidates = [calledName, rawCalledName];
      if (instancePrefix && !rawCalledName.startsWith(".")) {
        candidates.push(`${instancePrefix}.${calledName}`);
      }
      const searchDaes: DAEBuilder[] = [funcArena, dae];
      if (dae.parentDae) searchDaes.push(dae.parentDae);
      for (const cand of candidates) {
        for (const sDae of searchDaes) {
          const found = sDae.getFunction(cand);
          if (found) {
            return evaluateArenaFunctionCall(sDae, sDae.interner.intern(cand), args, effDb, effScopeId);
          }
        }
      }
      return evaluateArenaFunctionCall(dae, dae.interner.intern(calledName), args, effDb, effScopeId);
    };

    const outputs: string[] = [];
    const flatArgs: ArenaValue[] = [];
    let flatArgIndex = 0;

    let expectedInputsCount = 0;
    for (let i = 0; i < funcArena.varCount; i++) {
      if (!funcArena.isVarRemoved(i) && funcArena.getVarCausality(i) === 1 /* Input */) {
        expectedInputsCount++;
      }
    }

    let allScalarInputs = true;
    for (let i = 0; i < funcArena.varCount; i++) {
      if (funcArena.isVarRemoved(i)) continue;
      if (funcArena.getVarCausality(i) === 1 /* Input */) {
        const s = funcArena.getVarShape(i);
        const se = funcArena.getVarShapeExprs(i);
        if ((s && s.length > 0) || (se && se.length > 0)) {
          allScalarInputs = false;
          break;
        }
        if (funcArena.getVarName(i).includes("[")) {
          allScalarInputs = false;
          break;
        }
      }
    }

    let hasVectorizedArgs = false;
    let vectorizedShape: number[] | null = null;
    if (allScalarInputs && argValues.length === expectedInputsCount) {
      let inIdx = 0;
      for (let i = 0; i < funcArena.varCount; i++) {
        if (funcArena.isVarRemoved(i) || funcArena.getVarCausality(i) !== 1 /* Input */) continue;
        const expectedShape = funcArena.getVarShape(i);
        const isScalarRecordInput = Boolean(funcArena.getVarCustomType(i)) && expectedShape.length === 0;
        if (!isScalarRecordInput) {
          const arg = argValues[inIdx];
          const argShape: number[] = [];
          let curr: unknown = arg;
          while (Array.isArray(curr)) {
            argShape.push(curr.length);
            curr = curr[0];
          }
          if (argShape.length > expectedShape.length) {
            const extraDims = argShape.slice(0, argShape.length - expectedShape.length);
            if (!vectorizedShape || extraDims.length > vectorizedShape.length) {
              vectorizedShape = extraDims;
            }
            hasVectorizedArgs = true;
          }
        }
        inIdx++;
      }
    }

    if (!hasVectorizedArgs && argValues.length === expectedInputsCount) {
      let inIdx = 0;
      for (let i = 0; i < funcArena.varCount; i++) {
        if (funcArena.isVarRemoved(i) || funcArena.getVarCausality(i) !== 1 /* Input */) continue;
        const expectedShape = funcArena.getVarShape(i);
        const expectedShapeExprs = funcArena.getVarShapeExprs(i);
        const expectedRank = Math.max(expectedShape.length, expectedShapeExprs?.length ?? 0);
        const isScalarRecordInput = Boolean(funcArena.getVarCustomType(i)) && expectedRank === 0;
        if (!isScalarRecordInput) {
          const arg = argValues[inIdx];
          const argShape: number[] = [];
          let curr: unknown = arg;
          while (Array.isArray(curr)) {
            argShape.push(curr.length);
            curr = curr[0];
          }
          if (expectedRank !== argShape.length) {
            return null;
          }
          for (let d = 0; d < expectedShape.length; d++) {
            if (expectedShape[d] !== -1 && expectedShape[d] !== argShape[d]) {
              return null;
            }
          }
        }
        inIdx++;
      }
    }

    if (hasVectorizedArgs && vectorizedShape && vectorizedShape.length > 0) {
      const evalVectorized = (currentPrefixIndices: number[], dimIndex: number): ArenaValue => {
        if (dimIndex === vectorizedShape!.length) {
          let argIdx = 0;
          const sliceArgs: ArenaValue[] = [];
          for (let i = 0; i < funcArena.varCount; i++) {
            if (funcArena.isVarRemoved(i) || funcArena.getVarCausality(i) !== 1) continue;
            const expectedShape = funcArena.getVarShape(i);
            let val = argValues[argIdx]!;
            const argShape: number[] = [];
            let curr: unknown = val;
            while (Array.isArray(curr)) {
              argShape.push(curr.length);
              curr = curr[0];
            }
            if (argShape.length > expectedShape.length) {
              for (const idx of currentPrefixIndices) {
                if (Array.isArray(val)) {
                  val = val[idx]!;
                }
              }
            }
            sliceArgs.push(val);
            argIdx++;
          }
          return evaluateArenaFunctionCall(dae, funcNameId, sliceArgs, effDb, effScopeId) as ArenaValue;
        }

        const count = vectorizedShape![dimIndex]!;
        const res: ArenaValue[] = [];
        for (let k = 0; k < count; k++) {
          res.push(evalVectorized([...currentPrefixIndices, k], dimIndex + 1));
        }
        return res;
      };

      return evalVectorized([], 0);
    }

    let inputIndex = 0;
    let hasScalarizedInputs = false;
    for (let i = 0; i < funcArena.varCount; i++) {
      if (
        !funcArena.isVarRemoved(i) &&
        funcArena.getVarCausality(i) === 1 /* Input */ &&
        funcArena.getVarName(i).includes("[")
      ) {
        hasScalarizedInputs = true;
        break;
      }
    }
    const unprovidedInputs: {
      name: string;
      varIdx: number;
      exprId: number;
      defaultVal: ArenaValue;
      deps: Set<string>;
    }[] = [];
    const deferredNonInputs: {
      name: string;
      startExprId: number;
      varCtorArena: DAEBuilder | undefined;
    }[] = [];

    for (let i = 0; i < funcArena.varCount; i++) {
      if (funcArena.isVarRemoved(i)) continue;

      const causality = funcArena.getVarCausality(i);
      const name = funcArena.getVarName(i);
      const startExprId = funcArena.getVarExpression(i) as number | undefined;

      let defaultVal: ArenaValue = 0;
      const shape = funcArena.getVarShape(i);
      const shapeExprs = funcArena.getVarShapeExprs(i);
      const type = funcArena.getVarType(i);
      const defaultScalar: ArenaValue = type === VarType.Boolean ? false : type === VarType.String ? "" : 0.0;
      if (shapeExprs && shapeExprs.length > 0) {
        const concreteShape: number[] = [];
        for (let sIdx = 0; sIdx < shapeExprs.length; sIdx++) {
          const sId = shapeExprs[sIdx]!;
          const dimVal = evaluateArenaExpression(
            funcArena,
            sId,
            env,
            effDb,
            effScopeId,
            undefined,
            false,
            functionLookup,
          );
          if (typeof dimVal === "number" && dimVal > 0) {
            concreteShape.push(dimVal);
          } else if (shape && shape[sIdx]! > 0) {
            concreteShape.push(shape[sIdx]!);
          } else {
            concreteShape.push(-1);
          }
        }
        if (concreteShape.length > 0 && concreteShape.every((d) => d > 0)) {
          defaultVal = createDefaultArray(concreteShape, defaultScalar);
        } else {
          defaultVal = [];
        }
      } else if (shape && shape.length > 0) {
        if (shape.every((d) => d > 0)) {
          defaultVal = createDefaultArray(shape, defaultScalar);
        } else {
          defaultVal = [];
        }
      } else {
        defaultVal = defaultScalar;
      }

      if (causality === 1 /* Input */) {
        let val: ArenaValue | undefined;
        if (argValues.length === expectedInputsCount || !hasScalarizedInputs) {
          val = inputIndex < argValues.length ? argValues[inputIndex++] : undefined;
        } else {
          if (flatArgs.length === 0) {
            const flattenArg = (val2: ArenaValue): void => {
              if (Array.isArray(val2)) val2.forEach(flattenArg);
              else flatArgs.push(val2);
            };
            argValues.forEach(flattenArg);
          }
          if (flatArgIndex < flatArgs.length) {
            val = flatArgs[flatArgIndex++];
          }
        }

        const initRecordFields = (prefix: string, customType: string, depth = 0): ArenaValue[] | null => {
          if (depth > 8) return null;
          const ctorArena = lookupRecordConstructorArena(funcArena, customType, dae);
          if (!ctorArena) return null;
          const recFields: ArenaValue[] = [];
          for (let vi = 0; vi < ctorArena.varCount; vi++) {
            if (!ctorArena.isVarRemoved(vi) && ctorArena.getVarCausality(vi) === 1 /* Input */) {
              const fName = ctorArena.getVarName(vi);
              const fFull = `${prefix}.${fName}`;
              const fType = ctorArena.getVarType(vi);
              const fCustom = ctorArena.getVarCustomType(vi);
              const fShape = ctorArena.getVarShape(vi);
              let fDefault: ArenaValue = fType === VarType.Boolean ? false : fType === VarType.String ? "" : 0.0;
              if (fCustom && (!fShape || fShape.length === 0)) {
                const nested = initRecordFields(fFull, fCustom, depth + 1);
                if (nested) fDefault = nested;
              }
              const fExprId = ctorArena.getVarExpression(vi) as number | undefined;
              if (typeof fExprId === "number" && fExprId !== -1) {
                const fEval = evaluateArenaExpression(
                  ctorArena,
                  fExprId,
                  env,
                  effDb,
                  effScopeId,
                  undefined,
                  false,
                  functionLookup,
                  dae,
                  instancePrefix,
                );
                if (fEval !== null && fEval !== undefined) {
                  fDefault = fEval;
                }
              }
              env.set(fFull, fDefault);
              recFields.push(fDefault);
            }
          }
          return recFields.length > 0 ? recFields : null;
        };

        const populateRecordVal = (pfx: string, recVal: ArenaValue): void => {
          if (isArenaObject(recVal)) {
            for (const [fk, fv] of recVal.fields.entries()) {
              const fullKey = `${pfx}.${fk}`;
              env.set(fullKey, fv);
              populateRecordVal(fullKey, fv);
            }
          } else if (recVal !== null && typeof recVal === "object" && !Array.isArray(recVal)) {
            for (const [fk, fv] of Object.entries(recVal as Record<string, ArenaValue>)) {
              const fullKey = `${pfx}.${fk}`;
              env.set(fullKey, fv);
              populateRecordVal(fullKey, fv);
            }
          } else {
            const recFields = getArrayFields(recVal);
            if (recFields) {
              for (const [fk, fv] of recFields.entries()) {
                env.set(`${pfx}.${fk}`, fv);
              }
            }
          }
        };

        if (val !== undefined) {
          env.set(name, val);
          const customType = funcArena.getVarCustomType(i);
          if (
            isArenaObject(val) ||
            (val !== null && typeof val === "object" && !Array.isArray(val)) ||
            getArrayFields(val) !== null
          ) {
            populateRecordVal(name, val);
          } else if (Array.isArray(val) && customType && (!shape || shape.length === 0)) {
            const ctorArena = lookupRecordConstructorArena(funcArena, customType, dae);
            if (ctorArena) {
              let fIdx = 0;
              for (let vi = 0; vi < ctorArena.varCount; vi++) {
                if (!ctorArena.isVarRemoved(vi) && ctorArena.getVarCausality(vi) === 1 /* Input */) {
                  if (fIdx < val.length) {
                    env.set(`${name}.${ctorArena.getVarName(vi)}`, val[fIdx]!);
                  }
                  fIdx++;
                }
              }
            }
          }
        } else if (typeof startExprId === "number" && startExprId !== -1) {
          const deps = new Set<string>();
          collectExprVarNames(funcArena, startExprId, deps);
          unprovidedInputs.push({ name, varIdx: i, exprId: startExprId, defaultVal, deps });
        } else {
          const customType = funcArena.getVarCustomType(i);
          if (customType && (!shape || shape.length === 0) && (!shapeExprs || shapeExprs.length === 0)) {
            const recFields = initRecordFields(name, customType);
            if (recFields) defaultVal = recFields;
          }
          env.set(name, defaultVal);
        }
      } else {
        if (causality === 2 /* Output */) outputs.push(name);
        const varCustomType = funcArena.getVarCustomType(i);
        const varCtorArena =
          varCustomType && (!shape || shape.length === 0) && (!shapeExprs || shapeExprs.length === 0)
            ? lookupRecordConstructorArena(funcArena, varCustomType, dae)
            : undefined;
        if (varCtorArena && varCustomType) {
          const initRec = (prefix: string, cType: string, depth = 0): ArenaValue[] | null => {
            if (depth > 8) return null;
            const cArena = lookupRecordConstructorArena(funcArena, cType, dae);
            if (!cArena) return null;
            const recFields: ArenaValue[] = [];
            for (let vi = 0; vi < cArena.varCount; vi++) {
              if (!cArena.isVarRemoved(vi) && cArena.getVarCausality(vi) === 1 /* Input */) {
                const fName = cArena.getVarName(vi);
                const fFull = `${prefix}.${fName}`;
                const fType = cArena.getVarType(vi);
                const fCustom = cArena.getVarCustomType(vi);
                const fShape = cArena.getVarShape(vi);
                let fDefault: ArenaValue = fType === VarType.Boolean ? false : fType === VarType.String ? "" : 0.0;
                if (fCustom && (!fShape || fShape.length === 0)) {
                  const nested = initRec(fFull, fCustom, depth + 1);
                  if (nested) fDefault = nested;
                }
                const fExprId = cArena.getVarExpression(vi) as number | undefined;
                if (typeof fExprId === "number" && fExprId !== -1) {
                  const fEval = evaluateArenaExpression(
                    cArena,
                    fExprId,
                    env,
                    effDb,
                    effScopeId,
                    undefined,
                    false,
                    functionLookup,
                    dae,
                    instancePrefix,
                  );
                  if (fEval !== null && fEval !== undefined) {
                    fDefault = fEval;
                  }
                }
                env.set(fFull, fDefault);
                recFields.push(fDefault);
              }
            }
            return recFields.length > 0 ? recFields : null;
          };
          const recFields = initRec(name, varCustomType);
          if (recFields) {
            defaultVal = recFields;
          }
        }
        if (typeof startExprId === "number" && startExprId !== -1) {
          const isSelfCall =
            funcArena.getExprKind(startExprId) === ExprKind.Call &&
            funcArena.interner.resolve(funcArena.getExprData1(startExprId)) === funcName;
          const evaluatedVal = isSelfCall
            ? null
            : evaluateArenaExpression(
                funcArena,
                startExprId,
                env,
                effDb,
                effScopeId,
                undefined,
                false,
                functionLookup,
                dae,
                instancePrefix,
              );
          if (evaluatedVal !== null && evaluatedVal !== undefined) {
            env.set(name, evaluatedVal);
            if (Array.isArray(evaluatedVal)) {
              let ctorArena = varCtorArena;
              if (!ctorArena && funcArena.getExprKind(startExprId) === ExprKind.Call) {
                const calledId = funcArena.getExprData1(startExprId);
                const calledName = funcArena.interner.resolve(calledId);
                if (calledName) {
                  ctorArena = lookupRecordConstructorArena(funcArena, calledName, dae);
                }
              }
              if (ctorArena) {
                let fIdx = 0;
                for (let vi = 0; vi < ctorArena.varCount; vi++) {
                  if (!ctorArena.isVarRemoved(vi) && ctorArena.getVarCausality(vi) === 1 /* Input */) {
                    if (fIdx < evaluatedVal.length) {
                      env.set(`${name}.${ctorArena.getVarName(vi)}`, evaluatedVal[fIdx]!);
                    }
                    fIdx++;
                  }
                }
              }
            }
          } else if (isSelfCall) {
            env.set(name, defaultVal);
          } else if (unprovidedInputs.length > 0) {
            deferredNonInputs.push({ name, startExprId, varCtorArena });
          }
        } else {
          if (
            causality === 2 /* Output */ &&
            funcArena.stmtCount === 0 &&
            !funcArena.externalDecl &&
            !funcArena.description?.includes("record constructor") &&
            !funcArena.recordVarFieldExprs?.has(name)
          ) {
            return null;
          }
          env.set(name, defaultVal);
        }
      }
    }

    if (unprovidedInputs.length > 0) {
      const unprovidedMap = new Map<
        string,
        { varIdx: number; exprId: number; defaultVal: ArenaValue; deps: Set<string> }
      >();
      for (const item of unprovidedInputs) {
        unprovidedMap.set(item.name, item);
      }

      const visiting = new Set<string>();
      const visited = new Set<string>();

      const resolveInput = (inputName: string) => {
        if (visited.has(inputName) || env.has(inputName)) return;
        if (visiting.has(inputName)) {
          const err: DiagnosticError = new Error(`The default value of ${inputName} causes a cyclic dependency.`);
          err.code = 4009;
          err.paramName = inputName;
          throw err;
        }
        visiting.add(inputName);

        const info = unprovidedMap.get(inputName);
        if (info) {
          for (const dep of info.deps) {
            if (dep !== inputName && unprovidedMap.has(dep)) {
              resolveInput(dep);
            }
          }
          const val =
            evaluateArenaExpression(
              funcArena,
              info.exprId,
              env,
              effDb,
              effScopeId,
              undefined,
              false,
              functionLookup,
              dae,
              instancePrefix,
            ) ?? info.defaultVal;
          env.set(inputName, val);
          const customType = funcArena.getVarCustomType(info.varIdx);
          const shape = funcArena.getVarShape(info.varIdx);
          if (isArenaObject(val)) {
            const setObj = (pfx: string, o: ArenaValue): void => {
              if (isArenaObject(o)) {
                for (const [fk, fv] of o.fields.entries()) {
                  env.set(`${pfx}.${fk}`, fv);
                  setObj(`${pfx}.${fk}`, fv);
                }
              }
            };
            setObj(inputName, val);
          } else if (val !== null && typeof val === "object" && !Array.isArray(val)) {
            for (const [fk, fv] of Object.entries(val as Record<string, ArenaValue>)) {
              env.set(`${inputName}.${fk}`, fv);
            }
          } else {
            const valFields = getArrayFields(val);
            if (valFields) {
              for (const [fk, fv] of valFields.entries()) {
                env.set(`${inputName}.${fk}`, fv);
              }
            } else if (Array.isArray(val) && customType && (!shape || shape.length === 0)) {
              const ctorArena = lookupRecordConstructorArena(funcArena, customType, dae);
              if (ctorArena) {
                let fIdx = 0;
                for (let vi = 0; vi < ctorArena.varCount; vi++) {
                  if (!ctorArena.isVarRemoved(vi) && ctorArena.getVarCausality(vi) === 1 /* Input */) {
                    if (fIdx < val.length) {
                      env.set(`${inputName}.${ctorArena.getVarName(vi)}`, val[fIdx]!);
                    }
                    fIdx++;
                  }
                }
              }
            }
          }
        }
        visiting.delete(inputName);
        visited.add(inputName);
      };

      for (const item of unprovidedInputs) {
        resolveInput(item.name);
      }

      for (const def of deferredNonInputs) {
        const evaluatedVal = evaluateArenaExpression(
          funcArena,
          def.startExprId,
          env,
          effDb,
          effScopeId,
          undefined,
          false,
          functionLookup,
          dae,
          instancePrefix,
        );
        if (evaluatedVal !== null && evaluatedVal !== undefined) {
          env.set(def.name, evaluatedVal);
          if (Array.isArray(evaluatedVal) && def.varCtorArena) {
            let fIdx = 0;
            for (let vi = 0; vi < def.varCtorArena.varCount; vi++) {
              if (!def.varCtorArena.isVarRemoved(vi) && def.varCtorArena.getVarCausality(vi) === 1 /* Input */) {
                if (fIdx < evaluatedVal.length) {
                  env.set(`${def.name}.${def.varCtorArena.getVarName(vi)}`, evaluatedVal[fIdx]!);
                }
                fIdx++;
              }
            }
          }
        }
      }
    }

    for (const section of funcArena.algorithmSections) {
      try {
        executeArenaCEvalStatements(funcArena, section.start, section.count, env, functionLookup, effDb, effScopeId);
      } catch (e) {
        if (e === ArenaCEvalReturnSignal || e === ArenaCEvalBreakSignal) break;
        throw e;
      }
    }

    if (funcArena.algorithmSections.length === 0 && funcArena.externalDecl) {
      if (!evaluateExternalCDecl(funcArena, env)) {
        return null;
      }
    }

    if (funcArena.recordVarFieldExprs) {
      for (const [varName, fieldMap] of funcArena.recordVarFieldExprs.entries()) {
        for (const [fieldName, fieldExprId] of fieldMap.entries()) {
          const fieldVal = evaluateArenaExpression(
            funcArena,
            fieldExprId,
            env,
            effDb,
            effScopeId,
            undefined,
            false,
            functionLookup,
            dae,
            instancePrefix,
          );
          if (fieldVal !== null && fieldVal !== undefined) {
            env.set(`${varName}.${fieldName}`, fieldVal);
          }
        }
      }
    }

    if (
      funcArena.description?.includes("record constructor") &&
      funcArena.algorithmSections.length === 0 &&
      outputs.length === 1 &&
      outputs[0] === "res"
    ) {
      const ctorVals: ArenaValue[] = [];
      for (let i = 0; i < funcArena.varCount; i++) {
        if (!funcArena.isVarRemoved(i) && funcArena.getVarCausality(i) === 1 /* Input */) {
          ctorVals.push(env.get(funcArena.getVarName(i)) ?? 0);
        }
      }
      return ctorVals;
    }

    const resolveOutput = (outName: string): ArenaValue | null => {
      const fieldPrefix = `${outName}.`;
      const recordFields: [string, ArenaValue][] = [];
      const fieldMap = new Map<string, ArenaValue>();
      for (const [key, val] of env.entries()) {
        if (key.startsWith(fieldPrefix)) {
          recordFields.push([key, val]);
          fieldMap.set(key.slice(fieldPrefix.length), val);
        }
      }
      if (recordFields.length > 0) {
        const arr = recordFields.map(([_, v]) => v) as ArenaValue[];
        Object.defineProperty(arr, "__fields", { value: fieldMap, enumerable: false });
        return arr as ArenaValue;
      }
      return env.get(outName) ?? null;
    };

    if (outputs.length === 1) {
      return resolveOutput(outputs[0]!);
    } else if (outputs.length > 1) {
      return outputs.map(resolveOutput) as ArenaValue;
    }

    return null;
  } catch (e: unknown) {
    if (e instanceof RangeError) {
      const err: DiagnosticError = new Error(
        `The recursion limit (--evalRecursionLimit=${MAX_CALL_DEPTH}) was exceeded during evaluation of ${simpleFnName}.`,
      );
      err.range = funcArena.fnRange;
      throw err;
    }
    throw e;
  } finally {
    exitCallDepth();
  }
}
