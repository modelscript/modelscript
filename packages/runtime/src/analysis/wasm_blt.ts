// SPDX-License-Identifier: AGPL-3.0-or-later
import {
  BinOp,
  DAEBuilder,
  EqKind,
  ExprKind,
  UnaryOp,
  Variability,
  getDefaultWasmExports,
  setCachedWasmExports,
} from "../dae/wasm_dae.js";

// WASM Exports mapped globally within this module
export let alloc: (size: number) => number;
export let free: (ptr: number) => void;
export let computeBlt: (
  varCount: number,
  eqCount: number,
  adjPtr: number,
  outEqsPtr: number,
  outBlocksPtr: number,
) => number;
export let memory: WebAssembly.Memory;

let isInitialized = false;

/**
 * Initializes the WASM-based BLT transformation engine.
 * Must be called before `performBltTransformationArena` can be used.
 */
export async function initBltWasm(urlOverride?: string | URL): Promise<void> {
  if (isInitialized) return;
  if (!urlOverride) {
    const cached = getDefaultWasmExports() as Record<string, unknown> | null | undefined;
    if (
      cached &&
      typeof cached["alloc"] === "function" &&
      typeof cached["free"] === "function" &&
      typeof cached["computeBlt"] === "function" &&
      cached["memory"] instanceof WebAssembly.Memory
    ) {
      alloc = cached["alloc"] as (size: number) => number;
      free = cached["free"] as (ptr: number) => void;
      computeBlt = cached["computeBlt"] as typeof computeBlt;
      memory = cached["memory"];
      isInitialized = true;
      return;
    }
  }
  let url: string | URL;

  const isNodeOrBun =
    typeof process != "undefined" &&
    process.versions != null &&
    (process.versions.node != null || process.versions["bun"] != null);

  if (urlOverride) {
    url = urlOverride;
  } else {
    if (isNodeOrBun) {
      // In Node.js, read from file system relative to dist/ or src/
      const procWithBuiltin = process as { getBuiltinModule?: (id: string) => unknown };
      const getBuiltin = procWithBuiltin.getBuiltinModule?.bind(process);
      const pathId = "node:path";
      const fsId = "node:fs";
      const { join } = (getBuiltin ? getBuiltin(pathId) : await import(/* @vite-ignore */ pathId)) as {
        join: (...parts: string[]) => string;
      };
      const { existsSync } = (getBuiltin ? getBuiltin(fsId) : await import(/* @vite-ignore */ fsId)) as {
        existsSync: (p: string) => boolean;
      };
      const candidateCore1 = join(import.meta.dirname, "..", "..", "dsl", "dist", "modelscript-core.wasm");
      const candidateCore2 = join(import.meta.dirname, "..", "..", "..", "dsl", "dist", "modelscript-core.wasm");
      const candidateCoreCwd = join(process.cwd(), "packages", "dsl", "dist", "modelscript-core.wasm");
      const candidate1 = join(import.meta.dirname, "..", "build", "release.wasm");
      const candidate2 = join(import.meta.dirname, "..", "..", "build", "release.wasm");
      url = existsSync(candidateCore1)
        ? candidateCore1
        : existsSync(candidateCore2)
          ? candidateCore2
          : existsSync(candidateCoreCwd)
            ? candidateCoreCwd
            : existsSync(candidate1)
              ? candidate1
              : candidate2;
    } else {
      // In browser context, use relative URL from serverDistBase or current module
      const serverDist = (globalThis as { serverDistBase?: string }).serverDistBase;
      if (serverDist) {
        url = `${serverDist}/modelscript-core.wasm`;
      } else {
        const base =
          typeof import.meta !== "undefined" && import.meta.url
            ? import.meta.url
            : (typeof self !== "undefined" && self.location?.href) ||
              (typeof document !== "undefined" && document.baseURI) ||
              "http://localhost/";
        try {
          url = new URL("../../dsl/dist/modelscript-core.wasm", base);
        } catch {
          url = "/modelscript-core.wasm";
        }
      }
    }
  }

  let module: WebAssembly.Module;
  if (isNodeOrBun) {
    const procWithBuiltin = process as { getBuiltinModule?: (id: string) => unknown };
    const getBuiltin = procWithBuiltin.getBuiltinModule?.bind(process);
    const fsPromisesId = "node:fs/promises";
    const fs = (getBuiltin ? getBuiltin(fsPromisesId) : await import(/* @vite-ignore */ fsPromisesId)) as {
      readFile: (path: string | URL) => Promise<Uint8Array>;
    };
    module = await globalThis.WebAssembly.compile((await fs.readFile(url)) as BufferSource);
  } else {
    const resp = await globalThis.fetch(url);
    if (!resp.ok) {
      throw new Error(`[WASM:blt] Failed to fetch ${String(url)} (${resp.status} ${resp.statusText})`);
    }
    if (typeof globalThis.WebAssembly.compileStreaming === "function") {
      try {
        module = await globalThis.WebAssembly.compileStreaming(resp.clone());
      } catch {
        module = await globalThis.WebAssembly.compile(await resp.arrayBuffer());
      }
    } else {
      module = await globalThis.WebAssembly.compile(await resp.arrayBuffer());
    }
  }

  const instance = await globalThis.WebAssembly.instantiate(module, {
    env: {
      abort: (msg?: number, file?: number, line?: number, col?: number) => {
        throw new Error(
          `[WASM:blt] abort invoked (msg=${msg ?? 0}, file=${file ?? 0}, line=${line ?? 0}, col=${col ?? 0})`,
        );
      },
    },
    parser: { logInt: () => {} },
    engine: { debugLog: () => {} },
    host: { runHostQuery: () => 0 },
  });
  const exports = instance.exports as Record<string, unknown>;
  setCachedWasmExports(instance.exports);
  alloc = exports["alloc"] as (size: number) => number;
  free = exports["free"] as (ptr: number) => void;
  computeBlt = exports["computeBlt"] as typeof computeBlt;
  memory = exports["memory"] as WebAssembly.Memory;
  isInitialized = true;
}

/**
 * Checks if an expression statically evaluates to zero (e.g. numeric literal 0 or parameter/constant with value 0).
 */
export function isZeroExpr(arena: DAEBuilder, exprId: number): boolean {
  if (exprId < 0) return false;
  const k = arena.getExprKind(exprId);
  if (k === ExprKind.RealLiteral) return arena.getExprRealValue(exprId) === 0;
  if (k === ExprKind.IntLiteral) return arena.getExprData1(exprId) === 0;
  if (k === ExprKind.Name) {
    const nameId = arena.getExprData1(exprId);
    const varIdx = resolveArenaVarIdx(arena, nameId);
    if (varIdx !== -1) {
      const v = arena.getVarVariability(varIdx);
      if (v === Variability.Parameter || v === Variability.Constant) {
        if (arena.getVarStartValue(varIdx) === 0) {
          const expr = arena.getVarExpression(varIdx);
          if (expr === -1 || expr === undefined) return true;
          return isZeroExpr(arena, expr);
        }
      }
    }
  }
  if (k === ExprKind.Negate) {
    const left = arena.getExprLeft(exprId) >= 0 ? arena.getExprLeft(exprId) : arena.getExprData1(exprId);
    return isZeroExpr(arena, left);
  }
  if (k === ExprKind.Binary) {
    const op = arena.getExprData1(exprId);
    if (op === BinOp.Mul || op === BinOp.ElemMul) {
      return isZeroExpr(arena, arena.getExprLeft(exprId)) || isZeroExpr(arena, arena.getExprRight(exprId));
    }
  }
  return false;
}

/**
 * Collects all variable indices referenced in an expression.
 *
 * @param excludeDer - If true, variables inside `der()` are excluded from
 *   the dependency set. This is needed for BLT matching where `der(x) = expr`
 *   defines der(x), not x. The integrator handles state updates.
 */
export function collectArenaExprDeps(arena: DAEBuilder, exprId: number, deps: Set<number>, excludeDer = false): void {
  if (exprId < 0) return;
  const kind = arena.getExprKind(exprId);

  switch (kind) {
    case ExprKind.Name: {
      const nameId = arena.getExprData1(exprId);
      const varIdx = resolveArenaVarIdx(arena, nameId);
      if (varIdx !== -1) {
        deps.add(varIdx);
      } else {
        const name = arena.interner.resolve(nameId);
        if (name) {
          for (let k = 1; k <= 1024; k++) {
            const elemIdx = arena.getVarIdxByName(`${name}[${k}]`);
            if (elemIdx === -1) break;
            if (!arena.isVarRemoved(elemIdx)) deps.add(elemIdx);
          }
        }
      }
      break;
    }
    case ExprKind.Binary: {
      const op = arena.getExprData1(exprId);
      const left = arena.getExprLeft(exprId);
      const right = arena.getExprRight(exprId);
      if (op === BinOp.Mul || op === BinOp.ElemMul) {
        if (isZeroExpr(arena, left) || isZeroExpr(arena, right)) {
          break;
        }
      }
      collectArenaExprDeps(arena, left, deps, excludeDer);
      collectArenaExprDeps(arena, right, deps, excludeDer);
      break;
    }
    case ExprKind.Unary:
    case ExprKind.Negate:
      collectArenaExprDeps(arena, arena.getExprLeft(exprId), deps, excludeDer);
      break;
    case ExprKind.Der: {
      // Always treat der(x) as a separate algebraic variable if it exists in the arena
      const argId = arena.getExprData1(exprId);
      if (arena.getExprKind(argId) === ExprKind.Name) {
        const nameId = arena.getExprData1(argId);
        const name = arena.interner.resolve(nameId);
        if (name) {
          const derVarIdx = arena.getVarIdxByName(`der(${name})`);
          if (derVarIdx !== -1) {
            deps.add(derVarIdx);
          }
        }
      }
      // excludeDer only controls whether we recursively collect the inner variable 'x'.
      // Usually we don't, because der(x) defines the derivative, not the state x.
      if (!excludeDer) {
        collectArenaExprDeps(arena, arena.getExprData1(exprId), deps, excludeDer);
      }
      break;
    }
    case ExprKind.Pre:
      // Pre stores its argument in data1.
      collectArenaExprDeps(arena, arena.getExprData1(exprId), deps, excludeDer);
      break;
    case ExprKind.IfElse:
      collectArenaExprDeps(arena, arena.getExprData1(exprId), deps, excludeDer);
      collectArenaExprDeps(arena, arena.getExprLeft(exprId), deps, excludeDer);
      collectArenaExprDeps(arena, arena.getExprRight(exprId), deps, excludeDer);
      break;
    case ExprKind.Call: {
      // Function call: left is first arg, right is arg count; trailing args stored in left of (exprId + i)
      const argCount = arena.getExprRight(exprId);
      const firstArg = arena.getExprLeft(exprId);
      for (let i = 0; i < argCount; i++) {
        const argExpr = i === 0 ? firstArg : arena.getExprLeft(exprId + i);
        if (argExpr >= 0) collectArenaExprDeps(arena, argExpr, deps, excludeDer);
      }
      break;
    }
    case ExprKind.Subscript: {
      collectArenaExprDeps(arena, arena.getExprData1(exprId), deps, excludeDer);
      const subCount = Math.max(1, arena.getExprRight(exprId));
      const firstSub = arena.getExprLeft(exprId);
      for (let i = 0; i < subCount; i++) {
        const subExpr = i === 0 ? firstSub : arena.getExprLeft(exprId + i);
        if (subExpr >= 0 && subExpr !== 0xffffffff) collectArenaExprDeps(arena, subExpr, deps, excludeDer);
      }
      break;
    }
    case ExprKind.ArrayCtor: {
      const count = arena.getExprData1(exprId);
      for (let i = 0; i < count; i++) {
        const elem = i === 0 ? arena.getExprLeft(exprId) : arena.getExprLeft(exprId + i);
        if (elem >= 0) collectArenaExprDeps(arena, elem, deps, excludeDer);
      }
      break;
    }
    case ExprKind.Tuple: {
      const tcount = arena.getExprData1(exprId);
      for (let i = 0; i < tcount; i++) {
        const elem = i === 0 ? arena.getExprLeft(exprId) : arena.getExprLeft(exprId + i);
        if (elem >= 0) collectArenaExprDeps(arena, elem, deps, excludeDer);
      }
      break;
    }
    case ExprKind.Range:
      collectArenaExprDeps(arena, arena.getExprData1(exprId), deps, excludeDer);
      if (arena.getExprLeft(exprId) >= 0) collectArenaExprDeps(arena, arena.getExprLeft(exprId), deps, excludeDer);
      collectArenaExprDeps(arena, arena.getExprRight(exprId), deps, excludeDer);
      break;
    case ExprKind.TensorSlice:
      collectArenaExprDeps(arena, arena.getExprData1(exprId), deps, excludeDer);
      collectArenaExprDeps(arena, arena.getExprLeft(exprId), deps, excludeDer);
      break;
    case ExprKind.TensorBroadcast:
    case ExprKind.TensorReduce:
    case ExprKind.TensorMap:
      collectArenaExprDeps(arena, arena.getExprLeft(exprId), deps, excludeDer);
      break;
    case ExprKind.TensorMatMul:
      collectArenaExprDeps(arena, arena.getExprLeft(exprId), deps, excludeDer);
      collectArenaExprDeps(arena, arena.getExprRight(exprId), deps, excludeDer);
      break;
    // Literals, Colon, Object: no variable dependencies
  }
}

/**
 * Resolves a StringId to a VarIdx.
 * Note: DAEBuilder should ideally have a Map<StringId, number> for O(1) lookup.
 */
function resolveArenaVarIdx(arena: DAEBuilder, nameId: number): number {
  return arena.lookupVariable(nameId);
}

export interface BltCausalAssignment {
  eqIdx: number;
  solvedVar: number;
}

export interface BltBlockTearing {
  tearingVars: number[];
  residualEqs: number[];
  causalChain: Array<{ eqIdx: number; solvedVar: number }>;
}

export interface ArenaBltBlock {
  eqIdxs: number[];
  vars: number[];
  tearing?: BltBlockTearing | undefined;
}

export interface ArenaBltResult {
  sortedEquations: number[];
  blocks: ArenaBltBlock[];
}

function isTargetVarExpr(arena: DAEBuilder, exprId: number, varIdx: number): boolean {
  if (exprId < 0) return false;
  const kind = arena.getExprKind(exprId);
  if (kind === ExprKind.Name) {
    return resolveArenaVarIdx(arena, arena.getExprData1(exprId)) === varIdx;
  }
  if (kind === ExprKind.Der) {
    const argId = arena.getExprData1(exprId);
    if (argId >= 0 && arena.getExprKind(argId) === ExprKind.Name) {
      const name = arena.interner.resolve(arena.getExprData1(argId));
      if (name) {
        return arena.getVarIdxByName(`der(${name})`) === varIdx;
      }
    }
  }
  return false;
}

function analyzeExprPivot(
  arena: DAEBuilder,
  exprId: number,
  varIdx: number,
  blockVarSet: Set<number>,
): { count: number; linear: boolean; monomial: boolean } {
  if (exprId < 0) return { count: 0, linear: true, monomial: true };
  if (isTargetVarExpr(arena, exprId, varIdx)) {
    return { count: 1, linear: true, monomial: true };
  }

  const kind = arena.getExprKind(exprId);
  switch (kind) {
    case ExprKind.Negate: {
      const inner = arena.getExprLeft(exprId) >= 0 ? arena.getExprLeft(exprId) : arena.getExprData1(exprId);
      return analyzeExprPivot(arena, inner, varIdx, blockVarSet);
    }
    case ExprKind.Binary: {
      const op = arena.getExprData1(exprId);
      const left = arena.getExprLeft(exprId);
      const right = arena.getExprRight(exprId);
      if ((op === BinOp.Mul || op === BinOp.ElemMul) && (isZeroExpr(arena, left) || isZeroExpr(arena, right))) {
        return { count: 0, linear: true, monomial: true };
      }
      const lRes = analyzeExprPivot(arena, left, varIdx, blockVarSet);
      const rRes = analyzeExprPivot(arena, right, varIdx, blockVarSet);
      const totalCount = lRes.count + rRes.count;
      if (totalCount === 0) return { count: 0, linear: true, monomial: true };
      if (totalCount > 1) return { count: totalCount, linear: false, monomial: false };

      if (op === BinOp.Add || op === BinOp.Sub) {
        const active = lRes.count === 1 ? lRes : rRes;
        return { count: 1, linear: active.linear, monomial: active.monomial };
      }
      if (op === BinOp.Mul || op === BinOp.ElemMul) {
        const active = lRes.count === 1 ? lRes : rRes;
        const otherExpr = lRes.count === 1 ? right : left;
        const otherDeps = new Set<number>();
        collectArenaExprDeps(arena, otherExpr, otherDeps, true);
        let otherHasBlockVar = false;
        for (const d of otherDeps) {
          if (blockVarSet.has(d)) {
            otherHasBlockVar = true;
            break;
          }
        }
        return {
          count: 1,
          linear: active.linear && !otherHasBlockVar,
          monomial: active.monomial,
        };
      }
      if (op === BinOp.Div || op === BinOp.ElemDiv) {
        if (lRes.count === 1 && rRes.count === 0) {
          const rightDeps = new Set<number>();
          collectArenaExprDeps(arena, right, rightDeps, true);
          let rightHasBlockVar = false;
          for (const d of rightDeps) {
            if (blockVarSet.has(d)) {
              rightHasBlockVar = true;
              break;
            }
          }
          return {
            count: 1,
            linear: lRes.linear && !rightHasBlockVar,
            monomial: lRes.monomial,
          };
        }
        return { count: 1, linear: false, monomial: false };
      }
      return { count: 1, linear: false, monomial: false };
    }
    default: {
      const deps = new Set<number>();
      collectArenaExprDeps(arena, exprId, deps, true);
      if (!deps.has(varIdx)) return { count: 0, linear: true, monomial: true };
      return { count: 2, linear: false, monomial: false };
    }
  }
}

function evalLiteralNumber(arena: DAEBuilder, exprId: number, depth = 0): number | null {
  if (exprId < 0 || depth > 24) return null;
  const k = arena.getExprKind(exprId);
  if (k === ExprKind.RealLiteral) return arena.getExprRealValue(exprId);
  if (k === ExprKind.IntLiteral || k === ExprKind.BoolLiteral || k === ExprKind.EnumLiteral) {
    return arena.getExprData1(exprId);
  }
  if (k === ExprKind.Negate || (k === ExprKind.Unary && arena.getExprData1(exprId) === UnaryOp.Negate)) {
    const inner = arena.getExprLeft(exprId) >= 0 ? arena.getExprLeft(exprId) : arena.getExprData1(exprId);
    const v = evalLiteralNumber(arena, inner, depth + 1);
    return v === null ? null : -v;
  }
  return null;
}

function getScalarCallOpKind(fnName: string, argc: number): "add" | "sub" | "neg" | "mul" | "div" | null {
  if (argc === 1 && (fnName.endsWith(".'-'.negate") || fnName.endsWith(".'-'"))) return "neg";
  if (argc >= 2) {
    if (fnName.endsWith(".'+'.add") || fnName.endsWith(".'+'")) return "add";
    if (fnName.endsWith(".'-'.subtract") || fnName.endsWith(".'-'")) return "sub";
    if (fnName.endsWith(".'*'.multiply") || fnName.endsWith(".'*'")) return "mul";
    if (fnName.endsWith(".'/'.divide") || fnName.endsWith(".'/'")) return "div";
  }
  return null;
}

function exprContainsVar(arena: DAEBuilder, exprId: number, varIdx: number): boolean {
  if (exprId < 0) return false;
  const deps = new Set<number>();
  collectArenaExprDeps(arena, exprId, deps, true);
  return deps.has(varIdx);
}

function evalParamVarNumber(
  arena: DAEBuilder,
  varIdx: number,
  cache: Map<number, number | null>,
  depth: number,
): number | null {
  if (varIdx < 0 || depth > 24) return null;
  if (cache.has(varIdx)) return cache.get(varIdx) ?? null;
  const variability = arena.getVarVariability(varIdx);
  if (variability !== Variability.Parameter && variability !== Variability.Constant) {
    cache.set(varIdx, null);
    return null;
  }
  cache.set(varIdx, null);
  let val: number | null = null;
  if (arena.hasExplicitVarExpression?.(varIdx)) {
    const expId = arena.getVarExpression(varIdx);
    if (expId !== undefined && expId >= 0) {
      val = evalParamExprNumber(arena, expId, cache, depth + 1);
    }
  }
  cache.set(varIdx, val);
  return val;
}

function evalParamExprNumber(
  arena: DAEBuilder,
  exprId: number,
  cache: Map<number, number | null>,
  depth = 0,
): number | null {
  if (exprId < 0 || depth > 24) return null;
  const lit = evalLiteralNumber(arena, exprId, depth);
  if (lit !== null) return lit;
  const k = arena.getExprKind(exprId);
  if (k === ExprKind.Name) {
    const vIdx = arena.lookupVariable(arena.getExprData1(exprId));
    return vIdx >= 0 ? evalParamVarNumber(arena, vIdx, cache, depth + 1) : null;
  }
  if (k === ExprKind.Binary || k === ExprKind.Call) {
    if (k === ExprKind.Call) {
      const fnName = arena.interner.resolve(arena.getExprData1(exprId)) ?? "";
      const argc = arena.getExprRight(exprId);
      const left = arena.getExprLeft(exprId);
      if (argc === 1 && (fnName === "/*Real*/" || fnName === "Real" || fnName === "noEvent")) {
        return evalParamExprNumber(arena, left, cache, depth + 1);
      }
      const opKind = getScalarCallOpKind(fnName, argc);
      if (opKind === "neg") {
        const v = evalParamExprNumber(arena, left, cache, depth + 1);
        return v === null ? null : -v;
      }
      if (!opKind || argc < 2) return null;
      const right = arena.getExprLeft(exprId + 1);
      const l = evalParamExprNumber(arena, left, cache, depth + 1);
      const r = evalParamExprNumber(arena, right, cache, depth + 1);
      if (l === null || r === null) return null;
      if (opKind === "add") return l + r;
      if (opKind === "sub") return l - r;
      if (opKind === "mul") return l * r;
      if (opKind === "div") return r === 0 ? null : l / r;
      return null;
    }
    const op = arena.getExprData1(exprId);
    const l = evalParamExprNumber(arena, arena.getExprLeft(exprId), cache, depth + 1);
    const r = evalParamExprNumber(arena, arena.getExprRight(exprId), cache, depth + 1);
    if (l === null || r === null) return null;
    if (op === BinOp.Add || op === BinOp.ElemAdd) return l + r;
    if (op === BinOp.Sub || op === BinOp.ElemSub) return l - r;
    if (op === BinOp.Mul || op === BinOp.ElemMul) return l * r;
    if (op === BinOp.Div || op === BinOp.ElemDiv) return r === 0 ? null : l / r;
  }
  return null;
}

/**
 * Returns the linear coefficient of `varIdx` in `exprId` when `exprId` is affine-linear
 * in `varIdx` with constant (or, if `paramCache` is provided, Parameter/Constant) coefficients.
 */
function getExprLinearCoeff(
  arena: DAEBuilder,
  exprId: number,
  varIdx: number,
  paramCache?: Map<number, number | null>,
  depth = 0,
): number | null {
  if (exprId < 0 || depth > 48) return 0;
  if (isTargetVarExpr(arena, exprId, varIdx)) return 1;
  if (!exprContainsVar(arena, exprId, varIdx)) return 0;

  const evalScalar = (id: number): number | null =>
    paramCache ? evalParamExprNumber(arena, id, paramCache) : evalLiteralNumber(arena, id);

  const k = arena.getExprKind(exprId);
  if (k === ExprKind.Negate || (k === ExprKind.Unary && arena.getExprData1(exprId) === UnaryOp.Negate)) {
    const inner = arena.getExprLeft(exprId) >= 0 ? arena.getExprLeft(exprId) : arena.getExprData1(exprId);
    const c = getExprLinearCoeff(arena, inner, varIdx, paramCache, depth + 1);
    return c === null ? null : -c;
  }
  if (k === ExprKind.Binary || k === ExprKind.Call) {
    let opKind: "add" | "sub" | "neg" | "mul" | "div" | null = null;
    let left = -1;
    let right = -1;
    if (k === ExprKind.Binary) {
      const op = arena.getExprData1(exprId);
      left = arena.getExprLeft(exprId);
      right = arena.getExprRight(exprId);
      if (op === BinOp.Add || op === BinOp.ElemAdd) opKind = "add";
      else if (op === BinOp.Sub || op === BinOp.ElemSub) opKind = "sub";
      else if (op === BinOp.Mul || op === BinOp.ElemMul) opKind = "mul";
      else if (op === BinOp.Div || op === BinOp.ElemDiv) opKind = "div";
    } else {
      const fnName = arena.interner.resolve(arena.getExprData1(exprId)) ?? "";
      const argc = arena.getExprRight(exprId);
      left = arena.getExprLeft(exprId);
      if (paramCache && argc === 1 && (fnName === "/*Real*/" || fnName === "Real" || fnName === "noEvent")) {
        return getExprLinearCoeff(arena, left, varIdx, paramCache, depth + 1);
      }
      opKind = getScalarCallOpKind(fnName, argc);
      if (argc >= 2) right = arena.getExprLeft(exprId + 1);
      if (opKind === "neg") {
        const c = getExprLinearCoeff(arena, left, varIdx, paramCache, depth + 1);
        return c === null ? null : -c;
      }
    }
    if (opKind === "add" || opKind === "sub") {
      const cL = getExprLinearCoeff(arena, left, varIdx, paramCache, depth + 1);
      const cR = getExprLinearCoeff(arena, right, varIdx, paramCache, depth + 1);
      if (cL === null || cR === null) return null;
      return opKind === "add" ? cL + cR : cL - cR;
    }
    if (opKind === "mul") {
      const lHas = exprContainsVar(arena, left, varIdx);
      const rHas = exprContainsVar(arena, right, varIdx);
      if (lHas && rHas) return null;
      if (!lHas) {
        const lit = evalScalar(left);
        if (lit === 0) return 0;
        if (lit === null) return null;
        const cR = getExprLinearCoeff(arena, right, varIdx, paramCache, depth + 1);
        return cR === null ? null : lit * cR;
      }
      const lit = evalScalar(right);
      if (lit === 0) return 0;
      if (lit === null) return null;
      const cL = getExprLinearCoeff(arena, left, varIdx, paramCache, depth + 1);
      return cL === null ? null : cL * lit;
    }
    if (opKind === "div") {
      if (exprContainsVar(arena, right, varIdx)) return null;
      const lit = evalScalar(right);
      if (lit === null || lit === 0) return null;
      const cL = getExprLinearCoeff(arena, left, varIdx, paramCache, depth + 1);
      return cL === null ? null : cL / lit;
    }
  }
  return null;
}

function getEqConstLinearCoeff(
  arena: DAEBuilder,
  eqIdx: number,
  varIdx: number,
  paramCache?: Map<number, number | null>,
): number | null {
  if (arena.getEqKind(eqIdx) !== EqKind.Simple) return null;
  const cL = getExprLinearCoeff(arena, arena.getEqLhs(eqIdx), varIdx, paramCache);
  if (cL === null) return null;
  const cR = getExprLinearCoeff(arena, arena.getEqRhs(eqIdx), varIdx, paramCache);
  if (cR === null) return null;
  return cL - cR;
}

function computeKronPivotScore(arena: DAEBuilder, eqIdx: number, varIdx: number, blockVarSet: Set<number>): number {
  if (arena.getEqKind(eqIdx) !== EqKind.Simple) return 10;
  if (getEqConstLinearCoeff(arena, eqIdx, varIdx) === 0) return 0;
  const lhs = arena.getEqLhs(eqIdx);
  const rhs = arena.getEqRhs(eqIdx);
  const lRes = analyzeExprPivot(arena, lhs, varIdx, blockVarSet);
  const rRes = analyzeExprPivot(arena, rhs, varIdx, blockVarSet);
  const totalCount = lRes.count + rRes.count;
  if (totalCount === 0) return 0;
  if (totalCount > 1) return 10;

  if (isTargetVarExpr(arena, lhs, varIdx) || isTargetVarExpr(arena, rhs, varIdx)) {
    return 1000;
  }
  const active = lRes.count === 1 ? lRes : rRes;
  if (active.linear) return 800;
  if (active.monomial) return 500;
  return 100;
}

/**
 * Computes Kron's Algebraic Loop Tearing for a single strongly connected BLT block.
 * Selects a minimal set of tearing variables (`tearingVars`) and matched residual
 * equations (`residualEqs`) such that the remaining equations form a strictly
 * lower-triangular causal assignment chain (`causalChain`), preferring linear/monomial
 * occurrence-1 pivots along the causal chain.
 */
export function tearBltBlock(arena: DAEBuilder, eqIdxs: number[], vars: number[]): BltBlockTearing {
  if (eqIdxs.length <= 1 || vars.length <= 1) {
    return {
      tearingVars: [...vars],
      residualEqs: [...eqIdxs],
      causalChain: [],
    };
  }

  const blockVarSet = new Set<number>(vars);
  const eqDepsMap = new Map<number, number[]>();
  const pivotScores = new Map<number, Map<number, number>>();
  const varToEqs = new Map<number, number[]>();
  const eqHasLowMinScore = new Set<number>();
  const eqOrderMap = new Map<number, number>();

  for (let idx = 0; idx < eqIdxs.length; idx++) {
    const eqIdx = eqIdxs[idx]!;
    eqOrderMap.set(eqIdx, idx);
    const kind = arena.getEqKind(eqIdx);
    const deps = new Set<number>();
    if (kind === EqKind.For) {
      const meta = arena.getForEquationMeta?.(eqIdx);
      if (meta) {
        for (const bEq of meta.bodyEquations) {
          collectArenaExprDeps(arena, bEq.lhsExprId, deps, true);
          collectArenaExprDeps(arena, bEq.rhsExprId, deps, true);
        }
      }
    } else {
      collectArenaExprDeps(arena, arena.getEqLhs(eqIdx), deps, true);
      collectArenaExprDeps(arena, arena.getEqRhs(eqIdx), deps, true);
    }

    const blockDeps: number[] = [];
    const scoreMap = new Map<number, number>();
    let minS = Infinity;
    for (const v of vars) {
      if (deps.has(v)) {
        blockDeps.push(v);
        const s = computeKronPivotScore(arena, eqIdx, v, blockVarSet);
        scoreMap.set(v, s);
        if (s < minS) minS = s;
        let vEqs = varToEqs.get(v);
        if (!vEqs) {
          vEqs = [];
          varToEqs.set(v, vEqs);
        }
        vEqs.push(eqIdx);
      }
    }
    if (minS <= 100) eqHasLowMinScore.add(eqIdx);
    eqDepsMap.set(eqIdx, blockDeps);
    pivotScores.set(eqIdx, scoreMap);
  }

  type TearingSimState = {
    complete: boolean;
    score: number;
    causalChain: Array<{ eqIdx: number; solvedVar: number }>;
    residualEqs: number[];
    knownVars: Set<number>;
    usedEqs: Set<number>;
  };

  const simulateFromTearingSet = (
    initialTearingVars: number[],
    minPivotScore: number,
    baseSim?: TearingSimState,
    addedVar?: number,
  ): TearingSimState => {
    if (baseSim && addedVar !== undefined) {
      const affected = varToEqs.get(addedVar) ?? [];
      let anyTriggered = false;
      for (const eqIdx of affected) {
        if (baseSim.usedEqs.has(eqIdx)) continue;
        const deps = eqDepsMap.get(eqIdx) ?? [];
        let uCount = 0;
        let singleU = -1;
        for (const depV of deps) {
          if (depV !== addedVar && !baseSim.knownVars.has(depV)) {
            uCount++;
            singleU = depV;
            if (uCount > 1) break;
          }
        }
        if (uCount === 0) {
          anyTriggered = true;
          break;
        }
        if (uCount === 1 && singleU !== -1) {
          const pScore = pivotScores.get(eqIdx)?.get(singleU) ?? 10;
          if (pScore >= minPivotScore) {
            anyTriggered = true;
            break;
          }
        }
      }
      if (!anyTriggered) {
        const knownVars = new Set(baseSim.knownVars);
        knownVars.add(addedVar);
        return {
          complete: knownVars.size === vars.length,
          score: baseSim.score,
          causalChain: baseSim.causalChain,
          residualEqs: baseSim.residualEqs,
          knownVars,
          usedEqs: baseSim.usedEqs,
        };
      }
    }

    const knownVars = new Set<number>(initialTearingVars);
    const usedEqs = new Set<number>();
    const causalChain: Array<{ eqIdx: number; solvedVar: number }> = [];
    let rawScore = 0;

    // Maintain worklist of equations that currently have exactly 1 unknown variable
    const candidateEqs = new Map<number, number>(); // eqIdx -> singleUnknownVar
    const checkAndAddCandidate = (eqIdx: number) => {
      if (usedEqs.has(eqIdx)) {
        candidateEqs.delete(eqIdx);
        return;
      }
      const deps = eqDepsMap.get(eqIdx) ?? [];
      let unknownCount = 0;
      let singleUnknown = -1;
      for (const v of deps) {
        if (!knownVars.has(v)) {
          unknownCount++;
          singleUnknown = v;
          if (unknownCount > 1) break;
        }
      }
      if (unknownCount === 1 && singleUnknown !== -1) {
        const pScore = pivotScores.get(eqIdx)?.get(singleUnknown) ?? 10;
        if (pScore >= minPivotScore) {
          candidateEqs.set(eqIdx, singleUnknown);
        } else {
          candidateEqs.delete(eqIdx);
        }
      } else {
        candidateEqs.delete(eqIdx);
      }
    };

    for (const eqIdx of eqIdxs) {
      checkAndAddCandidate(eqIdx);
    }

    while (knownVars.size < vars.length && candidateEqs.size > 0) {
      let bestEq = -1;
      let bestVar = -1;
      let bestPScore = -1;
      let bestDepLen = Infinity;
      let bestEqOrder = Infinity;

      for (const [eqIdx, singleUnknown] of candidateEqs) {
        if (usedEqs.has(eqIdx) || knownVars.has(singleUnknown)) {
          candidateEqs.delete(eqIdx);
          continue;
        }
        const deps = eqDepsMap.get(eqIdx) ?? [];
        const pScore = pivotScores.get(eqIdx)?.get(singleUnknown) ?? 10;
        const eqOrder = eqOrderMap.get(eqIdx) ?? Infinity;
        if (
          pScore > bestPScore ||
          (pScore === bestPScore && deps.length < bestDepLen) ||
          (pScore === bestPScore && deps.length === bestDepLen && eqOrder < bestEqOrder)
        ) {
          bestPScore = pScore;
          bestEq = eqIdx;
          bestVar = singleUnknown;
          bestDepLen = deps.length;
          bestEqOrder = eqOrder;
        }
      }

      if (bestEq === -1 || bestVar === -1) break;
      candidateEqs.delete(bestEq);
      causalChain.push({ eqIdx: bestEq, solvedVar: bestVar });
      usedEqs.add(bestEq);
      knownVars.add(bestVar);
      rawScore += bestPScore;

      for (const eqIdx of varToEqs.get(bestVar) ?? []) {
        checkAndAddCandidate(eqIdx);
      }
    }

    const residualEqs = eqIdxs.filter((e) => !usedEqs.has(e));
    let score = rawScore;
    // Prefer leaving nonlinear equations as residual equations
    for (const rEq of residualEqs) {
      if (eqHasLowMinScore.has(rEq)) score += 25;
    }

    return {
      complete: knownVars.size === vars.length,
      score,
      causalChain,
      residualEqs,
      knownVars,
      usedEqs,
    };
  };

  // 1. Try size-1 tearing variable sets (preferring linear/monomial occurrence-1 pivots >= 500)
  for (const minPivot of [500, 100, 10]) {
    const emptySim = simulateFromTearingSet([], minPivot);
    let bestRes: BltBlockTearing | null = null;
    let bestScore = -Infinity;
    for (const v of vars) {
      const sim = simulateFromTearingSet([v], minPivot, emptySim, v);
      if (sim.complete && sim.score > bestScore) {
        bestScore = sim.score;
        bestRes = {
          tearingVars: [v],
          residualEqs: sim.residualEqs,
          causalChain: sim.causalChain,
        };
      }
    }
    if (bestRes) return bestRes;
  }

  // 2. For moderate blocks, try size-2 tearing variable sets
  if (vars.length <= 16) {
    for (const minPivot of [500, 100, 10]) {
      const emptySim = simulateFromTearingSet([], minPivot);
      let bestRes: BltBlockTearing | null = null;
      let bestScore = -Infinity;
      for (let i = 0; i < vars.length; i++) {
        const v1 = vars[i]!;
        const sim1 = simulateFromTearingSet([v1], minPivot, emptySim, v1);
        for (let j = i + 1; j < vars.length; j++) {
          const v2 = vars[j]!;
          const pair = [v1, v2];
          const sim = simulateFromTearingSet(pair, minPivot, sim1, v2);
          if (sim.complete && sim.score > bestScore) {
            bestScore = sim.score;
            bestRes = {
              tearingVars: pair,
              residualEqs: sim.residualEqs,
              causalChain: sim.causalChain,
            };
          }
        }
      }
      if (bestRes) return bestRes;
    }
  }

  // 3. General Kron greedy lookahead tearing for arbitrary-size blocks
  const tearingVars: number[] = [];
  let currentSim = simulateFromTearingSet([], 500);
  while (!currentSim.complete) {
    let bestCandidate = -1;
    let bestSolvedCount = -1;
    let bestScore = -Infinity;
    let bestDegree = -1;

    const remainingVars: number[] = [];
    for (const v of vars) {
      if (!currentSim.knownVars.has(v)) {
        remainingVars.push(v);
      }
    }
    let candidates = remainingVars;
    if (remainingVars.length > 48) {
      // Bound lookahead work on very large SCCs to the top-32 highest active-degree variables
      candidates = remainingVars
        .map((v) => {
          let deg = 0;
          for (const eqIdx of varToEqs.get(v) ?? []) {
            if (!currentSim.usedEqs.has(eqIdx)) deg++;
          }
          return { v, deg };
        })
        .sort((a, b) => b.deg - a.deg)
        .slice(0, 32)
        .map((entry) => entry.v);
    }

    for (const v of candidates) {
      const trial = simulateFromTearingSet([...tearingVars, v], 500, currentSim, v);
      let degree = 0;
      for (const eqIdx of varToEqs.get(v) ?? []) {
        if (!currentSim.usedEqs.has(eqIdx)) {
          degree++;
        }
      }
      const solvedCount = trial.knownVars.size;
      if (
        solvedCount > bestSolvedCount ||
        (solvedCount === bestSolvedCount && trial.score > bestScore) ||
        (solvedCount === bestSolvedCount && trial.score === bestScore && degree > bestDegree)
      ) {
        bestCandidate = v;
        bestSolvedCount = solvedCount;
        bestScore = trial.score;
        bestDegree = degree;
      }
    }

    if (bestCandidate === -1) break;
    tearingVars.push(bestCandidate);
    currentSim = simulateFromTearingSet(tearingVars, 500);
    if (!currentSim.complete && tearingVars.length + 1 >= vars.length) {
      currentSim = simulateFromTearingSet(tearingVars, 10);
      break;
    }
  }

  return {
    tearingVars,
    residualEqs: currentSim.residualEqs,
    causalChain: currentSim.causalChain,
  };
}

/**
 * Computes and attaches Kron's tearing metadata (`block.tearing`) to all
 * multi-equation algebraic loop blocks (`block.eqIdxs.length > 1 && block.vars.length > 1`).
 */
export function tearBltBlocksArena(arena: DAEBuilder, blocks: ArenaBltBlock[]): ArenaBltBlock[] {
  for (const block of blocks) {
    if (block.eqIdxs.length > 1 && block.vars.length > 1) {
      block.tearing = tearBltBlock(arena, block.eqIdxs, block.vars);
    }
  }
  return blocks;
}

function hashVarSet(set?: Set<string | number>): string {
  if (!set || set.size === 0) return "";
  let xorHash = 0;
  let sumHash = 0;
  for (const item of set) {
    let v = 0;
    if (typeof item === "number") {
      v = item | 0;
    } else {
      for (let i = 0; i < item.length; i++) {
        v = Math.imul(v ^ item.charCodeAt(i), 16777619) | 0;
      }
    }
    const mixed = Math.imul(v ^ (v >>> 16), 0x45d9f3b) | 0;
    xorHash ^= mixed;
    sumHash = (sumHash + mixed) | 0;
  }
  return `${set.size}:${xorHash >>> 0}:${sumHash >>> 0}`;
}

/**
 * Checks whether any 1x1 block in `blocks` uses a structurally cancelled edge (`coeff === 0`)
 * or a non-constant pivot when the equation has a constant-coefficient active variable available.
 */
function needsWeightedBltRepair(arena: DAEBuilder, blocks: ArenaBltBlock[], sortedEquations?: number[]): boolean {
  let activeVarSet: Set<number> | null = null;
  const deps = new Set<number>();
  const paramCache = new Map<number, number | null>();
  let blockEqCount = 0;
  for (const blk of blocks) {
    blockEqCount += blk.eqIdxs.length;
    if (blk.eqIdxs.length !== 1 || blk.vars.length !== 1) continue;
    const eqIdx = blk.eqIdxs[0]!;
    const varIdx = blk.vars[0]!;
    const coeff = getEqConstLinearCoeff(arena, eqIdx, varIdx);
    if (coeff === 0) return true;
    const paramCoeff = coeff !== null ? coeff : getEqConstLinearCoeff(arena, eqIdx, varIdx, paramCache);
    if (coeff === null && arena.getEqKind(eqIdx) === EqKind.Simple) {
      const isTinyParamPivot = paramCoeff !== null && Math.abs(paramCoeff) < 1e-12;
      if (!activeVarSet) {
        activeVarSet = new Set<number>();
        for (const b of blocks) {
          for (const v of b.vars) activeVarSet.add(v);
        }
      }
      deps.clear();
      collectArenaExprDeps(arena, arena.getEqLhs(eqIdx), deps, true);
      collectArenaExprDeps(arena, arena.getEqRhs(eqIdx), deps, true);
      for (const d of deps) {
        if (d !== varIdx && activeVarSet.has(d)) {
          const dc = getEqConstLinearCoeff(arena, eqIdx, d);
          if (dc !== null && dc !== 0) return true;
          if (isTinyParamPivot) {
            const dpc = getEqConstLinearCoeff(arena, eqIdx, d, paramCache);
            if (dpc === null || Math.abs(dpc) >= 1e-9) return true;
          }
        }
      }
    }
  }
  if (sortedEquations && sortedEquations.length > blockEqCount) {
    return true;
  }
  return false;
}

/**
 * Rebuilds BLT matching and Tarjan SCCs with cancellation removal (`coeff === 0` excluded)
 * and lexicographic pivot-tier priority:
 * Tier 4 = isolated `v = expr`, Tier 3 = constant non-zero linear coeff,
 * Tier 2 = linear with parameter/constant multiplier, Tier 1 = variable-product or nonlinear.
 */
function rebuildWeightedBltAndScc(
  arena: DAEBuilder,
  eqIdxs: number[],
  varIdxs: number[],
  minMatchedEqs: number,
): ArenaBltResult | null {
  const E = eqIdxs.length;
  const V = varIdxs.length;
  if (E === 0 || V === 0) return null;

  const varToActive = new Map<number, number>();
  const activeVarSet = new Set<number>();
  for (let v = 0; v < V; v++) {
    const vIdx = varIdxs[v]!;
    varToActive.set(vIdx, v);
    activeVarSet.add(vIdx);
  }

  const adjV: Int32Array[] = new Array(E);
  const adjTier: Uint8Array[] = new Array(E);
  const reusableDeps = new Set<number>();
  const paramCache = new Map<number, number | null>();
  const edgeBuf: Array<{ v: number; tier: number; mag: number }> = [];

  for (let e = 0; e < E; e++) {
    const eqIdx = eqIdxs[e]!;
    reusableDeps.clear();
    const kind = arena.getEqKind(eqIdx);
    const lhs = kind === EqKind.Simple ? arena.getEqLhs(eqIdx) : -1;
    const rhs = kind === EqKind.Simple ? arena.getEqRhs(eqIdx) : -1;
    if (kind === EqKind.For) {
      const meta = arena.getForEquationMeta?.(eqIdx);
      if (meta) {
        for (const bEq of meta.bodyEquations) {
          collectArenaExprDeps(arena, bEq.lhsExprId, reusableDeps, true);
          collectArenaExprDeps(arena, bEq.rhsExprId, reusableDeps, true);
        }
      }
    } else {
      collectArenaExprDeps(arena, lhs, reusableDeps, true);
      collectArenaExprDeps(arena, rhs, reusableDeps, true);
    }

    edgeBuf.length = 0;
    for (const vIdx of reusableDeps) {
      const v = varToActive.get(vIdx);
      if (v === undefined) continue;
      if (kind === EqKind.Simple) {
        const coeff = getEqConstLinearCoeff(arena, eqIdx, vIdx);
        if (coeff === 0) continue;
        let tier = 1;
        let mag = 1;
        if (coeff !== null) {
          mag = Math.abs(coeff);
          tier = mag < 1e-12 ? 0 : isTargetVarExpr(arena, lhs, vIdx) || isTargetVarExpr(arena, rhs, vIdx) ? 4 : 3;
        } else {
          const pc = getEqConstLinearCoeff(arena, eqIdx, vIdx, paramCache);
          if (pc !== null && Math.abs(pc) < 1e-12) {
            tier = 0;
            mag = Math.abs(pc);
          } else {
            const lPivot = analyzeExprPivot(arena, lhs, vIdx, activeVarSet);
            const rPivot = analyzeExprPivot(arena, rhs, vIdx, activeVarSet);
            const totalCount = lPivot.count + rPivot.count;
            if (totalCount === 1 && (lPivot.count === 1 ? lPivot.linear : rPivot.linear)) {
              tier = 2;
              if (pc !== null) mag = Math.abs(pc);
            }
          }
        }
        edgeBuf.push({ v, tier, mag });
      } else {
        edgeBuf.push({ v, tier: 1, mag: 1 });
      }
    }

    edgeBuf.sort((a, b) => b.tier - a.tier);
    const vArr = new Int32Array(edgeBuf.length);
    const tArr = new Uint8Array(edgeBuf.length);
    for (let k = 0; k < edgeBuf.length; k++) {
      vArr[k] = edgeBuf[k]!.v;
      tArr[k] = edgeBuf[k]!.tier;
    }
    adjV[e] = vArr;
    adjTier[e] = tArr;
  }

  const eqMatch = new Int32Array(E).fill(-1);
  const varMatch = new Int32Array(V).fill(-1);
  const visitedVar = new Int32Array(V);
  let stamp = 1;

  const tryAugment = (startE: number, minNewTier: number, minKeepTier: number): boolean => {
    const dfs = (curE: number, curMinTier: number): boolean => {
      const vs = adjV[curE]!;
      const ts = adjTier[curE]!;
      for (let k = 0; k < vs.length; k++) {
        if (ts[k]! < curMinTier) break;
        const v = vs[k]!;
        if (visitedVar[v] === stamp) continue;
        visitedVar[v] = stamp;
        const prevE = varMatch[v]!;
        if (prevE === -1 || dfs(prevE, minKeepTier)) {
          eqMatch[curE] = v;
          varMatch[v] = curE;
          return true;
        }
      }
      return false;
    };
    stamp++;
    return dfs(startE, minNewTier);
  };

  const runPass = (minNewTier: number, minKeepTier: number): void => {
    for (let e = 0; e < E; e++) {
      if (eqMatch[e] !== -1) continue;
      const vs = adjV[e]!;
      const ts = adjTier[e]!;
      for (let k = 0; k < vs.length; k++) {
        if (ts[k]! < minNewTier) break;
        const v = vs[k]!;
        if (varMatch[v] === -1) {
          eqMatch[e] = v;
          varMatch[v] = e;
          break;
        }
      }
    }
    for (let e = 0; e < E; e++) {
      if (eqMatch[e] === -1) {
        tryAugment(e, minNewTier, minKeepTier);
      }
    }
  };

  runPass(3, 3);
  runPass(2, 2);
  runPass(1, 2);
  runPass(1, 1);
  runPass(0, 1);
  runPass(0, 0);

  let matchedCount = 0;
  for (let e = 0; e < E; e++) {
    if (eqMatch[e] !== -1) matchedCount++;
  }
  if (matchedCount < minMatchedEqs) return null;

  const indexArr = new Int32Array(E).fill(-1);
  const lowlink = new Int32Array(E);
  const onStack = new Uint8Array(E);
  const sccStack = new Int32Array(E);
  let sccTop = 0;
  let nextIdx = 0;

  const dfsNode = new Int32Array(E);
  const dfsEdge = new Int32Array(E);
  let dfsTop = 0;

  const sortedEquations: number[] = [];
  const blocks: ArenaBltBlock[] = [];

  for (let start = 0; start < E; start++) {
    if (eqMatch[start] === -1 || indexArr[start] !== -1) continue;
    indexArr[start] = lowlink[start] = nextIdx++;
    sccStack[sccTop++] = start;
    onStack[start] = 1;
    dfsNode[0] = start;
    dfsEdge[0] = 0;
    dfsTop = 1;

    while (dfsTop > 0) {
      const u = dfsNode[dfsTop - 1]!;
      const k = dfsEdge[dfsTop - 1]!;
      const vs = adjV[u]!;
      if (k < vs.length) {
        dfsEdge[dfsTop - 1] = k + 1;
        const v = vs[k]!;
        if (v === eqMatch[u]) continue;
        const w = varMatch[v]!;
        if (w < 0 || w === u || eqMatch[w] === -1) continue;
        if (indexArr[w] === -1) {
          indexArr[w] = lowlink[w] = nextIdx++;
          sccStack[sccTop++] = w;
          onStack[w] = 1;
          dfsNode[dfsTop] = w;
          dfsEdge[dfsTop] = 0;
          dfsTop++;
        } else if (onStack[w] === 1) {
          if (indexArr[w]! < lowlink[u]!) lowlink[u] = indexArr[w]!;
        }
      } else {
        dfsTop--;
        if (dfsTop > 0) {
          const parent = dfsNode[dfsTop - 1]!;
          if (lowlink[u]! < lowlink[parent]!) lowlink[parent] = lowlink[u]!;
        }
        if (lowlink[u] === indexArr[u]) {
          const bEqs: number[] = [];
          const bVars: number[] = [];
          while (true) {
            const member = sccStack[--sccTop]!;
            onStack[member] = 0;
            const eqIdx = eqIdxs[member]!;
            const varIdx = varIdxs[eqMatch[member]!]!;
            bEqs.push(eqIdx);
            bVars.push(varIdx);
            sortedEquations.push(eqIdx);
            if (member === u) break;
          }
          blocks.push({ eqIdxs: bEqs, vars: bVars });
        }
      }
    }
  }

  const resultBlocks: ArenaBltBlock[] = [];
  for (let v = 0; v < V; v++) {
    if (varMatch[v] === -1) {
      resultBlocks.push({ eqIdxs: [], vars: [varIdxs[v]!] });
    }
  }
  resultBlocks.push(...blocks);
  for (let e = 0; e < E; e++) {
    if (eqMatch[e] === -1) {
      const eqIdx = eqIdxs[e]!;
      sortedEquations.push(eqIdx);
      resultBlocks.push({ eqIdxs: [eqIdx], vars: [] });
    }
  }

  return { sortedEquations, blocks: resultBlocks };
}

function repairBlocksWithWeightedBlt(arena: DAEBuilder, sortedEquations: number[], blocks: ArenaBltBlock[]): void {
  if (!needsWeightedBltRepair(arena, blocks, sortedEquations)) return;
  const allEqs: number[] = [];
  const seenEqs = new Set<number>();
  const allVars: number[] = [];
  const seenVars = new Set<number>();
  let minMatchedEqs = 0;
  for (const blk of blocks) {
    for (const eq of blk.eqIdxs) {
      if (!seenEqs.has(eq)) {
        seenEqs.add(eq);
        allEqs.push(eq);
      }
    }
    for (const v of blk.vars) {
      if (!seenVars.has(v)) {
        seenVars.add(v);
        allVars.push(v);
      }
    }
    if (blk.eqIdxs.length > 0 && blk.vars.length > 0) {
      minMatchedEqs += Math.min(blk.eqIdxs.length, blk.vars.length);
    }
  }
  // Unmatched equations from WASM BLT reside in `sortedEquations` without a block entry.
  for (const eq of sortedEquations) {
    if (!seenEqs.has(eq)) {
      seenEqs.add(eq);
      allEqs.push(eq);
    }
  }
  const repaired = rebuildWeightedBltAndScc(arena, allEqs, allVars, minMatchedEqs);
  if (repaired) {
    sortedEquations.length = 0;
    sortedEquations.push(...repaired.sortedEquations);
    blocks.length = 0;
    blocks.push(...repaired.blocks);
  }
}

/**
 * Performs Block Lower Triangular (BLT) transformation natively on the DAEBuilder
 * by constructing adjacency matrices directly from arena expression graphs.
 */
interface CachedArenaBlt extends ArenaBltResult {
  varCount: number;
  eqCount: number;
  stateKey: string;
  dummyKey: string;
}

interface ArenaBltInternals {
  cachedBlt?: CachedArenaBlt;
  _renamedVars?: { size: number };
  forMeta?: { size: number };
  removedEquations?: Set<number>;
  varExpressions?: Map<number, number>;
  syncWasmStringPool?: () => void;
}

export function performBltTransformationArena(
  arena: DAEBuilder,
  stateVars?: Set<string | number>,
  dummyDerivatives?: Set<string | number>,
  parameterVars?: Set<number>,
): ArenaBltResult {
  const arenaInternal = arena as unknown as ArenaBltInternals;
  const stateKey = hashVarSet(stateVars);
  const dummyKey = hashVarSet(dummyDerivatives);
  const cached = arenaInternal.cachedBlt;
  if (
    cached &&
    cached.varCount === arena.varCount &&
    cached.eqCount === arena.eqCount &&
    cached.stateKey === stateKey &&
    cached.dummyKey === dummyKey
  ) {
    return cached;
  }

  if (!isInitialized) {
    throw new Error("BLT WASM engine not initialized. Call initBltWasm() first.");
  }

  // Identify variables produced by FMU subsystems (known at each step, solved outside Modelica algebraic loops)
  const fmuOutputVarIndices = new Set<number>();
  const fmuInstances = arena.extensionMetadata?.fmuInstances as
    { instanceName?: string; outputs?: string[] }[] | undefined;
  if (Array.isArray(fmuInstances)) {
    for (const fmu of fmuInstances) {
      for (const outName of fmu.outputs || []) {
        const fullName = fmu.instanceName ? `${fmu.instanceName}.${outName}` : outName;
        const vId = arena.getVarIdxByName(fullName);
        if (vId >= 0) fmuOutputVarIndices.add(vId);
      }
    }
  }

  // Zero-crossing in-WASM CSR + BLT path operating directly on `arena.ptr`
  if (
    arena.ptr !== 0 &&
    arenaInternal._renamedVars?.size === 0 &&
    arenaInternal.forMeta?.size === 0 &&
    typeof arena.exports?.computeBltFromArena === "function" &&
    typeof arena.exports?.alloc === "function" &&
    typeof arena.exports?.free === "function"
  ) {
    const totalVars = arena.varCount;
    const totalEqs = arena.eqCount;
    if (totalVars === 0 || totalEqs === 0) {
      return { sortedEquations: [], blocks: [] };
    }

    if (
      arenaInternal.removedEquations &&
      arenaInternal.removedEquations.size > 0 &&
      typeof arena.exports?.dae_setEqRemoved === "function"
    ) {
      for (const remEq of arenaInternal.removedEquations) {
        arena.exports.dae_setEqRemoved(arena.ptr, remEq, true);
      }
    }

    let maskPtr = 0;
    let resPtr = 0;
    const sortedEquations: number[] = [];
    const blocks: ArenaBltBlock[] = [];

    try {
      const hasVarExpressions = !parameterVars && (arenaInternal.varExpressions?.size ?? 0) > 0;
      const needsMask =
        fmuOutputVarIndices.size > 0 ||
        (stateVars && stateVars.size > 0) ||
        (dummyDerivatives && dummyDerivatives.size > 0) ||
        (parameterVars && parameterVars.size > 0) ||
        hasVarExpressions;

      if (needsMask) {
        maskPtr = arena.exports.alloc(totalVars);
        const maskView = new Uint8Array(arena.exports.memory.buffer, maskPtr, totalVars);
        maskView.fill(0);
        if (stateVars) {
          for (const sv of stateVars) {
            const idx = typeof sv === "number" ? sv : arena.getVarIdxByName(sv);
            if (idx >= 0 && idx < totalVars) maskView[idx]! |= 1;
          }
        }
        if (dummyDerivatives) {
          for (const dd of dummyDerivatives) {
            const idx = typeof dd === "number" ? dd : arena.getVarIdxByName(dd);
            if (idx >= 0 && idx < totalVars) maskView[idx]! |= 2;
          }
        }
        for (const fmuVar of fmuOutputVarIndices) {
          if (fmuVar >= 0 && fmuVar < totalVars) maskView[fmuVar]! |= 4;
        }
        if (parameterVars) {
          for (const pVar of parameterVars) {
            if (pVar >= 0 && pVar < totalVars) maskView[pVar]! |= 4;
          }
        } else if (hasVarExpressions && arenaInternal.varExpressions) {
          for (const vIdx of arenaInternal.varExpressions.keys()) {
            if (vIdx >= 0 && vIdx < totalVars && (maskView[vIdx]! & 1) === 0) {
              maskView[vIdx]! |= 4;
            }
          }
        }
      }

      if (typeof arenaInternal.syncWasmStringPool === "function") {
        arenaInternal.syncWasmStringPool();
      }

      resPtr = arena.exports.computeBltFromArena(arena.ptr, maskPtr, parameterVars ? 1 : 0, stateVars ? 1 : 0);

      if (resPtr !== 0) {
        const headerView = new Int32Array(arena.exports.memory.buffer, resPtr, 3);
        const numBlocks = headerView[0]!;
        const activeEqCount = headerView[1]!;
        const blocksWordsWritten = headerView[2]!;

        if (activeEqCount > 0) {
          const outEqsView = new Int32Array(arena.exports.memory.buffer, resPtr + 12, activeEqCount);
          for (let i = 0; i < activeEqCount; i++) {
            sortedEquations.push(outEqsView[i]!);
          }

          const outBlocksView = new Int32Array(
            arena.exports.memory.buffer,
            resPtr + 12 + activeEqCount * 4,
            blocksWordsWritten,
          );
          let blocksCursor = 1;
          for (let b = 0; b < numBlocks; b++) {
            const bEqCount = outBlocksView[blocksCursor++] ?? 0;
            const bVarCount = outBlocksView[blocksCursor++] ?? 0;
            const bEqs: number[] = [];
            for (let k = 0; k < bEqCount; k++) {
              bEqs.push(outBlocksView[blocksCursor++] ?? 0);
            }
            const bVars: number[] = [];
            for (let k = 0; k < bVarCount; k++) {
              bVars.push(outBlocksView[blocksCursor++] ?? 0);
            }
            blocks.push({ eqIdxs: bEqs, vars: bVars });
          }
        }
      }
    } finally {
      if (typeof arena.exports?.free === "function") {
        if (resPtr !== 0) arena.exports.free(resPtr);
        if (maskPtr !== 0) arena.exports.free(maskPtr);
      }
    }

    repairBlocksWithWeightedBlt(arena, sortedEquations, blocks);
    tearBltBlocksArena(arena, blocks);

    const result: ArenaBltResult = {
      sortedEquations,
      blocks,
    };

    arenaInternal.cachedBlt = {
      ...result,
      varCount: arena.varCount,
      eqCount: arena.eqCount,
      stateKey,
      dummyKey,
    };

    return result;
  }

  // 1. Identify active continuous/discrete variables and non-binding equations
  const activeVarIndices: number[] = [];
  const varToActiveMap = new Map<number, number>();

  for (let i = 0; i < arena.varCount; i++) {
    if (arena.isVarRemoved(i)) continue;
    if (fmuOutputVarIndices.has(i)) continue;
    const variability = arena.getVarVariability(i);
    // Ignore parameter/constant variables during dynamic equation BLT
    if (
      variability === Variability.Parameter ||
      variability === Variability.Constant ||
      variability === Variability.Discrete ||
      (parameterVars ? parameterVars.has(i) : arena.hasExplicitVarExpression?.(i) && (!stateVars || !stateVars.has(i)))
    ) {
      continue;
    }
    // If state variables are specified, the state variable x itself is known at each integration step
    // (its derivative der(x) is what needs to be solved, unless in dummyDerivatives).
    if (stateVars && stateVars.has(i) && (!dummyDerivatives || !dummyDerivatives.has(i))) {
      continue;
    }
    varToActiveMap.set(i, activeVarIndices.length);
    activeVarIndices.push(i);
  }

  const activeEqIndices: number[] = [];
  for (let i = 0; i < arena.eqCount; i++) {
    if (arena.isEqRemoved?.(i) || arena.isEqInitial?.(i)) continue;
    const eqFlags = arena.getEqFlags?.(i) ?? 0;
    if (eqFlags !== -1 && eqFlags >>> 0 !== 0xffffffff && (eqFlags & 1) /* FLAG_EQ_INITIAL */ !== 0) continue;
    const kind = arena.getEqKind(i);
    // Include only dynamic Simple and For equations (exclude InitialSimple and InitialFor)
    if (kind === EqKind.Simple) {
      const lhs = arena.getEqLhs(i);
      const rhs = arena.getEqRhs(i);
      if (lhs === rhs) continue;
      if (
        lhs >= 0 &&
        rhs >= 0 &&
        ((arena.getExprKind(lhs) === ExprKind.Name &&
          arena.getExprKind(rhs) === ExprKind.Name &&
          arena.getExprData1(lhs) === arena.getExprData1(rhs)) ||
          (arena.getExprKind(lhs) === ExprKind.RealLiteral &&
            arena.getExprKind(rhs) === ExprKind.RealLiteral &&
            arena.getExprRealValue(lhs) === arena.getExprRealValue(rhs)) ||
          (arena.getExprKind(lhs) === ExprKind.IntLiteral &&
            arena.getExprKind(rhs) === ExprKind.IntLiteral &&
            arena.getExprData1(lhs) === arena.getExprData1(rhs)))
      ) {
        continue;
      }
      activeEqIndices.push(i);
    } else if (kind === EqKind.For) {
      activeEqIndices.push(i);
    }
  }

  const varCount = activeVarIndices.length;
  const eqCount = activeEqIndices.length;

  if (varCount === 0 || eqCount === 0) {
    return { sortedEquations: [], blocks: [] };
  }

  // 2. Build Adjacency List (CSR format directly via flat Int32Array without intermediate JS arrays)
  const reusableDeps = new Set<number>();
  let flatCapacity = Math.max(1024, eqCount * 6);
  let flatAdj = new Int32Array(flatCapacity);
  let cursor = 0;

  for (let e = 0; e < eqCount; e++) {
    const eqIdx = activeEqIndices[e]!;
    const kind = arena.getEqKind(eqIdx);
    reusableDeps.clear();

    if (kind === EqKind.For) {
      const meta = arena.getForEquationMeta?.(eqIdx);
      if (meta) {
        for (const bEq of meta.bodyEquations) {
          collectArenaExprDeps(arena, bEq.lhsExprId, reusableDeps, true);
          collectArenaExprDeps(arena, bEq.rhsExprId, reusableDeps, true);
        }
      }
    } else {
      const lhs = arena.getEqLhs(eqIdx);
      const rhs = arena.getEqRhs(eqIdx);
      collectArenaExprDeps(arena, lhs, reusableDeps, true);
      collectArenaExprDeps(arena, rhs, reusableDeps, true);
    }

    if (cursor + 1 + reusableDeps.size > flatAdj.length) {
      const newCapacity = Math.max(flatAdj.length * 2, cursor + 1 + reusableDeps.size);
      const newBuf = new Int32Array(newCapacity);
      newBuf.set(flatAdj);
      flatAdj = newBuf;
    }

    const countSlot = cursor++;
    let activeCount = 0;
    for (const varIdx of reusableDeps) {
      const activeIdx = varToActiveMap.get(varIdx);
      if (activeIdx !== undefined) {
        flatAdj[cursor++] = activeIdx;
        activeCount++;
      }
    }
    flatAdj[countSlot] = activeCount;
  }

  const totalInts = cursor;
  let adjPtr = 0;
  let outEqsPtr = 0;
  let outBlocksPtr = 0;
  const sortedEquations: number[] = [];
  const blocks: ArenaBltBlock[] = [];

  try {
    adjPtr = alloc(totalInts * 4);
    new Int32Array(memory.buffer, adjPtr, totalInts).set(flatAdj.subarray(0, totalInts));

    // 3. Allocate outputs
    // outEqs: i32[eqCount]
    // outBlocks: i32[1 + (eqCount + varCount) * 4]
    const blocksBufCapacity = 1 + (eqCount + varCount) * 4;
    outEqsPtr = alloc(eqCount * 4);
    outBlocksPtr = alloc(blocksBufCapacity * 4);

    // 4. Compute BLT in WASM
    const numBlocks = computeBlt(varCount, eqCount, adjPtr, outEqsPtr, outBlocksPtr);

    // 5. Read back results
    const outEqsView = new Int32Array(memory.buffer, outEqsPtr, eqCount);
    for (let i = 0; i < eqCount; i++) {
      const activeEqIdx = outEqsView[i]!;
      const origIdx = activeEqIndices[activeEqIdx];
      if (origIdx !== undefined) {
        sortedEquations.push(origIdx);
      }
    }

    const outBlocksView = new Int32Array(memory.buffer, outBlocksPtr, blocksBufCapacity);
    let blocksCursor = 1;
    for (let b = 0; b < numBlocks; b++) {
      const bEqCount = outBlocksView[blocksCursor++] ?? 0;
      const bVarCount = outBlocksView[blocksCursor++] ?? 0;

      const bEqs: number[] = [];
      for (let k = 0; k < bEqCount; k++) {
        const activeEqIdx = outBlocksView[blocksCursor++] ?? 0;
        const origEqIdx = activeEqIndices[activeEqIdx];
        if (origEqIdx !== undefined) bEqs.push(origEqIdx);
      }

      const bVars: number[] = [];
      for (let k = 0; k < bVarCount; k++) {
        const activeVarIdx = outBlocksView[blocksCursor++] ?? 0;
        const origVarIdx = activeVarIndices[activeVarIdx];
        if (origVarIdx !== undefined) bVars.push(origVarIdx);
      }

      blocks.push({ eqIdxs: bEqs, vars: bVars });
    }
  } finally {
    if (typeof free === "function") {
      if (outBlocksPtr !== 0) free(outBlocksPtr);
      if (outEqsPtr !== 0) free(outEqsPtr);
      if (adjPtr !== 0) free(adjPtr);
    }
  }

  repairBlocksWithWeightedBlt(arena, sortedEquations, blocks);
  tearBltBlocksArena(arena, blocks);

  const result: ArenaBltResult = {
    sortedEquations,
    blocks,
  };

  arenaInternal.cachedBlt = {
    ...result,
    varCount: arena.varCount,
    eqCount: arena.eqCount,
    stateKey,
    dummyKey,
  };

  return result;
}
