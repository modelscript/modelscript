// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/runtime — Fluctuat-style Affine Real & Rounding-Error Abstract Domain.
 *
 * Jointly abstracts:
 *   - Ideal real value `x ∈ [realLo, realHi]` coupled with affine noise symbols `ε_i ∈ [-1, 1]`
 *   - Floating-point / fixed-point rounding error `e = fl(x) - x` tracked via affine error
 *     symbols `η_j ∈ [-1, 1]` plus non-affine remainder `errSlack`, yielding sound outward-rounded
 *     absolute error bound `maxAbsError` and relative error bound `maxRelError`
 *   - IEEE-754 special-value and subnormal flags (`canBeNaN`, `canBeInf`, `canBeSubnormal`)
 *
 * Supports `"float64"`, `"float32"`, and signed fixed-point `Q(intBits, fracBits)` precisions.
 * All interval and error bounds use outward rounding (`addDown`, `addUp`, `subDown`, `subUp`,
 * `nextDown`, `nextUp`) for rigorous soundness.
 */

import { addDown, addUp, nextDown, nextUp, subDown, subUp } from "../../analysis/outward_rounding.js";
import type { AbstractDomain } from "./domain.js";
import { NumericalInterval } from "./interval_domain.js";

export type FloatPrecision =
  "float64" | "float32" | { readonly kind: "fixed"; readonly intBits: number; readonly fracBits: number };

interface PrecisionParams {
  readonly isFixed: boolean;
  readonly unitRoundoff: number;
  readonly underflowError: number;
  readonly minNormal: number;
  readonly minRepresentable: number;
  readonly maxRepresentable: number;
  readonly fixedRoundError: number;
}

const F64_UNIT_ROUNDOFF = 2 ** -53;
const F64_MIN_NORMAL = 2 ** -1022;
const F64_UNDERFLOW_ERR = 2 ** -1075;

const F32_UNIT_ROUNDOFF = 2 ** -24;
const F32_MIN_NORMAL = 2 ** -126;
const F32_MAX_FINITE = (2 - 2 ** -23) * 2 ** 127;
const F32_UNDERFLOW_ERR = 2 ** -150;

export function precisionEquals(a: FloatPrecision, b: FloatPrecision): boolean {
  if (a === b) return true;
  if (typeof a === "object" && typeof b === "object") {
    return a.kind === b.kind && a.intBits === b.intBits && a.fracBits === b.fracBits;
  }
  return false;
}

function getPrecisionParams(precision: FloatPrecision): PrecisionParams {
  if (precision === "float64") {
    return {
      isFixed: false,
      unitRoundoff: F64_UNIT_ROUNDOFF,
      underflowError: F64_UNDERFLOW_ERR,
      minNormal: F64_MIN_NORMAL,
      minRepresentable: -Number.MAX_VALUE,
      maxRepresentable: Number.MAX_VALUE,
      fixedRoundError: 0,
    };
  }
  if (precision === "float32") {
    return {
      isFixed: false,
      unitRoundoff: F32_UNIT_ROUNDOFF,
      underflowError: F32_UNDERFLOW_ERR,
      minNormal: F32_MIN_NORMAL,
      minRepresentable: -F32_MAX_FINITE,
      maxRepresentable: F32_MAX_FINITE,
      fixedRoundError: 0,
    };
  }
  const quantum = 2 ** -precision.fracBits;
  const maxMag = 2 ** precision.intBits;
  return {
    isFixed: true,
    unitRoundoff: 0,
    underflowError: 0,
    minNormal: 0,
    minRepresentable: -maxMag,
    maxRepresentable: subDown(maxMag, quantum),
    fixedRoundError: 2 ** -(precision.fracBits + 1),
  };
}

let nextNoiseSymbolId = 1;
function freshSymbol(): number {
  return nextNoiseSymbolId++;
}

function mulDown(a: number, b: number): number {
  if (Number.isNaN(a) || Number.isNaN(b)) return NaN;
  if (a === 0 || b === 0) return 0;
  const p = a * b;
  if (!Number.isFinite(p)) return p;
  return nextDown(p);
}

function mulUp(a: number, b: number): number {
  if (Number.isNaN(a) || Number.isNaN(b)) return NaN;
  if (a === 0 || b === 0) return 0;
  const p = a * b;
  if (!Number.isFinite(p)) return p;
  return nextUp(p);
}

function divDown(a: number, b: number): number {
  if (Number.isNaN(a) || Number.isNaN(b)) return NaN;
  if (a === 0 && b !== 0) return 0;
  const q = a / b;
  if (!Number.isFinite(q)) return q;
  if (q === 0) return -Number.MIN_VALUE;
  return nextDown(q);
}

function divUp(a: number, b: number): number {
  if (Number.isNaN(a) || Number.isNaN(b)) return NaN;
  if (a === 0 && b !== 0) return 0;
  const q = a / b;
  if (!Number.isFinite(q)) return q;
  if (q === 0) return Number.MIN_VALUE;
  return nextUp(q);
}

function sumAbsTermsUp(terms: ReadonlyMap<number, number>): number {
  let acc = 0;
  for (const coeff of terms.values()) {
    const absC = Math.abs(coeff);
    if (!Number.isFinite(absC)) return Infinity;
    acc = addUp(acc, absC);
  }
  return acc;
}

function affineBounds(center: number, terms: ReadonlyMap<number, number>): [number, number] {
  if (!Number.isFinite(center)) return [-Infinity, Infinity];
  const rad = sumAbsTermsUp(terms);
  if (!Number.isFinite(rad)) return [-Infinity, Infinity];
  return [subDown(center, rad), addUp(center, rad)];
}

function combineAffineTerms(
  a: ReadonlyMap<number, number>,
  scaleA: number,
  b: ReadonlyMap<number, number>,
  scaleB: number,
): { terms: Map<number, number>; roundSlack: number } {
  const out = new Map<number, number>();
  let slack = 0;

  if (scaleA !== 0 && Number.isFinite(scaleA)) {
    for (const [id, c] of a) {
      if (c === 0) continue;
      if (scaleA === 1) {
        out.set(id, c);
      } else if (scaleA === -1) {
        out.set(id, -c);
      } else {
        const lo = mulDown(c, scaleA);
        const hi = mulUp(c, scaleA);
        const mid = c * scaleA;
        if (!Number.isFinite(mid)) {
          slack = Infinity;
        } else {
          out.set(id, mid);
          slack = addUp(slack, Math.max(subUp(hi, mid), subUp(mid, lo)));
        }
      }
    }
  } else if (scaleA !== 0) {
    slack = Infinity;
  }

  if (scaleB !== 0 && Number.isFinite(scaleB)) {
    for (const [id, c] of b) {
      if (c === 0) continue;
      let termB = c * scaleB;
      if (scaleB !== 1 && scaleB !== -1) {
        const loB = mulDown(c, scaleB);
        const hiB = mulUp(c, scaleB);
        if (!Number.isFinite(termB)) {
          slack = Infinity;
          continue;
        }
        slack = addUp(slack, Math.max(subUp(hiB, termB), subUp(termB, loB)));
      } else if (scaleB === -1) {
        termB = -c;
      } else {
        termB = c;
      }

      const prev = out.get(id);
      if (prev === undefined) {
        out.set(id, termB);
      } else {
        const sumLo = addDown(prev, termB);
        const sumHi = addUp(prev, termB);
        const sumMid = prev + termB;
        if (sumMid === 0 && sumLo === 0 && sumHi === 0) {
          out.delete(id);
        } else if (!Number.isFinite(sumMid)) {
          out.delete(id);
          slack = Infinity;
        } else {
          out.set(id, sumMid);
          slack = addUp(slack, Math.max(subUp(sumHi, sumMid), subUp(sumMid, sumLo)));
        }
      }
    }
  } else if (scaleB !== 0) {
    slack = Infinity;
  }

  return { terms: out, roundSlack: slack };
}

function canContainSubnormal(lo: number, hi: number, params: PrecisionParams): boolean {
  if (params.isFixed) return false;
  if (lo > hi) return false;
  if (lo === 0 && hi === 0) return false;
  return lo < params.minNormal && hi > -params.minNormal;
}

function roundToPrecision(val: number, precision: FloatPrecision): { rounded: number; err: number; overflow: boolean } {
  const params = getPrecisionParams(precision);
  if (!Number.isFinite(val)) {
    return { rounded: val, err: 0, overflow: true };
  }
  if (precision === "float64") {
    return { rounded: val, err: 0, overflow: false };
  }
  if (precision === "float32") {
    const f32 = Math.fround(val);
    if (!Number.isFinite(f32)) {
      return { rounded: f32, err: Infinity, overflow: true };
    }
    const diff = Math.abs(f32 - val);
    return { rounded: f32, err: diff === 0 ? 0 : nextUp(diff), overflow: false };
  }
  // Fixed-point Q(intBits, fracBits)
  if (val < params.minRepresentable || val > params.maxRepresentable) {
    return { rounded: val, err: Infinity, overflow: true };
  }
  const scale = 2 ** precision.fracBits;
  const quantized = Math.round(val * scale) / scale;
  const clamped = Math.min(params.maxRepresentable, Math.max(params.minRepresentable, quantized));
  const diff = Math.abs(clamped - val);
  return { rounded: clamped, err: diff === 0 ? 0 : nextUp(diff), overflow: false };
}

function computeOperationRoundingError(
  zFloatLo: number,
  zFloatHi: number,
  precision: FloatPrecision,
  exactZero: boolean,
): { roundErr: number; overflow: boolean } {
  if (exactZero) {
    return { roundErr: 0, overflow: false };
  }
  const params = getPrecisionParams(precision);
  if (!Number.isFinite(zFloatLo) || !Number.isFinite(zFloatHi)) {
    return { roundErr: Infinity, overflow: true };
  }
  const overflow = zFloatLo < params.minRepresentable || zFloatHi > params.maxRepresentable;
  if (overflow) {
    return { roundErr: Infinity, overflow: true };
  }
  if (params.isFixed) {
    return { roundErr: params.fixedRoundError, overflow: false };
  }
  const maxMag = Math.max(Math.abs(zFloatLo), Math.abs(zFloatHi));
  if (maxMag === 0) {
    return { roundErr: 0, overflow: false };
  }
  const relPart = mulUp(params.unitRoundoff, maxMag);
  const roundErr = maxMag < params.minNormal ? addUp(relPart, params.underflowError) : relPart;
  return { roundErr, overflow: false };
}

function computeMaxAbsError(errCenter: number, errTerms: ReadonlyMap<number, number>, errSlack: number): number {
  if (!Number.isFinite(errCenter) || !Number.isFinite(errSlack)) return Infinity;
  const termSum = sumAbsTermsUp(errTerms);
  if (!Number.isFinite(termSum)) return Infinity;
  return addUp(addUp(Math.abs(errCenter), termSum), Math.max(0, errSlack));
}

function computeMaxRelError(realLo: number, realHi: number, maxAbsError: number): number {
  if (realLo > realHi) return 0;
  if (maxAbsError === 0) return 0;
  if (!Number.isFinite(maxAbsError)) return Infinity;
  if (realLo <= 0 && realHi >= 0) return Infinity;
  const minAbsReal = Math.min(Math.abs(realLo), Math.abs(realHi));
  if (minAbsReal === 0) return Infinity;
  return divUp(maxAbsError, minAbsReal);
}

function computeFloatBounds(realLo: number, realHi: number, maxAbsError: number): [number, number] {
  if (realLo > realHi) return [Infinity, -Infinity];
  if (!Number.isFinite(maxAbsError)) return [-Infinity, Infinity];
  const fLo = realLo === -Infinity ? -Infinity : subDown(realLo, maxAbsError);
  const fHi = realHi === Infinity ? Infinity : addUp(realHi, maxAbsError);
  return [fLo, fHi];
}

export interface FloatErrorInit {
  readonly precision?: FloatPrecision;
  readonly realLo: number;
  readonly realHi: number;
  readonly realCenter?: number;
  readonly realTerms?: ReadonlyMap<number, number>;
  readonly errCenter?: number;
  readonly errTerms?: ReadonlyMap<number, number>;
  readonly errSlack?: number;
  readonly canBeNaN?: boolean;
  readonly canBeInf?: boolean;
  readonly canBeSubnormal?: boolean;
  readonly isBottomFlag?: boolean;
}

/**
 * Single variable's abstract state in the Fluctuat-style affine real + rounding-error domain.
 */
export class FloatErrorValue {
  public readonly precision: FloatPrecision;
  public readonly realLo: number;
  public readonly realHi: number;
  public readonly realCenter: number;
  public readonly realTerms: ReadonlyMap<number, number>;
  public readonly errCenter: number;
  public readonly errTerms: ReadonlyMap<number, number>;
  public readonly errSlack: number;
  public readonly maxAbsError: number;
  public readonly maxRelError: number;
  public readonly floatLo: number;
  public readonly floatHi: number;
  public readonly canBeNaN: boolean;
  public readonly canBeInf: boolean;
  public readonly canBeSubnormal: boolean;
  public readonly isBottomFlag: boolean;

  constructor(init: FloatErrorInit) {
    this.precision = init.precision ?? "float64";
    this.isBottomFlag = init.isBottomFlag ?? false;
    this.realLo = init.realLo;
    this.realHi = init.realHi;
    this.realCenter =
      init.realCenter ??
      (Number.isFinite(init.realLo) && Number.isFinite(init.realHi) ? (init.realLo + init.realHi) / 2 : 0);
    this.realTerms = init.realTerms ?? new Map();
    this.errCenter = init.errCenter ?? 0;
    this.errTerms = init.errTerms ?? new Map();
    this.errSlack = init.errSlack ?? 0;
    this.canBeNaN = init.canBeNaN ?? false;
    this.canBeInf = init.canBeInf ?? false;

    if (this.isBottomFlag) {
      this.realLo = Infinity;
      this.realHi = -Infinity;
      this.maxAbsError = 0;
      this.maxRelError = 0;
      this.floatLo = Infinity;
      this.floatHi = -Infinity;
      this.canBeNaN = false;
      this.canBeInf = false;
      this.canBeSubnormal = false;
      return;
    }

    this.maxAbsError = computeMaxAbsError(this.errCenter, this.errTerms, this.errSlack);
    this.maxRelError = computeMaxRelError(this.realLo, this.realHi, this.maxAbsError);
    const [fLo, fHi] = computeFloatBounds(this.realLo, this.realHi, this.maxAbsError);
    this.floatLo = fLo;
    this.floatHi = fHi;

    const params = getPrecisionParams(this.precision);
    this.canBeSubnormal = init.canBeSubnormal ?? canContainSubnormal(this.floatLo, this.floatHi, params);
    if (!Number.isFinite(this.realLo) || !Number.isFinite(this.realHi)) {
      if (this.realLo <= this.realHi) {
        this.canBeInf = true;
      }
    }
  }

  static top(precision: FloatPrecision = "float64"): FloatErrorValue {
    return new FloatErrorValue({
      precision,
      realLo: -Infinity,
      realHi: Infinity,
      realCenter: 0,
      errSlack: Infinity,
      canBeNaN: true,
      canBeInf: true,
      canBeSubnormal: !getPrecisionParams(precision).isFixed,
      isBottomFlag: false,
    });
  }

  static bottom(precision: FloatPrecision = "float64"): FloatErrorValue {
    return new FloatErrorValue({
      precision,
      realLo: Infinity,
      realHi: -Infinity,
      isBottomFlag: true,
    });
  }

  static const(val: number, precision: FloatPrecision = "float64"): FloatErrorValue {
    if (Number.isNaN(val)) {
      return new FloatErrorValue({
        precision,
        realLo: Infinity,
        realHi: -Infinity,
        canBeNaN: true,
        canBeInf: false,
        canBeSubnormal: false,
        isBottomFlag: false,
      });
    }
    if (!Number.isFinite(val)) {
      return new FloatErrorValue({
        precision,
        realLo: val,
        realHi: val,
        realCenter: 0,
        errSlack: 0,
        canBeNaN: false,
        canBeInf: true,
        canBeSubnormal: false,
      });
    }
    const { rounded, err, overflow } = roundToPrecision(val, precision);
    const errTerms = new Map<number, number>();
    if (err > 0 && Number.isFinite(err)) {
      errTerms.set(freshSymbol(), err);
    }
    return new FloatErrorValue({
      precision,
      realLo: val,
      realHi: val,
      realCenter: val,
      errCenter: Number.isFinite(rounded) ? 0 : 0,
      errTerms,
      errSlack: Number.isFinite(err) ? 0 : Infinity,
      canBeNaN: false,
      canBeInf: overflow,
    });
  }

  static interval(
    lo: number,
    hi: number,
    precision: FloatPrecision = "float64",
    initialAbsError: number = 0,
  ): FloatErrorValue {
    if (Number.isNaN(lo) || Number.isNaN(hi) || lo > hi) {
      return FloatErrorValue.bottom(precision);
    }
    const realTerms = new Map<number, number>();
    let center = 0;
    if (Number.isFinite(lo) && Number.isFinite(hi)) {
      center = lo === hi ? lo : (lo + hi) / 2;
      if (lo < hi) {
        const rad = Math.max(subUp(hi, center), subUp(center, lo));
        if (rad > 0) realTerms.set(freshSymbol(), rad);
      }
    }
    const errTerms = new Map<number, number>();
    let errSlack = 0;
    if (initialAbsError > 0) {
      if (Number.isFinite(initialAbsError)) {
        errTerms.set(freshSymbol(), initialAbsError);
      } else {
        errSlack = Infinity;
      }
    }
    return new FloatErrorValue({
      precision,
      realLo: lo,
      realHi: hi,
      realCenter: center,
      realTerms,
      errTerms,
      errSlack,
      canBeNaN: false,
      canBeInf: !Number.isFinite(lo) || !Number.isFinite(hi),
    });
  }

  isBottom(): boolean {
    if (this.isBottomFlag) return true;
    return (
      !this.canBeNaN &&
      !this.canBeInf &&
      (this.realLo > this.realHi || Number.isNaN(this.realLo) || Number.isNaN(this.realHi))
    );
  }

  hasFiniteRealRange(): boolean {
    return !this.isBottom() && this.realLo <= this.realHi;
  }

  isTop(): boolean {
    if (this.isBottom()) return false;
    return (
      this.realLo === -Infinity &&
      this.realHi === Infinity &&
      this.maxAbsError === Infinity &&
      this.canBeNaN &&
      this.canBeInf
    );
  }

  canBeZero(): boolean {
    if (!this.hasFiniteRealRange()) return false;
    return this.floatLo <= 0 && this.floatHi >= 0;
  }

  isDefiniteZero(): boolean {
    return (
      this.hasFiniteRealRange() &&
      this.realLo === 0 &&
      this.realHi === 0 &&
      this.maxAbsError === 0 &&
      !this.canBeNaN &&
      !this.canBeInf
    );
  }

  hasPotentialCancellation(relErrorThreshold: number = 1e-3): boolean {
    return !this.isBottom() && this.maxRelError > relErrorThreshold;
  }

  toTotalInterval(): NumericalInterval {
    if (this.isBottom()) return NumericalInterval.BOTTOM;
    if (!this.hasFiniteRealRange()) {
      return new NumericalInterval(-Infinity, Infinity, this.canBeNaN, this.canBeInf);
    }
    return new NumericalInterval(this.floatLo, this.floatHi, this.canBeNaN, this.canBeInf);
  }

  equals(other: FloatErrorValue): boolean {
    if (this.isBottom() && other.isBottom()) return true;
    if (this.isBottom() !== other.isBottom()) return false;
    return (
      precisionEquals(this.precision, other.precision) &&
      this.realLo === other.realLo &&
      this.realHi === other.realHi &&
      this.maxAbsError === other.maxAbsError &&
      this.canBeNaN === other.canBeNaN &&
      this.canBeInf === other.canBeInf &&
      this.canBeSubnormal === other.canBeSubnormal
    );
  }

  isLeq(other: FloatErrorValue): boolean {
    if (this.isBottom()) return true;
    if (other.isBottom()) return false;
    if (this.canBeNaN && !other.canBeNaN) return false;
    if (this.canBeInf && !other.canBeInf) return false;
    if (this.canBeSubnormal && !other.canBeSubnormal) return false;
    if (this.hasFiniteRealRange()) {
      if (!other.hasFiniteRealRange()) return false;
      if (this.realLo < other.realLo || this.realHi > other.realHi) return false;
    }
    return this.maxAbsError <= other.maxAbsError;
  }

  join(other: FloatErrorValue): FloatErrorValue {
    if (this.isBottom()) return other;
    if (other.isBottom()) return this;
    if (this.equals(other)) return this;
    if (this.isLeq(other) && precisionEquals(this.precision, other.precision)) return other;
    if (other.isLeq(this) && precisionEquals(this.precision, other.precision)) return this;

    const precision = precisionEquals(this.precision, other.precision) ? this.precision : "float64";
    let realLo = Infinity;
    let realHi = -Infinity;
    if (this.hasFiniteRealRange() && other.hasFiniteRealRange()) {
      realLo = Math.min(this.realLo, other.realLo);
      realHi = Math.max(this.realHi, other.realHi);
    } else if (this.hasFiniteRealRange()) {
      realLo = this.realLo;
      realHi = this.realHi;
    } else if (other.hasFiniteRealRange()) {
      realLo = other.realLo;
      realHi = other.realHi;
    }

    const maxErr = Math.max(this.maxAbsError, other.maxAbsError);
    const realTerms = new Map<number, number>();
    let realCenter = 0;
    if (realLo <= realHi && Number.isFinite(realLo) && Number.isFinite(realHi)) {
      realCenter = (realLo + realHi) / 2;
      if (realLo < realHi) {
        const rad = Math.max(subUp(realHi, realCenter), subUp(realCenter, realLo));
        if (rad > 0) realTerms.set(freshSymbol(), rad);
      }
    }

    const errTerms = new Map<number, number>();
    let errSlack = 0;
    if (maxErr > 0) {
      if (Number.isFinite(maxErr)) {
        errTerms.set(freshSymbol(), maxErr);
      } else {
        errSlack = Infinity;
      }
    }

    return new FloatErrorValue({
      precision,
      realLo,
      realHi,
      realCenter,
      realTerms,
      errTerms,
      errSlack,
      canBeNaN: this.canBeNaN || other.canBeNaN,
      canBeInf: this.canBeInf || other.canBeInf,
      canBeSubnormal: this.canBeSubnormal || other.canBeSubnormal,
    });
  }

  meet(other: FloatErrorValue): FloatErrorValue {
    if (this.isBottom() || other.isBottom()) return FloatErrorValue.bottom(this.precision);
    const canBeNaN = this.canBeNaN && other.canBeNaN;
    const canBeInf = this.canBeInf && other.canBeInf;
    const canBeSubnormal = this.canBeSubnormal && other.canBeSubnormal;

    let realLo = Infinity;
    let realHi = -Infinity;
    if (this.hasFiniteRealRange() && other.hasFiniteRealRange()) {
      realLo = Math.max(this.realLo, other.realLo);
      realHi = Math.min(this.realHi, other.realHi);
      if (realLo > realHi && !canBeNaN && !canBeInf) {
        return FloatErrorValue.bottom(this.precision);
      }
    } else if (!canBeNaN && !canBeInf) {
      return FloatErrorValue.bottom(this.precision);
    }

    const maxErr = Math.min(this.maxAbsError, other.maxAbsError);
    const useThisAffine = realLo === this.realLo && realHi === this.realHi;
    const useOtherAffine = realLo === other.realLo && realHi === other.realHi;
    const realTerms = new Map<number, number>();
    let realCenter = 0;
    if (useThisAffine) {
      realCenter = this.realCenter;
      for (const [k, v] of this.realTerms) realTerms.set(k, v);
    } else if (useOtherAffine) {
      realCenter = other.realCenter;
      for (const [k, v] of other.realTerms) realTerms.set(k, v);
    } else if (realLo <= realHi && Number.isFinite(realLo) && Number.isFinite(realHi)) {
      realCenter = (realLo + realHi) / 2;
      if (realLo < realHi) {
        const rad = Math.max(subUp(realHi, realCenter), subUp(realCenter, realLo));
        if (rad > 0) realTerms.set(freshSymbol(), rad);
      }
    }

    const useThisErr = maxErr === this.maxAbsError;
    const useOtherErr = maxErr === other.maxAbsError;
    const errTerms = new Map<number, number>();
    let errCenter = 0;
    let errSlack = 0;
    if (useThisErr) {
      errCenter = this.errCenter;
      for (const [k, v] of this.errTerms) errTerms.set(k, v);
      errSlack = this.errSlack;
    } else if (useOtherErr) {
      errCenter = other.errCenter;
      for (const [k, v] of other.errTerms) errTerms.set(k, v);
      errSlack = other.errSlack;
    } else if (maxErr > 0) {
      if (Number.isFinite(maxErr)) errTerms.set(freshSymbol(), maxErr);
      else errSlack = Infinity;
    }

    return new FloatErrorValue({
      precision: this.precision,
      realLo,
      realHi,
      realCenter,
      realTerms,
      errCenter,
      errTerms,
      errSlack,
      canBeNaN,
      canBeInf,
      canBeSubnormal,
    });
  }

  /**
   * Tightens this `FloatErrorValue` against a `NumericalInterval` representing float bounds `[low, high]`.
   */
  meetWithInterval(interval: NumericalInterval): FloatErrorValue {
    if (this.isBottom() || interval.isBottom()) return FloatErrorValue.bottom(this.precision);
    const canBeNaN = this.canBeNaN || interval.canBeNaN;
    const canBeInf = this.canBeInf || interval.canBeInf;

    // Because fl(x) = x + e with |e| <= maxAbsError, fl(x) ∈ [low, high] implies
    // x ∈ [low - maxAbsError, high + maxAbsError].
    const impliedRealLo =
      !Number.isFinite(interval.low) || !Number.isFinite(this.maxAbsError)
        ? -Infinity
        : subDown(interval.low, this.maxAbsError);
    const impliedRealHi =
      !Number.isFinite(interval.high) || !Number.isFinite(this.maxAbsError)
        ? Infinity
        : addUp(interval.high, this.maxAbsError);

    let realLo = this.hasFiniteRealRange() ? Math.max(this.realLo, impliedRealLo) : impliedRealLo;
    let realHi = this.hasFiniteRealRange() ? Math.min(this.realHi, impliedRealHi) : impliedRealHi;

    if (realLo > realHi && !canBeNaN && !canBeInf) {
      return FloatErrorValue.bottom(this.precision);
    }

    const params = getPrecisionParams(this.precision);
    const realTerms = new Map<number, number>();
    let realCenter = 0;
    if (realLo === this.realLo && realHi === this.realHi) {
      realCenter = this.realCenter;
      for (const [k, v] of this.realTerms) realTerms.set(k, v);
    } else if (realLo <= realHi && Number.isFinite(realLo) && Number.isFinite(realHi)) {
      realCenter = (realLo + realHi) / 2;
      if (realLo < realHi) {
        const rad = Math.max(subUp(realHi, realCenter), subUp(realCenter, realLo));
        if (rad > 0) realTerms.set(freshSymbol(), rad);
      }
    }

    // Also clamp floatLo/floatHi indirectly if real bounds shrank or stay consistent
    const subnormal =
      this.canBeSubnormal &&
      canContainSubnormal(Math.max(this.floatLo, interval.low), Math.min(this.floatHi, interval.high), params);

    return new FloatErrorValue({
      precision: this.precision,
      realLo,
      realHi,
      realCenter,
      realTerms,
      errCenter: this.errCenter,
      errTerms: new Map(this.errTerms),
      errSlack: this.errSlack,
      canBeNaN,
      canBeInf,
      canBeSubnormal: subnormal,
    });
  }

  widen(other: FloatErrorValue, thresholds?: number[]): FloatErrorValue {
    if (this.isBottom()) return other;
    if (other.isBottom()) return this;

    let newLo = this.realLo;
    let newHi = this.realHi;

    if (other.hasFiniteRealRange()) {
      if (!this.hasFiniteRealRange()) {
        newLo = other.realLo;
        newHi = other.realHi;
      } else {
        if (other.realLo < this.realLo) {
          if (thresholds && thresholds.length > 0) {
            let tLow = -Infinity;
            for (let i = thresholds.length - 1; i >= 0; i--) {
              const t = thresholds[i]!;
              if (t <= other.realLo) {
                tLow = t;
                break;
              }
            }
            newLo = tLow;
          } else {
            newLo = -Infinity;
          }
        }
        if (other.realHi > this.realHi) {
          if (thresholds && thresholds.length > 0) {
            let tHigh = Infinity;
            for (let i = 0; i < thresholds.length; i++) {
              const t = thresholds[i]!;
              if (t >= other.realHi) {
                tHigh = t;
                break;
              }
            }
            newHi = tHigh;
          } else {
            newHi = Infinity;
          }
        }
      }
    }

    const newErr = other.maxAbsError > this.maxAbsError ? Infinity : this.maxAbsError;
    const realTerms = new Map<number, number>();
    let realCenter = 0;
    if (newLo <= newHi && Number.isFinite(newLo) && Number.isFinite(newHi)) {
      realCenter = (newLo + newHi) / 2;
      if (newLo < newHi) {
        const rad = Math.max(subUp(newHi, realCenter), subUp(realCenter, newLo));
        if (rad > 0) realTerms.set(freshSymbol(), rad);
      }
    }

    return new FloatErrorValue({
      precision: this.precision,
      realLo: newLo,
      realHi: newHi,
      realCenter,
      realTerms,
      errSlack: newErr,
      canBeNaN: this.canBeNaN || other.canBeNaN,
      canBeInf: this.canBeInf || other.canBeInf,
      canBeSubnormal: this.canBeSubnormal || other.canBeSubnormal,
    });
  }

  narrow(other: FloatErrorValue): FloatErrorValue {
    if (this.isBottom() || other.isBottom()) return FloatErrorValue.bottom(this.precision);
    const newLo = this.realLo === -Infinity ? other.realLo : this.realLo;
    const newHi = this.realHi === Infinity ? other.realHi : this.realHi;
    const newErr = !Number.isFinite(this.maxAbsError) ? other.maxAbsError : this.maxAbsError;
    const canBeNaN = this.canBeNaN && other.canBeNaN;
    const canBeInf = this.canBeInf && other.canBeInf;
    const canBeSubnormal = this.canBeSubnormal && other.canBeSubnormal;

    if (newLo > newHi && !canBeNaN && !canBeInf) {
      return FloatErrorValue.bottom(this.precision);
    }

    const realTerms = new Map<number, number>();
    let realCenter = 0;
    if (newLo <= newHi && Number.isFinite(newLo) && Number.isFinite(newHi)) {
      realCenter = (newLo + newHi) / 2;
      if (newLo < newHi) {
        const rad = Math.max(subUp(newHi, realCenter), subUp(realCenter, newLo));
        if (rad > 0) realTerms.set(freshSymbol(), rad);
      }
    }
    const errTerms = new Map<number, number>();
    let errSlack = 0;
    if (newErr > 0) {
      if (Number.isFinite(newErr)) errTerms.set(freshSymbol(), newErr);
      else errSlack = Infinity;
    }

    return new FloatErrorValue({
      precision: this.precision,
      realLo: newLo,
      realHi: newHi,
      realCenter,
      realTerms,
      errTerms,
      errSlack,
      canBeNaN,
      canBeInf,
      canBeSubnormal,
    });
  }

  clone(): FloatErrorValue {
    if (this.isBottom()) return FloatErrorValue.bottom(this.precision);
    return new FloatErrorValue({
      precision: this.precision,
      realLo: this.realLo,
      realHi: this.realHi,
      realCenter: this.realCenter,
      realTerms: new Map(this.realTerms),
      errCenter: this.errCenter,
      errTerms: new Map(this.errTerms),
      errSlack: this.errSlack,
      canBeNaN: this.canBeNaN,
      canBeInf: this.canBeInf,
      canBeSubnormal: this.canBeSubnormal,
    });
  }

  // ── Arithmetic Transfer Functions ──

  neg(): FloatErrorValue {
    if (this.isBottom()) return FloatErrorValue.bottom(this.precision);
    if (!this.hasFiniteRealRange()) {
      return new FloatErrorValue({
        precision: this.precision,
        realLo: Infinity,
        realHi: -Infinity,
        errSlack: this.maxAbsError,
        canBeNaN: this.canBeNaN,
        canBeInf: this.canBeInf,
        canBeSubnormal: this.canBeSubnormal,
      });
    }
    const negRealTerms = new Map<number, number>();
    for (const [k, v] of this.realTerms) negRealTerms.set(k, -v);
    const negErrTerms = new Map<number, number>();
    for (const [k, v] of this.errTerms) negErrTerms.set(k, -v);

    // In fixed-point two's complement, -minRepresentable overflows
    const params = getPrecisionParams(this.precision);
    const fixedNegOverflow = params.isFixed && this.floatLo <= params.minRepresentable;

    return new FloatErrorValue({
      precision: this.precision,
      realLo: -this.realHi,
      realHi: -this.realLo,
      realCenter: -this.realCenter,
      realTerms: negRealTerms,
      errCenter: -this.errCenter,
      errTerms: negErrTerms,
      errSlack: this.errSlack,
      canBeNaN: this.canBeNaN,
      canBeInf: this.canBeInf || fixedNegOverflow,
      canBeSubnormal: this.canBeSubnormal,
    });
  }

  add(other: FloatErrorValue): FloatErrorValue {
    if (this.isBottom() || other.isBottom()) return FloatErrorValue.bottom(this.precision);
    const precision = this.precision;
    const params = getPrecisionParams(precision);

    // Check Inf - Inf -> NaN
    const mayBePosInfA = this.canBeInf && (!this.hasFiniteRealRange() || this.floatHi > 0);
    const mayBeNegInfA = this.canBeInf && (!this.hasFiniteRealRange() || this.floatLo < 0);
    const mayBePosInfB = other.canBeInf && (!other.hasFiniteRealRange() || other.floatHi > 0);
    const mayBeNegInfB = other.canBeInf && (!other.hasFiniteRealRange() || other.floatLo < 0);
    const infOppositeNaN = (mayBePosInfA && mayBeNegInfB) || (mayBeNegInfA && mayBePosInfB);
    const canBeNaN = this.canBeNaN || other.canBeNaN || infOppositeNaN;

    if (!this.hasFiniteRealRange() || !other.hasFiniteRealRange()) {
      return new FloatErrorValue({
        precision,
        realLo: Infinity,
        realHi: -Infinity,
        errSlack: Infinity,
        canBeNaN,
        canBeInf: this.canBeInf || other.canBeInf,
        canBeSubnormal: this.canBeSubnormal || other.canBeSubnormal,
      });
    }

    // 1. Outward interval real sum
    const ivLo = addDown(this.realLo, other.realLo);
    const ivHi = addUp(this.realHi, other.realHi);

    // 2. Affine real sum
    const centerMid = this.realCenter + other.realCenter;
    const centerLo = addDown(this.realCenter, other.realCenter);
    const centerHi = addUp(this.realCenter, other.realCenter);
    const centerSlack = Number.isFinite(centerMid)
      ? Math.max(subUp(centerHi, centerMid), subUp(centerMid, centerLo))
      : Infinity;
    const combinedReal = combineAffineTerms(this.realTerms, 1, other.realTerms, 1);
    const totalRealSlack = addUp(centerSlack, combinedReal.roundSlack);
    if (totalRealSlack > 0 && Number.isFinite(totalRealSlack)) {
      combinedReal.terms.set(freshSymbol(), totalRealSlack);
    }

    const [affLo, affHi] = Number.isFinite(totalRealSlack)
      ? affineBounds(centerMid, combinedReal.terms)
      : [-Infinity, Infinity];
    const realLo = Math.max(ivLo, affLo);
    const realHi = Math.min(ivHi, affHi);

    // 3. Propagated affine rounding error + new operation rounding error
    const errCenterMid = this.errCenter + other.errCenter;
    const errCenterLo = addDown(this.errCenter, other.errCenter);
    const errCenterHi = addUp(this.errCenter, other.errCenter);
    const errCenterSlack = Number.isFinite(errCenterMid)
      ? Math.max(subUp(errCenterHi, errCenterMid), subUp(errCenterMid, errCenterLo))
      : Infinity;
    const combinedErr = combineAffineTerms(this.errTerms, 1, other.errTerms, 1);
    let errSlack = addUp(addUp(this.errSlack, other.errSlack), addUp(errCenterSlack, combinedErr.roundSlack));

    // New rounding error of fl(a + b)
    const propErrBound = computeMaxAbsError(errCenterMid, combinedErr.terms, errSlack);
    const zFloatLo = Number.isFinite(propErrBound) ? subDown(realLo, propErrBound) : -Infinity;
    const zFloatHi = Number.isFinite(propErrBound) ? addUp(realHi, propErrBound) : Infinity;

    const exactZero = this.isDefiniteZero() && other.isDefiniteZero();
    // Same-precision fixed-point addition is exact (0 rounding error) unless overflow
    let roundErr = 0;
    let overflow = false;
    if (params.isFixed && precisionEquals(this.precision, other.precision)) {
      overflow =
        !Number.isFinite(zFloatLo) ||
        !Number.isFinite(zFloatHi) ||
        zFloatLo < params.minRepresentable ||
        zFloatHi > params.maxRepresentable;
      roundErr = overflow ? Infinity : 0;
    } else {
      const res = computeOperationRoundingError(zFloatLo, zFloatHi, precision, exactZero);
      roundErr = res.roundErr;
      overflow = res.overflow;
    }

    if (roundErr > 0) {
      if (Number.isFinite(roundErr)) {
        combinedErr.terms.set(freshSymbol(), roundErr);
      } else {
        errSlack = Infinity;
      }
    }

    const canBeInf =
      this.canBeInf || other.canBeInf || overflow || !Number.isFinite(realLo) || !Number.isFinite(realHi);

    return new FloatErrorValue({
      precision,
      realLo,
      realHi,
      realCenter: Number.isFinite(centerMid) ? centerMid : 0,
      realTerms: combinedReal.terms,
      errCenter: Number.isFinite(errCenterMid) ? errCenterMid : 0,
      errTerms: combinedErr.terms,
      errSlack,
      canBeNaN,
      canBeInf,
    });
  }

  sub(other: FloatErrorValue): FloatErrorValue {
    return this.add(other.neg());
  }

  mul(other: FloatErrorValue): FloatErrorValue {
    if (this.isBottom() || other.isBottom()) return FloatErrorValue.bottom(this.precision);
    const precision = this.precision;
    const canBeNaN =
      this.canBeNaN || other.canBeNaN || (this.canBeInf && other.canBeZero()) || (other.canBeInf && this.canBeZero());

    if (!this.hasFiniteRealRange() || !other.hasFiniteRealRange()) {
      return new FloatErrorValue({
        precision,
        realLo: Infinity,
        realHi: -Infinity,
        errSlack: Infinity,
        canBeNaN,
        canBeInf: this.canBeInf || other.canBeInf,
        canBeSubnormal: this.canBeSubnormal || other.canBeSubnormal,
      });
    }

    // 1. Outward interval real product
    const p1Lo = mulDown(this.realLo, other.realLo);
    const p2Lo = mulDown(this.realLo, other.realHi);
    const p3Lo = mulDown(this.realHi, other.realLo);
    const p4Lo = mulDown(this.realHi, other.realHi);
    const ivLo = Math.min(p1Lo, p2Lo, p3Lo, p4Lo);

    const p1Hi = mulUp(this.realLo, other.realLo);
    const p2Hi = mulUp(this.realLo, other.realHi);
    const p3Hi = mulUp(this.realHi, other.realLo);
    const p4Hi = mulUp(this.realHi, other.realHi);
    const ivHi = Math.max(p1Hi, p2Hi, p3Hi, p4Hi);

    // 2. Affine real product: (x0 + rx)(y0 + ry) = x0*y0 + x0*ry + y0*rx + rx*ry
    const centerMid = this.realCenter * other.realCenter;
    const centerLo = mulDown(this.realCenter, other.realCenter);
    const centerHi = mulUp(this.realCenter, other.realCenter);
    const centerSlack = Number.isFinite(centerMid)
      ? Math.max(subUp(centerHi, centerMid), subUp(centerMid, centerLo))
      : Infinity;

    const radX = sumAbsTermsUp(this.realTerms);
    const radY = sumAbsTermsUp(other.realTerms);
    const nonlinReal = mulUp(radX, radY);
    const combinedReal = combineAffineTerms(this.realTerms, other.realCenter, other.realTerms, this.realCenter);
    const realSlack = addUp(addUp(centerSlack, combinedReal.roundSlack), nonlinReal);
    if (realSlack > 0 && Number.isFinite(realSlack)) {
      combinedReal.terms.set(freshSymbol(), realSlack);
    }

    const [affLo, affHi] = Number.isFinite(realSlack)
      ? affineBounds(centerMid, combinedReal.terms)
      : [-Infinity, Infinity];
    const realLo = Math.max(ivLo, affLo);
    const realHi = Math.min(ivHi, affHi);

    // 3. Rounding error propagation: x*e_y + y*e_x + e_x*e_y + delta_*
    const errCenterMid = this.realCenter * other.errCenter + other.realCenter * this.errCenter;
    const combinedErr = combineAffineTerms(this.errTerms, other.realCenter, other.errTerms, this.realCenter);

    const errCenterSlack = Number.isFinite(errCenterMid)
      ? addUp(
          Math.max(
            subUp(
              addUp(mulUp(this.realCenter, other.errCenter), mulUp(other.realCenter, this.errCenter)),
              errCenterMid,
            ),
            subUp(
              errCenterMid,
              addDown(mulDown(this.realCenter, other.errCenter), mulDown(other.realCenter, this.errCenter)),
            ),
          ),
          0,
        )
      : Infinity;

    const linearPropFromBounds = addUp(mulUp(radX, other.maxAbsError), mulUp(radY, this.maxAbsError));
    const quadErr = mulUp(this.maxAbsError, other.maxAbsError);
    const scaledSlacks = addUp(
      mulUp(Math.abs(other.realCenter), this.errSlack),
      mulUp(Math.abs(this.realCenter), other.errSlack),
    );
    let errSlack = addUp(
      addUp(addUp(linearPropFromBounds, quadErr), scaledSlacks),
      addUp(errCenterSlack, combinedErr.roundSlack),
    );

    const propErrBound = computeMaxAbsError(errCenterMid, combinedErr.terms, errSlack);
    const zFloatLo = Number.isFinite(propErrBound) ? subDown(realLo, propErrBound) : -Infinity;
    const zFloatHi = Number.isFinite(propErrBound) ? addUp(realHi, propErrBound) : Infinity;

    const exactZero = this.isDefiniteZero() || other.isDefiniteZero();
    const { roundErr, overflow } = computeOperationRoundingError(zFloatLo, zFloatHi, precision, exactZero);
    if (roundErr > 0) {
      if (Number.isFinite(roundErr)) {
        combinedErr.terms.set(freshSymbol(), roundErr);
      } else {
        errSlack = Infinity;
      }
    }

    const canBeInf =
      this.canBeInf || other.canBeInf || overflow || !Number.isFinite(realLo) || !Number.isFinite(realHi);

    return new FloatErrorValue({
      precision,
      realLo,
      realHi,
      realCenter: Number.isFinite(centerMid) ? centerMid : 0,
      realTerms: combinedReal.terms,
      errCenter: Number.isFinite(errCenterMid) ? errCenterMid : 0,
      errTerms: combinedErr.terms,
      errSlack,
      canBeNaN,
      canBeInf,
    });
  }

  div(other: FloatErrorValue): FloatErrorValue {
    if (this.isBottom() || other.isBottom()) return FloatErrorValue.bottom(this.precision);
    const precision = this.precision;

    const denomMayBeZero = !other.hasFiniteRealRange() || other.canBeZero() || (other.realLo <= 0 && other.realHi >= 0);
    const zeroOverZero = (this.canBeZero() || !this.hasFiniteRealRange()) && denomMayBeZero;
    const infOverInf = this.canBeInf && other.canBeInf;
    const canBeNaN = this.canBeNaN || other.canBeNaN || zeroOverZero || infOverInf;

    if (denomMayBeZero || !this.hasFiniteRealRange() || !other.hasFiniteRealRange()) {
      const canBeInf = this.canBeInf || (denomMayBeZero && (!this.isDefiniteZero() || other.canBeZero()));
      return new FloatErrorValue({
        precision,
        realLo: -Infinity,
        realHi: Infinity,
        errSlack: Infinity,
        canBeNaN,
        canBeInf,
        canBeSubnormal: !getPrecisionParams(precision).isFixed,
      });
    }

    // Divisor strictly bounded away from 0 in both real and float intervals
    const q1Lo = divDown(this.realLo, other.realLo);
    const q2Lo = divDown(this.realLo, other.realHi);
    const q3Lo = divDown(this.realHi, other.realLo);
    const q4Lo = divDown(this.realHi, other.realHi);
    const realLo = Math.min(q1Lo, q2Lo, q3Lo, q4Lo);

    const q1Hi = divUp(this.realLo, other.realLo);
    const q2Hi = divUp(this.realLo, other.realHi);
    const q3Hi = divUp(this.realHi, other.realLo);
    const q4Hi = divUp(this.realHi, other.realHi);
    const realHi = Math.max(q1Hi, q2Hi, q3Hi, q4Hi);

    // Propagated error bound: |(x + e_x)/(y + e_y) - x/y| = |(y*e_x - x*e_y) / (y*(y + e_y))|
    const minAbsYReal = Math.min(Math.abs(other.realLo), Math.abs(other.realHi));
    const minAbsYFloat = Math.min(Math.abs(other.floatLo), Math.abs(other.floatHi));
    const maxAbsYReal = Math.max(Math.abs(other.realLo), Math.abs(other.realHi));
    const maxAbsXReal = Math.max(Math.abs(this.realLo), Math.abs(this.realHi));

    const numBound = addUp(mulUp(maxAbsYReal, this.maxAbsError), mulUp(maxAbsXReal, other.maxAbsError));
    const denomBound = mulDown(minAbsYReal, minAbsYFloat);
    const propErr = denomBound > 0 ? divUp(numBound, denomBound) : Infinity;

    const zFloatLo = Number.isFinite(propErr) ? subDown(realLo, propErr) : -Infinity;
    const zFloatHi = Number.isFinite(propErr) ? addUp(realHi, propErr) : Infinity;
    const exactZero = this.isDefiniteZero();
    const { roundErr, overflow } = computeOperationRoundingError(zFloatLo, zFloatHi, precision, exactZero);

    const errTerms = new Map<number, number>();
    let errSlack = 0;
    const totalErr = addUp(propErr, roundErr);
    if (totalErr > 0) {
      if (Number.isFinite(totalErr)) {
        errTerms.set(freshSymbol(), totalErr);
      } else {
        errSlack = Infinity;
      }
    }

    const realTerms = new Map<number, number>();
    let realCenter = 0;
    if (Number.isFinite(realLo) && Number.isFinite(realHi)) {
      realCenter = (realLo + realHi) / 2;
      if (realLo < realHi) {
        const rad = Math.max(subUp(realHi, realCenter), subUp(realCenter, realLo));
        if (rad > 0) realTerms.set(freshSymbol(), rad);
      }
    }

    const canBeInf = this.canBeInf || overflow || !Number.isFinite(realLo) || !Number.isFinite(realHi);

    return new FloatErrorValue({
      precision,
      realLo,
      realHi,
      realCenter,
      realTerms,
      errTerms,
      errSlack,
      canBeNaN,
      canBeInf,
    });
  }

  sqrt(): FloatErrorValue {
    if (this.isBottom()) return FloatErrorValue.bottom(this.precision);
    const precision = this.precision;

    if (!this.hasFiniteRealRange()) {
      return new FloatErrorValue({
        precision,
        realLo: Infinity,
        realHi: -Infinity,
        errSlack: Infinity,
        canBeNaN: true,
        canBeInf: this.canBeInf,
        canBeSubnormal: this.canBeSubnormal,
      });
    }

    const mayBeNegative = this.realLo < 0 || this.floatLo < 0;
    const definiteNegative = this.realHi < 0 && this.floatHi < 0;
    const canBeNaN = this.canBeNaN || mayBeNegative;

    if (definiteNegative) {
      return new FloatErrorValue({
        precision,
        realLo: Infinity,
        realHi: -Infinity,
        errSlack: 0,
        canBeNaN: true,
        canBeInf: this.canBeInf,
        canBeSubnormal: false,
      });
    }

    const loPos = Math.max(0, this.realLo);
    const hiPos = Math.max(0, this.realHi);
    const realLo = loPos === 0 ? 0 : Math.max(0, nextDown(Math.sqrt(loPos)));
    const realHi = hiPos === 0 ? 0 : nextUp(Math.sqrt(hiPos));

    // Propagated error: |sqrt(x + e) - sqrt(x)| <= |e| / (sqrt(x) + sqrt(x + e)) when x + e >= 0
    let propErr = 0;
    if (this.maxAbsError > 0) {
      if (!Number.isFinite(this.maxAbsError)) {
        propErr = Infinity;
      } else if (this.floatLo > 0 && loPos > 0) {
        const denom = addDown(nextDown(Math.sqrt(loPos)), nextDown(Math.sqrt(this.floatLo)));
        propErr = denom > 0 ? divUp(this.maxAbsError, denom) : nextUp(Math.sqrt(this.maxAbsError));
      } else {
        propErr = nextUp(Math.sqrt(this.maxAbsError));
      }
    }

    const zFloatLo = Number.isFinite(propErr) ? Math.max(0, subDown(realLo, propErr)) : 0;
    const zFloatHi = Number.isFinite(propErr) ? addUp(realHi, propErr) : Infinity;
    const exactZero = this.isDefiniteZero();
    const { roundErr, overflow } = computeOperationRoundingError(zFloatLo, zFloatHi, precision, exactZero);

    const errTerms = new Map<number, number>();
    let errSlack = 0;
    const totalErr = addUp(propErr, roundErr);
    if (totalErr > 0) {
      if (Number.isFinite(totalErr)) errTerms.set(freshSymbol(), totalErr);
      else errSlack = Infinity;
    }

    const realTerms = new Map<number, number>();
    let realCenter = 0;
    if (Number.isFinite(realLo) && Number.isFinite(realHi)) {
      realCenter = (realLo + realHi) / 2;
      if (realLo < realHi) {
        const rad = Math.max(subUp(realHi, realCenter), subUp(realCenter, realLo));
        if (rad > 0) realTerms.set(freshSymbol(), rad);
      }
    }

    return new FloatErrorValue({
      precision,
      realLo,
      realHi,
      realCenter,
      realTerms,
      errTerms,
      errSlack,
      canBeNaN,
      canBeInf: this.canBeInf || overflow || !Number.isFinite(realHi),
    });
  }

  abs(): FloatErrorValue {
    if (this.isBottom()) return FloatErrorValue.bottom(this.precision);
    if (!this.hasFiniteRealRange()) {
      return new FloatErrorValue({
        precision: this.precision,
        realLo: Infinity,
        realHi: -Infinity,
        errSlack: this.maxAbsError,
        canBeNaN: this.canBeNaN,
        canBeInf: this.canBeInf,
        canBeSubnormal: this.canBeSubnormal,
      });
    }
    if (this.realLo >= 0) return this.clone();
    if (this.realHi <= 0) return this.neg();

    // Straddles zero: abs flips sign bit without rounding error
    const realLo = 0;
    const realHi = Math.max(-this.realLo, this.realHi);
    const realTerms = new Map<number, number>();
    let realCenter = 0;
    if (Number.isFinite(realHi)) {
      realCenter = realHi / 2;
      if (realHi > 0) {
        const rad = Math.max(subUp(realHi, realCenter), realCenter);
        if (rad > 0) realTerms.set(freshSymbol(), rad);
      }
    }
    const errTerms = new Map<number, number>();
    let errSlack = 0;
    if (this.maxAbsError > 0) {
      if (Number.isFinite(this.maxAbsError)) errTerms.set(freshSymbol(), this.maxAbsError);
      else errSlack = Infinity;
    }

    return new FloatErrorValue({
      precision: this.precision,
      realLo,
      realHi,
      realCenter,
      realTerms,
      errTerms,
      errSlack,
      canBeNaN: this.canBeNaN,
      canBeInf: this.canBeInf,
      canBeSubnormal: this.canBeSubnormal,
    });
  }

  castTo(targetPrecision: FloatPrecision): FloatErrorValue {
    if (this.isBottom()) return FloatErrorValue.bottom(targetPrecision);
    if (precisionEquals(this.precision, targetPrecision)) {
      return this.clone();
    }

    if (!this.hasFiniteRealRange()) {
      return new FloatErrorValue({
        precision: targetPrecision,
        realLo: Infinity,
        realHi: -Infinity,
        errSlack: this.maxAbsError,
        canBeNaN: this.canBeNaN,
        canBeInf: this.canBeInf,
        canBeSubnormal: !getPrecisionParams(targetPrecision).isFixed && this.canBeSubnormal,
      });
    }

    const srcParams = getPrecisionParams(this.precision);
    const dstParams = getPrecisionParams(targetPrecision);

    // Exact widening casts introduce 0 new rounding error
    const isExactWidening =
      targetPrecision === "float64" &&
      (this.precision === "float32" ||
        (srcParams.isFixed &&
          typeof this.precision === "object" &&
          this.precision.intBits + this.precision.fracBits <= 52));

    let roundErr = 0;
    let overflow = false;
    if (!isExactWidening) {
      const exactZero = this.isDefiniteZero();
      const res = computeOperationRoundingError(this.floatLo, this.floatHi, targetPrecision, exactZero);
      roundErr = res.roundErr;
      overflow = res.overflow;
    }

    const errTerms = new Map(this.errTerms);
    let errSlack = this.errSlack;
    if (roundErr > 0) {
      if (Number.isFinite(roundErr)) {
        errTerms.set(freshSymbol(), roundErr);
      } else {
        errSlack = Infinity;
      }
    }

    const canBeInf =
      this.canBeInf ||
      overflow ||
      (dstParams.isFixed ? false : !Number.isFinite(this.realLo) || !Number.isFinite(this.realHi));

    return new FloatErrorValue({
      precision: targetPrecision,
      realLo: this.realLo,
      realHi: this.realHi,
      realCenter: this.realCenter,
      realTerms: new Map(this.realTerms),
      errCenter: this.errCenter,
      errTerms,
      errSlack,
      canBeNaN: this.canBeNaN,
      canBeInf,
    });
  }
}

/**
 * Per-variable environment mapping variable names to `FloatErrorValue`.
 */
export class FloatErrorEnv {
  private readonly vars: Map<string, FloatErrorValue>;
  public readonly isBottomState: boolean;
  public readonly defaultPrecision: FloatPrecision;

  constructor(
    entries?: Iterable<[string, FloatErrorValue]>,
    isBottom: boolean = false,
    defaultPrecision: FloatPrecision = "float64",
  ) {
    this.vars = new Map();
    this.isBottomState = isBottom;
    this.defaultPrecision = defaultPrecision;
    if (!isBottom && entries) {
      for (const [k, v] of entries) {
        if (v.isBottom()) {
          this.isBottomState = true;
          this.vars.clear();
          return;
        }
        if (!v.isTop() || !precisionEquals(v.precision, defaultPrecision)) {
          this.vars.set(k, v);
        }
      }
    }
  }

  static top(defaultPrecision: FloatPrecision = "float64"): FloatErrorEnv {
    return new FloatErrorEnv(undefined, false, defaultPrecision);
  }

  static bottom(defaultPrecision: FloatPrecision = "float64"): FloatErrorEnv {
    return new FloatErrorEnv(undefined, true, defaultPrecision);
  }

  has(name: string): boolean {
    return !this.isBottomState && this.vars.has(name);
  }

  get(name: string): FloatErrorValue {
    if (this.isBottomState) return FloatErrorValue.bottom(this.defaultPrecision);
    return this.vars.get(name) ?? FloatErrorValue.top(this.defaultPrecision);
  }

  set(name: string, value: FloatErrorValue): FloatErrorEnv {
    if (this.isBottomState || value.isBottom()) {
      return FloatErrorEnv.bottom(this.defaultPrecision);
    }
    const next = new FloatErrorEnv(this.vars, false, this.defaultPrecision);
    if (value.isTop() && precisionEquals(value.precision, this.defaultPrecision)) {
      next.vars.delete(name);
    } else {
      next.vars.set(name, value);
    }
    return next;
  }

  keys(): IterableIterator<string> {
    return this.vars.keys();
  }

  entries(): IterableIterator<[string, FloatErrorValue]> {
    return this.vars.entries();
  }

  clone(): FloatErrorEnv {
    const cloned = new Map<string, FloatErrorValue>();
    for (const [k, v] of this.vars) {
      cloned.set(k, v.clone());
    }
    return new FloatErrorEnv(cloned, this.isBottomState, this.defaultPrecision);
  }
}

/**
 * Formal `AbstractDomain<FloatErrorEnv>` implementation.
 */
export class FloatErrorDomain implements AbstractDomain<FloatErrorEnv> {
  readonly name = "FloatErrorDomain";
  public readonly defaultPrecision: FloatPrecision;

  constructor(defaultPrecision: FloatPrecision = "float64") {
    this.defaultPrecision = defaultPrecision;
  }

  top(): FloatErrorEnv {
    return FloatErrorEnv.top(this.defaultPrecision);
  }

  bottom(): FloatErrorEnv {
    return FloatErrorEnv.bottom(this.defaultPrecision);
  }

  isBottom(state: FloatErrorEnv): boolean {
    return state.isBottomState;
  }

  isTop(state: FloatErrorEnv): boolean {
    if (state.isBottomState) return false;
    for (const [, v] of state.entries()) {
      if (!v.isTop()) return false;
    }
    return true;
  }

  isLeq(a: FloatErrorEnv, b: FloatErrorEnv): boolean {
    if (a.isBottomState) return true;
    if (b.isBottomState) return false;
    for (const [k, bVal] of b.entries()) {
      if (!a.get(k).isLeq(bVal)) return false;
    }
    return true;
  }

  join(a: FloatErrorEnv, b: FloatErrorEnv): FloatErrorEnv {
    if (a.isBottomState) return b.clone();
    if (b.isBottomState) return a.clone();
    let res = FloatErrorEnv.top(this.defaultPrecision);
    const allKeys = new Set<string>([...a.keys(), ...b.keys()]);
    for (const k of allKeys) {
      res = res.set(k, a.get(k).join(b.get(k)));
    }
    return res;
  }

  meet(a: FloatErrorEnv, b: FloatErrorEnv): FloatErrorEnv {
    if (a.isBottomState || b.isBottomState) return FloatErrorEnv.bottom(this.defaultPrecision);
    let res = FloatErrorEnv.top(this.defaultPrecision);
    const allKeys = new Set<string>([...a.keys(), ...b.keys()]);
    for (const k of allKeys) {
      const m = a.get(k).meet(b.get(k));
      if (m.isBottom()) return FloatErrorEnv.bottom(this.defaultPrecision);
      res = res.set(k, m);
    }
    return res;
  }

  widen(a: FloatErrorEnv, b: FloatErrorEnv, thresholds?: number[]): FloatErrorEnv {
    if (a.isBottomState) return b.clone();
    if (b.isBottomState) return a.clone();
    let res = FloatErrorEnv.top(this.defaultPrecision);
    const allKeys = new Set<string>([...a.keys(), ...b.keys()]);
    for (const k of allKeys) {
      res = res.set(k, a.get(k).widen(b.get(k), thresholds));
    }
    return res;
  }

  narrow(a: FloatErrorEnv, b: FloatErrorEnv): FloatErrorEnv {
    if (a.isBottomState || b.isBottomState) return FloatErrorEnv.bottom(this.defaultPrecision);
    let res = FloatErrorEnv.top(this.defaultPrecision);
    const allKeys = new Set<string>([...a.keys(), ...b.keys()]);
    for (const k of allKeys) {
      res = res.set(k, a.get(k).narrow(b.get(k)));
    }
    return res;
  }

  clone(state: FloatErrorEnv): FloatErrorEnv {
    return state.clone();
  }

  equals(a: FloatErrorEnv, b: FloatErrorEnv): boolean {
    if (a.isBottomState && b.isBottomState) return true;
    if (a.isBottomState !== b.isBottomState) return false;
    const allKeys = new Set<string>([...a.keys(), ...b.keys()]);
    for (const k of allKeys) {
      if (!a.get(k).equals(b.get(k))) return false;
    }
    return true;
  }

  private resolve(
    env: FloatErrorEnv,
    op: string | number | FloatErrorValue,
    precision?: FloatPrecision,
  ): FloatErrorValue {
    if (op instanceof FloatErrorValue) return op;
    if (typeof op === "string") return env.get(op);
    return FloatErrorValue.const(op, precision ?? env.defaultPrecision);
  }

  assignConst(env: FloatErrorEnv, target: string, val: number, precision?: FloatPrecision): FloatErrorEnv {
    if (env.isBottomState) return env;
    return env.set(target, FloatErrorValue.const(val, precision ?? env.defaultPrecision));
  }

  assignInterval(
    env: FloatErrorEnv,
    target: string,
    lo: number,
    hi: number,
    precision?: FloatPrecision,
    initialAbsError: number = 0,
  ): FloatErrorEnv {
    if (env.isBottomState) return env;
    return env.set(target, FloatErrorValue.interval(lo, hi, precision ?? env.defaultPrecision, initialAbsError));
  }

  assignAdd(
    env: FloatErrorEnv,
    target: string,
    lhs: string | number | FloatErrorValue,
    rhs: string | number | FloatErrorValue,
  ): FloatErrorEnv {
    if (env.isBottomState) return env;
    const a = this.resolve(env, lhs);
    const b = this.resolve(env, rhs, a.precision);
    return env.set(target, a.add(b));
  }

  assignSub(
    env: FloatErrorEnv,
    target: string,
    lhs: string | number | FloatErrorValue,
    rhs: string | number | FloatErrorValue,
  ): FloatErrorEnv {
    if (env.isBottomState) return env;
    const a = this.resolve(env, lhs);
    const b = this.resolve(env, rhs, a.precision);
    return env.set(target, a.sub(b));
  }

  assignMul(
    env: FloatErrorEnv,
    target: string,
    lhs: string | number | FloatErrorValue,
    rhs: string | number | FloatErrorValue,
  ): FloatErrorEnv {
    if (env.isBottomState) return env;
    const a = this.resolve(env, lhs);
    const b = this.resolve(env, rhs, a.precision);
    return env.set(target, a.mul(b));
  }

  assignDiv(
    env: FloatErrorEnv,
    target: string,
    lhs: string | number | FloatErrorValue,
    rhs: string | number | FloatErrorValue,
  ): FloatErrorEnv {
    if (env.isBottomState) return env;
    const a = this.resolve(env, lhs);
    const b = this.resolve(env, rhs, a.precision);
    return env.set(target, a.div(b));
  }

  assignSqrt(env: FloatErrorEnv, target: string, operand: string | number | FloatErrorValue): FloatErrorEnv {
    if (env.isBottomState) return env;
    return env.set(target, this.resolve(env, operand).sqrt());
  }

  assignAbs(env: FloatErrorEnv, target: string, operand: string | number | FloatErrorValue): FloatErrorEnv {
    if (env.isBottomState) return env;
    return env.set(target, this.resolve(env, operand).abs());
  }

  assignCast(
    env: FloatErrorEnv,
    target: string,
    operand: string | number | FloatErrorValue,
    targetPrecision: FloatPrecision,
  ): FloatErrorEnv {
    if (env.isBottomState) return env;
    return env.set(target, this.resolve(env, operand).castTo(targetPrecision));
  }
}
