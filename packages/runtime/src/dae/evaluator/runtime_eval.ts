// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Zero-garbage runtime evaluator for numerical simulation loops over `DAEBuilder` arenas.
 */

import { evaluateMslCFunction, isMslCFunction } from "../../util/msl_ffi.js";
import { getArenaRuntimeState } from "../arena_runtime_state.js";
import { defaultUnboxedExternalFunctions } from "../polyglot_inliner.js";
import { BinOp, type DAEBuilder, ExprKind, StmtKind, UnaryOp, VarType } from "../wasm_dae.js";
import { evaluateArenaFunctionCall, executeArenaFunction } from "../wasm_statement_executor.js";
import { resolveScopedConstantArg } from "../wasm_statement_executor/ceval_function_call.js";
import {
  evalTable1DValue,
  evalTimeTableNextEvent,
  evalTimeTableTmax,
  evalTimeTableTmin,
  evalTimeTableValue,
  getOrCreateCachedTable,
} from "../wasm_table.js";
import { collectArgIds, inspectTimeTableArg, readNumericLookup } from "./dual.js";
import { type ArenaObjectValue, type ArenaValue, getSequenceElements, isArenaObject } from "./value_types.js";

interface ArenaStructureMap {
  varCount: number;
  arrayShapes: Map<string, number[]>;
  recordFields: Map<string, string[]>;
}

const arenaStructureCache = new WeakMap<DAEBuilder, ArenaStructureMap>();
const fnArenaScalarOnlyCache = new WeakMap<DAEBuilder, boolean>();
const initPreVarIdsMap = new WeakMap<DAEBuilder, Set<number>>();
const lastComplexCallOutputMap = new WeakMap<DAEBuilder, unknown>();

interface DynamicSubNameInfo {
  base: string;
  parts: { isConst: boolean; num: number; id: number }[];
}
const dynamicSubNameCache = new WeakMap<DAEBuilder, Map<number, DynamicSubNameInfo | false>>();
const dynamicSubFastFlags = new WeakMap<DAEBuilder, Uint8Array>();

type CompiledRuntimeExprFn = (v: Float64Array, p?: Float64Array) => number;
type BoundCompiledRuntimeFn = (
  a: DAEBuilder,
  v: Float64Array,
  p: Float64Array | undefined,
  fb: typeof readDynamicSubscriptNameFallback,
  sub: typeof evaluateArenaRuntime,
) => number;

const runtimeExprHitCount = new WeakMap<DAEBuilder, Map<number, number>>();
const runtimeCompiledExprCache = new WeakMap<DAEBuilder, Map<number, CompiledRuntimeExprFn | null>>();
const runtimeAliasSlotCache = new WeakMap<DAEBuilder, Map<number, { nameId: number; negated: boolean }>>();

interface RuntimeCallSiteMeta {
  fnArena: DAEBuilder;
  rootArena: DAEBuilder;
  argIds: number[];
  scalarFast: boolean;
  pureEligible: boolean;
  parentLookup: (calledId: number, calledArgs: number[]) => number | null;
}
const callSiteMetaCache = new WeakMap<DAEBuilder, Map<number, RuntimeCallSiteMeta>>();
const parentLookupCache = new WeakMap<DAEBuilder, (calledId: number, calledArgs: number[]) => number | null>();
const scalarFnPureCache = new WeakMap<DAEBuilder, Map<string, { res: number; outputs: unknown[] | undefined }>>();

function resolveRuntimeVarSlot(arena: DAEBuilder, vIdx: number): { nameId: number; negated: boolean } {
  let cache = runtimeAliasSlotCache.get(arena);
  if (!cache) {
    cache = new Map();
    runtimeAliasSlotCache.set(arena, cache);
  }
  const hit = cache.get(vIdx);
  if (hit !== undefined) return hit;

  let nameId = arena.getVarNameId(vIdx);
  let negated = false;
  if (arena.isVarRemoved(vIdx)) {
    const arenaAlias = arena as unknown as {
      getAlias?: (v: number) => number;
      isAliasNegated?: (v: number) => boolean;
    };
    if (typeof arenaAlias.getAlias === "function") {
      let curIdx = vIdx;
      let target = arenaAlias.getAlias(curIdx);
      if (typeof arenaAlias.isAliasNegated === "function" && arenaAlias.isAliasNegated(curIdx)) {
        negated = !negated;
      }
      for (let hop = 0; target && hop < 64; hop++) {
        const tv = arena.lookupVariable(target);
        if (tv < 0) break;
        nameId = target;
        if (!arena.isVarRemoved(tv)) break;
        const next = arenaAlias.getAlias(tv);
        if (!next || next === target) break;
        if (typeof arenaAlias.isAliasNegated === "function" && arenaAlias.isAliasNegated(tv)) {
          negated = !negated;
        }
        target = next;
      }
    }
  }
  const resolved = { nameId, negated };
  cache.set(vIdx, resolved);
  return resolved;
}

function readResolvedVarNumber(arena: DAEBuilder, vIdx: number, valuesByStringId: Float64Array): number {
  const { nameId, negated } = resolveRuntimeVarSlot(arena, vIdx);
  const raw = valuesByStringId[nameId] ?? 0;
  return negated ? -raw : raw;
}

function tryCompileRuntimeExpr(arena: DAEBuilder, rootId: number): CompiledRuntimeExprFn | null {
  const rootKind = arena.getExprKind(rootId);
  if (
    rootKind === ExprKind.RealLiteral ||
    rootKind === ExprKind.IntLiteral ||
    rootKind === ExprKind.BoolLiteral ||
    rootKind === ExprKind.EnumLiteral ||
    rootKind === ExprKind.StringLiteral ||
    rootKind === ExprKind.Name
  ) {
    return null;
  }

  let nodes = 0;
  let tmpIdx = 0;
  const temps: string[] = ["_t = 0"];
  const allocTmp = (): string => {
    const nm = `_s${tmpIdx++}`;
    temps.push(`${nm} = 0`);
    return nm;
  };

  const emit = (eid: number, depth: number): string | null => {
    if (eid < 0) return "0";
    nodes++;
    if (depth > 28 || nodes > 380) {
      return depth > 0 ? `sub(a,${eid},v,p)` : null;
    }
    const k = arena.getExprKind(eid);
    switch (k) {
      case ExprKind.RealLiteral: {
        const val = arena.getExprRealValue(eid);
        if (Number.isNaN(val)) return "NaN";
        if (val === Infinity) return "Infinity";
        if (val === -Infinity) return "(-Infinity)";
        if (Object.is(val, -0)) return "(-0)";
        return `(${val})`;
      }
      case ExprKind.IntLiteral:
      case ExprKind.BoolLiteral:
      case ExprKind.EnumLiteral:
        return `(${arena.getExprData1(eid)})`;
      case ExprKind.StringLiteral:
        return "0";
      case ExprKind.Name: {
        const nid = arena.getExprData1(eid);
        const vIdx = arena.lookupVariable(nid);
        if (vIdx >= 0 && arena.isVarRemoved(vIdx)) {
          const slot = resolveRuntimeVarSlot(arena, vIdx);
          if (slot.nameId !== nid) {
            const expr = `((_t = v[${slot.nameId}]) !== undefined ? _t : 0)`;
            return slot.negated ? `(-${expr})` : expr;
          }
        }
        const raw = arena.interner.resolve(nid);
        if (raw && raw.endsWith("]") && arena.getVarIdxByName(raw) < 0) {
          return `((_t = v[${nid}]) !== undefined && _t !== 0 ? _t : fb(a,${nid},v))`;
        }
        return `((_t = v[${nid}]) !== undefined ? _t : 0)`;
      }
      case ExprKind.Der: {
        const argId = arena.getExprData1(eid);
        if (argId >= 0 && arena.getExprKind(argId) === ExprKind.Name) {
          const innerName = arena.interner.resolve(arena.getExprData1(argId));
          if (innerName) {
            const derId = arena.interner.intern(`der(${innerName})`);
            return `((_t = v[${derId}]) !== undefined ? _t : 0)`;
          }
          return "0";
        }
        return depth > 0 ? `sub(a,${eid},v,p)` : null;
      }
      case ExprKind.Negate: {
        const inner = emit(arena.getExprLeft(eid), depth + 1);
        return inner !== null ? `(-(${inner}))` : null;
      }
      case ExprKind.Unary: {
        const op = arena.getExprData1(eid) as UnaryOp;
        const inner = emit(arena.getExprLeft(eid), depth + 1);
        if (inner === null) return null;
        if (op === UnaryOp.Negate) return `(-(${inner}))`;
        if (op === UnaryOp.Not) return `((${inner}) === 0 ? 1 : 0)`;
        return `(${inner})`;
      }
      case ExprKind.Binary: {
        const op = arena.getExprData1(eid) as BinOp;
        const l = emit(arena.getExprLeft(eid), depth + 1);
        const r = emit(arena.getExprRight(eid), depth + 1);
        if (l === null || r === null) return null;
        switch (op) {
          case BinOp.Add:
          case BinOp.ElemAdd:
            return `((${l}) + (${r}))`;
          case BinOp.Sub:
          case BinOp.ElemSub:
            return `((${l}) - (${r}))`;
          case BinOp.Mul:
          case BinOp.ElemMul:
            return `((${l}) * (${r}))`;
          case BinOp.Div:
          case BinOp.ElemDiv:
            return `((${l}) / (${r}))`;
          case BinOp.Pow:
          case BinOp.ElemPow:
            return `Math.pow(${l},${r})`;
          case BinOp.Lt:
            return `((${l}) < (${r}) ? 1 : 0)`;
          case BinOp.Lte:
            return `((${l}) <= (${r}) ? 1 : 0)`;
          case BinOp.Gt:
            return `((${l}) > (${r}) ? 1 : 0)`;
          case BinOp.Gte:
            return `((${l}) >= (${r}) ? 1 : 0)`;
          case BinOp.Eq:
            return `((${l}) === (${r}) ? 1 : 0)`;
          case BinOp.Neq:
            return `((${l}) !== (${r}) ? 1 : 0)`;
          case BinOp.And:
            return `(((${l}) !== 0 && (${r}) !== 0) ? 1 : 0)`;
          case BinOp.Or:
            return `(((${l}) !== 0 || (${r}) !== 0) ? 1 : 0)`;
          default:
            return "0";
        }
      }
      case ExprKind.IfElse: {
        const c = emit(arena.getExprData1(eid), depth + 1);
        const t = emit(arena.getExprLeft(eid), depth + 1);
        const f = emit(arena.getExprRight(eid), depth + 1);
        if (c === null || t === null || f === null) return null;
        return `((${c}) !== 0 ? (${t}) : (${f}))`;
      }
      case ExprKind.Call: {
        const funcNameId = arena.getExprData1(eid);
        const rawFuncName = arena.interner.resolve(funcNameId) ?? "";
        const funcName = rawFuncName.replace(/^(Modelica\.)?Math\./, "");
        if (
          defaultUnboxedExternalFunctions.getId(rawFuncName) >= 0 ||
          defaultUnboxedExternalFunctions.getId(funcName) >= 0
        ) {
          return depth > 0 ? `sub(a,${eid},v,p)` : null;
        }
        const argc = arena.getExprRight(eid);
        const firstArg = arena.getExprLeft(eid);
        if (
          funcName === "noEvent" ||
          funcName === "/*Real*/" ||
          funcName === "/*Integer*/" ||
          funcName === "/*Boolean*/"
        ) {
          return argc > 0 ? emit(firstArg, depth + 1) : "0";
        }
        if (funcName === "smooth") {
          return argc > 1 ? emit(arena.getExprLeft(eid + 1), depth + 1) : argc > 0 ? emit(firstArg, depth + 1) : "0";
        }
        if (funcName === "semiLinear" && argc >= 3) {
          const a0 = emit(firstArg, depth + 1);
          const a1 = emit(arena.getExprLeft(eid + 1), depth + 1);
          const a2 = emit(arena.getExprLeft(eid + 2), depth + 1);
          if (a0 === null || a1 === null || a2 === null) return null;
          const sx = allocTmp();
          return `((${sx} = (${a0})) >= 0 ? (${a1}) * ${sx} : (${a2}) * ${sx})`;
        }
        if (argc === 1) {
          let jsOp: string | null = null;
          switch (funcName) {
            case "sin":
              jsOp = "Math.sin";
              break;
            case "cos":
              jsOp = "Math.cos";
              break;
            case "tan":
              jsOp = "Math.tan";
              break;
            case "asin":
              jsOp = "Math.asin";
              break;
            case "acos":
              jsOp = "Math.acos";
              break;
            case "atan":
              jsOp = "Math.atan";
              break;
            case "sinh":
              jsOp = "Math.sinh";
              break;
            case "cosh":
              jsOp = "Math.cosh";
              break;
            case "tanh":
              jsOp = "Math.tanh";
              break;
            case "exp":
              jsOp = "Math.exp";
              break;
            case "log":
              jsOp = "Math.log";
              break;
            case "log10":
              jsOp = "Math.log10";
              break;
            case "sqrt":
              jsOp = "Math.sqrt";
              break;
            case "abs":
              jsOp = "Math.abs";
              break;
            case "sign":
              jsOp = "Math.sign";
              break;
            case "ceil":
              jsOp = "Math.ceil";
              break;
            case "floor":
            case "integer":
              jsOp = "Math.floor";
              break;
            case "round":
              jsOp = "Math.round";
              break;
            case "Real":
            case "Integer":
            case "Boolean":
            case "max":
            case "min":
              return emit(firstArg, depth + 1);
          }
          if (jsOp !== null) {
            const a0 = emit(firstArg, depth + 1);
            return a0 !== null ? `${jsOp}(${a0})` : null;
          }
        } else if (argc === 2) {
          let twoOp: string | null = null;
          if (funcName === "atan2") twoOp = "Math.atan2";
          else if (funcName === "max" || funcName === "$OMC$PositiveMax") twoOp = "Math.max";
          else if (funcName === "min") twoOp = "Math.min";
          else if (funcName === "pow") twoOp = "Math.pow";
          if (twoOp !== null) {
            const a0 = emit(firstArg, depth + 1);
            const a1 = emit(arena.getExprLeft(eid + 1), depth + 1);
            return a0 !== null && a1 !== null ? `${twoOp}(${a0},${a1})` : null;
          }
          if (funcName === "mod" || funcName === "rem" || funcName === "div") {
            const a0 = emit(firstArg, depth + 1);
            const a1 = emit(arena.getExprLeft(eid + 1), depth + 1);
            if (a0 === null || a1 === null) return null;
            const s0 = allocTmp();
            const s1 = allocTmp();
            if (funcName === "mod")
              return `((${s0} = (${a0})), (${s1} = (${a1})) !== 0 ? ${s0} - Math.floor(${s0} / ${s1}) * ${s1} : 0)`;
            if (funcName === "rem")
              return `((${s0} = (${a0})), (${s1} = (${a1})) !== 0 ? ${s0} - Math.trunc(${s0} / ${s1}) * ${s1} : 0)`;
            return `((${s0} = (${a0})), (${s1} = (${a1})) !== 0 ? Math.trunc(${s0} / ${s1}) : 0)`;
          }
        }
        return depth > 0 ? `sub(a,${eid},v,p)` : null;
      }
      default:
        return depth > 0 ? `sub(a,${eid},v,p)` : null;
    }
  };

  const body = emit(rootId, 0);
  if (body === null) return null;
  try {
    // eslint-disable-next-line @typescript-eslint/no-implied-eval
    const rawFn = new Function(
      "a",
      "v",
      "p",
      "fb",
      "sub",
      `let ${temps.join(",")}; return ${body};`,
    ) as BoundCompiledRuntimeFn;
    return (v: Float64Array, p?: Float64Array) =>
      rawFn(arena, v, p, readDynamicSubscriptNameFallback, evaluateArenaRuntime);
  } catch {
    return null;
  }
}

function readDynamicSubscriptNameFallback(arena: DAEBuilder, nameId: number, valuesByStringId: Float64Array): number {
  let flags = dynamicSubFastFlags.get(arena);
  if (!flags || nameId >= flags.length) {
    const nextSize = Math.max(arena.interner.size + 256, nameId + 64, 4096);
    const next = new Uint8Array(nextSize);
    if (flags) next.set(flags);
    flags = next;
    dynamicSubFastFlags.set(arena, flags);
  }
  if (flags[nameId] === 1) {
    return nameId < valuesByStringId.length ? (valuesByStringId[nameId] ?? 0) : 0;
  }
  let cache = dynamicSubNameCache.get(arena);
  if (!cache) {
    cache = new Map();
    dynamicSubNameCache.set(arena, cache);
  }
  let info = cache.get(nameId);
  if (info === undefined) {
    info = false;
    const raw = arena.interner.resolve(nameId);
    if (raw && raw.endsWith("]") && arena.getVarIdxByName(raw) < 0) {
      const lb = raw.lastIndexOf("[");
      if (lb > 0) {
        const base = raw.slice(0, lb);
        const inside = raw.slice(lb + 1, -1).split(",");
        if (inside.length > 0 && inside.every((s) => s.trim().length > 0)) {
          info = {
            base,
            parts: inside.map((seg) => {
              const t = seg.trim();
              if (/^-?\d+$/.test(t)) {
                return { isConst: true, num: Number.parseInt(t, 10), id: -1 };
              }
              return { isConst: false, num: 0, id: arena.interner.intern(t) };
            }),
          };
        }
      }
    }
    cache.set(nameId, info);
  }
  if (!info) {
    flags[nameId] = 1;
    return nameId < valuesByStringId.length ? (valuesByStringId[nameId] ?? 0) : 0;
  }
  flags[nameId] = 2;
  const idxVals: string[] = [];
  for (const p of info.parts) {
    idxVals.push(String(p.isConst ? p.num : Math.round(valuesByStringId[p.id] ?? 0)));
  }
  const resolvedId = arena.interner.intern(`${info.base}[${idxVals.join(",")}]`);
  return resolvedId < valuesByStringId.length ? (valuesByStringId[resolvedId] ?? 0) : 0;
}

/** Register the set of `pre(...)` interned IDs active during the current initialization solve. */
export function setInitPreVarIds(arena: DAEBuilder, preVarIds: Set<number> | null): void {
  if (preVarIds && preVarIds.size > 0) {
    initPreVarIdsMap.set(arena, preVarIds);
  } else {
    initPreVarIdsMap.delete(arena);
  }
}

function evalPreExprRuntime(
  arena: DAEBuilder,
  argId: number,
  valuesByStringId: Float64Array,
  preValuesByStringId?: Float64Array,
): number {
  if (!preValuesByStringId && getArenaRuntimeState(arena).isInitialPhase) {
    const preSet = initPreVarIdsMap.get(arena);
    if (preSet) {
      let innerName: string | null = null;
      if (arena.getExprKind(argId) === ExprKind.Name) {
        innerName = arena.interner.resolve(arena.getExprData1(argId)) ?? null;
      } else if (arena.getExprKind(argId) === ExprKind.Subscript) {
        innerName = resolveSubscriptNameRuntime(arena, argId, valuesByStringId, preValuesByStringId);
      }
      if (innerName) {
        const preId = arena.interner.intern(`pre(${innerName})`);
        if (preSet.has(preId) && preId < valuesByStringId.length) {
          return valuesByStringId[preId] ?? 0;
        }
      }
    }
  }
  const snapshotEnv = preValuesByStringId ?? valuesByStringId;
  return evaluateArenaRuntime(arena, argId, snapshotEnv, snapshotEnv);
}

function getArenaStructureMap(arena: DAEBuilder): ArenaStructureMap {
  const cached = arenaStructureCache.get(arena);
  if (cached && cached.varCount === arena.varCount) return cached;

  const arrayShapes = new Map<string, number[]>();
  const fieldSets = new Map<string, Set<string>>();

  const addRecordParent = (fullName: string): void => {
    let cur = fullName;
    while (true) {
      const dot = cur.lastIndexOf(".");
      if (dot <= 0) break;
      const parent = cur.slice(0, dot);
      const field = cur.slice(dot + 1);
      if (!parent || !field) break;
      let set = fieldSets.get(parent);
      if (!set) {
        set = new Set<string>();
        fieldSets.set(parent, set);
      }
      set.add(field);
      cur = parent;
    }
  };

  for (let i = 0; i < arena.varCount; i++) {
    if (arena.isVarRemoved(i)) continue;
    const name = arena.getVarName(i);
    const shape = arena.getVarShape(i);
    if (shape && shape.length > 0) {
      arrayShapes.set(name, shape);
      addRecordParent(name);
      continue;
    }
    if (name.endsWith("]")) {
      const lb = name.lastIndexOf("[");
      if (lb > 0) {
        const inside = name.slice(lb + 1, -1);
        const parts = inside ? inside.split(",") : [];
        if (parts.length > 0) {
          const idxs: number[] = [];
          let valid = true;
          for (const p of parts) {
            const t = p.trim();
            if (!/^\d+$/.test(t)) {
              valid = false;
              break;
            }
            const n = Number.parseInt(t, 10);
            if (n <= 0) {
              valid = false;
              break;
            }
            idxs.push(n);
          }
          if (valid) {
            const base = name.slice(0, lb);
            const cur = arrayShapes.get(base);
            if (!cur) {
              arrayShapes.set(base, idxs);
            } else if (cur.length === idxs.length) {
              for (let k = 0; k < idxs.length; k++) {
                if (idxs[k]! > cur[k]!) cur[k] = idxs[k]!;
              }
            }
            addRecordParent(base);
            continue;
          }
        }
      }
    }
    addRecordParent(name);
  }

  const recordFields = new Map<string, string[]>();
  for (const [k, set] of fieldSets.entries()) {
    recordFields.set(k, Array.from(set));
  }

  const struct = { varCount: arena.varCount, arrayShapes, recordFields };
  arenaStructureCache.set(arena, struct);
  return struct;
}

function readScalarizedArray(
  arena: DAEBuilder,
  baseName: string,
  shape: number[],
  valuesByStringId: Float64Array,
  dimIdx = 0,
  prefixIndices: number[] = [],
): ArenaValue[] {
  const dim = shape[dimIdx] ?? 0;
  const out: ArenaValue[] = [];
  if (dim <= 0) return out;
  for (let k = 1; k <= dim; k++) {
    const nextIdx = [...prefixIndices, k];
    if (dimIdx + 1 >= shape.length) {
      const elemName = `${baseName}[${nextIdx.join(",")}]`;
      const vIdx = arena.getVarIdxByName(elemName);
      if (vIdx >= 0) {
        const val = readResolvedVarNumber(arena, vIdx, valuesByStringId);
        out.push(arena.getVarType(vIdx) === VarType.Boolean ? val !== 0 : val);
      } else {
        const elemId = arena.interner.intern(elemName);
        out.push(valuesByStringId[elemId] ?? 0);
      }
    } else {
      out.push(readScalarizedArray(arena, baseName, shape, valuesByStringId, dimIdx + 1, nextIdx));
    }
  }
  return out;
}

function readScalarizedRecord(
  arena: DAEBuilder,
  prefix: string,
  fields: string[],
  struct: ArenaStructureMap,
  valuesByStringId: Float64Array,
  depth = 0,
): ArenaObjectValue {
  const map = new Map<string, ArenaValue>();
  if (depth > 8) return { __kind: "object", fields: map };
  for (const f of fields) {
    const childName = `${prefix}.${f}`;
    const vIdx = arena.getVarIdxByName(childName);
    const vShape = vIdx >= 0 ? arena.getVarShape(vIdx) : undefined;
    if (vIdx >= 0 && (!vShape || vShape.length === 0)) {
      const val = readResolvedVarNumber(arena, vIdx, valuesByStringId);
      map.set(f, arena.getVarType(vIdx) === VarType.Boolean ? val !== 0 : val);
    } else if ((vShape && vShape.length > 0) || struct.arrayShapes.has(childName)) {
      const shape = vShape && vShape.length > 0 ? vShape : struct.arrayShapes.get(childName)!;
      map.set(f, readScalarizedArray(arena, childName, shape, valuesByStringId));
    } else if (struct.recordFields.has(childName)) {
      map.set(
        f,
        readScalarizedRecord(
          arena,
          childName,
          struct.recordFields.get(childName)!,
          struct,
          valuesByStringId,
          depth + 1,
        ),
      );
    }
  }
  return { __kind: "object", fields: map };
}

/** Convert an `ArenaValue` (scalar, boolean, nested array, or record object) to a numeric scalar. */
export function arenaValueToScalar(val: unknown): number {
  if (typeof val === "number") return Number.isFinite(val) ? val : 0;
  if (typeof val === "boolean") return val ? 1 : 0;
  if (Array.isArray(val)) return val.length > 0 ? arenaValueToScalar(val[0]) : 0;
  if (val && typeof val === "object" && isArenaObject(val as ArenaValue)) {
    for (const fv of (val as ArenaObjectValue).fields.values()) {
      return arenaValueToScalar(fv);
    }
  }
  return 0;
}

function isFunctionArenaScalarOnly(
  rootArena: DAEBuilder,
  fnArena: DAEBuilder,
  visiting = new Set<DAEBuilder>(),
): boolean {
  const cached = fnArenaScalarOnlyCache.get(fnArena);
  if (cached !== undefined) return cached;
  if (fnArena.externalDecl) {
    fnArenaScalarOnlyCache.set(fnArena, false);
    return false;
  }
  if (visiting.has(fnArena)) return true;
  visiting.add(fnArena);

  const check = (): boolean => {
    let outCount = 0;
    for (let i = 0; i < fnArena.varCount; i++) {
      if (fnArena.isVarRemoved(i)) continue;
      if (fnArena.getVarCausality(i) === 2 /* Output */) outCount++;
      const shape = fnArena.getVarShape(i);
      const shapeExprs = fnArena.getVarShapeExprs(i);
      if (
        (shape && shape.length > 0) ||
        (shapeExprs && shapeExprs.length > 0) ||
        fnArena.getVarName(i).includes("[") ||
        Boolean(fnArena.getVarCustomType(i))
      ) {
        return false;
      }
    }
    if (outCount > 1) return false;

    for (let s = 0; s < fnArena.stmtCount; s++) {
      if (fnArena.getStmtKind(s) === StmtKind.ComplexAssignment) {
        return false;
      }
    }

    const searchRoot = rootArena.parentDae ?? rootArena;
    for (let eid = 0; eid < fnArena.exprCount; eid++) {
      const k = fnArena.getExprKind(eid);
      if (
        k === ExprKind.Object ||
        k === ExprKind.PartialFunc ||
        k === ExprKind.ArrayCtor ||
        k === ExprKind.StringLiteral ||
        k === ExprKind.Range
      ) {
        return false;
      }
      if (k === ExprKind.Call) {
        const calleeId = fnArena.getExprData1(eid);
        const rawCallee = fnArena.interner.resolve(calleeId) ?? "";
        const cleanCallee = rawCallee.replace(/^\.+/, "");
        const shortCallee = cleanCallee.includes(".")
          ? cleanCallee.slice(cleanCallee.lastIndexOf(".") + 1)
          : cleanCallee;
        const calleeArena =
          fnArena.functions?.get(calleeId) ??
          fnArena.getFunction?.(calleeId) ??
          fnArena.getFunction?.(rawCallee) ??
          fnArena.getFunction?.(cleanCallee) ??
          rootArena.getFunction?.(rawCallee) ??
          rootArena.getFunction?.(cleanCallee) ??
          searchRoot.getFunction?.(rawCallee) ??
          searchRoot.getFunction?.(cleanCallee) ??
          rootArena.getFunction?.(shortCallee) ??
          searchRoot.getFunction?.(shortCallee);
        if (calleeArena && !isFunctionArenaScalarOnly(rootArena, calleeArena, visiting)) {
          return false;
        }
      }
    }
    return true;
  };

  const res = check();
  visiting.delete(fnArena);
  fnArenaScalarOnlyCache.set(fnArena, res);
  return res;
}

/** Check whether a user function arena and call arguments are strictly scalar-only. */
export function canUseScalarFastPath(arena: DAEBuilder, fnArena: DAEBuilder, argIds: number[]): boolean {
  if (!isFunctionArenaScalarOnly(arena, fnArena)) return false;

  const struct = getArenaStructureMap(arena);
  for (const id of argIds) {
    if (id < 0) continue;
    const k = arena.getExprKind(id);
    if (
      k === ExprKind.ArrayCtor ||
      k === ExprKind.Object ||
      k === ExprKind.Colon ||
      k === ExprKind.Range ||
      k === ExprKind.Tuple ||
      k === ExprKind.StringLiteral ||
      k === ExprKind.PartialFunc
    ) {
      return false;
    }
    if (k === ExprKind.Name) {
      const nm = arena.interner.resolve(arena.getExprData1(id));
      if (nm && arena.getVarIdxByName(nm) === -1 && (struct.arrayShapes.has(nm) || struct.recordFields.has(nm))) {
        return false;
      }
    } else if (k === ExprKind.Subscript) {
      const subCount = arena.getExprRight(id);
      const firstSub = arena.getExprLeft(id);
      for (let s = 0; s < subCount; s++) {
        const slotIdx = id + s;
        const sExpr =
          s === 0
            ? firstSub
            : slotIdx < arena.exprCount && arena.getExprKind(slotIdx) === ExprKind.Tuple
              ? arena.getExprLeft(slotIdx)
              : firstSub + s;
        const sk = sExpr >= 0 ? arena.getExprKind(sExpr) : -1;
        if (sk === ExprKind.Colon || sk === ExprKind.Range) return false;
      }
    }
  }
  return true;
}

function resolveArrayCtorSubscriptExprId(
  arena: DAEBuilder,
  exprId: number,
  evalScalar: (id: number) => number,
): number {
  let rootBaseId = arena.getExprData1(exprId);
  const subExprChain: number[] = [exprId];
  while (rootBaseId >= 0 && arena.getExprKind(rootBaseId) === ExprKind.Subscript) {
    subExprChain.unshift(rootBaseId);
    rootBaseId = arena.getExprData1(rootBaseId);
  }
  if (rootBaseId < 0 || arena.getExprKind(rootBaseId) !== ExprKind.ArrayCtor) {
    return -1;
  }
  let curId = rootBaseId;
  for (const subNodeId of subExprChain) {
    const firstSub = arena.getExprLeft(subNodeId);
    const rawCount = arena.getExprRight(subNodeId);
    const subCount =
      rawCount > 0 && rawCount !== 0xffffffff ? rawCount : firstSub >= 0 && firstSub !== 0xffffffff ? 1 : 0;
    for (let s = 0; s < subCount; s++) {
      if (curId < 0 || arena.getExprKind(curId) !== ExprKind.ArrayCtor) {
        return -1;
      }
      const slotIdx = subNodeId + s;
      const sExpr =
        s === 0
          ? firstSub
          : slotIdx < arena.exprCount && arena.getExprKind(slotIdx) === ExprKind.Tuple
            ? arena.getExprLeft(slotIdx)
            : firstSub + s;
      const idx0 = Math.round(evalScalar(sExpr)) - 1;
      const count = arena.getExprData1(curId);
      if (!Number.isFinite(idx0) || idx0 < 0 || idx0 >= count) {
        return -1;
      }
      const redirect = arena.getExprRight(curId);
      const baseId = redirect >= 0 && redirect !== 0xffffffff ? redirect : curId;
      curId = idx0 === 0 ? arena.getExprLeft(curId) : arena.getExprLeft(baseId + idx0);
    }
  }
  return curId;
}

/**
 * Evaluate a runtime argument expression preserving `ArrayCtor`, scalarized arrays, array slices,
 * and scalarized record objects as rich `ArenaValue`s for `evaluateArenaFunctionCall`.
 */
export function evaluateArenaArgValue(
  arena: DAEBuilder,
  exprId: number,
  valuesByStringId: Float64Array,
  preValuesByStringId?: Float64Array,
): ArenaValue {
  if (exprId < 0) return 0;
  const kind = arena.getExprKind(exprId);
  switch (kind) {
    case ExprKind.StringLiteral:
      return arena.interner.resolve(arena.getExprData1(exprId)) ?? "";
    case ExprKind.PartialFunc: {
      const fnName = arena.interner.resolve(arena.getExprData1(exprId)) ?? "";
      const firstArg = arena.getExprLeft(exprId);
      const argCount = arena.getExprRight(exprId);
      const argIds = argCount > 0 && firstArg >= 0 ? collectArgIds(arena, exprId, firstArg, argCount) : [];
      const boundArgs = argIds.map((id) => evaluateArenaArgValue(arena, id, valuesByStringId, preValuesByStringId));
      return {
        __kind: "object",
        fields: new Map<string, ArenaValue>([
          ["__partialFunc", fnName],
          ["__boundArgs", boundArgs],
        ]),
      };
    }
    case ExprKind.BoolLiteral:
      return arena.getExprData1(exprId) !== 0;
    case ExprKind.IntLiteral:
    case ExprKind.EnumLiteral:
      return arena.getExprData1(exprId);
    case ExprKind.RealLiteral:
      return arena.getExprRealValue(exprId);
    case ExprKind.ArrayCtor: {
      const count = arena.getExprData1(exprId);
      const firstElem = arena.getExprLeft(exprId);
      const elemIds = getSequenceElements(arena, exprId, count, firstElem);
      return elemIds.map((eid) => evaluateArenaArgValue(arena, eid, valuesByStringId, preValuesByStringId));
    }
    case ExprKind.Name: {
      const nameId = arena.getExprData1(exprId);
      const vName = arena.interner.resolve(nameId) ?? "";
      if (!vName) return 0;
      const vIdx = arena.getVarIdxByName(vName);
      const vShape = vIdx >= 0 ? arena.getVarShape(vIdx) : undefined;
      if (vIdx >= 0 && (!vShape || vShape.length === 0)) {
        const val = readResolvedVarNumber(arena, vIdx, valuesByStringId);
        return arena.getVarType(vIdx) === VarType.Boolean ? val !== 0 : val;
      }
      const struct = getArenaStructureMap(arena);
      const shape = vShape && vShape.length > 0 ? vShape : struct.arrayShapes.get(vName);
      if (shape && shape.length > 0) {
        const arrayEnv = arena._runtimeArrayEnv as Map<string, ArenaValue> | undefined;
        if (arrayEnv?.has(vName)) return arrayEnv.get(vName)!;
        return readScalarizedArray(arena, vName, shape, valuesByStringId);
      }
      const fields = struct.recordFields.get(vName);
      if (fields && fields.length > 0) {
        return readScalarizedRecord(arena, vName, fields, struct, valuesByStringId);
      }
      return valuesByStringId[nameId] ?? 0;
    }
    case ExprKind.Subscript: {
      let curBase = exprId;
      const subIdList: number[] = [];
      while (curBase >= 0 && arena.getExprKind(curBase) === ExprKind.Subscript) {
        const firstSub = arena.getExprLeft(curBase);
        const subCount = arena.getExprRight(curBase);
        const chunk: number[] = [];
        for (let s = 0; s < subCount; s++) {
          const slotIdx = curBase + s;
          chunk.push(
            s === 0
              ? firstSub
              : slotIdx < arena.exprCount && arena.getExprKind(slotIdx) === ExprKind.Tuple
                ? arena.getExprLeft(slotIdx)
                : firstSub + s,
          );
        }
        subIdList.unshift(...chunk);
        curBase = arena.getExprData1(curBase);
      }
      if (curBase >= 0 && arena.getExprKind(curBase) === ExprKind.ArrayCtor) {
        const targetId = resolveArrayCtorSubscriptExprId(arena, exprId, (id) =>
          evaluateArenaRuntime(arena, id, valuesByStringId, preValuesByStringId),
        );
        if (targetId >= 0) {
          return evaluateArenaArgValue(arena, targetId, valuesByStringId, preValuesByStringId);
        }
        return 0;
      }
      if (curBase >= 0 && arena.getExprKind(curBase) === ExprKind.Name) {
        const baseName = arena.interner.resolve(arena.getExprData1(curBase)) ?? "";
        const struct = getArenaStructureMap(arena);
        const baseIdx = arena.getVarIdxByName(baseName);
        const shape = baseIdx >= 0 ? arena.getVarShape(baseIdx) : struct.arrayShapes.get(baseName);
        const hasSlice = subIdList.some((sid) => {
          const sk = sid >= 0 ? arena.getExprKind(sid) : -1;
          return sk === ExprKind.Colon || sk === ExprKind.Range;
        });
        if (shape && shape.length > 0 && (hasSlice || subIdList.length < shape.length)) {
          const dimIndices: { indices: number[]; collapsed: boolean }[] = [];
          for (let d = 0; d < shape.length; d++) {
            const dimSize = shape[d] ?? 0;
            const sid = d < subIdList.length ? subIdList[d]! : -1;
            const sk = sid >= 0 ? arena.getExprKind(sid) : ExprKind.Colon;
            if (sk === ExprKind.Colon || sid < 0) {
              dimIndices.push({ indices: Array.from({ length: dimSize }, (_, k) => k + 1), collapsed: false });
            } else if (sk === ExprKind.Range) {
              const startVal = Math.round(
                evaluateArenaRuntime(arena, arena.getExprData1(sid), valuesByStringId, preValuesByStringId),
              );
              const stepId = arena.getExprLeft(sid);
              const stepVal =
                stepId >= 0
                  ? Math.round(evaluateArenaRuntime(arena, stepId, valuesByStringId, preValuesByStringId))
                  : 1;
              const stopVal = Math.round(
                evaluateArenaRuntime(arena, arena.getExprRight(sid), valuesByStringId, preValuesByStringId),
              );
              const idxs: number[] = [];
              if (stepVal !== 0) {
                for (let k = startVal; stepVal > 0 ? k <= stopVal : k >= stopVal; k += stepVal) {
                  if (k >= 1 && k <= dimSize) idxs.push(k);
                  if (idxs.length >= 10000) break;
                }
              }
              dimIndices.push({ indices: idxs, collapsed: false });
            } else {
              const idxVal = Math.round(evaluateArenaRuntime(arena, sid, valuesByStringId, preValuesByStringId));
              dimIndices.push({ indices: [idxVal], collapsed: true });
            }
          }
          const buildSlice = (d: number, accIdx: number[]): ArenaValue => {
            if (d >= dimIndices.length) {
              const elemName = `${baseName}[${accIdx.join(",")}]`;
              const elemId = arena.interner.intern(elemName);
              const val = valuesByStringId[elemId] ?? 0;
              const vIdx = arena.getVarIdxByName(elemName);
              return vIdx >= 0 && arena.getVarType(vIdx) === VarType.Boolean ? val !== 0 : val;
            }
            const spec = dimIndices[d]!;
            if (spec.collapsed) {
              return buildSlice(d + 1, [...accIdx, spec.indices[0]!]);
            }
            return spec.indices.map((k) => buildSlice(d + 1, [...accIdx, k]));
          };
          return buildSlice(0, []);
        }
      }
      return evaluateArenaRuntime(arena, exprId, valuesByStringId, preValuesByStringId);
    }
    case ExprKind.Call: {
      const funcNameId = arena.getExprData1(exprId);
      const rawFuncName = arena.interner.resolve(funcNameId) ?? "";
      const cleanName = rawFuncName.replace(/^\.+/, "");
      const shortName = cleanName.includes(".") ? cleanName.slice(cleanName.lastIndexOf(".") + 1) : cleanName;
      const rootArena = arena.parentDae;
      const fnArena =
        (rawFuncName ? arena.getFunction?.(rawFuncName) : undefined) ??
        (cleanName ? arena.getFunction?.(cleanName) : undefined) ??
        (shortName ? arena.getFunction?.(shortName) : undefined) ??
        arena.functions?.get(funcNameId) ??
        arena.getFunction?.(funcNameId) ??
        (rawFuncName ? rootArena?.getFunction?.(rawFuncName) : undefined) ??
        (cleanName ? rootArena?.getFunction?.(cleanName) : undefined) ??
        (shortName ? rootArena?.getFunction?.(shortName) : undefined) ??
        rootArena?.functions?.get(funcNameId) ??
        rootArena?.getFunction?.(funcNameId);
      if (fnArena) {
        const argIds = collectArgIds(arena, exprId, arena.getExprLeft(exprId), arena.getExprRight(exprId));
        if (!canUseScalarFastPath(arena, fnArena, argIds)) {
          const richArgs = argIds.map((id) => evaluateArenaArgValue(arena, id, valuesByStringId, preValuesByStringId));
          const res = evaluateArenaFunctionCall(rootArena ?? arena, funcNameId, richArgs);
          if (res !== null && res !== undefined) return res;
        }
      }
      return evaluateArenaRuntime(arena, exprId, valuesByStringId, preValuesByStringId);
    }
    default:
      return evaluateArenaRuntime(arena, exprId, valuesByStringId, preValuesByStringId);
  }
}

/** Evaluate a `when` statement condition (`ExprKind.ArrayCtor` triggers when any element is true). */
export function evaluateWhenConditionRuntime(
  arena: DAEBuilder,
  condExprId: number,
  valuesByStringId: Float64Array,
  preValuesByStringId?: Float64Array,
): boolean {
  if (condExprId < 0) return false;
  if (arena.getExprKind(condExprId) === ExprKind.ArrayCtor) {
    const count = arena.getExprData1(condExprId);
    const firstElem = arena.getExprLeft(condExprId);
    const elemIds = getSequenceElements(arena, condExprId, count, firstElem);
    for (const eid of elemIds) {
      if (evaluateArenaRuntime(arena, eid, valuesByStringId, preValuesByStringId) !== 0) {
        return true;
      }
    }
    return false;
  }
  return evaluateArenaRuntime(arena, condExprId, valuesByStringId, preValuesByStringId) !== 0;
}

export function resolveSubscriptNameRuntime(
  arena: DAEBuilder,
  exprId: number,
  valuesByStringId: Float64Array,
  preValuesByStringId?: Float64Array,
): string | null {
  const baseId = arena.getExprData1(exprId);
  const firstIndexId = arena.getExprLeft(exprId);
  const rawCount = arena.getExprRight(exprId);
  const indexCount =
    rawCount > 0 && rawCount !== 0xffffffff ? rawCount : firstIndexId >= 0 && firstIndexId !== 0xffffffff ? 1 : 0;
  if (arena.getExprKind(baseId) === ExprKind.Name && indexCount >= 1) {
    const baseName = arena.interner.resolve(arena.getExprData1(baseId));
    if (!baseName) return null;
    if (indexCount === 1) {
      const idx = Math.round(evaluateArenaRuntime(arena, firstIndexId, valuesByStringId, preValuesByStringId));
      return `${baseName}[${idx}]`;
    }
    const indexIds = collectArgIds(arena, exprId, firstIndexId, indexCount);
    const indices = indexIds.map((id) =>
      Math.round(evaluateArenaRuntime(arena, id, valuesByStringId, preValuesByStringId)),
    );
    return `${baseName}[${indices.join(",")}]`;
  }
  return null;
}

/**
 * Highly optimized, zero-garbage runtime evaluator for numerical simulation loops.
 * Evaluates a `DAEBuilder` arena expression tree (`exprId`) directly to a 64-bit float (`number`)
 * using a dense, flat `Float64Array` (`valuesByStringId`) indexed by interned string IDs.
 *
 * Key runtime behaviors:
 * - **Literals & Variables:** O(1) lookup of `ExprKind.Name` and `ExprKind.Der` via interned string IDs.
 * - **Synchronous / Discrete `pre()`:** Evaluates sub-expressions against `preValuesByStringId` snapshot.
 * - **Hybrid Event Intrinsics:** Supports `edge()`, `change()`, periodic `sample(start, interval)`,
 *   `initial()`, `terminal()`, `delay()` (with binary-searched linear interpolation over history buffers),
 *   and `homotopy(actual, simplified)` continuation blending.
 * - **Math & Table Builtins:** Fast-paths unary/binary `Modelica.Math` intrinsics, array reductions,
 *   and `CombiTimeTable` 1D/time-table interpolation.
 *
 * @param arena Backing `DAEBuilder` containing the flat expression arena.
 * @param exprId Root expression index in `arena.exprData`.
 * @param valuesByStringId Current state/algebraic/parameter values indexed by `arena.interner` ID.
 * @param preValuesByStringId Optional discrete pre-event value snapshot indexed by `arena.interner` ID.
 * @returns Evaluated numeric value (`1` / `0` for booleans).
 */
export function evaluateArenaRuntime(
  arena: DAEBuilder,
  exprId: number,
  valuesByStringId: Float64Array,
  preValuesByStringId?: Float64Array,
): number {
  if (exprId < 0) return 0;
  const effPre = preValuesByStringId ?? getArenaRuntimeState(arena).preValuesByStringId;

  let fnMap = runtimeCompiledExprCache.get(arena);
  if (fnMap) {
    const compiledFn = fnMap.get(exprId);
    if (compiledFn !== undefined) {
      if (compiledFn !== null) return compiledFn(valuesByStringId, effPre);
      return evaluateArenaRuntimeInterp(arena, exprId, valuesByStringId, effPre);
    }
  }
  let hitMap = runtimeExprHitCount.get(arena);
  if (!hitMap) {
    hitMap = new Map();
    runtimeExprHitCount.set(arena, hitMap);
  }
  const hits = (hitMap.get(exprId) ?? 0) + 1;
  if (hits >= 3) {
    if (!fnMap) {
      fnMap = new Map();
      runtimeCompiledExprCache.set(arena, fnMap);
    }
    const compiled = tryCompileRuntimeExpr(arena, exprId);
    fnMap.set(exprId, compiled);
    if (compiled !== null) return compiled(valuesByStringId, effPre);
  } else {
    hitMap.set(exprId, hits);
  }
  return evaluateArenaRuntimeInterp(arena, exprId, valuesByStringId, effPre);
}

function evaluateArenaRuntimeInterp(
  arena: DAEBuilder,
  exprId: number,
  valuesByStringId: Float64Array,
  preValuesByStringId?: Float64Array,
): number {
  if (exprId < 0) return 0;

  const kind = arena.getExprKind(exprId);

  switch (kind) {
    // 1. Scalar Literals
    case ExprKind.RealLiteral:
      return arena.getExprRealValue(exprId);

    case ExprKind.IntLiteral:
    case ExprKind.BoolLiteral:
    case ExprKind.EnumLiteral:
      return arena.getExprData1(exprId);

    case ExprKind.StringLiteral:
      return 0;

    // 2. Variable & State Derivative Lookups (O(1) via interned string ID)
    case ExprKind.Name: {
      const nameId = arena.getExprData1(exprId);
      const vIdx = arena.lookupVariable(nameId);
      if (vIdx >= 0 && arena.isVarRemoved(vIdx)) {
        return readResolvedVarNumber(arena, vIdx, valuesByStringId);
      }
      const val = valuesByStringId[nameId];
      if (val !== undefined && val !== 0) return val;
      return readDynamicSubscriptNameFallback(arena, nameId, valuesByStringId);
    }

    case ExprKind.Der: {
      const argId = arena.getExprData1(exprId);
      let innerName: string | null = null;
      if (arena.getExprKind(argId) === ExprKind.Name) {
        innerName = arena.interner.resolve(arena.getExprData1(argId)) ?? null;
      } else if (arena.getExprKind(argId) === ExprKind.Subscript) {
        innerName = resolveSubscriptNameRuntime(arena, argId, valuesByStringId, preValuesByStringId);
      }
      if (innerName) {
        const derNameId = arena.interner.intern(`der(${innerName})`);
        return valuesByStringId[derNameId] ?? 0;
      }
      return 0;
    }

    // 3. Discrete Pre-Value Snapshot (`pre(x)`)
    case ExprKind.Pre: {
      return evalPreExprRuntime(arena, arena.getExprData1(exprId), valuesByStringId, preValuesByStringId);
    }

    // 4. Unary & Binary Arithmetic / Relational / Logical Operators
    case ExprKind.Negate: {
      return -evaluateArenaRuntime(arena, arena.getExprLeft(exprId), valuesByStringId, preValuesByStringId);
    }

    case ExprKind.Unary: {
      const op = arena.getExprData1(exprId) as UnaryOp;
      const operand = evaluateArenaRuntime(arena, arena.getExprLeft(exprId), valuesByStringId, preValuesByStringId);
      if (op === UnaryOp.Negate) return -operand;
      if (op === UnaryOp.Not) return operand === 0 ? 1 : 0;
      return operand;
    }

    case ExprKind.Binary: {
      const op = arena.getExprData1(exprId) as BinOp;
      const left = evaluateArenaRuntime(arena, arena.getExprLeft(exprId), valuesByStringId, preValuesByStringId);
      const right = evaluateArenaRuntime(arena, arena.getExprRight(exprId), valuesByStringId, preValuesByStringId);

      switch (op) {
        case BinOp.Add:
        case BinOp.ElemAdd:
          return left + right;
        case BinOp.Sub:
        case BinOp.ElemSub:
          return left - right;
        case BinOp.Mul:
        case BinOp.ElemMul:
          return left * right;
        case BinOp.Div:
        case BinOp.ElemDiv:
          return left / right;
        case BinOp.Pow:
        case BinOp.ElemPow:
          return Math.pow(left, right);
        case BinOp.Lt:
          return left < right ? 1 : 0;
        case BinOp.Lte:
          return left <= right ? 1 : 0;
        case BinOp.Gt:
          return left > right ? 1 : 0;
        case BinOp.Gte:
          return left >= right ? 1 : 0;
        case BinOp.Eq:
          return left === right ? 1 : 0;
        case BinOp.Neq:
          return left !== right ? 1 : 0;
        case BinOp.And:
          return left !== 0 && right !== 0 ? 1 : 0;
        case BinOp.Or:
          return left !== 0 || right !== 0 ? 1 : 0;
      }
      return 0;
    }

    // 5. Conditional Branching (`if cond then a else b`)
    case ExprKind.IfElse: {
      const cond = evaluateArenaRuntime(arena, arena.getExprData1(exprId), valuesByStringId, preValuesByStringId);
      if (cond !== 0) {
        return evaluateArenaRuntime(arena, arena.getExprLeft(exprId), valuesByStringId, preValuesByStringId);
      } else {
        return evaluateArenaRuntime(arena, arena.getExprRight(exprId), valuesByStringId, preValuesByStringId);
      }
    }

    // 6. Dynamic Subscript Resolution (`x[i]` / `x[i,j]` resolved via scalarized interned name, or `fn(...)[k]` / `fn(...)[k][j]` output indexing)
    case ExprKind.Subscript: {
      let rootBaseId = arena.getExprData1(exprId);
      const subExprChain: number[] = [exprId];
      while (rootBaseId >= 0 && arena.getExprKind(rootBaseId) === ExprKind.Subscript) {
        subExprChain.unshift(rootBaseId);
        rootBaseId = arena.getExprData1(rootBaseId);
      }
      if (rootBaseId >= 0 && arena.getExprKind(rootBaseId) === ExprKind.Call) {
        const keys: (number | string)[] = [];
        for (const subNodeId of subExprChain) {
          const firstSub = arena.getExprLeft(subNodeId);
          const subCount = arena.getExprRight(subNodeId);
          if (subCount <= 0 || firstSub < 0) {
            keys.push(1);
          } else {
            for (let s = 0; s < subCount; s++) {
              const slotIdx = subNodeId + s;
              const sExpr =
                s === 0
                  ? firstSub
                  : slotIdx < arena.exprCount && arena.getExprKind(slotIdx) === ExprKind.Tuple
                    ? arena.getExprLeft(slotIdx)
                    : firstSub + s;
              if (arena.getExprKind(sExpr) === ExprKind.StringLiteral) {
                keys.push(arena.interner.resolve(arena.getExprData1(sExpr)) ?? "");
              } else {
                keys.push(Math.round(evaluateArenaRuntime(arena, sExpr, valuesByStringId, preValuesByStringId)));
              }
            }
          }
        }
        lastComplexCallOutputMap.delete(arena);
        const firstVal = evaluateArenaRuntime(arena, rootBaseId, valuesByStringId, preValuesByStringId);
        const rootArena = arena.parentDae ?? arena;
        const lastOuts =
          lastComplexCallOutputMap.get(arena) ??
          getArenaRuntimeState(arena).lastFunctionOutputs ??
          getArenaRuntimeState(rootArena).lastFunctionOutputs;
        if (lastOuts !== undefined && lastOuts !== null) {
          let cur: unknown = lastOuts;
          let ok = true;
          for (const key of keys) {
            if (typeof key === "number" && Array.isArray(cur) && key >= 1 && key <= cur.length) {
              cur = cur[key - 1];
            } else if (
              typeof key === "string" &&
              isArenaObject(cur as ArenaValue) &&
              (cur as ArenaObjectValue).fields.has(key)
            ) {
              cur = (cur as ArenaObjectValue).fields.get(key);
            } else {
              ok = false;
              break;
            }
          }
          if (ok) {
            return arenaValueToScalar(cur);
          }
        }
        return firstVal;
      }
      if (rootBaseId >= 0 && arena.getExprKind(rootBaseId) === ExprKind.ArrayCtor) {
        const targetId = resolveArrayCtorSubscriptExprId(arena, exprId, (id) =>
          evaluateArenaRuntime(arena, id, valuesByStringId, preValuesByStringId),
        );
        return targetId >= 0 ? evaluateArenaRuntime(arena, targetId, valuesByStringId, preValuesByStringId) : 0;
      }
      const subName = resolveSubscriptNameRuntime(arena, exprId, valuesByStringId, preValuesByStringId);
      if (subName) {
        const subscriptedNameId = arena.interner.intern(subName);
        return valuesByStringId[subscriptedNameId] ?? 0;
      }
      return 0;
    }

    // 7. Aggregate / Range / Tuple Fallbacks in Scalar Context
    case ExprKind.ArrayCtor: {
      const count = arena.getExprData1(exprId);
      const firstElem = arena.getExprLeft(exprId);
      if (count > 0) {
        return evaluateArenaRuntime(arena, firstElem, valuesByStringId, preValuesByStringId);
      }
      return 0;
    }

    case ExprKind.Range: {
      const startId = arena.getExprData1(exprId);
      return evaluateArenaRuntime(arena, startId, valuesByStringId, preValuesByStringId);
    }

    case ExprKind.Tuple: {
      const firstElem = arena.getExprLeft(exprId);
      if (firstElem < 0 || firstElem === 0xffffffff) return 0;
      return evaluateArenaRuntime(arena, firstElem, valuesByStringId, preValuesByStringId);
    }

    case ExprKind.Colon:
    case ExprKind.Comprehension:
      return 0;

    case ExprKind.TensorSlice: {
      const base = arena.getExprData1(exprId);
      return evaluateArenaRuntime(arena, base, valuesByStringId, preValuesByStringId);
    }
    case ExprKind.TensorBroadcast:
    case ExprKind.TensorMap: {
      const op = arena.getExprLeft(exprId);
      return evaluateArenaRuntime(arena, op, valuesByStringId, preValuesByStringId);
    }
    case ExprKind.TensorMatMul: {
      const left = arena.getExprLeft(exprId);
      const right = arena.getExprRight(exprId);
      return (
        evaluateArenaRuntime(arena, left, valuesByStringId, preValuesByStringId) *
        evaluateArenaRuntime(arena, right, valuesByStringId, preValuesByStringId)
      );
    }
    case ExprKind.TensorReduce: {
      const op = arena.getExprLeft(exprId);
      return evaluateArenaRuntime(arena, op, valuesByStringId, preValuesByStringId);
    }

    // 8. Intrinsic & Built-in Function Calls
    case ExprKind.Call: {
      const funcNameId = arena.getExprData1(exprId);
      const rawFuncName = arena.interner.resolve(funcNameId) ?? "";
      const funcName = rawFuncName.replace(/^(Modelica\.)?Math\./, "");
      const argCount = arena.getExprRight(exprId);
      const firstArgId = arena.getExprLeft(exprId);

      // 8.0 Unboxed Polyglot External FFI fast path (zero per-call JS boxing)
      const unboxedId =
        defaultUnboxedExternalFunctions.getId(rawFuncName) >= 0
          ? defaultUnboxedExternalFunctions.getId(rawFuncName)
          : defaultUnboxedExternalFunctions.getId(funcName);
      if (unboxedId >= 0) {
        if (argCount === 1) {
          const a0 = evaluateArenaRuntime(arena, firstArgId, valuesByStringId, preValuesByStringId);
          return defaultUnboxedExternalFunctions.invokeScalar1(unboxedId, a0);
        }
        if (argCount === 2) {
          const a0 = evaluateArenaRuntime(arena, firstArgId, valuesByStringId, preValuesByStringId);
          const a1 = evaluateArenaRuntime(arena, arena.getExprLeft(exprId + 1), valuesByStringId, preValuesByStringId);
          return defaultUnboxedExternalFunctions.invokeScalar2(unboxedId, a0, a1);
        }
        const evalArgs: number[] = [];
        for (let i = 0; i < argCount; i++) {
          const argExprId = i === 0 ? firstArgId : arena.getExprLeft(exprId + i);
          evalArgs.push(evaluateArenaRuntime(arena, argExprId, valuesByStringId, preValuesByStringId));
        }
        return defaultUnboxedExternalFunctions.invokeScalarN(unboxedId, evalArgs);
      }

      // 8a. Synchronous Event, Clock, Delay, and Homotopy Intrinsics
      switch (funcName) {
        case "pre": {
          if (argCount > 0) {
            return evalPreExprRuntime(arena, firstArgId, valuesByStringId, preValuesByStringId);
          }
          return 0;
        }
        case "edge": {
          // Rising edge detector: true when current boolean is true (`!== 0`) and previous was false (`=== 0`).
          if (argCount > 0 && preValuesByStringId) {
            const curr = evaluateArenaRuntime(arena, firstArgId, valuesByStringId, preValuesByStringId);
            const prev = evaluateArenaRuntime(arena, firstArgId, preValuesByStringId, preValuesByStringId);
            return curr !== 0 && prev === 0 ? 1 : 0;
          }
          return 0;
        }
        case "change": {
          // Value change detector: true whenever current scalar value differs from its pre-event snapshot.
          if (argCount > 0 && preValuesByStringId) {
            const curr = evaluateArenaRuntime(arena, firstArgId, valuesByStringId, preValuesByStringId);
            const prev = evaluateArenaRuntime(arena, firstArgId, preValuesByStringId, preValuesByStringId);
            return curr !== prev ? 1 : 0;
          }
          return 0;
        }
        case "sample": {
          // Periodic sample trigger at `t = start + k * interval` within numerical tolerance.
          if (argCount >= 2) {
            const start = evaluateArenaRuntime(arena, firstArgId, valuesByStringId, preValuesByStringId);
            const secondArgId = arena.getExprLeft(exprId + 1);
            const interval = evaluateArenaRuntime(arena, secondArgId, valuesByStringId, preValuesByStringId);
            if (interval > 0) {
              const timeId = arena.interner.intern("time");
              const t = valuesByStringId[timeId] ?? 0;
              if (t >= start - 1e-7) {
                const k = Math.round((t - start) / interval);
                if (k >= 0 && Math.abs(t - (start + k * interval)) <= Math.max(1e-7, 1e-9 * Math.abs(t))) {
                  return 1;
                }
              }
            }
          }
          return 0;
        }
        case "initial":
          return getArenaRuntimeState(arena).isInitialPhase ? 1 : 0;
        case "terminal": {
          if (getArenaRuntimeState(arena).isTerminalPhase) return 1;
          const internable = arena as DAEBuilder & { intern?: (s: string) => number };
          const termId =
            typeof internable.intern === "function"
              ? internable.intern("$terminal")
              : arena.interner.intern("$terminal");
          const termVal = readNumericLookup(valuesByStringId, termId);
          return termVal === 1 ? 1 : 0;
        }
        case "delay": {
          // Continuous transport delay `delay(expr, delayTime[, delayMax])`: records `(t, currVal)` samples per `exprId`
          // and performs binary search + linear interpolation at `queryTime = t - delayTime`.
          if (argCount >= 2) {
            const currVal = evaluateArenaRuntime(arena, firstArgId, valuesByStringId, preValuesByStringId);
            const secondArgId = arena.getExprLeft(exprId + 1);
            const delayTime = evaluateArenaRuntime(arena, secondArgId, valuesByStringId, preValuesByStringId);
            const delayMax =
              argCount >= 3
                ? evaluateArenaRuntime(arena, arena.getExprLeft(exprId + 2), valuesByStringId, preValuesByStringId)
                : delayTime;
            if (delayTime <= 0) return currVal;
            const timeId = arena.interner.intern("time");
            const currentTime = valuesByStringId[timeId] ?? 0;
            let delayMap = getArenaRuntimeState(arena).delayHistory as
              Map<number, { t: number[]; v: number[] }> | undefined;
            if (!delayMap) {
              delayMap = new Map();
              getArenaRuntimeState(arena).delayHistory = delayMap;
            }
            let buf = delayMap.get(exprId);
            if (!buf) {
              buf = { t: [currentTime], v: [currVal] };
              delayMap.set(exprId, buf);
              return currVal;
            }
            const lastIdx = buf.t.length - 1;
            if (lastIdx >= 0 && Math.abs(currentTime - buf.t[lastIdx]!) <= 1e-12) {
              buf.v[lastIdx] = currVal;
            } else if (lastIdx >= 0 && currentTime < buf.t[lastIdx]! - 1e-12) {
              while (buf.t.length > 0 && buf.t[buf.t.length - 1]! >= currentTime - 1e-12) {
                buf.t.pop();
                buf.v.pop();
              }
              buf.t.push(currentTime);
              buf.v.push(currVal);
            } else {
              buf.t.push(currentTime);
              buf.v.push(currVal);
            }
            if (buf.t.length > 4096) {
              const cutoff = currentTime - Math.max(delayMax, delayTime) - 1.0;
              let pruneIdx = 0;
              while (pruneIdx < buf.t.length - 2 && buf.t[pruneIdx + 1]! < cutoff) {
                pruneIdx++;
              }
              if (pruneIdx > 0) {
                buf.t.splice(0, pruneIdx);
                buf.v.splice(0, pruneIdx);
              }
            }
            const queryTime = currentTime - delayTime;
            if (queryTime <= buf.t[0]!) {
              return buf.v[0]!;
            }
            if (queryTime >= buf.t[buf.t.length - 1]!) {
              return buf.v[buf.v.length - 1]!;
            }
            let lo = 0;
            let hi = buf.t.length - 1;
            while (lo < hi - 1) {
              const mid = (lo + hi) >> 1;
              if (buf.t[mid]! <= queryTime) lo = mid;
              else hi = mid;
            }
            const t0 = buf.t[lo]!;
            const t1 = buf.t[hi]!;
            const v0 = buf.v[lo]!;
            const v1 = buf.v[hi]!;
            if (Math.abs(t1 - t0) < 1e-15) return v1;
            return v0 + ((queryTime - t0) / (t1 - t0)) * (v1 - v0);
          }
          return argCount > 0 ? evaluateArenaRuntime(arena, firstArgId, valuesByStringId, preValuesByStringId) : 0;
        }
        case "noEvent":
        case "/*Real*/":
        case "/*Integer*/":
        case "/*Boolean*/":
          return argCount > 0 ? evaluateArenaRuntime(arena, firstArgId, valuesByStringId, preValuesByStringId) : 0;
        case "smooth":
          if (argCount > 1) {
            const secondArgId = arena.getExprLeft(exprId + 1);
            return evaluateArenaRuntime(arena, secondArgId, valuesByStringId, preValuesByStringId);
          }
          return argCount > 0 ? evaluateArenaRuntime(arena, firstArgId, valuesByStringId, preValuesByStringId) : 0;
        case "homotopy": {
          // Homotopy continuation blending: `lambda * actual + (1 - lambda) * simplified`.
          if (argCount >= 2 && typeof arena.homotopyLambda === "number" && arena.homotopyLambda < 1.0) {
            const lambda = Math.max(0, Math.min(1, arena.homotopyLambda));
            const actualVal = evaluateArenaRuntime(arena, firstArgId, valuesByStringId, preValuesByStringId);
            const secondArgId = arena.getExprLeft(exprId + 1);
            const simplifiedVal = evaluateArenaRuntime(arena, secondArgId, valuesByStringId, preValuesByStringId);
            return lambda * actualVal + (1.0 - lambda) * simplifiedVal;
          }
          return argCount > 0 ? evaluateArenaRuntime(arena, firstArgId, valuesByStringId, preValuesByStringId) : 0;
        }
        case "semiLinear": {
          if (argCount >= 3) {
            const x = evaluateArenaRuntime(arena, firstArgId, valuesByStringId, preValuesByStringId);
            const kPos = evaluateArenaRuntime(
              arena,
              arena.getExprLeft(exprId + 1),
              valuesByStringId,
              preValuesByStringId,
            );
            const kNeg = evaluateArenaRuntime(
              arena,
              arena.getExprLeft(exprId + 2),
              valuesByStringId,
              preValuesByStringId,
            );
            return x >= 0 ? kPos * x : kNeg * x;
          }
          return 0;
        }
        case "activeState":
        case "ticksInState":
        case "timeInState": {
          const readVar = (id: number): number | undefined => readNumericLookup(valuesByStringId, id);
          if (argCount >= 1 && firstArgId >= 0) {
            const argName = arena.interner.resolve(arena.getExprData1(firstArgId)) ?? "";
            const key1 = arena.interner.intern(`$${funcName}(${argName})`);
            const val1 = readVar(key1);
            if (val1 !== undefined && val1 !== 0) return val1;
            const key2 = arena.interner.intern(`${funcName}(${argName})`);
            const val2 = readVar(key2);
            if (val2 !== undefined && val2 !== 0) return val2;
            return val1 ?? 0;
          }
          const bareKey = arena.interner.intern(`$${funcName}`);
          return readVar(bareKey) ?? 0;
        }
      }

      // 8b. Single-Argument Mathematical Intrinsics
      if (argCount === 1) {
        const arg = evaluateArenaRuntime(arena, firstArgId, valuesByStringId, preValuesByStringId);
        switch (funcName) {
          case "sin":
            return Math.sin(arg);
          case "cos":
            return Math.cos(arg);
          case "tan":
            return Math.tan(arg);
          case "asin":
            return Math.asin(arg);
          case "acos":
            return Math.acos(arg);
          case "atan":
            return Math.atan(arg);
          case "sinh":
            return Math.sinh(arg);
          case "cosh":
            return Math.cosh(arg);
          case "tanh":
            return Math.tanh(arg);
          case "exp":
            return Math.exp(arg);
          case "log":
            return Math.log(arg);
          case "log10":
            return Math.log10(arg);
          case "sqrt":
            return Math.sqrt(arg);
          case "abs":
            return Math.abs(arg);
          case "sign":
            return Math.sign(arg);
          case "ceil":
            return Math.ceil(arg);
          case "floor":
          case "integer":
            return Math.floor(arg);
          case "round":
            return Math.round(arg);
          case "Real":
          case "Integer":
          case "Boolean":
          case "max":
          case "min":
            return arg;
          case "der": {
            let varName: string | null = null;
            if (arena.getExprKind(firstArgId) === ExprKind.Name) {
              varName = arena.interner.resolve(arena.getExprData1(firstArgId)) ?? null;
            } else if (arena.getExprKind(firstArgId) === ExprKind.Subscript) {
              varName = resolveSubscriptNameRuntime(arena, firstArgId, valuesByStringId, preValuesByStringId);
            }
            if (varName) {
              const derNameId = arena.interner.intern(`der(${varName})`);
              return valuesByStringId[derNameId] ?? 0;
            }
            return 0;
          }
        }
      }

      // 8c. Two-Argument Mathematical & Division Intrinsics
      if (argCount === 2) {
        const arg0 = evaluateArenaRuntime(arena, firstArgId, valuesByStringId, preValuesByStringId);
        const secondArgId = arena.getExprLeft(exprId + 1);
        const arg1 = evaluateArenaRuntime(arena, secondArgId, valuesByStringId, preValuesByStringId);
        switch (funcName) {
          case "atan2":
            return Math.atan2(arg0, arg1);
          case "max":
          case "$OMC$PositiveMax":
            return Math.max(arg0, arg1);
          case "min":
            return Math.min(arg0, arg1);
          case "mod":
            return arg1 !== 0 ? arg0 - Math.floor(arg0 / arg1) * arg1 : 0;
          case "rem":
            return arg1 !== 0 ? arg0 - Math.trunc(arg0 / arg1) * arg1 : 0;
          case "div":
            return arg1 !== 0 ? Math.trunc(arg0 / arg1) : 0;
          case "pow":
            return Math.pow(arg0, arg1);
          case "cross":
            return 0;
        }
      }

      // 8d. Variadic Array Reductions & External CombiTimeTable Lookups
      if (funcName === "max" || funcName === "min") {
        if (argCount > 0) {
          const argIds = collectArgIds(arena, exprId, firstArgId, argCount);
          let result = evaluateArenaRuntime(arena, argIds[0] as number, valuesByStringId, preValuesByStringId);
          for (let a = 1; a < argCount; a++) {
            const val = evaluateArenaRuntime(arena, argIds[a] as number, valuesByStringId, preValuesByStringId);
            result = funcName === "max" ? Math.max(result, val) : Math.min(result, val);
          }
          return result;
        }
      }

      if (funcName === "cat" && argCount > 1) {
        const argIds = collectArgIds(arena, exprId, firstArgId, argCount);
        let result = 0;
        for (let a = 1; a < argIds.length; a++) {
          result += evaluateArenaRuntime(arena, argIds[a] as number, valuesByStringId, preValuesByStringId);
        }
        return result;
      }

      if (funcName === "fill" && argCount > 0) {
        return evaluateArenaRuntime(arena, firstArgId, valuesByStringId, preValuesByStringId);
      }

      if (funcName === "zeros") return 0;
      if (funcName === "ones") return 1;
      if (funcName === "identity" || funcName === "diagonal") return 0;
      if (funcName === "size" || funcName === "ndims") return 0;

      if ((funcName === "transpose" || funcName === "symmetric") && argCount > 0) {
        return evaluateArenaRuntime(arena, firstArgId, valuesByStringId, preValuesByStringId);
      }

      if ((funcName === "sum" || funcName === "product") && argCount > 0) {
        if (argCount === 1) {
          return evaluateArenaRuntime(arena, firstArgId, valuesByStringId, preValuesByStringId);
        }
        const argIds = collectArgIds(arena, exprId, firstArgId, argCount);
        let result = funcName === "product" ? 1 : 0;
        for (const id of argIds) {
          const val = evaluateArenaRuntime(arena, id, valuesByStringId, preValuesByStringId);
          result = funcName === "product" ? result * val : result + val;
        }
        return result;
      }

      if (funcName.includes("getTable1DValue") || funcName.includes("CombiTable1D_getValue")) {
        const tableVarNameId = arena.getExprKind(firstArgId) === ExprKind.Name ? arena.getExprData1(firstArgId) : 0;
        const argIds = collectArgIds(arena, exprId, firstArgId, argCount);
        const icol =
          argIds.length > 1 ? evaluateArenaRuntime(arena, argIds[1]!, valuesByStringId, preValuesByStringId) : 1;
        const u =
          argIds.length > 2 ? evaluateArenaRuntime(arena, argIds[2]!, valuesByStringId, preValuesByStringId) : 0;
        const cached = getOrCreateCachedTable(arena, tableVarNameId);
        return evalTable1DValue(cached, icol, u);
      }

      if (funcName.includes("getTimeTableValue") || funcName.includes("CombiTimeTable_getValue")) {
        const tableVarNameId = arena.getExprKind(firstArgId) === ExprKind.Name ? arena.getExprData1(firstArgId) : 0;
        const argIds = collectArgIds(arena, exprId, firstArgId, argCount);
        const icol =
          argIds.length > 1 ? evaluateArenaRuntime(arena, argIds[1]!, valuesByStringId, preValuesByStringId) : 1;
        const timeIn =
          argIds.length > 2 ? evaluateArenaRuntime(arena, argIds[2]!, valuesByStringId, preValuesByStringId) : 0;
        const cached = getOrCreateCachedTable(arena, tableVarNameId);
        const { isAlreadyScaled, isAlreadyShifted } = inspectTimeTableArg(arena, argIds[2], funcName, cached);
        return evalTimeTableValue(cached, icol, timeIn, isAlreadyScaled, isAlreadyShifted);
      }

      if (funcName.includes("getTimeTableTmin")) {
        const tableVarNameId = arena.getExprKind(firstArgId) === ExprKind.Name ? arena.getExprData1(firstArgId) : 0;
        const cached = getOrCreateCachedTable(arena, tableVarNameId);
        return evalTimeTableTmin(cached);
      }

      if (funcName.includes("getTimeTableTmax")) {
        const tableVarNameId = arena.getExprKind(firstArgId) === ExprKind.Name ? arena.getExprData1(firstArgId) : 0;
        const cached = getOrCreateCachedTable(arena, tableVarNameId);
        return evalTimeTableTmax(cached);
      }

      if (funcName.includes("getNextTimeEvent")) {
        const tableVarNameId = arena.getExprKind(firstArgId) === ExprKind.Name ? arena.getExprData1(firstArgId) : 0;
        const argIds = collectArgIds(arena, exprId, firstArgId, argCount);
        const timeIn =
          argIds.length > 1 ? evaluateArenaRuntime(arena, argIds[1]!, valuesByStringId, preValuesByStringId) : 0;
        const cached = getOrCreateCachedTable(arena, tableVarNameId);
        const { isAlreadyScaled } = inspectTimeTableArg(arena, argIds[1], funcName, cached);
        return evalTimeTableNextEvent(cached, timeIn, isAlreadyScaled);
      }

      // 8d-2. Modelica.Math.BooleanVectors reductions (andTrue, anyTrue, oneTrue, firstTrueIndex, allTrue, countTrue)
      if (
        rawFuncName.includes("BooleanVectors.") ||
        funcName === "andTrue" ||
        funcName === "anyTrue" ||
        funcName === "oneTrue" ||
        funcName === "firstTrueIndex"
      ) {
        const bvShort = rawFuncName.includes(".") ? rawFuncName.slice(rawFuncName.lastIndexOf(".") + 1) : funcName;
        if (
          (bvShort === "andTrue" ||
            bvShort === "allTrue" ||
            bvShort === "anyTrue" ||
            bvShort === "oneTrue" ||
            bvShort === "firstTrueIndex" ||
            bvShort === "countTrue") &&
          argCount >= 1
        ) {
          const vals: number[] = [];
          const argKind = arena.getExprKind(firstArgId);
          if (argKind === ExprKind.ArrayCtor) {
            const count = arena.getExprData1(firstArgId);
            const firstElem = arena.getExprLeft(firstArgId);
            const elemIds = getSequenceElements(arena, firstArgId, count, firstElem);
            for (const eid of elemIds) {
              vals.push(evaluateArenaRuntime(arena, eid, valuesByStringId, preValuesByStringId));
            }
          } else if (argKind === ExprKind.Name) {
            const vName = arena.interner.resolve(arena.getExprData1(firstArgId)) ?? "";
            const vIdx = arena.getVarIdxByName(vName);
            const dims = vIdx !== -1 ? arena.getVarShape?.(vIdx) : undefined;
            if (dims && dims.length === 1 && dims[0]! > 0) {
              for (let k = 1; k <= dims[0]!; k++) {
                const elemId = arena.interner.intern(`${vName}[${k}]`);
                vals.push(valuesByStringId[elemId] ?? 0);
              }
            } else {
              for (let k = 1; k <= 1024; k++) {
                const elemName = `${vName}[${k}]`;
                if (arena.getVarIdxByName(elemName) === -1) break;
                const elemId = arena.interner.intern(elemName);
                vals.push(valuesByStringId[elemId] ?? 0);
              }
            }
          }
          if (bvShort === "andTrue" || bvShort === "allTrue") {
            return vals.every((v) => v !== 0) ? 1 : 0;
          }
          if (bvShort === "anyTrue") {
            return vals.some((v) => v !== 0) ? 1 : 0;
          }
          if (bvShort === "oneTrue") {
            let countTrue = 0;
            for (const v of vals) if (v !== 0) countTrue++;
            return countTrue === 1 ? 1 : 0;
          }
          if (bvShort === "countTrue") {
            let countTrue = 0;
            for (const v of vals) if (v !== 0) countTrue++;
            return countTrue;
          }
          if (bvShort === "firstTrueIndex") {
            for (let k = 0; k < vals.length; k++) {
              if (vals[k] !== 0) return k + 1;
            }
            return 0;
          }
        }
      }

      // 8e. Fallback to external MSL C FFI or user-defined functions in `arena.functions`
      const cleanName = rawFuncName.replace(/^\.+/, "");
      const shortName = cleanName.includes(".") ? cleanName.slice(cleanName.lastIndexOf(".") + 1) : cleanName;
      if (isMslCFunction(cleanName) || isMslCFunction(shortName)) {
        const argIds = collectArgIds(arena, exprId, firstArgId, argCount);
        const argVals = argIds.map((id) => {
          if (arena.getExprKind(id) === ExprKind.StringLiteral) {
            return arena.interner.resolve(arena.getExprData1(id)) ?? "";
          }
          return evaluateArenaRuntime(arena, id, valuesByStringId, preValuesByStringId);
        });
        const cRes = evaluateMslCFunction(isMslCFunction(cleanName) ? cleanName : shortName, argVals);
        if (typeof cRes === "number") return cRes;
        if (typeof cRes === "boolean") return cRes ? 1 : 0;
      }

      let siteMap = callSiteMetaCache.get(arena);
      let site = siteMap?.get(exprId);
      if (!site) {
        const rootArena = arena.parentDae;
        const fnArena =
          (rawFuncName ? arena.getFunction?.(rawFuncName) : undefined) ??
          (cleanName ? arena.getFunction?.(cleanName) : undefined) ??
          (funcName ? arena.getFunction?.(funcName) : undefined) ??
          (shortName ? arena.getFunction?.(shortName) : undefined) ??
          arena.functions?.get(funcNameId) ??
          arena.getFunction?.(funcNameId) ??
          (rawFuncName ? rootArena?.getFunction?.(rawFuncName) : undefined) ??
          (cleanName ? rootArena?.getFunction?.(cleanName) : undefined) ??
          (funcName ? rootArena?.getFunction?.(funcName) : undefined) ??
          (shortName ? rootArena?.getFunction?.(shortName) : undefined) ??
          rootArena?.functions?.get(funcNameId) ??
          rootArena?.getFunction?.(funcNameId);
        if (fnArena) {
          const effRoot = rootArena ?? arena;
          if (!fnArena.parentDae) {
            fnArena.parentDae = effRoot;
          }
          const argIds = collectArgIds(arena, exprId, firstArgId, argCount);
          const scalarFast = canUseScalarFastPath(arena, fnArena, argIds);
          let pLookup = parentLookupCache.get(fnArena);
          if (!pLookup) {
            pLookup = (calledId: number, calledArgs: number[]): number | null => {
              const calledName =
                fnArena.interner.resolve(calledId) ??
                arena.interner.resolve(calledId) ??
                rootArena?.interner.resolve(calledId) ??
                "";
              const calledClean = calledName.replace(/^\.+/, "");
              const calledShort = calledClean.includes(".")
                ? calledClean.slice(calledClean.lastIndexOf(".") + 1)
                : calledClean;
              const subArena =
                (calledName ? fnArena.getFunction?.(calledName) : undefined) ??
                (calledClean ? fnArena.getFunction?.(calledClean) : undefined) ??
                fnArena.functions?.get(calledId) ??
                fnArena.getFunction?.(calledId) ??
                (calledName ? arena.getFunction?.(calledName) : undefined) ??
                (calledClean ? arena.getFunction?.(calledClean) : undefined) ??
                (calledShort ? arena.getFunction?.(calledShort) : undefined) ??
                arena.functions?.get(calledId) ??
                (calledName ? rootArena?.getFunction?.(calledName) : undefined) ??
                (calledClean ? rootArena?.getFunction?.(calledClean) : undefined) ??
                (calledShort ? rootArena?.getFunction?.(calledShort) : undefined) ??
                rootArena?.functions?.get(calledId);
              if (subArena) {
                if (!subArena.parentDae) {
                  subArena.parentDae = effRoot;
                }
                return executeArenaFunction(subArena, calledArgs, pLookup);
              }
              return null;
            };
            parentLookupCache.set(fnArena, pLookup);
          }
          site = {
            fnArena,
            rootArena: effRoot,
            argIds,
            scalarFast,
            pureEligible:
              argIds.length <= 12 && !cleanName.toLowerCase().includes("random") && !cleanName.includes("Table"),
            parentLookup: pLookup,
          };
          if (!siteMap) {
            siteMap = new Map();
            callSiteMetaCache.set(arena, siteMap);
          }
          siteMap.set(exprId, site);
        }
      }
      if (site) {
        const { fnArena, rootArena: effRoot, argIds, scalarFast, pureEligible, parentLookup } = site;
        if (scalarFast) {
          const argVals = argIds.map((id) => {
            const v = evaluateArenaRuntime(arena, id, valuesByStringId, preValuesByStringId);
            if (v === 0 && arena.getExprKind(id) === ExprKind.Name) {
              const argNid = arena.getExprData1(id);
              if ((valuesByStringId[argNid] ?? 0) === 0 && arena.lookupVariable(argNid) < 0) {
                const argName = arena.interner.resolve(argNid) ?? "";
                const scopedVal = resolveScopedConstantArg(fnArena, effRoot, argName);
                if (typeof scopedVal === "number") return scopedVal;
                if (typeof scopedVal === "boolean") return scopedVal ? 1 : 0;
              }
            }
            return v;
          });
          let pureBucket: Map<string, { res: number; outputs: unknown[] | undefined }> | undefined;
          let pureKey: string | null = null;
          if (pureEligible && !argVals.some((x) => Number.isNaN(x))) {
            pureKey = argVals.join(",");
            pureBucket = scalarFnPureCache.get(fnArena);
            if (!pureBucket) {
              pureBucket = new Map();
              scalarFnPureCache.set(fnArena, pureBucket);
            } else {
              const hit = pureBucket.get(pureKey);
              if (hit !== undefined) {
                if (hit.outputs) {
                  getArenaRuntimeState(arena).lastFunctionOutputs = hit.outputs;
                  lastComplexCallOutputMap.set(arena, hit.outputs);
                }
                return hit.res;
              }
            }
          }
          const res = executeArenaFunction(fnArena, argVals, parentLookup);
          const fnOutputs = getArenaRuntimeState(fnArena).lastOutputs;
          if (Array.isArray(fnOutputs)) {
            getArenaRuntimeState(arena).lastFunctionOutputs = fnOutputs;
            lastComplexCallOutputMap.set(arena, fnOutputs);
          }
          if (res !== null && Number.isFinite(res)) {
            if (pureBucket && pureKey !== null) {
              if (pureBucket.size >= 128) {
                const oldest = pureBucket.keys().next().value;
                if (oldest !== undefined) pureBucket.delete(oldest);
              }
              pureBucket.set(pureKey, {
                res,
                outputs: Array.isArray(fnOutputs) ? fnOutputs.slice() : undefined,
              });
            }
            return res;
          }
        }
        const richArgVals = argIds.map((id) => {
          const val = evaluateArenaArgValue(arena, id, valuesByStringId, preValuesByStringId);
          if (val === 0 && arena.getExprKind(id) === ExprKind.Name) {
            const argNid = arena.getExprData1(id);
            if ((valuesByStringId[argNid] ?? 0) === 0 && arena.lookupVariable(argNid) < 0) {
              const argName = arena.interner.resolve(argNid) ?? "";
              const scopedVal = resolveScopedConstantArg(fnArena, effRoot, argName);
              if (scopedVal !== null) return scopedVal;
            }
          }
          return val;
        });
        const cevalRes = evaluateArenaFunctionCall(effRoot, funcNameId, richArgVals);
        if (cevalRes !== null && cevalRes !== undefined) {
          lastComplexCallOutputMap.set(arena, cevalRes);
          if (Array.isArray(cevalRes)) {
            getArenaRuntimeState(arena).lastFunctionOutputs = cevalRes;
            if (effRoot !== arena) {
              getArenaRuntimeState(effRoot).lastFunctionOutputs = cevalRes;
            }
          }
          return arenaValueToScalar(cevalRes);
        }
      }

      return 0;
    }
  }

  return 0;
}
