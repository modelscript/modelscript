// SPDX-License-Identifier: AGPL-3.0-or-later

import { DAEBuilder, VarType, evaluateArenaExpression } from "@modelscript/runtime";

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
  state: TransportDelayState;
}

type ManagedDigitalNode = ManagedInertialSensitiveNode | ManagedInertialNode | ManagedTransportNode;

export interface DigitalRuntimeSnapshot {
  nodes: DigitalDelaySnapshot[];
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

/**
 * Discrete-event scheduler and evaluator for `Modelica.Electrical.Digital` delay blocks
 * (`InertialDelaySensitive`, `InertialDelay`, `TransportDelay`, and `Gates.*` delay stages)
 * in a `DAEBuilder` arena.
 */
export class ArenaDigitalRuntime {
  public readonly arena: DAEBuilder;
  public readonly hasDigitalEvents: boolean;
  private readonly nodes: ManagedDigitalNode[];

  private constructor(arena: DAEBuilder, nodes: ManagedDigitalNode[]) {
    this.arena = arena;
    this.nodes = nodes;
    this.hasDigitalEvents = nodes.length > 0;
  }

  /**
   * Analyzes `arena` for `Electrical.Digital` delay elements and returns an `ArenaDigitalRuntime`
   * instance if any are found, or `null` otherwise.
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
          state: new TransportDelayState(delayTime, y0),
        });
      }
    }

    return nodes.length > 0 ? new ArenaDigitalRuntime(arena, nodes) : null;
  }

  public get nodeCount(): number {
    return this.nodes.length;
  }

  public initialize(startTime: number, valuesByStringId: Float64Array, preValuesByStringId: Float64Array): void {
    for (const node of this.nodes) {
      const xVal = valuesByStringId[node.xNameId] ?? preValuesByStringId[node.xNameId] ?? DigitalLogic.U;
      const yVal = node.state.initialize(startTime, xVal);
      valuesByStringId[node.yNameId] = yVal;
      if (node.kind === "inertialSensitive" || node.kind === "inertial") {
        valuesByStringId[node.yAuxNameId] = node.state.yAuxiliary;
        valuesByStringId[node.tNextNameId] = node.state.hasScheduled ? node.state.tNext : 1e100;
      }
    }
  }

  public getNextEventTime(): number {
    let minT = Infinity;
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
    if (t < nextEv - DIGITAL_DELAY_EPS) return t - nextEv;
    return Math.max(t - nextEv, 1e-7);
  }

  public stepAtEventTime(
    t: number,
    valuesByStringId: Float64Array,
    preValuesByStringId: Float64Array,
    callbacks?: DigitalEventHostCallbacks,
  ): boolean {
    let anyChanged = false;
    for (let iter = 0; iter < 8; iter++) {
      let iterChanged = false;
      for (const node of this.nodes) {
        const xVal = valuesByStringId[node.xNameId] ?? DigitalLogic.U;
        const prevY = valuesByStringId[node.yNameId] ?? DigitalLogic.U;
        const nextY = node.state.step(t, xVal);
        if (nextY !== prevY) {
          valuesByStringId[node.yNameId] = nextY;
          iterChanged = true;
        }
        if (node.kind === "inertialSensitive" || node.kind === "inertial") {
          valuesByStringId[node.yAuxNameId] = node.state.yAuxiliary;
          valuesByStringId[node.tNextNameId] = node.state.hasScheduled ? node.state.tNext : 1e100;
        }
      }
      if (!iterChanged) break;
      anyChanged = true;
      callbacks?.evaluateBlocks?.(valuesByStringId);
      callbacks?.processWhenClauses?.(valuesByStringId);
      preValuesByStringId.set(valuesByStringId);
    }
    if (anyChanged) {
      callbacks?.bumpDiscreteEventEpoch?.();
    }
    return anyChanged;
  }

  public saveSnapshot(): DigitalRuntimeSnapshot {
    return {
      nodes: this.nodes.map((n) => n.state.saveSnapshot()),
    };
  }

  public restoreSnapshot(snap: DigitalRuntimeSnapshot): void {
    for (let i = 0; i < this.nodes.length && i < snap.nodes.length; i++) {
      this.nodes[i]!.state.restoreSnapshot(snap.nodes[i]!);
    }
  }
}
