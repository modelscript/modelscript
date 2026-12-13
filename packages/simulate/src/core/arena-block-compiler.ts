// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  BinOp,
  DAEBuilder,
  EqKind,
  ExprKind,
  UnaryOp,
  VarType,
  Variability,
  differentiateArenaExpression,
  evalTable1DValue,
  evalTimeTableNextEvent,
  evalTimeTableTmax,
  evalTimeTableTmin,
  evalTimeTableValue,
  getOrCreateCachedTable,
  isolateSymbolicallyArena,
  performBltTransformationArena,
  type ArenaExecutionBlock,
} from "@modelscript/runtime";
import { evaluateArenaDualFlat, evaluateArenaRuntime } from "@modelscript/runtime/wasm_evaluator.js";
import type {
  FmuInstanceMetadata,
  FmuSubsystem,
  FmuSubsystemRegistry,
} from "@modelscript/runtime/wasm_fmu_subsystem.js";
import { getClockedHoldSlotName, type ArenaClockedRuntime } from "./arena-clocked-runtime.js";
import {
  collectAlgorithmWrittenVarIdxs,
  evalDigitalTableByName,
  evalDynamicDigitalNameStr,
  executeDigitalAlgorithmSections,
  type ArenaDigitalRuntime,
} from "./arena-digital-runtime.js";
import {
  SQRT_EPS,
  createDynamicFunction,
  type FlatBytecodeCache,
  type SafetyViolationRecord,
  type SystemExecutionBlock,
  type TornExecutionPlan,
  type WasmArenaExports,
  type WasmEventLogEntry,
  type WasmZcfDescriptor,
} from "./arena-sim-types.js";
import { buildArenaExecutionBlocks, resolveArenaOutputs } from "./arena-structural-reduction.js";

export interface ArenaBlockCompilerHost {
  arena: DAEBuilder;
  stateVars: Set<number>;
  executionBlocks: ArenaExecutionBlock[];
  preValuesByStringId: Float64Array;
  _cachedFlatBytecode: FlatBytecodeCache | null;
  whenClauses?:
    | Array<{
        conditionExprId: number;
        actions?: ReadonlyArray<{ type: string; targetNameId: number; exprId: number }> | undefined;
      }>
    | undefined;
  eventIndicators?: Array<{ exprId: number; direction: -1 | 0 | 1; clauseIndices?: number[] | undefined }> | undefined;
  stateMachineRuntimes?: unknown[] | undefined;
  assertions?: unknown[] | undefined;
  fmuMappings?: unknown[] | undefined;
  frictionStateMappings?: unknown[] | undefined;
  fmuRegistry?: FmuSubsystemRegistry | undefined;
  fmuLoader?: ((fmuPath: string, instance: FmuInstanceMetadata) => FmuSubsystem) | undefined;
  clockedRuntime?: ArenaClockedRuntime | null | undefined;
  digitalRuntime?: ArenaDigitalRuntime | null | undefined;
  getNewtonScratchDualStack(): Float64Array;
  solveNewtonBlock(block: Extract<ArenaExecutionBlock, { type: "system" }>, valuesByStringId: Float64Array): void;
}

/**
 * Resolves a constant integer subscripted variable name `base[i,j,...]` when all indices
 * are numeric literals, returning `null` for dynamic or non-constant subscripts.
 */
function resolveConstSubscriptName(arena: DAEBuilder, exprId: number): string | null {
  const baseId = arena.getExprData1(exprId);
  if (baseId < 0 || arena.getExprKind(baseId) !== ExprKind.Name) return null;
  const baseName = arena.interner.resolve(arena.getExprData1(baseId));
  if (!baseName) return null;
  const firstIdxId = arena.getExprLeft(exprId);
  const rawCount = arena.getExprRight(exprId);
  const idxCount =
    rawCount > 0 && rawCount !== 0xffffffff ? rawCount : firstIdxId >= 0 && firstIdxId !== 0xffffffff ? 1 : 0;
  if (idxCount <= 0) return null;
  const parts: string[] = [];
  for (let i = 0; i < idxCount; i++) {
    const idxExprId = i === 0 ? firstIdxId : arena.getExprLeft(exprId + i);
    if (idxExprId < 0) return null;
    const ik = arena.getExprKind(idxExprId);
    if (ik === ExprKind.IntLiteral || ik === ExprKind.BoolLiteral || ik === ExprKind.EnumLiteral) {
      parts.push(String(arena.getExprData1(idxExprId)));
    } else if (ik === ExprKind.RealLiteral) {
      const rv = arena.getExprRealValue(idxExprId);
      if (!Number.isInteger(rv)) return null;
      parts.push(String(rv));
    } else {
      return null;
    }
  }
  return `${baseName}[${parts.join(",")}]`;
}

/**
 * Resolves a scalarized `Complex` record expression into `{ reJs, imJs }` JavaScript snippets
 * reading the underlying `.re` / `.im` slots directly from `env`.
 */
type ScalarOperatorKind = "add" | "sub" | "neg" | "mul" | "div";

/**
 * Recognizes overloaded Modelica operator-record calls (e.g. `Complex*.'-'.subtract`, `Complex*.'+'`)
 * after scalarization or on record arguments.
 */
function parseScalarOperatorCall(fnName: string, argc: number): ScalarOperatorKind | null {
  if (argc === 1 && (fnName.endsWith(".'-'.negate") || fnName.endsWith(".'-'"))) {
    return "neg";
  }
  if (argc >= 2) {
    if (fnName.endsWith(".'+'.add") || fnName.endsWith(".'+'")) return "add";
    if (fnName.endsWith(".'-'.subtract") || fnName.endsWith(".'-'")) return "sub";
    if (fnName.endsWith(".'*'.multiply") || fnName.endsWith(".'*'")) return "mul";
    if (fnName.endsWith(".'/'.divide") || fnName.endsWith(".'/'")) return "div";
  }
  return null;
}

/**
 * Emits a JS expression for a binary scalar arithmetic operation (`+`, `-`, `*`, `/`).
 */
function emitBinaryOpJs(op: Exclude<ScalarOperatorKind, "neg">, aJs: string, bJs: string): string {
  switch (op) {
    case "add":
      return `((${aJs}) + (${bJs}))`;
    case "sub":
      return `((${aJs}) - (${bJs}))`;
    case "mul":
      return `((${aJs}) * (${bJs}))`;
    case "div":
      return `((${aJs}) / (${bJs}))`;
  }
}

/**
 * Emits a dual-number derivative JS expression for binary arithmetic (`add`, `sub`, `mul`, `div`).
 */
function emitBinaryDualJs(
  op: Exclude<ScalarOperatorKind, "neg">,
  dL: string,
  dR: string,
  arena: DAEBuilder,
  lId: number,
  rId: number,
): string {
  if (dL === "0" && dR === "0") return "0";
  switch (op) {
    case "add":
      if (dL === "0") return dR;
      if (dR === "0") return dL;
      return `((${dL}) + (${dR}))`;
    case "sub":
      if (dL === "0") return `(-(${dR}))`;
      if (dR === "0") return dL;
      return `((${dL}) - (${dR}))`;
    case "mul": {
      const vL = arenaExprToJs(arena, lId);
      const vR = arenaExprToJs(arena, rId);
      if (dL === "0") return `((${vL}) * (${dR}))`;
      if (dR === "0") return `((${dL}) * (${vR}))`;
      return `((${dL}) * (${vR}) + (${vL}) * (${dR}))`;
    }
    case "div": {
      const vL = arenaExprToJs(arena, lId);
      const vR = arenaExprToJs(arena, rId);
      if (dR === "0") return `((${dL}) / (${vR}))`;
      if (dL === "0") return `(-((${vL}) * (${dR})) / ((${vR}) * (${vR})))`;
      return `(((${dL}) * (${vR}) - (${vL}) * (${dR})) / ((${vR}) * (${vR})))`;
    }
  }
}

function resolveComplexPartsJs(arena: DAEBuilder, exprId: number, depth = 0): { reJs: string; imJs: string } | null {
  if (exprId < 0 || depth > 12) return null;
  const kind = arena.getExprKind(exprId);
  if (kind === ExprKind.Name || kind === ExprKind.Subscript) {
    const baseName =
      kind === ExprKind.Name
        ? arena.interner.resolve(arena.getExprData1(exprId))
        : resolveConstSubscriptName(arena, exprId);
    if (!baseName) return null;
    const reIdx = arena.getVarIdxByName(`${baseName}.re`);
    const imIdx = arena.getVarIdxByName(`${baseName}.im`);
    if (reIdx >= 0 && imIdx >= 0) {
      return {
        reJs: `env[${arena.getVarNameId(reIdx)}]`,
        imJs: `env[${arena.getVarNameId(imIdx)}]`,
      };
    }
    return null;
  }
  if (kind === ExprKind.Negate || (kind === ExprKind.Unary && arena.getExprData1(exprId) === UnaryOp.Negate)) {
    const inner = resolveComplexPartsJs(arena, arena.getExprLeft(exprId), depth + 1);
    return inner ? { reJs: `(-(${inner.reJs}))`, imJs: `(-(${inner.imJs}))` } : null;
  }
  if (kind === ExprKind.Binary) {
    const op = arena.getExprData1(exprId);
    const lId = arena.getExprLeft(exprId);
    const rId = arena.getExprRight(exprId);
    const lc = resolveComplexPartsJs(arena, lId, depth + 1);
    const rc = resolveComplexPartsJs(arena, rId, depth + 1);
    if (!lc && !rc) return null;
    if (op === BinOp.Add || op === BinOp.ElemAdd) {
      const lr = lc ? lc.reJs : arenaExprToJs(arena, lId);
      const li = lc ? lc.imJs : "0";
      const rr = rc ? rc.reJs : arenaExprToJs(arena, rId);
      const ri = rc ? rc.imJs : "0";
      return { reJs: `((${lr}) + (${rr}))`, imJs: `((${li}) + (${ri}))` };
    }
    if (op === BinOp.Sub || op === BinOp.ElemSub) {
      const lr = lc ? lc.reJs : arenaExprToJs(arena, lId);
      const li = lc ? lc.imJs : "0";
      const rr = rc ? rc.reJs : arenaExprToJs(arena, rId);
      const ri = rc ? rc.imJs : "0";
      return { reJs: `((${lr}) - (${rr}))`, imJs: `((${li}) - (${ri}))` };
    }
    if (op === BinOp.Mul || op === BinOp.ElemMul) {
      if (lc && rc) {
        return {
          reJs: `((${lc.reJs}) * (${rc.reJs}) - (${lc.imJs}) * (${rc.imJs}))`,
          imJs: `((${lc.reJs}) * (${rc.imJs}) + (${lc.imJs}) * (${rc.reJs}))`,
        };
      }
      const c = lc ?? rc!;
      const s = arenaExprToJs(arena, lc ? rId : lId);
      return { reJs: `((${c.reJs}) * (${s}))`, imJs: `((${c.imJs}) * (${s}))` };
    }
    if (op === BinOp.Div || op === BinOp.ElemDiv) {
      if (lc && !rc) {
        const s = arenaExprToJs(arena, rId);
        return { reJs: `((${lc.reJs}) / (${s}))`, imJs: `((${lc.imJs}) / (${s}))` };
      }
      if (lc && rc) {
        const den = `((${rc.reJs}) * (${rc.reJs}) + (${rc.imJs}) * (${rc.imJs}))`;
        return {
          reJs: `(((${lc.reJs}) * (${rc.reJs}) + (${lc.imJs}) * (${rc.imJs})) / ${den})`,
          imJs: `(((${lc.imJs}) * (${rc.reJs}) - (${lc.reJs}) * (${rc.imJs})) / ${den})`,
        };
      }
    }
    return null;
  }
  if (kind === ExprKind.Call) {
    const fnName = arena.interner.resolve(arena.getExprData1(exprId)) ?? "";
    const argc = arena.getExprRight(exprId);
    const firstArg = arena.getExprLeft(exprId);
    if (fnName === "Complex" || fnName.endsWith(".Complex") || fnName.endsWith(".'constructor'.fromReal")) {
      if (argc >= 2) {
        return {
          reJs: arenaExprToJs(arena, firstArg),
          imJs: arenaExprToJs(arena, arena.getExprLeft(exprId + 1)),
        };
      }
      if (argc === 1) {
        return { reJs: arenaExprToJs(arena, firstArg), imJs: "0" };
      }
    }
    if (fnName === "Modelica.ComplexMath.conj" || fnName === "ComplexMath.conj" || fnName === "conj") {
      const inner = argc >= 1 ? resolveComplexPartsJs(arena, firstArg, depth + 1) : null;
      return inner ? { reJs: inner.reJs, imJs: `(-(${inner.imJs}))` } : null;
    }
    if (fnName === "Modelica.ComplexMath.fromPolar" || fnName === "ComplexMath.fromPolar") {
      if (argc >= 2) {
        const lenJs = arenaExprToJs(arena, firstArg);
        const phiJs = arenaExprToJs(arena, arena.getExprLeft(exprId + 1));
        return {
          reJs: `((${lenJs}) * Math.cos(${phiJs}))`,
          imJs: `((${lenJs}) * Math.sin(${phiJs}))`,
        };
      }
    }
    if (fnName === "noEvent" || fnName === "homotopy") {
      return argc >= 1 ? resolveComplexPartsJs(arena, firstArg, depth + 1) : null;
    }
    if (fnName === "smooth") {
      return argc > 1
        ? resolveComplexPartsJs(arena, arena.getExprLeft(exprId + 1), depth + 1)
        : argc >= 1
          ? resolveComplexPartsJs(arena, firstArg, depth + 1)
          : null;
    }
    const opKind = parseScalarOperatorCall(fnName, argc);
    if (opKind === "neg") {
      const inner = resolveComplexPartsJs(arena, firstArg, depth + 1);
      return inner ? { reJs: `(-(${inner.reJs}))`, imJs: `(-(${inner.imJs}))` } : null;
    }
    if (opKind === "add" || opKind === "sub") {
      const l = resolveComplexPartsJs(arena, firstArg, depth + 1);
      const r = resolveComplexPartsJs(arena, arena.getExprLeft(exprId + 1), depth + 1);
      if (l && r) {
        const sign = opKind === "add" ? "+" : "-";
        return { reJs: `((${l.reJs}) ${sign} (${r.reJs}))`, imJs: `((${l.imJs}) ${sign} (${r.imJs}))` };
      }
    }
    if (opKind === "mul") {
      const a0 = firstArg;
      const a1 = arena.getExprLeft(exprId + 1);
      const l = resolveComplexPartsJs(arena, a0, depth + 1);
      const r = resolveComplexPartsJs(arena, a1, depth + 1);
      if (l && r) {
        return {
          reJs: `((${l.reJs}) * (${r.reJs}) - (${l.imJs}) * (${r.imJs}))`,
          imJs: `((${l.reJs}) * (${r.imJs}) + (${l.imJs}) * (${r.reJs}))`,
        };
      }
      if (l || r) {
        const c = l ?? r!;
        const s = arenaExprToJs(arena, l ? a1 : a0);
        return { reJs: `((${c.reJs}) * (${s}))`, imJs: `((${c.imJs}) * (${s}))` };
      }
    }
    if (opKind === "div") {
      const a0 = firstArg;
      const a1 = arena.getExprLeft(exprId + 1);
      const l = resolveComplexPartsJs(arena, a0, depth + 1);
      const r = resolveComplexPartsJs(arena, a1, depth + 1);
      if (l && !r) {
        const s = arenaExprToJs(arena, a1);
        return { reJs: `((${l.reJs}) / (${s}))`, imJs: `((${l.imJs}) / (${s}))` };
      }
      if (l && r) {
        const den = `((${r.reJs}) * (${r.reJs}) + (${r.imJs}) * (${r.imJs}))`;
        return {
          reJs: `(((${l.reJs}) * (${r.reJs}) + (${l.imJs}) * (${r.imJs})) / ${den})`,
          imJs: `(((${l.imJs}) * (${r.reJs}) - (${l.reJs}) * (${r.imJs})) / ${den})`,
        };
      }
    }
  }
  return null;
}

/**
 * Resolves a 1D scalarized array expression into an array of JS expressions reading each element.
 */
function resolveArrayElementsJs(arena: DAEBuilder, exprId: number): string[] | null {
  if (exprId < 0) return null;
  const kind = arena.getExprKind(exprId);
  if (kind === ExprKind.Name) {
    const name = arena.interner.resolve(arena.getExprData1(exprId));
    if (!name) return null;
    const elems: string[] = [];
    for (let k = 1; k <= 64; k++) {
      const vIdx = arena.getVarIdxByName(`${name}[${k}]`);
      if (vIdx < 0) break;
      elems.push(`env[${arena.getVarNameId(vIdx)}]`);
    }
    return elems.length > 0 ? elems : null;
  }
  if (kind === ExprKind.ArrayCtor) {
    const count = arena.getExprData1(exprId);
    if (count <= 0 || count > 64) return null;
    const redirect = arena.getExprRight(exprId);
    const baseId = redirect >= 0 && redirect !== 0xffffffff ? redirect : exprId;
    const elems: string[] = [];
    for (let i = 0; i < count; i++) {
      const elemId = i === 0 ? arena.getExprLeft(exprId) : arena.getExprLeft(baseId + i);
      elems.push(arenaExprToJs(arena, elemId));
    }
    return elems;
  }
  return null;
}

/**
 * Recursively lowers an arena expression (`exprId`) into a JavaScript expression string reading `env[nameId]`.
 */
export function arenaExprToJs(arena: DAEBuilder, exprId: number): string {
  if (exprId < 0) return "0";
  const kind = arena.getExprKind(exprId);
  switch (kind) {
    case ExprKind.RealLiteral:
      return arena.getExprRealValue(exprId).toString();
    case ExprKind.IntLiteral:
    case ExprKind.BoolLiteral:
    case ExprKind.EnumLiteral:
      return arena.getExprData1(exprId).toString();
    case ExprKind.Name: {
      const nameId = arena.getExprData1(exprId);
      const nameStr = arena.interner.resolve(nameId);
      if (nameStr && nameStr.includes("[") && arena.lookupVariable(nameId) < 0) {
        return `helpers.evalDynamicName(${JSON.stringify(nameStr)}, env)`;
      }
      return `env[${nameId}]`;
    }
    case ExprKind.Der: {
      const innerExprId = arena.getExprData1(exprId);
      if (arena.getExprKind(innerExprId) === ExprKind.Name) {
        const innerNameId = arena.getExprData1(innerExprId);
        const innerName = arena.interner.resolve(innerNameId);
        if (innerName) {
          const derId = arena.interner.intern(`der(${innerName})`);
          return `env[${derId}]`;
        }
      }
      return `helpers.evalExpr(${exprId}, env)`;
    }
    case ExprKind.Negate: {
      return `(-(${arenaExprToJs(arena, arena.getExprLeft(exprId))}))`;
    }
    case ExprKind.Unary: {
      const op = arena.getExprData1(exprId);
      const operand = arenaExprToJs(arena, arena.getExprLeft(exprId));
      if (op === UnaryOp.Negate) return `(-(${operand}))`;
      if (op === UnaryOp.Not) return `((${operand}) === 0 ? 1 : 0)`;
      return `helpers.evalExpr(${exprId}, env)`;
    }
    case ExprKind.Binary: {
      const op = arena.getExprData1(exprId);
      const left = arenaExprToJs(arena, arena.getExprLeft(exprId));
      const right = arenaExprToJs(arena, arena.getExprRight(exprId));
      switch (op) {
        case BinOp.Add:
        case BinOp.ElemAdd:
          return `((${left}) + (${right}))`;
        case BinOp.Sub:
        case BinOp.ElemSub:
          return `((${left}) - (${right}))`;
        case BinOp.Mul:
        case BinOp.ElemMul:
          return `((${left}) * (${right}))`;
        case BinOp.Div:
        case BinOp.ElemDiv:
          return `((${left}) / (${right}))`;
        case BinOp.Pow:
        case BinOp.ElemPow:
          return `Math.pow(${left}, ${right})`;
        case BinOp.And:
          return `(((${left}) !== 0 && (${right}) !== 0) ? 1 : 0)`;
        case BinOp.Or:
          return `(((${left}) !== 0 || (${right}) !== 0) ? 1 : 0)`;
        case BinOp.Lt:
          return `((${left}) < (${right}) ? 1 : 0)`;
        case BinOp.Lte:
          return `((${left}) <= (${right}) ? 1 : 0)`;
        case BinOp.Gt:
          return `((${left}) > (${right}) ? 1 : 0)`;
        case BinOp.Gte:
          return `((${left}) >= (${right}) ? 1 : 0)`;
        case BinOp.Eq:
          return `((${left}) === (${right}) ? 1 : 0)`;
        case BinOp.Neq:
          return `((${left}) !== (${right}) ? 1 : 0)`;
        default:
          return `helpers.evalExpr(${exprId}, env)`;
      }
    }
    case ExprKind.IfElse: {
      const cond = arenaExprToJs(arena, arena.getExprData1(exprId));
      const thenVal = arenaExprToJs(arena, arena.getExprLeft(exprId));
      const elseVal = arenaExprToJs(arena, arena.getExprRight(exprId));
      return `((${cond}) !== 0 ? (${thenVal}) : (${elseVal}))`;
    }
    case ExprKind.Call: {
      const fnName = arena.interner.resolve(arena.getExprData1(exprId)) ?? "";
      const cleanFn = fnName.replace(/^(Modelica\.(Math|ComplexMath)\.|Math\.)/, "");
      const argCount = arena.getExprRight(exprId);
      const firstArg = arena.getExprLeft(exprId);

      // Clocked zero-order hold reads directly from its per-expression hold slot
      if (cleanFn === "hold") {
        const holdSlotId = arena.interner.intern(getClockedHoldSlotName(exprId));
        return `env[${holdSlotId}]`;
      }

      // Event-generating or stateful operators delegate to runtime evaluator
      if (
        cleanFn === "edge" ||
        cleanFn === "change" ||
        cleanFn === "sample" ||
        cleanFn === "initial" ||
        cleanFn === "terminal" ||
        cleanFn === "pre" ||
        cleanFn === "delay"
      ) {
        return `helpers.evalExpr(${exprId}, env)`;
      }

      if (
        (cleanFn === "activeState" ||
          cleanFn === "ticksInState" ||
          cleanFn === "timeInState" ||
          cleanFn === "previousState") &&
        argCount >= 1 &&
        arena.getExprKind(firstArg) === ExprKind.Name
      ) {
        const argName = arena.interner.resolve(arena.getExprData1(firstArg));
        if (argName) {
          const intrinsicId = arena.interner.intern(`$${cleanFn}(${argName})`);
          return `env[${intrinsicId}]`;
        }
      }

      if (cleanFn === "der" && argCount === 1 && arena.getExprKind(firstArg) === ExprKind.Name) {
        const innerName = arena.interner.resolve(arena.getExprData1(firstArg));
        if (innerName) {
          const derId = arena.interner.intern(`der(${innerName})`);
          return `env[${derId}]`;
        }
      }

      if (cleanFn === "smooth") {
        if (argCount > 1) {
          return `(${arenaExprToJs(arena, arena.getExprLeft(exprId + 1))})`;
        }
        return argCount > 0 ? `(${arenaExprToJs(arena, firstArg)})` : "0";
      }

      if (fnName === "Modelica.ComplexMath.abs" || fnName === "ComplexMath.abs" || cleanFn === "abs") {
        const cParts = argCount >= 1 ? resolveComplexPartsJs(arena, firstArg) : null;
        if (cParts) return `Math.hypot(${cParts.reJs}, ${cParts.imJs})`;
      }

      if (fnName === "Modelica.ComplexMath.arg" || fnName === "ComplexMath.arg" || cleanFn === "arg") {
        const cParts = argCount >= 1 ? resolveComplexPartsJs(arena, firstArg) : null;
        if (cParts) {
          if (argCount >= 2) {
            const phi0 = arenaExprToJs(arena, arena.getExprLeft(exprId + 1));
            return `helpers.unwrapAngle(Math.atan2((${cParts.imJs}) + 0, (${cParts.reJs}) + 0), ${phi0})`;
          }
          return `Math.atan2((${cParts.imJs}) + 0, (${cParts.reJs}) + 0)`;
        }
      }

      if (fnName === "Modelica.ComplexMath.real" || fnName === "ComplexMath.real" || cleanFn === "real") {
        const cParts = argCount >= 1 ? resolveComplexPartsJs(arena, firstArg) : null;
        if (cParts) return `(${cParts.reJs})`;
      }

      if (fnName === "Modelica.ComplexMath.imag" || fnName === "ComplexMath.imag" || cleanFn === "imag") {
        const cParts = argCount >= 1 ? resolveComplexPartsJs(arena, firstArg) : null;
        if (cParts) return `(${cParts.imJs})`;
      }

      if (fnName === "Modelica.Electrical.Machines.SpacePhasors.Functions.activePower" && argCount === 2) {
        const vElems = resolveArrayElementsJs(arena, firstArg);
        const iElems = resolveArrayElementsJs(arena, arena.getExprLeft(exprId + 1));
        if (vElems && iElems && vElems.length === 3 && iElems.length === 3) {
          return `helpers.spacePhasorActivePower(${vElems[0]}, ${vElems[1]}, ${vElems[2]}, ${iElems[0]}, ${iElems[1]}, ${iElems[2]})`;
        }
      }

      if (
        (fnName === "Modelica.Electrical.Polyphase.Functions.activePower" ||
          fnName === "Modelica.Electrical.QuasiStatic.Polyphase.Functions.activePower") &&
        argCount === 2
      ) {
        const vElems = resolveArrayElementsJs(arena, firstArg);
        const iElems = resolveArrayElementsJs(arena, arena.getExprLeft(exprId + 1));
        if (vElems && iElems && vElems.length > 0 && vElems.length === iElems.length) {
          return `(${vElems.map((ve, idx) => `(${ve}) * (${iElems[idx]})`).join(" + ")})`;
        }
      }

      if ((fnName.endsWith("Polyphase.Functions.quasiRMS") || fnName === "quasiRMS") && argCount === 1) {
        const xElems = resolveArrayElementsJs(arena, firstArg);
        if (xElems && xElems.length > 0) {
          return `Math.sqrt((${xElems.map((xe) => `(${xe}) * (${xe})`).join(" + ")}) / ${xElems.length})`;
        }
      }

      const arg = arenaExprToJs(arena, firstArg);

      if (cleanFn === "sin") return `Math.sin(${arg})`;
      if (cleanFn === "cos") return `Math.cos(${arg})`;
      if (cleanFn === "tan") return `Math.tan(${arg})`;
      if (cleanFn === "asin") return `Math.asin(${arg})`;
      if (cleanFn === "acos") return `Math.acos(${arg})`;
      if (cleanFn === "atan") return `Math.atan(${arg})`;
      if (cleanFn === "sinh") return `Math.sinh(${arg})`;
      if (cleanFn === "cosh") return `Math.cosh(${arg})`;
      if (cleanFn === "tanh") return `Math.tanh(${arg})`;
      if (cleanFn === "exp") return `Math.exp(${arg})`;
      if (cleanFn === "log") return `Math.log(${arg})`;
      if (cleanFn === "log10") return `Math.log10(${arg})`;
      if (cleanFn === "sqrt") return `Math.sqrt(${arg})`;
      if (cleanFn === "abs") return `Math.abs(${arg})`;
      if (cleanFn === "sign") return `Math.sign(${arg})`;
      if (cleanFn === "ceil") return `Math.ceil(${arg})`;
      if (cleanFn === "floor" || cleanFn === "integer") return `Math.floor(${arg})`;
      if (cleanFn === "round") return `Math.round(${arg})`;
      if (cleanFn === "wrapAngle") {
        const pos = argCount >= 2 ? arenaExprToJs(arena, arena.getExprLeft(exprId + 1)) : "0";
        return `helpers.wrapAngle(${arg}, ${pos})`;
      }
      if (
        cleanFn === "noEvent" ||
        cleanFn === "homotopy" ||
        cleanFn === "/*Real*/" ||
        cleanFn === "/*Integer*/" ||
        cleanFn === "/*Boolean*/" ||
        cleanFn === "Real" ||
        cleanFn === "Integer" ||
        cleanFn === "Boolean"
      )
        return `(${arg})`;

      const scalarOp = parseScalarOperatorCall(fnName, argCount);
      if (scalarOp === "neg" && !resolveComplexPartsJs(arena, firstArg)) {
        return `(-(${arg}))`;
      }
      if (scalarOp && scalarOp !== "neg" && argCount === 2) {
        const secondArgId = arena.getExprLeft(exprId + 1);
        if (!resolveComplexPartsJs(arena, firstArg) && !resolveComplexPartsJs(arena, secondArgId)) {
          return emitBinaryOpJs(scalarOp, arg, arenaExprToJs(arena, secondArgId));
        }
      }

      if (argCount === 2) {
        const arg1 = arenaExprToJs(arena, arena.getExprLeft(exprId + 1));
        if (cleanFn === "atan2" || cleanFn === "atan3") return `Math.atan2((${arg}) + 0, (${arg1}) + 0)`;
        if (cleanFn === "max" || cleanFn === "$OMC$PositiveMax") return `Math.max(${arg}, ${arg1})`;
        if (cleanFn === "min") return `Math.min(${arg}, ${arg1})`;
        if (cleanFn === "mod") return `helpers.mod(${arg}, ${arg1})`;
        if (cleanFn === "rem") return `helpers.rem(${arg}, ${arg1})`;
        if (cleanFn === "div") return `helpers.div(${arg}, ${arg1})`;
        if (cleanFn === "pow") return `Math.pow(${arg}, ${arg1})`;
      }

      if (argCount >= 3 && cleanFn === "atan3") {
        const arg1 = arenaExprToJs(arena, arena.getExprLeft(exprId + 1));
        const arg2 = arenaExprToJs(arena, arena.getExprLeft(exprId + 2));
        return `helpers.unwrapAngle(Math.atan2((${arg}) + 0, (${arg1}) + 0), ${arg2})`;
      }

      if (argCount >= 3 && cleanFn === "semiLinear") {
        const arg1 = arenaExprToJs(arena, arena.getExprLeft(exprId + 1));
        const arg2 = arenaExprToJs(arena, arena.getExprLeft(exprId + 2));
        return `helpers.semiLinear(${arg}, ${arg1}, ${arg2})`;
      }

      if (fnName.includes("getTable1DValue") || fnName.includes("CombiTable1D_getValue")) {
        const tableVarNameId = arena.getExprKind(firstArg) === ExprKind.Name ? arena.getExprData1(firstArg) : 0;
        const icolJs = arenaExprToJs(arena, arena.getExprLeft(exprId + 1));
        const uJs = arenaExprToJs(arena, arena.getExprLeft(exprId + 2));
        return `helpers.getTable1DValue(${tableVarNameId}, ${icolJs}, ${uJs})`;
      }

      if (fnName.includes("getTimeTableValue") || fnName.includes("CombiTimeTable_getValue")) {
        const tableVarNameId = arena.getExprKind(firstArg) === ExprKind.Name ? arena.getExprData1(firstArg) : 0;
        const icolJs = arenaExprToJs(arena, arena.getExprLeft(exprId + 1));
        const timeJs = arenaExprToJs(arena, arena.getExprLeft(exprId + 2));
        return `helpers.getTimeTableValue(${tableVarNameId}, ${icolJs}, ${timeJs})`;
      }

      if (fnName.includes("getTimeTableTmin")) {
        const tableVarNameId = arena.getExprKind(firstArg) === ExprKind.Name ? arena.getExprData1(firstArg) : 0;
        return `helpers.getTimeTableTmin(${tableVarNameId})`;
      }

      if (fnName.includes("getTimeTableTmax")) {
        const tableVarNameId = arena.getExprKind(firstArg) === ExprKind.Name ? arena.getExprData1(firstArg) : 0;
        return `helpers.getTimeTableTmax(${tableVarNameId})`;
      }

      if (fnName.includes("getNextTimeEvent")) {
        const tableVarNameId = arena.getExprKind(firstArg) === ExprKind.Name ? arena.getExprData1(firstArg) : 0;
        const timeJs = arenaExprToJs(arena, arena.getExprLeft(exprId + 1));
        return `helpers.getNextTimeEvent(${tableVarNameId}, ${timeJs})`;
      }

      return `helpers.evalExpr(${exprId}, env)`;
    }
    case ExprKind.Subscript: {
      const constSubName = resolveConstSubscriptName(arena, exprId);
      if (constSubName) {
        const subVarIdx = arena.getVarIdxByName(constSubName);
        if (subVarIdx >= 0) {
          return `env[${arena.getVarNameId(subVarIdx)}]`;
        }
      }
      const baseId = arena.getExprData1(exprId);
      const firstIdxId = arena.getExprLeft(exprId);
      const rawCount = arena.getExprRight(exprId);
      const idxCount =
        rawCount > 0 && rawCount !== 0xffffffff ? rawCount : firstIdxId >= 0 && firstIdxId !== 0xffffffff ? 1 : 0;
      if (baseId >= 0 && arena.getExprKind(baseId) === ExprKind.Name && idxCount >= 1) {
        const baseName = arena.interner.resolve(arena.getExprData1(baseId)) ?? "";
        if (baseName.includes("Electrical.Digital.Tables.")) {
          const idxJsList: string[] = [];
          for (let i = 0; i < idxCount; i++) {
            const idxExprId = i === 0 ? firstIdxId : arena.getExprLeft(exprId + i);
            idxJsList.push(arenaExprToJs(arena, idxExprId));
          }
          return `helpers.evalDigitalTable(${exprId}, ${JSON.stringify(baseName)}, [${idxJsList.join(", ")}], env)`;
        }
      }
      return `helpers.evalExpr(${exprId}, env)`;
    }
    default:
      return `helpers.evalExpr(${exprId}, env)`;
  }
}

/**
 * Builds the shared helper table passed into dynamically compiled residual, Jacobian,
 * torn, and block evaluation closures.
 */
function createBlockEvalHelpers(
  host: {
    arena: DAEBuilder;
    preValuesByStringId: Float64Array;
    digitalRuntime?: ArenaBlockCompilerHost["digitalRuntime"];
    clockedRuntime?: ArenaBlockCompilerHost["clockedRuntime"];
    getNewtonScratchDualStack?: () => Float64Array;
  },
  solveSystemCb?: (sysIdx: number, env: Float64Array) => void,
) {
  const arena = host.arena;
  const timeId = arena.interner.intern("time");
  return {
    unwrapAngle: (w: number, p0: number) =>
      p0 === 0 ? w : w + 6.283185307179586 * Math.floor((3.141592653589793 + p0 - w) / 6.283185307179586),
    spacePhasorActivePower: (v1: number, v2: number, v3: number, i1: number, i2: number, i3: number) => {
      const vx = v1 - 0.5 * (v2 + v3);
      const vy = 0.8660254037844386 * (v2 - v3);
      const ix = i1 - 0.5 * (i2 + i3);
      const iy = 0.8660254037844386 * (i2 - i3);
      return (2 / 3) * (vx * ix + vy * iy);
    },
    wrapAngle: (u: number, pos: number) => {
      const y = u - Math.floor(u / 6.283185307179586) * 6.283185307179586;
      return y > 3.141592653589793 && pos === 0 ? y - 6.283185307179586 : y;
    },
    mod: (a: number, b: number) => (b !== 0 ? a - Math.floor(a / b) * b : 0),
    rem: (a: number, b: number) => (b !== 0 ? a - Math.trunc(a / b) * b : 0),
    div: (a: number, b: number) => (b !== 0 ? Math.trunc(a / b) : 0),
    semiLinear: (x: number, kp: number, kn: number) => (x >= 0 ? kp * x : kn * x),
    getTimeTableValue: (tableIdStrId: number, icol: number, timeIn: number) => {
      const cached = getOrCreateCachedTable(arena, tableIdStrId);
      return evalTimeTableValue(cached, icol, timeIn);
    },
    getTable1DValue: (tableIdStrId: number, icol: number, uIn: number) => {
      const cached = getOrCreateCachedTable(arena, tableIdStrId);
      return evalTable1DValue(cached, icol, uIn);
    },
    getTimeTableTmin: (tableIdStrId: number) => {
      const cached = getOrCreateCachedTable(arena, tableIdStrId);
      return evalTimeTableTmin(cached);
    },
    getTimeTableTmax: (tableIdStrId: number) => {
      const cached = getOrCreateCachedTable(arena, tableIdStrId);
      return evalTimeTableTmax(cached);
    },
    getNextTimeEvent: (tableIdStrId: number, timeIn: number) => {
      const cached = getOrCreateCachedTable(arena, tableIdStrId);
      return evalTimeTableNextEvent(cached, timeIn);
    },
    evalDigitalTable: (exprId: number, tableName: string, indices: number[], env: Float64Array) => {
      const res = evalDigitalTableByName(tableName, indices);
      return res !== null ? res : evaluateArenaRuntime(arena, exprId, env, host.preValuesByStringId);
    },
    evalDynamicName: (rawName: string, env: Float64Array) => {
      return evalDynamicDigitalNameStr(arena, rawName, env, host.preValuesByStringId);
    },
    ensureDigitalTables: (env: Float64Array) => {
      host.digitalRuntime?.populateTables(env);
    },
    runDigitalAlgs: (env: Float64Array) => {
      executeDigitalAlgorithmSections(arena, env, host.preValuesByStringId);
    },
    syncTimeTables: (env: Float64Array) => {
      host.clockedRuntime?.syncTimeTablesForEval(env[timeId] ?? 0, env);
    },
    evalExpr: (exprId: number, env: Float64Array) => {
      return evaluateArenaRuntime(arena, exprId, env, host.preValuesByStringId);
    },
    evalDual: (
      resId: number,
      nid: number,
      env: Float64Array,
      x: Float64Array,
      R: Float64Array,
      i: number,
      j: number,
    ) => {
      const dualStack = host.getNewtonScratchDualStack?.();
      if (dualStack) {
        const ok = evaluateArenaDualFlat(arena, resId, env, nid, dualStack, 0);
        if (ok && Number.isFinite(dualStack[1] as number)) {
          return dualStack[1] as number;
        }
      }
      const xj = x[j] as number;
      const eps = SQRT_EPS * Math.max(Math.abs(xj), 1.0);
      env[nid] = xj + eps;
      const perturbedVal = evaluateArenaRuntime(arena, resId, env, host.preValuesByStringId);
      const R_perturbed = Number.isFinite(perturbedVal) ? perturbedVal : (R[i] as number);
      env[nid] = xj;
      return (R_perturbed - (R[i] as number)) / eps;
    },
    solveSystem: (sysIdx: number, env: Float64Array) => {
      solveSystemCb?.(sysIdx, env);
    },
  };
}

/**
 * Symbolically differentiates `exprId` with respect to `seedNameId` into a JS expression string.
 * Returns `"0"` for constants/unrelated variables, or `null` if non-differentiable.
 */
function arenaDualToJs(arena: DAEBuilder, exprId: number, seedNameId: number): string | null {
  if (exprId < 0) return "0";
  const kind = arena.getExprKind(exprId);
  switch (kind) {
    case ExprKind.RealLiteral:
    case ExprKind.IntLiteral:
    case ExprKind.BoolLiteral:
    case ExprKind.EnumLiteral:
      return "0";
    case ExprKind.Name:
      return arena.getExprData1(exprId) === seedNameId ? "1" : "0";
    case ExprKind.Der: {
      const innerExprId = arena.getExprData1(exprId);
      if (arena.getExprKind(innerExprId) === ExprKind.Name) {
        const innerName = arena.interner.resolve(arena.getExprData1(innerExprId));
        if (innerName) {
          const derId = arena.interner.intern(`der(${innerName})`);
          return derId === seedNameId ? "1" : "0";
        }
      }
      return null;
    }
    case ExprKind.Negate: {
      const dL = arenaDualToJs(arena, arena.getExprLeft(exprId), seedNameId);
      if (dL === null) return null;
      if (dL === "0") return "0";
      return `(-(${dL}))`;
    }
    case ExprKind.Unary: {
      const op = arena.getExprData1(exprId);
      if (op === UnaryOp.Negate) {
        const dL = arenaDualToJs(arena, arena.getExprLeft(exprId), seedNameId);
        if (dL === null) return null;
        if (dL === "0") return "0";
        return `(-(${dL}))`;
      }
      if (op === UnaryOp.Not) return "0";
      return null;
    }
    case ExprKind.Binary: {
      const op = arena.getExprData1(exprId);
      if (
        op === BinOp.Lt ||
        op === BinOp.Lte ||
        op === BinOp.Gt ||
        op === BinOp.Gte ||
        op === BinOp.Eq ||
        op === BinOp.Neq ||
        op === BinOp.And ||
        op === BinOp.Or
      ) {
        return "0";
      }
      const lId = arena.getExprLeft(exprId);
      const rId = arena.getExprRight(exprId);
      const dL = arenaDualToJs(arena, lId, seedNameId);
      const dR = arenaDualToJs(arena, rId, seedNameId);
      if (dL === null || dR === null) return null;
      if (dL === "0" && dR === "0") return "0";
      switch (op) {
        case BinOp.Add:
        case BinOp.ElemAdd:
          return emitBinaryDualJs("add", dL, dR, arena, lId, rId);
        case BinOp.Sub:
        case BinOp.ElemSub:
          return emitBinaryDualJs("sub", dL, dR, arena, lId, rId);
        case BinOp.Mul:
        case BinOp.ElemMul:
          return emitBinaryDualJs("mul", dL, dR, arena, lId, rId);
        case BinOp.Div:
        case BinOp.ElemDiv:
          return emitBinaryDualJs("div", dL, dR, arena, lId, rId);
        case BinOp.Pow:
        case BinOp.ElemPow: {
          const vL = arenaExprToJs(arena, lId);
          const vR = arenaExprToJs(arena, rId);
          if (dR === "0") {
            return `((${vR}) * Math.pow(${vL}, (${vR}) - 1) * (${dL}))`;
          }
          if (dL === "0") {
            return `(Math.pow(${vL}, ${vR}) * Math.log(${vL}) * (${dR}))`;
          }
          return `(Math.pow(${vL}, (${vR}) - 1) * ((${vR}) * (${dL}) + (${vL}) * Math.log(${vL}) * (${dR})))`;
        }
        default:
          return null;
      }
    }
    case ExprKind.IfElse: {
      const condId = arena.getExprData1(exprId);
      const tId = arena.getExprLeft(exprId);
      const eId = arena.getExprRight(exprId);
      const dT = arenaDualToJs(arena, tId, seedNameId);
      const dE = arenaDualToJs(arena, eId, seedNameId);
      if (dT === null || dE === null) return null;
      if (dT === "0" && dE === "0") return "0";
      const condJs = arenaExprToJs(arena, condId);
      return `((${condJs}) !== 0 ? (${dT}) : (${dE}))`;
    }
    case ExprKind.Call: {
      const fnName = arena.interner.resolve(arena.getExprData1(exprId)) ?? "";
      const cleanFn = fnName.replace(/^(Modelica\.(Math|ComplexMath)\.|Math\.)/, "");
      const argCount = arena.getExprRight(exprId);
      const firstArg = arena.getExprLeft(exprId);
      if (cleanFn === "der" && argCount === 1 && arena.getExprKind(firstArg) === ExprKind.Name) {
        const innerName = arena.interner.resolve(arena.getExprData1(firstArg));
        if (innerName) {
          const derId = arena.interner.intern(`der(${innerName})`);
          return derId === seedNameId ? "1" : "0";
        }
      }
      if (cleanFn === "hold") {
        return "0";
      }
      if (
        cleanFn === "noEvent" ||
        cleanFn === "homotopy" ||
        cleanFn === "/*Real*/" ||
        cleanFn === "/*Integer*/" ||
        cleanFn === "/*Boolean*/" ||
        cleanFn === "Real" ||
        cleanFn === "Integer" ||
        cleanFn === "Boolean"
      ) {
        return argCount > 0 ? arenaDualToJs(arena, firstArg, seedNameId) : "0";
      }
      if (cleanFn === "smooth") {
        if (argCount > 1) return arenaDualToJs(arena, arena.getExprLeft(exprId + 1), seedNameId);
        return argCount > 0 ? arenaDualToJs(arena, firstArg, seedNameId) : "0";
      }
      const scalarOp = parseScalarOperatorCall(fnName, argCount);
      if (scalarOp === "neg" && !resolveComplexPartsJs(arena, firstArg)) {
        const dArg = arenaDualToJs(arena, firstArg, seedNameId);
        if (dArg === null) return null;
        return dArg === "0" ? "0" : `(-(${dArg}))`;
      }
      if (scalarOp && scalarOp !== "neg" && argCount === 2) {
        const secondArg = arena.getExprLeft(exprId + 1);
        if (!resolveComplexPartsJs(arena, firstArg) && !resolveComplexPartsJs(arena, secondArg)) {
          const d0 = arenaDualToJs(arena, firstArg, seedNameId);
          const d1 = arenaDualToJs(arena, secondArg, seedNameId);
          if (d0 === null || d1 === null) return null;
          return emitBinaryDualJs(scalarOp, d0, d1, arena, firstArg, secondArg);
        }
      }
      if (argCount === 1) {
        const dArg = arenaDualToJs(arena, firstArg, seedNameId);
        if (dArg === null) return null;
        if (dArg === "0") return "0";
        const vArg = arenaExprToJs(arena, firstArg);
        if (cleanFn === "sin") return `(Math.cos(${vArg}) * (${dArg}))`;
        if (cleanFn === "cos") return `(-Math.sin(${vArg}) * (${dArg}))`;
        if (cleanFn === "tan") return `((${dArg}) / (Math.cos(${vArg}) * Math.cos(${vArg})))`;
        if (cleanFn === "asin") return `((${dArg}) / Math.sqrt(1 - (${vArg}) * (${vArg})))`;
        if (cleanFn === "acos") return `(-(${dArg}) / Math.sqrt(1 - (${vArg}) * (${vArg})))`;
        if (cleanFn === "atan") return `((${dArg}) / (1 + (${vArg}) * (${vArg})))`;
        if (cleanFn === "sinh") return `(Math.cosh(${vArg}) * (${dArg}))`;
        if (cleanFn === "cosh") return `(Math.sinh(${vArg}) * (${dArg}))`;
        if (cleanFn === "tanh") return `((1 - Math.tanh(${vArg}) * Math.tanh(${vArg})) * (${dArg}))`;
        if (cleanFn === "exp") return `(Math.exp(${vArg}) * (${dArg}))`;
        if (cleanFn === "log") return `((${dArg}) / (${vArg}))`;
        if (cleanFn === "log10") return `((${dArg}) / ((${vArg}) * Math.LN10))`;
        if (cleanFn === "sqrt") return `((${dArg}) / (2 * Math.sqrt(${vArg})))`;
        if (cleanFn === "abs") return `(((${vArg}) >= 0 ? 1 : -1) * (${dArg}))`;
        if (
          cleanFn === "sign" ||
          cleanFn === "ceil" ||
          cleanFn === "floor" ||
          cleanFn === "integer" ||
          cleanFn === "round"
        ) {
          return "0";
        }
      }
      if (argCount === 2) {
        const secondArg = arena.getExprLeft(exprId + 1);
        const d0 = arenaDualToJs(arena, firstArg, seedNameId);
        const d1 = arenaDualToJs(arena, secondArg, seedNameId);
        if (d0 === null || d1 === null) return null;
        if (d0 === "0" && d1 === "0") return "0";
        const v0 = arenaExprToJs(arena, firstArg);
        const v1 = arenaExprToJs(arena, secondArg);
        if (cleanFn === "atan2" || cleanFn === "atan3") {
          return `(((${v1}) * (${d0}) - (${v0}) * (${d1})) / ((${v0}) * (${v0}) + (${v1}) * (${v1})))`;
        }
        if (cleanFn === "max" || cleanFn === "$OMC$PositiveMax") {
          return `((${v0}) >= (${v1}) ? (${d0}) : (${d1}))`;
        }
        if (cleanFn === "min") {
          return `((${v0}) <= (${v1}) ? (${d0}) : (${d1}))`;
        }
        if (cleanFn === "pow") {
          if (d1 === "0") return `((${v1}) * Math.pow(${v0}, (${v1}) - 1) * (${d0}))`;
          if (d0 === "0") return `(Math.pow(${v0}, ${v1}) * Math.log(${v0}) * (${d1}))`;
          return `(Math.pow(${v0}, (${v1}) - 1) * ((${v1}) * (${d0}) + (${v0}) * Math.log(${v0}) * (${d1})))`;
        }
      }
      return null;
    }
    case ExprKind.Subscript: {
      const constSubName = resolveConstSubscriptName(arena, exprId);
      if (constSubName) {
        const subVarIdx = arena.getVarIdxByName(constSubName);
        if (subVarIdx >= 0) {
          return arena.getVarNameId(subVarIdx) === seedNameId ? "1" : "0";
        }
      }
      return null;
    }
    default:
      return null;
  }
}

/**
 * JIT-compiles continuous residual/Jacobian evaluators and discrete assignment sweep
 * closures for decoupled mixed discrete-continuous algebraic blocks.
 */
export function compileMixedBlockFunctions(
  host: {
    arena: DAEBuilder;
    preValuesByStringId: Float64Array;
    digitalRuntime?: ArenaBlockCompilerHost["digitalRuntime"];
    clockedRuntime?: ArenaBlockCompilerHost["clockedRuntime"];
    getNewtonScratchDualStack?: () => Float64Array;
  },
  contNameIds: Int32Array,
  contResIds: Int32Array,
  discAssignments: Array<{ nameId: number; defExprId: number; isBool: boolean }>,
): {
  compiledContRes?: (env: Float64Array, x: Float64Array, R: Float64Array) => number;
  compiledContJac?: (env: Float64Array, x: Float64Array, R: Float64Array, J: Float64Array) => void;
  compiledDiscSweep?: (env: Float64Array, nextDisc: Int32Array) => boolean;
} {
  const arena = host.arena;
  const helpers = createBlockEvalHelpers(host);
  const c = contNameIds.length;
  const out: {
    compiledContRes?: (env: Float64Array, x: Float64Array, R: Float64Array) => number;
    compiledContJac?: (env: Float64Array, x: Float64Array, R: Float64Array, J: Float64Array) => void;
    compiledDiscSweep?: (env: Float64Array, nextDisc: Int32Array) => boolean;
  } = {};

  if (c > 0 && c <= 64) {
    try {
      const resLines: string[] = [];
      for (let i = 0; i < c; i++) {
        resLines.push(`env[${contNameIds[i]}] = x[${i}];`);
      }
      resLines.push("let maxR = 0, v = 0, ar = 0;");
      for (let i = 0; i < c; i++) {
        const rJs = arenaExprToJs(arena, contResIds[i]!);
        resLines.push(
          `v = ${rJs}; if (Number.isFinite(v)) { R[${i}] = v; ar = Math.abs(v); if (ar > maxR) maxR = ar; } else { R[${i}] = 1e10; maxR = Infinity; }`,
        );
      }
      resLines.push("return maxR;");
      const rawResFn = createDynamicFunction("env", "x", "R", "helpers", resLines.join("\n")) as (
        env: Float64Array,
        x: Float64Array,
        R: Float64Array,
        h: typeof helpers,
      ) => number;
      out.compiledContRes = (env: Float64Array, x: Float64Array, R: Float64Array) => rawResFn(env, x, R, helpers);

      const jacLines: string[] = [`J.fill(0.0, 0, ${c * c}); let d = 0;`];
      for (let j = 0; j < c; j++) {
        const nid = contNameIds[j]!;
        for (let i = 0; i < c; i++) {
          const resId = contResIds[i]!;
          const dJs = arenaDualToJs(arena, resId, nid);
          if (dJs === "0") continue;
          const idx = i * c + j;
          if (dJs !== null) {
            jacLines.push(
              `d = ${dJs}; J[${idx}] = Number.isFinite(d) ? d : helpers.evalDual(${resId}, ${nid}, env, x, R, ${i}, ${j});`,
            );
          } else {
            jacLines.push(`J[${idx}] = helpers.evalDual(${resId}, ${nid}, env, x, R, ${i}, ${j});`);
          }
        }
      }
      if (jacLines.length <= 3000) {
        const rawJacFn = createDynamicFunction("env", "x", "R", "J", "helpers", jacLines.join("\n")) as (
          env: Float64Array,
          x: Float64Array,
          R: Float64Array,
          J: Float64Array,
          h: typeof helpers,
        ) => void;
        out.compiledContJac = (env: Float64Array, x: Float64Array, R: Float64Array, J: Float64Array) =>
          rawJacFn(env, x, R, J, helpers);
      }
    } catch {
      // Fall back to runtime interpreter if dynamic compilation fails
    }
  }

  if (discAssignments.length > 0 && discAssignments.length <= 64) {
    try {
      const dLines: string[] = ["let changed = false, raw = 0, nv = 0;"];
      for (let i = 0; i < discAssignments.length; i++) {
        const da = discAssignments[i]!;
        const exprJs = arenaExprToJs(arena, da.defExprId);
        const normExpr = da.isBool ? "(raw >= 0.5 ? 1 : 0)" : "Math.round(raw)";
        dLines.push(
          `raw = ${exprJs}; nv = Number.isFinite(raw) ? ${normExpr} : 0; if (nv !== nextDisc[${i}]) { nextDisc[${i}] = nv; env[${da.nameId}] = nv; changed = true; }`,
        );
      }
      dLines.push("return changed;");
      const rawDiscFn = createDynamicFunction("env", "nextDisc", "helpers", dLines.join("\n")) as (
        env: Float64Array,
        nextDisc: Int32Array,
        h: typeof helpers,
      ) => boolean;
      out.compiledDiscSweep = (env: Float64Array, nextDisc: Int32Array) => rawDiscFn(env, nextDisc, helpers);
    } catch {
      // Fall back to runtime interpreter if dynamic compilation fails
    }
  }

  return out;
}

/**
 * JIT-compiles a torn execution plan into a specialized closure evaluating
 * the topological causal chain and residual equations at native JS machine speed.
 */
export function compileArenaTornPlan(
  host: { arena: DAEBuilder; preValuesByStringId: Float64Array },
  plan: TornExecutionPlan,
): void {
  const k = plan.k;
  const lines: string[] = [];
  // 1. Assign trial variables from xTrial to env
  for (let i = 0; i < k; i++) {
    lines.push(`env[${plan.tearingVarNameIds[i]}] = xTrial[${i}];`);
  }
  // 2. Evaluate forward causal chain assignments in topological order
  for (let c = 0; c < plan.causalChain.length; c++) {
    const step = plan.causalChain[c]!;
    const exprJs = arenaExprToJs(host.arena, step.isolatedExprId);
    lines.push(`{ const v = ${exprJs}; env[${step.solvedVarNameId}] = Number.isFinite(v) ? v : 0; }`);
  }
  // 3. Evaluate residual equations
  lines.push("let maxR = 0;");
  for (let j = 0; j < k; j++) {
    const rJs = arenaExprToJs(host.arena, plan.residualExprIds[j]!);
    lines.push(
      `{ const r = ${rJs}; const ar = Math.abs(r); R_out[${j}] = Number.isFinite(r) ? r : 1e10; if (ar > maxR) maxR = ar; }`,
    );
  }
  lines.push("return maxR;");

  try {
    const helpers = createBlockEvalHelpers(host);
    const rawResFn = createDynamicFunction("env", "xTrial", "R_out", "helpers", lines.join("\n")) as (
      env: Float64Array,
      xTrial: Float64Array,
      R_out: Float64Array,
      helpers: Record<string, unknown>,
    ) => number;
    plan.compiledResiduals = (env: Float64Array, xTrial: Float64Array, R_out: Float64Array) =>
      rawResFn(env, xTrial, R_out, helpers);
  } catch {
    // Fall back to interpretive evaluation if dynamic compilation fails
  }
}

const mixedDiscreteFrozenDepth = new WeakMap<object, number>();

export function pushMixedDiscreteFrozen(host: object): void {
  mixedDiscreteFrozenDepth.set(host, (mixedDiscreteFrozenDepth.get(host) ?? 0) + 1);
}

export function popMixedDiscreteFrozen(host: object): void {
  const cur = mixedDiscreteFrozenDepth.get(host) ?? 0;
  if (cur <= 1) {
    mixedDiscreteFrozenDepth.delete(host);
  } else {
    mixedDiscreteFrozenDepth.set(host, cur - 1);
  }
}

function isMixedDiscreteFrozen(host: object): boolean {
  return (mixedDiscreteFrozenDepth.get(host) ?? 0) > 0;
}

interface ContSubMeta {
  contIdx: number[];
  contEqRows: number[];
  discIdx: number[];
  discAssignments: Array<{ nameId: number; isBool: boolean; exprId: number }>;
  xBuf: Float64Array;
  rBuf: Float64Array;
  jBuf: Float64Array;
  aBuf: Float64Array;
  bBuf: Float64Array;
  luWork: Float64Array;
  pivWork: Int32Array;
  rhsWork: Float64Array;
  cachedLuByMode: Map<string, { lu: Float64Array; piv: Int32Array }>;
}

const contSubMetaCache = new WeakMap<object, ContSubMeta | null>();

function getOrBuildContSubMeta(arena: DAEBuilder, block: SystemExecutionBlock): ContSubMeta | null {
  const existing = contSubMetaCache.get(block);
  if (existing !== undefined) return existing;

  const m = block.vars.length;
  if (m === 0 || m > 36 || block.eqIdxs.length !== m || !block._compiledResiduals || !block._compiledJacobian) {
    contSubMetaCache.set(block, null);
    return null;
  }

  const discIdx: number[] = [];
  const contIdx: number[] = [];
  const discTypeByNameId = new Map<number, boolean>();
  for (let i = 0; i < m; i++) {
    const vIdx = block.vars[i]!;
    const vt = arena.getVarType(vIdx);
    if (vt === VarType.Boolean || vt === VarType.Integer || vt === VarType.Enumeration) {
      discIdx.push(i);
      discTypeByNameId.set(arena.getVarNameId(vIdx), vt === VarType.Boolean);
    } else {
      contIdx.push(i);
    }
  }

  if (contIdx.length === 0) {
    contSubMetaCache.set(block, null);
    return null;
  }

  const contEqRows: number[] = [];
  const discAssignments: Array<{ nameId: number; isBool: boolean; exprId: number }> = [];
  if (discIdx.length === 0) {
    for (let i = 0; i < m; i++) contEqRows.push(i);
  } else {
    for (let i = 0; i < m; i++) {
      const eqIdx = block.eqIdxs[i]!;
      const lhsId = arena.getEqLhs(eqIdx);
      const rhsId = arena.getEqRhs(eqIdx);
      const lhsNid = arena.getExprKind(lhsId) === ExprKind.Name ? arena.getExprData1(lhsId) : -1;
      const rhsNid = arena.getExprKind(rhsId) === ExprKind.Name ? arena.getExprData1(rhsId) : -1;
      const lhsIsDisc = lhsNid >= 0 && discTypeByNameId.has(lhsNid);
      const rhsIsDisc = rhsNid >= 0 && discTypeByNameId.has(rhsNid);
      if (lhsIsDisc && !rhsIsDisc) {
        discAssignments.push({ nameId: lhsNid, isBool: discTypeByNameId.get(lhsNid)!, exprId: rhsId });
      } else if (rhsIsDisc && !lhsIsDisc) {
        discAssignments.push({ nameId: rhsNid, isBool: discTypeByNameId.get(rhsNid)!, exprId: lhsId });
      } else if (!lhsIsDisc && !rhsIsDisc) {
        contEqRows.push(i);
      }
    }
    if (contEqRows.length !== contIdx.length) {
      contSubMetaCache.set(block, null);
      return null;
    }
  }

  const c = contIdx.length;
  const jBuf = new Float64Array(m * m);
  const meta: ContSubMeta = {
    contIdx,
    contEqRows,
    discIdx,
    discAssignments,
    xBuf: new Float64Array(m),
    rBuf: new Float64Array(m),
    jBuf,
    aBuf: c === m ? jBuf : new Float64Array(c * c),
    bBuf: new Float64Array(c),
    luWork: new Float64Array(c * c),
    pivWork: new Int32Array(c),
    rhsWork: new Float64Array(c),
    cachedLuByMode: new Map(),
  };
  contSubMetaCache.set(block, meta);
  return meta;
}

function factorDenseLu(A: Float64Array, luOut: Float64Array, pivOut: Int32Array, n: number): boolean {
  luOut.set(A.subarray(0, n * n));
  for (let i = 0; i < n; i++) pivOut[i] = i;
  for (let k = 0; k < n; k++) {
    let pivRow = k;
    let pivVal = Math.abs(luOut[k * n + k]!);
    for (let i = k + 1; i < n; i++) {
      const v = Math.abs(luOut[i * n + k]!);
      if (v > pivVal) {
        pivVal = v;
        pivRow = i;
      }
    }
    if (pivVal < 1e-30 || !Number.isFinite(pivVal)) return false;
    if (pivRow !== k) {
      for (let j = 0; j < n; j++) {
        const tmp = luOut[k * n + j]!;
        luOut[k * n + j] = luOut[pivRow * n + j]!;
        luOut[pivRow * n + j] = tmp;
      }
      const tp = pivOut[k]!;
      pivOut[k] = pivOut[pivRow]!;
      pivOut[pivRow] = tp;
    }
    const diag = luOut[k * n + k]!;
    for (let i = k + 1; i < n; i++) {
      const f = luOut[i * n + k]! / diag;
      luOut[i * n + k] = f;
      if (f === 0) continue;
      for (let j = k + 1; j < n; j++) {
        luOut[i * n + j] = luOut[i * n + j]! - f * luOut[k * n + j]!;
      }
    }
  }
  return true;
}

function solveDenseLuInPlace(
  lu: Float64Array,
  piv: Int32Array,
  rhsInOut: Float64Array,
  work: Float64Array,
  n: number,
): void {
  for (let i = 0; i < n; i++) work[i] = rhsInOut[piv[i]!]!;
  for (let i = 0; i < n; i++) {
    let s = work[i]!;
    for (let j = 0; j < i; j++) {
      s -= lu[i * n + j]! * work[j]!;
    }
    work[i] = s;
  }
  for (let i = n - 1; i >= 0; i--) {
    let s = work[i]!;
    for (let j = i + 1; j < n; j++) {
      s -= lu[i * n + j]! * work[j]!;
    }
    work[i] = s / lu[i * n + i]!;
  }
  for (let i = 0; i < n; i++) rhsInOut[i] = work[i]!;
}

function polishContinuousSubBlock(
  sysBlock: SystemExecutionBlock,
  meta: ContSubMeta,
  env: Float64Array,
  maxIters: number,
  allowEarlySkipOnZeroR: boolean,
): boolean {
  const m = sysBlock.vars.length;
  const varIds = sysBlock._varNameIds;
  const compiledRes = sysBlock._compiledResiduals;
  const compiledJac = sysBlock._compiledJacobian;
  if (!varIds || !compiledRes || !compiledJac) return false;

  const { contIdx, contEqRows, discIdx, xBuf: x, rBuf: R, jBuf: J, aBuf: A, bBuf: b, luWork, pivWork, rhsWork } = meta;
  const c = contIdx.length;

  for (let i = 0; i < m; i++) {
    const val = env[varIds[i]!] ?? 0;
    x[i] = Number.isFinite(val) ? val : 0;
  }

  let modeKey = "";
  for (let di = 0; di < discIdx.length; di++) {
    const dv = env[varIds[discIdx[di]!]!] ?? 0;
    modeKey += di === 0 ? `${dv}` : `,${dv}`;
  }

  let prevMaxR = Infinity;
  for (let iter = 0; iter < maxIters; iter++) {
    compiledRes(env, x, R);
    let maxContR = 0;
    for (let ci = 0; ci < c; ci++) {
      const rVal = R[contEqRows[ci]!]!;
      if (!Number.isFinite(rVal)) return false;
      const absR = Math.abs(rVal);
      if (absR > maxContR) maxContR = absR;
    }
    if (maxContR === 0 || (allowEarlySkipOnZeroR && iter === 0 && maxContR < 1e-15)) {
      return true;
    }

    // Chord-Newton fast path using mode-cached LU (avoids full c×c Jacobian + LU factorization on linear/mildly nonlinear steps)
    const cachedLu = iter < 3 ? meta.cachedLuByMode.get(modeKey) : undefined;
    if (cachedLu && (iter === 0 || maxContR < prevMaxR * 0.25)) {
      for (let ci = 0; ci < c; ci++) {
        b[ci] = -R[contEqRows[ci]!]!;
      }
      solveDenseLuInPlace(cachedLu.lu, cachedLu.piv, b, rhsWork, c);
      let chordFinite = true;
      for (let cj = 0; cj < c; cj++) {
        if (!Number.isFinite(b[cj]!)) {
          chordFinite = false;
          break;
        }
      }
      if (chordFinite) {
        let maxChordStep = 0;
        for (let cj = 0; cj < c; cj++) {
          const vPos = contIdx[cj]!;
          const dx = b[cj]!;
          const nextVal = x[vPos]! + dx;
          x[vPos] = nextVal;
          env[varIds[vPos]!] = nextVal;
          const rel = Math.abs(dx) / Math.max(Math.abs(nextVal), 1);
          if (rel > maxChordStep) maxChordStep = rel;
        }
        if (maxChordStep <= 1e-13) {
          return true;
        }
        prevMaxR = maxContR;
        continue;
      }
    }

    compiledJac(env, x, R, J);
    for (let ci = 0; ci < c; ci++) {
      const row = contEqRows[ci]!;
      b[ci] = -R[row]!;
      if (c !== m) {
        const rowOff = row * m;
        const aOff = ci * c;
        for (let cj = 0; cj < c; cj++) {
          A[aOff + cj] = J[rowOff + contIdx[cj]!]!;
        }
      }
    }

    if (!factorDenseLu(A, luWork, pivWork, c)) {
      return false;
    }
    if (meta.cachedLuByMode.size < 32) {
      let entry = meta.cachedLuByMode.get(modeKey);
      if (!entry) {
        entry = { lu: new Float64Array(c * c), piv: new Int32Array(c) };
        meta.cachedLuByMode.set(modeKey, entry);
      }
      entry.lu.set(luWork);
      entry.piv.set(pivWork);
    }
    solveDenseLuInPlace(luWork, pivWork, b, rhsWork, c);

    let maxStep = 0;
    for (let cj = 0; cj < c; cj++) {
      const vPos = contIdx[cj]!;
      const dx = b[cj]!;
      if (!Number.isFinite(dx)) return false;
      const nextVal = x[vPos]! + dx;
      x[vPos] = nextVal;
      env[varIds[vPos]!] = nextVal;
      const rel = Math.abs(dx) / Math.max(Math.abs(nextVal), 1);
      if (rel > maxStep) maxStep = rel;
    }
    if (maxStep <= 1e-13) {
      return true;
    }
    prevMaxR = maxContR;
  }
  return true;
}

function solveAndPolishSystemBlock(
  host: ArenaBlockCompilerHost,
  blk: Extract<ArenaExecutionBlock, { type: "system" }>,
  env: Float64Array,
): void {
  const sysBlock = blk as SystemExecutionBlock;
  const meta = getOrBuildContSubMeta(host.arena, sysBlock);
  if (meta && meta.discIdx.length > 0 && isMixedDiscreteFrozen(host)) {
    if (polishContinuousSubBlock(sysBlock, meta, env, 8, false)) {
      return;
    }
  }
  host.solveNewtonBlock(blk, env);
  if (meta) {
    // Polish continuous sub-variables so ill-scaled equations (e.g. Goff=1e-9) don't stop at large Δs
    polishContinuousSubBlock(sysBlock, meta, env, 4, true);
    if (meta.discAssignments.length > 0 && !isMixedDiscreteFrozen(host)) {
      for (let discPass = 0; discPass < 3; discPass++) {
        let flipped = false;
        for (const da of meta.discAssignments) {
          const raw = evaluateArenaRuntime(host.arena, da.exprId, env, host.preValuesByStringId);
          const target = Number.isFinite(raw) ? (da.isBool ? (raw >= 0.5 ? 1 : 0) : Math.round(raw)) : 0;
          if ((env[da.nameId] ?? 0) !== target) {
            env[da.nameId] = target;
            flipped = true;
          }
        }
        if (!flipped) break;
        polishContinuousSubBlock(sysBlock, meta, env, 4, false);
      }
    }
  }
}

function findDependentRowInSystemBlock(
  arena: DAEBuilder,
  block: Extract<ArenaExecutionBlock, { type: "system" }>,
  host: ArenaBlockCompilerHost,
): number {
  const m = block.vars.length;
  if (m < 2 || block.eqIdxs.length !== m || m > 32) return -1;
  const env = new Float64Array(Math.max(arena.interner.size + 64, 512));
  for (let i = 0; i < arena.varCount; i++) {
    if (!arena.isVarRemoved(i)) {
      const sv = arena.getVarStartValue(i);
      env[arena.getVarNameId(i)] = Number.isFinite(sv) ? sv : 0;
    }
  }
  const resIds = block.eqIdxs.map((eqIdx) =>
    arena.addBinaryExpr(BinOp.Sub, arena.getEqLhs(eqIdx), arena.getEqRhs(eqIdx)),
  );
  const varIds = block.vars.map((vIdx) => arena.getVarNameId(vIdx));
  const A = new Float64Array(m * m);
  const dualStack = host.getNewtonScratchDualStack();
  for (let j = 0; j < m; j++) {
    const nid = varIds[j]!;
    for (let i = 0; i < m; i++) {
      const ok = evaluateArenaDualFlat(arena, resIds[i]!, env, nid, dualStack, 0);
      if (ok && Number.isFinite(dualStack[1]!)) {
        A[i * m + j] = dualStack[1]!;
      } else {
        const r0 = evaluateArenaRuntime(arena, resIds[i]!, env, host.preValuesByStringId);
        const xj = env[nid]!;
        const eps = SQRT_EPS * Math.max(Math.abs(xj), 1);
        env[nid] = xj + eps;
        const r1 = evaluateArenaRuntime(arena, resIds[i]!, env, host.preValuesByStringId);
        env[nid] = xj;
        A[i * m + j] = (r1 - r0) / eps;
      }
    }
  }
  const rowPerm = new Int32Array(m);
  for (let i = 0; i < m; i++) rowPerm[i] = i;
  let zeroPivotCount = 0;
  let depOrigRow = -1;
  for (let k = 0; k < m; k++) {
    let pivRow = k;
    let pivVal = Math.abs(A[k * m + k]!);
    for (let i = k + 1; i < m; i++) {
      const v = Math.abs(A[i * m + k]!);
      if (v > pivVal) {
        pivVal = v;
        pivRow = i;
      }
    }
    if (pivVal < 1e-12) {
      zeroPivotCount++;
      depOrigRow = rowPerm[k]!;
      continue;
    }
    if (pivRow !== k) {
      for (let j = k; j < m; j++) {
        const tmp = A[k * m + j]!;
        A[k * m + j] = A[pivRow * m + j]!;
        A[pivRow * m + j] = tmp;
      }
      const tmpP = rowPerm[k]!;
      rowPerm[k] = rowPerm[pivRow]!;
      rowPerm[pivRow] = tmpP;
    }
    const diag = A[k * m + k]!;
    for (let i = k + 1; i < m; i++) {
      const f = A[i * m + k]! / diag;
      if (f === 0) continue;
      for (let j = k + 1; j < m; j++) {
        A[i * m + j] = A[i * m + j]! - f * A[k * m + j]!;
      }
    }
  }
  return zeroPivotCount === 1 ? depOrigRow : -1;
}

/**
 * Lowers unhandled continuous `EqKind.If` equations (e.g. piecewise friction or pump curves) into scalar
 * `EqKind.Simple` equations with `ExprKind.IfElse` expressions and rebuilds the BLT execution schedule so
 * pressure/flow loops are coupled and torn in the proper hydraulic SCC.
 */
function repairIfEquationsInExecutionBlocks(host: ArenaBlockCompilerHost): void {
  const arena = host.arena;
  const coveredEqs = new Set<number>();
  for (const b of host.executionBlocks) {
    if (b.type === "system") {
      for (const e of b.eqIdxs) coveredEqs.add(e);
    }
  }

  const unhandledIfEqs: number[] = [];
  for (let eqIdx = 0; eqIdx < arena.eqCount; eqIdx++) {
    if (arena.isEqRemoved(eqIdx) || arena.isEqInitial(eqIdx)) continue;
    if (arena.getEqKind(eqIdx) !== EqKind.If) continue;
    if (host.clockedRuntime?.clockedEqIndices.has(eqIdx)) continue;
    if (!coveredEqs.has(eqIdx)) unhandledIfEqs.push(eqIdx);
  }
  if (unhandledIfEqs.length === 0) return;

  const addEq = (arena as unknown as { addEquation?: (k: number, l: number, r: number) => number }).addEquation;
  const markRemoved = (arena as unknown as { markEqRemoved?: (eqIdx: number) => void }).markEqRemoved;
  if (typeof addEq !== "function" || typeof markRemoved !== "function") return;

  let convertedAny = false;
  for (const eqIdx of unhandledIfEqs) {
    const meta = arena.getIfEquationMeta?.(eqIdx);
    const elseEqs = meta?.elseEquations;
    if (!meta || !elseEqs || meta.thenEquations.length === 0 || elseEqs.length !== meta.thenEquations.length) {
      continue;
    }
    const rowCount = meta.thenEquations.length;
    let convertible = true;
    for (let r = 0; r < rowCount; r++) {
      if (meta.thenEquations[r]!.kind !== EqKind.Simple || elseEqs[r]!.kind !== EqKind.Simple) {
        convertible = false;
        break;
      }
      for (const ec of meta.elseIfClauses) {
        if (ec.bodyEquations.length !== rowCount || ec.bodyEquations[r]!.kind !== EqKind.Simple) {
          convertible = false;
          break;
        }
      }
      if (!convertible) break;
    }
    if (!convertible) continue;

    for (let r = 0; r < rowCount; r++) {
      const branches: Array<{ condId: number; lhsId: number; rhsId: number }> = [
        {
          condId: meta.conditionExprId,
          lhsId: meta.thenEquations[r]!.lhsExprId,
          rhsId: meta.thenEquations[r]!.rhsExprId,
        },
        ...meta.elseIfClauses.map((ec) => ({
          condId: ec.conditionExprId,
          lhsId: ec.bodyEquations[r]!.lhsExprId,
          rhsId: ec.bodyEquations[r]!.rhsExprId,
        })),
      ];
      const elseEq = elseEqs[r]!;
      const sharedLhsNid =
        arena.getExprKind(elseEq.lhsExprId) === ExprKind.Name ? arena.getExprData1(elseEq.lhsExprId) : -1;
      const shareSameNameLhs =
        sharedLhsNid >= 0 &&
        branches.every(
          (b) => arena.getExprKind(b.lhsId) === ExprKind.Name && arena.getExprData1(b.lhsId) === sharedLhsNid,
        );

      if (shareSameNameLhs) {
        let rhsExpr = elseEq.rhsExprId;
        for (let bi = branches.length - 1; bi >= 0; bi--) {
          rhsExpr = arena.addIfElse(branches[bi]!.condId, branches[bi]!.rhsId, rhsExpr);
        }
        addEq.call(arena, EqKind.Simple, elseEq.lhsExprId, rhsExpr);
      } else {
        let resExpr = arena.addBinaryExpr(BinOp.Sub, elseEq.lhsExprId, elseEq.rhsExprId);
        for (let bi = branches.length - 1; bi >= 0; bi--) {
          const bRes = arena.addBinaryExpr(BinOp.Sub, branches[bi]!.lhsId, branches[bi]!.rhsId);
          resExpr = arena.addIfElse(branches[bi]!.condId, bRes, resExpr);
        }
        addEq.call(arena, EqKind.Simple, resExpr, arena.addRealLiteral(0));
      }
    }
    markRemoved.call(arena, eqIdx);
    convertedAny = true;
  }

  if (!convertedAny) return;

  const bltKnownVars = new Set<number>();
  const derivativeVars = new Set<number>();
  const timeNameId = arena.interner.intern("time");
  for (let v = 0; v < arena.varCount; v++) {
    if (arena.isVarRemoved(v)) continue;
    const vb = arena.getVarVariability(v);
    if (vb === Variability.Parameter || vb === Variability.Constant) {
      bltKnownVars.add(v);
    }
    if (arena.getVarName(v).startsWith("der(") && arena.getVarNameId(v) !== timeNameId) {
      derivativeVars.add(v);
    }
  }
  if (host.whenClauses) {
    for (const w of host.whenClauses) {
      if (!w.actions) continue;
      for (const act of w.actions) {
        if (act.type === "assign" && act.targetNameId >= 0) {
          const tv = arena.lookupVariable(act.targetNameId);
          if (tv >= 0 && !host.stateVars.has(tv)) {
            bltKnownVars.add(tv);
          }
        }
      }
    }
  }

  const arenaExports = arena as unknown as {
    exports?: { dae_setEqRemoved?: (ptr: number, eqIdx: number, removed: boolean) => void };
    ptr?: number;
    removedEquations?: Set<number>;
  };
  const hiddenClockedEqs: number[] = [];
  if (host.clockedRuntime?.hasClocks) {
    for (const cv of host.clockedRuntime.clockedVarIndices) {
      bltKnownVars.add(cv);
    }
    for (const dd of host.clockedRuntime.discretizedDerVars) {
      derivativeVars.delete(dd);
    }
    for (const cEq of host.clockedRuntime.clockedEqIndices) {
      if (!arena.isEqRemoved(cEq)) {
        hiddenClockedEqs.push(cEq);
        markRemoved.call(arena, cEq);
      }
    }
  }

  const bltRes = performBltTransformationArena(arena, host.stateVars, new Set<number>(), bltKnownVars);
  host.executionBlocks.length = 0;
  buildArenaExecutionBlocks(
    arena,
    bltRes.blocks,
    bltRes.sortedEquations,
    host.stateVars,
    derivativeVars,
    host.executionBlocks,
  );

  for (const cEq of hiddenClockedEqs) {
    if (typeof arenaExports.exports?.dae_setEqRemoved === "function" && arenaExports.ptr !== undefined) {
      arenaExports.exports.dae_setEqRemoved(arenaExports.ptr, cEq, false);
    }
    arenaExports.removedEquations?.delete(cEq);
  }
}

function repairInvertedWhenAndSingularKclBlocks(host: ArenaBlockCompilerHost): void {
  if (!host.whenClauses || host.whenClauses.length === 0 || host.executionBlocks.length === 0) return;
  const arena = host.arena;
  const addEq = (arena as unknown as { addEquation?: (k: number, l: number, r: number) => number }).addEquation;
  const addExpr = (arena as unknown as { addExpression?: (k: number, d1: number, l: number, r: number) => number })
    .addExpression;
  if (typeof addEq !== "function" || typeof addExpr !== "function") return;
  const addNameIdExpr = (nid: number): number => addExpr.call(arena, ExprKind.Name, nid, 0, 0);

  const whenAssignTargets = new Set<number>();
  for (const w of host.whenClauses) {
    if (!w.actions) continue;
    for (const act of w.actions) {
      if (act.type === "assign" && act.targetNameId >= 0) {
        whenAssignTargets.add(act.targetNameId);
      }
    }
  }
  if (whenAssignTargets.size === 0) return;

  const collectReads = (exprId: number, out: Set<number>): void => {
    if (exprId < 0 || exprId === 0xffffffff) return;
    const k = arena.getExprKind(exprId);
    if (k === ExprKind.Name) {
      out.add(arena.getExprData1(exprId));
      return;
    }
    if (k === ExprKind.Binary) {
      collectReads(arena.getExprLeft(exprId), out);
      collectReads(arena.getExprRight(exprId), out);
    } else if (k === ExprKind.Unary || k === ExprKind.Negate) {
      collectReads(arena.getExprLeft(exprId), out);
    } else if (k === ExprKind.IfElse) {
      collectReads(arena.getExprData1(exprId), out);
      collectReads(arena.getExprLeft(exprId), out);
      collectReads(arena.getExprRight(exprId), out);
    } else if (k === ExprKind.Call) {
      const argc = arena.getExprRight(exprId);
      const first = arena.getExprLeft(exprId);
      for (let a = 0; a < argc; a++) {
        collectReads(a === 0 ? first : arena.getExprLeft(exprId + a), out);
      }
    }
  };

  let changed = false;
  let blocks = host.executionBlocks.slice();

  for (let pass = 0; pass < 8; pass++) {
    const writerOfNid = new Map<number, number>();
    for (let i = 0; i < blocks.length; i++) {
      const b = blocks[i]!;
      if (b.type === "single") {
        writerOfNid.set(arena.getVarNameId(b.varIdx), i);
      } else if (b.type === "system") {
        for (const v of b.vars) writerOfNid.set(arena.getVarNameId(v), i);
      }
    }

    let repairedThisPass = false;
    for (let seedIdx = 0; seedIdx < blocks.length; seedIdx++) {
      const seedBlk = blocks[seedIdx]!;
      if (seedBlk.type !== "system" || seedBlk.vars.length !== 1 || seedBlk.eqIdxs.length !== 1) continue;
      const seedVarNid = arena.getVarNameId(seedBlk.vars[0]!);
      if (!whenAssignTargets.has(seedVarNid)) continue;

      const seedEq = seedBlk.eqIdxs[0]!;
      if (arena.getEqKind(seedEq) !== EqKind.Simple) continue;
      const seedLhs = arena.getEqLhs(seedEq);
      const seedRhs = arena.getEqRhs(seedEq);
      if (arena.getExprKind(seedLhs) !== ExprKind.Name) continue;
      let curNid = arena.getExprData1(seedLhs);
      if (curNid === seedVarNid || arena.lookupVariable(curNid) < 0) continue;

      let incomingExpr = seedRhs;
      const consumed = new Set<number>([seedIdx]);
      const forwardChain: Array<{ varIdx: number; exprId: number }> = [];
      let terminalSysIdx = -1;
      let donatedEqIdx = -1;
      let terminalDerDone = false;
      const timeNameId = arena.interner.intern("time");
      const markRemoved = (arena as unknown as { markEqRemoved?: (eqIdx: number) => void }).markEqRemoved;

      for (let hop = 0; hop < 32; hop++) {
        const prevIdx = writerOfNid.get(curNid);
        if (prevIdx === undefined || consumed.has(prevIdx)) break;
        const prevBlk = blocks[prevIdx]!;
        if (prevBlk.type === "single") {
          if (prevBlk.exprId < 0) break;
          const pk = arena.getExprKind(prevBlk.exprId);
          if (pk === ExprKind.Name) {
            const nextNid = arena.getExprData1(prevBlk.exprId);
            forwardChain.push({ varIdx: prevBlk.varIdx, exprId: incomingExpr });
            consumed.add(prevIdx);
            incomingExpr = addNameIdExpr(curNid);
            curNid = nextNid;
          } else if (pk === ExprKind.Der) {
            const derInner = arena.getExprData1(prevBlk.exprId);
            if (derInner < 0 || arena.getExprKind(derInner) !== ExprKind.Name) break;
            const stName = arena.interner.resolve(arena.getExprData1(derInner));
            const derVarIdx = stName ? arena.getVarIdxByName(`der(${stName})`) : -1;
            if (derVarIdx < 0) break;
            forwardChain.push({ varIdx: prevBlk.varIdx, exprId: incomingExpr });
            forwardChain.push({ varIdx: derVarIdx, exprId: addNameIdExpr(curNid) });
            consumed.add(prevIdx);
            terminalDerDone = true;
            break;
          } else {
            const reads = new Set<number>();
            collectReads(prevBlk.exprId, reads);
            const nonConstReads: number[] = [];
            for (const r of reads) {
              if (r === curNid || r === timeNameId) continue;
              const rv = arena.lookupVariable(r);
              if (rv < 0 || arena.isVarRemoved(rv)) continue;
              const vb = arena.getVarVariability(rv);
              if (vb !== Variability.Parameter && vb !== Variability.Constant) {
                nonConstReads.push(r);
              }
            }
            if (nonConstReads.length !== 1) break;
            const nextNid = nonConstReads[0]!;
            const nextVarIdx = arena.lookupVariable(nextNid);
            if (nextVarIdx < 0 || host.stateVars.has(nextVarIdx)) break;
            const eqTmp = addEq.call(arena, EqKind.Simple, addNameIdExpr(curNid), prevBlk.exprId);
            const hostArena = arena as unknown as { _compilerSyntheticEqs?: Set<number> };
            if (!hostArena._compilerSyntheticEqs) hostArena._compilerSyntheticEqs = new Set<number>();
            hostArena._compilerSyntheticEqs.add(eqTmp);
            const isoExpr = isolateSymbolicallyArena(arena, eqTmp, nextVarIdx);
            if (typeof markRemoved === "function") markRemoved.call(arena, eqTmp);
            if (isoExpr < 0) break;
            forwardChain.push({ varIdx: prevBlk.varIdx, exprId: incomingExpr });
            consumed.add(prevIdx);
            incomingExpr = isoExpr;
            curNid = nextNid;
          }
        } else if (prevBlk.type === "system" && prevBlk.vars.length === 1 && prevBlk.eqIdxs.length === 1) {
          const eqJ = prevBlk.eqIdxs[0]!;
          if (arena.getEqKind(eqJ) !== EqKind.Simple) break;
          const lhsJ = arena.getEqLhs(eqJ);
          const rhsJ = arena.getEqRhs(eqJ);
          if (arena.getExprKind(lhsJ) !== ExprKind.Name) break;
          const lhsJNid = arena.getExprData1(lhsJ);
          const solvedVarIdx = prevBlk.vars[0]!;
          if (lhsJNid === curNid) break;
          const upstreamHolder = writerOfNid.get(lhsJNid);
          if (upstreamHolder === undefined || consumed.has(upstreamHolder)) break;
          const holderBlk = blocks[upstreamHolder]!;
          forwardChain.push({ varIdx: solvedVarIdx, exprId: incomingExpr });
          consumed.add(prevIdx);
          if (holderBlk.type === "system" && holderBlk.vars.length > 1) {
            terminalSysIdx = upstreamHolder;
            donatedEqIdx = eqJ;
            break;
          }
          curNid = lhsJNid;
          incomingExpr = rhsJ;
        } else {
          break;
        }
      }

      if (terminalDerDone && forwardChain.length > 0) {
        let minConsumed = seedIdx;
        let maxConsumed = seedIdx;
        for (const cIdx of consumed) {
          if (cIdx < minConsumed) minConsumed = cIdx;
          if (cIdx > maxConsumed) maxConsumed = cIdx;
        }
        const forwardVarNids = new Set<number>(forwardChain.map((it) => arena.getVarNameId(it.varIdx)));
        const neededNids = new Set<number>();
        for (const item of forwardChain) collectReads(item.exprId, neededNids);
        const pulledIdxSet = new Set<number>();
        let addedPull = true;
        while (addedPull) {
          addedPull = false;
          for (let idx = maxConsumed; idx >= minConsumed; idx--) {
            if (consumed.has(idx) || pulledIdxSet.has(idx)) continue;
            const b = blocks[idx]!;
            if (b.type !== "single") continue;
            const nid = arena.getVarNameId(b.varIdx);
            if (!neededNids.has(nid)) continue;
            const reads = new Set<number>();
            collectReads(b.exprId, reads);
            let dependsOnForward = false;
            for (const r of reads) {
              if (forwardVarNids.has(r)) {
                dependsOnForward = true;
                break;
              }
            }
            if (!dependsOnForward) {
              pulledIdxSet.add(idx);
              for (const r of reads) neededNids.add(r);
              addedPull = true;
            }
          }
        }
        const nextBlocks: ArenaExecutionBlock[] = [];
        for (let idx = 0; idx < minConsumed; idx++) {
          if (!consumed.has(idx)) nextBlocks.push(blocks[idx]!);
        }
        for (let idx = minConsumed; idx <= maxConsumed; idx++) {
          if (pulledIdxSet.has(idx)) nextBlocks.push(blocks[idx]!);
        }
        for (const item of forwardChain) {
          nextBlocks.push({ type: "single", varIdx: item.varIdx, exprId: item.exprId });
        }
        for (let idx = minConsumed; idx <= maxConsumed; idx++) {
          if (!consumed.has(idx) && !pulledIdxSet.has(idx)) nextBlocks.push(blocks[idx]!);
        }
        for (let idx = maxConsumed + 1; idx < blocks.length; idx++) {
          if (!consumed.has(idx)) nextBlocks.push(blocks[idx]!);
        }
        blocks = nextBlocks;
        changed = true;
        repairedThisPass = true;
        break;
      }

      if (terminalSysIdx < 0 || donatedEqIdx < 0) continue;

      let kclIdx = -1;
      let depRow = -1;
      for (let scan = terminalSysIdx; scan >= Math.max(0, terminalSysIdx - 20); scan--) {
        if (consumed.has(scan)) continue;
        const sb = blocks[scan]!;
        if (sb.type === "system" && sb.vars.length >= 2 && sb.vars.every((v) => arena.getVarType(v) === VarType.Real)) {
          const row = findDependentRowInSystemBlock(arena, sb, host);
          if (row >= 0) {
            kclIdx = scan;
            depRow = row;
            break;
          }
        }
      }
      if (kclIdx < 0 || depRow < 0) continue;

      // Pre-validate [kclIdx .. terminalSysIdx] before mutating the arena so an aborted merge
      // never leaks orphaned duplicate equations into `arena.eqs` (which would corrupt InitBLT).
      let expectedVarCount = 0;
      let expectedEqCount = 1; // +1 for donatedEqIdx
      let hasNonMergeable = false;
      for (let idx = kclIdx; idx <= terminalSysIdx; idx++) {
        if (consumed.has(idx)) continue;
        const b = blocks[idx]!;
        if (b.type === "single") {
          expectedVarCount += 1;
          expectedEqCount += 1;
        } else if (b.type === "system") {
          expectedVarCount += b.vars.length;
          expectedEqCount += idx === kclIdx ? b.eqIdxs.length - 1 : b.eqIdxs.length;
        } else {
          hasNonMergeable = true;
          break;
        }
      }
      if (hasNonMergeable || expectedVarCount !== expectedEqCount) continue;

      const markCompilerSyntheticEq = (eqIdx: number): void => {
        const hostArena = arena as unknown as { _compilerSyntheticEqs?: Set<number> };
        if (!hostArena._compilerSyntheticEqs) hostArena._compilerSyntheticEqs = new Set<number>();
        hostArena._compilerSyntheticEqs.add(eqIdx);
      };

      // Merge [kclIdx .. terminalSysIdx] minus consumed blocks and minus depRow, plus donatedEqIdx
      const mergedVars: number[] = [];
      const mergedEqs: number[] = [];
      const mergedVarNids = new Set<number>();
      for (let idx = kclIdx; idx <= terminalSysIdx; idx++) {
        if (consumed.has(idx)) continue;
        const b = blocks[idx]!;
        if (b.type === "single") {
          mergedVars.push(b.varIdx);
          mergedVarNids.add(arena.getVarNameId(b.varIdx));
          const synEq = addEq.call(arena, EqKind.Simple, addNameIdExpr(arena.getVarNameId(b.varIdx)), b.exprId);
          markCompilerSyntheticEq(synEq);
          mergedEqs.push(synEq);
        } else if (b.type === "system") {
          for (const v of b.vars) {
            mergedVars.push(v);
            mergedVarNids.add(arena.getVarNameId(v));
          }
          for (let ei = 0; ei < b.eqIdxs.length; ei++) {
            if (idx === kclIdx && ei === depRow) continue;
            mergedEqs.push(b.eqIdxs[ei]!);
          }
        }
      }
      mergedEqs.push(donatedEqIdx);

      // Pull any non-consumed single blocks between kclIdx and maxConsumed that forwardChain needs
      const neededNids = new Set<number>();
      for (const item of forwardChain) collectReads(item.exprId, neededNids);
      let maxConsumed = terminalSysIdx;
      for (const cIdx of consumed) {
        if (cIdx > maxConsumed) maxConsumed = cIdx;
      }
      const pulledIdxSet = new Set<number>();
      let addedPull = true;
      while (addedPull) {
        addedPull = false;
        for (let idx = maxConsumed; idx > terminalSysIdx; idx--) {
          if (consumed.has(idx) || pulledIdxSet.has(idx)) continue;
          const b = blocks[idx]!;
          if (b.type !== "single") continue;
          const nid = arena.getVarNameId(b.varIdx);
          if (!neededNids.has(nid)) continue;
          const reads = new Set<number>();
          collectReads(b.exprId, reads);
          let dependsOnMerged = false;
          for (const r of reads) {
            if (mergedVarNids.has(r)) {
              dependsOnMerged = true;
              break;
            }
          }
          if (!dependsOnMerged) {
            pulledIdxSet.add(idx);
            for (const r of reads) neededNids.add(r);
            addedPull = true;
          }
        }
      }

      const nextBlocks: ArenaExecutionBlock[] = [];
      for (let idx = 0; idx < kclIdx; idx++) {
        if (!consumed.has(idx)) nextBlocks.push(blocks[idx]!);
      }
      for (let idx = terminalSysIdx + 1; idx <= maxConsumed; idx++) {
        if (pulledIdxSet.has(idx)) nextBlocks.push(blocks[idx]!);
      }
      for (const item of forwardChain) {
        nextBlocks.push({ type: "single", varIdx: item.varIdx, exprId: item.exprId });
      }
      nextBlocks.push({ type: "system", vars: mergedVars, eqIdxs: mergedEqs });
      for (let idx = terminalSysIdx + 1; idx < blocks.length; idx++) {
        if (!consumed.has(idx) && !pulledIdxSet.has(idx)) {
          nextBlocks.push(blocks[idx]!);
        }
      }
      blocks = nextBlocks;
      changed = true;
      repairedThisPass = true;
      break;
    }
    if (!repairedThisPass) break;
  }

  if (changed) {
    host.executionBlocks.length = 0;
    for (const b of blocks) host.executionBlocks.push(b);
  }
}

/**
 * JIT-compiles topological BLT execution blocks (`single` scalar assignments and `system` algebraic loops)
 * into specialized JavaScript closures (`new Function("env", "helpers", ...)`).
 *
 * - Lowers arena expression trees (`arenaExprToJs`) and forward-mode symbolic partial derivatives (`dualToJs`)
 *   directly into inline JavaScript arithmetic over `env: Float64Array`.
 * - Precompiles residual and analytical Jacobian evaluators for simultaneous algebraic systems (`m <= 256`).
 * - Splits large models into chunks of at most 4,000 statements per closure to stay within V8 TurboFan optimization limits.
 */
export function compileArenaBlocks(host: ArenaBlockCompilerHost): ((env: Float64Array) => void) | null {
  try {
    const arena = host.arena;
    repairIfEquationsInExecutionBlocks(host);
    repairInvertedWhenAndSingularKclBlocks(host);
    const hasTimeTables = Boolean(host.clockedRuntime?.hasTimeTables);
    const hasDigitalTables = Boolean(host.digitalRuntime?.hasDigitalTables);
    const hasDigitalAlg =
      arena.algorithmSections.length > 0 && !host.clockedRuntime?.hasClocks && Boolean(host.digitalRuntime);
    const hasUnhandledIfEq = (() => {
      const coveredEqs = new Set<number>();
      for (const b of host.executionBlocks) {
        if (b.type === "system") {
          for (const e of b.eqIdxs) coveredEqs.add(e);
        }
      }
      for (let eqIdx = 0; eqIdx < arena.eqCount; eqIdx++) {
        if (arena.isEqRemoved(eqIdx) || arena.isEqInitial(eqIdx)) continue;
        if (arena.getEqKind(eqIdx) !== EqKind.If) continue;
        if (host.clockedRuntime?.clockedEqIndices.has(eqIdx)) continue;
        if (!coveredEqs.has(eqIdx)) return true;
      }
      return false;
    })();
    if (
      host.executionBlocks.length === 0 &&
      !hasTimeTables &&
      !hasUnhandledIfEq &&
      !hasDigitalTables &&
      !hasDigitalAlg
    ) {
      return () => {};
    }

    const systemBlocks: Extract<ArenaExecutionBlock, { type: "system" }>[] = [];
    const timeId = arena.interner.intern("time");

    // 1. Runtime helper table passed into compiled closures for external tables, fallback expressions, and Newton blocks
    const helpers = createBlockEvalHelpers(host, (sysIdx, env) => {
      const blk = systemBlocks[sysIdx];
      if (blk) solveAndPolishSystemBlock(host, blk, env);
    });

    // 2. Delegate expression and symbolic derivative lowering to shared top-level helpers
    const exprToJs = (exprId: number): string => arenaExprToJs(arena, exprId);
    const dualToJs = (exprId: number, seedNameId: number): string | null => arenaDualToJs(arena, exprId, seedNameId);

    // 4. For large models (> 4,000 blocks) or pure causal models when WASM linear bytecode runtime is available,
    // use the linear bytecode executor. When system blocks are present, prefer JS JIT compilation up to 4,000 blocks
    // so analytical residual/Jacobian closures are compiled.
    const hasAnySystemBlock = host.executionBlocks.some((b) => b.type === "system" && b.vars.length > 0);
    if (
      !hasTimeTables &&
      !hasUnhandledIfEq &&
      !hasDigitalTables &&
      !hasDigitalAlg &&
      (host.executionBlocks.length > 4000 ||
        (!hasAnySystemBlock &&
          (host.executionBlocks.length > 500 ||
            (host.executionBlocks.length > 50 &&
              typeof (arena as unknown as { exports?: WasmArenaExports }).exports?.sim_evalFlatBytecode ===
                "function"))))
    ) {
      const flatBc = compileArenaFlatBytecode(host, helpers);
      if (flatBc) return flatBc;
    }

    const exprDependsOnVars = (exprId: number, blockVarIdSet: Set<number>): boolean => {
      if (exprId < 0) return false;
      const kind = arena.getExprKind(exprId);
      if (kind === ExprKind.Name) {
        return blockVarIdSet.has(arena.getExprData1(exprId));
      }
      if (kind === ExprKind.Der) {
        const inner = arena.getExprData1(exprId);
        if (arena.getExprKind(inner) === ExprKind.Name) {
          const innerName = arena.interner.resolve(arena.getExprData1(inner));
          if (innerName) {
            return blockVarIdSet.has(arena.interner.intern(`der(${innerName})`));
          }
        }
        return exprDependsOnVars(inner, blockVarIdSet);
      }
      if (kind === ExprKind.Negate || kind === ExprKind.Unary) {
        return exprDependsOnVars(arena.getExprLeft(exprId), blockVarIdSet);
      }
      if (kind === ExprKind.Binary) {
        return (
          exprDependsOnVars(arena.getExprLeft(exprId), blockVarIdSet) ||
          exprDependsOnVars(arena.getExprRight(exprId), blockVarIdSet)
        );
      }
      if (kind === ExprKind.IfElse) {
        return (
          exprDependsOnVars(arena.getExprData1(exprId), blockVarIdSet) ||
          exprDependsOnVars(arena.getExprLeft(exprId), blockVarIdSet) ||
          exprDependsOnVars(arena.getExprRight(exprId), blockVarIdSet)
        );
      }
      if (kind === ExprKind.Call) {
        const argc = arena.getExprRight(exprId);
        const firstArg = arena.getExprLeft(exprId);
        for (let a = 0; a < argc; a++) {
          if (exprDependsOnVars(a === 0 ? firstArg : arena.getExprLeft(exprId + a), blockVarIdSet)) {
            return true;
          }
        }
        return false;
      }
      return false;
    };

    const isExprLinearInVars = (exprId: number, blockVarIdSet: Set<number>): boolean => {
      if (exprId < 0 || !exprDependsOnVars(exprId, blockVarIdSet)) return true;
      const kind = arena.getExprKind(exprId);
      if (kind === ExprKind.Name || kind === ExprKind.Der) return true;
      if (kind === ExprKind.Negate) {
        return isExprLinearInVars(arena.getExprLeft(exprId), blockVarIdSet);
      }
      if (kind === ExprKind.Unary) {
        return (
          arena.getExprData1(exprId) === UnaryOp.Negate && isExprLinearInVars(arena.getExprLeft(exprId), blockVarIdSet)
        );
      }
      if (kind === ExprKind.Binary) {
        const op = arena.getExprData1(exprId);
        const lId = arena.getExprLeft(exprId);
        const rId = arena.getExprRight(exprId);
        if (op === BinOp.Add || op === BinOp.ElemAdd || op === BinOp.Sub || op === BinOp.ElemSub) {
          return isExprLinearInVars(lId, blockVarIdSet) && isExprLinearInVars(rId, blockVarIdSet);
        }
        if (op === BinOp.Mul || op === BinOp.ElemMul) {
          const lDep = exprDependsOnVars(lId, blockVarIdSet);
          const rDep = exprDependsOnVars(rId, blockVarIdSet);
          if (lDep && rDep) return false;
          return lDep ? isExprLinearInVars(lId, blockVarIdSet) : isExprLinearInVars(rId, blockVarIdSet);
        }
        if (op === BinOp.Div || op === BinOp.ElemDiv) {
          if (exprDependsOnVars(rId, blockVarIdSet)) return false;
          return isExprLinearInVars(lId, blockVarIdSet);
        }
        return false;
      }
      if (kind === ExprKind.IfElse) {
        const condId = arena.getExprData1(exprId);
        if (exprDependsOnVars(condId, blockVarIdSet)) return false;
        return (
          isExprLinearInVars(arena.getExprLeft(exprId), blockVarIdSet) &&
          isExprLinearInVars(arena.getExprRight(exprId), blockVarIdSet)
        );
      }
      if (kind === ExprKind.Call) {
        const fnName = arena.interner.resolve(arena.getExprData1(exprId)) ?? "";
        const cleanFn = fnName.replace(/^(Modelica\.(Math|ComplexMath)\.|Math\.)/, "");
        const argc = arena.getExprRight(exprId);
        const firstArg = arena.getExprLeft(exprId);
        if (
          cleanFn === "noEvent" ||
          cleanFn === "homotopy" ||
          cleanFn === "/*Real*/" ||
          cleanFn === "/*Integer*/" ||
          cleanFn === "/*Boolean*/" ||
          cleanFn === "Real" ||
          cleanFn === "Integer" ||
          cleanFn === "Boolean"
        ) {
          return argc > 0 ? isExprLinearInVars(firstArg, blockVarIdSet) : true;
        }
        if (cleanFn === "smooth") {
          return argc > 1
            ? isExprLinearInVars(arena.getExprLeft(exprId + 1), blockVarIdSet)
            : argc > 0
              ? isExprLinearInVars(firstArg, blockVarIdSet)
              : true;
        }
        const scalarOp = parseScalarOperatorCall(fnName, argc);
        if (scalarOp === "neg" && !resolveComplexPartsJs(arena, firstArg)) {
          return isExprLinearInVars(firstArg, blockVarIdSet);
        }
        if (scalarOp && scalarOp !== "neg" && argc === 2) {
          const secondArg = arena.getExprLeft(exprId + 1);
          if (!resolveComplexPartsJs(arena, firstArg) && !resolveComplexPartsJs(arena, secondArg)) {
            if (scalarOp === "add" || scalarOp === "sub") {
              return isExprLinearInVars(firstArg, blockVarIdSet) && isExprLinearInVars(secondArg, blockVarIdSet);
            }
            if (scalarOp === "mul") {
              const lDep = exprDependsOnVars(firstArg, blockVarIdSet);
              const rDep = exprDependsOnVars(secondArg, blockVarIdSet);
              if (lDep && rDep) return false;
              return lDep ? isExprLinearInVars(firstArg, blockVarIdSet) : isExprLinearInVars(secondArg, blockVarIdSet);
            }
            if (scalarOp === "div") {
              if (exprDependsOnVars(secondArg, blockVarIdSet)) return false;
              return isExprLinearInVars(firstArg, blockVarIdSet);
            }
          }
        }
        return false;
      }
      return false;
    };

    // Track interned StringIds whose values can vary continuously between discrete events:
    // `time`, continuous ODE states (`host.stateVars`), and any causal/algebraic variables
    // that transitively depend on them.
    const continuousChangingIds = new Set<number>();
    continuousChangingIds.add(arena.interner.intern("time"));
    for (const sVarIdx of host.stateVars) {
      continuousChangingIds.add(arena.getVarNameId(sVarIdx));
    }
    const hasContinuousSideEffects =
      host.arena.algorithmSections.length > 0 ||
      Boolean(
        host.fmuRegistry ||
        host.fmuLoader ||
        (host.arena.extensionMetadata as { fmuInstances?: unknown[] } | undefined)?.fmuInstances?.length,
      );
    const envTokenRe = /\benv\[(\d+)\]/g;

    // Chunk into functions of at most 4,000 statements to stay within V8 JIT limits
    const CHUNK_SIZE = 4000;
    type CompiledBlockChunk = (env: Float64Array, h: typeof helpers) => void;
    const chunks: CompiledBlockChunk[] = [];
    let currentLines: string[] = [];

    const managedTimeTableIds = hasTimeTables ? host.clockedRuntime!.getTimeTableManagedNameIds() : null;
    if (hasTimeTables) {
      currentLines.push("helpers.syncTimeTables(env);");
    }
    // Map single-assigned / system variable nameIds to block indices so unhandled EqKind.If equations
    // (e.g., KinematicPTP or Digital.Sources.Pulse) execute immediately after their inputs are ready.
    const writtenNameToBlockIdx = new Map<number, number>();
    const writtenDerNameIds = new Set<number>();
    const stateDerChildNameId = new Map<number, number>();
    for (let bIdx = 0; bIdx < host.executionBlocks.length; bIdx++) {
      const blk = host.executionBlocks[bIdx]!;
      if (blk.type === "single") {
        const nid = arena.getVarNameId(blk.varIdx);
        writtenNameToBlockIdx.set(nid, bIdx);
        const vn = arena.getVarName(blk.varIdx);
        if (vn.startsWith("der(") && vn.endsWith(")")) {
          writtenDerNameIds.add(nid);
          const innerName = vn.slice(4, -1);
          const innerNameId = arena.interner.intern(innerName);
          if (arena.getExprKind(blk.exprId) === ExprKind.Name) {
            stateDerChildNameId.set(innerNameId, arena.getExprData1(blk.exprId));
          }
        }
      } else if (blk.type === "system") {
        for (const vIdx of blk.vars) {
          const nid = arena.getVarNameId(vIdx);
          writtenNameToBlockIdx.set(nid, bIdx);
          if (arena.getVarName(vIdx).startsWith("der(")) writtenDerNameIds.add(nid);
        }
      }
    }

    interface IfBranchNode {
      kind?: number | undefined;
      conditionExprId?: number | undefined;
      thenEquations?: unknown[] | undefined;
      elseIfClauses?: Array<{ conditionExprId: number; bodyEquations: unknown[] }> | undefined;
      elseEquations?: unknown[] | undefined;
      lhsExprId?: number | undefined;
      rhsExprId?: number | undefined;
    }

    const collectExprNameIds = (eId: number, out: Set<number>): void => {
      if (eId < 0) return;
      const k = arena.getExprKind(eId);
      if (k === ExprKind.Name) {
        out.add(arena.getExprData1(eId));
      } else if (k === ExprKind.Binary) {
        collectExprNameIds(arena.getExprLeft(eId), out);
        collectExprNameIds(arena.getExprRight(eId), out);
      } else if (k === ExprKind.Unary || k === ExprKind.Negate) {
        collectExprNameIds(arena.getExprLeft(eId), out);
      } else if (k === ExprKind.IfElse) {
        collectExprNameIds(arena.getExprData1(eId), out);
        collectExprNameIds(arena.getExprLeft(eId), out);
        collectExprNameIds(arena.getExprRight(eId), out);
      } else if (k === ExprKind.Call) {
        const argc = arena.getExprRight(eId);
        const firstArg = arena.getExprLeft(eId);
        for (let a = 0; a < argc; a++) {
          collectExprNameIds(a === 0 ? firstArg : arena.getExprLeft(eId + a), out);
        }
      }
    };

    const resolveIfConditionExprId = (node: IfBranchNode | undefined): number => {
      if (!node) return -1;
      if (typeof node.conditionExprId === "number" && node.conditionExprId >= 0) {
        return node.conditionExprId;
      }
      if (node.kind === EqKind.If && typeof node.lhsExprId === "number" && node.lhsExprId >= 0) {
        return node.lhsExprId;
      }
      return -1;
    };

    const collectIfNodeReadsWrites = (
      node: IfBranchNode | undefined,
      reads: Set<number>,
      writes: Set<number>,
    ): void => {
      if (!node || typeof node !== "object") return;
      const condId = resolveIfConditionExprId(node);
      if (condId >= 0) {
        collectExprNameIds(condId, reads);
      }
      const visitList = (list: unknown[] | undefined): void => {
        if (!list) return;
        for (const item of list) {
          if (!item || typeof item !== "object") continue;
          const sub = item as IfBranchNode;
          if (sub.kind === EqKind.If || typeof sub.conditionExprId === "number") {
            collectIfNodeReadsWrites(sub, reads, writes);
          } else if (
            sub.kind === EqKind.Simple &&
            typeof sub.lhsExprId === "number" &&
            typeof sub.rhsExprId === "number"
          ) {
            if (arena.getExprKind(sub.lhsExprId) === ExprKind.Name) {
              writes.add(arena.getExprData1(sub.lhsExprId));
            }
            collectExprNameIds(sub.rhsExprId, reads);
          }
        }
      };
      visitList(node.thenEquations);
      if (node.elseIfClauses) {
        for (const ec of node.elseIfClauses) {
          if (ec.conditionExprId >= 0) collectExprNameIds(ec.conditionExprId, reads);
          visitList(ec.bodyEquations);
        }
      }
      visitList(node.elseEquations);
    };

    const ifEqsByAnchor = new Map<number, IfBranchNode[]>();
    const ifWrittenAnchorByNid = new Map<number, number>();
    if (hasUnhandledIfEq) {
      const coveredEqs = new Set<number>();
      for (const b of host.executionBlocks) {
        if (b.type === "system") {
          for (const e of b.eqIdxs) coveredEqs.add(e);
        }
      }
      for (let eqIdx = 0; eqIdx < arena.eqCount; eqIdx++) {
        if (arena.isEqRemoved(eqIdx) || arena.isEqInitial(eqIdx)) continue;
        if (arena.getEqKind(eqIdx) !== EqKind.If) continue;
        if (host.clockedRuntime?.clockedEqIndices.has(eqIdx)) continue;
        if (coveredEqs.has(eqIdx)) continue;
        const meta = arena.getIfEquationMeta?.(eqIdx) as IfBranchNode | undefined;
        if (!meta) continue;
        const reads = new Set<number>();
        const writes = new Set<number>();
        collectIfNodeReadsWrites(meta, reads, writes);
        let anchor = -1;
        for (const rId of reads) {
          if (writes.has(rId)) continue;
          const bIdx = writtenNameToBlockIdx.get(rId);
          if (bIdx !== undefined && bIdx > anchor) anchor = bIdx;
        }
        let arr = ifEqsByAnchor.get(anchor);
        if (!arr) {
          arr = [];
          ifEqsByAnchor.set(anchor, arr);
        }
        arr.push(meta);
        for (const wId of writes) {
          ifWrittenAnchorByNid.set(wId, anchor);
        }
      }
    }

    const managedDigitalTransportIds = host.digitalRuntime?.getManagedTransportNameIds() ?? null;
    const algWrittenVars = hasDigitalAlg ? collectAlgorithmWrittenVarIdxs(arena) : null;
    const algWrittenNameIds = new Set<number>();
    if (algWrittenVars) {
      for (const vIdx of algWrittenVars) {
        algWrittenNameIds.add(arena.getVarNameId(vIdx));
      }
    }
    const allSingleTargetNameIds = new Set<number>();
    const nonAliasSingleIds = new Set<number>();
    const stateNameIds = new Set<number>();
    for (const sVarIdx of host.stateVars) {
      stateNameIds.add(arena.getVarNameId(sVarIdx));
    }
    const drivenAliasCliqueByNid = new Map<number, { driverNid: number; members: number[] }>();
    const postBlockAliasPropagations = new Map<number, Array<{ targetNid: number; driverNid: number }>>();
    const postIfAliasPropagations = new Map<number, Array<{ targetNid: number; driverNid: number }>>();
    if (algWrittenVars && (algWrittenVars.size > 0 || (managedDigitalTransportIds?.size ?? 0) > 0)) {
      const aliasAdj = new Map<number, Set<number>>();
      const addAliasEdge = (aId: number, bId: number): void => {
        if (aId < 0 || bId < 0 || aId === bId) return;
        let sa = aliasAdj.get(aId);
        if (!sa) {
          sa = new Set();
          aliasAdj.set(aId, sa);
        }
        sa.add(bId);
        let sb = aliasAdj.get(bId);
        if (!sb) {
          sb = new Set();
          aliasAdj.set(bId, sb);
        }
        sb.add(aId);
      };
      const singleWriterBlockIdx = new Map<number, number>();
      for (let bIdx = 0; bIdx < host.executionBlocks.length; bIdx++) {
        const blk = host.executionBlocks[bIdx]!;
        if (blk.type !== "single") continue;
        const lhsNid = arena.getVarNameId(blk.varIdx);
        allSingleTargetNameIds.add(lhsNid);
        if (blk.exprId >= 0 && arena.getExprKind(blk.exprId) === ExprKind.Name) {
          addAliasEdge(lhsNid, arena.getExprData1(blk.exprId));
        } else {
          nonAliasSingleIds.add(lhsNid);
          singleWriterBlockIdx.set(lhsNid, bIdx);
        }
      }
      if (host.executionBlocks.length === 0) {
        for (let eqIdx = 0; eqIdx < arena.eqCount; eqIdx++) {
          if (arena.isEqRemoved(eqIdx) || arena.isEqInitial(eqIdx)) continue;
          if (arena.getEqKind(eqIdx) !== EqKind.Simple) continue;
          const lhsId = arena.getEqLhs(eqIdx);
          const rhsId = arena.getEqRhs(eqIdx);
          if (arena.getExprKind(lhsId) === ExprKind.Name && arena.getExprKind(rhsId) === ExprKind.Name) {
            addAliasEdge(arena.getExprData1(lhsId), arena.getExprData1(rhsId));
          }
        }
      }
      const aliasArena = arena as unknown as {
        isVarRemoved?: (v: number) => boolean;
        getAlias?: (v: number) => number;
        isAliasNegated?: (v: number) => boolean;
      };
      if (typeof aliasArena.getAlias === "function" && typeof aliasArena.isVarRemoved === "function") {
        for (let v = 0; v < arena.varCount; v++) {
          if (!aliasArena.isVarRemoved(v)) continue;
          if (typeof aliasArena.isAliasNegated === "function" && aliasArena.isAliasNegated(v)) continue;
          const targetId = aliasArena.getAlias(v);
          if (targetId > 0) {
            addAliasEdge(arena.getVarNameId(v), targetId);
          }
        }
      }
      const visited = new Set<number>();
      for (const startNid of aliasAdj.keys()) {
        if (visited.has(startNid)) continue;
        const comp: number[] = [];
        const queue: number[] = [startNid];
        visited.add(startNid);
        for (let q = 0; q < queue.length; q++) {
          const cur = queue[q]!;
          comp.push(cur);
          const nbrs = aliasAdj.get(cur);
          if (nbrs) {
            for (const nxt of nbrs) {
              if (!visited.has(nxt)) {
                visited.add(nxt);
                queue.push(nxt);
              }
            }
          }
        }
        const drivers: number[] = [];
        const nonAliasDrivers: number[] = [];
        const ifDrivers: number[] = [];
        let hasExternalWriter = false;
        for (const nid of comp) {
          if (managedDigitalTransportIds?.has(nid) || algWrittenNameIds.has(nid)) {
            drivers.push(nid);
          } else if (nonAliasSingleIds.has(nid)) {
            nonAliasDrivers.push(nid);
          } else if (ifWrittenAnchorByNid.has(nid)) {
            ifDrivers.push(nid);
          } else if (stateNameIds.has(nid) || nid === timeId) {
            hasExternalWriter = true;
          }
        }
        if (drivers.length === 1 && nonAliasDrivers.length === 0 && ifDrivers.length === 0 && !hasExternalWriter) {
          const driverNid = drivers[0]!;
          const entry = { driverNid, members: comp };
          for (const nid of comp) {
            drivenAliasCliqueByNid.set(nid, entry);
          }
          for (const nid of comp) {
            if (nid !== driverNid && !stateNameIds.has(nid)) {
              currentLines.push(`env[${nid}] = env[${driverNid}];`);
              continuousChangingIds.add(nid);
            }
          }
        } else if (
          drivers.length === 0 &&
          nonAliasDrivers.length === 1 &&
          ifDrivers.length === 0 &&
          !hasExternalWriter
        ) {
          const driverNid = nonAliasDrivers[0]!;
          const writerBlock = singleWriterBlockIdx.get(driverNid);
          if (writerBlock !== undefined) {
            const entry = { driverNid, members: comp };
            for (const nid of comp) {
              drivenAliasCliqueByNid.set(nid, entry);
            }
            let props = postBlockAliasPropagations.get(writerBlock);
            if (!props) {
              props = [];
              postBlockAliasPropagations.set(writerBlock, props);
            }
            for (const nid of comp) {
              if (nid !== driverNid && !stateNameIds.has(nid)) {
                props.push({ targetNid: nid, driverNid });
              }
            }
          }
        } else if (
          drivers.length === 0 &&
          nonAliasDrivers.length === 0 &&
          ifDrivers.length === 1 &&
          !hasExternalWriter
        ) {
          const driverNid = ifDrivers[0]!;
          const anchor = ifWrittenAnchorByNid.get(driverNid)!;
          const entry = { driverNid, members: comp };
          for (const nid of comp) {
            drivenAliasCliqueByNid.set(nid, entry);
          }
          let props = postIfAliasPropagations.get(anchor);
          if (!props) {
            props = [];
            postIfAliasPropagations.set(anchor, props);
          }
          for (const nid of comp) {
            if (nid !== driverNid && !stateNameIds.has(nid)) {
              props.push({ targetNid: nid, driverNid });
            }
          }
        }
      }
    }

    const emitIfBranchList = (list: unknown[] | undefined, outLines: string[]): void => {
      if (!list) return;
      for (const item of list) {
        if (!item || typeof item !== "object") continue;
        const sub = item as IfBranchNode;
        if (sub.kind === EqKind.If || typeof sub.conditionExprId === "number") {
          emitIfNodeJs(sub, outLines);
        } else if (
          sub.kind === EqKind.Simple &&
          typeof sub.lhsExprId === "number" &&
          typeof sub.rhsExprId === "number"
        ) {
          if (arena.getExprKind(sub.lhsExprId) !== ExprKind.Name) continue;
          const lhsNameId = arena.getExprData1(sub.lhsExprId);
          if (managedTimeTableIds?.has(lhsNameId)) continue;
          const targetVarIdx = arena.lookupVariable(lhsNameId);
          if (targetVarIdx >= 0 && host.stateVars.has(targetVarIdx)) {
            const firstDerTargetId = stateDerChildNameId.get(lhsNameId);
            if (firstDerTargetId !== undefined) {
              const firstDerVarIdx = arena.lookupVariable(firstDerTargetId);
              const firstDerName = arena.interner.resolve(firstDerTargetId);
              if (firstDerVarIdx >= 0 && host.stateVars.has(firstDerVarIdx) && firstDerName) {
                const secondDerId = arena.interner.intern(`der(${firstDerName})`);
                if (!writtenDerNameIds.has(secondDerId) && arena.lookupVariable(secondDerId) >= 0) {
                  const d1Expr = differentiateArenaExpression(arena, sub.rhsExprId, timeId);
                  const d2Expr = differentiateArenaExpression(arena, d1Expr, timeId);
                  outLines.push(`env[${secondDerId}] = ${exprToJs(d2Expr)};`);
                }
              }
            } else {
              const sName = arena.interner.resolve(lhsNameId);
              if (sName) {
                const derSId = arena.interner.intern(`der(${sName})`);
                if (!writtenDerNameIds.has(derSId) && arena.lookupVariable(derSId) >= 0) {
                  const d1Expr = differentiateArenaExpression(arena, sub.rhsExprId, timeId);
                  outLines.push(`env[${derSId}] = ${exprToJs(d1Expr)};`);
                }
              }
            }
          } else {
            outLines.push(`env[${lhsNameId}] = ${exprToJs(sub.rhsExprId)};`);
          }
        }
      }
    };

    const emitIfNodeJs = (node: IfBranchNode | undefined, outLines: string[]): void => {
      const condExprId = resolveIfConditionExprId(node);
      if (!node || condExprId < 0) return;
      outLines.push(`if ((${exprToJs(condExprId)}) !== 0) {`);
      emitIfBranchList(node.thenEquations, outLines);
      if (node.elseIfClauses) {
        for (const ec of node.elseIfClauses) {
          outLines.push(`} else if ((${exprToJs(ec.conditionExprId)}) !== 0) {`);
          emitIfBranchList(ec.bodyEquations, outLines);
        }
      }
      if (node.elseEquations && node.elseEquations.length > 0) {
        outLines.push("} else {");
        emitIfBranchList(node.elseEquations, outLines);
      }
      outLines.push("}");
    };

    const preIfs = ifEqsByAnchor.get(-1);
    if (preIfs) {
      for (const meta of preIfs) {
        emitIfNodeJs(meta, currentLines);
      }
    }
    const preIfAliases = postIfAliasPropagations.get(-1);
    if (preIfAliases) {
      for (const pa of preIfAliases) {
        currentLines.push(`env[${pa.targetNid}] = env[${pa.driverNid}];`);
        continuousChangingIds.add(pa.targetNid);
      }
    }

    for (let blockIdx = 0; blockIdx < host.executionBlocks.length; blockIdx++) {
      const block = host.executionBlocks[blockIdx]!;
      if (block.type === "single") {
        const varNameId = arena.getVarNameId(block.varIdx);
        const clique = drivenAliasCliqueByNid.get(varNameId);
        const isCliqueAlias =
          clique !== undefined &&
          block.exprId >= 0 &&
          arena.getExprKind(block.exprId) === ExprKind.Name &&
          drivenAliasCliqueByNid.get(arena.getExprData1(block.exprId)) === clique;
        if (managedTimeTableIds?.has(varNameId) || managedDigitalTransportIds?.has(varNameId) || isCliqueAlias) {
          // Handled by ClockedTimeTableRuntime, DigitalTransportDelayRuntime, or driven alias clique
        } else if (algWrittenVars?.has(block.varIdx)) {
          // BLT inverted an alias between an algorithm output and a connected pin variable:
          // forward the algorithm-written value outward instead of overwriting it.
          if (arena.getExprKind(block.exprId) === ExprKind.Name) {
            const rhsNameId = arena.getExprData1(block.exprId);
            const rhsVarIdx = arena.lookupVariable(rhsNameId);
            if (
              rhsVarIdx >= 0 &&
              !algWrittenVars.has(rhsVarIdx) &&
              !host.stateVars.has(rhsVarIdx) &&
              !allSingleTargetNameIds.has(rhsNameId)
            ) {
              currentLines.push(`env[${rhsNameId}] = env[${varNameId}];`);
              continuousChangingIds.add(rhsNameId);
            }
          }
        } else {
          const exprJs = exprToJs(block.exprId);
          const vt = arena.getVarType(block.varIdx);
          if (
            vt !== VarType.Boolean &&
            vt !== VarType.Integer &&
            (hasContinuousSideEffects ||
              exprJs.includes("helpers.") ||
              exprDependsOnVars(block.exprId, continuousChangingIds))
          ) {
            continuousChangingIds.add(varNameId);
          }
          currentLines.push(`env[${varNameId}] = ${exprJs};`);
        }
        const postIfs = ifEqsByAnchor.get(blockIdx);
        if (postIfs) {
          for (const meta of postIfs) {
            emitIfNodeJs(meta, currentLines);
          }
        }
        const postIfAliases = postIfAliasPropagations.get(blockIdx);
        if (postIfAliases) {
          for (const pa of postIfAliases) {
            currentLines.push(`env[${pa.targetNid}] = env[${pa.driverNid}];`);
            continuousChangingIds.add(pa.targetNid);
          }
        }
        const postAliases = postBlockAliasPropagations.get(blockIdx);
        if (postAliases) {
          for (const pa of postAliases) {
            currentLines.push(`env[${pa.targetNid}] = env[${pa.driverNid}];`);
            continuousChangingIds.add(pa.targetNid);
          }
        }
        if (currentLines.length >= CHUNK_SIZE) {
          chunks.push(createDynamicFunction("env", "helpers", currentLines.join("\n")) as CompiledBlockChunk);
          currentLines = [];
        }
      } else if (block.type === "system" && block.vars.length > 0) {
        // 5. For simultaneous algebraic systems (`m` variables), construct residual expressions `lhs - rhs`
        //    and compile dedicated residual (`_compiledResiduals`) and sparse Jacobian (`_compiledJacobian`) closures
        const m = block.vars.length;
        const sysBlock = block as SystemExecutionBlock;
        const varIds = new Int32Array(m);
        const resIds = new Int32Array(m);
        for (let i = 0; i < m; i++) {
          varIds[i] = arena.getVarNameId(block.vars[i] as number);
          const eqIdx = block.eqIdxs[i] as number;
          const lhsId = arena.getEqLhs(eqIdx);
          const rhsId = arena.getEqRhs(eqIdx);
          resIds[i] = arena.addBinaryExpr(BinOp.Sub, lhsId, rhsId);
        }
        sysBlock._varNameIds = varIds;
        sysBlock._resExprIds = resIds;

        let anyResDependsOnCont = hasContinuousSideEffects;
        if (!anyResDependsOnCont) {
          for (let i = 0; i < m; i++) {
            if (exprDependsOnVars(resIds[i] as number, continuousChangingIds)) {
              anyResDependsOnCont = true;
              break;
            }
          }
        }

        let inline1x1Line: string | null = null;
        if (m <= 4096) {
          // Detect whether the system is purely linear (affine) wrt block unknowns
          // and whether its Jacobian depends only on parameters/discrete variables between events.
          const blockVarIdSet = new Set<number>();
          const varIdToCol = new Map<number, number>();
          for (let k = 0; k < m; k++) {
            const nid = varIds[k] as number;
            blockVarIdSet.add(nid);
            varIdToCol.set(nid, k);
          }
          let isLinearSystem = true;
          let isJacInvariant = !hasContinuousSideEffects;

          const resEnvIds: Array<Set<number> | null> = new Array(m);
          const resBodyLines: string[] = [];
          let firstResJs = "";
          for (let i = 0; i < m; i++) {
            const resId = resIds[i] as number;
            const resJs = exprToJs(resId);
            if (i === 0) firstResJs = resJs;
            if (resJs.includes("helpers.")) {
              anyResDependsOnCont = true;
              isLinearSystem = false;
              resEnvIds[i] = null;
            } else {
              if (!isExprLinearInVars(resId, blockVarIdSet)) {
                isLinearSystem = false;
              }
              const refSet = new Set<number>();
              envTokenRe.lastIndex = 0;
              let rMatch: RegExpExecArray | null;
              while ((rMatch = envTokenRe.exec(resJs)) !== null) {
                refSet.add(Number(rMatch[1]));
              }
              resEnvIds[i] = refSet;
            }
            resBodyLines.push(
              `v = ${resJs}; if (Number.isFinite(v)) { R[${i}] = v; ar = Math.abs(v); if (ar > maxR) maxR = ar; } else { R[${i}] = 1e10; maxR = Infinity; }`,
            );
          }
          const SYS_CHUNK_SIZE = 256;
          if (resBodyLines.length <= SYS_CHUNK_SIZE) {
            const rawResFn = createDynamicFunction(
              "env",
              "x",
              "R",
              "helpers",
              `let maxR = 0, v = 0, ar = 0;\n${resBodyLines.join("\n")}\nreturn maxR;`,
            ) as (env: Float64Array, x: Float64Array, R: Float64Array, h: typeof helpers) => number;
            sysBlock._compiledResiduals = (env: Float64Array, x: Float64Array, R: Float64Array) =>
              rawResFn(env, x, R, helpers);
          } else {
            const resChunks: Array<(env: Float64Array, x: Float64Array, R: Float64Array, h: typeof helpers) => number> =
              [];
            for (let start = 0; start < resBodyLines.length; start += SYS_CHUNK_SIZE) {
              const slice = resBodyLines.slice(start, start + SYS_CHUNK_SIZE);
              resChunks.push(
                createDynamicFunction(
                  "env",
                  "x",
                  "R",
                  "helpers",
                  `let maxR = 0, v = 0, ar = 0;\n${slice.join("\n")}\nreturn maxR;`,
                ) as (env: Float64Array, x: Float64Array, R: Float64Array, h: typeof helpers) => number,
              );
            }
            sysBlock._compiledResiduals = (env: Float64Array, x: Float64Array, R: Float64Array) => {
              let maxR = 0;
              for (let c = 0; c < resChunks.length; c++) {
                const cr = resChunks[c]!(env, x, R, helpers);
                if (cr > maxR) maxR = cr;
              }
              return maxR;
            };
          }

          const numericLiteralRe = /^\(?-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?\)?$/;
          if (m >= 64) {
            // Direct sparse CSC Jacobian compilation: partitions structural nonzeros into
            // constant numeric/parameter entries (e.g. Y-bus admittances & KCL ±1s) and
            // dynamic entries (nonlinear loads, machine sin/cos, fault branches) so only
            // dynamic nonzeros are re-evaluated during Newton/KLU refactors.
            const colRows: number[][] = Array.from({ length: m }, () => []);
            let allResAnalyzed = true;
            for (let i = 0; i < m; i++) {
              const refSet = resEnvIds[i];
              if (refSet === null || refSet === undefined) {
                allResAnalyzed = false;
                break;
              }
              for (const nid of refSet) {
                const col = varIdToCol.get(nid);
                if (col !== undefined) {
                  colRows[col]!.push(i);
                }
              }
            }
            if (allResAnalyzed) {
              const colPtr = new Int32Array(m + 1);
              const rowIdxList: number[] = [];
              const constValsList: number[] = [];
              const constLines: string[] = ["let d = 0;"];
              const dynLines: string[] = ["let d = 0;"];
              let dynamicCount = 0;
              for (let j = 0; j < m; j++) {
                const nid = varIds[j] as number;
                const rows = colRows[j]!;
                for (let ri = 0; ri < rows.length; ri++) {
                  const i = rows[ri]!;
                  const resId = resIds[i] as number;
                  const dJs = dualToJs(resId, nid);
                  if (dJs === "0") continue;
                  const p = rowIdxList.length;
                  rowIdxList.push(i);
                  if (dJs !== null && numericLiteralRe.test(dJs)) {
                    const numVal = Number(dJs.startsWith("(") && dJs.endsWith(")") ? dJs.slice(1, -1) : dJs);
                    constValsList.push(Number.isFinite(numVal) ? numVal : 0);
                    continue;
                  }
                  constValsList.push(0);
                  if (dJs !== null) {
                    let entryDependsOnContOrVar = dJs.includes("helpers.");
                    if (!entryDependsOnContOrVar) {
                      envTokenRe.lastIndex = 0;
                      let match: RegExpExecArray | null;
                      while ((match = envTokenRe.exec(dJs)) !== null) {
                        const refId = Number(match[1]);
                        if (blockVarIdSet.has(refId)) {
                          isLinearSystem = false;
                          isJacInvariant = false;
                          entryDependsOnContOrVar = true;
                          break;
                        }
                        if (continuousChangingIds.has(refId)) {
                          isJacInvariant = false;
                          entryDependsOnContOrVar = true;
                        }
                      }
                    } else {
                      isJacInvariant = false;
                    }
                    if (!entryDependsOnContOrVar) {
                      constLines.push(`d = ${dJs}; V[${p}] = Number.isFinite(d) ? d : 0;`);
                    } else {
                      dynamicCount++;
                      dynLines.push(
                        `d = ${dJs}; V[${p}] = Number.isFinite(d) ? d : helpers.evalDual(${resId}, ${nid}, env, x, R, ${i}, ${j});`,
                      );
                    }
                  } else {
                    isLinearSystem = false;
                    isJacInvariant = false;
                    dynamicCount++;
                    dynLines.push(`V[${p}] = helpers.evalDual(${resId}, ${nid}, env, x, R, ${i}, ${j});`);
                  }
                }
                colPtr[j + 1] = rowIdxList.length;
              }
              const constBodyLines = constLines.slice(1);
              let evalConstFn: ((env: Float64Array, values: Float64Array) => void) | undefined;
              if (constBodyLines.length > 0) {
                if (constBodyLines.length <= SYS_CHUNK_SIZE) {
                  evalConstFn = createDynamicFunction("env", "V", `let d = 0;\n${constBodyLines.join("\n")}`) as (
                    env: Float64Array,
                    values: Float64Array,
                  ) => void;
                } else {
                  const constChunks: Array<(env: Float64Array, values: Float64Array) => void> = [];
                  for (let start = 0; start < constBodyLines.length; start += SYS_CHUNK_SIZE) {
                    constChunks.push(
                      createDynamicFunction(
                        "env",
                        "V",
                        `let d = 0;\n${constBodyLines.slice(start, start + SYS_CHUNK_SIZE).join("\n")}`,
                      ) as (env: Float64Array, values: Float64Array) => void,
                    );
                  }
                  evalConstFn = (env: Float64Array, values: Float64Array) => {
                    for (let c = 0; c < constChunks.length; c++) constChunks[c]!(env, values);
                  };
                }
              }

              const dynBodyLines = dynLines.slice(1);
              let evalDynFn: (
                env: Float64Array,
                x: Float64Array,
                R: Float64Array,
                values: Float64Array,
              ) => void = () => {};
              if (dynBodyLines.length > 0) {
                if (dynBodyLines.length <= SYS_CHUNK_SIZE) {
                  const rawDynFn = createDynamicFunction(
                    "env",
                    "x",
                    "R",
                    "V",
                    "helpers",
                    `let d = 0;\n${dynBodyLines.join("\n")}`,
                  ) as (
                    env: Float64Array,
                    x: Float64Array,
                    R: Float64Array,
                    values: Float64Array,
                    h: typeof helpers,
                  ) => void;
                  evalDynFn = (env: Float64Array, x: Float64Array, R: Float64Array, values: Float64Array) =>
                    rawDynFn(env, x, R, values, helpers);
                } else {
                  const dynChunks: Array<
                    (
                      env: Float64Array,
                      x: Float64Array,
                      R: Float64Array,
                      values: Float64Array,
                      h: typeof helpers,
                    ) => void
                  > = [];
                  for (let start = 0; start < dynBodyLines.length; start += SYS_CHUNK_SIZE) {
                    dynChunks.push(
                      createDynamicFunction(
                        "env",
                        "x",
                        "R",
                        "V",
                        "helpers",
                        `let d = 0;\n${dynBodyLines.slice(start, start + SYS_CHUNK_SIZE).join("\n")}`,
                      ) as (
                        env: Float64Array,
                        x: Float64Array,
                        R: Float64Array,
                        values: Float64Array,
                        h: typeof helpers,
                      ) => void,
                    );
                  }
                  evalDynFn = (env: Float64Array, x: Float64Array, R: Float64Array, values: Float64Array) => {
                    for (let c = 0; c < dynChunks.length; c++) dynChunks[c]!(env, x, R, values, helpers);
                  };
                }
              }

              sysBlock._compiledSparseJacobian = {
                m,
                colPtr,
                rowIndices: new Int32Array(rowIdxList),
                constValues: new Float64Array(constValsList),
                dynamicCount,
                evalConst: evalConstFn,
                evalDynamic: evalDynFn,
              };
            }
            sysBlock._isLinearSystem = isLinearSystem;
            sysBlock._isJacInvariantBetweenEvents = isLinearSystem && isJacInvariant;
          } else {
            const jacLines: string[] = [`J.fill(0.0, 0, ${m * m}); let d = 0;`];
            let firstDualJs: string | null = null;
            for (let j = 0; j < m; j++) {
              const nid = varIds[j] as number;
              for (let i = 0; i < m; i++) {
                const refSet = resEnvIds[i];
                if (refSet !== null && refSet !== undefined && !refSet.has(nid)) {
                  continue;
                }
                const resId = resIds[i] as number;
                const dJs = dualToJs(resId, nid);
                if (i === 0 && j === 0) firstDualJs = dJs;
                if (dJs === "0") {
                  continue;
                }
                const idx = i * m + j;
                if (dJs !== null) {
                  if (numericLiteralRe.test(dJs)) {
                    jacLines.push(`J[${idx}] = ${dJs};`);
                    continue;
                  }
                  if (dJs.includes("helpers.")) {
                    isJacInvariant = false;
                  }
                  if (isLinearSystem || isJacInvariant) {
                    envTokenRe.lastIndex = 0;
                    let match: RegExpExecArray | null;
                    while ((match = envTokenRe.exec(dJs)) !== null) {
                      const refId = Number(match[1]);
                      if (blockVarIdSet.has(refId)) {
                        isLinearSystem = false;
                        isJacInvariant = false;
                        break;
                      }
                      if (continuousChangingIds.has(refId)) {
                        isJacInvariant = false;
                      }
                    }
                  }
                  jacLines.push(
                    `d = ${dJs}; J[${idx}] = Number.isFinite(d) ? d : helpers.evalDual(${resId}, ${nid}, env, x, R, ${i}, ${j});`,
                  );
                } else {
                  isLinearSystem = false;
                  isJacInvariant = false;
                  jacLines.push(`J[${idx}] = helpers.evalDual(${resId}, ${nid}, env, x, R, ${i}, ${j});`);
                }
              }
            }
            if (jacLines.length <= 3000) {
              const rawJacFn = createDynamicFunction("env", "x", "R", "J", "helpers", jacLines.join("\n")) as (
                env: Float64Array,
                x: Float64Array,
                R: Float64Array,
                J: Float64Array,
                h: typeof helpers,
              ) => void;
              sysBlock._compiledJacobian = (env: Float64Array, x: Float64Array, R: Float64Array, J: Float64Array) =>
                rawJacFn(env, x, R, J, helpers);
            }
            sysBlock._isLinearSystem = isLinearSystem;
            sysBlock._isJacInvariantBetweenEvents = isLinearSystem && isJacInvariant;

            if (
              m === 1 &&
              isLinearSystem &&
              arena.getVarType(block.vars[0] as number) === VarType.Real &&
              firstDualJs !== null &&
              firstDualJs !== "0" &&
              !firstDualJs.includes("helpers.") &&
              !firstResJs.includes("helpers.")
            ) {
              const nid0 = varIds[0] as number;
              const sysIdxPreview = systemBlocks.length;
              inline1x1Line = `{ const _d = ${firstDualJs}; if (_d !== 0 && Number.isFinite(_d)) { if (!Number.isFinite(env[${nid0}])) env[${nid0}] = 0; const _r = ${firstResJs}; if (Number.isFinite(_r)) env[${nid0}] -= _r / _d; } else { helpers.solveSystem(${sysIdxPreview}, env); } }`;
            }
          }
        }

        if (anyResDependsOnCont) {
          for (let k = 0; k < m; k++) {
            continuousChangingIds.add(varIds[k] as number);
          }
        }

        const sysIdx = systemBlocks.length;
        systemBlocks.push(block);
        currentLines.push(inline1x1Line ?? `helpers.solveSystem(${sysIdx}, env);`);
        if (currentLines.length >= CHUNK_SIZE) {
          chunks.push(createDynamicFunction("env", "helpers", currentLines.join("\n")) as CompiledBlockChunk);
          currentLines = [];
        }
      }
    }

    if (currentLines.length > 0) {
      chunks.push(createDynamicFunction("env", "helpers", currentLines.join("\n")) as CompiledBlockChunk);
    }

    const runChunksFn: (env: Float64Array) => void =
      chunks.length === 0
        ? () => {}
        : chunks.length === 1
          ? (
              (c0) => (env: Float64Array) =>
                c0(env, helpers)
            )(chunks[0]!)
          : (env: Float64Array) => {
              for (const chunk of chunks) chunk(env, helpers);
            };

    if (hasDigitalAlg) {
      return (env: Float64Array) => {
        if (hasDigitalTables) helpers.ensureDigitalTables(env);
        for (let wave = 0; wave < 8; wave++) {
          helpers.runDigitalAlgs(env);
          runChunksFn(env);
        }
        helpers.runDigitalAlgs(env);
      };
    }

    if (hasDigitalTables) {
      return (env: Float64Array) => {
        helpers.ensureDigitalTables(env);
        runChunksFn(env);
      };
    }

    return runChunksFn;
  } catch {
    return null;
  }
}

export const BC_OP_NAME = 1;
export const BC_OP_NEG_NAME = 2;
export const BC_OP_LIT = 3;
export const BC_OP_ADD_NAMES = 4;
export const BC_OP_SUB_NAMES = 5;
export const BC_OP_MUL_NAMES = 6;
export const BC_OP_DIV_NAMES = 7;
export const BC_OP_EXPR = 8;
export const BC_OP_SYSTEM = 9;
export const BC_OP_SOLVE_SYSTEM = 10;

const WASM_SUPPORTED_BUILTIN_CALLS = new Set([
  "sin",
  "cos",
  "tan",
  "asin",
  "acos",
  "atan",
  "atan2",
  "sinh",
  "cosh",
  "tanh",
  "exp",
  "log",
  "log10",
  "sqrt",
  "abs",
  "sign",
  "min",
  "max",
  "floor",
  "ceil",
  "fmod",
  "mod",
  "rem",
  "pow",
  "noEvent",
  "smooth",
  "homotopy",
  "semiLinear",
]);

function isExprWasmBytecodeSupported(
  arena: DAEBuilder,
  exprId: number,
  allowTime: boolean,
  requireNonCollidingNameIds: boolean,
): boolean {
  if (exprId < 0 || exprId >= arena.exprCount) return false;
  const kind = arena.getExprKind(exprId);
  switch (kind) {
    case ExprKind.RealLiteral:
    case ExprKind.IntLiteral:
    case ExprKind.BoolLiteral:
    case ExprKind.EnumLiteral:
      return true;
    case ExprKind.Name: {
      const nameId = arena.getExprData1(exprId);
      if (!allowTime && arena.interner.resolve(nameId) === "time") return false;
      if (requireNonCollidingNameIds && nameId < arena.varCount) return false;
      return true;
    }
    case ExprKind.Negate:
      return isExprWasmBytecodeSupported(arena, arena.getExprLeft(exprId), allowTime, requireNonCollidingNameIds);
    case ExprKind.Unary: {
      const op = arena.getExprData1(exprId);
      if (op !== UnaryOp.Negate && op !== UnaryOp.Not) return false;
      return isExprWasmBytecodeSupported(arena, arena.getExprLeft(exprId), allowTime, requireNonCollidingNameIds);
    }
    case ExprKind.Binary: {
      const op = arena.getExprData1(exprId);
      if (
        op !== BinOp.Add &&
        op !== BinOp.ElemAdd &&
        op !== BinOp.Sub &&
        op !== BinOp.ElemSub &&
        op !== BinOp.Mul &&
        op !== BinOp.ElemMul &&
        op !== BinOp.Div &&
        op !== BinOp.ElemDiv &&
        op !== BinOp.Pow &&
        op !== BinOp.ElemPow &&
        op !== BinOp.Eq &&
        op !== BinOp.Neq &&
        op !== BinOp.Lt &&
        op !== BinOp.Lte &&
        op !== BinOp.Gt &&
        op !== BinOp.Gte &&
        op !== BinOp.And &&
        op !== BinOp.Or
      ) {
        return false;
      }
      return (
        isExprWasmBytecodeSupported(arena, arena.getExprLeft(exprId), allowTime, requireNonCollidingNameIds) &&
        isExprWasmBytecodeSupported(arena, arena.getExprRight(exprId), allowTime, requireNonCollidingNameIds)
      );
    }
    case ExprKind.IfElse:
      return (
        isExprWasmBytecodeSupported(arena, arena.getExprData1(exprId), allowTime, requireNonCollidingNameIds) &&
        isExprWasmBytecodeSupported(arena, arena.getExprLeft(exprId), allowTime, requireNonCollidingNameIds) &&
        isExprWasmBytecodeSupported(arena, arena.getExprRight(exprId), allowTime, requireNonCollidingNameIds)
      );
    case ExprKind.Call: {
      const fnName = arena.interner.resolve(arena.getExprData1(exprId)) ?? "";
      const lastDot = fnName.lastIndexOf(".");
      const cleanFn = lastDot >= 0 ? fnName.slice(lastDot + 1) : fnName;
      if (!WASM_SUPPORTED_BUILTIN_CALLS.has(cleanFn)) return false;
      const argCount = arena.getExprRight(exprId);
      const firstArg = arena.getExprLeft(exprId);
      if (argCount < 1 || !isExprWasmBytecodeSupported(arena, firstArg, allowTime, requireNonCollidingNameIds)) {
        return false;
      }
      if (
        cleanFn === "atan2" ||
        cleanFn === "min" ||
        cleanFn === "max" ||
        cleanFn === "fmod" ||
        cleanFn === "mod" ||
        cleanFn === "rem" ||
        cleanFn === "pow" ||
        cleanFn === "smooth" ||
        cleanFn === "semiLinear"
      ) {
        if (argCount < 2 || exprId + 1 >= arena.exprCount || arena.getExprKind(exprId + 1) !== ExprKind.Tuple) {
          return false;
        }
        if (!isExprWasmBytecodeSupported(arena, arena.getExprLeft(exprId + 1), allowTime, requireNonCollidingNameIds)) {
          return false;
        }
        if (cleanFn === "semiLinear" && argCount >= 3) {
          if (exprId + 2 >= arena.exprCount || arena.getExprKind(exprId + 2) !== ExprKind.Tuple) {
            return false;
          }
          if (
            !isExprWasmBytecodeSupported(arena, arena.getExprLeft(exprId + 2), allowTime, requireNonCollidingNameIds)
          ) {
            return false;
          }
        }
      }
      return true;
    }
    default:
      return false;
  }
}

function isSystemBlockWasmEligible(
  arena: DAEBuilder,
  block: Extract<ArenaExecutionBlock, { type: "system" }>,
): boolean {
  const n = block.vars.length;
  if (n === 0 || n > 64 || block.eqIdxs.length !== n) return false;
  for (let i = 0; i < n; i++) {
    const varIdx = block.vars[i]!;
    if (varIdx < 0 || varIdx >= arena.varCount || arena.isVarRemoved(varIdx)) return false;
    if (arena.getVarType(varIdx) === VarType.Boolean) return false;

    const eqIdx = block.eqIdxs[i]!;
    if (eqIdx < 0 || eqIdx >= arena.eqCount || arena.isEqRemoved(eqIdx)) return false;
    const lhs = arena.getEqLhs(eqIdx);
    const rhs = arena.getEqRhs(eqIdx);
    if (
      !isExprWasmBytecodeSupported(arena, lhs, false, true) ||
      !isExprWasmBytecodeSupported(arena, rhs, false, true)
    ) {
      return false;
    }
  }
  return true;
}

function hasComplexArenaEventCallbacks(host: ArenaBlockCompilerHost): boolean {
  return (
    (host.whenClauses?.length ?? 0) > 0 ||
    (host.stateMachineRuntimes?.length ?? 0) > 0 ||
    (host.fmuMappings?.length ?? 0) > 0 ||
    (host.frictionStateMappings?.length ?? 0) > 0 ||
    (host.assertions?.length ?? 0) > 0 ||
    (host.arena.algorithmSections?.length ?? 0) > 0 ||
    Boolean(host.digitalRuntime) ||
    Boolean(host.clockedRuntime?.hasClocks)
  );
}

/**
 * Prepares and caches the flat linear bytecode representation of execution blocks
 * along with WebAssembly linear memory allocations and StringId ZCF event descriptors if available.
 */
export function prepareArenaFlatBytecode(host: ArenaBlockCompilerHost): FlatBytecodeCache | null {
  const arena = host.arena;
  const indicators = host.eventIndicators ?? [];
  if (host._cachedFlatBytecode && (host._cachedFlatBytecode.zcfCheckedCount ?? 0) === indicators.length) {
    return host._cachedFlatBytecode;
  }

  const wasmExports = (arena as unknown as { exports?: WasmArenaExports }).exports;
  if (host._cachedFlatBytecode && typeof wasmExports?.atomicChunkFree === "function") {
    if (host._cachedFlatBytecode.bcPtr !== 0) wasmExports.atomicChunkFree(host._cachedFlatBytecode.bcPtr);
    if (host._cachedFlatBytecode.litPtr !== 0) wasmExports.atomicChunkFree(host._cachedFlatBytecode.litPtr);
  }

  const blocks = host.executionBlocks;
  const numBlocks = blocks.length;
  if (numBlocks === 0) return null;

  const bcWords: number[] = [];
  const literals: number[] = [];
  const systemBlocks: Extract<ArenaExecutionBlock, { type: "system" }>[] = [];
  let wasmSystemEligible = true;
  let wasmExprEligible = true;

  for (const block of blocks) {
    if (block.type === "single") {
      const targetVarNameId = arena.getVarNameId(block.varIdx);
      const exprId = block.exprId;
      if (exprId < 0) {
        bcWords.push(BC_OP_LIT, targetVarNameId, literals.length);
        literals.push(0);
        continue;
      }

      const kind = arena.getExprKind(exprId);
      if (kind === ExprKind.Name) {
        bcWords.push(BC_OP_NAME, targetVarNameId, arena.getExprData1(exprId));
      } else if (kind === ExprKind.Negate) {
        const innerId = arena.getExprLeft(exprId);
        if (innerId >= 0 && arena.getExprKind(innerId) === ExprKind.Name) {
          bcWords.push(BC_OP_NEG_NAME, targetVarNameId, arena.getExprData1(innerId));
        } else {
          if (!isExprWasmBytecodeSupported(arena, exprId, true, false)) wasmExprEligible = false;
          bcWords.push(BC_OP_EXPR, targetVarNameId, exprId);
        }
      } else if (kind === ExprKind.RealLiteral) {
        bcWords.push(BC_OP_LIT, targetVarNameId, literals.length);
        literals.push(arena.getExprRealValue(exprId));
      } else if (kind === ExprKind.IntLiteral || kind === ExprKind.BoolLiteral || kind === ExprKind.EnumLiteral) {
        bcWords.push(BC_OP_LIT, targetVarNameId, literals.length);
        literals.push(arena.getExprData1(exprId));
      } else if (kind === ExprKind.Binary) {
        const op = arena.getExprData1(exprId);
        const lId = arena.getExprLeft(exprId);
        const rId = arena.getExprRight(exprId);
        if (
          lId >= 0 &&
          rId >= 0 &&
          arena.getExprKind(lId) === ExprKind.Name &&
          arena.getExprKind(rId) === ExprKind.Name
        ) {
          const lName = arena.getExprData1(lId);
          const rName = arena.getExprData1(rId);
          if (op === BinOp.Add || op === BinOp.ElemAdd) {
            bcWords.push(BC_OP_ADD_NAMES, targetVarNameId, lName, rName);
          } else if (op === BinOp.Sub || op === BinOp.ElemSub) {
            bcWords.push(BC_OP_SUB_NAMES, targetVarNameId, lName, rName);
          } else if (op === BinOp.Mul || op === BinOp.ElemMul) {
            bcWords.push(BC_OP_MUL_NAMES, targetVarNameId, lName, rName);
          } else if (op === BinOp.Div || op === BinOp.ElemDiv) {
            bcWords.push(BC_OP_DIV_NAMES, targetVarNameId, lName, rName);
          } else {
            if (!isExprWasmBytecodeSupported(arena, exprId, true, false)) wasmExprEligible = false;
            bcWords.push(BC_OP_EXPR, targetVarNameId, exprId);
          }
        } else {
          if (!isExprWasmBytecodeSupported(arena, exprId, true, false)) wasmExprEligible = false;
          bcWords.push(BC_OP_EXPR, targetVarNameId, exprId);
        }
      } else {
        if (!isExprWasmBytecodeSupported(arena, exprId, true, false)) wasmExprEligible = false;
        bcWords.push(BC_OP_EXPR, targetVarNameId, exprId);
      }
    } else if (block.type === "system") {
      const sysIdx = systemBlocks.length;
      systemBlocks.push(block);
      if (isSystemBlockWasmEligible(arena, block)) {
        const n = block.vars.length;
        bcWords.push(BC_OP_SOLVE_SYSTEM, n);
        for (let i = 0; i < n; i++) bcWords.push(block.eqIdxs[i]!);
        for (let i = 0; i < n; i++) bcWords.push(block.vars[i]!);
      } else {
        wasmSystemEligible = false;
        bcWords.push(BC_OP_SYSTEM, sysIdx);
      }
    }
  }

  let wasmEventEligible = true;
  const zcfDescriptors: WasmZcfDescriptor[] = [];
  if (indicators.length > 0) {
    if (hasComplexArenaEventCallbacks(host)) {
      wasmEventEligible = false;
    } else {
      for (let i = 0; i < indicators.length; i++) {
        const ei = indicators[i]!;
        if ((ei.clauseIndices?.length ?? 0) > 0 || !isExprWasmBytecodeSupported(arena, ei.exprId, true, false)) {
          wasmEventEligible = false;
          zcfDescriptors.length = 0;
          break;
        }
        let zcfStringId: number;
        if (arena.getExprKind(ei.exprId) === ExprKind.Name) {
          zcfStringId = arena.getExprData1(ei.exprId);
        } else {
          zcfStringId = arena.interner.intern(`__msx_zcf_${i}`);
          bcWords.push(BC_OP_EXPR, zcfStringId, ei.exprId);
        }
        zcfDescriptors.push({
          kind: 1,
          stringId: zcfStringId,
          direction: ei.direction,
          exprId: ei.exprId,
        });
      }
    }
  }

  const bytecode = new Int32Array(bcWords);
  const litArray = new Float64Array(literals);
  const bytecodeLen = bytecode.length;
  let bcPtr = 0;
  let litPtr = 0;

  if (
    wasmSystemEligible &&
    wasmExprEligible &&
    bytecodeLen > 0 &&
    wasmExports &&
    typeof wasmExports.atomicChunkAlloc === "function" &&
    wasmExports.memory instanceof WebAssembly.Memory
  ) {
    const mem = wasmExports.memory;
    const bcBytes = bytecode.byteLength;
    bcPtr = wasmExports.atomicChunkAlloc(bcBytes);
    const litBytes = Math.max(litArray.byteLength, 8);
    litPtr = wasmExports.atomicChunkAlloc(litBytes);
    if (bcPtr !== 0) {
      new Int32Array(mem.buffer, bcPtr, bytecode.length).set(bytecode);
    }
    if (litPtr !== 0 && litArray.length > 0) {
      new Float64Array(mem.buffer, litPtr, litArray.length).set(litArray);
    }
  }

  host._cachedFlatBytecode = {
    bcPtr,
    bytecodeLen,
    litPtr,
    bytecode,
    litArray,
    hasSystemBlocks: systemBlocks.length > 0,
    wasmSystemEligible,
    wasmExprEligible,
    wasmEventEligible,
    zcfCheckedCount: indicators.length,
    zcfDescriptors,
    systemBlocks,
  };
  return host._cachedFlatBytecode;
}

/**
 * Compiles execution blocks into a flat linear bytecode plan for massive models (> 2,000 blocks),
 * bypassing V8 string code generation and `new Function` compilation overhead.
 */
export function compileArenaFlatBytecode(
  host: ArenaBlockCompilerHost,
  helpers: Record<string, unknown>,
): ((env: Float64Array) => void) | null {
  const flatBc = prepareArenaFlatBytecode(host);
  if (!flatBc) return null;

  const arena = host.arena;
  const wasmExports = (arena as unknown as { exports?: WasmArenaExports }).exports;
  const { bcPtr, bytecodeLen, litPtr, bytecode, litArray, wasmSystemEligible, wasmExprEligible, systemBlocks } = flatBc;

  // Direct In-WASM Linear Bytecode Execution path
  if (
    wasmSystemEligible &&
    wasmExprEligible &&
    bcPtr !== 0 &&
    typeof wasmExports?.sim_evalFlatBytecode === "function" &&
    wasmExports?.memory instanceof WebAssembly.Memory &&
    typeof wasmExports?.atomicChunkAlloc === "function"
  ) {
    const mem = wasmExports.memory;
    const envSize = Math.max(arena.interner.size + 256, 4096);
    const scratchBytes = envSize * 8;
    const wasmScratchPtr = wasmExports.atomicChunkAlloc(scratchBytes);

    return (env: Float64Array) => {
      let targetEnvPtr = wasmScratchPtr;
      let needsCopyBack = false;

      if (env.buffer === mem.buffer) {
        targetEnvPtr = env.byteOffset;
      } else {
        const scratchView = new Float64Array(mem.buffer, targetEnvPtr, env.length);
        scratchView.set(env);
        needsCopyBack = true;
      }

      wasmExports.__setArgumentsLength?.(8);
      wasmExports.sim_evalFlatBytecode?.(
        arena.ptr,
        bcPtr,
        bytecodeLen,
        litPtr,
        targetEnvPtr,
        1, // isStringIdEnv = true
        0,
        0,
      );

      if (needsCopyBack) {
        env.set(new Float64Array(mem.buffer, targetEnvPtr, env.length));
      }
    };
  }

  // Host JavaScript bytecode interpreter fallback (handles OP_SYSTEM and OP_SOLVE_SYSTEM blocks)
  return (env: Float64Array) => {
    let ptr = 0;
    let sysCursor = 0;
    while (ptr < bytecodeLen) {
      const op = bytecode[ptr++];
      switch (op) {
        case BC_OP_NAME: {
          const target = bytecode[ptr++] as number;
          const src = bytecode[ptr++] as number;
          env[target] = env[src] ?? 0;
          break;
        }
        case BC_OP_NEG_NAME: {
          const target = bytecode[ptr++] as number;
          const src = bytecode[ptr++] as number;
          env[target] = -(env[src] ?? 0);
          break;
        }
        case BC_OP_LIT: {
          const target = bytecode[ptr++] as number;
          const litIdx = bytecode[ptr++] as number;
          env[target] = litArray[litIdx] ?? 0;
          break;
        }
        case BC_OP_ADD_NAMES: {
          const target = bytecode[ptr++] as number;
          const left = bytecode[ptr++] as number;
          const right = bytecode[ptr++] as number;
          env[target] = (env[left] ?? 0) + (env[right] ?? 0);
          break;
        }
        case BC_OP_SUB_NAMES: {
          const target = bytecode[ptr++] as number;
          const left = bytecode[ptr++] as number;
          const right = bytecode[ptr++] as number;
          env[target] = (env[left] ?? 0) - (env[right] ?? 0);
          break;
        }
        case BC_OP_MUL_NAMES: {
          const target = bytecode[ptr++] as number;
          const left = bytecode[ptr++] as number;
          const right = bytecode[ptr++] as number;
          env[target] = (env[left] ?? 0) * (env[right] ?? 0);
          break;
        }
        case BC_OP_DIV_NAMES: {
          const target = bytecode[ptr++] as number;
          const left = bytecode[ptr++] as number;
          const right = bytecode[ptr++] as number;
          const rVal = env[right] ?? 0;
          env[target] = rVal !== 0 ? (env[left] ?? 0) / rVal : 0;
          break;
        }
        case BC_OP_EXPR: {
          const target = bytecode[ptr++] as number;
          const exprId = bytecode[ptr++] as number;
          env[target] = (helpers["evalExpr"] as (exprId: number, env: Float64Array) => number)(exprId, env);
          break;
        }
        case BC_OP_SYSTEM: {
          const sysIdx = bytecode[ptr++] as number;
          sysCursor = sysIdx + 1;
          const blk = systemBlocks[sysIdx];
          if (blk) {
            solveAndPolishSystemBlock(host, blk as Extract<ArenaExecutionBlock, { type: "system" }>, env);
          }
          break;
        }
        case BC_OP_SOLVE_SYSTEM: {
          const n = bytecode[ptr++] as number;
          ptr += n * 2;
          const blk = systemBlocks[sysCursor++];
          if (blk) {
            solveAndPolishSystemBlock(host, blk as Extract<ArenaExecutionBlock, { type: "system" }>, env);
          }
          break;
        }
        default:
          break;
      }
    }
  };
}

function mapSolverNameToWasmKind(solver: string | undefined): number {
  if (solver === "radau5" || solver === "radau_iia") return 4;
  if (solver === "bdf") return 3;
  if (solver === "tsit5" || solver === "dopri5") return 2;
  if (solver === "rk4") return 1;
  return 0;
}

function ensureWasmBytecodeAllocated(flatBc: FlatBytecodeCache, wasmExports: WasmArenaExports): void {
  if (
    flatBc.bcPtr === 0 &&
    typeof wasmExports.atomicChunkAlloc === "function" &&
    wasmExports.memory instanceof WebAssembly.Memory
  ) {
    const mem = wasmExports.memory;
    const bcCopy = new Int32Array(flatBc.bytecode);
    const litCopy = new Float64Array(flatBc.litArray);
    const bcPtr = wasmExports.atomicChunkAlloc(Math.max(bcCopy.byteLength, 8));
    const litPtr = wasmExports.atomicChunkAlloc(Math.max(litCopy.byteLength, 8));
    flatBc.bcPtr = bcPtr;
    flatBc.litPtr = litPtr;
    if (bcPtr !== 0 && bcCopy.length > 0) {
      new Int32Array(mem.buffer, bcPtr, bcCopy.length).set(bcCopy);
    }
    if (litPtr !== 0 && litCopy.length > 0) {
      new Float64Array(mem.buffer, litPtr, litCopy.length).set(litCopy);
    }
  }
}

const DEFAULT_MAX_LOGGED_WASM_EVENTS = 1024;

interface WasmEventDescAllocation {
  eventDescPtr: number;
  outLogPtr: number;
  maxLogged: number;
}

function allocateWasmEventDesc(
  alloc: (bytes: number) => number,
  zcfDescriptors: WasmZcfDescriptor[] | undefined,
  maxLoggedEvents: number,
  trackAlloc?: (bytes: number) => number,
): WasmEventDescAllocation {
  if (!zcfDescriptors || zcfDescriptors.length === 0) {
    return { eventDescPtr: 0, outLogPtr: 0, maxLogged: 0 };
  }
  const allocFn = trackAlloc ?? alloc;
  const maxLogged = Math.max(0, maxLoggedEvents);
  const outLogPtr = maxLogged > 0 ? allocFn(8 + maxLogged * 16) : 0;
  const eventDescPtr = allocFn(12 + zcfDescriptors.length * 12);
  return { eventDescPtr, outLogPtr, maxLogged };
}

function populateWasmEventDesc(
  mem: WebAssembly.Memory,
  allocation: WasmEventDescAllocation,
  zcfDescriptors: WasmZcfDescriptor[] | undefined,
): void {
  const { eventDescPtr, outLogPtr, maxLogged } = allocation;
  if (eventDescPtr === 0 || !zcfDescriptors || zcfDescriptors.length === 0) return;
  const numEvents = zcfDescriptors.length;
  const descView = new Int32Array(mem.buffer, eventDescPtr, 3 + numEvents * 3);
  descView[0] = numEvents;
  descView[1] = outLogPtr | 0;
  descView[2] = maxLogged;
  for (let k = 0; k < numEvents; k++) {
    const zcf = zcfDescriptors[k]!;
    const base = 3 + k * 3;
    descView[base] = zcf.kind;
    descView[base + 1] = zcf.stringId;
    descView[base + 2] = zcf.direction;
  }
}

function readWasmEventLog(
  mem: WebAssembly.Memory,
  allocation: WasmEventDescAllocation,
): WasmEventLogEntry[] | undefined {
  const { outLogPtr, maxLogged } = allocation;
  if (outLogPtr === 0 || maxLogged <= 0) return undefined;
  const logView = new Float64Array(mem.buffer, outLogPtr, 1 + maxLogged * 2);
  const count = Math.min(Math.max(0, Math.trunc(logView[0] ?? 0)), maxLogged);
  const events: WasmEventLogEntry[] = new Array(count);
  for (let i = 0; i < count; i++) {
    events[i] = {
      t: logView[1 + i * 2] ?? 0,
      index: Math.trunc(logView[1 + i * 2 + 1] ?? 0),
    };
  }
  return events;
}

/**
 * Determines whether the current model can be integrated directly inside WebAssembly linear memory
 * using sim_runBytecodeSimulationLoop without host context-switching.
 */
export function canRunArenaWasmSimulationLoop(host: ArenaBlockCompilerHost): boolean {
  const wasmExports = (host.arena as unknown as { exports?: WasmArenaExports }).exports;
  if (
    !wasmExports ||
    typeof wasmExports.sim_runBytecodeSimulationLoop !== "function" ||
    typeof wasmExports.atomicChunkAlloc !== "function" ||
    !(wasmExports.memory instanceof WebAssembly.Memory) ||
    hasComplexArenaEventCallbacks(host)
  ) {
    return false;
  }
  const flatBc = prepareArenaFlatBytecode(host);
  if (
    !flatBc ||
    flatBc.bytecodeLen === 0 ||
    !flatBc.wasmSystemEligible ||
    !flatBc.wasmExprEligible ||
    flatBc.wasmEventEligible === false
  ) {
    return false;
  }
  return true;
}

/**
 * Runs the full time-stepping simulation loop directly in WebAssembly linear memory,
 * generating a zero-copy trajectory buffer and eliminating per-step host transitions.
 */
export function runArenaWasmSimulationLoop(
  host: ArenaBlockCompilerHost,
  steps: number,
  step: number,
  valuesByStringId: Float64Array,
  stateStringIds: number[],
  derivStringIds: number[],
  timeId: number,
  options?: {
    solver?: string | undefined;
    atol?: number | undefined;
    rtol?: number | undefined;
    safetySpec?:
      | {
          invariants?: Array<{ expr: string }>;
          guarantees?: Array<{ expr: string }>;
          [key: string]: unknown;
        }
      | undefined;
    safetyMode?: string | undefined;
    intervalMode?: boolean | undefined;
    outputStringIds?: number[] | undefined;
  },
): {
  t: number[];
  y: Float64Array[];
  terminatedEarly: boolean;
  safetyViolations: SafetyViolationRecord[];
  intervalIssues: string[];
  eventLog?: WasmEventLogEntry[] | undefined;
} {
  const wasmExports = (host.arena as unknown as { exports?: WasmArenaExports }).exports!;
  const mem = wasmExports.memory!;
  const n = stateStringIds.length;
  const startTime = valuesByStringId[timeId] ?? 0;
  const solverKind = mapSolverNameToWasmKind(options?.solver);
  const atol = options?.atol ?? 1e-7;
  const rtol = options?.rtol ?? 1e-7;

  const flatBc = prepareArenaFlatBytecode(host);
  if (
    !flatBc ||
    !flatBc.wasmSystemEligible ||
    !flatBc.wasmExprEligible ||
    flatBc.wasmEventEligible === false ||
    hasComplexArenaEventCallbacks(host)
  ) {
    throw new Error("WASM simulation loop requires eligible flat bytecode");
  }

  // Copy source TypedArrays before atomicChunkAlloc() because memory.grow() detaches prior WASM ArrayBuffer views.
  const envValuesCopy = new Float64Array(valuesByStringId);
  ensureWasmBytecodeAllocated(flatBc, wasmExports);

  const { ids: outIds, signs: outSigns } = resolveArenaOutputs(host.arena, options?.outputStringIds ?? stateStringIds);
  const numOuts = outIds.length;
  const totalRows = steps + 1;

  // Allocate all WASM linear memory buffers BEFORE writing views (memory.grow() can detach older buffers).
  const alloc = wasmExports.atomicChunkAlloc!;
  const envSize = Math.max(host.arena.interner.size + 256, envValuesCopy.length, 4096);
  const envPtr = alloc(envSize * 8);
  const stateIdsPtr = alloc(Math.max(n * 4, 4));
  const derivIdsPtr = alloc(Math.max(n * 4, 4));
  const outIdsPtr = alloc(Math.max(numOuts * 4, 4));
  const trajOutPtr = alloc(Math.max(totalRows * numOuts * 8, 8));
  const scratchBytes = solverKind === 2 ? Math.max(10 * n * 8, 8) : solverKind === 1 ? Math.max(5 * n * 8, 8) : 8;
  const rk4ScratchPtr = alloc(scratchBytes);
  const eventAlloc = allocateWasmEventDesc(alloc, flatBc.zcfDescriptors, DEFAULT_MAX_LOGGED_WASM_EVENTS);

  try {
    new Float64Array(mem.buffer, envPtr, envValuesCopy.length).set(envValuesCopy);
    if (n > 0) {
      new Int32Array(mem.buffer, stateIdsPtr, n).set(stateStringIds);
      new Int32Array(mem.buffer, derivIdsPtr, n).set(derivStringIds);
    }
    if (numOuts > 0) {
      new Int32Array(mem.buffer, outIdsPtr, numOuts).set(outIds);
    }
    populateWasmEventDesc(mem, eventAlloc, flatBc.zcfDescriptors);

    // Execute in-WASM simulation loop
    wasmExports.__setArgumentsLength?.(22);
    wasmExports.sim_runBytecodeSimulationLoop!(
      host.arena.ptr,
      flatBc.bcPtr,
      flatBc.bytecodeLen,
      flatBc.litPtr,
      envPtr,
      stateIdsPtr,
      derivIdsPtr,
      n,
      outIdsPtr,
      numOuts,
      timeId,
      startTime,
      step,
      steps,
      solverKind,
      trajOutPtr,
      rk4ScratchPtr,
      atol,
      rtol,
      0,
      eventAlloc.eventDescPtr,
      0,
    );

    // Extract trajectory
    const t_out = new Array<number>(totalRows);
    const y_out = new Array<Float64Array>(totalRows);
    const trajView = new Float64Array(mem.buffer, trajOutPtr, totalRows * numOuts);

    for (let s = 0; s < totalRows; s++) {
      t_out[s] = startTime + s * step;
      const row = numOuts > 0 ? trajView.slice(s * numOuts, (s + 1) * numOuts) : new Float64Array(0);
      if (outSigns) {
        for (let i = 0; i < numOuts; i++) {
          if (outSigns[i] === -1) row[i] = -row[i]!;
        }
      }
      y_out[s] = row;
    }

    const eventLog = readWasmEventLog(mem, eventAlloc);

    // Update valuesByStringId with final simulation state
    const finalEnv = new Float64Array(mem.buffer, envPtr, valuesByStringId.length);
    if (valuesByStringId.buffer.byteLength > 0) {
      valuesByStringId.set(finalEnv);
    }
    if (
      host.preValuesByStringId &&
      host.preValuesByStringId.buffer.byteLength > 0 &&
      host.preValuesByStringId.length === valuesByStringId.length
    ) {
      host.preValuesByStringId.set(finalEnv);
    }

    return {
      t: t_out,
      y: y_out,
      terminatedEarly: false,
      safetyViolations: [],
      intervalIssues: [],
      ...(eventLog !== undefined ? { eventLog } : {}),
    };
  } finally {
    if (typeof wasmExports.atomicChunkFree === "function") {
      if (eventAlloc.eventDescPtr !== 0) wasmExports.atomicChunkFree(eventAlloc.eventDescPtr);
      if (eventAlloc.outLogPtr !== 0) wasmExports.atomicChunkFree(eventAlloc.outLogPtr);
      wasmExports.atomicChunkFree(envPtr);
      wasmExports.atomicChunkFree(stateIdsPtr);
      wasmExports.atomicChunkFree(derivIdsPtr);
      wasmExports.atomicChunkFree(outIdsPtr);
      wasmExports.atomicChunkFree(trajOutPtr);
      wasmExports.atomicChunkFree(rk4ScratchPtr);
    }
  }
}

export interface WasmSimulationScoreSummary {
  primaryScore: number;
  stlRho0: number;
  stlMinRho: number;
  stlFirstViolationTime: number;
  b2bRmse: number;
  b2bNmse: number;
  b2bMaxRelErr: number;
  b2bMaxAbsErr: number;
  b2bDiscrepancies: number;
  stepRiseTime: number;
  stepSettlingTime: number;
  stepPercentOvershoot: number;
  stepSteadyStateError: number;
  stepPeakValue: number;
  passivityGrowthRatio: number;
  passivitySatisfied: boolean;
  numStepsRecorded: number;
}

export interface WasmSimulationAndScoreResult {
  primaryScore: number;
  summary: WasmSimulationScoreSummary;
  t?: number[] | undefined;
  y?: Float64Array[] | undefined;
}

/**
 * Runs fused bytecode simulation and trajectory scoring (STL RPN, B2B metrics,
 * step-response, and passivity) inside a single WebAssembly call via `sim_runBytecodeAndScore`.
 */
export function runArenaWasmSimulationAndScore(
  host: ArenaBlockCompilerHost,
  steps: number,
  step: number,
  valuesByStringId: Float64Array,
  stateStringIds: number[],
  derivStringIds: number[],
  timeId: number,
  options?: {
    solver?: string | undefined;
    atol?: number | undefined;
    rtol?: number | undefined;
    outputStringIds?: number[] | undefined;
    returnTrajectory?: boolean | undefined;
    stlOps?: Int32Array | undefined;
    stlConsts?: Float64Array | undefined;
    refTime?: Float64Array | number[] | undefined;
    refTraj?: Float64Array | undefined;
    refTrajRows?: number[][] | undefined;
    refOuts?: number | undefined;
    b2bAbsTol?: number | undefined;
    b2bRelTol?: number | undefined;
    stepSigIdx?: number | undefined;
    hasTarget?: boolean | undefined;
    targetVal?: number | undefined;
    settlingBand?: number | undefined;
    energySigIdx?: number | undefined;
    maxEnergyGrowthRatio?: number | undefined;
  },
): WasmSimulationAndScoreResult {
  const wasmExports = (host.arena as unknown as { exports?: WasmArenaExports }).exports;
  if (
    !wasmExports ||
    typeof wasmExports.sim_runBytecodeAndScore !== "function" ||
    typeof wasmExports.atomicChunkAlloc !== "function" ||
    !(wasmExports.memory instanceof WebAssembly.Memory)
  ) {
    throw new Error("WASM sim_runBytecodeAndScore export is unavailable");
  }

  const mem = wasmExports.memory;
  const alloc = wasmExports.atomicChunkAlloc;
  const n = stateStringIds.length;
  const startTime = valuesByStringId[timeId] ?? 0;
  const solverKind = mapSolverNameToWasmKind(options?.solver);
  const atol = options?.atol ?? 1e-7;
  const rtol = options?.rtol ?? 1e-7;

  const flatBc = prepareArenaFlatBytecode(host);
  if (
    !flatBc ||
    !flatBc.wasmSystemEligible ||
    !flatBc.wasmExprEligible ||
    flatBc.wasmEventEligible === false ||
    hasComplexArenaEventCallbacks(host)
  ) {
    throw new Error("WASM fused simulation requires eligible flat bytecode");
  }

  const envValuesCopy = new Float64Array(valuesByStringId);
  ensureWasmBytecodeAllocated(flatBc, wasmExports);

  const { ids: outIds, signs: outSigns } = resolveArenaOutputs(host.arena, options?.outputStringIds ?? stateStringIds);
  const numOuts = outIds.length;
  const totalRows = steps + 1;
  const returnTrajectory = options?.returnTrajectory ?? false;

  const stlOps = options?.stlOps;
  const stlConsts = options?.stlConsts;
  const hasStl = Boolean(stlOps && stlOps.length > 0);

  const refTimeInput = options?.refTime;
  const refSteps = refTimeInput?.length ?? 0;
  let refOuts = options?.refOuts ?? 0;
  let flatRefTraj: Float64Array | undefined = options?.refTraj;
  if (!flatRefTraj && options?.refTrajRows && options.refTrajRows.length > 0) {
    const rows = options.refTrajRows;
    refOuts = refOuts > 0 ? refOuts : (rows[0]?.length ?? 0);
    flatRefTraj = new Float64Array(refSteps * refOuts);
    for (let r = 0; r < refSteps; r++) {
      const row = rows[r];
      if (!row) continue;
      for (let c = 0; c < refOuts; c++) {
        flatRefTraj[r * refOuts + c] = row[c] ?? 0;
      }
    }
  } else if (flatRefTraj && refOuts <= 0 && refSteps > 0) {
    refOuts = Math.floor(flatRefTraj.length / refSteps);
  }
  const hasB2b = Boolean(refTimeInput && flatRefTraj && refSteps > 0 && refOuts > 0);

  const allocPtrs: number[] = [];
  const trackAlloc = (bytes: number): number => {
    const ptr = alloc(Math.max(bytes, 8));
    if (ptr !== 0) allocPtrs.push(ptr);
    return ptr;
  };

  try {
    const envSize = Math.max(host.arena.interner.size + 256, envValuesCopy.length, 4096);
    const envPtr = trackAlloc(envSize * 8);
    const stateIdsPtr = trackAlloc(n * 4);
    const derivIdsPtr = trackAlloc(n * 4);
    const outIdsPtr = trackAlloc(numOuts * 4);
    const scratchBytes = solverKind === 2 ? 10 * n * 8 : solverKind === 1 ? 5 * n * 8 : 8;
    const scratchPtr = trackAlloc(scratchBytes);
    const summaryOutPtr = trackAlloc(16 * 8);

    const trajOutPtr = returnTrajectory && numOuts > 0 ? trackAlloc(totalRows * numOuts * 8) : 0;
    const timeOutPtr = returnTrajectory ? trackAlloc(totalRows * 8) : 0;

    const stlOpsPtr = hasStl ? trackAlloc(stlOps!.byteLength) : 0;
    const stlConstsPtr = hasStl ? trackAlloc(stlConsts ? stlConsts.byteLength : 8) : 0;

    const refTimePtr = hasB2b ? trackAlloc(refSteps * 8) : 0;
    const refTrajPtr = hasB2b ? trackAlloc(refSteps * refOuts * 8) : 0;
    const eventAlloc = allocateWasmEventDesc(alloc, flatBc.zcfDescriptors, 0, trackAlloc);

    // Populate all allocated buffers after all atomicChunkAlloc calls complete
    new Float64Array(mem.buffer, envPtr, envValuesCopy.length).set(envValuesCopy);
    if (n > 0) {
      new Int32Array(mem.buffer, stateIdsPtr, n).set(stateStringIds);
      new Int32Array(mem.buffer, derivIdsPtr, n).set(derivStringIds);
    }
    if (numOuts > 0) {
      new Int32Array(mem.buffer, outIdsPtr, numOuts).set(outIds);
    }
    if (hasStl && stlOpsPtr !== 0) {
      new Int32Array(mem.buffer, stlOpsPtr, stlOps!.length).set(stlOps!);
      if (stlConsts && stlConsts.length > 0 && stlConstsPtr !== 0) {
        new Float64Array(mem.buffer, stlConstsPtr, stlConsts.length).set(stlConsts);
      }
    }
    if (hasB2b && refTimePtr !== 0 && refTrajPtr !== 0) {
      new Float64Array(mem.buffer, refTimePtr, refSteps).set(refTimeInput!);
      new Float64Array(mem.buffer, refTrajPtr, refSteps * refOuts).set(flatRefTraj!.subarray(0, refSteps * refOuts));
    }
    populateWasmEventDesc(mem, eventAlloc, flatBc.zcfDescriptors);

    wasmExports.__setArgumentsLength?.(39);
    const primaryScore = wasmExports.sim_runBytecodeAndScore(
      host.arena.ptr,
      flatBc.bcPtr,
      flatBc.bytecodeLen,
      flatBc.litPtr,
      envPtr,
      stateIdsPtr,
      derivIdsPtr,
      n,
      outIdsPtr,
      numOuts,
      timeId,
      startTime,
      step,
      steps,
      solverKind,
      trajOutPtr,
      timeOutPtr,
      scratchPtr,
      atol,
      rtol,
      0, // sysTablePtr (inline BC_OP_SOLVE_SYSTEM is used)
      eventAlloc.eventDescPtr, // eventDescPtr
      0, // eventDetectorPtr
      stlOpsPtr,
      hasStl ? stlOps!.length : 0,
      stlConstsPtr,
      refTimePtr,
      refTrajPtr,
      hasB2b ? refSteps : 0,
      hasB2b ? refOuts : 0,
      options?.b2bAbsTol ?? 1e-4,
      options?.b2bRelTol ?? 1e-3,
      options?.stepSigIdx ?? -1,
      options?.hasTarget ? 1 : 0,
      options?.targetVal ?? 0.0,
      options?.settlingBand ?? 0.02,
      options?.energySigIdx ?? -2,
      options?.maxEnergyGrowthRatio ?? 1.05,
      summaryOutPtr,
    );

    const summaryView = new Float64Array(mem.buffer, summaryOutPtr, 16);
    const summary: WasmSimulationScoreSummary = {
      primaryScore,
      stlRho0: summaryView[0]!,
      stlMinRho: summaryView[1]!,
      stlFirstViolationTime: summaryView[2]!,
      b2bRmse: summaryView[3]!,
      b2bNmse: summaryView[4]!,
      b2bMaxRelErr: summaryView[5]!,
      b2bMaxAbsErr: summaryView[6]!,
      b2bDiscrepancies: summaryView[7]!,
      stepRiseTime: summaryView[8]!,
      stepSettlingTime: summaryView[9]!,
      stepPercentOvershoot: summaryView[10]!,
      stepSteadyStateError: summaryView[11]!,
      stepPeakValue: summaryView[12]!,
      passivityGrowthRatio: summaryView[13]!,
      passivitySatisfied: summaryView[14]! !== 0,
      numStepsRecorded: summaryView[15]!,
    };

    let t_out: number[] | undefined;
    let y_out: Float64Array[] | undefined;
    if (returnTrajectory) {
      t_out = new Array<number>(totalRows);
      y_out = new Array<Float64Array>(totalRows);
      const timeView = new Float64Array(mem.buffer, timeOutPtr, totalRows);
      const trajView = numOuts > 0 ? new Float64Array(mem.buffer, trajOutPtr, totalRows * numOuts) : null;
      for (let s = 0; s < totalRows; s++) {
        t_out[s] = timeView[s]!;
        const row = trajView ? trajView.slice(s * numOuts, (s + 1) * numOuts) : new Float64Array(0);
        if (outSigns && trajView) {
          for (let i = 0; i < numOuts; i++) {
            if (outSigns[i] === -1) row[i] = -row[i]!;
          }
        }
        y_out[s] = row;
      }
    }

    const finalEnv = new Float64Array(mem.buffer, envPtr, valuesByStringId.length);
    if (valuesByStringId.buffer.byteLength > 0) {
      valuesByStringId.set(finalEnv);
    }
    if (
      host.preValuesByStringId &&
      host.preValuesByStringId.buffer.byteLength > 0 &&
      host.preValuesByStringId.length === valuesByStringId.length
    ) {
      host.preValuesByStringId.set(finalEnv);
    }

    return {
      primaryScore,
      summary,
      t: t_out,
      y: y_out,
    };
  } finally {
    if (typeof wasmExports.atomicChunkFree === "function") {
      for (let i = allocPtrs.length - 1; i >= 0; i--) {
        wasmExports.atomicChunkFree(allocPtrs[i]!);
      }
    }
  }
}
