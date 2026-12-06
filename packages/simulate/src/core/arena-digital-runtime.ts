// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  BinOp,
  DAEBuilder,
  EqKind,
  ExprKind,
  StmtKind,
  UnaryOp,
  VarType,
  evaluateArenaExpression,
  getArenaRuntimeState,
} from "@modelscript/runtime";
import { evaluateArenaRuntime } from "@modelscript/runtime/wasm_evaluator.js";

// ─────────────────────────────────────────────────────────────────────────
// IEEE 1164 9-Valued Logic & Strength Enums (Modelica.Electrical.Digital)
// ─────────────────────────────────────────────────────────────────────────

/**
 * 9-valued digital logic states (`Modelica.Electrical.Digital.Interfaces.Logic`),
 * using 1-based Modelica enumeration ordinals (`1..9`).
 */
export const enum DigitalLogic {
  U = 1, // Uninitialized
  X = 2, // Forcing Unknown
  Zero = 3, // Forcing 0
  One = 4, // Forcing 1
  Z = 5, // High Impedance
  W = 6, // Weak Unknown
  L = 7, // Weak 0
  H = 8, // Weak 1
  DontCare = 9, // '-' Don't Care
}

/**
 * 4-valued UX01 subset (`Modelica.Electrical.Digital.Interfaces.UX01`), ordinals `1..4`.
 */
export const enum DigitalUX01 {
  U = 1,
  X = 2,
  Zero = 3,
  One = 4,
}

/**
 * Output strength selection (`Modelica.Electrical.Digital.Interfaces.Strength`), ordinals `1..10`.
 */
export const enum DigitalStrength {
  S_X01 = 1,
  S_X0H = 2,
  S_XL1 = 3,
  S_X0Z = 4,
  S_XZ1 = 5,
  S_WLH = 6,
  S_WLZ = 7,
  S_WZH = 8,
  S_W0H = 9,
  S_WL1 = 10,
}

const LOGIC_CHARS = ["?", "U", "X", "0", "1", "Z", "W", "L", "H", "-"] as const;

export function clampDigitalLogic(v: number): DigitalLogic {
  const r = Math.round(v);
  if (r >= DigitalLogic.U && r <= DigitalLogic.DontCare) {
    return r as DigitalLogic;
  }
  return DigitalLogic.U;
}

export function clampDigitalUX01(v: number): DigitalUX01 {
  const r = Math.round(v);
  if (r >= DigitalUX01.U && r <= DigitalUX01.One) {
    return r as DigitalUX01;
  }
  return DigitalUX01.X;
}

export function clampDigitalStrength(v: number): DigitalStrength {
  const r = Math.round(v);
  if (r >= DigitalStrength.S_X01 && r <= DigitalStrength.S_WL1) {
    return r as DigitalStrength;
  }
  return DigitalStrength.S_X01;
}

export function digitalLogicToChar(v: number): string {
  const l = clampDigitalLogic(v);
  return LOGIC_CHARS[l] ?? "U";
}

export function charToDigitalLogic(ch: string): DigitalLogic {
  switch (ch) {
    case "U":
      return DigitalLogic.U;
    case "X":
      return DigitalLogic.X;
    case "0":
      return DigitalLogic.Zero;
    case "1":
      return DigitalLogic.One;
    case "Z":
      return DigitalLogic.Z;
    case "W":
      return DigitalLogic.W;
    case "L":
      return DigitalLogic.L;
    case "H":
      return DigitalLogic.H;
    case "-":
      return DigitalLogic.DontCare;
    default:
      return DigitalLogic.U;
  }
}

// ─────────────────────────────────────────────────────────────────────────
// Exact IEEE 1164 Lookup Tables (`Modelica.Electrical.Digital.Tables.*`)
// ─────────────────────────────────────────────────────────────────────────

const U = DigitalLogic.U;
const X = DigitalLogic.X;
const O = DigitalLogic.Zero; // '0'
const I = DigitalLogic.One; // '1'
const Z = DigitalLogic.Z;
const W = DigitalLogic.W;
const L = DigitalLogic.L;
const H = DigitalLogic.H;

/** `Tables.AndTable[L, L]` (9x9, 0-based indexing). */
export const DIGITAL_AND_TABLE: readonly (readonly DigitalLogic[])[] = [
  [U, U, O, U, U, U, O, U, U],
  [U, X, O, X, X, X, O, X, X],
  [O, O, O, O, O, O, O, O, O],
  [U, X, O, I, X, X, O, I, X],
  [U, X, O, X, X, X, O, X, X],
  [U, X, O, X, X, X, O, X, X],
  [O, O, O, O, O, O, O, O, O],
  [U, X, O, I, X, X, O, I, X],
  [U, X, O, X, X, X, O, X, X],
];

/** `Tables.OrTable[L, L]` (9x9, 0-based indexing). */
export const DIGITAL_OR_TABLE: readonly (readonly DigitalLogic[])[] = [
  [U, U, U, I, U, U, U, I, U],
  [U, X, X, I, X, X, X, I, X],
  [U, X, O, I, X, X, O, I, X],
  [I, I, I, I, I, I, I, I, I],
  [U, X, X, I, X, X, X, I, X],
  [U, X, X, I, X, X, X, I, X],
  [U, X, O, I, X, X, O, I, X],
  [I, I, I, I, I, I, I, I, I],
  [U, X, X, I, X, X, X, I, X],
];

/** `Tables.NotTable[L]` (9, 0-based indexing). */
export const DIGITAL_NOT_TABLE: readonly DigitalLogic[] = [U, X, I, O, X, X, I, O, X];

/** `Tables.XorTable[L, L]` (9x9, 0-based indexing). */
export const DIGITAL_XOR_TABLE: readonly (readonly DigitalLogic[])[] = [
  [U, U, U, U, U, U, U, U, U],
  [U, X, X, X, X, X, X, X, X],
  [U, X, O, I, X, X, O, I, X],
  [U, X, I, O, X, X, I, O, X],
  [U, X, X, X, X, X, X, X, X],
  [U, X, X, X, X, X, X, X, X],
  [U, X, O, I, X, X, O, I, X],
  [U, X, I, O, X, X, I, O, X],
  [U, X, X, X, X, X, X, X, X],
];

/** `Tables.ResolutionTable[L, L]` for `WiredX` bus resolution. */
export const DIGITAL_RESOLUTION_TABLE: readonly (readonly DigitalLogic[])[] = [
  [U, U, U, U, U, U, U, U, U],
  [U, X, X, X, X, X, X, X, X],
  [U, X, O, X, O, O, O, O, X],
  [U, X, X, I, I, I, I, I, X],
  [U, X, O, I, Z, W, L, H, X],
  [U, X, O, I, W, W, W, W, X],
  [U, X, O, I, L, W, L, W, X],
  [U, X, O, I, H, W, W, H, X],
  [U, X, X, X, X, X, X, X, X],
];

export const DIGITAL_X01_TABLE: readonly DigitalLogic[] = [X, X, O, I, X, X, O, I, X];
export const DIGITAL_X01Z_TABLE: readonly DigitalLogic[] = [X, X, O, I, Z, X, O, I, Z];
export const DIGITAL_UX01_TABLE: readonly DigitalLogic[] = [U, X, O, I, X, X, O, I, X];
export const DIGITAL_UX01_CONV: readonly DigitalUX01[] = [
  DigitalUX01.U,
  DigitalUX01.X,
  DigitalUX01.Zero,
  DigitalUX01.One,
  DigitalUX01.X,
  DigitalUX01.X,
  DigitalUX01.Zero,
  DigitalUX01.One,
  DigitalUX01.X,
];

/** `Tables.DelayTable[old_signal, new_signal]`: -1 = tHL, 0 = no delay, 1 = tLH. */
export const DIGITAL_DELAY_TABLE: readonly (readonly (-1 | 0 | 1)[])[] = [
  [0, 0, -1, 1, 0, 0, -1, 1, 0],
  [0, 0, -1, 1, 0, 0, -1, 1, 0],
  [1, 1, 0, 1, 1, 1, 0, 1, 1],
  [-1, -1, -1, 0, -1, -1, -1, 0, -1],
  [0, 0, -1, 1, 0, 0, -1, 1, 0],
  [0, 0, -1, 1, 0, 0, -1, 1, 0],
  [1, 1, 0, 1, 1, 1, 0, 1, 1],
  [-1, -1, -1, 0, -1, -1, -1, 0, -1],
  [0, 0, -1, 1, 0, 0, -1, 1, 0],
];

/** `Tables.ClockMap[pre(clock), clock]`: 0 = 0-trans, 1 = rising edge, 2 = X-trans. */
export const DIGITAL_CLOCK_MAP: readonly (readonly (0 | 1 | 2)[])[] = [
  [0, 0, 0, 2, 0, 0, 0, 2, 0],
  [0, 0, 0, 2, 0, 0, 0, 2, 0],
  [2, 2, 0, 1, 2, 2, 0, 1, 2],
  [0, 0, 0, 0, 0, 0, 0, 0, 0],
  [0, 0, 0, 2, 0, 0, 0, 2, 0],
  [0, 0, 0, 2, 0, 0, 0, 2, 0],
  [2, 2, 0, 1, 2, 2, 0, 1, 0],
  [0, 0, 0, 0, 0, 0, 0, 0, 0],
  [0, 0, 0, 2, 0, 0, 0, 2, 0],
];

/** `Tables.StrengthMap[L, S]` (9x10). */
export const DIGITAL_STRENGTH_MAP: readonly (readonly DigitalLogic[])[] = [
  [U, U, U, U, U, U, U, U, U, U],
  [X, X, X, X, X, W, W, W, W, W],
  [O, O, L, O, Z, L, L, Z, O, L],
  [I, H, I, Z, I, H, Z, H, H, I],
  [X, X, X, X, X, W, W, W, W, W],
  [X, X, X, X, X, W, W, W, W, W],
  [O, O, L, O, Z, L, L, Z, O, L],
  [I, H, I, Z, I, H, Z, H, H, I],
  [X, X, X, X, X, W, W, W, W, W],
];

/** `Tables.NXferTable[enable, input]` */
export const DIGITAL_NXFER_TABLE: readonly (readonly DigitalLogic[])[] = [
  [U, U, U, U, U, U, U, U, U],
  [U, X, X, X, X, X, X, X, X],
  [Z, Z, Z, Z, Z, Z, Z, Z, Z],
  [U, X, O, I, Z, W, L, H, X],
  [U, X, X, X, X, X, X, X, X],
  [U, X, X, X, X, X, X, X, X],
  [Z, Z, Z, Z, Z, Z, Z, Z, Z],
  [U, X, O, I, Z, W, L, H, X],
  [U, X, X, X, X, X, X, X, X],
];

/** `Tables.NRXferTable[enable, input]` */
export const DIGITAL_NRXFER_TABLE: readonly (readonly DigitalLogic[])[] = [
  [U, U, U, U, U, U, U, U, U],
  [U, W, W, W, W, W, W, W, W],
  [Z, Z, Z, Z, Z, Z, Z, Z, Z],
  [U, W, L, H, Z, W, L, H, W],
  [U, W, W, W, W, W, W, W, W],
  [U, W, W, W, W, W, W, W, W],
  [Z, Z, Z, Z, Z, Z, Z, Z, Z],
  [U, W, L, H, Z, W, L, H, W],
  [U, W, W, W, W, W, W, W, W],
];

/** `Tables.PXferTable[enable, input]` */
export const DIGITAL_PXFER_TABLE: readonly (readonly DigitalLogic[])[] = [
  [U, U, U, U, U, U, U, U, U],
  [U, X, X, X, X, X, X, X, X],
  [U, X, O, I, Z, W, L, H, X],
  [Z, Z, Z, Z, Z, Z, Z, Z, Z],
  [U, X, X, X, X, X, X, X, X],
  [U, X, X, X, X, X, X, X, X],
  [U, X, O, I, Z, W, L, H, X],
  [Z, Z, Z, Z, Z, Z, Z, Z, Z],
  [U, X, X, X, X, X, X, X, X],
];

/** `Tables.PRXferTable[enable, input]` */
export const DIGITAL_PRXFER_TABLE: readonly (readonly DigitalLogic[])[] = [
  [U, U, U, U, U, U, U, U, U],
  [U, W, W, W, W, W, W, W, W],
  [U, W, L, H, Z, W, L, H, W],
  [Z, Z, Z, Z, Z, Z, Z, Z, Z],
  [U, W, W, W, W, W, W, W, W],
  [U, W, W, W, W, W, W, W, W],
  [U, W, L, H, Z, W, L, H, W],
  [Z, Z, Z, Z, Z, Z, Z, Z, Z],
  [U, W, W, W, W, W, W, W, W],
];

/** `Tables.Buf3sTable[S, UX01, UX01]` (high-active enable). */
export const DIGITAL_BUF3S_TABLE: readonly (readonly (readonly DigitalLogic[])[])[] = [
  [
    [U, U, U, U],
    [U, X, X, X],
    [Z, Z, Z, Z],
    [U, X, O, I],
  ],
  [
    [U, U, U, U],
    [U, X, X, X],
    [Z, Z, Z, Z],
    [U, X, O, H],
  ],
  [
    [U, U, U, U],
    [U, X, X, X],
    [Z, Z, Z, Z],
    [U, X, L, I],
  ],
  [
    [U, U, U, Z],
    [U, X, X, Z],
    [Z, Z, Z, Z],
    [U, X, O, Z],
  ],
  [
    [U, U, U, U],
    [U, X, X, X],
    [Z, Z, Z, Z],
    [U, X, Z, I],
  ],
  [
    [U, U, U, U],
    [U, W, W, W],
    [Z, Z, Z, Z],
    [U, W, L, H],
  ],
  [
    [U, U, U, U],
    [U, W, W, Z],
    [Z, Z, Z, Z],
    [U, W, L, Z],
  ],
  [
    [U, U, U, U],
    [U, W, W, W],
    [Z, Z, Z, Z],
    [U, W, Z, H],
  ],
  [
    [U, U, U, U],
    [U, W, W, W],
    [Z, Z, Z, Z],
    [U, W, O, H],
  ],
  [
    [U, U, U, U],
    [U, W, W, W],
    [Z, Z, Z, Z],
    [U, W, L, I],
  ],
];

/** `Tables.Buf3slTable[S, UX01, UX01]` (low-active enable). */
export const DIGITAL_BUF3SL_TABLE: readonly (readonly (readonly DigitalLogic[])[])[] = [
  [
    [U, U, U, U],
    [U, X, X, X],
    [U, X, O, I],
    [Z, Z, Z, Z],
  ],
  [
    [U, U, U, U],
    [U, X, X, X],
    [U, X, O, H],
    [Z, Z, Z, Z],
  ],
  [
    [U, U, U, U],
    [U, X, X, X],
    [U, X, L, I],
    [Z, Z, Z, Z],
  ],
  [
    [U, U, U, Z],
    [U, X, X, Z],
    [U, X, O, Z],
    [Z, Z, Z, Z],
  ],
  [
    [U, U, U, U],
    [U, X, X, X],
    [U, X, Z, I],
    [Z, Z, Z, Z],
  ],
  [
    [U, U, U, U],
    [U, W, W, W],
    [U, W, L, H],
    [Z, Z, Z, Z],
  ],
  [
    [U, U, U, U],
    [U, W, W, Z],
    [U, W, L, Z],
    [Z, Z, Z, Z],
  ],
  [
    [U, U, U, U],
    [U, W, W, W],
    [U, W, Z, H],
    [Z, Z, Z, Z],
  ],
  [
    [U, U, U, U],
    [U, W, W, W],
    [U, W, O, H],
    [Z, Z, Z, Z],
  ],
  [
    [U, U, U, U],
    [U, W, W, W],
    [U, W, L, I],
    [Z, Z, Z, Z],
  ],
];

/** `Tables.MUX2x1Table[select, input1, input0]` (4x4x4 over UX01). */
export const DIGITAL_MUX2X1_TABLE: readonly (readonly (readonly DigitalLogic[])[])[] = [
  [
    [U, U, U, U],
    [U, U, U, U],
    [U, X, O, I],
    [U, U, U, U],
  ],
  [
    [U, X, U, U],
    [U, X, X, X],
    [U, X, O, I],
    [X, X, X, X],
  ],
  [
    [U, U, O, U],
    [U, X, O, X],
    [U, X, O, I],
    [O, O, O, O],
  ],
  [
    [U, U, U, I],
    [U, X, X, I],
    [U, X, O, I],
    [I, I, I, I],
  ],
];

// ─────────────────────────────────────────────────────────────────────────
// Combinational Gates, Bus Resolution & Converters
// ─────────────────────────────────────────────────────────────────────────

export function evalDigitalNot(x: number): DigitalLogic {
  return DIGITAL_NOT_TABLE[clampDigitalLogic(x) - 1]!;
}

function foldTable2D(table: readonly (readonly DigitalLogic[])[], inputs: ArrayLike<number>): DigitalLogic {
  if (inputs.length === 0) return DigitalLogic.U;
  let acc = clampDigitalLogic(inputs[0]!);
  for (let i = 1; i < inputs.length; i++) {
    acc = table[acc - 1]![clampDigitalLogic(inputs[i]!) - 1]!;
  }
  return acc;
}

export function evalDigitalAnd(inputs: ArrayLike<number>): DigitalLogic {
  return foldTable2D(DIGITAL_AND_TABLE, inputs);
}

export function evalDigitalNand(inputs: ArrayLike<number>): DigitalLogic {
  return evalDigitalNot(evalDigitalAnd(inputs));
}

export function evalDigitalOr(inputs: ArrayLike<number>): DigitalLogic {
  return foldTable2D(DIGITAL_OR_TABLE, inputs);
}

export function evalDigitalNor(inputs: ArrayLike<number>): DigitalLogic {
  return evalDigitalNot(evalDigitalOr(inputs));
}

export function evalDigitalXor(inputs: ArrayLike<number>): DigitalLogic {
  return foldTable2D(DIGITAL_XOR_TABLE, inputs);
}

export function evalDigitalXnor(inputs: ArrayLike<number>): DigitalLogic {
  return evalDigitalNot(evalDigitalXor(inputs));
}

export function evalDigitalWiredX(inputs: ArrayLike<number>): DigitalLogic {
  return foldTable2D(DIGITAL_RESOLUTION_TABLE, inputs);
}

export function evalDigitalBuf3s(strength: number, enable: number, input: number, activeLow = false): DigitalLogic {
  const s = clampDigitalStrength(strength) - 1;
  const en = DIGITAL_UX01_CONV[clampDigitalLogic(enable) - 1]! - 1;
  const inp = DIGITAL_UX01_CONV[clampDigitalLogic(input) - 1]! - 1;
  const tbl = activeLow ? DIGITAL_BUF3SL_TABLE : DIGITAL_BUF3S_TABLE;
  return tbl[s]![en]![inp]!;
}

export function evalDigitalMux2x1(select: number, input1: number, input0: number): DigitalLogic {
  const sel = DIGITAL_UX01_CONV[clampDigitalLogic(select) - 1]! - 1;
  const i1 = DIGITAL_UX01_CONV[clampDigitalLogic(input1) - 1]! - 1;
  const i0 = DIGITAL_UX01_CONV[clampDigitalLogic(input0) - 1]! - 1;
  return DIGITAL_MUX2X1_TABLE[i1]![sel]![i0]!;
}

export function evalDigitalNxfer(enable: number, input: number, resistive = false): DigitalLogic {
  const tbl = resistive ? DIGITAL_NRXFER_TABLE : DIGITAL_NXFER_TABLE;
  return tbl[clampDigitalLogic(enable) - 1]![clampDigitalLogic(input) - 1]!;
}

export function evalDigitalPxfer(enable: number, input: number, resistive = false): DigitalLogic {
  const tbl = resistive ? DIGITAL_PRXFER_TABLE : DIGITAL_PXFER_TABLE;
  return tbl[clampDigitalLogic(enable) - 1]![clampDigitalLogic(input) - 1]!;
}

export function evalDigitalStrength(signal: number, strength: number): DigitalLogic {
  return DIGITAL_STRENGTH_MAP[clampDigitalLogic(signal) - 1]![clampDigitalStrength(strength) - 1]!;
}

export function evalDigitalClockEdge(prevClock: number, clock: number): 0 | 1 | 2 {
  return DIGITAL_CLOCK_MAP[clampDigitalLogic(prevClock) - 1]![clampDigitalLogic(clock) - 1]!;
}

export function logicToX01(x: number): DigitalLogic {
  return DIGITAL_X01_TABLE[clampDigitalLogic(x) - 1]!;
}

export function logicToX01Z(x: number): DigitalLogic {
  return DIGITAL_X01Z_TABLE[clampDigitalLogic(x) - 1]!;
}

export function logicToUX01(x: number): DigitalLogic {
  return DIGITAL_UX01_TABLE[clampDigitalLogic(x) - 1]!;
}

export function booleanToLogic(
  b: boolean,
  low: DigitalLogic = DigitalLogic.Zero,
  high: DigitalLogic = DigitalLogic.One,
): DigitalLogic {
  return b ? high : low;
}

export function logicToBoolean(x: number, strongOnly = false): boolean {
  const l = clampDigitalLogic(x);
  return strongOnly ? l === DigitalLogic.One : l === DigitalLogic.One || l === DigitalLogic.H;
}

export function realToLogic(v: number, upperThreshold = 2.5, lowerThreshold = 0.8): DigitalLogic {
  if (v >= upperThreshold) return DigitalLogic.One;
  if (v <= lowerThreshold) return DigitalLogic.Zero;
  return DigitalLogic.X;
}

export function logicToReal(x: number, lowVal = 0.0, highVal = 5.0, middleVal = 2.5): number {
  const l = clampDigitalLogic(x);
  if (l === DigitalLogic.Zero || l === DigitalLogic.L) return lowVal;
  if (l === DigitalLogic.One || l === DigitalLogic.H) return highVal;
  return middleVal;
}

// ─────────────────────────────────────────────────────────────────────────
// Discrete-Event Delay Evaluators (`TransportDelay`, `InertialDelay`, `InertialDelaySensitive`)
// ─────────────────────────────────────────────────────────────────────────

const DIGITAL_DELAY_EPS = 1e-12;

export interface DigitalDelaySnapshot {
  yAuxiliary: DigitalLogic;
  lastX: DigitalLogic;
  tNext: number;
  hasScheduled: boolean;
  queue?: Array<{ time: number; value: DigitalLogic }>;
}

/**
 * Discrete-event evaluator for `Modelica.Electrical.Digital.Delay.InertialDelaySensitive`
 * (and underlying delay stage for `Gates.*`). Filters pulses shorter than asymmetric `tLH` / `tHL`
 * selected via `Tables.DelayTable[y_old, x]`.
 */
export class InertialDelaySensitiveState {
  public readonly tLH: number;
  public readonly tHL: number;
  public readonly y0: DigitalLogic;
  public yAuxiliary: DigitalLogic;
  public lastX: DigitalLogic;
  public tNext = Infinity;
  public hasScheduled = false;

  constructor(tLH = 0, tHL = 0, y0: DigitalLogic = DigitalLogic.U) {
    this.tLH = tLH;
    this.tHL = tHL;
    this.y0 = clampDigitalLogic(y0);
    this.yAuxiliary = this.y0;
    this.lastX = this.y0;
  }

  public initialize(t0: number, initialX: number): DigitalLogic {
    const x = clampDigitalLogic(initialX);
    this.yAuxiliary = this.y0;
    this.lastX = x;
    this.tNext = Infinity;
    this.hasScheduled = false;

    if (this.tLH <= 0 && this.tHL <= 0) {
      this.yAuxiliary = x;
      return x;
    }

    const lh = DIGITAL_DELAY_TABLE[this.y0 - 1]![x - 1]!;
    const delayTime = lh > 0 ? this.tLH : lh < 0 ? this.tHL : 0;
    if (lh === 0 || Math.abs(delayTime) < DIGITAL_DELAY_EPS) {
      this.yAuxiliary = x;
    } else {
      this.tNext = t0 + delayTime;
      this.hasScheduled = true;
    }
    return this.output(x);
  }

  public step(t: number, nextX: number): DigitalLogic {
    const x = clampDigitalLogic(nextX);
    const hasDelay = this.tLH > 0 || this.tHL > 0;
    if (!hasDelay) {
      this.lastX = x;
      this.yAuxiliary = x;
      this.tNext = Infinity;
      this.hasScheduled = false;
      return x;
    }

    const inputChanged = x !== this.lastX;
    if (inputChanged) {
      const yOld = this.yAuxiliary === DigitalLogic.U ? this.y0 : this.yAuxiliary;
      const lh = DIGITAL_DELAY_TABLE[yOld - 1]![x - 1]!;
      const delayTime = lh > 0 ? this.tLH : lh < 0 ? this.tHL : 0;
      this.lastX = x;
      if (lh === 0 || Math.abs(delayTime) < DIGITAL_DELAY_EPS) {
        this.yAuxiliary = x;
        this.tNext = Infinity;
        this.hasScheduled = false;
      } else {
        this.tNext = t + delayTime;
        this.hasScheduled = true;
      }
    } else if (this.hasScheduled && t >= this.tNext - DIGITAL_DELAY_EPS) {
      this.yAuxiliary = x;
      this.tNext = Infinity;
      this.hasScheduled = false;
    }

    return this.output(x);
  }

  public output(currentX: number): DigitalLogic {
    return this.tLH > 0 || this.tHL > 0 ? this.yAuxiliary : clampDigitalLogic(currentX);
  }

  public saveSnapshot(): DigitalDelaySnapshot {
    return {
      yAuxiliary: this.yAuxiliary,
      lastX: this.lastX,
      tNext: this.tNext,
      hasScheduled: this.hasScheduled,
    };
  }

  public restoreSnapshot(snap: DigitalDelaySnapshot): void {
    this.yAuxiliary = snap.yAuxiliary;
    this.lastX = snap.lastX;
    this.tNext = snap.tNext;
    this.hasScheduled = snap.hasScheduled;
  }
}

/**
 * Discrete-event evaluator for `Modelica.Electrical.Digital.Delay.InertialDelay`.
 */
export class InertialDelayState {
  public readonly delayTime: number;
  public readonly y0: DigitalLogic;
  public yAuxiliary: DigitalLogic;
  public lastX: DigitalLogic;
  public tNext = Infinity;
  public hasScheduled = false;

  constructor(delayTime = 0, y0: DigitalLogic = DigitalLogic.U) {
    this.delayTime = delayTime;
    this.y0 = clampDigitalLogic(y0);
    this.yAuxiliary = this.y0;
    this.lastX = this.y0;
  }

  public initialize(t0: number, initialX: number): DigitalLogic {
    const x = clampDigitalLogic(initialX);
    this.yAuxiliary = this.y0;
    this.lastX = x;
    this.tNext = this.delayTime > 0 ? t0 + this.delayTime : Infinity;
    this.hasScheduled = this.delayTime > 0 && x !== this.y0;
    return this.output(x);
  }

  public step(t: number, nextX: number): DigitalLogic {
    const x = clampDigitalLogic(nextX);
    if (!(this.delayTime > 0)) {
      this.lastX = x;
      this.yAuxiliary = x;
      this.tNext = Infinity;
      this.hasScheduled = false;
      return x;
    }
    if (x !== this.lastX) {
      this.lastX = x;
      this.tNext = t + this.delayTime;
      this.hasScheduled = true;
    } else if (this.hasScheduled && t >= this.tNext - DIGITAL_DELAY_EPS) {
      this.yAuxiliary = x;
      this.tNext = Infinity;
      this.hasScheduled = false;
    }
    return this.output(x);
  }

  public output(currentX: number): DigitalLogic {
    return this.delayTime > 0 ? this.yAuxiliary : clampDigitalLogic(currentX);
  }

  public saveSnapshot(): DigitalDelaySnapshot {
    return {
      yAuxiliary: this.yAuxiliary,
      lastX: this.lastX,
      tNext: this.tNext,
      hasScheduled: this.hasScheduled,
    };
  }

  public restoreSnapshot(snap: DigitalDelaySnapshot): void {
    this.yAuxiliary = snap.yAuxiliary;
    this.lastX = snap.lastX;
    this.tNext = snap.tNext;
    this.hasScheduled = snap.hasScheduled;
  }
}

/**
 * Pure FIFO discrete-event delay for `Modelica.Electrical.Digital.Delay.TransportDelay`.
 * Preserves pulses of arbitrary width (`delayTime > 0`).
 */
export class TransportDelayState {
  public readonly delayTime: number;
  public readonly y0: DigitalLogic;
  public yCurrent: DigitalLogic;
  public lastX: DigitalLogic;
  private startTime = 0;
  private queue: Array<{ time: number; value: DigitalLogic }> = [];

  constructor(delayTime = 0, y0: DigitalLogic = DigitalLogic.U) {
    this.delayTime = delayTime;
    this.y0 = clampDigitalLogic(y0);
    this.yCurrent = this.y0;
    this.lastX = this.y0;
  }

  public initialize(t0: number, initialX: number): DigitalLogic {
    const x = clampDigitalLogic(initialX);
    this.startTime = t0;
    this.lastX = x;
    this.queue = [];
    if (this.delayTime > 0) {
      this.yCurrent = this.y0;
      if (x !== this.y0) {
        this.queue.push({ time: t0 + this.delayTime, value: x });
      }
      return this.y0;
    }
    this.yCurrent = x;
    return x;
  }

  public get nextEventTime(): number {
    return this.queue.length > 0 ? this.queue[0]!.time : Infinity;
  }

  public getPendingEventTimes(): number[] {
    return this.queue.map((e) => e.time);
  }

  public step(t: number, nextX: number): DigitalLogic {
    const x = clampDigitalLogic(nextX);
    if (!(this.delayTime > 0)) {
      this.lastX = x;
      this.yCurrent = x;
      return x;
    }

    while (this.queue.length > 0 && t >= this.queue[0]!.time - DIGITAL_DELAY_EPS) {
      const ev = this.queue.shift()!;
      this.yCurrent = ev.value;
    }

    if (x !== this.lastX) {
      this.lastX = x;
      const deliverAt = t + this.delayTime;
      const tail = this.queue[this.queue.length - 1];
      if (tail && Math.abs(tail.time - deliverAt) <= DIGITAL_DELAY_EPS) {
        tail.value = x;
      } else {
        this.queue.push({ time: deliverAt, value: x });
      }
    }

    return t < this.startTime + this.delayTime - DIGITAL_DELAY_EPS ? this.y0 : this.yCurrent;
  }

  public saveSnapshot(): DigitalDelaySnapshot {
    return {
      yAuxiliary: this.yCurrent,
      lastX: this.lastX,
      tNext: this.nextEventTime,
      hasScheduled: this.queue.length > 0,
      queue: this.queue.map((e) => ({ ...e })),
    };
  }

  public restoreSnapshot(snap: DigitalDelaySnapshot): void {
    this.yCurrent = snap.yAuxiliary;
    this.lastX = snap.lastX;
    this.queue = snap.queue ? snap.queue.map((e) => ({ ...e })) : [];
  }
}

// ─────────────────────────────────────────────────────────────────────────
// Composite Gate Helper (`Modelica.Electrical.Digital.Gates.*`)
// ─────────────────────────────────────────────────────────────────────────

export type DigitalGateKind =
  "BufGate" | "InvGate" | "AndGate" | "NandGate" | "OrGate" | "NorGate" | "XorGate" | "XnorGate";

/**
 * Evaluates any `Modelica.Electrical.Digital.Gates.*` block (combinational `Basic.*` + `InertialDelaySensitive`).
 */
export class DigitalGateBlock {
  public readonly kind: DigitalGateKind;
  public readonly delay: InertialDelaySensitiveState;

  constructor(kind: DigitalGateKind, tLH = 0, tHL = 0, y0: DigitalLogic = DigitalLogic.U) {
    this.kind = kind;
    this.delay = new InertialDelaySensitiveState(tLH, tHL, y0);
  }

  public evalCombinational(inputs: ArrayLike<number>): DigitalLogic {
    switch (this.kind) {
      case "BufGate":
        return inputs.length > 0 ? clampDigitalLogic(inputs[0]!) : DigitalLogic.U;
      case "InvGate":
        return evalDigitalNot(inputs.length > 0 ? inputs[0]! : DigitalLogic.U);
      case "AndGate":
        return evalDigitalAnd(inputs);
      case "NandGate":
        return evalDigitalNand(inputs);
      case "OrGate":
        return evalDigitalOr(inputs);
      case "NorGate":
        return evalDigitalNor(inputs);
      case "XorGate":
        return evalDigitalXor(inputs);
      case "XnorGate":
        return evalDigitalXnor(inputs);
    }
  }

  public initialize(t0: number, inputs: ArrayLike<number>): DigitalLogic {
    return this.delay.initialize(t0, this.evalCombinational(inputs));
  }

  public step(t: number, inputs: ArrayLike<number>): DigitalLogic {
    return this.delay.step(t, this.evalCombinational(inputs));
  }
}

// ─────────────────────────────────────────────────────────────────────────
// Digital Table Lookup & Scalarized Enum Subscript Population
// ─────────────────────────────────────────────────────────────────────────

const LOGIC_LITERAL_ORDINALS: Readonly<Record<string, DigitalLogic>> = {
  "'U'": DigitalLogic.U,
  "'X'": DigitalLogic.X,
  "'0'": DigitalLogic.Zero,
  "'1'": DigitalLogic.One,
  "'Z'": DigitalLogic.Z,
  "'W'": DigitalLogic.W,
  "'L'": DigitalLogic.L,
  "'H'": DigitalLogic.H,
  "'-'": DigitalLogic.DontCare,
};

const DIGITAL_TABLE_PREFIX = "Modelica.Electrical.Digital.Tables.";

function clampIdx(raw: number, len: number): number {
  const idx = Math.round(raw) - 1;
  if (!Number.isFinite(idx) || idx < 0) return 0;
  return idx >= len ? len - 1 : idx;
}

/**
 * Evaluates a `Modelica.Electrical.Digital.Tables.<TableName>` entry using 1-based Modelica indices.
 */
export function evalDigitalTableByName(tableName: string, indices: ArrayLike<number>): number | null {
  const shortName = tableName.startsWith(DIGITAL_TABLE_PREFIX)
    ? tableName.slice(DIGITAL_TABLE_PREFIX.length)
    : tableName;
  const i0 = indices.length > 0 ? indices[0]! : 1;
  const i1 = indices.length > 1 ? indices[1]! : 1;
  const i2 = indices.length > 2 ? indices[2]! : 1;

  switch (shortName) {
    case "NotTable":
      return DIGITAL_NOT_TABLE[clampIdx(i0, 9)]!;
    case "X01Table":
      return DIGITAL_X01_TABLE[clampIdx(i0, 9)]!;
    case "X01ZTable":
      return DIGITAL_X01Z_TABLE[clampIdx(i0, 9)]!;
    case "UX01Table":
      return DIGITAL_UX01_TABLE[clampIdx(i0, 9)]!;
    case "UX01Conv":
      return DIGITAL_UX01_CONV[clampIdx(i0, 9)]!;
    case "AndTable":
      return DIGITAL_AND_TABLE[clampIdx(i0, 9)]![clampIdx(i1, 9)]!;
    case "OrTable":
      return DIGITAL_OR_TABLE[clampIdx(i0, 9)]![clampIdx(i1, 9)]!;
    case "XorTable":
      return DIGITAL_XOR_TABLE[clampIdx(i0, 9)]![clampIdx(i1, 9)]!;
    case "ResolutionTable":
      return DIGITAL_RESOLUTION_TABLE[clampIdx(i0, 9)]![clampIdx(i1, 9)]!;
    case "DelayTable":
      return DIGITAL_DELAY_TABLE[clampIdx(i0, 9)]![clampIdx(i1, 9)]!;
    case "ClockMap":
      return DIGITAL_CLOCK_MAP[clampIdx(i0, 9)]![clampIdx(i1, 9)]!;
    case "NXferTable":
      return DIGITAL_NXFER_TABLE[clampIdx(i0, 9)]![clampIdx(i1, 9)]!;
    case "NRXferTable":
      return DIGITAL_NRXFER_TABLE[clampIdx(i0, 9)]![clampIdx(i1, 9)]!;
    case "PXferTable":
      return DIGITAL_PXFER_TABLE[clampIdx(i0, 9)]![clampIdx(i1, 9)]!;
    case "PRXferTable":
      return DIGITAL_PRXFER_TABLE[clampIdx(i0, 9)]![clampIdx(i1, 9)]!;
    case "StrengthMap":
      return DIGITAL_STRENGTH_MAP[clampIdx(i0, 9)]![clampIdx(i1, 10)]!;
    case "Buf3sTable":
      return DIGITAL_BUF3S_TABLE[clampIdx(i0, 10)]![clampIdx(i1, 4)]![clampIdx(i2, 4)]!;
    case "Buf3slTable":
      return DIGITAL_BUF3SL_TABLE[clampIdx(i0, 10)]![clampIdx(i1, 4)]![clampIdx(i2, 4)]!;
    case "MUX2x1Table":
      return DIGITAL_MUX2X1_TABLE[clampIdx(i0, 4)]![clampIdx(i1, 4)]![clampIdx(i2, 4)]!;
    default:
      return null;
  }
}

function getDigitalTableDims(shortName: string): number[] | null {
  switch (shortName) {
    case "NotTable":
    case "X01Table":
    case "X01ZTable":
    case "UX01Table":
    case "UX01Conv":
      return [9];
    case "AndTable":
    case "OrTable":
    case "XorTable":
    case "ResolutionTable":
    case "DelayTable":
    case "ClockMap":
    case "NXferTable":
    case "NRXferTable":
    case "PXferTable":
    case "PRXferTable":
      return [9, 9];
    case "StrengthMap":
      return [9, 10];
    case "Buf3sTable":
    case "Buf3slTable":
      return [10, 4, 4];
    case "MUX2x1Table":
      return [4, 4, 4];
    default:
      return null;
  }
}

interface EnumSubscriptAlias {
  origNameId: number;
  numericNameId: number;
}

function collectEnumSubscriptAliases(arena: DAEBuilder): EnumSubscriptAlias[] {
  const aliases: EnumSubscriptAlias[] = [];
  const enumRe = /Modelica\.Electrical\.Digital\.Interfaces\.(?:Logic|UX01)\.('[UX01ZWLH-]')/g;
  for (let v = 0; v < arena.varCount; v++) {
    const name = arena.getVarName(v);
    if (!name.includes("Modelica.Electrical.Digital.Interfaces.") || !name.includes("[")) continue;
    const numericName = name.replace(enumRe, (_m, lit: string) => String(LOGIC_LITERAL_ORDINALS[lit] ?? 1));
    if (numericName !== name) {
      aliases.push({
        origNameId: arena.getVarNameId(v),
        numericNameId: arena.interner.intern(numericName),
      });
    }
  }
  return aliases;
}

function collectReferencedDigitalTables(arena: DAEBuilder): string[] {
  const found = new Set<string>();
  for (let id = 0; id < arena.interner.size; id++) {
    const s = arena.interner.resolve(id);
    if (!s || !s.startsWith(DIGITAL_TABLE_PREFIX)) continue;
    const bracket = s.indexOf("[");
    const shortName = (
      bracket >= 0 ? s.slice(DIGITAL_TABLE_PREFIX.length, bracket) : s.slice(DIGITAL_TABLE_PREFIX.length)
    ).trim();
    if (getDigitalTableDims(shortName)) {
      found.add(shortName);
    }
  }
  return Array.from(found);
}

/**
 * Populates `valuesByStringId` slots for all `Modelica.Electrical.Digital.Tables.*` referenced
 * in `arena`, as well as numeric subscript aliases for enum-indexed parameter arrays (`ResetMap`, `ResetSetMap`, etc.).
 */
export function populateDigitalTablesInEnv(
  arena: DAEBuilder,
  valuesByStringId: Float64Array,
  referencedTables?: string[],
  enumAliases?: EnumSubscriptAlias[],
): void {
  const tables = referencedTables ?? collectReferencedDigitalTables(arena);
  for (const shortName of tables) {
    const dims = getDigitalTableDims(shortName);
    if (!dims) continue;
    const fqn = `${DIGITAL_TABLE_PREFIX}${shortName}`;
    if (dims.length === 1) {
      const n0 = dims[0]!;
      for (let i = 1; i <= n0; i++) {
        const val = evalDigitalTableByName(shortName, [i]);
        if (val === null) continue;
        const nid = arena.interner.intern(`${fqn}[${i}]`);
        if (nid >= 0 && nid < valuesByStringId.length) valuesByStringId[nid] = val;
      }
    } else if (dims.length === 2) {
      const n0 = dims[0]!;
      const n1 = dims[1]!;
      for (let i = 1; i <= n0; i++) {
        for (let j = 1; j <= n1; j++) {
          const val = evalDigitalTableByName(shortName, [i, j]);
          if (val === null) continue;
          const nid = arena.interner.intern(`${fqn}[${i},${j}]`);
          if (nid >= 0 && nid < valuesByStringId.length) valuesByStringId[nid] = val;
        }
      }
    } else if (dims.length === 3) {
      const n0 = dims[0]!;
      const n1 = dims[1]!;
      const n2 = dims[2]!;
      for (let i = 1; i <= n0; i++) {
        for (let j = 1; j <= n1; j++) {
          for (let k = 1; k <= n2; k++) {
            const val = evalDigitalTableByName(shortName, [i, j, k]);
            if (val === null) continue;
            const nid = arena.interner.intern(`${fqn}[${i},${j},${k}]`);
            if (nid >= 0 && nid < valuesByStringId.length) valuesByStringId[nid] = val;
          }
        }
      }
    }
  }

  const aliases = enumAliases ?? collectEnumSubscriptAliases(arena);
  for (const al of aliases) {
    if (
      al.origNameId >= 0 &&
      al.origNameId < valuesByStringId.length &&
      al.numericNameId >= 0 &&
      al.numericNameId < valuesByStringId.length
    ) {
      valuesByStringId[al.numericNameId] = valuesByStringId[al.origNameId] ?? 0;
    }
  }
}

// ─────────────────────────────────────────────────────────────────────────
// Pre-Aware Digital Algorithm Executor & Written-Variable Collector
// ─────────────────────────────────────────────────────────────────────────

function countStmtSlots(arena: DAEBuilder, startIdx: number, count: number): number {
  let slots = 0;
  let idx = startIdx;
  for (let k = 0; k < count; k++) {
    const kind = arena.getStmtKind(idx);
    if (kind === StmtKind.For || kind === StmtKind.While) {
      const bodyCount = kind === StmtKind.For ? arena.getStmtRight(idx) : arena.getStmtLeft(idx);
      const bodySlots = countStmtSlots(arena, idx + 1, bodyCount);
      slots += 1 + bodySlots;
      idx += 1 + bodySlots;
    } else if (kind === StmtKind.If || kind === StmtKind.When) {
      const thenCount = arena.getStmtLeft(idx);
      const branchCount = arena.getStmtRight(idx);
      const thenSlots = countStmtSlots(arena, idx + 1, thenCount);
      let branchTotal = 0;
      let bIdx = idx + 1 + thenSlots;
      for (let b = 0; b < branchCount; b++) {
        const bCount = arena.getStmtLeft(bIdx);
        const bSlots = countStmtSlots(arena, bIdx + 1, bCount);
        branchTotal += 1 + bSlots;
        bIdx += 1 + bSlots;
      }
      slots += 1 + thenSlots + branchTotal;
      idx += 1 + thenSlots + branchTotal;
    } else {
      slots += 1;
      idx += 1;
    }
  }
  return slots;
}

function getSubscriptArgExprId(arena: DAEBuilder, exprId: number, firstSub: number, idx: number): number {
  if (idx === 0) return firstSub;
  const slotIdx = exprId + idx;
  if (slotIdx < arena.exprCount && arena.getExprKind(slotIdx) === ExprKind.Tuple) {
    return arena.getExprLeft(slotIdx);
  }
  return firstSub + idx;
}

function resolveSubscriptBaseName(arena: DAEBuilder, exprId: number): string | null {
  const baseExprId = arena.getExprData1(exprId);
  if (baseExprId < 0 || baseExprId >= arena.exprCount) return null;
  if (arena.getExprKind(baseExprId) === ExprKind.Name) {
    return arena.interner.resolve(arena.getExprData1(baseExprId)) ?? null;
  }
  return null;
}

const STRENGTH_LITERAL_ORDINALS: Readonly<Record<string, DigitalStrength>> = {
  "'S_X01'": DigitalStrength.S_X01,
  "'S_X0H'": DigitalStrength.S_X0H,
  "'S_XL1'": DigitalStrength.S_XL1,
  "'S_X0Z'": DigitalStrength.S_X0Z,
  "'S_XZ1'": DigitalStrength.S_XZ1,
  "'S_WLH'": DigitalStrength.S_WLH,
  "'S_WLZ'": DigitalStrength.S_WLZ,
  "'S_WZH'": DigitalStrength.S_WZH,
  "'S_W0H'": DigitalStrength.S_W0H,
  "'S_WL1'": DigitalStrength.S_WL1,
};

function splitTopLevelSubscriptArgs(inside: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let inQuote = false;
  let start = 0;
  for (let i = 0; i < inside.length; i++) {
    const ch = inside[i]!;
    if (ch === "'") {
      inQuote = !inQuote;
    } else if (!inQuote) {
      if (ch === "[" || ch === "(") depth++;
      else if (ch === "]" || ch === ")") depth = Math.max(0, depth - 1);
      else if (ch === "," && depth === 0) {
        parts.push(inside.slice(start, i).trim());
        start = i + 1;
      }
    }
  }
  parts.push(inside.slice(start).trim());
  return parts;
}

function findLastTopLevelBracketSpan(s: string): { open: number; close: number } | null {
  if (!s.endsWith("]")) return null;
  let depth = 0;
  let inQuote = false;
  for (let i = s.length - 1; i >= 0; i--) {
    const ch = s[i]!;
    if (ch === "'") {
      inQuote = !inQuote;
    } else if (!inQuote) {
      if (ch === "]") depth++;
      else if (ch === "[") {
        depth--;
        if (depth === 0) return { open: i, close: s.length - 1 };
      }
    }
  }
  return null;
}

function isWrappedCall(s: string, prefix: string): boolean {
  if (!s.startsWith(prefix) || !s.endsWith(")")) return false;
  let depth = 0;
  let inQuote = false;
  for (let i = prefix.length - 1; i < s.length; i++) {
    const ch = s[i]!;
    if (ch === "'") inQuote = !inQuote;
    else if (!inQuote) {
      if (ch === "(") depth++;
      else if (ch === ")") {
        depth--;
        if (depth === 0) return i === s.length - 1;
      }
    }
  }
  return false;
}

/**
 * Evaluates a possibly unexpanded OMC-compat `ExprKind.Name` string containing dynamic subscripts
 * (e.g. `"e_table.x[i]"`, `"Modelica.Electrical.Digital.Tables.Buf3sTable[1,UX01Conv[enable],UX01Conv[x]]"`,
 * `"dFFR.ResetMap[dFFR.reset]"`, `"pre(clock)"`, or enum literals).
 */
export function evalDynamicDigitalNameStr(
  arena: DAEBuilder,
  rawName: string,
  env: Float64Array,
  preEnv?: Float64Array,
  loopEnv?: Map<string, number>,
): number {
  const s = rawName.trim();
  if (!s) return 0;
  if (loopEnv?.has(s)) return loopEnv.get(s)!;

  if (/^[+-]?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(s)) {
    return Number(s);
  }
  if (s === "true") return 1;
  if (s === "false") return 0;

  if (s.endsWith("'")) {
    const firstQ = s.lastIndexOf("'", s.length - 2);
    if (firstQ >= 0) {
      const lit = s.slice(firstQ);
      if (lit in LOGIC_LITERAL_ORDINALS) return LOGIC_LITERAL_ORDINALS[lit]!;
      if (lit in STRENGTH_LITERAL_ORDINALS) return STRENGTH_LITERAL_ORDINALS[lit]!;
    }
  }

  if (isWrappedCall(s, "pre(")) {
    const snap = preEnv ?? env;
    return evalDynamicDigitalNameStr(arena, s.slice(4, -1), snap, snap, loopEnv);
  }

  const directId = arena.interner.intern(s);
  if (directId >= 0 && arena.lookupVariable(directId) >= 0) {
    return directId < env.length ? (env[directId] ?? 0) : 0;
  }

  const span = findLastTopLevelBracketSpan(s);
  if (span) {
    const base = s.slice(0, span.open).trim();
    const inside = s.slice(span.open + 1, span.close);
    const argStrs = splitTopLevelSubscriptArgs(inside);
    const indices = argStrs.map((a) => evalDynamicDigitalNameStr(arena, a, env, preEnv, loopEnv));
    if (base.startsWith(DIGITAL_TABLE_PREFIX) || base.includes("Electrical.Digital.Tables.")) {
      const tblVal = evalDigitalTableByName(base, indices);
      if (tblVal !== null) return tblVal;
    }
    const concrete = `${base}[${indices.map((x) => Math.round(x)).join(",")}]`;
    const cid = arena.interner.intern(concrete);
    if (cid >= 0 && cid < env.length) {
      return env[cid] ?? 0;
    }
  }

  if (loopEnv && loopEnv.size > 0 && s.includes("[")) {
    const expanded = s.replace(/\[([^\]]+)\]/g, (_m, inner: string) => {
      const parts = inner.split(",").map((p) => {
        const pt = p.trim();
        return loopEnv.has(pt) ? String(Math.round(loopEnv.get(pt)!)) : pt;
      });
      return `[${parts.join(",")}]`;
    });
    if (expanded !== s) {
      const eid = arena.interner.intern(expanded);
      if (eid >= 0 && eid < env.length) return env[eid] ?? 0;
    }
  }

  return directId >= 0 && directId < env.length ? (env[directId] ?? 0) : 0;
}

function evalDigitalExpr(
  arena: DAEBuilder,
  exprId: number,
  env: Float64Array,
  preEnv: Float64Array,
  loopEnv?: Map<string, number>,
): number {
  if (exprId < 0) return 0;
  const k = arena.getExprKind(exprId);
  switch (k) {
    case ExprKind.RealLiteral:
      return arena.getExprRealValue(exprId);
    case ExprKind.IntLiteral:
    case ExprKind.BoolLiteral:
    case ExprKind.EnumLiteral:
      return arena.getExprData1(exprId);
    case ExprKind.Name: {
      const nid = arena.getExprData1(exprId);
      const nameStr = arena.interner.resolve(nid);
      if (!nameStr) return nid >= 0 && nid < env.length ? (env[nid] ?? 0) : 0;
      if (loopEnv?.has(nameStr)) return loopEnv.get(nameStr)!;
      if (nameStr.includes("[") && arena.lookupVariable(nid) < 0) {
        return evalDynamicDigitalNameStr(arena, nameStr, env, preEnv, loopEnv);
      }
      if (loopEnv && loopEnv.size > 0 && nameStr.includes("[")) {
        return evalDynamicDigitalNameStr(arena, nameStr, env, preEnv, loopEnv);
      }
      return nid >= 0 && nid < env.length ? (env[nid] ?? 0) : 0;
    }
    case ExprKind.Pre:
      return evalDigitalExpr(arena, arena.getExprData1(exprId), preEnv, preEnv, loopEnv);
    case ExprKind.Negate:
      return -evalDigitalExpr(arena, arena.getExprLeft(exprId), env, preEnv, loopEnv);
    case ExprKind.Unary: {
      const op = arena.getExprData1(exprId) as UnaryOp;
      const v = evalDigitalExpr(arena, arena.getExprLeft(exprId), env, preEnv, loopEnv);
      if (op === UnaryOp.Negate) return -v;
      if (op === UnaryOp.Not) return v === 0 ? 1 : 0;
      return v;
    }
    case ExprKind.Binary: {
      const op = arena.getExprData1(exprId) as BinOp;
      const l = evalDigitalExpr(arena, arena.getExprLeft(exprId), env, preEnv, loopEnv);
      const r = evalDigitalExpr(arena, arena.getExprRight(exprId), env, preEnv, loopEnv);
      switch (op) {
        case BinOp.Add:
        case BinOp.ElemAdd:
          return l + r;
        case BinOp.Sub:
        case BinOp.ElemSub:
          return l - r;
        case BinOp.Mul:
        case BinOp.ElemMul:
          return l * r;
        case BinOp.Div:
        case BinOp.ElemDiv:
          return l / r;
        case BinOp.Pow:
        case BinOp.ElemPow:
          return Math.pow(l, r);
        case BinOp.Lt:
          return l < r ? 1 : 0;
        case BinOp.Lte:
          return l <= r ? 1 : 0;
        case BinOp.Gt:
          return l > r ? 1 : 0;
        case BinOp.Gte:
          return l >= r ? 1 : 0;
        case BinOp.Eq:
          return l === r ? 1 : 0;
        case BinOp.Neq:
          return l !== r ? 1 : 0;
        case BinOp.And:
          return l !== 0 && r !== 0 ? 1 : 0;
        case BinOp.Or:
          return l !== 0 || r !== 0 ? 1 : 0;
        default:
          return evaluateArenaRuntime(arena, exprId, env, preEnv);
      }
    }
    case ExprKind.IfElse: {
      const c = evalDigitalExpr(arena, arena.getExprData1(exprId), env, preEnv, loopEnv);
      return c !== 0
        ? evalDigitalExpr(arena, arena.getExprLeft(exprId), env, preEnv, loopEnv)
        : evalDigitalExpr(arena, arena.getExprRight(exprId), env, preEnv, loopEnv);
    }
    case ExprKind.Subscript: {
      const baseName = resolveSubscriptBaseName(arena, exprId);
      if (baseName) {
        const rawCount = arena.getExprRight(exprId);
        const firstSub = arena.getExprLeft(exprId);
        const subCount = rawCount > 0 && rawCount !== 0xffffffff ? rawCount : firstSub >= 0 ? 1 : 0;
        const idxs: number[] = [];
        for (let s = 0; s < subCount; s++) {
          const subId = getSubscriptArgExprId(arena, exprId, firstSub, s);
          idxs.push(evalDigitalExpr(arena, subId, env, preEnv, loopEnv));
        }
        if (baseName.startsWith(DIGITAL_TABLE_PREFIX) || baseName.includes("Electrical.Digital.Tables.")) {
          const tblVal = evalDigitalTableByName(baseName, idxs);
          if (tblVal !== null) return tblVal;
        }
        const nid = arena.interner.intern(`${baseName}[${idxs.map((x) => Math.round(x)).join(",")}]`);
        return nid >= 0 && nid < env.length ? (env[nid] ?? 0) : 0;
      }
      const arrTargetId = resolveDigitalArrayCtorSubscriptExprId(arena, exprId, env, preEnv, loopEnv);
      if (arrTargetId >= 0) {
        return evalDigitalExpr(arena, arrTargetId, env, preEnv, loopEnv);
      }
      return evaluateArenaRuntime(arena, exprId, env, preEnv);
    }
    case ExprKind.Call: {
      const fnName = arena.interner.resolve(arena.getExprData1(exprId)) ?? "";
      const firstArg = arena.getExprLeft(exprId);
      const argc = arena.getExprRight(exprId);
      if (fnName === "pre" && argc > 0) {
        return evalDigitalExpr(arena, firstArg, preEnv, preEnv, loopEnv);
      }
      if (fnName === "change" && argc > 0) {
        const curr = evalDigitalExpr(arena, firstArg, env, preEnv, loopEnv);
        const prev = evalDigitalExpr(arena, firstArg, preEnv, preEnv, loopEnv);
        return curr !== prev ? 1 : 0;
      }
      if (fnName === "edge" && argc > 0) {
        const curr = evalDigitalExpr(arena, firstArg, env, preEnv, loopEnv);
        const prev = evalDigitalExpr(arena, firstArg, preEnv, preEnv, loopEnv);
        return curr !== 0 && prev === 0 ? 1 : 0;
      }
      if ((fnName === "address" || fnName.endsWith(".address")) && argc >= 1) {
        const nAddr = Math.max(0, Math.round(evalDigitalExpr(arena, firstArg, env, preEnv, loopEnv)));
        const bits: number[] = [];
        if (argc >= 2) {
          const secondArg = arena.getExprLeft(exprId + 1);
          if (secondArg >= 0 && arena.getExprKind(secondArg) === ExprKind.ArrayCtor) {
            bits.push(...readArrayCtorElements(arena, secondArg, env, preEnv, loopEnv));
          }
        }
        if (bits.length < nAddr) {
          let addrPrefix = "";
          if (fnName.endsWith(".address")) {
            const parts = fnName.slice(0, -".address".length).split(".");
            for (let p = 0; p < parts.length; p++) {
              const cand = parts.slice(p).join(".");
              if (arena.getVarIdxByName(`${cand}.addr[1]`) >= 0) {
                addrPrefix = `${cand}.`;
                break;
              }
            }
          }
          for (let b = 1; b <= nAddr; b++) {
            const nid = arena.interner.intern(`${addrPrefix}addr[${b}]`);
            bits.push(nid >= 0 && nid < env.length ? (env[nid] ?? DigitalLogic.U) : DigitalLogic.U);
          }
        }
        let intAddr = 1;
        for (let b = 0; b < nAddr; b++) {
          const x01 = DIGITAL_X01_TABLE[clampIdx(bits[b] ?? DigitalLogic.U, 9)]!;
          if (x01 === DigitalLogic.One) {
            intAddr += 1 << b;
          } else if (x01 === DigitalLogic.X) {
            intAddr = 0;
            break;
          }
        }
        return intAddr;
      }
      return evaluateArenaRuntime(arena, exprId, env, preEnv);
    }
    default:
      return evaluateArenaRuntime(arena, exprId, env, preEnv);
  }
}

function assignDigitalTarget(
  arena: DAEBuilder,
  targetExprId: number,
  val: number,
  env: Float64Array,
  preEnv: Float64Array,
  loopEnv?: Map<string, number>,
): void {
  if (targetExprId < 0) return;
  const k = arena.getExprKind(targetExprId);
  if (k === ExprKind.Name) {
    const nid = arena.getExprData1(targetExprId);
    const nameStr = arena.interner.resolve(nid);
    if (nameStr && nameStr.includes("[") && arena.lookupVariable(nid) < 0) {
      const span = findLastTopLevelBracketSpan(nameStr);
      if (span) {
        const base = nameStr.slice(0, span.open).trim();
        const argStrs = splitTopLevelSubscriptArgs(nameStr.slice(span.open + 1, span.close));
        const idxs = argStrs.map((a) => Math.round(evalDynamicDigitalNameStr(arena, a, env, preEnv, loopEnv)));
        const cid = arena.interner.intern(`${base}[${idxs.join(",")}]`);
        if (cid >= 0 && cid < env.length) env[cid] = val;
        return;
      }
    }
    if (nid >= 0 && nid < env.length) env[nid] = val;
    return;
  }
  if (k === ExprKind.Subscript) {
    const baseName = resolveSubscriptBaseName(arena, targetExprId);
    if (!baseName) return;
    const rawCount = arena.getExprRight(targetExprId);
    const firstSub = arena.getExprLeft(targetExprId);
    const subCount = rawCount > 0 && rawCount !== 0xffffffff ? rawCount : firstSub >= 0 ? 1 : 0;
    const idxs: number[] = [];
    for (let s = 0; s < subCount; s++) {
      const subId = getSubscriptArgExprId(arena, targetExprId, firstSub, s);
      const sv = evalDigitalExpr(arena, subId, env, preEnv, loopEnv);
      idxs.push(Math.round(sv));
    }
    const fullName = `${baseName}[${idxs.join(",")}]`;
    const nid = arena.interner.intern(fullName);
    if (nid >= 0 && nid < env.length) env[nid] = val;
  }
}

function collectArrayElementVarIdxs(arena: DAEBuilder, baseName: string): number[] {
  const out: number[] = [];
  const prefix = `${baseName}[`;
  for (let v = 0; v < arena.varCount; v++) {
    if (arena.getVarName(v).startsWith(prefix)) out.push(v);
  }
  return out;
}

function collectWrittenVarIdxsInRange(arena: DAEBuilder, startIdx: number, slotCount: number, out: Set<number>): void {
  let i = startIdx;
  const endIdx = startIdx + slotCount;
  while (i < endIdx) {
    const kind = arena.getStmtKind(i);
    const data1 = arena.getStmtData1(i);
    const left = arena.getStmtLeft(i);
    const right = arena.getStmtRight(i);
    let nextIdx = i + 1;
    if (kind === StmtKind.Assignment) {
      if (data1 >= 0) {
        const ek = arena.getExprKind(data1);
        if (ek === ExprKind.Name) {
          const nid = arena.getExprData1(data1);
          const vIdx = arena.lookupVariable(nid);
          if (vIdx >= 0) {
            out.add(vIdx);
          } else {
            const rawName = arena.interner.resolve(nid);
            if (rawName) {
              const bIdx = rawName.indexOf("[");
              const base = bIdx >= 0 ? rawName.slice(0, bIdx) : rawName;
              for (const v of collectArrayElementVarIdxs(arena, base)) out.add(v);
            }
          }
        } else if (ek === ExprKind.Subscript) {
          const baseName = resolveSubscriptBaseName(arena, data1);
          if (baseName) {
            for (const v of collectArrayElementVarIdxs(arena, baseName)) out.add(v);
          }
        }
      }
    } else if (kind === StmtKind.For || kind === StmtKind.While) {
      const bodyCount = kind === StmtKind.For ? right : left;
      const bodySlots = countStmtSlots(arena, i + 1, bodyCount);
      nextIdx = i + 1 + bodySlots;
      collectWrittenVarIdxsInRange(arena, i + 1, bodySlots, out);
    } else if (kind === StmtKind.If || kind === StmtKind.When) {
      const thenSlots = countStmtSlots(arena, i + 1, left);
      collectWrittenVarIdxsInRange(arena, i + 1, thenSlots, out);
      let bIdx = i + 1 + thenSlots;
      for (let b = 0; b < right; b++) {
        const bCount = arena.getStmtLeft(bIdx);
        const bSlots = countStmtSlots(arena, bIdx + 1, bCount);
        collectWrittenVarIdxsInRange(arena, bIdx + 1, bSlots, out);
        bIdx += 1 + bSlots;
      }
      nextIdx = bIdx;
    }
    i = nextIdx;
  }
}

/**
 * Collects variable indices assigned inside `arena.algorithmSections` (including scalarized elements
 * of indexed targets inside `for` loops), used to reverse BLT-inverted source/gate connections.
 */
export function collectAlgorithmWrittenVarIdxs(arena: DAEBuilder): Set<number> {
  const out = new Set<number>();
  for (const sec of arena.algorithmSections) {
    collectWrittenVarIdxsInRange(arena, sec.start, sec.count, out);
  }
  return out;
}

const DIGITAL_BREAK_SIGNAL = new Error("DIGITAL_BREAK_SIGNAL");

function resolveDigitalArrayCtorSubscriptExprId(
  arena: DAEBuilder,
  exprId: number,
  env: Float64Array,
  preEnv: Float64Array,
  loopEnv?: Map<string, number>,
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
      const sExpr = getSubscriptArgExprId(arena, subNodeId, firstSub, s);
      const idx0 = Math.round(evalDigitalExpr(arena, sExpr, env, preEnv, loopEnv)) - 1;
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

function readArrayCtorElements(
  arena: DAEBuilder,
  sourceExprId: number,
  env: Float64Array,
  preEnv: Float64Array,
  loopEnv?: Map<string, number>,
): number[] {
  const count = arena.getExprData1(sourceExprId);
  const redirect = arena.getExprRight(sourceExprId);
  const baseId = redirect >= 0 ? redirect : sourceExprId;
  const firstElem = arena.getExprLeft(sourceExprId);
  const vals: number[] = [];
  for (let idx = 0; idx < count; idx++) {
    const elemExprId = idx === 0 ? firstElem : arena.getExprLeft(baseId + idx);
    vals.push(evalDigitalExpr(arena, elemExprId, env, preEnv, loopEnv));
  }
  return vals;
}

function expandSubscriptAxis(
  arena: DAEBuilder,
  subId: number,
  env: Float64Array,
  preEnv: Float64Array,
  loopEnv?: Map<string, number>,
): number[] {
  if (subId < 0) return [];
  const k = arena.getExprKind(subId);
  if (k === ExprKind.ArrayCtor) {
    return readArrayCtorElements(arena, subId, env, preEnv, loopEnv).map((x) => Math.round(x));
  }
  if (k === ExprKind.Range) {
    const startVal = Math.round(evalDigitalExpr(arena, arena.getExprData1(subId), env, preEnv, loopEnv));
    const stepExpr = arena.getExprLeft(subId);
    const stepVal = stepExpr >= 0 ? Math.round(evalDigitalExpr(arena, stepExpr, env, preEnv, loopEnv)) : 1;
    const stopVal = Math.round(evalDigitalExpr(arena, arena.getExprRight(subId), env, preEnv, loopEnv));
    const out: number[] = [];
    if (stepVal !== 0 && Number.isFinite(startVal) && Number.isFinite(stopVal)) {
      for (let v = startVal; stepVal > 0 ? v <= stopVal : v >= stopVal; v += stepVal) {
        out.push(v);
        if (out.length >= 1024) break;
      }
    }
    return out;
  }
  return [Math.round(evalDigitalExpr(arena, subId, env, preEnv, loopEnv))];
}

function expandSubscriptCoords(
  arena: DAEBuilder,
  subExprId: number,
  env: Float64Array,
  preEnv: Float64Array,
  loopEnv?: Map<string, number>,
): number[][] {
  const rawCount = arena.getExprRight(subExprId);
  const firstSub = arena.getExprLeft(subExprId);
  const subCount = rawCount > 0 && rawCount !== 0xffffffff ? rawCount : firstSub >= 0 ? 1 : 0;
  let combos: number[][] = [[]];
  for (let s = 0; s < subCount; s++) {
    const subId = getSubscriptArgExprId(arena, subExprId, firstSub, s);
    const axis = expandSubscriptAxis(arena, subId, env, preEnv, loopEnv);
    const next: number[][] = [];
    for (const prefix of combos) {
      for (const v of axis) {
        next.push([...prefix, v]);
        if (next.length >= 4096) break;
      }
      if (next.length >= 4096) break;
    }
    combos = next;
  }
  return combos;
}

function evalDigitalSourceVector(
  arena: DAEBuilder,
  sourceExprId: number,
  env: Float64Array,
  preEnv: Float64Array,
  loopEnv?: Map<string, number>,
): number[] | null {
  if (sourceExprId < 0) return null;
  const srcKind = arena.getExprKind(sourceExprId);
  if (srcKind === ExprKind.ArrayCtor) {
    return readArrayCtorElements(arena, sourceExprId, env, preEnv, loopEnv);
  }
  if (srcKind === ExprKind.Call) {
    const fnName = arena.interner.resolve(arena.getExprData1(sourceExprId)) ?? "";
    const cleanFn = fnName.split(".").pop() ?? fnName;
    const argc = arena.getExprRight(sourceExprId);
    if (cleanFn === "fill" && argc >= 2) {
      const firstArg = arena.getExprLeft(sourceExprId);
      const secondArg = arena.getExprLeft(sourceExprId + 1);
      const fillVal = evalDigitalExpr(arena, firstArg, env, preEnv, loopEnv);
      const count = Math.max(0, Math.min(4096, Math.round(evalDigitalExpr(arena, secondArg, env, preEnv, loopEnv))));
      return new Array<number>(count).fill(fillVal);
    }
    return null;
  }
  if (srcKind === ExprKind.Subscript) {
    const baseName = resolveSubscriptBaseName(arena, sourceExprId);
    if (!baseName) {
      const arrTargetId = resolveDigitalArrayCtorSubscriptExprId(arena, sourceExprId, env, preEnv, loopEnv);
      if (arrTargetId >= 0 && arena.getExprKind(arrTargetId) === ExprKind.ArrayCtor) {
        return readArrayCtorElements(arena, arrTargetId, env, preEnv, loopEnv);
      }
      return null;
    }
    const coords = expandSubscriptCoords(arena, sourceExprId, env, preEnv, loopEnv);
    if (coords.length === 0) return null;
    if (coords.length > 1) {
      return coords.map((c) => {
        const nid = arena.interner.intern(`${baseName}[${c.join(",")}]`);
        return nid >= 0 && nid < env.length ? (env[nid] ?? 0) : 0;
      });
    }
    const prefix = coords[0]!.join(",");
    if (arena.lookupVariable(arena.interner.intern(`${baseName}[${prefix}]`)) >= 0) {
      return null; // Scalar subscript expression
    }
    const out: number[] = [];
    for (let idx = 1; idx <= 1024; idx++) {
      const elemId = arena.interner.intern(`${baseName}[${prefix},${idx}]`);
      if (arena.lookupVariable(elemId) < 0) break;
      out.push(elemId < env.length ? (env[elemId] ?? 0) : 0);
    }
    return out.length > 0 ? out : null;
  }
  if (srcKind === ExprKind.Name) {
    const srcNid = arena.getExprData1(sourceExprId);
    const srcBase = arena.interner.resolve(srcNid);
    if (srcBase && arena.lookupVariable(srcNid) < 0 && !srcBase.includes("[")) {
      const out: number[] = [];
      for (let idx = 1; idx <= 1024; idx++) {
        const srcElemId = arena.interner.intern(`${srcBase}[${idx}]`);
        if (arena.lookupVariable(srcElemId) < 0) break;
        out.push(srcElemId < env.length ? (env[srcElemId] ?? 0) : 0);
      }
      return out.length > 0 ? out : null;
    }
  }
  return null;
}

function tryAssignDigitalVector(
  arena: DAEBuilder,
  targetExprId: number,
  sourceExprId: number,
  env: Float64Array,
  preEnv: Float64Array,
  loopEnv?: Map<string, number>,
): boolean {
  if (targetExprId < 0 || sourceExprId < 0) return false;
  const targetKind = arena.getExprKind(targetExprId);
  const vals = evalDigitalSourceVector(arena, sourceExprId, env, preEnv, loopEnv);
  if (!vals) return false;

  if (targetKind === ExprKind.Subscript) {
    const baseName = resolveSubscriptBaseName(arena, targetExprId);
    if (!baseName) return false;
    const coords = expandSubscriptCoords(arena, targetExprId, env, preEnv, loopEnv);
    if (coords.length > 1) {
      for (let idx = 0; idx < coords.length && idx < vals.length; idx++) {
        const elemNid = arena.interner.intern(`${baseName}[${coords[idx]!.join(",")}]`);
        if (elemNid >= 0 && elemNid < env.length) env[elemNid] = vals[idx]!;
      }
      return true;
    }
    if (coords.length === 1) {
      const prefixStr = coords[0]!.join(",");
      for (let idx = 0; idx < vals.length; idx++) {
        const elemNid = arena.interner.intern(`${baseName}[${prefixStr},${idx + 1}]`);
        if (elemNid >= 0 && elemNid < env.length) env[elemNid] = vals[idx]!;
      }
      return true;
    }
    return false;
  }

  if (targetKind !== ExprKind.Name) return false;
  const targetNid = arena.getExprData1(targetExprId);
  if (arena.lookupVariable(targetNid) >= 0) return false;
  const targetBase = arena.interner.resolve(targetNid);
  if (!targetBase || targetBase.includes("[")) return false;

  for (let idx = 0; idx < vals.length; idx++) {
    const elemNid = arena.interner.intern(`${targetBase}[${idx + 1}]`);
    if (elemNid >= 0 && elemNid < env.length) env[elemNid] = vals[idx]!;
  }
  return true;
}

function executeStmtRangeWithPre(
  arena: DAEBuilder,
  startIdx: number,
  slotCount: number,
  env: Float64Array,
  preEnv: Float64Array,
  loopEnv?: Map<string, number>,
): void {
  let i = startIdx;
  const endIdx = startIdx + slotCount;
  while (i < endIdx) {
    const kind = arena.getStmtKind(i);
    const data1 = arena.getStmtData1(i);
    const left = arena.getStmtLeft(i);
    const right = arena.getStmtRight(i);
    let nextIdx = i + 1;

    switch (kind) {
      case StmtKind.Assignment: {
        if (!tryAssignDigitalVector(arena, data1, left, env, preEnv, loopEnv)) {
          const val = evalDigitalExpr(arena, left, env, preEnv, loopEnv);
          assignDigitalTarget(arena, data1, val, env, preEnv, loopEnv);
        }
        break;
      }
      case StmtKind.Break: {
        throw DIGITAL_BREAK_SIGNAL;
      }
      case StmtKind.For: {
        const bodySlots = countStmtSlots(arena, i + 1, right);
        nextIdx = i + 1 + bodySlots;
        let startVal = 1;
        let stopVal = 0;
        let stepVal = 1;
        if (left >= 0 && arena.getExprKind(left) === ExprKind.Range) {
          startVal = evalDigitalExpr(arena, arena.getExprData1(left), env, preEnv, loopEnv);
          const stepExpr = arena.getExprLeft(left);
          if (stepExpr >= 0) stepVal = evalDigitalExpr(arena, stepExpr, env, preEnv, loopEnv);
          stopVal = evalDigitalExpr(arena, arena.getExprRight(left), env, preEnv, loopEnv);
        } else if (left >= 0) {
          stopVal = evalDigitalExpr(arena, left, env, preEnv, loopEnv);
        }
        const saved = data1 >= 0 && data1 < env.length ? env[data1]! : 0;
        const loopVarName = data1 >= 0 ? arena.interner.resolve(data1) : undefined;
        const nextLoopEnv = loopEnv ? new Map(loopEnv) : new Map<string, number>();
        const hadLoopVar = loopVarName ? nextLoopEnv.has(loopVarName) : false;
        const prevLoopVar = loopVarName ? nextLoopEnv.get(loopVarName) : undefined;
        if (Number.isFinite(startVal) && Number.isFinite(stopVal) && stepVal !== 0) {
          let iters = 0;
          try {
            for (let v = startVal; stepVal > 0 ? v <= stopVal + 1e-9 : v >= stopVal - 1e-9; v += stepVal) {
              if (++iters > 10000) break;
              if (data1 >= 0 && data1 < env.length) env[data1] = v;
              if (loopVarName) nextLoopEnv.set(loopVarName, v);
              executeStmtRangeWithPre(arena, i + 1, bodySlots, env, preEnv, nextLoopEnv);
            }
          } catch (sig) {
            if (sig !== DIGITAL_BREAK_SIGNAL) throw sig;
          }
        }
        if (loopVarName) {
          if (hadLoopVar && prevLoopVar !== undefined) nextLoopEnv.set(loopVarName, prevLoopVar);
          else nextLoopEnv.delete(loopVarName);
        }
        if (data1 >= 0 && data1 < env.length) env[data1] = saved;
        break;
      }
      case StmtKind.While: {
        const bodySlots = countStmtSlots(arena, i + 1, left);
        nextIdx = i + 1 + bodySlots;
        let iters = 0;
        try {
          while (evalDigitalExpr(arena, data1, env, preEnv, loopEnv) !== 0 && iters++ < 10000) {
            executeStmtRangeWithPre(arena, i + 1, bodySlots, env, preEnv, loopEnv);
          }
        } catch (sig) {
          if (sig !== DIGITAL_BREAK_SIGNAL) throw sig;
        }
        break;
      }
      case StmtKind.If: {
        const thenSlots = countStmtSlots(arena, i + 1, left);
        let cursor = i + 1 + thenSlots;
        let executed = false;
        if (evalDigitalExpr(arena, data1, env, preEnv, loopEnv) !== 0) {
          executeStmtRangeWithPre(arena, i + 1, thenSlots, env, preEnv, loopEnv);
          executed = true;
        }
        for (let b = 0; b < right; b++) {
          const bKind = arena.getStmtKind(cursor);
          const bCond = arena.getStmtData1(cursor);
          const bCount = arena.getStmtLeft(cursor);
          const bSlots = countStmtSlots(arena, cursor + 1, bCount);
          const bodyStart = cursor + 1;
          cursor += 1 + bSlots;
          if (!executed && bKind === StmtKind.Block) {
            if (bCond === -1 || evalDigitalExpr(arena, bCond, env, preEnv, loopEnv) !== 0) {
              executeStmtRangeWithPre(arena, bodyStart, bSlots, env, preEnv, loopEnv);
              executed = true;
            }
          }
        }
        nextIdx = cursor;
        break;
      }
      case StmtKind.When: {
        const thenSlots = countStmtSlots(arena, i + 1, left);
        let cursor = i + 1 + thenSlots;
        let whenActive = getArenaRuntimeState(arena).stmtWhenActive;
        if (!whenActive) {
          whenActive = new Map<number, boolean>();
          getArenaRuntimeState(arena).stmtWhenActive = whenActive;
        }
        if ((digitalWhenFrozenDepth.get(arena) ?? 0) > 0) {
          for (let b = 0; b < right; b++) {
            const bCount = arena.getStmtLeft(cursor);
            const bSlots = countStmtSlots(arena, cursor + 1, bCount);
            cursor += 1 + bSlots;
          }
          nextIdx = cursor;
          break;
        }
        const isInit = Boolean(getArenaRuntimeState(arena).isInitialPhase);
        const exprHasInitial = (eid: number): boolean => {
          if (eid < 0) return false;
          const ek = arena.getExprKind(eid);
          if (ek === ExprKind.Call) {
            const fn = arena.interner.resolve(arena.getExprData1(eid));
            if (fn === "initial") return true;
            const argc = arena.getExprRight(eid);
            const first = arena.getExprLeft(eid);
            for (let a = 0; a < argc; a++) {
              if (exprHasInitial(a === 0 ? first : arena.getExprLeft(eid + a))) return true;
            }
            return false;
          }
          if (ek === ExprKind.Binary) {
            return exprHasInitial(arena.getExprLeft(eid)) || exprHasInitial(arena.getExprRight(eid));
          }
          if (ek === ExprKind.Unary || ek === ExprKind.Negate) {
            return exprHasInitial(arena.getExprLeft(eid));
          }
          if (ek === ExprKind.IfElse) {
            return (
              exprHasInitial(arena.getExprData1(eid)) ||
              exprHasInitial(arena.getExprLeft(eid)) ||
              exprHasInitial(arena.getExprRight(eid))
            );
          }
          return false;
        };
        const condNow = evalDigitalExpr(arena, data1, env, preEnv, loopEnv) !== 0;
        const wasActive = whenActive.get(i) ?? false;
        whenActive.set(i, condNow);
        let executed = false;
        if (condNow && (!isInit ? !wasActive : exprHasInitial(data1))) {
          executeStmtRangeWithPre(arena, i + 1, thenSlots, env, preEnv, loopEnv);
          executed = true;
        }
        for (let b = 0; b < right; b++) {
          const bCond = arena.getStmtData1(cursor);
          const bCount = arena.getStmtLeft(cursor);
          const bSlots = countStmtSlots(arena, cursor + 1, bCount);
          const bNow = evalDigitalExpr(arena, bCond, env, preEnv, loopEnv) !== 0;
          const bWas = whenActive.get(cursor) ?? false;
          whenActive.set(cursor, bNow);
          const bodyStart = cursor + 1;
          cursor += 1 + bSlots;
          if (!executed && bNow && (!isInit ? !bWas : exprHasInitial(bCond))) {
            executeStmtRangeWithPre(arena, bodyStart, bSlots, env, preEnv, loopEnv);
            executed = true;
          }
        }
        nextIdx = cursor;
        break;
      }
      default:
        break;
    }
    i = nextIdx;
  }
}

const digitalWhenFrozenDepth = new WeakMap<DAEBuilder, number>();

/** Freezes stateful `StmtKind.When` execution inside digital algorithm sections during trial solver evaluations. */
export function pushDigitalWhenFrozen(arena: DAEBuilder): void {
  digitalWhenFrozenDepth.set(arena, (digitalWhenFrozenDepth.get(arena) ?? 0) + 1);
}

/** Unfreezes stateful `StmtKind.When` execution inside digital algorithm sections. */
export function popDigitalWhenFrozen(arena: DAEBuilder): void {
  const cur = digitalWhenFrozenDepth.get(arena) ?? 0;
  if (cur <= 1) {
    digitalWhenFrozenDepth.delete(arena);
  } else {
    digitalWhenFrozenDepth.set(arena, cur - 1);
  }
}

interface MultiAlgSectionPlan {
  secIdx: number;
  start: number;
  count: number;
  /** Inter-section `Name = Name` propagation edges: `[srcNid, [dstNid, ...]]` */
  propEdges: Array<{ src: number; dsts: number[] }>;
}

const multiAlgSyncCache = new WeakMap<DAEBuilder, MultiAlgSectionPlan[] | null>();

function collectExprNameIds(arena: DAEBuilder, exprId: number, out: Set<number>): void {
  if (exprId < 0) return;
  const k = arena.getExprKind(exprId);
  if (k === ExprKind.Name) {
    out.add(arena.getExprData1(exprId));
    return;
  }
  if (k === ExprKind.Binary) {
    collectExprNameIds(arena, arena.getExprLeft(exprId), out);
    collectExprNameIds(arena, arena.getExprRight(exprId), out);
    return;
  }
  if (k === ExprKind.Unary || k === ExprKind.Negate || k === ExprKind.Der || k === ExprKind.Pre) {
    collectExprNameIds(arena, arena.getExprLeft(exprId), out);
    return;
  }
  if (k === ExprKind.IfElse) {
    collectExprNameIds(arena, arena.getExprData1(exprId), out);
    collectExprNameIds(arena, arena.getExprLeft(exprId), out);
    collectExprNameIds(arena, arena.getExprRight(exprId), out);
    return;
  }
  if (k === ExprKind.Call) {
    const argc = arena.getExprRight(exprId);
    const first = arena.getExprLeft(exprId);
    for (let a = 0; a < argc; a++) {
      collectExprNameIds(arena, a === 0 ? first : arena.getExprLeft(exprId + a), out);
    }
    return;
  }
  if (k === ExprKind.Subscript) {
    const base = resolveSubscriptBaseName(arena, exprId);
    if (base) out.add(arena.interner.intern(base));
    const left = arena.getExprLeft(exprId);
    if (left >= 0) collectExprNameIds(arena, left, out);
  }
}

function getMultiAlgSyncPlan(arena: DAEBuilder): MultiAlgSectionPlan[] | null {
  if (arena.algorithmSections.length <= 1) return null;
  if (multiAlgSyncCache.has(arena)) return multiAlgSyncCache.get(arena) ?? null;

  // Build undirected graph of continuous `Name = Name` Simple equations.
  const adj = new Map<number, Set<number>>();
  for (let e = 0; e < arena.eqCount; e++) {
    if (arena.isEqRemoved(e) || arena.getEqKind(e) !== EqKind.Simple) continue;
    const lhs = arena.getEqLhs(e);
    const rhs = arena.getEqRhs(e);
    if (lhs < 0 || rhs < 0) continue;
    if (arena.getExprKind(lhs) !== ExprKind.Name || arena.getExprKind(rhs) !== ExprKind.Name) continue;
    const a = arena.getExprData1(lhs);
    const b = arena.getExprData1(rhs);
    if (a === b) continue;
    let sa = adj.get(a);
    if (!sa) { sa = new Set(); adj.set(a, sa); }
    sa.add(b);
    let sb = adj.get(b);
    if (!sb) { sb = new Set(); adj.set(b, sb); }
    sb.add(a);
  }

  if (adj.size === 0) {
    multiAlgSyncCache.set(arena, null);
    return null;
  }

  // Group all NameId keys in `adj` by array base prefix (`foo[` -> `[nid1, nid2, ...]`).
  const adjByBase = new Map<string, number[]>();
  for (const nid of adj.keys()) {
    const nm = arena.interner.resolve(nid);
    const br = nm.indexOf("[");
    if (br > 0) {
      const base = nm.slice(0, br);
      let list = adjByBase.get(base);
      if (!list) { list = []; adjByBase.set(base, list); }
      list.push(nid);
    }
  }

  // Connected component lookup per `NameId` in `adj`.
  const compMap = new Map<number, number[]>();
  for (const nid of adj.keys()) {
    if (compMap.has(nid)) continue;
    const comp: number[] = [];
    const queue = [nid];
    const seen = new Set<number>([nid]);
    while (queue.length > 0) {
      const cur = queue.pop()!;
      comp.push(cur);
      const nbs = adj.get(cur);
      if (nbs) {
        for (const nb of nbs) {
          if (!seen.has(nb)) { seen.add(nb); queue.push(nb); }
        }
      }
    }
    for (const m of comp) compMap.set(m, comp);
  }

  const expandAdjTargets = (rawSet: Set<number>): Set<number> => {
    const out = new Set<number>();
    for (const nid of rawSet) {
      if (adj.has(nid)) {
        out.add(nid);
      } else {
        const nm = arena.interner.resolve(nid);
        const br = nm.indexOf("[");
        const base = br > 0 ? nm.slice(0, br) : nm;
        const subs = adjByBase.get(base);
        if (subs) for (const s of subs) out.add(s);
      }
    }
    return out;
  };

  const nSec = arena.algorithmSections.length;
  const secWrites: Set<number>[] = [];
  const secReads: Set<number>[] = [];

  for (let idx = 0; idx < nSec; idx++) {
    const sec = arena.algorithmSections[idx]!;
    const rawW = new Set<number>();
    const rawR = new Set<number>();
    for (let s = sec.start; s < sec.start + sec.count; s++) {
      const k = arena.getStmtKind(s);
      if (k === StmtKind.Assignment) {
        collectExprNameIds(arena, arena.getStmtData1(s), rawW);
        collectExprNameIds(arena, arena.getStmtLeft(s), rawR);
      } else if (k === StmtKind.If || k === StmtKind.When || k === StmtKind.While || k === StmtKind.Block) {
        collectExprNameIds(arena, arena.getStmtData1(s), rawR);
      }
    }
    secWrites.push(expandAdjTargets(rawW));
    // Map reads through `Name = Name` components too so `sB` reading `x` matches `sA` writing `y`.
    const expandedR = new Set<number>();
    for (const rn of expandAdjTargets(rawR)) {
      const comp = compMap.get(rn);
      if (comp) for (const m of comp) expandedR.add(m);
    }
    secReads.push(expandedR);
  }

  // Topological sort over sections using write -> read dependencies across `Name = Name` links.
  const deps = new Array<number>(nSec).fill(0);
  const edges: number[][] = Array.from({ length: nSec }, () => []);
  for (let a = 0; a < nSec; a++) {
    const wA = secWrites[a]!;
    if (wA.size === 0) continue;
    for (let b = 0; b < nSec; b++) {
      if (a === b) continue;
      const rB = secReads[b]!;
      const wB = secWrites[b]!;
      let depends = false;
      for (const wn of wA) {
        const comp = compMap.get(wn);
        if (!comp) continue;
        for (const m of comp) {
          if (rB.has(m) && !wB.has(wn)) { depends = true; break; }
        }
        if (depends) break;
      }
      if (depends) {
        edges[a]!.push(b);
        deps[b]!++;
      }
    }
  }

  const order: number[] = [];
  const used = new Array<boolean>(nSec).fill(false);
  while (order.length < nSec) {
    let picked = -1;
    for (let i = 0; i < nSec; i++) {
      if (!used[i] && deps[i] === 0) { picked = i; break; }
    }
    if (picked < 0) {
      // Cycle fallback: preserve original order for remaining sections.
      for (let i = 0; i < nSec; i++) if (!used[i]) { picked = i; break; }
    }
    used[picked] = true;
    order.push(picked);
    for (const nxt of edges[picked]!) deps[nxt]!--;
  }

  const plans: MultiAlgSectionPlan[] = order.map((secIdx) => {
    const sec = arena.algorithmSections[secIdx]!;
    const w = secWrites[secIdx]!;
    const propEdges: Array<{ src: number; dsts: number[] }> = [];
    for (const wn of w) {
      const comp = compMap.get(wn);
      if (!comp) continue;
      const dsts = comp.filter((m) => m !== wn && !w.has(m));
      if (dsts.length > 0) propEdges.push({ src: wn, dsts });
    }
    return { secIdx, start: sec.start, count: sec.count, propEdges };
  });

  multiAlgSyncCache.set(arena, plans);
  return plans;
}

/**
 * Executes all `arena.algorithmSections` passing `preValuesByStringId` so `change(...)`,
 * `pre(...)`, and `initial()` evaluate accurately inside Digital components (`DFFR`, `Sources.Table`, etc.).
 */
export function executeDigitalAlgorithmSections(arena: DAEBuilder, env: Float64Array, preEnv: Float64Array): void {
  const plan = getMultiAlgSyncPlan(arena);
  if (plan) {
    for (const item of plan) {
      if (item.count <= 0) continue;
      executeStmtRangeWithPre(arena, item.start, item.count, env, preEnv);
      for (const edge of item.propEdges) {
        const val = env[edge.src];
        if (val !== undefined && Number.isFinite(val)) {
          for (const dst of edge.dsts) {
            if (dst < env.length) env[dst] = val;
          }
        }
      }
    }
    return;
  }
  for (const sec of arena.algorithmSections) {
    if (sec.count > 0) {
      executeStmtRangeWithPre(arena, sec.start, sec.count, env, preEnv);
    }
  }
}

/** Executes `arena.initialAlgorithmSections` using the full digital statement executor (handling array subscripts). */
export function executeDigitalInitialAlgorithmSections(
  arena: DAEBuilder,
  env: Float64Array,
  preEnv: Float64Array,
): void {
  for (const sec of arena.initialAlgorithmSections) {
    if (sec.count > 0) {
      executeStmtRangeWithPre(arena, sec.start, sec.count, env, preEnv);
    }
  }
}

/** Captures a snapshot of per-statement `when` latch states (`stmtWhenActive`) for an arena. */
export function snapshotArenaStmtWhenActive(arena: DAEBuilder): Map<number, boolean> | null {
  const m = getArenaRuntimeState(arena).stmtWhenActive;
  return m ? new Map(m) : null;
}

/** Restores a previously captured `stmtWhenActive` snapshot onto an arena. */
export function restoreArenaStmtWhenActive(arena: DAEBuilder, snap: Map<number, boolean> | null | undefined): void {
  const st = getArenaRuntimeState(arena);
  if (snap) {
    st.stmtWhenActive = new Map(snap);
  } else {
    st.stmtWhenActive = undefined;
  }
}

// ─────────────────────────────────────────────────────────────────────────
// ArenaDigitalRuntime (Ready for `simulate-arena.ts` Integration)
// ─────────────────────────────────────────────────────────────────────────

interface ManagedInertialSensitiveNode {
  kind: "inertialSensitive";
  prefix: string;
  xNameId: number;
  yNameId: number;
  yAuxNameId: number;
  tNextNameId: number;
  state: InertialDelaySensitiveState;
}

interface ManagedInertialNode {
  kind: "inertial";
  prefix: string;
  xNameId: number;
  yNameId: number;
  yAuxNameId: number;
  tNextNameId: number;
  state: InertialDelayState;
}

interface ManagedTransportNode {
  kind: "transport";
  prefix: string;
  xNameId: number;
  yNameId: number;
  xDelayedNameId: number;
  state: TransportDelayState;
}

type ManagedDigitalNode = ManagedInertialSensitiveNode | ManagedInertialNode | ManagedTransportNode;

export interface DigitalRuntimeSnapshot {
  nodes: DigitalDelaySnapshot[];
  nextSourceBreakIdx: number;
}

export interface DigitalEventHostCallbacks {
  evaluateBlocks?(valuesByStringId: Float64Array): void;
  processWhenClauses?(valuesByStringId: Float64Array): void;
  bumpDiscreteEventEpoch?(): void;
}

function readDigitalParam(
  arena: DAEBuilder,
  parameters: Map<string, number>,
  varName: string,
  fallback: number,
): number {
  const fromMap = parameters.get(varName);
  if (fromMap !== undefined && Number.isFinite(fromMap)) return fromMap;
  const vIdx = arena.getVarIdxByName(varName);
  if (vIdx < 0) return fallback;
  const exprId = arena.getVarExpression(vIdx);
  if (exprId !== undefined && exprId >= 0) {
    const ev = evaluateArenaExpression(arena, exprId, parameters);
    if (typeof ev === "number" && Number.isFinite(ev)) return ev;
    if (typeof ev === "boolean") return ev ? 1 : 0;
  }
  const sv = arena.getVarStartValue(vIdx);
  return Number.isFinite(sv) ? sv : fallback;
}

function collectDigitalSourceBreakpoints(arena: DAEBuilder, parameters: Map<string, number>): number[] {
  const raw: number[] = [];
  const vc = arena.varCount;
  const seenTablePrefixes = new Set<string>();
  const seenStepPrefixes = new Set<string>();
  for (let v = 0; v < vc; v++) {
    const name = arena.getVarName(v);
    const tMatch = /^(.*)\.t\[(\d+)\]$/.exec(name);
    if (tMatch) {
      const prefix = tMatch[1]!;
      if (!seenTablePrefixes.has(prefix) && arena.getVarIdxByName(`${prefix}.x[1]`) >= 0) {
        seenTablePrefixes.add(prefix);
        for (let k = 1; ; k++) {
          const tVar = `${prefix}.t[${k}]`;
          if (arena.getVarIdxByName(tVar) < 0) break;
          const tv = readDigitalParam(arena, parameters, tVar, NaN);
          if (Number.isFinite(tv)) raw.push(tv);
        }
      }
      continue;
    }
    if (name.endsWith(".stepTime")) {
      const prefix = name.slice(0, -".stepTime".length);
      if (
        !seenStepPrefixes.has(prefix) &&
        arena.getVarIdxByName(`${prefix}.before`) >= 0 &&
        arena.getVarIdxByName(`${prefix}.after`) >= 0
      ) {
        seenStepPrefixes.add(prefix);
        const st = readDigitalParam(arena, parameters, name, NaN);
        if (Number.isFinite(st)) raw.push(st);
      }
    }
  }
  if (raw.length === 0) return raw;
  raw.sort((a, b) => a - b);
  const dedup: number[] = [raw[0]!];
  for (let i = 1; i < raw.length; i++) {
    if (raw[i]! - dedup[dedup.length - 1]! > DIGITAL_DELAY_EPS) {
      dedup.push(raw[i]!);
    }
  }
  return dedup;
}

/**
 * Discrete-event scheduler and evaluator for `Modelica.Electrical.Digital` delay blocks,
 * `Sources.Table`/`Sources.Step` breakpoints, and `Digital.Tables.*` lookup tables.
 */
export class ArenaDigitalRuntime {
  public readonly arena: DAEBuilder;
  public readonly hasDigitalEvents: boolean;
  public readonly hasDigitalTables: boolean;
  private readonly nodes: ManagedDigitalNode[];
  private readonly sourceBreakpoints: number[];
  private readonly referencedTables: string[];
  private readonly enumAliases: EnumSubscriptAlias[];
  private nextSourceBreakIdx = 0;

  private constructor(
    arena: DAEBuilder,
    nodes: ManagedDigitalNode[],
    sourceBreakpoints: number[],
    referencedTables: string[],
    enumAliases: EnumSubscriptAlias[],
  ) {
    this.arena = arena;
    this.nodes = nodes;
    this.sourceBreakpoints = sourceBreakpoints;
    this.referencedTables = referencedTables;
    this.enumAliases = enumAliases;
    this.hasDigitalTables = referencedTables.length > 0 || enumAliases.length > 0;
    this.hasDigitalEvents = nodes.length > 0 || sourceBreakpoints.length > 0 || this.hasDigitalTables;
  }

  /**
   * Analyzes `arena` for `Electrical.Digital` delay elements, table/step sources, and lookup tables.
   */
  public static analyze(arena: DAEBuilder, parameters: Map<string, number>): ArenaDigitalRuntime | null {
    const nodes: ManagedDigitalNode[] = [];
    const seenPrefixes = new Set<string>();
    const vc = arena.varCount;

    for (let v = 0; v < vc; v++) {
      const vName = arena.getVarName(v);
      const t = arena.getVarType(v);
      if (t !== VarType.Real && t !== VarType.Integer && t !== VarType.Enumeration) continue;

      if (vName.endsWith(".y_auxiliary")) {
        const prefix = vName.slice(0, -".y_auxiliary".length);
        if (seenPrefixes.has(prefix)) continue;

        const xName = `${prefix}.x`;
        const yName = `${prefix}.y`;
        if (arena.getVarIdxByName(xName) < 0 || arena.getVarIdxByName(yName) < 0) continue;

        const tNextIdx = arena.getVarIdxByName(`${prefix}.t_next`);
        if (tNextIdx < 0) continue;

        if (arena.getVarIdxByName(`${prefix}.tLH`) >= 0 || arena.getVarIdxByName(`${prefix}.tHL`) >= 0) {
          seenPrefixes.add(prefix);
          const tLH = readDigitalParam(arena, parameters, `${prefix}.tLH`, 0);
          const tHL = readDigitalParam(arena, parameters, `${prefix}.tHL`, 0);
          const y0 = clampDigitalLogic(readDigitalParam(arena, parameters, `${prefix}.y0`, DigitalLogic.U));
          nodes.push({
            kind: "inertialSensitive",
            prefix,
            xNameId: arena.interner.intern(xName),
            yNameId: arena.interner.intern(yName),
            yAuxNameId: arena.interner.intern(vName),
            tNextNameId: arena.interner.intern(`${prefix}.t_next`),
            state: new InertialDelaySensitiveState(tLH, tHL, y0),
          });
          continue;
        }

        if (arena.getVarIdxByName(`${prefix}.delayTime`) >= 0) {
          seenPrefixes.add(prefix);
          const delayTime = readDigitalParam(arena, parameters, `${prefix}.delayTime`, 0);
          const y0 = clampDigitalLogic(readDigitalParam(arena, parameters, `${prefix}.y0`, DigitalLogic.U));
          nodes.push({
            kind: "inertial",
            prefix,
            xNameId: arena.interner.intern(xName),
            yNameId: arena.interner.intern(yName),
            yAuxNameId: arena.interner.intern(vName),
            tNextNameId: arena.interner.intern(`${prefix}.t_next`),
            state: new InertialDelayState(delayTime, y0),
          });
          continue;
        }
      }

      if (vName.endsWith(".x_delayed")) {
        const prefix = vName.slice(0, -".x_delayed".length);
        if (seenPrefixes.has(prefix)) continue;
        const xName = `${prefix}.x`;
        const yName = `${prefix}.y`;
        if (arena.getVarIdxByName(xName) < 0 || arena.getVarIdxByName(yName) < 0) continue;
        if (arena.getVarIdxByName(`${prefix}.delayTime`) < 0) continue;

        seenPrefixes.add(prefix);
        const delayTime = readDigitalParam(arena, parameters, `${prefix}.delayTime`, 0);
        const y0 = clampDigitalLogic(readDigitalParam(arena, parameters, `${prefix}.y0`, DigitalLogic.U));
        nodes.push({
          kind: "transport",
          prefix,
          xNameId: arena.interner.intern(xName),
          yNameId: arena.interner.intern(yName),
          xDelayedNameId: arena.interner.intern(vName),
          state: new TransportDelayState(delayTime, y0),
        });
      }
    }

    const referencedTables = collectReferencedDigitalTables(arena);
    const enumAliases = collectEnumSubscriptAliases(arena);
    const hasDigitalSig = nodes.length > 0 || referencedTables.length > 0 || enumAliases.length > 0;
    const sourceBreakpoints =
      hasDigitalSig || arena.algorithmSections.length > 0 ? collectDigitalSourceBreakpoints(arena, parameters) : [];

    if (
      nodes.length === 0 &&
      sourceBreakpoints.length === 0 &&
      referencedTables.length === 0 &&
      enumAliases.length === 0
    ) {
      return null;
    }
    return new ArenaDigitalRuntime(arena, nodes, sourceBreakpoints, referencedTables, enumAliases);
  }

  public get nodeCount(): number {
    return this.nodes.length;
  }

  public getManagedTransportNameIds(): Set<number> {
    const out = new Set<number>();
    for (const node of this.nodes) {
      if (node.kind === "transport") {
        out.add(node.yNameId);
        out.add(node.xDelayedNameId);
      }
    }
    return out;
  }

  public populateTables(valuesByStringId: Float64Array): void {
    if (this.hasDigitalTables) {
      populateDigitalTablesInEnv(this.arena, valuesByStringId, this.referencedTables, this.enumAliases);
    }
  }

  public initialize(startTime: number, valuesByStringId: Float64Array, preValuesByStringId: Float64Array): void {
    this.populateTables(valuesByStringId);
    this.populateTables(preValuesByStringId);
    this.nextSourceBreakIdx = 0;
    while (
      this.nextSourceBreakIdx < this.sourceBreakpoints.length &&
      this.sourceBreakpoints[this.nextSourceBreakIdx]! <= startTime + DIGITAL_DELAY_EPS
    ) {
      this.nextSourceBreakIdx++;
    }
    for (const node of this.nodes) {
      const xVal = valuesByStringId[node.xNameId] ?? preValuesByStringId[node.xNameId] ?? DigitalLogic.U;
      const yVal = node.state.initialize(startTime, xVal);
      valuesByStringId[node.yNameId] = yVal;
      if (node.kind === "inertialSensitive" || node.kind === "inertial") {
        valuesByStringId[node.yAuxNameId] = node.state.yAuxiliary;
        valuesByStringId[node.tNextNameId] = node.state.hasScheduled ? node.state.tNext : 1e100;
      } else {
        valuesByStringId[node.xDelayedNameId] = yVal;
      }
    }
  }

  public getNextEventTime(): number {
    let minT = Infinity;
    if (this.nextSourceBreakIdx < this.sourceBreakpoints.length) {
      const bt = this.sourceBreakpoints[this.nextSourceBreakIdx]!;
      if (Number.isFinite(bt) && bt < minT) minT = bt;
    }
    for (const node of this.nodes) {
      const nt =
        node.kind === "transport" ? node.state.nextEventTime : node.state.hasScheduled ? node.state.tNext : Infinity;
      if (Number.isFinite(nt) && nt < minT) {
        minT = nt;
      }
    }
    return minT;
  }

  public getEventsInInterval(tStart: number, tEnd: number): number[] {
    const raw: number[] = [];
    for (let idx = this.nextSourceBreakIdx; idx < this.sourceBreakpoints.length; idx++) {
      const bt = this.sourceBreakpoints[idx]!;
      if (bt > tEnd + DIGITAL_DELAY_EPS) break;
      if (bt > tStart + DIGITAL_DELAY_EPS) raw.push(bt);
    }
    for (const node of this.nodes) {
      if (node.kind === "transport") {
        for (const nt of node.state.getPendingEventTimes()) {
          if (Number.isFinite(nt) && nt > tStart + DIGITAL_DELAY_EPS && nt <= tEnd + DIGITAL_DELAY_EPS) {
            raw.push(nt);
          }
        }
      } else if (node.state.hasScheduled) {
        const nt = node.state.tNext;
        if (Number.isFinite(nt) && nt > tStart + DIGITAL_DELAY_EPS && nt <= tEnd + DIGITAL_DELAY_EPS) {
          raw.push(nt);
        }
      }
    }
    if (raw.length === 0) return raw;
    raw.sort((a, b) => a - b);
    const dedup: number[] = [raw[0]!];
    for (let i = 1; i < raw.length; i++) {
      if (raw[i]! - dedup[dedup.length - 1]! > DIGITAL_DELAY_EPS) {
        dedup.push(raw[i]!);
      }
    }
    return dedup;
  }

  public evalScheduledIndicator(t: number): number {
    const nextEv = this.getNextEventTime();
    if (!Number.isFinite(nextEv)) return -1;
    if (t < nextEv) return Math.min(t - nextEv, -1e-12);
    return Math.max(t - nextEv, 1e-7);
  }

  public stepAtEventTime(
    t: number,
    valuesByStringId: Float64Array,
    preValuesByStringId: Float64Array,
    callbacks?: DigitalEventHostCallbacks,
  ): boolean {
    let sourceFired = false;
    let effectiveTime = t;
    while (
      this.nextSourceBreakIdx < this.sourceBreakpoints.length &&
      t >= this.sourceBreakpoints[this.nextSourceBreakIdx]! - 1e-9
    ) {
      const bt = this.sourceBreakpoints[this.nextSourceBreakIdx]!;
      if (bt > effectiveTime) effectiveTime = bt;
      this.nextSourceBreakIdx++;
      sourceFired = true;
    }
    for (const node of this.nodes) {
      if (node.kind === "transport") {
        const nt = node.state.nextEventTime;
        if (Number.isFinite(nt) && t >= nt - DIGITAL_DELAY_EPS && nt > effectiveTime) {
          effectiveTime = nt;
        }
      } else if (
        node.state.hasScheduled &&
        t >= node.state.tNext - DIGITAL_DELAY_EPS &&
        node.state.tNext > effectiveTime
      ) {
        effectiveTime = node.state.tNext;
      }
    }
    const timeId = this.arena.interner.intern("time");
    const savedTime = timeId >= 0 && timeId < valuesByStringId.length ? (valuesByStringId[timeId] ?? t) : t;
    if (effectiveTime > savedTime && timeId >= 0 && timeId < valuesByStringId.length) {
      valuesByStringId[timeId] = effectiveTime;
    }

    let anyChanged = sourceFired;
    if (sourceFired) {
      callbacks?.evaluateBlocks?.(valuesByStringId);
      callbacks?.processWhenClauses?.(valuesByStringId);
    }

    for (let iter = 0; iter < 12; iter++) {
      let iterChanged = false;
      for (const node of this.nodes) {
        const xVal = valuesByStringId[node.xNameId] ?? DigitalLogic.U;
        const prevY = valuesByStringId[node.yNameId] ?? DigitalLogic.U;
        const nextY = node.state.step(effectiveTime, xVal);
        if (nextY !== prevY) {
          valuesByStringId[node.yNameId] = nextY;
          iterChanged = true;
        }
        if (node.kind === "inertialSensitive" || node.kind === "inertial") {
          valuesByStringId[node.yAuxNameId] = node.state.yAuxiliary;
          valuesByStringId[node.tNextNameId] = node.state.hasScheduled ? node.state.tNext : 1e100;
        } else {
          valuesByStringId[node.xDelayedNameId] = nextY;
        }
      }
      if (!iterChanged) break;
      anyChanged = true;
      callbacks?.evaluateBlocks?.(valuesByStringId);
      callbacks?.processWhenClauses?.(valuesByStringId);
      preValuesByStringId.set(valuesByStringId.subarray(0, Math.min(preValuesByStringId.length, valuesByStringId.length)));
    }

    if (anyChanged) {
      preValuesByStringId.set(valuesByStringId.subarray(0, Math.min(preValuesByStringId.length, valuesByStringId.length)));
      callbacks?.evaluateBlocks?.(valuesByStringId);
      callbacks?.bumpDiscreteEventEpoch?.();
    }
    if (effectiveTime > savedTime && timeId >= 0 && timeId < valuesByStringId.length) {
      valuesByStringId[timeId] = savedTime;
    }
    return anyChanged;
  }

  public saveSnapshot(): DigitalRuntimeSnapshot {
    return {
      nodes: this.nodes.map((n) => n.state.saveSnapshot()),
      nextSourceBreakIdx: this.nextSourceBreakIdx,
    };
  }

  public restoreSnapshot(snap: DigitalRuntimeSnapshot): void {
    for (let i = 0; i < this.nodes.length && i < snap.nodes.length; i++) {
      this.nodes[i]!.state.restoreSnapshot(snap.nodes[i]!);
    }
    this.nextSourceBreakIdx = snap.nextSourceBreakIdx ?? 0;
  }
}
