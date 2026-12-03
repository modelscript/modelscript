// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @fileoverview Exact Rational, Unit-Tagged Quantity, and Three-Valued SysML v2 Value Model.
 *
 * Implements KerML / SysML v2 exact arithmetic (`BigInt` + `Rational`) with explicit
 * approximate-double tainting for transcendentals, SI-coherent unit rescaling,
 * sequence/instance values, and provenance-carrying `undecided` values.
 */

import { Rational, type RationalFormatMode } from "@modelscript/runtime";
import {
  addDimensions,
  areDimensionsEqual,
  formatDimension,
  isDimensionless,
  multiplyDimension,
  subtractDimensions,
  type DimensionVector,
} from "./dimensions.js";

export type UndecidedReason =
  | "unbound_feature"
  | "implicit_open_multiplicity"
  | "non_scalar_collection"
  | "over_approximated"
  | "dimension_mismatch"
  | "unsupported_construct"
  | "open_world_classification"
  | "division_by_zero"
  | "other";

export type SysML2Value =
  | { kind: "boolean"; value: boolean }
  | { kind: "integer"; value: bigint }
  | { kind: "rational"; value: Rational }
  | { kind: "approx"; value: number }
  | { kind: "string"; value: string }
  | { kind: "enum"; typeName: string; literal: string }
  | {
      kind: "quantity";
      magnitude: Rational | number;
      dimension: DimensionVector;
      scale: Rational;
      unitDisplay: string;
    }
  | { kind: "sequence"; items: readonly SysML2Value[] }
  | { kind: "instance"; typeName: string; fields: ReadonlyMap<string, SysML2Value> }
  | { kind: "undecided"; reason: UndecidedReason; message: string; symbol?: string | undefined };

export interface NumberFormatOptions {
  style: RationalFormatMode;
  digits?: number | undefined;
}

export function makeUndecided(
  reason: UndecidedReason,
  message: string,
  symbol?: string,
): Extract<SysML2Value, { kind: "undecided" }> {
  return { kind: "undecided", reason, message, ...(symbol ? { symbol } : {}) };
}

export function fromNumberLiteralText(raw: string): SysML2Value {
  const s = raw.trim().replaceAll("_", "");
  if (/^[+-]?\d+$/.test(s)) {
    return { kind: "integer", value: BigInt(s) };
  }
  try {
    const r = Rational.fromDecimalString(s);
    if (r.isInteger()) {
      return { kind: "integer", value: r.num };
    }
    return { kind: "rational", value: r };
  } catch {
    const n = Number(s);
    return { kind: "approx", value: n };
  }
}

export function fromJsNumber(n: number): SysML2Value {
  if (!Number.isFinite(n)) {
    return { kind: "approx", value: n };
  }
  if (Number.isInteger(n) && Math.abs(n) <= Number.MAX_SAFE_INTEGER) {
    return { kind: "integer", value: BigInt(n) };
  }
  return { kind: "rational", value: Rational.fromNumber(n) };
}

export function normalizeNumericScalar(r: Rational): SysML2Value {
  return r.isInteger() ? { kind: "integer", value: r.num } : { kind: "rational", value: r };
}

export function toRational(v: SysML2Value): Rational | null {
  if (v.kind === "integer") return new Rational(v.value, 1n, true);
  if (v.kind === "rational") return v.value;
  return null;
}

export function toJsNumber(v: SysML2Value): number | null {
  if (v.kind === "integer") return Number(v.value);
  if (v.kind === "rational") return v.value.toNumber();
  if (v.kind === "approx") return v.value;
  if (v.kind === "quantity") {
    return typeof v.magnitude === "number" ? v.magnitude : v.magnitude.toNumber();
  }
  return null;
}

export function isNumericValue(v: SysML2Value): boolean {
  return v.kind === "integer" || v.kind === "rational" || v.kind === "approx";
}

export function isScalarValue(v: SysML2Value): boolean {
  return v.kind !== "sequence" && v.kind !== "undecided";
}

function formatMagnitude(mag: Rational | number, fmt: NumberFormatOptions): string {
  if (typeof mag === "number") {
    if (!Number.isFinite(mag)) return String(mag);
    const digits = fmt.digits ?? 12;
    return fmt.style === "approx" ? `≈${Number(mag.toPrecision(digits))}` : String(mag);
  }
  return mag.format(fmt.style, fmt.digits ?? 12);
}

export function formatSysML2Value(v: SysML2Value, fmt: NumberFormatOptions = { style: "exact" }): string {
  switch (v.kind) {
    case "boolean":
      return v.value ? "true" : "false";
    case "integer":
      return v.value.toString();
    case "rational":
      return v.value.format(fmt.style, fmt.digits ?? 12);
    case "approx":
      return formatMagnitude(v.value, fmt);
    case "string":
      return JSON.stringify(v.value);
    case "enum":
      return v.typeName ? `${v.typeName}::${v.literal}` : v.literal;
    case "quantity":
      return `${formatMagnitude(v.magnitude, fmt)} [${v.unitDisplay}]`;
    case "sequence":
      if (v.items.length === 0) return "null";
      if (v.items.length === 1) return formatSysML2Value(v.items[0]!, fmt);
      return `(${v.items.map((item) => formatSysML2Value(item, fmt)).join(", ")})`;
    case "instance": {
      const fields = Array.from(v.fields.entries())
        .map(([k, fv]) => `${k} = ${formatSysML2Value(fv, fmt)}`)
        .join(", ");
      return `new ${v.typeName}(${fields})`;
    }
    case "undecided":
      return `<undecided: ${v.message}>`;
  }
}

/** Projects a `SysML2Value` to a legacy scalar for backwards compatibility with older APIs. */
export function projectToLegacyScalar(v: SysML2Value): number | boolean | string {
  switch (v.kind) {
    case "boolean":
      return v.value;
    case "integer":
      return Number(v.value);
    case "rational":
      return v.value.toNumber();
    case "approx":
      return v.value;
    case "string":
      return v.value;
    case "enum":
      return v.literal;
    case "quantity": {
      const mag = typeof v.magnitude === "number" ? v.magnitude : v.magnitude.toNumber();
      return mag * v.scale.toNumber();
    }
    case "sequence":
      if (v.items.length === 1) return projectToLegacyScalar(v.items[0]!);
      return Number.NaN;
    case "instance":
      return v.typeName;
    case "undecided":
      return Number.NaN;
  }
}

export function unwrapSingletonSequence(v: SysML2Value): SysML2Value {
  if (v.kind === "sequence" && v.items.length === 1) {
    return v.items[0]!;
  }
  return v;
}

function makeSiDisplay(dim: DimensionVector): string {
  const parts: string[] = [];
  const labels = ["m", "kg", "s", "A", "K", "mol", "cd"];
  for (let i = 0; i < 7; i++) {
    const exp = dim[i]!;
    if (exp === 0) continue;
    parts.push(exp === 1 ? labels[i]! : `${labels[i]}^${exp}`);
  }
  return parts.length > 0 ? parts.join("*") : "1";
}

function addMagnitudes(a: Rational | number, b: Rational | number): Rational | number {
  if (typeof a === "number" || typeof b === "number") {
    return (typeof a === "number" ? a : a.toNumber()) + (typeof b === "number" ? b : b.toNumber());
  }
  return a.add(b);
}

function subMagnitudes(a: Rational | number, b: Rational | number): Rational | number {
  if (typeof a === "number" || typeof b === "number") {
    return (typeof a === "number" ? a : a.toNumber()) - (typeof b === "number" ? b : b.toNumber());
  }
  return a.sub(b);
}

function mulMagnitudes(a: Rational | number, b: Rational | number): Rational | number {
  if (typeof a === "number" || typeof b === "number") {
    return (typeof a === "number" ? a : a.toNumber()) * (typeof b === "number" ? b : b.toNumber());
  }
  return a.mul(b);
}

function divMagnitudes(a: Rational | number, b: Rational | number): Rational | number | null {
  if (typeof a === "number" || typeof b === "number") {
    const bn = typeof b === "number" ? b : b.toNumber();
    if (bn === 0) return null;
    return (typeof a === "number" ? a : a.toNumber()) / bn;
  }
  if (b.isZero()) return null;
  return a.div(b);
}

function cmpMagnitudes(a: Rational | number, b: Rational | number): number {
  if (typeof a === "number" || typeof b === "number") {
    const an = typeof a === "number" ? a : a.toNumber();
    const bn = typeof b === "number" ? b : b.toNumber();
    if (an < bn) return -1;
    if (an > bn) return 1;
    return 0;
  }
  return a.cmp(b);
}

/** Converts quantity `q` into the target scale (preserving dimension). */
export function rescaleQuantityMagnitude(
  q: Extract<SysML2Value, { kind: "quantity" }>,
  targetScale: Rational,
): Rational | number {
  if (q.scale.equals(targetScale)) return q.magnitude;
  const ratio = q.scale.div(targetScale);
  return mulMagnitudes(q.magnitude, ratio);
}

export function negSysML2Value(vIn: SysML2Value): SysML2Value {
  const v = unwrapSingletonSequence(vIn);
  if (v.kind === "undecided") return v;
  if (v.kind === "integer") return { kind: "integer", value: -v.value };
  if (v.kind === "rational") return { kind: "rational", value: v.value.neg() };
  if (v.kind === "approx") return { kind: "approx", value: -v.value };
  if (v.kind === "quantity") {
    return {
      ...v,
      magnitude: typeof v.magnitude === "number" ? -v.magnitude : v.magnitude.neg(),
    };
  }
  return makeUndecided("unsupported_construct", `Cannot negate value of kind '${v.kind}'`);
}

export function addSysML2Values(aIn: SysML2Value, bIn: SysML2Value): SysML2Value {
  const a = unwrapSingletonSequence(aIn);
  const b = unwrapSingletonSequence(bIn);
  if (a.kind === "undecided") return a;
  if (b.kind === "undecided") return b;
  if (a.kind === "string" || b.kind === "string") {
    return {
      kind: "string",
      value: `${a.kind === "string" ? a.value : formatSysML2Value(a)}${b.kind === "string" ? b.value : formatSysML2Value(b)}`,
    };
  }
  if (a.kind === "quantity" && b.kind === "quantity") {
    if (!areDimensionsEqual(a.dimension, b.dimension)) {
      return makeUndecided(
        "dimension_mismatch",
        `Cannot add incompatible dimensions ${formatDimension(a.dimension)} and ${formatDimension(b.dimension)}`,
      );
    }
    const bInA = rescaleQuantityMagnitude(b, a.scale);
    return {
      kind: "quantity",
      magnitude: addMagnitudes(a.magnitude, bInA),
      dimension: a.dimension,
      scale: a.scale,
      unitDisplay: a.unitDisplay,
    };
  }
  if (a.kind === "quantity" || b.kind === "quantity") {
    return makeUndecided("dimension_mismatch", "Cannot add a quantity and a dimensionless scalar");
  }
  const ar = toRational(a);
  const br = toRational(b);
  if (ar && br) return normalizeNumericScalar(ar.add(br));
  const an = toJsNumber(a);
  const bn = toJsNumber(b);
  if (an !== null && bn !== null) return { kind: "approx", value: an + bn };
  return makeUndecided("unsupported_construct", `Cannot add '${a.kind}' and '${b.kind}'`);
}

export function subSysML2Values(aIn: SysML2Value, bIn: SysML2Value): SysML2Value {
  const a = unwrapSingletonSequence(aIn);
  const b = unwrapSingletonSequence(bIn);
  if (a.kind === "undecided") return a;
  if (b.kind === "undecided") return b;
  if (a.kind === "quantity" && b.kind === "quantity") {
    if (!areDimensionsEqual(a.dimension, b.dimension)) {
      return makeUndecided(
        "dimension_mismatch",
        `Cannot subtract incompatible dimensions ${formatDimension(a.dimension)} and ${formatDimension(b.dimension)}`,
      );
    }
    const bInA = rescaleQuantityMagnitude(b, a.scale);
    return {
      kind: "quantity",
      magnitude: subMagnitudes(a.magnitude, bInA),
      dimension: a.dimension,
      scale: a.scale,
      unitDisplay: a.unitDisplay,
    };
  }
  if (a.kind === "quantity" || b.kind === "quantity") {
    return makeUndecided("dimension_mismatch", "Cannot subtract a quantity and a dimensionless scalar");
  }
  const ar = toRational(a);
  const br = toRational(b);
  if (ar && br) return normalizeNumericScalar(ar.sub(br));
  const an = toJsNumber(a);
  const bn = toJsNumber(b);
  if (an !== null && bn !== null) return { kind: "approx", value: an - bn };
  return makeUndecided("unsupported_construct", `Cannot subtract '${a.kind}' and '${b.kind}'`);
}

export function mulSysML2Values(aIn: SysML2Value, bIn: SysML2Value): SysML2Value {
  const a = unwrapSingletonSequence(aIn);
  const b = unwrapSingletonSequence(bIn);
  if (a.kind === "undecided") return a;
  if (b.kind === "undecided") return b;

  if (a.kind === "quantity" && b.kind === "quantity") {
    const dim = addDimensions(a.dimension, b.dimension);
    const siMag = mulMagnitudes(mulMagnitudes(a.magnitude, a.scale), mulMagnitudes(b.magnitude, b.scale));
    if (isDimensionless(dim)) {
      return typeof siMag === "number" ? { kind: "approx", value: siMag } : normalizeNumericScalar(siMag);
    }
    // Keep unit display when multiplying by same or composite unit if scale stays clean
    const combinedScale = a.scale.mul(b.scale);
    const sameUnit = a.unitDisplay === b.unitDisplay;
    if (sameUnit) {
      return {
        kind: "quantity",
        magnitude: mulMagnitudes(a.magnitude, b.magnitude),
        dimension: dim,
        scale: combinedScale,
        unitDisplay: `${a.unitDisplay}^2`,
      };
    }
    return {
      kind: "quantity",
      magnitude: siMag,
      dimension: dim,
      scale: Rational.ONE,
      unitDisplay: makeSiDisplay(dim),
    };
  }
  if (a.kind === "quantity" && isNumericValue(b)) {
    const bVal = toRational(b) ?? toJsNumber(b)!;
    return {
      ...a,
      magnitude: mulMagnitudes(a.magnitude, bVal),
    };
  }
  if (b.kind === "quantity" && isNumericValue(a)) {
    const aVal = toRational(a) ?? toJsNumber(a)!;
    return {
      ...b,
      magnitude: mulMagnitudes(aVal, b.magnitude),
    };
  }
  const ar = toRational(a);
  const br = toRational(b);
  if (ar && br) return normalizeNumericScalar(ar.mul(br));
  const an = toJsNumber(a);
  const bn = toJsNumber(b);
  if (an !== null && bn !== null) return { kind: "approx", value: an * bn };
  return makeUndecided("unsupported_construct", `Cannot multiply '${a.kind}' and '${b.kind}'`);
}

export function divSysML2Values(aIn: SysML2Value, bIn: SysML2Value): SysML2Value {
  const a = unwrapSingletonSequence(aIn);
  const b = unwrapSingletonSequence(bIn);
  if (a.kind === "undecided") return a;
  if (b.kind === "undecided") return b;

  if (a.kind === "quantity" && b.kind === "quantity") {
    const aSi = mulMagnitudes(a.magnitude, a.scale);
    const bSi = mulMagnitudes(b.magnitude, b.scale);
    const ratio = divMagnitudes(aSi, bSi);
    if (ratio === null) return makeUndecided("division_by_zero", "Division by zero");
    const dim = subtractDimensions(a.dimension, b.dimension);
    if (isDimensionless(dim)) {
      return typeof ratio === "number" ? { kind: "approx", value: ratio } : normalizeNumericScalar(ratio);
    }
    return {
      kind: "quantity",
      magnitude: ratio,
      dimension: dim,
      scale: Rational.ONE,
      unitDisplay: makeSiDisplay(dim),
    };
  }
  if (a.kind === "quantity" && isNumericValue(b)) {
    const bVal = toRational(b) ?? toJsNumber(b)!;
    const qMag = divMagnitudes(a.magnitude, bVal);
    if (qMag === null) return makeUndecided("division_by_zero", "Division by zero");
    return { ...a, magnitude: qMag };
  }
  if (isNumericValue(a) && b.kind === "quantity") {
    const aVal = toRational(a) ?? toJsNumber(a)!;
    const bSi = mulMagnitudes(b.magnitude, b.scale);
    const qMag = divMagnitudes(aVal, bSi);
    if (qMag === null) return makeUndecided("division_by_zero", "Division by zero");
    const dim = multiplyDimension(b.dimension, -1);
    return {
      kind: "quantity",
      magnitude: qMag,
      dimension: dim,
      scale: Rational.ONE,
      unitDisplay: makeSiDisplay(dim),
    };
  }
  const ar = toRational(a);
  const br = toRational(b);
  if (ar && br) {
    if (br.isZero()) return makeUndecided("division_by_zero", "Division by zero");
    return normalizeNumericScalar(ar.div(br));
  }
  const an = toJsNumber(a);
  const bn = toJsNumber(b);
  if (an !== null && bn !== null) {
    if (bn === 0) return makeUndecided("division_by_zero", "Division by zero");
    return { kind: "approx", value: an / bn };
  }
  return makeUndecided("unsupported_construct", `Cannot divide '${a.kind}' and '${b.kind}'`);
}

export function modSysML2Values(aIn: SysML2Value, bIn: SysML2Value): SysML2Value {
  const a = unwrapSingletonSequence(aIn);
  const b = unwrapSingletonSequence(bIn);
  if (a.kind === "undecided") return a;
  if (b.kind === "undecided") return b;
  if (a.kind === "integer" && b.kind === "integer") {
    if (b.value === 0n) return makeUndecided("division_by_zero", "Modulo by zero");
    return { kind: "integer", value: a.value % b.value };
  }
  const an = toJsNumber(a);
  const bn = toJsNumber(b);
  if (an !== null && bn !== null && a.kind !== "quantity" && b.kind !== "quantity") {
    if (bn === 0) return makeUndecided("division_by_zero", "Modulo by zero");
    return { kind: "approx", value: an % bn };
  }
  return makeUndecided("unsupported_construct", "Modulo is only supported on dimensionless numbers");
}

export function powSysML2Values(aIn: SysML2Value, bIn: SysML2Value): SysML2Value {
  const a = unwrapSingletonSequence(aIn);
  const b = unwrapSingletonSequence(bIn);
  if (a.kind === "undecided") return a;
  if (b.kind === "undecided") return b;

  if (a.kind === "quantity") {
    if (b.kind !== "integer") {
      return makeUndecided("unsupported_construct", "Quantity exponent must be an integer");
    }
    const exp = Number(b.value);
    const dim = multiplyDimension(a.dimension, exp);
    const newScale = a.scale.pow(exp);
    const newMag = typeof a.magnitude === "number" ? Math.pow(a.magnitude, exp) : a.magnitude.pow(exp);
    if (isDimensionless(dim)) {
      return typeof newMag === "number" ? { kind: "approx", value: newMag } : normalizeNumericScalar(newMag);
    }
    return {
      kind: "quantity",
      magnitude: newMag,
      dimension: dim,
      scale: newScale,
      unitDisplay: exp === 1 ? a.unitDisplay : `${a.unitDisplay}^${exp}`,
    };
  }

  const ar = toRational(a);
  if (ar && b.kind === "integer" && Math.abs(Number(b.value)) <= 1024) {
    const exp = Number(b.value);
    if (ar.isZero() && exp < 0) return makeUndecided("division_by_zero", "Zero raised to negative power");
    return normalizeNumericScalar(ar.pow(exp));
  }

  const an = toJsNumber(a);
  const bn = toJsNumber(b);
  if (an !== null && bn !== null) {
    return { kind: "approx", value: Math.pow(an, bn) };
  }
  return makeUndecided("unsupported_construct", `Cannot exponentiate '${a.kind}' and '${b.kind}'`);
}

export interface ComparisonOutcome {
  verdict: "satisfied" | "violated" | "undecided";
  margin: number;
  reason?: string | undefined;
}

export function compareSysML2Values(
  op: "<=" | ">=" | "<" | ">" | "==" | "!=",
  aIn: SysML2Value,
  bIn: SysML2Value,
): ComparisonOutcome {
  const a = unwrapSingletonSequence(aIn);
  const b = unwrapSingletonSequence(bIn);
  if (a.kind === "undecided") {
    return { verdict: "undecided", margin: 0, reason: a.message };
  }
  if (b.kind === "undecided") {
    return { verdict: "undecided", margin: 0, reason: b.message };
  }

  // Quantities: must share dimension, rescale b into a's unit
  if (a.kind === "quantity" || b.kind === "quantity") {
    if (a.kind !== "quantity" || b.kind !== "quantity") {
      return {
        verdict: "undecided",
        margin: 0,
        reason: "Cannot compare a quantity with a dimensionless value",
      };
    }
    if (!areDimensionsEqual(a.dimension, b.dimension)) {
      return {
        verdict: "undecided",
        margin: 0,
        reason: `Incompatible dimensions in comparison: ${formatDimension(a.dimension)} vs ${formatDimension(b.dimension)}`,
      };
    }
    const bInA = rescaleQuantityMagnitude(b, a.scale);
    const cmp = cmpMagnitudes(a.magnitude, bInA);
    const am = typeof a.magnitude === "number" ? a.magnitude : a.magnitude.toNumber();
    const bm = typeof bInA === "number" ? bInA : bInA.toNumber();
    const approx = typeof a.magnitude === "number" || typeof bInA === "number";
    return evalNumericCmp(op, cmp, am, bm, approx);
  }

  // Exact numeric or approximate numeric
  const ar = toRational(a);
  const br = toRational(b);
  if (ar && br) {
    const cmp = ar.cmp(br);
    return evalNumericCmp(op, cmp, ar.toNumber(), br.toNumber(), false);
  }

  if (isNumericValue(a) && isNumericValue(b)) {
    const an = toJsNumber(a)!;
    const bn = toJsNumber(b)!;
    const cmp = an < bn ? -1 : an > bn ? 1 : 0;
    return evalNumericCmp(op, cmp, an, bn, true);
  }

  if (op === "==" || op === "!=") {
    const eq = areValuesStructurallyEqual(a, b);
    if (eq === null) {
      return { verdict: "undecided", margin: 0, reason: "Comparison contains undecided subvalue" };
    }
    const sat = op === "==" ? eq : !eq;
    return { verdict: sat ? "satisfied" : "violated", margin: sat ? 1 : -1 };
  }

  return {
    verdict: "undecided",
    margin: 0,
    reason: `Ordering operator '${op}' is not defined on '${a.kind}' and '${b.kind}'`,
  };
}

function evalNumericCmp(
  op: "<=" | ">=" | "<" | ">" | "==" | "!=",
  cmp: number,
  an: number,
  bn: number,
  isApprox: boolean,
): ComparisonOutcome {
  const eps = isApprox ? 1e-9 : 0;
  let sat = false;
  let margin = 0;
  switch (op) {
    case "<=":
      margin = bn - an;
      sat = isApprox ? an <= bn + eps : cmp <= 0;
      break;
    case "<":
      margin = bn - an;
      sat = isApprox ? an < bn : cmp < 0;
      break;
    case ">=":
      margin = an - bn;
      sat = isApprox ? an >= bn - eps : cmp >= 0;
      break;
    case ">":
      margin = an - bn;
      sat = isApprox ? an > bn : cmp > 0;
      break;
    case "==":
      margin = -Math.abs(an - bn);
      sat = isApprox ? Math.abs(an - bn) <= eps : cmp === 0;
      break;
    case "!=":
      margin = Math.abs(an - bn);
      sat = isApprox ? Math.abs(an - bn) > eps : cmp !== 0;
      break;
  }
  return { verdict: sat ? "satisfied" : "violated", margin };
}

export function areValuesStructurallyEqual(a: SysML2Value, b: SysML2Value): boolean | null {
  if (a.kind === "undecided" || b.kind === "undecided") return null;
  if (a.kind === "boolean" && b.kind === "boolean") return a.value === b.value;
  if (a.kind === "string" && b.kind === "string") return a.value === b.value;
  if (a.kind === "enum" && b.kind === "enum") {
    return a.literal === b.literal && (!a.typeName || !b.typeName || a.typeName === b.typeName);
  }
  const ar = toRational(a);
  const br = toRational(b);
  if (ar && br) return ar.equals(br);
  if (isNumericValue(a) && isNumericValue(b)) {
    return Math.abs((toJsNumber(a) ?? 0) - (toJsNumber(b) ?? 0)) <= 1e-9;
  }
  if (a.kind === "quantity" && b.kind === "quantity") {
    if (!areDimensionsEqual(a.dimension, b.dimension)) return false;
    const bInA = rescaleQuantityMagnitude(b, a.scale);
    return cmpMagnitudes(a.magnitude, bInA) === 0;
  }
  if (a.kind === "sequence" && b.kind === "sequence") {
    if (a.items.length !== b.items.length) return false;
    for (let i = 0; i < a.items.length; i++) {
      const eq = areValuesStructurallyEqual(a.items[i]!, b.items[i]!);
      if (eq !== true) return eq;
    }
    return true;
  }
  if (a.kind === "instance" && b.kind === "instance") {
    if (a.typeName !== b.typeName || a.fields.size !== b.fields.size) return false;
    for (const [k, v] of a.fields) {
      const bv = b.fields.get(k);
      if (!bv) return false;
      const eq = areValuesStructurallyEqual(v, bv);
      if (eq !== true) return eq;
    }
    return true;
  }
  return false;
}
