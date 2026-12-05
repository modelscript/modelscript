// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Formal Abstract Interpretation & SMT/CHC Verifier for IEC 61131-3 Structured Text (ST) & PLCopen POUs.
 *
 * Uses `@modelscript/runtime` (`GenericCFG`, `FixpointSolver`, `NumericalInterval`,
 * `KnownBitsDomain`, `TypestateDomain`, `runCegarRefinement`, `DpllTSolver`,
 * `checkIntegerOverflow`, `INTEGER_TYPE_SPECS`) to statically detect safety-critical PLC hazards:
 *   1. Unbounded `WHILE` / `REPEAT` loop scan-cycle watchdog hazards (`PLC_UNBOUNDED_LOOP`)
 *      plus Level 2 CHC CEGAR witness extraction (`[CHC witness: ...]`).
 *   2. 16-bit (`INT`, `UINT`) / 32-bit (`DINT`, `UDINT`) integer accumulator overflow without
 *      saturation clamping (`PLC_INT_OVERFLOW`).
 *   3. Division and modulo by zero (`PLC_DIV_BY_ZERO`), with branch guard refinement and CHC CEGAR.
 *   4. Bitwise `KnownBitsDomain` tracking (`AND`, `OR`, `XOR`, `NOT`, `SHL`, `SHR`) for
 *      `BYTE`/`WORD`/`DWORD`/`INT`/`DINT` variables and array bounds safety (`PLC_ARRAY_OOB`).
 *   5. Safety interlock & timer `TypestateDomain` (`PLC_INTERLOCK_PROTOCOL` / `PLC_TIMER_PROTOCOL`)
 *      enforcing interlock/ESTOP gating on actuators and `TON`/`TOF` enable/reset protocols (`PLC_INTERLOCK_VIOLATION`).
 *   6. Inline ST contracts `(*@ requires ...; ensures ...; decreases ...; *)` verified via
 *      `DpllTSolver` (`PLC_CONTRACT_VIOLATION`, `PLC_TERMINATION_VIOLATION`).
 */

import {
  CFGEdgeKind,
  FixpointSolver,
  GenericCFG,
  KnownBitsDomain,
  KnownBitsEnv,
  KnownBitsValue,
  ReducedProductDomain,
  ReducedProductState,
  TypestateDomain,
  TypestateState,
  type CegarRefinementReport,
  type CFGEdge,
  type CFGInstruction,
  type RTECheckResult,
  type TypestateProtocol,
  type TypestateTransition,
} from "@modelscript/formal";
import {
  checkIntegerOverflow,
  Float64OctagonDBM,
  INTEGER_TYPE_SPECS,
  IntervalEnvironment,
  NumericalInterval,
  type IntegerBitWidthSpec,
} from "@modelscript/runtime";
import { parsePlcopen, parseStructuredTextStatements } from "../parser/index.js";
import type { PlcBinaryExpr, PlcCallArg, PlcExpr, PlcPou, PlcRange, PlcStatement, PlcVariable } from "../types.js";
import { makeSiteKey, verifyLoopsWithCegar, type ArrayBoundsSpec, type LoopCandidateInfo } from "./chc-loops.js";
import {
  attachContractsToPous,
  parseStContracts,
  verifyLoopDecreasesContracts,
  verifyPouRequiresEnsures,
  type PlcStContract,
} from "./st-contracts.js";

export { parseStContracts, type PlcStContract };

// =============================================================================
// Public Types
// =============================================================================

export type PlcVerificationCode =
  | "PLC_UNBOUNDED_LOOP"
  | "PLC_INT_OVERFLOW"
  | "PLC_DIV_BY_ZERO"
  | "PLC_ARRAY_OOB"
  | "PLC_INTERLOCK_VIOLATION"
  | "PLC_CONTRACT_VIOLATION"
  | "PLC_TERMINATION_VIOLATION";

export interface PlcVerificationDiagnostic {
  code: PlcVerificationCode;
  severity: "error" | "warning";
  message: string;
  pouName: string;
  variableName?: string | undefined;
  line: number;
  column: number;
  range: PlcRange;
}

export interface PlcVerificationOptions {
  /** Override initial abstract intervals for POU inputs/variables. */
  inputIntervals?: Record<string, { low: number; high: number }> | undefined;
  /** Whether to model cyclic scan-cycle persistence for PROGRAM/FUNCTION_BLOCK VARs (default: true). */
  cyclicScanModel?: boolean | undefined;
}

export interface PlcVerificationResult {
  /** `true` iff zero verification diagnostics were emitted. */
  verified: boolean;
  /** Names of all verified POUs. */
  pouNames: string[];
  /** Verification diagnostics emitted across all POUs. */
  diagnostics: PlcVerificationDiagnostic[];
  /** Converged variable intervals by `pouName.varName` (and bare `varName` for single-POU inputs). */
  variableIntervals: Map<string, NumericalInterval>;
  /** Converged KnownBits abstractions by `pouName.varName` (and bare `varName` for single-POU inputs). */
  knownBits?: Map<string, KnownBitsValue> | undefined;
  /** Summary of Level 2 CHC CEGAR verification across loops. */
  cegarReport?: CegarRefinementReport | undefined;
  /** Parsed inline ST contracts `(*@ requires/ensures/decreases *)`. */
  contracts?: PlcStContract[] | undefined;
  /** Summary of constructed CFG blocks/edges across verified POUs. */
  cfgSummary: {
    blockCount: number;
    edgeCount: number;
  };
}

// =============================================================================
// Safety Interlock & Timer Typestate Protocols
// =============================================================================

function buildProtoTransitions(
  transitions: readonly TypestateTransition[],
): ReadonlyMap<string, readonly TypestateTransition[]> {
  const map = new Map<string, TypestateTransition[]>();
  for (const t of transitions) {
    const existing = map.get(t.op);
    if (existing) {
      existing.push(t);
    } else {
      map.set(t.op, [t]);
    }
  }
  return map;
}

/**
 * Finite-state safety interlock protocol for safety-gated PLC actuators
 * (`MOTOR_CMD`, `VALVE_OPEN`, `ACTUATOR_*`).
 */
export const PLC_INTERLOCK_PROTOCOL: TypestateProtocol = {
  name: "PLC_INTERLOCK_PROTOCOL",
  states: ["safe_disabled", "interlock_armed", "estop_tripped", "actuator_active"],
  initialState: "safe_disabled",
  terminalStates: new Set(["safe_disabled", "interlock_armed", "estop_tripped", "actuator_active"]),
  transitions: buildProtoTransitions([
    {
      from: new Set(["safe_disabled", "interlock_armed", "actuator_active"]),
      op: "arm_interlock",
      to: "interlock_armed",
    },
    {
      from: new Set(["safe_disabled", "interlock_armed", "estop_tripped", "actuator_active"]),
      op: "trip_estop",
      to: "estop_tripped",
    },
    {
      from: new Set(["estop_tripped", "safe_disabled", "interlock_armed", "actuator_active"]),
      op: "reset_estop",
      to: "safe_disabled",
    },
    {
      from: new Set(["interlock_armed", "actuator_active"]),
      op: "drive_actuator",
      to: "actuator_active",
    },
    {
      from: new Set(["safe_disabled", "interlock_armed", "estop_tripped", "actuator_active"]),
      op: "safe_stop",
      to: "safe_disabled",
    },
  ]),
  leakRule: "PLC_INTERLOCK_VIOLATION",
  leakMessage: (resourceId, activeStates) =>
    `Safety interlock '${resourceId}' ended in unsafe state [${activeStates.join(", ")}].`,
  invalidOpDiagnostic: (_resourceId, fromState, op) => {
    if (op === "drive_actuator" && fromState === "estop_tripped") {
      return {
        rule: "PLC_INTERLOCK_VIOLATION",
        message: (id) => `Unsafe actuator command on '${id}': cannot energize actuator while ESTOP is active.`,
      };
    }
    if (op === "drive_actuator" && fromState === "safe_disabled") {
      return {
        rule: "PLC_INTERLOCK_VIOLATION",
        message: (id) => `Missing safety interlock guard before energizing actuator '${id}' (interlock is not armed).`,
      };
    }
    return {
      rule: "PLC_INTERLOCK_VIOLATION",
      message: (id, st) => `Invalid safety interlock operation '${op}' on '${id}' in state '${st}'.`,
    };
  },
};

/**
 * Finite-state protocol for IEC 61131-3 `TON` / `TOF` timer enable & reset sequencing.
 */
export const PLC_TIMER_PROTOCOL: TypestateProtocol = {
  name: "PLC_TIMER_PROTOCOL",
  states: ["uninitialized", "configured_idle", "running"],
  initialState: "uninitialized",
  terminalStates: new Set(["uninitialized", "configured_idle", "running"]),
  transitions: buildProtoTransitions([
    { from: new Set(["uninitialized", "configured_idle", "running"]), op: "enable_tick", to: "running" },
    { from: new Set(["uninitialized", "configured_idle"]), op: "reset_tick", to: "configured_idle" },
    { from: new Set(["configured_idle", "running"]), op: "scan_begin", to: "configured_idle" },
    { from: new Set(["uninitialized"]), op: "scan_begin", to: "uninitialized" },
    { from: new Set(["configured_idle"]), op: "read_output", to: "configured_idle" },
    { from: new Set(["running"]), op: "read_output", to: "running" },
  ]),
  leakRule: "PLC_INTERLOCK_VIOLATION",
  leakMessage: (resourceId, activeStates) =>
    `Timer '${resourceId}' remained in unexpected protocol state [${activeStates.join(", ")}].`,
  invalidOpDiagnostic: (_resourceId, fromState, op) => {
    if (op === "reset_tick" && fromState === "running") {
      return {
        rule: "PLC_INTERLOCK_VIOLATION",
        message: (id) => `Timer protocol anomaly on '${id}': timer enabled and reset within the same scan cycle.`,
      };
    }
    if (op === "read_output" && fromState === "uninitialized") {
      return {
        rule: "PLC_INTERLOCK_VIOLATION",
        message: (id) => `Timer protocol anomaly on '${id}': timer output read before timer instance is invoked.`,
      };
    }
    return {
      rule: "PLC_INTERLOCK_VIOLATION",
      message: (id, st) => `Invalid timer protocol operation '${op}' on '${id}' in state '${st}'.`,
    };
  },
};

const ACTUATOR_NAME_RE =
  /^(MOTOR_?CMD|VALVE_?OPEN|VALVE_?CMD|ACTUATOR_[A-Z0-9_]*|DRIVE_?CMD|PUMP_?CMD|SOLENOID_?CMD|HEATER_?CMD)$/i;
const ESTOP_NAME_RE = /^(E_?STOP|EMERGENCY_?STOP|ESTOP_ACTIVE|ESTOP_FAULT|SAFETY_FAULT|FAULT_STOP)$/i;
const INTERLOCK_NAME_RE =
  /(INTERLOCK|SAFETY_?OK|SAFETY_?ENABLE|GUARD_?CLOSED|DOOR_?CLOSED|PERMISSIVE|ENABLE|ARMED|SAFE_?TO_?RUN|SYS_?ENABLE|RUN_?ENABLE)/i;
const SAFETY_RES_PREFIX = "interlock:";
const TIMER_RES_PREFIX = "timer:";

function isSafetyActuatorName(name: string): boolean {
  return ACTUATOR_NAME_RE.test(name);
}

function isEstopVarName(name: string): boolean {
  return ESTOP_NAME_RE.test(name);
}

function isInterlockVarName(name: string): boolean {
  return !isEstopVarName(name) && !isSafetyActuatorName(name) && INTERLOCK_NAME_RE.test(name);
}

// =============================================================================
// IEC 61131-3 Integer & Bit-Width Specs + Array Parsing
// =============================================================================

export function plcIntegerTypeSpec(dataType: string): IntegerBitWidthSpec | undefined {
  switch (dataType.trim().toUpperCase()) {
    case "SINT":
      return INTEGER_TYPE_SPECS["int8_t"];
    case "USINT":
    case "BYTE":
      return INTEGER_TYPE_SPECS["uint8_t"];
    case "INT":
      return INTEGER_TYPE_SPECS["int16_t"];
    case "UINT":
    case "WORD":
      return INTEGER_TYPE_SPECS["uint16_t"];
    case "DINT":
      return INTEGER_TYPE_SPECS["int32_t"];
    case "UDINT":
    case "DWORD":
      return INTEGER_TYPE_SPECS["uint32_t"];
    case "LINT":
      return INTEGER_TYPE_SPECS["int64_t"];
    case "ULINT":
    case "LWORD":
      return INTEGER_TYPE_SPECS["uint64_t"];
    default:
      return undefined;
  }
}

interface PlcVarBitSpec {
  width: number;
  signed: boolean;
  typeName: string;
}

function plcBitSpec(dataType: string): PlcVarBitSpec | undefined {
  const dt = dataType.trim().toUpperCase();
  switch (dt) {
    case "BOOL":
      return { width: 1, signed: false, typeName: dt };
    case "BYTE":
    case "USINT":
      return { width: 8, signed: false, typeName: dt };
    case "SINT":
      return { width: 8, signed: true, typeName: dt };
    case "WORD":
    case "UINT":
      return { width: 16, signed: false, typeName: dt };
    case "INT":
      return { width: 16, signed: true, typeName: dt };
    case "DWORD":
    case "UDINT":
      return { width: 32, signed: false, typeName: dt };
    case "DINT":
      return { width: 32, signed: true, typeName: dt };
    case "LWORD":
    case "ULINT":
      return { width: 64, signed: false, typeName: dt };
    case "LINT":
      return { width: 64, signed: true, typeName: dt };
    default:
      return undefined;
  }
}

function parseArrayDimensions(dataType: string): ArrayBoundsSpec[] | undefined {
  const m = /^ARRAY\s*\[\s*([^\]]+)\s*\]\s*OF\s+(.+)$/i.exec(dataType.trim());
  if (!m || !m[1] || !m[2]) return undefined;
  const elementType = m[2].trim();
  const dims: ArrayBoundsSpec[] = [];
  for (const part of m[1].split(",")) {
    const rm = /^\s*(-?\d+)\s*\.\.\s*(-?\d+)\s*$/.exec(part);
    if (!rm || !rm[1] || !rm[2]) return undefined;
    const low = parseInt(rm[1], 10);
    const high = parseInt(rm[2], 10);
    if (Number.isFinite(low) && Number.isFinite(high)) {
      dims.push({ low, high, elementType });
    }
  }
  return dims.length > 0 ? dims : undefined;
}

function defaultIntervalForVar(v: PlcVariable): NumericalInterval {
  if (typeof v.initialValue === "number" && Number.isFinite(v.initialValue)) {
    return NumericalInterval.const(v.initialValue);
  }
  if (typeof v.initialValue === "boolean") {
    return NumericalInterval.const(v.initialValue ? 1 : 0);
  }
  const dt = v.dataType.trim().toUpperCase();
  if (dt === "BOOL") return new NumericalInterval(0, 1);
  const spec = plcIntegerTypeSpec(dt);
  if (spec) {
    if (v.scope === "input" || v.scope === "inOut") {
      const check = checkIntegerOverflow(NumericalInterval.TOP, spec);
      return new NumericalInterval(check.minAllowed, check.maxAllowed);
    }
    return NumericalInterval.const(0);
  }
  if (dt === "REAL" || dt === "LREAL") {
    return v.scope === "input" || v.scope === "inOut" ? NumericalInterval.TOP : NumericalInterval.const(0);
  }
  return NumericalInterval.TOP;
}

function defaultKnownBitsForVar(v: PlcVariable, iv: NumericalInterval): KnownBitsValue {
  const bSpec = plcBitSpec(v.dataType);
  const width = bSpec?.width ?? 32;
  const signed = bSpec?.signed ?? false;
  if (Number.isFinite(iv.low) && Number.isFinite(iv.high)) {
    if (iv.low === iv.high && Number.isInteger(iv.low)) {
      return KnownBitsValue.const(BigInt(iv.low), width);
    }
    const met = KnownBitsValue.top(width).meetWithInterval(iv, signed);
    if (hasFiniteKnownBitsUpperBound(met, signed)) {
      return met;
    }
  }
  return KnownBitsValue.top(width);
}

// =============================================================================
// ReducedProductState & Domain Helpers
// =============================================================================

const productDomain = new ReducedProductDomain(32);
const knownBitsDomain = new KnownBitsDomain(32);

function withProductUpdates(
  state: ReducedProductState,
  updates: {
    intervals?: IntervalEnvironment;
    knownBits?: KnownBitsEnv;
    typestate?: TypestateState;
    isBottomState?: boolean;
  },
): ReducedProductState {
  return new ReducedProductState(
    updates.intervals ?? state.intervals,
    state.octagon.clone(),
    new Map(state.varIndices),
    new Map(state.arraySegments),
    updates.isBottomState ?? state.isBottomState,
    state.tvpi.clone(),
    state.memory.clone(),
    updates.knownBits ?? state.knownBits,
    updates.typestate ?? state.typestate,
  );
}

function setProductVar(
  state: ReducedProductState,
  name: string,
  iv: NumericalInterval,
  kb?: KnownBitsValue,
): ReducedProductState {
  if (iv.isBottom() || kb?.isBottom()) return productDomain.bottom();
  const nextIntervals = state.intervals.set(name, iv);
  const nextKb = kb ? state.knownBits.set(name, kb) : state.knownBits;
  return withProductUpdates(state, {
    intervals: nextIntervals,
    knownBits: nextKb,
  });
}

function getVarInterval(state: ReducedProductState, name: string): NumericalInterval {
  return state.intervals.get(name);
}

// =============================================================================
// Abstract Evaluation (NumericalInterval + KnownBitsValue) & Diagnostics
// =============================================================================

interface AbstractEvalResult {
  interval: NumericalInterval;
  bits: KnownBitsValue;
}

interface EvalContext {
  nonZeroVars: ReadonlySet<string>;
  intVars: ReadonlySet<string>;
  boolVars: ReadonlySet<string>;
  bitSpecs: ReadonlyMap<string, PlcVarBitSpec>;
  arrayMap: ReadonlyMap<string, ArrayBoundsSpec[]>;
  onDivByZero?: (range: PlcRange, divisorIv: NumericalInterval, definite: boolean, op: "/" | "MOD") => void;
  onArrayOob?: (range: PlcRange, arrayName: string, idxIv: NumericalInterval, bound: ArrayBoundsSpec) => void;
}

function isBooleanExpr(expr: PlcExpr, boolVars: ReadonlySet<string>): boolean {
  if (expr.kind === "literal") return expr.literalType === "bool";
  if (expr.kind === "identifier") return boolVars.has(expr.name);
  if (expr.kind === "member") {
    const prop = expr.property.toUpperCase();
    return prop === "Q" || prop === "Q1";
  }
  if (expr.kind === "unary" && expr.op === "NOT") {
    return isBooleanExpr(expr.argument, boolVars);
  }
  if (expr.kind === "binary") {
    if (
      expr.op === "=" ||
      expr.op === "<>" ||
      expr.op === "<" ||
      expr.op === "<=" ||
      expr.op === ">" ||
      expr.op === ">="
    ) {
      return true;
    }
    if (expr.op === "AND" || expr.op === "OR" || expr.op === "XOR") {
      return isBooleanExpr(expr.left, boolVars) && isBooleanExpr(expr.right, boolVars);
    }
  }
  return false;
}

function inferExprBitSpec(expr: PlcExpr, bitSpecs: ReadonlyMap<string, PlcVarBitSpec>): PlcVarBitSpec {
  if (expr.kind === "identifier") {
    return bitSpecs.get(expr.name) ?? { width: 32, signed: true, typeName: "DINT" };
  }
  if (expr.kind === "unary") {
    return inferExprBitSpec(expr.argument, bitSpecs);
  }
  if (expr.kind === "binary") {
    const l = expr.left.kind === "literal" ? undefined : inferExprBitSpec(expr.left, bitSpecs);
    const r = expr.right.kind === "literal" ? undefined : inferExprBitSpec(expr.right, bitSpecs);
    if (l && r) {
      return {
        width: Math.max(l.width, r.width),
        signed: l.signed && r.signed,
        typeName: l.width >= r.width ? l.typeName : r.typeName,
      };
    }
    return l ?? r ?? { width: 32, signed: false, typeName: "DWORD" };
  }
  if (expr.kind === "call") {
    const fn = expr.callee.trim().toUpperCase();
    const convMatch = /^[A-Z0-9_]+_TO_([A-Z0-9]+)$/.exec(fn);
    if (convMatch && convMatch[1]) {
      const targetSpec = plcBitSpec(convMatch[1]);
      if (targetSpec) return targetSpec;
    }
    const firstArg = expr.args[0]?.expr;
    if (firstArg) return inferExprBitSpec(firstArg, bitSpecs);
  }
  return { width: 32, signed: false, typeName: "DWORD" };
}

function makeLiteralBits(val: number | boolean, width: number): KnownBitsValue {
  if (typeof val === "boolean") {
    return KnownBitsValue.const(val ? 1n : 0n, width);
  }
  if (Number.isFinite(val) && Number.isInteger(val)) {
    return KnownBitsValue.const(BigInt(val), width);
  }
  return KnownBitsValue.top(width);
}

function checkArrayIndices(expr: PlcExpr, state: ReducedProductState, ctx: EvalContext): void {
  if (expr.kind !== "index") return;
  if (expr.array.kind !== "identifier") return;
  const dims = ctx.arrayMap.get(expr.array.name);
  if (!dims) return;
  for (let i = 0; i < Math.min(dims.length, expr.indices.length); i++) {
    const bound = dims[i];
    const idxExpr = expr.indices[i];
    if (!bound || !idxExpr) continue;
    const idxRes = evalPlcExprAbstract(idxExpr, state, ctx);
    if (
      !Number.isFinite(idxRes.interval.low) ||
      !Number.isFinite(idxRes.interval.high) ||
      idxRes.interval.low < bound.low ||
      idxRes.interval.high > bound.high
    ) {
      ctx.onArrayOob?.(expr.range, expr.array.name, idxRes.interval, bound);
    }
  }
}

function hasFiniteKnownBitsUpperBound(kb: KnownBitsValue, signed: boolean): boolean {
  if (kb.isTop() || kb.isBottom()) return false;
  const msbMask = 1n << BigInt(kb.width - 1);
  if (signed) {
    // Signed values only have a tighter-than-type bound from KnownBits if the sign bit is known 0 and another high bit is known 0
    return (kb.knownZero & msbMask) !== 0n;
  }
  return (kb.knownZero & msbMask) !== 0n;
}

function evalPlcExprAbstract(
  expr: PlcExpr,
  state: ReducedProductState,
  ctx: EvalContext,
  widthHint?: number,
): AbstractEvalResult {
  const defWidth = widthHint ?? 32;

  switch (expr.kind) {
    case "literal": {
      if (typeof expr.value === "number" && Number.isFinite(expr.value)) {
        return {
          interval: NumericalInterval.const(expr.value),
          bits: makeLiteralBits(expr.value, defWidth),
        };
      }
      if (typeof expr.value === "boolean") {
        return {
          interval: NumericalInterval.const(expr.value ? 1 : 0),
          bits: KnownBitsValue.const(expr.value ? 1n : 0n, 1),
        };
      }
      return { interval: NumericalInterval.TOP, bits: KnownBitsValue.top(defWidth) };
    }
    case "identifier": {
      let iv = getVarInterval(state, expr.name);
      const bSpec = ctx.bitSpecs.get(expr.name);
      const width = bSpec?.width ?? defWidth;
      const signed = bSpec?.signed ?? false;
      let kb = state.knownBits.get(expr.name);
      if (kb.width !== width && kb.isTop()) {
        kb = KnownBitsValue.top(width);
      }
      if (hasFiniteKnownBitsUpperBound(kb, signed)) {
        const kbIv = kb.toNumericalInterval(signed);
        if (Number.isFinite(kbIv.low) && Number.isFinite(kbIv.high)) {
          iv = iv.meet(kbIv);
        }
      } else if (
        Number.isFinite(iv.low) &&
        Number.isFinite(iv.high) &&
        Math.ceil(iv.low) <= Math.floor(iv.high) &&
        iv.low >= 0
      ) {
        const metKb = kb.meetWithInterval(iv, signed);
        if (hasFiniteKnownBitsUpperBound(metKb, signed)) {
          kb = metKb;
        }
      }
      return { interval: iv, bits: kb };
    }
    case "index": {
      checkArrayIndices(expr, state, ctx);
      if (expr.array.kind === "identifier") {
        const dims = ctx.arrayMap.get(expr.array.name);
        const elemType = dims?.[0]?.elementType;
        if (elemType) {
          const elemUpper = elemType.trim().toUpperCase();
          if (elemUpper === "BOOL") {
            return { interval: new NumericalInterval(0, 1), bits: KnownBitsValue.top(1) };
          }
          const elemSpec = plcIntegerTypeSpec(elemType);
          const elemBitSpec = plcBitSpec(elemType);
          if (elemSpec) {
            const ov = checkIntegerOverflow(NumericalInterval.TOP, elemSpec);
            return {
              interval: new NumericalInterval(ov.minAllowed, ov.maxAllowed),
              bits: KnownBitsValue.top(elemBitSpec?.width ?? defWidth),
            };
          }
        }
      }
      return { interval: NumericalInterval.TOP, bits: KnownBitsValue.top(defWidth) };
    }
    case "member": {
      evalPlcExprAbstract(expr.object, state, ctx, defWidth);
      const prop = expr.property.toUpperCase();
      if (prop === "Q" || prop === "Q1") {
        return { interval: new NumericalInterval(0, 1), bits: KnownBitsValue.top(1) };
      }
      return { interval: NumericalInterval.TOP, bits: KnownBitsValue.top(defWidth) };
    }
    case "unary": {
      const arg = evalPlcExprAbstract(expr.argument, state, ctx, defWidth);
      if (expr.op === "-") {
        return { interval: arg.interval.neg(), bits: arg.bits.neg() };
      }
      if (expr.op === "+") {
        return arg;
      }
      if (expr.op === "NOT") {
        if (isBooleanExpr(expr.argument, ctx.boolVars)) {
          return { interval: new NumericalInterval(0, 1), bits: KnownBitsValue.top(1) };
        }
        const spec = inferExprBitSpec(expr.argument, ctx.bitSpecs);
        const argAligned =
          arg.bits.width === spec.width
            ? arg.bits
            : KnownBitsValue.fromBits(arg.bits.knownZero, arg.bits.knownOne, spec.width, arg.bits.congruence);
        const resBits = argAligned.not();
        const resIv = resBits.toNumericalInterval(spec.signed);
        return { interval: resIv, bits: resBits };
      }
      return arg;
    }
    case "binary": {
      const exprSpec = inferExprBitSpec(expr, ctx.bitSpecs);
      const opWidth = expr.left.kind === "literal" || expr.right.kind === "literal" ? exprSpec.width : defWidth;
      const l = evalPlcExprAbstract(expr.left, state, ctx, opWidth);
      const r = evalPlcExprAbstract(expr.right, state, ctx, opWidth);

      switch (expr.op) {
        case "+": {
          const iv = l.interval.add(r.interval);
          if (Number.isFinite(iv.low) && Number.isFinite(iv.high)) {
            const bits = l.bits.add(r.bits);
            if (hasFiniteKnownBitsUpperBound(bits, exprSpec.signed)) {
              const kbIv = bits.toNumericalInterval(exprSpec.signed);
              const tightened = iv.meet(kbIv);
              return { interval: tightened.isBottom() ? iv : tightened, bits };
            }
          }
          return { interval: iv, bits: KnownBitsValue.top(exprSpec.width) };
        }
        case "-": {
          const iv = l.interval.sub(r.interval);
          if (Number.isFinite(iv.low) && Number.isFinite(iv.high)) {
            const bits = l.bits.sub(r.bits);
            if (hasFiniteKnownBitsUpperBound(bits, exprSpec.signed)) {
              const kbIv = bits.toNumericalInterval(exprSpec.signed);
              const tightened = iv.meet(kbIv);
              return { interval: tightened.isBottom() ? iv : tightened, bits };
            }
          }
          return { interval: iv, bits: KnownBitsValue.top(exprSpec.width) };
        }
        case "*":
          return {
            interval: l.interval.mul(r.interval),
            bits: KnownBitsValue.top(exprSpec.width),
          };
        case "/": {
          const guardedNonZero = expr.right.kind === "identifier" && ctx.nonZeroVars.has(expr.right.name);
          const divRes = l.interval.div(r.interval);
          if (!guardedNonZero && divRes.divisionByZero !== "never") {
            ctx.onDivByZero?.(expr.range, r.interval, divRes.divisionByZero === "definite", "/");
          }
          if (
            guardedNonZero &&
            expr.right.kind === "identifier" &&
            ctx.intVars.has(expr.right.name) &&
            r.interval.low <= 0 &&
            r.interval.high >= 0
          ) {
            let splitRes = NumericalInterval.BOTTOM;
            if (r.interval.low <= -1) {
              splitRes = splitRes.join(l.interval.div(new NumericalInterval(r.interval.low, -1)).result);
            }
            if (r.interval.high >= 1) {
              splitRes = splitRes.join(l.interval.div(new NumericalInterval(1, r.interval.high)).result);
            }
            return {
              interval: splitRes.isBottom() ? NumericalInterval.TOP : splitRes,
              bits: KnownBitsValue.top(exprSpec.width),
            };
          }
          return {
            interval: divRes.result.isBottom() ? NumericalInterval.TOP : divRes.result,
            bits: KnownBitsValue.top(exprSpec.width),
          };
        }
        case "MOD": {
          const guardedNonZero = expr.right.kind === "identifier" && ctx.nonZeroVars.has(expr.right.name);
          const divRes = l.interval.div(r.interval);
          if (!guardedNonZero && (divRes.divisionByZero !== "never" || (r.interval.low <= 0 && r.interval.high >= 0))) {
            const isDefinite = r.interval.low === 0 && r.interval.high === 0;
            ctx.onDivByZero?.(expr.range, r.interval, isDefinite, "MOD");
          }
          if (Number.isFinite(r.interval.high) && r.interval.high > 0) {
            const bound = Math.max(Math.abs(r.interval.low), Math.abs(r.interval.high));
            const iv =
              l.interval.low >= 0
                ? new NumericalInterval(0, bound - 1)
                : new NumericalInterval(-(bound - 1), bound - 1);
            return {
              interval: iv,
              bits: KnownBitsValue.top(exprSpec.width).meetWithInterval(iv, l.interval.low < 0),
            };
          }
          return { interval: NumericalInterval.TOP, bits: KnownBitsValue.top(exprSpec.width) };
        }
        case "**": {
          if (
            r.interval.low === r.interval.high &&
            Number.isInteger(r.interval.low) &&
            r.interval.low >= 0 &&
            r.interval.low <= 8 &&
            Number.isFinite(l.interval.low) &&
            Number.isFinite(l.interval.high)
          ) {
            const e = r.interval.low;
            const a = l.interval.low ** e;
            const b = l.interval.high ** e;
            const iv =
              e % 2 === 0 && l.interval.low <= 0 && l.interval.high >= 0
                ? new NumericalInterval(0, Math.max(a, b))
                : new NumericalInterval(Math.min(a, b), Math.max(a, b));
            return { interval: iv, bits: KnownBitsValue.top(exprSpec.width) };
          }
          return { interval: NumericalInterval.TOP, bits: KnownBitsValue.top(exprSpec.width) };
        }
        case "AND":
        case "OR":
        case "XOR": {
          if (isBooleanExpr(expr, ctx.boolVars)) {
            return { interval: new NumericalInterval(0, 1), bits: KnownBitsValue.top(1) };
          }
          const resBits =
            expr.op === "AND" ? l.bits.and(r.bits) : expr.op === "OR" ? l.bits.or(r.bits) : l.bits.xor(r.bits);
          const resIv = resBits.toNumericalInterval(exprSpec.signed);
          return { interval: resIv, bits: resBits };
        }
        case "=":
        case "<>":
        case "<":
        case "<=":
        case ">":
        case ">=":
          return { interval: new NumericalInterval(0, 1), bits: KnownBitsValue.top(1) };
      }
      return { interval: NumericalInterval.TOP, bits: KnownBitsValue.top(defWidth) };
    }
    case "call": {
      const fn = expr.callee.trim().toUpperCase();
      const argRes = expr.args.map((a) => evalPlcExprAbstract(a.expr, state, ctx, defWidth));
      const argIvs = argRes.map((r) => r.interval);

      if (fn === "SHL" && argRes.length >= 2) {
        const a = argRes[0];
        const s = argRes[1];
        if (a && s) {
          const spec = inferExprBitSpec(expr.args[0]?.expr ?? expr, ctx.bitSpecs);
          const resBits = a.bits.shl(s.bits);
          const resIv = resBits.toNumericalInterval(spec.signed);
          return { interval: resIv, bits: resBits };
        }
      }
      if (fn === "SHR" && argRes.length >= 2) {
        const a = argRes[0];
        const s = argRes[1];
        if (a && s) {
          const spec = inferExprBitSpec(expr.args[0]?.expr ?? expr, ctx.bitSpecs);
          const resBits = a.bits.shr(s.bits, spec.signed);
          const resIv = resBits.toNumericalInterval(spec.signed);
          return { interval: resIv, bits: resBits };
        }
      }

      const convMatch = /^[A-Z0-9_]+_TO_([A-Z0-9]+)$/.exec(fn);
      if (convMatch && convMatch[1] && argRes[0]) {
        const targetSpec = plcBitSpec(convMatch[1]);
        if (targetSpec) {
          const src = argRes[0];
          const resBits = KnownBitsValue.fromBits(
            src.bits.knownZero,
            src.bits.knownOne,
            targetSpec.width,
            src.bits.congruence,
          );
          const kbIv = resBits.toNumericalInterval(targetSpec.signed);
          const iv = src.interval.meet(kbIv);
          return { interval: iv.isBottom() ? kbIv : iv, bits: resBits };
        }
      }

      if (fn === "LIMIT" && argIvs.length >= 3) {
        const mn = argIvs[0] ?? NumericalInterval.TOP;
        const val = argIvs[1] ?? NumericalInterval.TOP;
        const mx = argIvs[2] ?? NumericalInterval.TOP;
        const low = Math.max(mn.low, Math.min(val.low, mx.high));
        const high = Math.min(mx.high, Math.max(val.high, mn.low));
        const iv = low <= high ? new NumericalInterval(low, high) : new NumericalInterval(mn.low, mx.high);
        return { interval: iv, bits: KnownBitsValue.top(defWidth).meetWithInterval(iv, iv.low < 0) };
      }
      if (fn === "MIN" && argIvs.length >= 2) {
        const a0 = argIvs[0] ?? NumericalInterval.TOP;
        const a1 = argIvs[1] ?? NumericalInterval.TOP;
        const iv = new NumericalInterval(Math.min(a0.low, a1.low), Math.min(a0.high, a1.high));
        return { interval: iv, bits: KnownBitsValue.top(defWidth) };
      }
      if (fn === "MAX" && argIvs.length >= 2) {
        const a0 = argIvs[0] ?? NumericalInterval.TOP;
        const a1 = argIvs[1] ?? NumericalInterval.TOP;
        const iv = new NumericalInterval(Math.max(a0.low, a1.low), Math.max(a0.high, a1.high));
        return { interval: iv, bits: KnownBitsValue.top(defWidth) };
      }
      if (fn === "ABS" && argIvs.length >= 1) {
        const a = argIvs[0] ?? NumericalInterval.TOP;
        const iv = a.low >= 0 ? a : a.high <= 0 ? a.neg() : new NumericalInterval(0, Math.max(-a.low, a.high));
        return { interval: iv, bits: KnownBitsValue.top(defWidth) };
      }
      if (fn === "SEL" && argIvs.length >= 3) {
        const a1 = argIvs[1] ?? NumericalInterval.TOP;
        const a2 = argIvs[2] ?? NumericalInterval.TOP;
        const r1 = argRes[1]?.bits ?? KnownBitsValue.top(defWidth);
        const r2 = argRes[2]?.bits ?? KnownBitsValue.top(defWidth);
        return { interval: a1.join(a2), bits: r1.join(r2) };
      }
      return { interval: NumericalInterval.TOP, bits: KnownBitsValue.top(defWidth) };
    }
  }
}

// =============================================================================
// Branch Condition Refinement (Intervals + KnownBits + Interlock Typestate)
// =============================================================================

function negateOp(op: PlcBinaryExpr["op"]): PlcBinaryExpr["op"] | undefined {
  switch (op) {
    case "<":
      return ">=";
    case "<=":
      return ">";
    case ">":
      return "<=";
    case ">=":
      return "<";
    case "=":
      return "<>";
    case "<>":
      return "=";
    default:
      return undefined;
  }
}

function flipOp(op: PlcBinaryExpr["op"]): PlcBinaryExpr["op"] | undefined {
  switch (op) {
    case "<":
      return ">";
    case "<=":
      return ">=";
    case ">":
      return "<";
    case ">=":
      return "<=";
    case "=":
      return "=";
    case "<>":
      return "<>";
    default:
      return undefined;
  }
}

interface SafetyBranchFacts {
  estopTripped: boolean;
  estopCleared: boolean;
  interlockArmed: boolean;
  interlockCleared: boolean;
}

function extractSafetyFactsFromCond(cond: PlcExpr, truth: boolean, facts: SafetyBranchFacts): void {
  if (cond.kind === "unary" && cond.op === "NOT") {
    extractSafetyFactsFromCond(cond.argument, !truth, facts);
    return;
  }
  if (cond.kind === "identifier") {
    if (isEstopVarName(cond.name)) {
      if (truth) facts.estopTripped = true;
      else facts.estopCleared = true;
    } else if (isInterlockVarName(cond.name)) {
      if (truth) facts.interlockArmed = true;
      else facts.interlockCleared = true;
    }
    return;
  }
  if (cond.kind === "binary") {
    if ((cond.op === "AND" && truth) || (cond.op === "OR" && !truth)) {
      extractSafetyFactsFromCond(cond.left, truth, facts);
      extractSafetyFactsFromCond(cond.right, truth, facts);
      return;
    }
    const effectiveOp = truth ? cond.op : negateOp(cond.op);
    if (effectiveOp === "=" || effectiveOp === "<>") {
      const checkPair = (idExpr: PlcExpr, litExpr: PlcExpr): void => {
        if (idExpr.kind !== "identifier" || litExpr.kind !== "literal") return;
        const isTrueVal = litExpr.value === true || litExpr.value === 1;
        const isFalseVal = litExpr.value === false || litExpr.value === 0;
        if (!isTrueVal && !isFalseVal) return;
        const assertedTrue = effectiveOp === "=" ? isTrueVal : isFalseVal;
        if (isEstopVarName(idExpr.name)) {
          if (assertedTrue) facts.estopTripped = true;
          else facts.estopCleared = true;
        } else if (isInterlockVarName(idExpr.name)) {
          if (assertedTrue) facts.interlockArmed = true;
          else facts.interlockCleared = true;
        }
      };
      checkPair(cond.left, cond.right);
      checkPair(cond.right, cond.left);
    }
  }
}

function applySafetyBranchFacts(
  ts: TypestateState,
  facts: SafetyBranchFacts,
  actuatorResIds: readonly string[],
  hasEstopVar: boolean,
  hasInterlockVar: boolean,
  tsDomain: TypestateDomain,
  estopGuaranteedFalse: boolean,
): TypestateState {
  if (actuatorResIds.length === 0) return ts;
  let nextTs = ts;

  for (const resId of actuatorResIds) {
    if (facts.estopTripped) {
      nextTs = tsDomain.transition(nextTs, resId, PLC_INTERLOCK_PROTOCOL, "trip_estop").state;
      continue;
    }
    if (facts.estopCleared) {
      nextTs = tsDomain.transition(nextTs, resId, PLC_INTERLOCK_PROTOCOL, "reset_estop").state;
      if (!hasInterlockVar) {
        nextTs = tsDomain.transition(nextTs, resId, PLC_INTERLOCK_PROTOCOL, "arm_interlock").state;
      }
    }
    if (facts.interlockArmed) {
      const canArm = !hasEstopVar || facts.estopCleared || estopGuaranteedFalse;
      if (canArm) {
        nextTs = tsDomain.transition(nextTs, resId, PLC_INTERLOCK_PROTOCOL, "arm_interlock").state;
      }
    }
    if (facts.interlockCleared) {
      const curStates = nextTs.getResource(resId)?.states;
      if (!curStates?.has("estop_tripped")) {
        nextTs = tsDomain.transition(nextTs, resId, PLC_INTERLOCK_PROTOCOL, "safe_stop").state;
      }
    }
  }
  return nextTs;
}

function refineStateByCondition(
  state: ReducedProductState,
  cond: PlcExpr,
  truth: boolean,
  ctx: EvalContext,
  safetyCfg?: {
    actuatorResIds: readonly string[];
    hasEstopVar: boolean;
    hasInterlockVar: boolean;
    estopVarNames: readonly string[];
    tsDomain: TypestateDomain;
  },
): ReducedProductState {
  if (state.isBottom()) return state;

  let curState = state;

  if (safetyCfg && safetyCfg.actuatorResIds.length > 0) {
    const facts: SafetyBranchFacts = {
      estopTripped: false,
      estopCleared: false,
      interlockArmed: false,
      interlockCleared: false,
    };
    extractSafetyFactsFromCond(cond, truth, facts);
    const estopGuaranteedFalse = safetyCfg.estopVarNames.every((en) => {
      const iv = getVarInterval(curState, en);
      return iv.low === 0 && iv.high === 0;
    });
    const nextTs = applySafetyBranchFacts(
      curState.typestate,
      facts,
      safetyCfg.actuatorResIds,
      safetyCfg.hasEstopVar,
      safetyCfg.hasInterlockVar,
      safetyCfg.tsDomain,
      estopGuaranteedFalse,
    );
    if (nextTs !== curState.typestate) {
      curState = withProductUpdates(curState, { typestate: nextTs });
    }
  }

  if (cond.kind === "unary" && cond.op === "NOT") {
    return refineStateByCondition(curState, cond.argument, !truth, ctx);
  }

  if (cond.kind === "binary") {
    if (cond.op === "AND" && truth) {
      const s1 = refineStateByCondition(curState, cond.left, true, ctx);
      return refineStateByCondition(s1, cond.right, true, ctx);
    }
    if (cond.op === "OR" && !truth) {
      const s1 = refineStateByCondition(curState, cond.left, false, ctx);
      return refineStateByCondition(s1, cond.right, false, ctx);
    }

    const effectiveOp = truth ? cond.op : negateOp(cond.op);
    if (!effectiveOp) return curState;

    // Bitmask branch refinement: (x AND mask) = expected
    if (effectiveOp === "=" && cond.left.kind === "binary" && cond.left.op === "AND") {
      const andExpr = cond.left;
      const expNum = extractConstNumber(cond.right);
      if (expNum !== undefined && andExpr.left.kind === "identifier" && !ctx.boolVars.has(andExpr.left.name)) {
        const maskNum = extractConstNumber(andExpr.right);
        if (maskNum !== undefined && Number.isInteger(maskNum) && Number.isInteger(expNum)) {
          const nextKb = knownBitsDomain.assumeBitmaskEqual(
            curState.knownBits,
            andExpr.left.name,
            BigInt(maskNum),
            BigInt(expNum),
          );
          if (knownBitsDomain.isBottom(nextKb)) return productDomain.bottom();
          return withProductUpdates(curState, { knownBits: nextKb });
        }
      }
    }

    let varName: string | undefined;
    let rhsExpr: PlcExpr | undefined;
    let op = effectiveOp;

    if (cond.left.kind === "identifier") {
      varName = cond.left.name;
      rhsExpr = cond.right;
    } else if (cond.right.kind === "identifier") {
      const flipped = flipOp(effectiveOp);
      if (flipped) {
        varName = cond.right.name;
        rhsExpr = cond.left;
        op = flipped;
      }
    }

    if (varName && rhsExpr) {
      const cur = getVarInterval(curState, varName);
      const bound = evalPlcExprAbstract(rhsExpr, curState, ctx).interval;
      const isInt = ctx.intVars.has(varName);
      const eps = isInt ? 1 : 0;

      let constraint: NumericalInterval | undefined;
      if (op === "<" && Number.isFinite(bound.high)) {
        constraint = new NumericalInterval(-Infinity, bound.high - eps);
      } else if (op === "<=" && Number.isFinite(bound.high)) {
        constraint = new NumericalInterval(-Infinity, bound.high);
      } else if (op === ">" && Number.isFinite(bound.low)) {
        constraint = new NumericalInterval(bound.low + eps, Infinity);
      } else if (op === ">=" && Number.isFinite(bound.low)) {
        constraint = new NumericalInterval(bound.low, Infinity);
      } else if (op === "=") {
        constraint = bound;
      } else if (op === "<>" && bound.low === bound.high && cur.low === bound.low && cur.high === bound.high) {
        return productDomain.bottom();
      }

      if (constraint) {
        const narrowed = cur.meet(constraint);
        if (narrowed.isBottom()) return productDomain.bottom();
        const bSpec = ctx.bitSpecs.get(varName);
        let nextKb = curState.knownBits.get(varName);
        if (bSpec && Number.isFinite(narrowed.low) && Number.isFinite(narrowed.high)) {
          nextKb = nextKb.meetWithInterval(narrowed, bSpec.signed);
          if (nextKb.isBottom()) return productDomain.bottom();
        }
        return setProductVar(curState, varName, narrowed, nextKb);
      }
    }
  }

  return curState;
}

function extractNonZeroGuards(cond: PlcExpr, truth: boolean, out: Set<string>): void {
  if (cond.kind === "unary" && cond.op === "NOT") {
    extractNonZeroGuards(cond.argument, !truth, out);
    return;
  }
  if (cond.kind !== "binary") return;
  if (cond.op === "AND" && truth) {
    extractNonZeroGuards(cond.left, true, out);
    extractNonZeroGuards(cond.right, true, out);
    return;
  }
  if (cond.op === "OR" && !truth) {
    extractNonZeroGuards(cond.left, false, out);
    extractNonZeroGuards(cond.right, false, out);
    return;
  }
  const effectiveOp = truth ? cond.op : negateOp(cond.op);
  if (!effectiveOp) return;

  const isZeroLit = (e: PlcExpr): boolean => e.kind === "literal" && e.value === 0;
  if (effectiveOp === "<>" || effectiveOp === ">" || effectiveOp === "<") {
    if (cond.left.kind === "identifier" && isZeroLit(cond.right)) {
      out.add(cond.left.name);
    } else if (cond.right.kind === "identifier" && isZeroLit(cond.left)) {
      out.add(cond.right.name);
    }
  }
}

// =============================================================================
// Unbounded WHILE / REPEAT Loop Watchdog Hazard Detection (PLC_UNBOUNDED_LOOP)
// =============================================================================

type DeltaSummary =
  | { kind: "delta"; min: number; max: number }
  | { kind: "assigned_const"; value: number | boolean }
  | { kind: "unknown" }
  | { kind: "unchanged" };

function stmtAlwaysExits(stmts: PlcStatement[]): boolean {
  for (const s of stmts) {
    if (s.kind === "exit" || s.kind === "return") return true;
    if (s.kind === "if" && s.elseStatements.length > 0) {
      const branches = [s.thenStatements, ...s.elsifs.map((e) => e.statements), s.elseStatements];
      if (branches.every((b) => stmtAlwaysExits(b))) return true;
    }
  }
  return false;
}

function combineSequentialDelta(a: DeltaSummary, b: DeltaSummary): DeltaSummary {
  if (a.kind === "unchanged") return b;
  if (b.kind === "unchanged") return a;
  if (b.kind === "assigned_const") return b;
  if (a.kind === "delta" && b.kind === "delta") {
    return { kind: "delta", min: a.min + b.min, max: a.max + b.max };
  }
  if (a.kind === "assigned_const" && typeof a.value === "number" && b.kind === "delta") {
    if (b.min === b.max) return { kind: "assigned_const", value: a.value + b.min };
  }
  return { kind: "unknown" };
}

function joinBranchDelta(a: DeltaSummary, b: DeltaSummary): DeltaSummary {
  if (a.kind === "unchanged" && b.kind === "unchanged") return { kind: "unchanged" };
  if (a.kind === "delta" && b.kind === "delta") {
    return { kind: "delta", min: Math.min(a.min, b.min), max: Math.max(a.max, b.max) };
  }
  if (a.kind === "delta" && b.kind === "unchanged") {
    return { kind: "delta", min: Math.min(a.min, 0), max: Math.max(a.max, 0) };
  }
  if (a.kind === "unchanged" && b.kind === "delta") {
    return { kind: "delta", min: Math.min(0, b.min), max: Math.max(0, b.max) };
  }
  if (a.kind === "assigned_const" && b.kind === "assigned_const" && a.value === b.value) {
    return a;
  }
  return { kind: "unknown" };
}

function extractConstNumber(expr: PlcExpr): number | undefined {
  if (expr.kind === "literal" && typeof expr.value === "number") return expr.value;
  if (expr.kind === "unary" && expr.op === "-") {
    const inner = extractConstNumber(expr.argument);
    return inner !== undefined ? -inner : undefined;
  }
  if (expr.kind === "unary" && expr.op === "+") {
    return extractConstNumber(expr.argument);
  }
  return undefined;
}

function analyzeVarDeltaInStatements(varName: string, stmts: PlcStatement[]): DeltaSummary {
  let acc: DeltaSummary = { kind: "unchanged" };
  for (const stmt of stmts) {
    if (stmt.kind === "exit" || stmt.kind === "return") {
      break;
    }
    if (stmt.kind === "assignment" && stmt.target.kind === "identifier" && stmt.target.name === varName) {
      const rhs = stmt.value;
      const constNum = extractConstNumber(rhs);
      if (constNum !== undefined) {
        acc = combineSequentialDelta(acc, { kind: "assigned_const", value: constNum });
      } else if (rhs.kind === "literal" && typeof rhs.value === "boolean") {
        acc = combineSequentialDelta(acc, { kind: "assigned_const", value: rhs.value });
      } else if (rhs.kind === "binary" && (rhs.op === "+" || rhs.op === "-")) {
        if (rhs.left.kind === "identifier" && rhs.left.name === varName) {
          const step = extractConstNumber(rhs.right);
          if (step !== undefined) {
            const signedStep = rhs.op === "+" ? step : -step;
            acc = combineSequentialDelta(acc, { kind: "delta", min: signedStep, max: signedStep });
            continue;
          }
        }
        if (rhs.op === "+" && rhs.right.kind === "identifier" && rhs.right.name === varName) {
          const step = extractConstNumber(rhs.left);
          if (step !== undefined) {
            acc = combineSequentialDelta(acc, { kind: "delta", min: step, max: step });
            continue;
          }
        }
        acc = { kind: "unknown" };
      } else {
        acc = { kind: "unknown" };
      }
    } else if (stmt.kind === "if") {
      const branchResults: DeltaSummary[] = [];
      if (!stmtAlwaysExits(stmt.thenStatements)) {
        branchResults.push(analyzeVarDeltaInStatements(varName, stmt.thenStatements));
      }
      for (const ei of stmt.elsifs) {
        if (!stmtAlwaysExits(ei.statements)) {
          branchResults.push(analyzeVarDeltaInStatements(varName, ei.statements));
        }
      }
      if (stmt.elseStatements.length > 0) {
        if (!stmtAlwaysExits(stmt.elseStatements)) {
          branchResults.push(analyzeVarDeltaInStatements(varName, stmt.elseStatements));
        }
      } else {
        branchResults.push({ kind: "unchanged" });
      }
      if (branchResults.length > 0) {
        let joined = branchResults[0] ?? { kind: "unchanged" as const };
        for (let i = 1; i < branchResults.length; i++) {
          const nextBranch = branchResults[i];
          if (nextBranch) joined = joinBranchDelta(joined, nextBranch);
        }
        acc = combineSequentialDelta(acc, joined);
      }
    } else if (stmt.kind === "for" || stmt.kind === "while" || stmt.kind === "repeat") {
      const inner = analyzeVarDeltaInStatements(varName, stmt.statements);
      if (inner.kind !== "unchanged") {
        acc = combineSequentialDelta(acc, joinBranchDelta(inner, { kind: "unchanged" }));
      }
    }
  }
  return acc;
}

function collectExprIdentifiers(expr: PlcExpr, out: Set<string>): void {
  switch (expr.kind) {
    case "identifier":
      out.add(expr.name);
      break;
    case "unary":
      collectExprIdentifiers(expr.argument, out);
      break;
    case "binary":
      collectExprIdentifiers(expr.left, out);
      collectExprIdentifiers(expr.right, out);
      break;
    case "member":
      collectExprIdentifiers(expr.object, out);
      break;
    case "index":
      collectExprIdentifiers(expr.array, out);
      for (const idx of expr.indices) collectExprIdentifiers(idx, out);
      break;
    case "call":
      for (const arg of expr.args) collectExprIdentifiers(arg.expr, out);
      break;
    case "literal":
      break;
  }
}

function isConditionConverging(
  continueCond: PlcExpr,
  body: PlcStatement[],
): { converging: boolean; reason?: string; variableName?: string } {
  if (stmtAlwaysExits(body)) {
    return { converging: true };
  }

  if (continueCond.kind === "literal" && continueCond.value === true) {
    return {
      converging: false,
      reason: "loop continuation condition is statically constant TRUE with no guaranteed EXIT/RETURN",
    };
  }
  if (continueCond.kind === "literal" && continueCond.value === false) {
    return { converging: true };
  }

  if (continueCond.kind === "unary" && continueCond.op === "NOT") {
    const inner = continueCond.argument;
    if (inner.kind === "literal" && inner.value === false) {
      return {
        converging: false,
        reason: "loop continuation condition is statically constant TRUE",
      };
    }
    if (inner.kind === "identifier") {
      const delta = analyzeVarDeltaInStatements(inner.name, body);
      if (delta.kind === "assigned_const" && delta.value === true) {
        return { converging: true, variableName: inner.name };
      }
      return {
        converging: false,
        variableName: inner.name,
        reason: `flag '${inner.name}' is not guaranteed to become TRUE on every iteration`,
      };
    }
    if (inner.kind === "binary") {
      const neg = negateOp(inner.op);
      if (neg) {
        return isConditionConverging({ ...inner, op: neg }, body);
      }
    }
  }

  if (continueCond.kind === "identifier") {
    const delta = analyzeVarDeltaInStatements(continueCond.name, body);
    if (delta.kind === "assigned_const" && delta.value === false) {
      return { converging: true, variableName: continueCond.name };
    }
    return {
      converging: false,
      variableName: continueCond.name,
      reason: `flag '${continueCond.name}' is not guaranteed to become FALSE on every iteration`,
    };
  }

  if (continueCond.kind === "binary") {
    if (continueCond.op === "AND") {
      const l = isConditionConverging(continueCond.left, body);
      if (l.converging) return l;
      const r = isConditionConverging(continueCond.right, body);
      if (r.converging) return r;
      return l;
    }
    if (continueCond.op === "OR") {
      const l = isConditionConverging(continueCond.left, body);
      const r = isConditionConverging(continueCond.right, body);
      if (l.converging && r.converging) return { converging: true };
      return l.converging ? r : l;
    }

    let lhsVar: string | undefined;
    let boundExpr: PlcExpr | undefined;
    let op: PlcBinaryExpr["op"] = continueCond.op;

    if (continueCond.left.kind === "identifier") {
      lhsVar = continueCond.left.name;
      boundExpr = continueCond.right;
    } else if (continueCond.right.kind === "identifier") {
      const flipped = flipOp(continueCond.op);
      if (flipped) {
        lhsVar = continueCond.right.name;
        boundExpr = continueCond.left;
        op = flipped;
      }
    }

    if (lhsVar && boundExpr) {
      const delta = analyzeVarDeltaInStatements(lhsVar, body);
      const boundVars = new Set<string>();
      collectExprIdentifiers(boundExpr, boundVars);
      let boundDeltaMin = 0;
      let boundDeltaMax = 0;
      let boundUnknown = false;
      for (const bv of boundVars) {
        const bd = analyzeVarDeltaInStatements(bv, body);
        if (bd.kind === "delta") {
          boundDeltaMin += bd.min;
          boundDeltaMax += bd.max;
        } else if (bd.kind !== "unchanged") {
          boundUnknown = true;
        }
      }

      if (op === "<" || op === "<=") {
        if (delta.kind === "delta" && !boundUnknown && delta.min > boundDeltaMax) {
          return { converging: true, variableName: lhsVar };
        }
        return {
          converging: false,
          variableName: lhsVar,
          reason:
            delta.kind === "unchanged"
              ? `loop variable '${lhsVar}' is never modified in loop body`
              : `loop variable '${lhsVar}' is not monotonically increasing toward upper bound`,
        };
      }
      if (op === ">" || op === ">=") {
        if (delta.kind === "delta" && !boundUnknown && delta.max < boundDeltaMin) {
          return { converging: true, variableName: lhsVar };
        }
        return {
          converging: false,
          variableName: lhsVar,
          reason:
            delta.kind === "unchanged"
              ? `loop variable '${lhsVar}' is never modified in loop body`
              : `loop variable '${lhsVar}' is not monotonically decreasing toward lower bound`,
        };
      }
      if (op === "<>") {
        if (
          delta.kind === "delta" &&
          delta.min === delta.max &&
          Math.abs(delta.min) === 1 &&
          !boundUnknown &&
          boundDeltaMin === 0 &&
          boundDeltaMax === 0
        ) {
          return { converging: true, variableName: lhsVar };
        }
        return {
          converging: false,
          variableName: lhsVar,
          reason: `loop variable '${lhsVar}' with '<>' termination guard is not provably converging`,
        };
      }
    }
  }

  return {
    converging: false,
    reason: "loop condition cannot be statically proven to converge within a PLC scan cycle",
  };
}

// =============================================================================
// CFG Lowering for Structured Text Statements (GenericCFG + FixpointSolver)
// =============================================================================

type PlcInstMeta =
  | { kind: "assign"; targetName: string; targetExpr: PlcExpr; value: PlcExpr; range: PlcRange }
  | { kind: "expr"; expr: PlcExpr; range: PlcRange }
  | { kind: "call"; callee: string; args: PlcCallArg[]; range: PlcRange }
  | { kind: "for_step"; varName: string; stepExpr: PlcExpr | undefined; range: PlcRange }
  | {
      kind: "reset_temps";
      temps: Array<{ name: string; init: NumericalInterval; kb: KnownBitsValue }>;
      scanResetActuators: string[];
      scanResetTimers: string[];
      estopInitTripped: boolean;
    };

function lowerStmtsToCfg(
  cfg: GenericCFG,
  stmts: PlcStatement[],
  currentBlockId: number,
  loopPreHeaderMap: Map<number, number>,
  loopExitId?: number,
): number {
  let cur = currentBlockId;
  for (const stmt of stmts) {
    const block = cfg.getBlock(cur);
    if (!block) break;
    switch (stmt.kind) {
      case "assignment": {
        const targetName = stmt.target.kind === "identifier" ? stmt.target.name : undefined;
        const meta: PlcInstMeta = targetName
          ? {
              kind: "assign",
              targetName,
              targetExpr: stmt.target,
              value: stmt.value,
              range: stmt.range,
            }
          : { kind: "expr", expr: stmt.value, range: stmt.range };
        block.addInstruction(
          cfg.createInstruction(targetName ? "assign" : "expr", targetName, [stmt.value], {
            startOffset: stmt.range.startOffset,
            endOffset: stmt.range.endOffset,
            plcMeta: meta,
          }),
        );
        if (stmt.target.kind === "index") {
          const idxMeta: PlcInstMeta = { kind: "expr", expr: stmt.target, range: stmt.target.range };
          block.addInstruction(
            cfg.createInstruction("expr", undefined, [stmt.target], {
              startOffset: stmt.target.range.startOffset,
              endOffset: stmt.target.range.endOffset,
              plcMeta: idxMeta,
            }),
          );
        }
        break;
      }
      case "if": {
        const mergeBlock = cfg.createBlock("if_merge");
        let condBlockId = cur;

        const branches: Array<{ cond: PlcExpr; body: PlcStatement[] }> = [
          { cond: stmt.condition, body: stmt.thenStatements },
          ...stmt.elsifs.map((ei) => ({ cond: ei.condition, body: ei.statements })),
        ];

        for (let i = 0; i < branches.length; i++) {
          const br = branches[i];
          const cBlock = cfg.getBlock(condBlockId);
          if (!br || !cBlock) continue;
          const condMeta: PlcInstMeta = { kind: "expr", expr: br.cond, range: br.cond.range };
          cBlock.addInstruction(
            cfg.createInstruction("cond", undefined, [br.cond], {
              startOffset: br.cond.range.startOffset,
              endOffset: br.cond.range.endOffset,
              plcMeta: condMeta,
            }),
          );

          const thenBlock = cfg.createBlock(`if_then_${i}`);
          const nextCondBlock = cfg.createBlock(i + 1 < branches.length ? `elsif_${i + 1}` : "if_else");

          cfg.addEdge(condBlockId, thenBlock.id, CFGEdgeKind.TrueBranch, br.cond);
          cfg.addEdge(condBlockId, nextCondBlock.id, CFGEdgeKind.FalseBranch, br.cond);

          const thenEnd = lowerStmtsToCfg(cfg, br.body, thenBlock.id, loopPreHeaderMap, loopExitId);
          cfg.addEdge(thenEnd, mergeBlock.id, CFGEdgeKind.Normal);
          condBlockId = nextCondBlock.id;
        }

        if (stmt.elseStatements.length > 0) {
          const elseEnd = lowerStmtsToCfg(cfg, stmt.elseStatements, condBlockId, loopPreHeaderMap, loopExitId);
          cfg.addEdge(elseEnd, mergeBlock.id, CFGEdgeKind.Normal);
        } else {
          cfg.addEdge(condBlockId, mergeBlock.id, CFGEdgeKind.Normal);
        }

        cur = mergeBlock.id;
        break;
      }
      case "case": {
        const selMeta: PlcInstMeta = { kind: "expr", expr: stmt.selector, range: stmt.selector.range };
        block.addInstruction(
          cfg.createInstruction("case", undefined, [stmt.selector], {
            startOffset: stmt.selector.range.startOffset,
            endOffset: stmt.selector.range.endOffset,
            plcMeta: selMeta,
          }),
        );
        const mergeBlock = cfg.createBlock("case_merge");
        for (let i = 0; i < stmt.cases.length; i++) {
          const caseItem = stmt.cases[i];
          if (!caseItem) continue;
          const arm = cfg.createBlock(`case_arm_${i}`);
          cfg.addEdge(cur, arm.id, CFGEdgeKind.Normal);
          const armEnd = lowerStmtsToCfg(cfg, caseItem.statements, arm.id, loopPreHeaderMap, loopExitId);
          cfg.addEdge(armEnd, mergeBlock.id, CFGEdgeKind.Normal);
        }
        if (stmt.elseStatements.length > 0) {
          const elseArm = cfg.createBlock("case_else");
          cfg.addEdge(cur, elseArm.id, CFGEdgeKind.Normal);
          const elseEnd = lowerStmtsToCfg(cfg, stmt.elseStatements, elseArm.id, loopPreHeaderMap, loopExitId);
          cfg.addEdge(elseEnd, mergeBlock.id, CFGEdgeKind.Normal);
        } else {
          cfg.addEdge(cur, mergeBlock.id, CFGEdgeKind.Normal);
        }
        cur = mergeBlock.id;
        break;
      }
      case "for": {
        const initMeta: PlcInstMeta = {
          kind: "assign",
          targetName: stmt.variable,
          targetExpr: { kind: "identifier", name: stmt.variable, range: stmt.range },
          value: stmt.start,
          range: stmt.range,
        };
        block.addInstruction(
          cfg.createInstruction("for_init", stmt.variable, [stmt.start], {
            startOffset: stmt.range.startOffset,
            endOffset: stmt.range.endOffset,
            plcMeta: initMeta,
          }),
        );

        loopPreHeaderMap.set(stmt.range.startOffset, cur);

        const header = cfg.createBlock("for_header");
        const body = cfg.createBlock("for_body");
        const exit = cfg.createBlock("for_exit");

        const loopCond: PlcExpr = {
          kind: "binary",
          op: "<=",
          left: { kind: "identifier", name: stmt.variable, range: stmt.range },
          right: stmt.end,
          range: stmt.range,
        };

        cfg.addEdge(cur, header.id, CFGEdgeKind.Normal);
        cfg.addEdge(header.id, body.id, CFGEdgeKind.TrueBranch, loopCond);
        cfg.addEdge(header.id, exit.id, CFGEdgeKind.FalseBranch, loopCond);

        const bodyEnd = lowerStmtsToCfg(cfg, stmt.statements, body.id, loopPreHeaderMap, exit.id);
        const stepMeta: PlcInstMeta = {
          kind: "for_step",
          varName: stmt.variable,
          stepExpr: stmt.step,
          range: stmt.range,
        };
        cfg.getBlock(bodyEnd)?.addInstruction(
          cfg.createInstruction("for_step", stmt.variable, stmt.step ? [stmt.step] : [1], {
            startOffset: stmt.range.startOffset,
            endOffset: stmt.range.endOffset,
            plcMeta: stepMeta,
          }),
        );
        cfg.addEdge(bodyEnd, header.id, CFGEdgeKind.Normal);
        cur = exit.id;
        break;
      }
      case "while": {
        loopPreHeaderMap.set(stmt.range.startOffset, cur);

        const header = cfg.createBlock("while_header");
        const body = cfg.createBlock("while_body");
        const exit = cfg.createBlock("while_exit");

        const condMeta: PlcInstMeta = { kind: "expr", expr: stmt.condition, range: stmt.condition.range };
        header.addInstruction(
          cfg.createInstruction("cond", undefined, [stmt.condition], {
            startOffset: stmt.condition.range.startOffset,
            endOffset: stmt.condition.range.endOffset,
            plcMeta: condMeta,
          }),
        );

        cfg.addEdge(cur, header.id, CFGEdgeKind.Normal);
        cfg.addEdge(header.id, body.id, CFGEdgeKind.TrueBranch, stmt.condition);
        cfg.addEdge(header.id, exit.id, CFGEdgeKind.FalseBranch, stmt.condition);

        const bodyEnd = lowerStmtsToCfg(cfg, stmt.statements, body.id, loopPreHeaderMap, exit.id);
        cfg.addEdge(bodyEnd, header.id, CFGEdgeKind.Normal);
        cur = exit.id;
        break;
      }
      case "repeat": {
        loopPreHeaderMap.set(stmt.range.startOffset, cur);

        const header = cfg.createBlock("repeat_body");
        const exit = cfg.createBlock("repeat_exit");

        cfg.addEdge(cur, header.id, CFGEdgeKind.Normal);
        const bodyEnd = lowerStmtsToCfg(cfg, stmt.statements, header.id, loopPreHeaderMap, exit.id);

        const condMeta: PlcInstMeta = { kind: "expr", expr: stmt.condition, range: stmt.condition.range };
        cfg.getBlock(bodyEnd)?.addInstruction(
          cfg.createInstruction("cond", undefined, [stmt.condition], {
            startOffset: stmt.condition.range.startOffset,
            endOffset: stmt.condition.range.endOffset,
            plcMeta: condMeta,
          }),
        );

        cfg.addEdge(bodyEnd, exit.id, CFGEdgeKind.TrueBranch, stmt.condition);
        cfg.addEdge(bodyEnd, header.id, CFGEdgeKind.FalseBranch, stmt.condition);
        cur = exit.id;
        break;
      }
      case "exit": {
        if (loopExitId !== undefined) {
          cfg.addEdge(cur, loopExitId, CFGEdgeKind.Normal);
          const dead = cfg.createBlock("after_exit");
          cur = dead.id;
        }
        break;
      }
      case "call": {
        const callMeta: PlcInstMeta = {
          kind: "call",
          callee: stmt.callee,
          args: stmt.args,
          range: stmt.range,
        };
        block.addInstruction(
          cfg.createInstruction(
            "call",
            stmt.callee,
            stmt.args.map((a) => a.expr),
            {
              startOffset: stmt.range.startOffset,
              endOffset: stmt.range.endOffset,
              plcMeta: callMeta,
            },
          ),
        );
        break;
      }
      case "return":
      case "empty":
        break;
    }
  }
  return cur;
}

// =============================================================================
// Collect Numeric Thresholds from ST AST for Precise Widening
// =============================================================================

function collectThresholdsFromExpr(expr: PlcExpr, out: Set<number>): void {
  switch (expr.kind) {
    case "literal":
      if (typeof expr.value === "number" && Number.isFinite(expr.value)) {
        out.add(expr.value);
        out.add(expr.value - 1);
        out.add(expr.value + 1);
      }
      break;
    case "unary":
      collectThresholdsFromExpr(expr.argument, out);
      break;
    case "binary":
      collectThresholdsFromExpr(expr.left, out);
      collectThresholdsFromExpr(expr.right, out);
      break;
    case "call":
      for (const a of expr.args) collectThresholdsFromExpr(a.expr, out);
      break;
    case "index":
      collectThresholdsFromExpr(expr.array, out);
      for (const i of expr.indices) collectThresholdsFromExpr(i, out);
      break;
    case "member":
      collectExprIdentifiers(expr.object, new Set());
      collectThresholdsFromExpr(expr.object, out);
      break;
    case "identifier":
      break;
  }
}

function collectThresholdsFromStmts(stmts: PlcStatement[], out: Set<number>): void {
  for (const s of stmts) {
    switch (s.kind) {
      case "assignment":
        collectThresholdsFromExpr(s.value, out);
        break;
      case "if":
        collectThresholdsFromExpr(s.condition, out);
        collectThresholdsFromStmts(s.thenStatements, out);
        for (const ei of s.elsifs) {
          collectThresholdsFromExpr(ei.condition, out);
          collectThresholdsFromStmts(ei.statements, out);
        }
        collectThresholdsFromStmts(s.elseStatements, out);
        break;
      case "case":
        collectThresholdsFromExpr(s.selector, out);
        for (const c of s.cases) collectThresholdsFromStmts(c.statements, out);
        collectThresholdsFromStmts(s.elseStatements, out);
        break;
      case "for":
        collectThresholdsFromExpr(s.start, out);
        collectThresholdsFromExpr(s.end, out);
        if (s.step) collectThresholdsFromExpr(s.step, out);
        collectThresholdsFromStmts(s.statements, out);
        break;
      case "while":
      case "repeat":
        collectThresholdsFromExpr(s.condition, out);
        collectThresholdsFromStmts(s.statements, out);
        break;
      case "call":
        for (const a of s.args) collectThresholdsFromExpr(a.expr, out);
        break;
      case "return":
      case "exit":
      case "empty":
        break;
    }
  }
}

// =============================================================================
// Safety Interlock & Timer Expression Helpers
// =============================================================================

function rhsHasInlineSafetyGate(rhs: PlcExpr, hasEstopVar: boolean, estopGuaranteedFalse: boolean): boolean {
  const facts: SafetyBranchFacts = {
    estopTripped: false,
    estopCleared: false,
    interlockArmed: false,
    interlockCleared: false,
  };
  extractSafetyFactsFromCond(rhs, true, facts);
  if (facts.estopTripped) return false;
  if (hasEstopVar) {
    if (!facts.estopCleared && !estopGuaranteedFalse) return false;
    return facts.interlockArmed || facts.estopCleared;
  }
  return facts.interlockArmed;
}

function parseTimerDurationMs(expr: PlcExpr): number | undefined {
  if (expr.kind === "literal") {
    if (typeof expr.value === "number") return expr.value;
    if (expr.literalType === "time") {
      const m = /^T(?:IME)?#(-?\d+(?:\.\d+)?)(ms|s|m|h|d)?$/i.exec(expr.raw.trim());
      if (!m || !m[1]) return undefined;
      const val = parseFloat(m[1]);
      const unit = (m[2] ?? "ms").toLowerCase();
      if (unit === "ms") return val;
      if (unit === "s") return val * 1000;
      if (unit === "m") return val * 60000;
      if (unit === "h") return val * 3600000;
      if (unit === "d") return val * 86400000;
    }
  }
  return undefined;
}

function collectTimerMemberReads(
  expr: PlcExpr,
  timerNames: ReadonlySet<string>,
  out: Array<{ timer: string; prop: string; range: PlcRange }>,
): void {
  switch (expr.kind) {
    case "member":
      if (expr.object.kind === "identifier" && timerNames.has(expr.object.name)) {
        const prop = expr.property.toUpperCase();
        if (prop === "Q" || prop === "ET") {
          out.push({ timer: expr.object.name, prop, range: expr.range });
        }
      }
      collectTimerMemberReads(expr.object, timerNames, out);
      break;
    case "unary":
      collectTimerMemberReads(expr.argument, timerNames, out);
      break;
    case "binary":
      collectTimerMemberReads(expr.left, timerNames, out);
      collectTimerMemberReads(expr.right, timerNames, out);
      break;
    case "index":
      collectTimerMemberReads(expr.array, timerNames, out);
      for (const idx of expr.indices) collectTimerMemberReads(idx, timerNames, out);
      break;
    case "call":
      for (const a of expr.args) collectTimerMemberReads(a.expr, timerNames, out);
      break;
    case "identifier":
    case "literal":
      break;
  }
}

function collectAllActuatorsInStmts(stmts: PlcStatement[], out: Set<string>): void {
  for (const s of stmts) {
    if (s.kind === "assignment" && s.target.kind === "identifier" && isSafetyActuatorName(s.target.name)) {
      out.add(s.target.name);
    } else if (s.kind === "if") {
      collectAllActuatorsInStmts(s.thenStatements, out);
      for (const ei of s.elsifs) collectAllActuatorsInStmts(ei.statements, out);
      collectAllActuatorsInStmts(s.elseStatements, out);
    } else if (s.kind === "case") {
      for (const c of s.cases) collectAllActuatorsInStmts(c.statements, out);
      collectAllActuatorsInStmts(s.elseStatements, out);
    } else if (s.kind === "for" || s.kind === "while" || s.kind === "repeat") {
      collectAllActuatorsInStmts(s.statements, out);
    }
  }
}

function collectLoopCandidates(
  stmts: PlcStatement[],
  pouName: string,
  loopPreHeaderMap: Map<number, number>,
  summary: { blockExitStates: Map<number, ReducedProductState> },
  emit: (diag: PlcVerificationDiagnostic) => void,
  outCandidates: LoopCandidateInfo[],
  unboundedLoops: Array<{
    stmt: PlcStatement;
    variableName?: string | undefined;
    reason?: string | undefined;
    siteKey: string;
  }>,
): void {
  for (const stmt of stmts) {
    if (stmt.kind === "while") {
      const res = isConditionConverging(stmt.condition, stmt.statements);
      const preHeaderId = loopPreHeaderMap.get(stmt.range.startOffset);
      const preExitState = preHeaderId !== undefined ? summary.blockExitStates.get(preHeaderId) : undefined;
      const preMap = new Map<string, { low: number; high: number }>();
      if (preExitState && !preExitState.isBottom()) {
        for (const [vn, iv] of preExitState.intervals.entries()) {
          preMap.set(vn, { low: iv.low, high: iv.high });
        }
      }

      if (!res.converging) {
        unboundedLoops.push({
          stmt,
          variableName: res.variableName,
          reason: res.reason,
          siteKey: makeSiteKey("loop", stmt.range),
        });
      }

      outCandidates.push({
        stmt,
        pouName,
        preLoopIntervals: preMap,
        unboundedHazard: res.converging ? undefined : { variableName: res.variableName, reason: res.reason },
      });

      collectLoopCandidates(stmt.statements, pouName, loopPreHeaderMap, summary, emit, outCandidates, unboundedLoops);
    } else if (stmt.kind === "repeat") {
      const continueCond: PlcExpr = {
        kind: "unary",
        op: "NOT",
        argument: stmt.condition,
        range: stmt.condition.range,
      };
      const res = isConditionConverging(continueCond, stmt.statements);
      if (!res.converging) {
        emit({
          code: "PLC_UNBOUNDED_LOOP",
          severity: "error",
          message: `Unbounded REPEAT..UNTIL loop scan-cycle watchdog hazard in POU '${pouName}': ${res.reason ?? "non-converging condition"}.`,
          pouName,
          variableName: res.variableName,
          line: stmt.range.startLine,
          column: stmt.range.startColumn,
          range: stmt.range,
        });
      }
      collectLoopCandidates(stmt.statements, pouName, loopPreHeaderMap, summary, emit, outCandidates, unboundedLoops);
    } else if (stmt.kind === "for") {
      const preHeaderId = loopPreHeaderMap.get(stmt.range.startOffset);
      const preExitState = preHeaderId !== undefined ? summary.blockExitStates.get(preHeaderId) : undefined;
      const preMap = new Map<string, { low: number; high: number }>();
      if (preExitState && !preExitState.isBottom()) {
        for (const [vn, iv] of preExitState.intervals.entries()) {
          preMap.set(vn, { low: iv.low, high: iv.high });
        }
      }
      outCandidates.push({
        stmt,
        pouName,
        preLoopIntervals: preMap,
      });
      collectLoopCandidates(stmt.statements, pouName, loopPreHeaderMap, summary, emit, outCandidates, unboundedLoops);
    } else if (stmt.kind === "if") {
      collectLoopCandidates(
        stmt.thenStatements,
        pouName,
        loopPreHeaderMap,
        summary,
        emit,
        outCandidates,
        unboundedLoops,
      );
      for (const ei of stmt.elsifs) {
        collectLoopCandidates(ei.statements, pouName, loopPreHeaderMap, summary, emit, outCandidates, unboundedLoops);
      }
      collectLoopCandidates(
        stmt.elseStatements,
        pouName,
        loopPreHeaderMap,
        summary,
        emit,
        outCandidates,
        unboundedLoops,
      );
    } else if (stmt.kind === "case") {
      for (const c of stmt.cases) {
        collectLoopCandidates(c.statements, pouName, loopPreHeaderMap, summary, emit, outCandidates, unboundedLoops);
      }
      collectLoopCandidates(
        stmt.elseStatements,
        pouName,
        loopPreHeaderMap,
        summary,
        emit,
        outCandidates,
        unboundedLoops,
      );
    }
  }
}

// =============================================================================
// Main Verifier Entry Point
// =============================================================================

/**
 * Verifies IEC 61131-3 Structured Text (or PLCopen XML containing ST POUs)
 * using abstract interpretation (`GenericCFG`, `FixpointSolver`, `KnownBitsDomain`,
 * `TypestateDomain`), Level 2 CHC CEGAR (`runCegarRefinement`), and inline ST contracts
 * (`DpllTSolver`).
 */
export function verifyPlcStructuredText(source: string, options?: PlcVerificationOptions): PlcVerificationResult {
  const project = parsePlcopen(source);
  const pous: PlcPou[] = [...project.pous];

  if (pous.length === 0 && source.trim().length > 0) {
    const stBody = parseStructuredTextStatements(source);
    const firstStmt = stBody.statements[0];
    if (firstStmt) {
      pous.push({
        name: "AnonymousST",
        pouType: "program",
        variables: [],
        body: { kind: "ST", st: stBody },
        range: firstStmt.range,
      });
    }
  }

  const parsedContracts = parseStContracts(source);
  const contractsByPou = attachContractsToPous(parsedContracts, pous);

  const diagnostics: PlcVerificationDiagnostic[] = [];
  const emittedKeys = new Set<string>();
  const variableIntervals = new Map<string, NumericalInterval>();
  const knownBitsOut = new Map<string, KnownBitsValue>();
  const allCegarOutcomes: CegarRefinementReport["outcomes"] = [];
  let cegarGreenCount = 0;
  let cegarRedCount = 0;
  let cegarOrangeCount = 0;
  let totalBlocks = 0;
  let totalEdges = 0;

  const emit = (diag: PlcVerificationDiagnostic): void => {
    const key = `${diag.code}:${diag.pouName}:${diag.variableName ?? ""}:${diag.line}:${diag.message}`;
    if (emittedKeys.has(key)) return;
    emittedKeys.add(key);
    diagnostics.push(diag);
  };

  for (const pou of pous) {
    const stmts = pou.body.st?.statements ?? [];
    const pouContracts = contractsByPou.get(pou.name) ?? {
      pouRequires: [],
      pouEnsures: [],
      loopDecreases: new Map<number, PlcStContract[]>(),
      unattached: [],
    };

    // 1. Build variable type maps, bit-width specs, array bounds, interlock/timer resources
    const varSpecs = new Map<string, { spec: IntegerBitWidthSpec; typeName: string }>();
    const bitSpecs = new Map<string, PlcVarBitSpec>();
    const arrayMap = new Map<string, ArrayBoundsSpec[]>();
    const intVarNames = new Set<string>();
    const boolVarNames = new Set<string>();
    const timerVarNames = new Set<string>();
    const actuatorNames = new Set<string>();
    const estopVarNames: string[] = [];
    let hasInterlockVar = false;

    const tempInits: Array<{ name: string; init: NumericalInterval; kb: KnownBitsValue }> = [];
    let initEnv = new IntervalEnvironment();
    let initKb = KnownBitsEnv.top(32);

    for (const v of pou.variables) {
      const dtUpper = v.dataType.trim().toUpperCase();
      const spec = plcIntegerTypeSpec(v.dataType);
      if (spec) {
        varSpecs.set(v.name, { spec, typeName: dtUpper });
        intVarNames.add(v.name);
      }
      const bSpec = plcBitSpec(v.dataType);
      if (bSpec) {
        bitSpecs.set(v.name, bSpec);
      }
      if (dtUpper === "BOOL") {
        boolVarNames.add(v.name);
      }
      if (dtUpper === "TON" || dtUpper === "TOF") {
        timerVarNames.add(v.name);
      }
      const dims = parseArrayDimensions(v.dataType);
      if (dims) {
        arrayMap.set(v.name, dims);
      }
      if (isSafetyActuatorName(v.name)) {
        actuatorNames.add(v.name);
      }
      if (isEstopVarName(v.name)) {
        estopVarNames.push(v.name);
      }
      if (isInterlockVarName(v.name)) {
        hasInterlockVar = true;
      }

      const override = options?.inputIntervals?.[v.name];
      const iv = override ? new NumericalInterval(override.low, override.high) : defaultIntervalForVar(v);
      const kb = defaultKnownBitsForVar(v, iv);
      initEnv = initEnv.set(v.name, iv);
      initKb = initKb.set(v.name, kb);
      if (v.scope === "temp") {
        tempInits.push({ name: v.name, init: iv, kb });
      }
    }

    collectAllActuatorsInStmts(stmts, actuatorNames);
    const actuatorResIds = Array.from(actuatorNames).map((n) => `${SAFETY_RES_PREFIX}${n}`);
    const timerResIds = Array.from(timerVarNames).map((n) => `${TIMER_RES_PREFIX}${n}`);
    const hasEstopVar = estopVarNames.length > 0;

    if (options?.inputIntervals) {
      for (const [k, b] of Object.entries(options.inputIntervals)) {
        if (!pou.variables.some((v) => v.name === k)) {
          const iv = new NumericalInterval(b.low, b.high);
          initEnv = initEnv.set(k, iv);
          initKb = initKb.set(k, KnownBitsValue.top(32).meetWithInterval(iv, iv.low < 0));
        }
      }
    }

    const baseCtx: EvalContext = {
      nonZeroVars: new Set(),
      intVars: intVarNames,
      boolVars: boolVarNames,
      bitSpecs,
      arrayMap,
    };

    const tsDomain = new TypestateDomain([PLC_INTERLOCK_PROTOCOL, PLC_TIMER_PROTOCOL]);
    let initTs = tsDomain.empty();

    const estopInitTripped = estopVarNames.some((en) => {
      const iv = initEnv.get(en);
      return iv.low === 1 && iv.high === 1;
    });
    for (const resId of actuatorResIds) {
      initTs = tsDomain.initResource(initTs, resId, PLC_INTERLOCK_PROTOCOL, [
        estopInitTripped ? "estop_tripped" : "safe_disabled",
      ]);
    }
    for (const tResId of timerResIds) {
      initTs = tsDomain.initResource(initTs, tResId, PLC_TIMER_PROTOCOL, ["uninitialized"]);
    }

    // Seed initial state and refine by POU `requires` contracts
    let initialState = new ReducedProductState(
      initEnv,
      new Float64OctagonDBM(32),
      new Map(),
      new Map(),
      false,
      undefined,
      undefined,
      initKb,
      initTs,
    );

    const requiresNonZero = new Set<string>();
    const safetyCfg = {
      actuatorResIds,
      hasEstopVar,
      hasInterlockVar,
      estopVarNames,
      tsDomain,
    };

    for (const req of pouContracts.pouRequires) {
      if (req.expr) {
        extractNonZeroGuards(req.expr, true, requiresNonZero);
        const refined = refineStateByCondition(initialState, req.expr, true, baseCtx, safetyCfg);
        if (!refined.isBottom()) {
          initialState = refined;
        }
      }
    }

    // 2. Lower POU body to GenericCFG
    const cfg = new GenericCFG();
    const entryBlock = cfg.createBlock("pou_entry");
    const scanHeader = cfg.createBlock("scan_header");
    cfg.addEdge(entryBlock.id, scanHeader.id, CFGEdgeKind.Normal);

    const resetMeta: PlcInstMeta = {
      kind: "reset_temps",
      temps: tempInits,
      scanResetActuators: actuatorResIds,
      scanResetTimers: timerResIds,
      estopInitTripped,
    };
    scanHeader.addInstruction(cfg.createInstruction("reset_temps", undefined, undefined, { plcMeta: resetMeta }));

    const loopPreHeaderMap = new Map<number, number>();
    const bodyExitId = lowerStmtsToCfg(cfg, stmts, scanHeader.id, loopPreHeaderMap);
    const pouExitBlock = cfg.createBlock("pou_exit");
    cfg.addEdge(bodyExitId, pouExitBlock.id, CFGEdgeKind.Normal);
    cfg.exitBlockIds.add(pouExitBlock.id);

    const enableCyclic = options?.cyclicScanModel ?? true;
    if (enableCyclic && (pou.pouType === "program" || pou.pouType === "functionBlock")) {
      cfg.addEdge(bodyExitId, scanHeader.id, CFGEdgeKind.Normal);
    }

    totalBlocks += cfg.blocks.size;
    totalEdges += cfg.edges.length;

    // 3. Phase 1: Compute converged fixpoint via FixpointSolver
    const thresholdSet = new Set<number>([-32768, -1, 0, 1, 7, 10, 15, 100, 255, 1000, 32767, 65535]);
    collectThresholdsFromStmts(stmts, thresholdSet);
    const thresholds = Array.from(thresholdSet).sort((a, b) => a - b);

    const applyInstruction = (
      inst: CFGInstruction,
      inState: ReducedProductState,
      evalCtx: EvalContext,
      reportInterlock?: (diag: PlcVerificationDiagnostic) => void,
    ): ReducedProductState => {
      if (inState.isBottom()) return inState;
      const meta = inst.metadata?.["plcMeta"] as PlcInstMeta | undefined;
      if (!meta) return inState;

      if (meta.kind === "reset_temps") {
        let next = inState;
        for (const t of meta.temps) {
          next = setProductVar(next, t.name, t.init, t.kb);
        }
        let nextTs = next.typestate;
        for (const aRes of meta.scanResetActuators) {
          const estopTrippedNow = estopVarNames.some((en) => {
            const iv = getVarInterval(next, en);
            return iv.low === 1 && iv.high === 1;
          });
          nextTs = tsDomain.initResource(nextTs, aRes, PLC_INTERLOCK_PROTOCOL, [
            estopTrippedNow || meta.estopInitTripped ? "estop_tripped" : "safe_disabled",
          ]);
        }
        for (const tRes of meta.scanResetTimers) {
          nextTs = tsDomain.transition(nextTs, tRes, PLC_TIMER_PROTOCOL, "scan_begin").state;
        }
        return withProductUpdates(next, { typestate: nextTs });
      }

      if (meta.kind === "assign") {
        // Check timer member reads on RHS (e.g. Out := T1.Q)
        if (timerVarNames.size > 0) {
          const reads: Array<{ timer: string; prop: string; range: PlcRange }> = [];
          collectTimerMemberReads(meta.value, timerVarNames, reads);
          let tsAfterRead = inState.typestate;
          for (const rd of reads) {
            const tr = tsDomain.transition(
              tsAfterRead,
              `${TIMER_RES_PREFIX}${rd.timer}`,
              PLC_TIMER_PROTOCOL,
              "read_output",
            );
            tsAfterRead = tr.state;
            if (reportInterlock) {
              for (const v of tr.violations) {
                reportInterlock({
                  code: "PLC_INTERLOCK_VIOLATION",
                  severity: "error",
                  message: `Timer protocol anomaly in POU '${pou.name}': ${v.message}`,
                  pouName: pou.name,
                  variableName: rd.timer,
                  line: rd.range.startLine,
                  column: rd.range.startColumn,
                  range: rd.range,
                });
              }
            }
          }
          if (tsAfterRead !== inState.typestate) {
            inState = withProductUpdates(inState, { typestate: tsAfterRead });
          }
        }

        const targetBitSpec = bitSpecs.get(meta.targetName);
        const evalRes = evalPlcExprAbstract(meta.value, inState, evalCtx, targetBitSpec?.width);
        let rhsIv = evalRes.interval;
        let rhsKb = evalRes.bits;

        if (targetBitSpec && rhsKb.width !== targetBitSpec.width) {
          rhsKb = KnownBitsValue.fromBits(rhsKb.knownZero, rhsKb.knownOne, targetBitSpec.width, rhsKb.congruence);
          if (hasFiniteKnownBitsUpperBound(rhsKb, targetBitSpec.signed)) {
            const kbIv = rhsKb.toNumericalInterval(targetBitSpec.signed);
            if (Number.isFinite(kbIv.low) && Number.isFinite(kbIv.high)) {
              const met = rhsIv.meet(kbIv);
              if (!met.isBottom()) rhsIv = met;
            }
          } else if (!Number.isFinite(rhsIv.low) || !Number.isFinite(rhsIv.high)) {
            rhsKb = KnownBitsValue.top(targetBitSpec.width);
          }
        }

        let nextTs = inState.typestate;

        // Track ESTOP / Interlock state changes via assignment
        if (isEstopVarName(meta.targetName)) {
          for (const resId of actuatorResIds) {
            if (rhsIv.low === 1 && rhsIv.high === 1) {
              nextTs = tsDomain.transition(nextTs, resId, PLC_INTERLOCK_PROTOCOL, "trip_estop").state;
            } else if (rhsIv.low === 0 && rhsIv.high === 0) {
              nextTs = tsDomain.transition(nextTs, resId, PLC_INTERLOCK_PROTOCOL, "reset_estop").state;
            }
          }
        } else if (isInterlockVarName(meta.targetName)) {
          for (const resId of actuatorResIds) {
            if (rhsIv.low === 0 && rhsIv.high === 0) {
              nextTs = tsDomain.transition(nextTs, resId, PLC_INTERLOCK_PROTOCOL, "safe_stop").state;
            }
          }
        }

        // Check safety interlock on actuator write
        if (isSafetyActuatorName(meta.targetName)) {
          const resId = `${SAFETY_RES_PREFIX}${meta.targetName}`;
          const isDeenergize = rhsIv.low === 0 && rhsIv.high === 0;
          if (isDeenergize) {
            nextTs = tsDomain.transition(nextTs, resId, PLC_INTERLOCK_PROTOCOL, "safe_stop").state;
          } else {
            const estopGuaranteedFalse = estopVarNames.every((en) => {
              const iv = getVarInterval(inState, en);
              return iv.low === 0 && iv.high === 0;
            });
            const curActStates = nextTs.getResource(resId)?.states;
            if (
              !curActStates?.has("estop_tripped") &&
              rhsHasInlineSafetyGate(meta.value, hasEstopVar, estopGuaranteedFalse)
            ) {
              nextTs = tsDomain.transition(nextTs, resId, PLC_INTERLOCK_PROTOCOL, "arm_interlock").state;
            }
            const tr = tsDomain.transition(nextTs, resId, PLC_INTERLOCK_PROTOCOL, "drive_actuator");
            nextTs = tr.state;
            if (reportInterlock) {
              for (const viol of tr.violations) {
                reportInterlock({
                  code: "PLC_INTERLOCK_VIOLATION",
                  severity: viol.kind === "definite" ? "error" : "warning",
                  message: `Safety interlock violation in POU '${pou.name}': ${viol.message}`,
                  pouName: pou.name,
                  variableName: meta.targetName,
                  line: meta.range.startLine,
                  column: meta.range.startColumn,
                  range: meta.range,
                });
              }
            }
          }
        }

        const updated = setProductVar(inState, meta.targetName, rhsIv, rhsKb);
        return nextTs !== updated.typestate ? withProductUpdates(updated, { typestate: nextTs }) : updated;
      }

      if (meta.kind === "call") {
        let cur = inState;
        for (const arg of meta.args) {
          evalPlcExprAbstract(arg.expr, cur, evalCtx);
        }
        const calleeVar = pou.variables.find((pv) => pv.name === meta.callee);
        const calleeDt = calleeVar?.dataType.trim().toUpperCase() ?? "";
        const isTimer =
          calleeDt === "TON" ||
          calleeDt === "TOF" ||
          (!calleeVar && (meta.callee.toUpperCase().startsWith("TON") || meta.callee.toUpperCase().startsWith("TOF")));

        if (isTimer) {
          const tResId = `${TIMER_RES_PREFIX}${meta.callee}`;
          const inArg = meta.args.find((a) => a.name?.toUpperCase() === "IN") ?? meta.args[0];
          const ptArg = meta.args.find((a) => a.name?.toUpperCase() === "PT") ?? meta.args[1];

          let nextTs = cur.typestate;
          if (!inArg && reportInterlock) {
            reportInterlock({
              code: "PLC_INTERLOCK_VIOLATION",
              severity: "error",
              message: `Timer protocol anomaly on '${meta.callee}' in POU '${pou.name}': missing enable input IN.`,
              pouName: pou.name,
              variableName: meta.callee,
              line: meta.range.startLine,
              column: meta.range.startColumn,
              range: meta.range,
            });
          }
          if (!ptArg) {
            if (reportInterlock) {
              reportInterlock({
                code: "PLC_INTERLOCK_VIOLATION",
                severity: "error",
                message: `Timer protocol anomaly on '${meta.callee}' in POU '${pou.name}': missing preset duration PT.`,
                pouName: pou.name,
                variableName: meta.callee,
                line: meta.range.startLine,
                column: meta.range.startColumn,
                range: meta.range,
              });
            }
          } else {
            const ptMs = parseTimerDurationMs(ptArg.expr);
            if (ptMs !== undefined && ptMs <= 0 && reportInterlock) {
              reportInterlock({
                code: "PLC_INTERLOCK_VIOLATION",
                severity: "error",
                message: `Timer protocol anomaly on '${meta.callee}' in POU '${pou.name}': preset PT must be positive.`,
                pouName: pou.name,
                variableName: meta.callee,
                line: meta.range.startLine,
                column: meta.range.startColumn,
                range: meta.range,
              });
            }
          }

          let op: "enable_tick" | "reset_tick" = "enable_tick";
          if (inArg) {
            const inIv = evalPlcExprAbstract(inArg.expr, cur, evalCtx).interval;
            if (inIv.low === 0 && inIv.high === 0) {
              op = "reset_tick";
            }
          }
          const tr = tsDomain.transition(nextTs, tResId, PLC_TIMER_PROTOCOL, op);
          nextTs = tr.state;
          if (reportInterlock) {
            for (const viol of tr.violations) {
              reportInterlock({
                code: "PLC_INTERLOCK_VIOLATION",
                severity: viol.kind === "definite" ? "error" : "warning",
                message: `Timer protocol anomaly in POU '${pou.name}': ${viol.message}`,
                pouName: pou.name,
                variableName: meta.callee,
                line: meta.range.startLine,
                column: meta.range.startColumn,
                range: meta.range,
              });
            }
          }
          cur = withProductUpdates(cur, { typestate: nextTs });
        }
        return cur;
      }

      if (meta.kind === "expr") {
        evalPlcExprAbstract(meta.expr, inState, evalCtx);
        return inState;
      }

      if (meta.kind === "for_step") {
        const cur = getVarInterval(inState, meta.varName);
        const stepIv = meta.stepExpr
          ? evalPlcExprAbstract(meta.stepExpr, inState, evalCtx).interval
          : NumericalInterval.const(1);
        const nextIv = cur.add(stepIv);
        const bSpec = bitSpecs.get(meta.varName);
        const nextKb =
          bSpec && Number.isFinite(nextIv.low) && Number.isFinite(nextIv.high)
            ? KnownBitsValue.top(bSpec.width).meetWithInterval(nextIv, bSpec.signed)
            : undefined;
        return setProductVar(inState, meta.varName, nextIv, nextKb);
      }

      return inState;
    };

    const transferFn = (
      inst: CFGInstruction,
      inState: ReducedProductState,
      _collector: (check: RTECheckResult) => void,
    ): ReducedProductState => applyInstruction(inst, inState, baseCtx);

    const edgeTransferFn = (edge: CFGEdge, outState: ReducedProductState): ReducedProductState => {
      if (outState.isBottom()) return outState;
      if (edge.conditionExpr && (edge.kind === CFGEdgeKind.TrueBranch || edge.kind === CFGEdgeKind.FalseBranch)) {
        const cond = edge.conditionExpr as PlcExpr;
        return refineStateByCondition(outState, cond, edge.kind === CFGEdgeKind.TrueBranch, baseCtx, safetyCfg);
      }
      return outState;
    };

    const solver = new FixpointSolver(cfg, transferFn, thresholds, 16, edgeTransferFn);
    const summary = solver.solve(initialState);

    // 4. Level 2 CHC CEGAR verification over FOR / WHILE loops
    const loopCandidates: LoopCandidateInfo[] = [];
    const unboundedLoops: Array<{
      stmt: PlcStatement;
      variableName?: string | undefined;
      reason?: string | undefined;
      siteKey: string;
    }> = [];
    collectLoopCandidates(stmts, pou.name, loopPreHeaderMap, summary, emit, loopCandidates, unboundedLoops);

    const cegarSummary = verifyLoopsWithCegar(loopCandidates, intVarNames, arrayMap, analyzeVarDeltaInStatements);
    allCegarOutcomes.push(...cegarSummary.report.outcomes);
    cegarGreenCount += cegarSummary.report.greenCount;
    cegarRedCount += cegarSummary.report.redCount;
    cegarOrangeCount += cegarSummary.report.orangeCount;

    const witnessedSites = new Set<string>();
    for (const wd of cegarSummary.witnessedDiagnostics) {
      witnessedSites.add(wd.siteKey);
      emit({
        code: wd.code,
        severity: "error",
        message: wd.message,
        pouName: wd.pouName,
        variableName: wd.variableName,
        line: wd.range.startLine,
        column: wd.range.startColumn,
        range: wd.range,
      });
    }

    // Emit any PLC_UNBOUNDED_LOOP not already witnessed by CEGAR
    for (const ul of unboundedLoops) {
      if (witnessedSites.has(ul.siteKey)) continue;
      emit({
        code: "PLC_UNBOUNDED_LOOP",
        severity: "error",
        message: `Unbounded WHILE loop scan-cycle watchdog hazard in POU '${pou.name}': ${ul.reason ?? "non-converging condition"}.`,
        pouName: pou.name,
        variableName: ul.variableName,
        line: ul.stmt.range.startLine,
        column: ul.stmt.range.startColumn,
        range: ul.stmt.range,
      });
    }

    // 5. Phase 2: Post-fixpoint assertion checking over converged block entry states
    const blockNonZero = new Map<number, Set<string>>();
    for (const blockId of cfg.computeRPO()) {
      const block = cfg.getBlock(blockId);
      if (!block) continue;
      if (block.predecessors.length === 0) {
        blockNonZero.set(blockId, new Set(requiresNonZero));
        continue;
      }
      let inter: Set<string> | undefined;
      for (const predId of block.predecessors) {
        const predGuards = blockNonZero.get(predId);
        if (!predGuards) continue;
        const edgeGuards = new Set<string>(predGuards);
        const edge = cfg.getEdge(predId, blockId);
        if (edge?.conditionExpr && (edge.kind === CFGEdgeKind.TrueBranch || edge.kind === CFGEdgeKind.FalseBranch)) {
          extractNonZeroGuards(edge.conditionExpr as PlcExpr, edge.kind === CFGEdgeKind.TrueBranch, edgeGuards);
        }
        if (inter === undefined) {
          inter = edgeGuards;
        } else {
          for (const v of Array.from(inter)) {
            if (!edgeGuards.has(v)) inter.delete(v);
          }
        }
      }
      blockNonZero.set(blockId, inter ?? new Set(requiresNonZero));
    }

    const onDivByZero = (range: PlcRange, divisorIv: NumericalInterval, definite: boolean, op: "/" | "MOD"): void => {
      const siteKey = makeSiteKey("div", range);
      if (cegarSummary.dischargedSites.has(siteKey) || witnessedSites.has(siteKey)) return;
      emit({
        code: "PLC_DIV_BY_ZERO",
        severity: "error",
        message: `${definite ? "Definite" : "Potential"} ${op === "MOD" ? "modulo" : "division"} by zero in POU '${pou.name}': divisor interval [${divisorIv.low}, ${divisorIv.high}] contains 0.`,
        pouName: pou.name,
        line: range.startLine,
        column: range.startColumn,
        range,
      });
    };

    const onArrayOob = (range: PlcRange, arrayName: string, idxIv: NumericalInterval, bound: ArrayBoundsSpec): void => {
      const siteKey = makeSiteKey("oob", range);
      if (cegarSummary.dischargedSites.has(siteKey) || witnessedSites.has(siteKey)) return;
      const definite = idxIv.high < bound.low || idxIv.low > bound.high;
      emit({
        code: "PLC_ARRAY_OOB",
        severity: "error",
        message: `${definite ? "Definite" : "Potential"} array index out of bounds in POU '${pou.name}' for '${arrayName}': index interval [${idxIv.low}, ${idxIv.high}] outside [${bound.low}..${bound.high}].`,
        pouName: pou.name,
        variableName: arrayName,
        line: range.startLine,
        column: range.startColumn,
        range,
      });
    };

    for (const blockId of cfg.computeRPO()) {
      const entryState = summary.blockEntryStates.get(blockId);
      if (!entryState || entryState.isBottom()) continue;
      const block = cfg.getBlock(blockId);
      if (!block) continue;

      let curState = entryState;
      const nonZero = new Set<string>(blockNonZero.get(blockId) ?? []);
      const phase2Ctx: EvalContext = {
        nonZeroVars: nonZero,
        intVars: intVarNames,
        boolVars: boolVarNames,
        bitSpecs,
        arrayMap,
        onDivByZero,
        onArrayOob,
      };

      for (const inst of block.instructions) {
        const meta = inst.metadata?.["plcMeta"] as PlcInstMeta | undefined;
        if (!meta) continue;

        if (meta.kind === "reset_temps") {
          for (const t of meta.temps) {
            if (!requiresNonZero.has(t.name)) nonZero.delete(t.name);
          }
          curState = applyInstruction(inst, curState, phase2Ctx, emit);
        } else if (meta.kind === "assign") {
          const rhsRes = evalPlcExprAbstract(meta.value, curState, phase2Ctx, bitSpecs.get(meta.targetName)?.width);
          const typeInfo = varSpecs.get(meta.targetName);
          if (typeInfo) {
            const ov = checkIntegerOverflow(rhsRes.interval, typeInfo.spec);
            if (ov.mayOverflow) {
              emit({
                code: "PLC_INT_OVERFLOW",
                severity: ov.definiteOverflow ? "error" : "warning",
                message: `Integer overflow in POU '${pou.name}': assigning interval [${rhsRes.interval.low}, ${rhsRes.interval.high}] to ${typeInfo.typeName} variable '${meta.targetName}' without saturation clamping (allowed range [${ov.minAllowed}, ${ov.maxAllowed}]).`,
                pouName: pou.name,
                variableName: meta.targetName,
                line: meta.range.startLine,
                column: meta.range.startColumn,
                range: meta.range,
              });
            }
          }
          curState = applyInstruction(inst, curState, phase2Ctx, emit);
          if (!requiresNonZero.has(meta.targetName)) {
            nonZero.delete(meta.targetName);
          }
        } else {
          curState = applyInstruction(inst, curState, phase2Ctx, emit);
        }
      }
    }

    // 6. Export converged intervals & KnownBits at POU exit
    const exitState = summary.blockExitStates.get(pouExitBlock.id) ?? summary.blockEntryStates.get(pouExitBlock.id);
    if (exitState && !exitState.isBottom()) {
      for (const v of pou.variables) {
        const iv = getVarInterval(exitState, v.name);
        variableIntervals.set(`${pou.name}.${v.name}`, iv);
        const kb = exitState.knownBits.get(v.name);
        knownBitsOut.set(`${pou.name}.${v.name}`, kb);
        if (pous.length === 1) {
          variableIntervals.set(v.name, iv);
          knownBitsOut.set(v.name, kb);
        }
      }
    }

    // 7. Inline ST Contracts (*@ requires / ensures / decreases *) via DpllTSolver
    const preLoopMapByOffset = new Map<number, Map<string, { low: number; high: number }>>();
    for (const lc of loopCandidates) {
      preLoopMapByOffset.set(lc.stmt.range.startOffset, lc.preLoopIntervals);
    }

    verifyPouRequiresEnsures(
      pou,
      pouContracts,
      intVarNames,
      options?.inputIntervals,
      (vn) => {
        const iv = variableIntervals.get(`${pou.name}.${vn}`);
        return iv ? { low: iv.low, high: iv.high } : undefined;
      },
      emit,
    );

    verifyLoopDecreasesContracts(pou, pouContracts, intVarNames, options?.inputIntervals, preLoopMapByOffset, emit);
  }

  return {
    verified: diagnostics.length === 0,
    pouNames: pous.map((p) => p.name),
    diagnostics,
    variableIntervals,
    knownBits: knownBitsOut,
    cegarReport: {
      outcomes: allCegarOutcomes,
      greenCount: cegarGreenCount,
      redCount: cegarRedCount,
      orangeCount: cegarOrangeCount,
    },
    contracts: parsedContracts,
    cfgSummary: {
      blockCount: totalBlocks,
      edgeCount: totalEdges,
    },
  };
}
