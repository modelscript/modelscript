// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/zener — Physical Unit Parser & Built-In Offline `@stdlib` Shim.
 */

import type { ZenerPhysicalValue } from "./types.js";

const SI_PREFIX: Record<string, number> = {
  f: 1e-15,
  p: 1e-12,
  n: 1e-9,
  u: 1e-6,
  µ: 1e-6,
  m: 1e-3,
  k: 1e3,
  K: 1e3,
  M: 1e6,
  G: 1e9,
  T: 1e12,
};

const KNOWN_UNITS = ["ohm", "ohms", "Ω", "V", "A", "W", "F", "H", "Hz", "s", "degC", "C", "%"];

function parseScalarUnit(raw: string): { value: number; unit: string } | null {
  const s = raw.trim();
  const m = /^(-?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?)\s*([A-Za-zΩµ%]*)$/.exec(s);
  if (!m) return null;
  const num = Number.parseFloat(m[1]!);
  if (!Number.isFinite(num)) return null;
  const unitToken = m[2] ?? "";
  if (!unitToken) return { value: num, unit: "" };

  for (const u of KNOWN_UNITS) {
    if (unitToken === u) {
      return { value: num, unit: u === "ohms" || u === "Ω" ? "ohm" : u };
    }
  }

  const prefix = unitToken.charAt(0);
  const rest = unitToken.slice(1);
  const scale = SI_PREFIX[prefix];
  if (scale !== undefined) {
    for (const u of KNOWN_UNITS) {
      if (rest === u || rest === "") {
        return { value: num * scale, unit: rest === "ohms" || rest === "Ω" ? "ohm" : rest };
      }
    }
  }
  return { value: num, unit: unitToken };
}

/**
 * Parses a Zener component value or Starlark unit object (e.g. `"10k"`, `"10kohm +/- 1%"`,
 * `"100nF"`, `"3.3V"`, `4700`).
 */
export function parseZenerPhysicalValue(raw: string | number): ZenerPhysicalValue | null {
  if (typeof raw === "number") {
    if (!Number.isFinite(raw)) return null;
    return { raw: String(raw), nominal: raw, unit: "" };
  }

  const s = raw.trim();
  if (!s) return null;

  // Tolerance form: "10kohm +/- 1%" or "10k ± 5%"
  const tolMatch = /^(.+?)\s*(?:\+\/-|±)\s*(\d+(?:\.\d+)?)\s*%$/.exec(s);
  if (tolMatch) {
    const base = parseScalarUnit(tolMatch[1]!);
    const tolPct = Number.parseFloat(tolMatch[2]!);
    if (!base || !Number.isFinite(tolPct)) return null;
    const delta = Math.abs(base.value) * (tolPct / 100);
    return {
      raw: s,
      nominal: base.value,
      unit: base.unit,
      tolerancePct: tolPct,
      min: base.value - delta,
      max: base.value + delta,
    };
  }

  // Range form: "3.0V to 3.6V"
  const rangeMatch = /^(.+?)\s+to\s+(.+)$/i.exec(s);
  if (rangeMatch) {
    const lo = parseScalarUnit(rangeMatch[1]!);
    const hi = parseScalarUnit(rangeMatch[2]!);
    if (!lo || !hi) return null;
    const min = Math.min(lo.value, hi.value);
    const max = Math.max(lo.value, hi.value);
    return {
      raw: s,
      nominal: (min + max) / 2,
      unit: lo.unit || hi.unit,
      min,
      max,
    };
  }

  const single = parseScalarUnit(s);
  if (!single) return null;
  return { raw: s, nominal: single.value, unit: single.unit };
}

export interface ZenerUnitFactory {
  readonly __zenerKind: "unit";
  readonly unit: string;
  readonly multiplier: number;
  (val: number): ZenerPhysicalValue;
}

function makeUnitFactory(unit: string, multiplier: number, suffix: string): ZenerUnitFactory {
  const fn = ((val: number): ZenerPhysicalValue => ({
    raw: `${val}${suffix}`,
    nominal: val * multiplier,
    unit,
  })) as ZenerUnitFactory;
  Object.defineProperty(fn, "__zenerKind", { value: "unit" });
  Object.defineProperty(fn, "unit", { value: unit });
  Object.defineProperty(fn, "multiplier", { value: multiplier });
  return fn;
}

export const ZENER_STDLIB_UNITS: Record<string, ZenerUnitFactory> = {
  Ohm: makeUnitFactory("ohm", 1, "ohm"),
  kOhm: makeUnitFactory("ohm", 1e3, "kohm"),
  MOhm: makeUnitFactory("ohm", 1e6, "Mohm"),
  pF: makeUnitFactory("F", 1e-12, "pF"),
  nF: makeUnitFactory("F", 1e-9, "nF"),
  uF: makeUnitFactory("F", 1e-6, "uF"),
  nH: makeUnitFactory("H", 1e-9, "nH"),
  uH: makeUnitFactory("H", 1e-6, "uH"),
  mH: makeUnitFactory("H", 1e-3, "mH"),
  V: makeUnitFactory("V", 1, "V"),
  mV: makeUnitFactory("V", 1e-3, "mV"),
  A: makeUnitFactory("A", 1, "A"),
  mA: makeUnitFactory("A", 1e-3, "mA"),
  Hz: makeUnitFactory("Hz", 1, "Hz"),
  kHz: makeUnitFactory("Hz", 1e3, "kHz"),
  MHz: makeUnitFactory("Hz", 1e6, "MHz"),
};

/** Infer default footprint when not explicitly passed to a Zener generic component. */
export function inferDefaultZenerFootprint(kind: string, pinCount: number): string {
  const k = kind.toLowerCase();
  if (k === "resistor" || k === "capacitor" || k === "led") return "0603";
  if (k === "inductor" || k === "diode") return "0805";
  if (k === "crystal") return "0805";
  if (pinCount <= 2) return "0603";
  if (pinCount === 3) return "SOT-23";
  if (pinCount <= 8) return "SOIC-8";
  if (pinCount <= 16) return "SOIC-16";
  return `QFN-${Math.max(24, pinCount)}`;
}
