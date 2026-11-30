// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Mixed-Signal (AMS) Co-Simulation Engine & Connect Modules.
 *
 * Couples IEEE 1364 digital RTL simulators (`CompiledVerilogSimulator` / `VerilogSimulator`)
 * with continuous-time analog solvers (`AnalogStepCallback`, RC filter blocks, or
 * `@modelscript/runtime` `DAEBuilder` models) via configurable `D2AConnectModule` and
 * `A2DConnectModule` Schmitt-trigger interfaces.
 */

import {
  type DAEBuilder,
  EqKind,
  ExprKind,
  FLAG_VAR_STATE,
  Variability,
  evaluateArenaRuntime,
} from "@modelscript/runtime";
import type { LogicVal } from "../types.js";
import type { CompiledVerilogSimulator } from "./compiled-simulator.js";
import { LogicVector } from "./logic4.js";
import type { SimulationSnapshot, StimulusValue, VerilogSimulator } from "./simulator.js";

// ── D2A Connect Module ─────────────────────────────────────────────────────

export interface D2AConnectOptions {
  /** Voltage driven for logic `'0'` (default: `0` V). */
  vLow?: number | undefined;
  /** Voltage driven for logic `'1'` (default: `1.8` V). */
  vHigh?: number | undefined;
  /** Voltage driven for logic `'X'` (default: midpoint `(vLow + vHigh) / 2`). */
  vUnknown?: number | undefined;
  /** Linear rising slew time from `vLow` to `vHigh` in seconds (default: `1e-9` s). */
  tRise?: number | undefined;
  /** Linear falling slew time from `vHigh` to `vLow` in seconds (default: `1e-9` s). */
  tFall?: number | undefined;
  /** Output series resistance in Ohms for active drive (`0`/`1`/`X`), `Infinity` for `'Z'` (default: `50` Ohm). */
  rOut?: number | undefined;
  /** Initial output voltage in Volts (default: `vLow`). */
  initialVoltage?: number | undefined;
  /** Initial logic value (default: `'0'`). */
  initialLogic?: LogicVal | undefined;
}

export interface D2AStepResult {
  voltage: number;
  resistance: number;
  logic: LogicVal;
}

/**
 * Digital-to-Analog (D2A) Connect Module converting 4-state `LogicVal` (`0/1/X/Z`)
 * into a slew-rate-limited continuous voltage and output impedance.
 */
export class D2AConnectModule {
  readonly vLow: number;
  readonly vHigh: number;
  readonly vUnknown: number;
  readonly tRise: number;
  readonly tFall: number;
  readonly rOut: number;

  private voltage: number;
  private currentLogic: LogicVal;
  private readonly initialVoltage: number;
  private readonly initialLogic: LogicVal;

  constructor(options?: D2AConnectOptions) {
    this.vLow = options?.vLow ?? 0;
    this.vHigh = options?.vHigh ?? 1.8;
    this.vUnknown = options?.vUnknown ?? 0.5 * (this.vLow + this.vHigh);
    this.tRise = options?.tRise ?? 1e-9;
    this.tFall = options?.tFall ?? 1e-9;
    this.rOut = options?.rOut ?? 50;
    this.initialLogic = options?.initialLogic ?? "0";
    this.initialVoltage = options?.initialVoltage ?? this.targetVoltageFor(this.initialLogic) ?? this.vLow;
    this.voltage = this.initialVoltage;
    this.currentLogic = this.initialLogic;
  }

  targetVoltageFor(val: LogicVal): number | undefined {
    switch (val) {
      case "0":
        return this.vLow;
      case "1":
        return this.vHigh;
      case "X":
        return this.vUnknown;
      case "Z":
        return undefined;
    }
  }

  getVoltage(): number {
    return this.voltage;
  }

  getResistance(): number {
    return this.currentLogic === "Z" ? Number.POSITIVE_INFINITY : this.rOut;
  }

  getLogic(): LogicVal {
    return this.currentLogic;
  }

  setLogic(val: LogicVal): void {
    this.currentLogic = val;
  }

  reset(voltage?: number, logic?: LogicVal): void {
    this.currentLogic = logic ?? this.initialLogic;
    this.voltage = voltage ?? this.initialVoltage;
  }

  /**
   * Advances the D2A linear voltage ramp by `dt` seconds toward the target for `val`.
   */
  step(dt: number, val?: LogicVal): D2AStepResult {
    if (val !== undefined) {
      this.currentLogic = val;
    }

    if (this.currentLogic === "Z") {
      return {
        voltage: this.voltage,
        resistance: Number.POSITIVE_INFINITY,
        logic: "Z",
      };
    }

    const target = this.targetVoltageFor(this.currentLogic) ?? this.vUnknown;
    const span = Math.max(1e-12, Math.abs(this.vHigh - this.vLow));

    if (dt <= 0) {
      return {
        voltage: this.voltage,
        resistance: this.rOut,
        logic: this.currentLogic,
      };
    }

    if (target > this.voltage) {
      if (this.tRise <= 0) {
        this.voltage = target;
      } else {
        const maxDelta = (span / this.tRise) * dt;
        this.voltage = Math.min(target, this.voltage + maxDelta);
      }
    } else if (target < this.voltage) {
      if (this.tFall <= 0) {
        this.voltage = target;
      } else {
        const maxDelta = (span / this.tFall) * dt;
        this.voltage = Math.max(target, this.voltage - maxDelta);
      }
    }

    return {
      voltage: this.voltage,
      resistance: this.rOut,
      logic: this.currentLogic,
    };
  }
}

// ── A2D Connect Module (Schmitt Trigger) ───────────────────────────────────

export interface A2DConnectOptions {
  /** Upper switching threshold in Volts (default: `1.2` V for `vSupply = 1.8` V). */
  vThresholdHigh?: number | undefined;
  /** Lower switching threshold in Volts (default: `0.6` V for `vSupply = 1.8` V). */
  vThresholdLow?: number | undefined;
  /** Nominal analog supply voltage in Volts (default: `1.8` V). */
  vSupply?: number | undefined;
  /** Initial digital state when starting inside the hysteresis deadband (default: `'0'`). */
  initialState?: LogicVal | undefined;
}

/**
 * Analog-to-Digital (A2D) Schmitt-trigger hysteresis comparator converting
 * continuous voltage to 4-state `LogicVal`, preserving previous state inside
 * the `(vThresholdLow, vThresholdHigh)` deadband.
 */
export class A2DConnectModule {
  readonly vSupply: number;
  readonly vThresholdHigh: number;
  readonly vThresholdLow: number;

  private state: LogicVal;
  private readonly initialState: LogicVal;

  constructor(options?: A2DConnectOptions) {
    this.vSupply = options?.vSupply ?? 1.8;
    this.vThresholdHigh = options?.vThresholdHigh ?? (options?.vSupply !== undefined ? (this.vSupply * 2) / 3 : 1.2);
    this.vThresholdLow = options?.vThresholdLow ?? (options?.vSupply !== undefined ? this.vSupply / 3 : 0.6);
    if (this.vThresholdLow > this.vThresholdHigh) {
      throw new Error(
        `A2DConnectModule threshold mismatch: vThresholdLow (${this.vThresholdLow}) > vThresholdHigh (${this.vThresholdHigh}).`,
      );
    }
    this.initialState = options?.initialState ?? "0";
    this.state = this.initialState;
  }

  getState(): LogicVal {
    return this.state;
  }

  reset(initialState?: LogicVal): void {
    this.state = initialState ?? this.initialState;
  }

  /**
   * Samples continuous `voltage` through the Schmitt trigger and updates state.
   */
  sample(voltage: number): LogicVal {
    if (!Number.isFinite(voltage)) {
      this.state = "X";
      return this.state;
    }
    if (voltage >= this.vThresholdHigh) {
      this.state = "1";
    } else if (voltage <= this.vThresholdLow) {
      this.state = "0";
    }
    // Inside (vThresholdLow, vThresholdHigh): preserve previous digital state
    return this.state;
  }
}

// ── Analog Block Interfaces & Built-in Solvers ─────────────────────────────

export type AnalogStepCallback = (
  t: number,
  dt: number,
  analogInputs: Record<string, number>,
  state: Record<string, number>,
) => Record<string, number>;

export interface AnalogBlock {
  step: AnalogStepCallback;
  initialState?: Record<string, number> | undefined;
}

export interface RcFilterOptions {
  /** Name of analog input voltage port (default: `"vin"`). */
  inputName?: string | undefined;
  /** Name of analog output capacitor voltage port (default: `"vout"`). */
  outputName?: string | undefined;
  /** Initial capacitor voltage in Volts (default: `0`). */
  initialVoltage?: number | undefined;
  /** Optional external source series resistance in Ohms (default: `0`). */
  rSource?: number | undefined;
}

/**
 * Creates a continuous-time first-order RC low-pass filter analog block (`tau = (R + rSource) * C`).
 * Uses exact zero-order-hold exponential integration over `dt` for unconditional stability.
 */
export function createRcFilterAnalogBlock(rOhm: number, cFarad: number, options?: RcFilterOptions): AnalogBlock {
  const inputName = options?.inputName ?? "vin";
  const outputName = options?.outputName ?? "vout";
  const initialVoltage = options?.initialVoltage ?? 0;
  const rTotal = rOhm + (options?.rSource ?? 0);
  const tau = rTotal * cFarad;

  return {
    initialState: { [outputName]: initialVoltage },
    step(
      _t: number,
      dt: number,
      analogInputs: Record<string, number>,
      state: Record<string, number>,
    ): Record<string, number> {
      const vIn = analogInputs[inputName] ?? 0;
      const vCur = state[outputName] ?? initialVoltage;

      let vNext: number;
      if (dt <= 0) {
        vNext = vCur;
      } else if (tau <= 0) {
        vNext = vIn;
      } else {
        const decay = Math.exp(-dt / tau);
        vNext = vIn + (vCur - vIn) * decay;
      }

      state[outputName] = vNext;
      return { [outputName]: vNext };
    },
  };
}

export interface DaeAnalogBlockOptions {
  /** Mapping from co-simulation analog input names to DAE variable names. */
  inputMap?: Record<string, string> | undefined;
  /** Mapping from co-simulation analog output names to DAE variable names. */
  outputMap?: Record<string, string> | undefined;
  /** Number of fixed integration substeps per co-simulation `dt` (default: `4`). */
  substeps?: number | undefined;
  /** Integration method: `"rk4"` (default) or `"euler"`. */
  method?: "rk4" | "euler" | undefined;
}

interface DaeOdeRule {
  stateName: string;
  stateStringId: number;
  derStringId: number;
  mode: "explicit_rhs" | "explicit_lhs" | "implicit_linear";
  lhsExprId: number;
  rhsExprId: number;
}

interface DaeAlgRule {
  varName: string;
  varStringId: number;
  exprId: number;
}

function exprContainsDer(builder: DAEBuilder, exprId: number): boolean {
  if (exprId < 0) return false;
  const kind = builder.getExprKind(exprId);
  if (kind === ExprKind.Der) return true;
  if (kind === ExprKind.Negate || kind === ExprKind.Unary) {
    return exprContainsDer(builder, builder.getExprLeft(exprId));
  }
  if (kind === ExprKind.Binary) {
    return (
      exprContainsDer(builder, builder.getExprLeft(exprId)) || exprContainsDer(builder, builder.getExprRight(exprId))
    );
  }
  if (kind === ExprKind.IfElse) {
    return (
      exprContainsDer(builder, builder.getExprData1(exprId)) ||
      exprContainsDer(builder, builder.getExprLeft(exprId)) ||
      exprContainsDer(builder, builder.getExprRight(exprId))
    );
  }
  return false;
}

function findFirstDerTargetName(builder: DAEBuilder, exprId: number): string | null {
  if (exprId < 0) return null;
  const kind = builder.getExprKind(exprId);
  if (kind === ExprKind.Der) {
    const inner = builder.getExprData1(exprId);
    if (inner >= 0 && builder.getExprKind(inner) === ExprKind.Name) {
      return builder.interner.resolve(builder.getExprData1(inner)) ?? null;
    }
    return null;
  }
  if (kind === ExprKind.Negate || kind === ExprKind.Unary) {
    return findFirstDerTargetName(builder, builder.getExprLeft(exprId));
  }
  if (kind === ExprKind.Binary) {
    return (
      findFirstDerTargetName(builder, builder.getExprLeft(exprId)) ??
      findFirstDerTargetName(builder, builder.getExprRight(exprId))
    );
  }
  if (kind === ExprKind.IfElse) {
    return (
      findFirstDerTargetName(builder, builder.getExprData1(exprId)) ??
      findFirstDerTargetName(builder, builder.getExprLeft(exprId)) ??
      findFirstDerTargetName(builder, builder.getExprRight(exprId))
    );
  }
  return null;
}

/**
 * Wraps a `@modelscript/runtime` `DAEBuilder` continuous-time ODE/DAE model
 * as an `AnalogBlock` for use inside `MixedSignalCoSimulator`.
 */
export function createDaeAnalogBlock(builder: DAEBuilder, options?: DaeAnalogBlockOptions): AnalogBlock {
  const substeps = Math.max(1, options?.substeps ?? 4);
  const method = options?.method ?? "rk4";
  const inputMap = options?.inputMap ?? {};
  const outputMap = options?.outputMap ?? {};

  // Build reverse lookup for initial state values & string IDs
  const varCount = builder.getVarCount();
  const initialValuesByName = new Map<string, number>();
  const stringIdByName = new Map<string, number>();
  let maxStringId = 0;

  for (let i = 0; i < varCount; i++) {
    if (builder.isVarRemoved(i)) continue;
    const name = builder.getVarName(i);
    if (!name) continue;
    const sid = builder.interner.intern(name);
    stringIdByName.set(name, sid);
    if (sid > maxStringId) maxStringId = sid;
    initialValuesByName.set(name, builder.getVarStartValue(i));
  }

  const odeRules: DaeOdeRule[] = [];
  const algRules: DaeAlgRule[] = [];
  const stateNames = new Set<string>();

  const eqCount = builder.getEqCount();
  for (let i = 0; i < eqCount; i++) {
    if (builder.isEqRemoved(i)) continue;
    const kind = builder.getEqKind(i);
    if (kind !== EqKind.Simple) continue;
    const lhsId = builder.getEqLhs(i);
    const rhsId = builder.getEqRhs(i);
    if (lhsId < 0 || rhsId < 0) continue;

    const lhsKind = builder.getExprKind(lhsId);
    const rhsKind = builder.getExprKind(rhsId);

    if (lhsKind === ExprKind.Der) {
      const inner = builder.getExprData1(lhsId);
      const sName =
        inner >= 0 && builder.getExprKind(inner) === ExprKind.Name
          ? builder.interner.resolve(builder.getExprData1(inner))
          : undefined;
      if (sName) {
        const sSid = builder.interner.intern(sName);
        const dSid = builder.interner.intern(`der(${sName})`);
        maxStringId = Math.max(maxStringId, sSid, dSid);
        stateNames.add(sName);
        odeRules.push({
          stateName: sName,
          stateStringId: sSid,
          derStringId: dSid,
          mode: "explicit_rhs",
          lhsExprId: lhsId,
          rhsExprId: rhsId,
        });
        continue;
      }
    }

    if (rhsKind === ExprKind.Der) {
      const inner = builder.getExprData1(rhsId);
      const sName =
        inner >= 0 && builder.getExprKind(inner) === ExprKind.Name
          ? builder.interner.resolve(builder.getExprData1(inner))
          : undefined;
      if (sName) {
        const sSid = builder.interner.intern(sName);
        const dSid = builder.interner.intern(`der(${sName})`);
        maxStringId = Math.max(maxStringId, sSid, dSid);
        stateNames.add(sName);
        odeRules.push({
          stateName: sName,
          stateStringId: sSid,
          derStringId: dSid,
          mode: "explicit_lhs",
          lhsExprId: lhsId,
          rhsExprId: rhsId,
        });
        continue;
      }
    }

    if (exprContainsDer(builder, lhsId) || exprContainsDer(builder, rhsId)) {
      const sName = findFirstDerTargetName(builder, lhsId) ?? findFirstDerTargetName(builder, rhsId);
      if (sName) {
        const sSid = builder.interner.intern(sName);
        const dSid = builder.interner.intern(`der(${sName})`);
        maxStringId = Math.max(maxStringId, sSid, dSid);
        stateNames.add(sName);
        odeRules.push({
          stateName: sName,
          stateStringId: sSid,
          derStringId: dSid,
          mode: "implicit_linear",
          lhsExprId: lhsId,
          rhsExprId: rhsId,
        });
        continue;
      }
    }

    if (lhsKind === ExprKind.Name) {
      const vName = builder.interner.resolve(builder.getExprData1(lhsId));
      if (vName) {
        const vSid = builder.interner.intern(vName);
        maxStringId = Math.max(maxStringId, vSid);
        algRules.push({ varName: vName, varStringId: vSid, exprId: rhsId });
      }
    }
  }

  for (let i = 0; i < varCount; i++) {
    if (builder.isVarRemoved(i)) continue;
    if ((builder.getVarFlags(i) & FLAG_VAR_STATE) !== 0) {
      const name = builder.getVarName(i);
      if (name) stateNames.add(name);
    }
  }

  const timeSid = builder.interner.intern("time");
  maxStringId = Math.max(maxStringId, timeSid);

  const initialState: Record<string, number> = {};
  for (const sName of stateNames) {
    initialState[sName] = initialValuesByName.get(sName) ?? 0;
  }

  const evalValues = new Float64Array(maxStringId + 16);
  const rkK1 = new Float64Array(odeRules.length);
  const rkK2 = new Float64Array(odeRules.length);
  const rkK3 = new Float64Array(odeRules.length);
  const rkK4 = new Float64Array(odeRules.length);
  const baseState = new Float64Array(odeRules.length);

  const loadBaseParamsAndInputs = (tVal: number, analogInputs: Record<string, number>): void => {
    for (let i = 0; i < varCount; i++) {
      if (builder.isVarRemoved(i)) continue;
      const name = builder.getVarName(i);
      if (!name) continue;
      const sid = stringIdByName.get(name)!;
      const vrb = builder.getVarVariability(i);
      if (vrb === Variability.Parameter || vrb === Variability.Constant) {
        evalValues[sid] = builder.getVarStartValue(i);
      }
    }
    evalValues[timeSid] = tVal;
    for (const [inName, inVal] of Object.entries(analogInputs)) {
      const daeVarName = inputMap[inName] ?? inName;
      const sid = stringIdByName.get(daeVarName);
      if (sid !== undefined) {
        evalValues[sid] = inVal;
      }
    }
  };

  const evalAlgAndDerivatives = (derOut: Float64Array): void => {
    // Evaluate algebraic equations (two passes for simple chains)
    for (let pass = 0; pass < 2; pass++) {
      for (const alg of algRules) {
        evalValues[alg.varStringId] = evaluateArenaRuntime(builder, alg.exprId, evalValues);
      }
    }
    for (let k = 0; k < odeRules.length; k++) {
      const rule = odeRules[k]!;
      let dx = 0;
      if (rule.mode === "explicit_rhs") {
        dx = evaluateArenaRuntime(builder, rule.rhsExprId, evalValues);
      } else if (rule.mode === "explicit_lhs") {
        dx = evaluateArenaRuntime(builder, rule.lhsExprId, evalValues);
      } else {
        evalValues[rule.derStringId] = 0;
        const f0 =
          evaluateArenaRuntime(builder, rule.lhsExprId, evalValues) -
          evaluateArenaRuntime(builder, rule.rhsExprId, evalValues);
        evalValues[rule.derStringId] = 1;
        const f1 =
          evaluateArenaRuntime(builder, rule.lhsExprId, evalValues) -
          evaluateArenaRuntime(builder, rule.rhsExprId, evalValues);
        const slope = f1 - f0;
        dx = Math.abs(slope) > 1e-18 ? -f0 / slope : 0;
      }
      evalValues[rule.derStringId] = dx;
      derOut[k] = dx;
    }
  };

  return {
    initialState,
    step(
      t: number,
      dt: number,
      analogInputs: Record<string, number>,
      state: Record<string, number>,
    ): Record<string, number> {
      loadBaseParamsAndInputs(t, analogInputs);

      for (const [name, sid] of stringIdByName) {
        if (stateNames.has(name)) {
          evalValues[sid] = state[name] ?? initialState[name] ?? 0;
        }
      }

      if (dt > 0 && odeRules.length > 0) {
        const h = dt / substeps;
        for (let sub = 0; sub < substeps; sub++) {
          const tSub = t + sub * h;
          evalValues[timeSid] = tSub;

          for (let k = 0; k < odeRules.length; k++) {
            baseState[k] = evalValues[odeRules[k]!.stateStringId]!;
          }

          if (method === "euler") {
            evalAlgAndDerivatives(rkK1);
            for (let k = 0; k < odeRules.length; k++) {
              evalValues[odeRules[k]!.stateStringId] = baseState[k]! + h * rkK1[k]!;
            }
          } else {
            // RK4
            evalAlgAndDerivatives(rkK1);
            evalValues[timeSid] = tSub + 0.5 * h;
            for (let k = 0; k < odeRules.length; k++) {
              evalValues[odeRules[k]!.stateStringId] = baseState[k]! + 0.5 * h * rkK1[k]!;
            }
            evalAlgAndDerivatives(rkK2);

            for (let k = 0; k < odeRules.length; k++) {
              evalValues[odeRules[k]!.stateStringId] = baseState[k]! + 0.5 * h * rkK2[k]!;
            }
            evalAlgAndDerivatives(rkK3);

            evalValues[timeSid] = tSub + h;
            for (let k = 0; k < odeRules.length; k++) {
              evalValues[odeRules[k]!.stateStringId] = baseState[k]! + h * rkK3[k]!;
            }
            evalAlgAndDerivatives(rkK4);

            for (let k = 0; k < odeRules.length; k++) {
              evalValues[odeRules[k]!.stateStringId] =
                baseState[k]! + (h / 6) * (rkK1[k]! + 2 * rkK2[k]! + 2 * rkK3[k]! + rkK4[k]!);
            }
          }
        }
      }

      // Final algebraic refresh at t + dt
      evalValues[timeSid] = t + dt;
      for (let pass = 0; pass < 2; pass++) {
        for (const alg of algRules) {
          evalValues[alg.varStringId] = evaluateArenaRuntime(builder, alg.exprId, evalValues);
        }
      }

      for (const sName of stateNames) {
        const sid = stringIdByName.get(sName);
        if (sid !== undefined) state[sName] = evalValues[sid]!;
      }

      const outputs: Record<string, number> = {};
      if (Object.keys(outputMap).length > 0) {
        for (const [outName, daeVarName] of Object.entries(outputMap)) {
          const sid = stringIdByName.get(daeVarName);
          if (sid !== undefined) outputs[outName] = evalValues[sid]!;
        }
      } else {
        for (const sName of stateNames) {
          outputs[sName] = state[sName]!;
        }
        for (const alg of algRules) {
          outputs[alg.varName] = evalValues[alg.varStringId]!;
        }
      }
      return outputs;
    },
  };
}

// ── Mixed-Signal Co-Simulator ──────────────────────────────────────────────

export interface D2AConnectionSpec {
  /** Digital signal name on the Verilog top module. */
  digitalSignal: string;
  /** Analog input port name passed to the analog block. */
  analogInput: string;
  /** Bit index to read from multi-bit digital signal (default: `0`). */
  bitIndex?: number | undefined;
  /** D2A connect module instance (created with defaults if omitted). */
  module?: D2AConnectModule | undefined;
}

export interface A2DConnectionSpec {
  /** Analog output port name returned by the analog block. */
  analogOutput: string;
  /** Digital input signal name driven on the Verilog simulator. */
  digitalInput: string;
  /** A2D Schmitt-trigger connect module instance (created with defaults if omitted). */
  module?: A2DConnectModule | undefined;
}

export interface MixedSignalCoSimOptions {
  /** Digital RTL simulator (`CompiledVerilogSimulator` or `VerilogSimulator`). */
  digitalSimulator: CompiledVerilogSimulator | VerilogSimulator;
  /** Analog solver callback or `AnalogBlock`. */
  analogBlock: AnalogBlock | AnalogStepCallback;
  /** Digital-to-analog boundary connections. */
  d2aConnections?: D2AConnectionSpec[] | undefined;
  /** Analog-to-digital boundary connections. */
  a2dConnections?: A2DConnectionSpec[] | undefined;
  /** Optional external digital stimulus generator called at each co-simulation time point. */
  digitalStimulus?: ((t: number, stepIndex: number) => Record<string, StimulusValue> | undefined) | undefined;
  /** Optional additional external analog inputs merged with D2A outputs. */
  analogInputs?: ((t: number, stepIndex: number) => Record<string, number>) | undefined;
}

export interface MixedSignalTrace {
  times: number[];
  analog: Record<string, number[]>;
  digital: Record<string, string[]>;
}

interface ResolvedD2AConn {
  digitalSignal: string;
  analogInput: string;
  bitIndex: number;
  module: D2AConnectModule;
}

interface ResolvedA2DConn {
  analogOutput: string;
  digitalInput: string;
  module: A2DConnectModule;
  lastDigitalVal: LogicVal | undefined;
}

/**
 * Time-stepped Mixed-Signal (AMS) Co-Simulator coupling a Verilog RTL simulator
 * and a continuous-time analog block through D2A/A2D connect modules.
 */
export class MixedSignalCoSimulator {
  private readonly digitalSimulator: CompiledVerilogSimulator | VerilogSimulator;
  private readonly analogStep: AnalogStepCallback;
  private readonly initialAnalogState: Record<string, number>;
  private readonly d2aConns: ResolvedD2AConn[];
  private readonly a2dConns: ResolvedA2DConn[];
  private readonly digitalStimulus:
    ((t: number, stepIndex: number) => Record<string, StimulusValue> | undefined) | undefined;
  private readonly externalAnalogInputs: ((t: number, stepIndex: number) => Record<string, number>) | undefined;

  private analogState: Record<string, number> = {};
  private lastAnalogOutputs: Record<string, number> = {};
  private lastSnapshot: SimulationSnapshot | undefined;

  constructor(options: MixedSignalCoSimOptions) {
    this.digitalSimulator = options.digitalSimulator;
    if (typeof options.analogBlock === "function") {
      this.analogStep = options.analogBlock;
      this.initialAnalogState = {};
    } else {
      this.analogStep = options.analogBlock.step;
      this.initialAnalogState = { ...(options.analogBlock.initialState ?? {}) };
    }

    this.d2aConns = (options.d2aConnections ?? []).map((c) => ({
      digitalSignal: c.digitalSignal,
      analogInput: c.analogInput,
      bitIndex: c.bitIndex ?? 0,
      module: c.module ?? new D2AConnectModule(),
    }));

    this.a2dConns = (options.a2dConnections ?? []).map((c) => ({
      analogOutput: c.analogOutput,
      digitalInput: c.digitalInput,
      module: c.module ?? new A2DConnectModule(),
      lastDigitalVal: undefined,
    }));

    this.digitalStimulus = options.digitalStimulus;
    this.externalAnalogInputs = options.analogInputs;
    this.reset();
  }

  reset(): void {
    this.analogState = { ...this.initialAnalogState };
    this.lastAnalogOutputs = { ...this.initialAnalogState };
    for (const c of this.d2aConns) c.module.reset();
    for (const c of this.a2dConns) {
      c.module.reset();
      c.lastDigitalVal = undefined;
    }
    this.lastSnapshot = undefined;
    if ("reset" in this.digitalSimulator && typeof this.digitalSimulator.reset === "function") {
      this.digitalSimulator.reset();
    }
  }

  /**
   * Executes time-stepped mixed-signal co-simulation from `tStart` to `tEnd` with step `dt`.
   */
  run(tStart: number, tEnd: number, dt: number): MixedSignalTrace {
    if (dt <= 0) {
      throw new Error(`MixedSignalCoSimulator.run requires dt > 0 (got ${dt}).`);
    }

    const times: number[] = [];
    const analog: Record<string, number[]> = {};
    const digital: Record<string, string[]> = {};

    const appendAnalog = (name: string, val: number, lenBefore: number): void => {
      let arr = analog[name];
      if (!arr) {
        arr = new Array<number>(lenBefore).fill(0);
        analog[name] = arr;
      }
      arr.push(val);
    };

    const appendDigital = (name: string, val: string, lenBefore: number): void => {
      let arr = digital[name];
      if (!arr) {
        arr = new Array<string>(lenBefore).fill("X");
        digital[name] = arr;
      }
      arr.push(val);
    };

    const recordPoint = (
      t: number,
      analogIn: Record<string, number>,
      analogOut: Record<string, number>,
      snap: SimulationSnapshot,
    ): void => {
      const lenBefore = times.length;
      times.push(t);
      for (const [k, v] of Object.entries(analogIn)) {
        appendAnalog(k, v, lenBefore);
      }
      for (const [k, v] of Object.entries(analogOut)) {
        appendAnalog(k, v, lenBefore);
      }
      for (const [k, v] of Object.entries(snap.signals)) {
        appendDigital(k, v, lenBefore);
      }
    };

    const evalDigitalIfNeeded = (
      t: number,
      extInputs: Record<string, StimulusValue> | undefined,
      force: boolean,
    ): SimulationSnapshot => {
      const merged: Record<string, StimulusValue> = {};
      let changed = force || extInputs !== undefined;

      if (extInputs) {
        for (const [k, v] of Object.entries(extInputs)) {
          merged[k] = v;
        }
      }

      for (const a2d of this.a2dConns) {
        const vAnalog = this.lastAnalogOutputs[a2d.analogOutput] ?? this.analogState[a2d.analogOutput] ?? 0;
        const sampled = a2d.module.sample(vAnalog);
        if (sampled !== a2d.lastDigitalVal) {
          a2d.lastDigitalVal = sampled;
          changed = true;
        }
        merged[a2d.digitalInput] = sampled;
      }

      if (changed || !this.lastSnapshot) {
        this.lastSnapshot = this.digitalSimulator.step(merged, t);
      }
      return this.lastSnapshot;
    };

    // Initial point at tStart
    const extDig0 = this.digitalStimulus?.(tStart, 0);
    let snap = evalDigitalIfNeeded(tStart, extDig0, true);

    const analogIn0: Record<string, number> = { ...(this.externalAnalogInputs?.(tStart, 0) ?? {}) };
    for (const d2a of this.d2aConns) {
      const bitVal = this.digitalSimulator.getSignal(d2a.digitalSignal).bitAt(d2a.bitIndex);
      const res = d2a.module.step(0, bitVal);
      analogIn0[d2a.analogInput] = res.voltage;
    }
    this.lastAnalogOutputs = this.analogStep(tStart, 0, analogIn0, this.analogState);
    // Refresh A2D after tStart analog initialization
    for (const a2d of this.a2dConns) {
      const vAnalog = this.lastAnalogOutputs[a2d.analogOutput] ?? this.analogState[a2d.analogOutput] ?? 0;
      const sampled = a2d.module.sample(vAnalog);
      if (sampled !== a2d.lastDigitalVal) {
        a2d.lastDigitalVal = sampled;
        snap = this.digitalSimulator.step({ [a2d.digitalInput]: sampled }, tStart);
        this.lastSnapshot = snap;
      }
    }

    recordPoint(tStart, analogIn0, this.lastAnalogOutputs, snap);

    // Time-stepping loop
    const totalSteps = Math.floor((tEnd - tStart) / dt + 1e-9);
    for (let stepIdx = 1; stepIdx <= totalSteps; stepIdx++) {
      const tPrev = tStart + (stepIdx - 1) * dt;
      const tCurr = tStart + stepIdx * dt;

      // 1. Digital stimulus & edge/combinational evaluation at tCurr
      const extDig = this.digitalStimulus?.(tCurr, stepIdx);
      snap = evalDigitalIfNeeded(tCurr, extDig, false);

      // 2. Step D2A ramps over dt using current digital outputs
      const analogIn: Record<string, number> = { ...(this.externalAnalogInputs?.(tCurr, stepIdx) ?? {}) };
      for (const d2a of this.d2aConns) {
        const bitVal = this.digitalSimulator.getSignal(d2a.digitalSignal).bitAt(d2a.bitIndex);
        const res = d2a.module.step(dt, bitVal);
        analogIn[d2a.analogInput] = res.voltage;
      }

      // 3. Step continuous-time analog solver over [tPrev, tCurr]
      this.lastAnalogOutputs = this.analogStep(tPrev, dt, analogIn, this.analogState);

      // 4. Sample A2D Schmitt triggers; re-evaluate digital domain if any A2D line switched
      const a2dChangedInputs: Record<string, StimulusValue> = {};
      let anyA2DChanged = false;
      for (const a2d of this.a2dConns) {
        const vAnalog = this.lastAnalogOutputs[a2d.analogOutput] ?? this.analogState[a2d.analogOutput] ?? 0;
        const sampled = a2d.module.sample(vAnalog);
        if (sampled !== a2d.lastDigitalVal) {
          a2d.lastDigitalVal = sampled;
          a2dChangedInputs[a2d.digitalInput] = sampled;
          anyA2DChanged = true;
        }
      }
      if (anyA2DChanged) {
        snap = this.digitalSimulator.step(a2dChangedInputs, tCurr);
        this.lastSnapshot = snap;
      }

      recordPoint(tCurr, analogIn, this.lastAnalogOutputs, snap);
    }

    return { times, analog, digital };
  }
}

export function getDigitalSignalBit(vec: LogicVector, bitIndex: number = 0): LogicVal {
  return vec.bitAt(bitIndex);
}
