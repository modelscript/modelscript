// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Physical dimensions calculus and QUDV static typing for SysML v2 / KerML.
 * Adheres to the 7 SI base quantities:
 * [L: Length, M: Mass, T: Time, I: Current, Theta: Temperature, N: Amount, J: Intensity]
 */

import { type QueryDB, Rational, type SymbolEntry } from "@modelscript/runtime";
import {
  collectCstLeaves,
  isSysmlIdentLeaf,
  parseSignedNumberFromLeaves,
  parseSysmlSource,
  readDottedChainFromLeaves,
  stripLeadingChars,
  stripSurroundingQuotes,
} from "./cst-utils.js";
import { findCstDescendants, findFirstDescendant, type SysmlCstNode } from "./flattener/cst-lowerer.js";

export type DimensionVector = readonly [
  L: number, // Length [m]
  M: number, // Mass [kg]
  T: number, // Time [s]
  I: number, // Electric Current [A]
  Theta: number, // Thermodynamic Temperature [K]
  N: number, // Amount of Substance [mol]
  J: number, // Luminous Intensity [cd]
];

export const DIMENSIONLESS: DimensionVector = [0, 0, 0, 0, 0, 0, 0] as const;

// --- SI Base Quantities ---
export const LENGTH: DimensionVector = [1, 0, 0, 0, 0, 0, 0] as const;
export const MASS: DimensionVector = [0, 1, 0, 0, 0, 0, 0] as const;
export const TIME: DimensionVector = [0, 0, 1, 0, 0, 0, 0] as const;
export const CURRENT: DimensionVector = [0, 0, 0, 1, 0, 0, 0] as const;
export const TEMPERATURE: DimensionVector = [0, 0, 0, 0, 1, 0, 0] as const;
export const AMOUNT: DimensionVector = [0, 0, 0, 0, 0, 1, 0] as const;
export const LUMINOUS_INTENSITY: DimensionVector = [0, 0, 0, 0, 0, 0, 1] as const;

// --- SI Derived Quantities ---
export const AREA: DimensionVector = [2, 0, 0, 0, 0, 0, 0] as const;
export const VOLUME: DimensionVector = [3, 0, 0, 0, 0, 0, 0] as const;
export const VELOCITY: DimensionVector = [1, 0, -1, 0, 0, 0, 0] as const;
export const ACCELERATION: DimensionVector = [1, 0, -2, 0, 0, 0, 0] as const;
export const FORCE: DimensionVector = [1, 1, -2, 0, 0, 0, 0] as const;
export const PRESSURE: DimensionVector = [-1, 1, -2, 0, 0, 0, 0] as const;
export const ENERGY: DimensionVector = [2, 1, -2, 0, 0, 0, 0] as const;
export const POWER: DimensionVector = [2, 1, -3, 0, 0, 0, 0] as const;
export const VOLTAGE: DimensionVector = [2, 1, -3, -1, 0, 0, 0] as const;
export const ELECTRIC_RESISTANCE: DimensionVector = [2, 1, -3, -2, 0, 0, 0] as const;
export const FREQUENCY: DimensionVector = [0, 0, -1, 0, 0, 0, 0] as const;
export const ELECTRIC_CHARGE: DimensionVector = [0, 0, 1, 1, 0, 0, 0] as const;
export const CAPACITANCE: DimensionVector = [-2, -1, 4, 2, 0, 0, 0] as const;
export const ELECTRIC_CONDUCTANCE: DimensionVector = [-2, -1, 3, 2, 0, 0, 0] as const;
export const MAGNETIC_FLUX: DimensionVector = [2, 1, -2, -1, 0, 0, 0] as const;
export const MAGNETIC_FLUX_DENSITY: DimensionVector = [0, 1, -2, -1, 0, 0, 0] as const;
export const INDUCTANCE: DimensionVector = [2, 1, -2, -2, 0, 0, 0] as const;
export const ILLUMINANCE: DimensionVector = [-2, 0, 0, 0, 0, 0, 1] as const;
export const ABSORBED_DOSE: DimensionVector = [2, 0, -2, 0, 0, 0, 0] as const;
export const CATALYTIC_ACTIVITY: DimensionVector = [0, 0, -1, 0, 0, 1, 0] as const;

/** Canonical mapping from KerML standard library quantity and unit names to dimensions. */
export const KNOWN_DIMENSIONS: Record<string, DimensionVector> = {
  // ScalarValues
  Real: DIMENSIONLESS,
  Integer: DIMENSIONLESS,
  Natural: DIMENSIONLESS,
  Positive: DIMENSIONLESS,
  Boolean: DIMENSIONLESS,
  String: DIMENSIONLESS,

  // ISQ Base
  Length: LENGTH,
  Mass: MASS,
  Time: TIME,
  TimeInstant: TIME,
  Duration: TIME,
  TimeOf: TIME,
  DurationOf: TIME,
  ElectricCurrent: CURRENT,
  ThermodynamicTemperature: TEMPERATURE,
  Temperature: TEMPERATURE,
  AmountOfSubstance: AMOUNT,
  LuminousIntensity: LUMINOUS_INTENSITY,

  // ISQ Derived
  Area: AREA,
  Volume: VOLUME,
  Velocity: VELOCITY,
  Speed: VELOCITY,
  Acceleration: ACCELERATION,
  Force: FORCE,
  Pressure: PRESSURE,
  Energy: ENERGY,
  Power: POWER,
  Voltage: VOLTAGE,
  ElectricPotential: VOLTAGE,
  ElectricPotentialDifference: VOLTAGE,
  ElectricResistance: ELECTRIC_RESISTANCE,
  Resistance: ELECTRIC_RESISTANCE,
  Frequency: FREQUENCY,
  ElectricCharge: ELECTRIC_CHARGE,
  Capacitance: CAPACITANCE,
  ElectricConductance: ELECTRIC_CONDUCTANCE,
  Conductance: ELECTRIC_CONDUCTANCE,
  MagneticFlux: MAGNETIC_FLUX,
  MagneticFluxDensity: MAGNETIC_FLUX_DENSITY,
  Inductance: INDUCTANCE,
  LuminousFlux: LUMINOUS_INTENSITY,
  Illuminance: ILLUMINANCE,
  AbsorbedDose: ABSORBED_DOSE,
  DoseEquivalent: ABSORBED_DOSE,
  CatalyticActivity: CATALYTIC_ACTIVITY,

  // SIBaseUnits & SIDerivedUnits full names
  Metre: LENGTH,
  Meter: LENGTH,
  Kilogram: MASS,
  Second: TIME,
  Ampere: CURRENT,
  Kelvin: TEMPERATURE,
  Mole: AMOUNT,
  Candela: LUMINOUS_INTENSITY,

  Newton: FORCE,
  Pascal: PRESSURE,
  Joule: ENERGY,
  Watt: POWER,
  Volt: VOLTAGE,
  Ohm: ELECTRIC_RESISTANCE,
  Hertz: FREQUENCY,
  Coulomb: ELECTRIC_CHARGE,
  Farad: CAPACITANCE,
  Siemens: ELECTRIC_CONDUCTANCE,
  Weber: MAGNETIC_FLUX,
  Tesla: MAGNETIC_FLUX_DENSITY,
  Henry: INDUCTANCE,
  Lumen: LUMINOUS_INTENSITY,
  Lux: ILLUMINANCE,
  Becquerel: FREQUENCY,
  Gray: ABSORBED_DOSE,
  Sievert: ABSORBED_DOSE,
  Katal: CATALYTIC_ACTIVITY,

  // SIBaseUnits symbols
  m: LENGTH,
  kg: MASS,
  s: TIME,
  A: CURRENT,
  K: TEMPERATURE,
  mol: AMOUNT,
  cd: LUMINOUS_INTENSITY,
  g: MASS,

  // SIDerivedUnits symbols
  N: FORCE,
  Pa: PRESSURE,
  J: ENERGY,
  W: POWER,
  V: VOLTAGE,
  Ω: ELECTRIC_RESISTANCE,
  Hz: FREQUENCY,
  C: ELECTRIC_CHARGE,
  F: CAPACITANCE,
  S: ELECTRIC_CONDUCTANCE,
  Wb: MAGNETIC_FLUX,
  T: MAGNETIC_FLUX_DENSITY,
  H: INDUCTANCE,
  lm: LUMINOUS_INTENSITY,
  lx: ILLUMINANCE,
  Bq: FREQUENCY,
  Gy: ABSORBED_DOSE,
  Sv: ABSORBED_DOSE,
  kat: CATALYTIC_ACTIVITY,

  // Common unit powers, SI prefixed units, and US customary units
  "m²": AREA,
  m2: AREA,
  "m³": VOLUME,
  m3: VOLUME,
  km: LENGTH,
  cm: LENGTH,
  mm: LENGTH,
  um: LENGTH,
  nm: LENGTH,
  ft: LENGTH,
  in: LENGTH,
  mg: MASS,
  t: MASS,
  lb: MASS,
  ms: TIME,
  us: TIME,
  ns: TIME,
  min: TIME,
  h: TIME,
  mA: CURRENT,
  kA: CURRENT,
  mV: VOLTAGE,
  kV: VOLTAGE,
  mW: POWER,
  kW: POWER,
  MW: POWER,
  GW: POWER,
  kJ: ENERGY,
  MJ: ENERGY,
  kN: FORCE,
  MN: FORCE,
  lbf: FORCE,
  kPa: PRESSURE,
  MPa: PRESSURE,
  GPa: PRESSURE,
  bar: PRESSURE,
  psi: PRESSURE,
  kHz: FREQUENCY,
  MHz: FREQUENCY,
  GHz: FREQUENCY,
};

/**
 * Short SI / customary unit symbols that often collide with single-letter or short user type/port/state names.
 * Treated as unit dimensions inside `[...]` unit brackets OR when explicitly qualified by a unit package (`SI::*`, etc.).
 */
const SHORT_UNIT_SYMBOLS = new Set<string>([
  "A",
  "K",
  "N",
  "V",
  "W",
  "J",
  "m",
  "s",
  "g",
  "t",
  "h",
  "min",
  "bar",
  "Pa",
  "Hz",
  "C",
  "F",
  "S",
  "T",
  "H",
  "Wb",
  "lm",
  "lx",
  "Bq",
  "Gy",
  "Sv",
  "kat",
  "kg",
  "mol",
  "cd",
  "Ω",
  "m²",
  "m2",
  "m³",
  "m3",
  "km",
  "cm",
  "mm",
  "um",
  "nm",
  "ft",
  "in",
  "mg",
  "lb",
  "ms",
  "us",
  "ns",
  "mA",
  "kA",
  "mV",
  "kV",
  "mW",
  "kW",
  "MW",
  "GW",
  "kJ",
  "MJ",
  "kN",
  "MN",
  "lbf",
  "kPa",
  "MPa",
  "GPa",
  "psi",
  "kHz",
  "MHz",
  "GHz",
]);

const UNIT_PACKAGE_NAMES = new Set<string>(["SI", "SIBaseUnits", "SIDerivedUnits", "USCustomaryUnits"]);

function isEntryInUnitPackage(db: QueryDB, entry: SymbolEntry): boolean {
  let pid = entry.parentId;
  let guard = 0;
  while (pid !== null && guard++ < 32) {
    const anc = db.symbol(pid);
    if (!anc) break;
    if (anc.name && UNIT_PACKAGE_NAMES.has(anc.name)) return true;
    pid = anc.parentId;
  }
  return false;
}

function isStdlibShortUnitEntry(db: QueryDB, entry: SymbolEntry): boolean {
  if (!SHORT_UNIT_SYMBOLS.has(entry.name)) return false;
  if (entry.resourceId?.startsWith("sysml2://stdlib/")) return true;
  return isEntryInUnitPackage(db, entry);
}

function lookupDirectTypeDimension(rawName: string, allowShortUnitSymbols: boolean): DimensionVector | null {
  if (!rawName) return null;
  if (rawName === "Duration" || rawName === "DurationValue") return TIME;
  if (!allowShortUnitSymbols && SHORT_UNIT_SYMBOLS.has(rawName)) {
    return null;
  }
  if (KNOWN_DIMENSIONS[rawName]) {
    return KNOWN_DIMENSIONS[rawName]!;
  }
  if (rawName.endsWith("Value")) {
    const stem = rawName.slice(0, -5);
    if (stem && (allowShortUnitSymbols || !SHORT_UNIT_SYMBOLS.has(stem)) && KNOWN_DIMENSIONS[stem]) {
      return KNOWN_DIMENSIONS[stem]!;
    }
  }
  return null;
}

/** Checks whether two dimension vectors have identical exponents. */
export function areDimensionsEqual(a: DimensionVector, b: DimensionVector): boolean {
  return (
    a[0] === b[0] && a[1] === b[1] && a[2] === b[2] && a[3] === b[3] && a[4] === b[4] && a[5] === b[5] && a[6] === b[6]
  );
}

/** Checks whether a dimension vector is dimensionless [0,0,0,0,0,0,0]. */
export function isDimensionless(dim: DimensionVector): boolean {
  return areDimensionsEqual(dim, DIMENSIONLESS);
}

/** Adds exponents (multiplication of physical quantities). */
export function addDimensions(a: DimensionVector, b: DimensionVector): DimensionVector {
  return [a[0] + b[0], a[1] + b[1], a[2] + b[2], a[3] + b[3], a[4] + b[4], a[5] + b[5], a[6] + b[6]];
}

/** Subtracts exponents (division of physical quantities). */
export function subtractDimensions(a: DimensionVector, b: DimensionVector): DimensionVector {
  return [a[0] - b[0], a[1] - b[1], a[2] - b[2], a[3] - b[3], a[4] - b[4], a[5] - b[5], a[6] - b[6]];
}

/** Multiplies exponents by a scalar factor (exponentiation of physical quantities). */
export function multiplyDimension(dim: DimensionVector, factor: number): DimensionVector {
  return [
    dim[0] * factor || 0,
    dim[1] * factor || 0,
    dim[2] * factor || 0,
    dim[3] * factor || 0,
    dim[4] * factor || 0,
    dim[5] * factor || 0,
    dim[6] * factor || 0,
  ];
}

/** Formats a dimension vector into a clean mathematical representation (e.g. L·M·T⁻²). */
export function formatDimension(dim: DimensionVector): string {
  if (isDimensionless(dim)) return "1 (dimensionless)";
  const symbols = ["L", "M", "T", "I", "Θ", "N", "J"];
  const parts: string[] = [];
  for (let i = 0; i < 7; i++) {
    const exp = dim[i];
    if (exp === 1) parts.push(symbols[i]!);
    else if (exp !== 0) parts.push(`${symbols[i]}^${exp}`);
  }
  return parts.length > 0 ? parts.join("·") : "1 (dimensionless)";
}

/** Formats a dimension vector into a human-readable quantity/unit label if known. */
export function getDimensionLabel(dim: DimensionVector): string {
  if (isDimensionless(dim)) return "dimensionless";
  for (const [name, vec] of Object.entries(KNOWN_DIMENSIONS)) {
    if (
      areDimensionsEqual(dim, vec) &&
      !SHORT_UNIT_SYMBOLS.has(name) &&
      !["Metre", "Meter", "Second", "Kilogram", "Ampere", "Kelvin", "Mole", "Candela"].includes(name)
    ) {
      return `${name} [${formatDimension(dim)}]`;
    }
  }
  return `[${formatDimension(dim)}]`;
}

/**
 * Resolves the physical dimension of a type (by name or SymbolEntry).
 * Follows inheritance links (:> or inherits) if not a direct base quantity.
 * Bare short unit symbols (`A`, `K`, `N`, `V`, `m`, `s`, etc.) are NOT treated as type dimensions
 * unless qualified with a unit package (`SI::*`, `SIBaseUnits::*`, `SIDerivedUnits::*`, `USCustomaryUnits::*`).
 */
export function resolveTypeDimension(
  db: QueryDB,
  typeNameOrEntry: string | SymbolEntry | null | undefined,
  visited = new Set<string | number>(),
): DimensionVector | null {
  if (!typeNameOrEntry) return null;

  let entry: SymbolEntry | null = null;
  let rawName = "";
  let allowUnitSymbols = false;

  if (typeof typeNameOrEntry === "string") {
    const cleaned = stripSurroundingQuotes(typeNameOrEntry.trim());
    const qParts = cleaned
      .split("::")
      .map((s) => stripSurroundingQuotes(s.trim()))
      .filter(Boolean);
    rawName = qParts[qParts.length - 1] ?? cleaned;
    allowUnitSymbols = qParts.length >= 2 && qParts.slice(0, -1).some((pkg) => UNIT_PACKAGE_NAMES.has(pkg));

    const directDim = lookupDirectTypeDimension(rawName, allowUnitSymbols);
    if (directDim) return directDim;

    const candidates = db.byName(rawName) || [];
    const filtered = allowUnitSymbols ? candidates : candidates.filter((c) => !isStdlibShortUnitEntry(db, c));
    entry = filtered.find((c) => c.kind === "Definition") ?? filtered[0] ?? null;
  } else {
    entry = typeNameOrEntry;
    rawName = stripSurroundingQuotes(entry.name);
    if (isStdlibShortUnitEntry(db, entry)) {
      return null;
    }
    const directDim = lookupDirectTypeDimension(rawName, false);
    if (directDim) return directDim;
  }

  if (!entry) return null;
  if (visited.has(entry.id)) return null;
  visited.add(entry.id);

  // Check direct name match (respecting short-unit symbol guard)
  const entryDirectDim = lookupDirectTypeDimension(stripSurroundingQuotes(entry.name), allowUnitSymbols);
  if (entryDirectDim) {
    return entryDirectDim;
  }

  // Check inherits list from SymbolEntry metadata or entry.inherits
  const inherits = entry.inherits || [];
  for (const sup of inherits) {
    const dim = resolveTypeDimension(db, sup, visited);
    if (dim) return dim;
  }

  // Check children for Subclassification / OwnedSubclassification
  for (const child of db.childrenOf(entry.id)) {
    if (
      child.ruleName === "Subclassification" ||
      child.ruleName === "OwnedSubclassification" ||
      child.kind === "Specialization"
    ) {
      if (child.name) {
        const dim = resolveTypeDimension(db, child.name, visited);
        if (dim) return dim;
      }
    }
  }

  // Check CST leaves for `:> SuperType`
  if (typeof entry.startOffset === "number" && typeof entry.endOffset === "number") {
    const text = db.cstText(entry.startOffset, entry.endOffset, entry);
    if (text) {
      const leaves = collectCstLeaves(parseSysmlSource(text));
      const specIdx = leaves.findIndex((l) => l.text === ":>");
      const chain = specIdx !== -1 ? readDottedChainFromLeaves(leaves, specIdx + 1) : null;
      if (chain) {
        const dim = resolveTypeDimension(db, chain.text, visited);
        if (dim) return dim;
      }
    }
  }

  return null;
}

export interface DimensionInferenceResult {
  dimension?: DimensionVector | undefined;
  isZeroLiteral?: boolean | undefined;
  error?:
    | {
        message: string;
        startOffset?: number | undefined;
        endOffset?: number | undefined;
      }
    | undefined;
}

function evalStaticNumericCst(node: SysmlCstNode | null | undefined): number | null {
  if (!node) return null;
  switch (node.type) {
    case "LiteralInteger":
    case "LiteralReal": {
      const n = Number(node.text?.trim() ?? "");
      return Number.isFinite(n) ? n : null;
    }
    case "UnaryExpression": {
      const opNode = node.childForFieldName ? node.childForFieldName("operator") : node.children?.[0];
      const operand = node.childForFieldName ? node.childForFieldName("operand") : node.children?.[1];
      const op = opNode?.text?.trim() || "";
      const val = evalStaticNumericCst(operand);
      if (val === null) return null;
      if (op === "-") return -val;
      if (op === "+") return val;
      return null;
    }
    case "MultiplicativeExpression":
    case "AdditiveExpression": {
      const operands = node.childrenForFieldName ? node.childrenForFieldName("operand") : [];
      const operators = node.childrenForFieldName
        ? node.childrenForFieldName("operator").map((c) => c.text?.trim() || "")
        : [];
      if (operands.length === 0) return null;
      let acc = evalStaticNumericCst(operands[0]);
      if (acc === null) return null;
      for (let i = 0; i < operators.length && i + 1 < operands.length; i++) {
        const rhs = evalStaticNumericCst(operands[i + 1]);
        if (rhs === null) return null;
        const op = operators[i];
        if (op === "+") acc += rhs;
        else if (op === "-") acc -= rhs;
        else if (op === "*") acc *= rhs;
        else if (op === "/") {
          if (rhs === 0) return null;
          acc /= rhs;
        } else return null;
      }
      return acc;
    }
    default: {
      // Unwrap parentheses or wrapper CST nodes via leaves if simple signed number
      const children = node.children || [];
      for (const ch of children) {
        if (ch.type === "(" || ch.type === ")") continue;
        const v = evalStaticNumericCst(ch);
        if (v !== null) return v;
      }
      const leaves = collectCstLeaves(node);
      let start = 0;
      let end = leaves.length;
      while (start < end && leaves[start]?.text === "(" && leaves[end - 1]?.text === ")") {
        start++;
        end--;
      }
      if (start < end) {
        const parsed = parseSignedNumberFromLeaves(leaves.slice(start, end), 0);
        if (parsed && parsed.nextIdx === end - start) {
          return parsed.value;
        }
      }
      return null;
    }
  }
}

function inferTransparentWrapper(db: QueryDB, node: SysmlCstNode, scopeId: number | null): DimensionInferenceResult {
  let sawZero = false;
  for (const child of node.children || []) {
    if (child.type === "(" || child.type === ")" || child.type === "{" || child.type === "}" || child.type === ";") {
      continue;
    }
    const res = inferExpressionDimension(db, child, scopeId);
    if (res.error) return res;
    if (res.isZeroLiteral) {
      sawZero = true;
      continue;
    }
    if (res.dimension && !isDimensionless(res.dimension)) {
      return res;
    }
  }
  if (sawZero) {
    return { dimension: undefined, isZeroLiteral: true };
  }
  return { dimension: DIMENSIONLESS };
}

function tightenScopeToNode(db: QueryDB, scopeId: number | null, node: SysmlCstNode): number | null {
  if (scopeId === null) return null;
  const nodeStart = node.startIndex ?? node.startOffset;
  const nodeEnd = node.endIndex ?? node.endOffset;
  if (typeof nodeStart !== "number" || typeof nodeEnd !== "number" || nodeEnd < nodeStart) {
    return scopeId;
  }
  let curId = scopeId;
  for (let depth = 0; depth < 16; depth++) {
    const curSym = db.symbol(curId);
    if (!curSym || nodeStart < curSym.startOffset || nodeEnd > curSym.endOffset) {
      break;
    }
    let deeper: SymbolEntry | null = null;
    for (const ch of db.childrenOf(curId)) {
      if (ch.kind === "Import" || ch.kind === "Reference" || ch.kind === "Specialization") continue;
      if (nodeStart >= ch.startOffset && nodeEnd <= ch.endOffset) {
        if (!deeper || ch.endOffset - ch.startOffset < deeper.endOffset - deeper.startOffset) {
          deeper = ch;
        }
      }
    }
    if (!deeper) break;
    curId = deeper.id;
  }
  return curId;
}

function combineArithmeticDim(
  left: DimensionInferenceResult,
  op: string,
  right: DimensionInferenceResult,
  node: SysmlCstNode,
): DimensionInferenceResult {
  if (op === "+" || op === "-") {
    if (left.isZeroLiteral && right.isZeroLiteral) return { dimension: undefined, isZeroLiteral: true };
    if (left.isZeroLiteral) return { dimension: right.dimension || DIMENSIONLESS };
    if (right.isZeroLiteral) return { dimension: left.dimension || DIMENSIONLESS };
    const lDim = left.dimension || DIMENSIONLESS;
    const rDim = right.dimension || DIMENSIONLESS;
    if (!areDimensionsEqual(lDim, rDim)) {
      return {
        error: {
          message: `Dimensional mismatch: cannot perform '${op}' on incompatible physical dimensions '${getDimensionLabel(lDim)}' and '${getDimensionLabel(rDim)}'.`,
          startOffset: node.startIndex ?? node.startOffset,
          endOffset: node.endIndex ?? node.endOffset,
        },
      };
    }
    return { dimension: lDim };
  }
  if (op === "*") {
    const dim = addDimensions(left.dimension || DIMENSIONLESS, right.dimension || DIMENSIONLESS);
    return left.isZeroLiteral || right.isZeroLiteral
      ? isDimensionless(dim)
        ? { dimension: undefined, isZeroLiteral: true }
        : { dimension: dim }
      : { dimension: dim };
  }
  if (op === "/") {
    const dim = subtractDimensions(left.dimension || DIMENSIONLESS, right.dimension || DIMENSIONLESS);
    return left.isZeroLiteral && isDimensionless(dim)
      ? { dimension: undefined, isZeroLiteral: true }
      : { dimension: dim };
  }
  if (op === "%") {
    const lDim = left.dimension || DIMENSIONLESS;
    const rDim = right.dimension || DIMENSIONLESS;
    if (!left.isZeroLiteral && !right.isZeroLiteral && !areDimensionsEqual(lDim, rDim)) {
      return {
        error: {
          message: `Dimensional mismatch: cannot perform '%' on incompatible physical dimensions '${getDimensionLabel(lDim)}' and '${getDimensionLabel(rDim)}'.`,
          startOffset: node.startIndex ?? node.startOffset,
          endOffset: node.endIndex ?? node.endOffset,
        },
      };
    }
    return { dimension: lDim };
  }
  return { dimension: DIMENSIONLESS };
}

function inferArithmeticOperandSequence(
  db: QueryDB,
  operands: SysmlCstNode[],
  operators: string[],
  scopeId: number | null,
): DimensionInferenceResult {
  if (operands.length === 0) return { dimension: DIMENSIONLESS };
  let cur = inferExpressionDimension(db, operands[0], scopeId);
  if (cur.error) return cur;
  for (let i = 0; i < operators.length && i + 1 < operands.length; i++) {
    const next = inferExpressionDimension(db, operands[i + 1], scopeId);
    if (next.error) return next;
    cur = combineArithmeticDim(cur, operators[i]!, next, operands[i + 1]!);
    if (cur.error) return cur;
  }
  return cur;
}

function inferInlinedComparisonDimension(
  db: QueryDB,
  prefixRes: DimensionInferenceResult,
  op: string,
  cmpNode: SysmlCstNode,
  scopeId: number | null,
): DimensionInferenceResult {
  const ops: SysmlCstNode[] = cmpNode.childrenForFieldName ? cmpNode.childrenForFieldName("operand") : [];
  const children =
    ops.length >= 2
      ? ops
      : (cmpNode.children || []).filter(
          (c) =>
            c.type !== "EqualityOperator" &&
            c.type !== "RelationalOperator" &&
            !["==", "!=", "===", "!==", "<", "<=", ">", ">=", "(", ")", " ", "", ";"].includes(c.type),
        );
  if (children.length < 2) return { dimension: DIMENSIONLESS };
  const firstRes = inferExpressionDimension(db, children[0], scopeId);
  if (firstRes.error) return firstRes;
  const combinedLhs = combineArithmeticDim(prefixRes, op, firstRes, cmpNode);
  if (combinedLhs.error) return combinedLhs;

  let prev = combinedLhs;
  for (let i = 1; i < children.length; i++) {
    const nextRes = inferExpressionDimension(db, children[i], scopeId);
    if (nextRes.error) return nextRes;
    if (!prev.isZeroLiteral && !nextRes.isZeroLiteral) {
      const lDim = prev.dimension || DIMENSIONLESS;
      const rDim = nextRes.dimension || DIMENSIONLESS;
      if (
        cmpNode.type === "EqualityExpression"
          ? !isDimensionless(lDim) && !isDimensionless(rDim) && !areDimensionsEqual(lDim, rDim)
          : !areDimensionsEqual(lDim, rDim)
      ) {
        return {
          error: {
            message:
              cmpNode.type === "EqualityExpression"
                ? `Dimensional mismatch: cannot test equality between incompatible physical dimensions '${getDimensionLabel(lDim)}' and '${getDimensionLabel(rDim)}'.`
                : `Dimensional mismatch: cannot compare incompatible physical dimensions '${getDimensionLabel(lDim)}' and '${getDimensionLabel(rDim)}'.`,
            startOffset: cmpNode.startIndex ?? cmpNode.startOffset,
            endOffset: cmpNode.endIndex ?? cmpNode.endOffset,
          },
        };
      }
    }
    prev = nextRes;
  }
  return { dimension: DIMENSIONLESS };
}

/**
 * Infers the physical dimension of an expression CST node and checks for dimensional consistency.
 */
export function inferExpressionDimension(
  db: QueryDB,
  node: SysmlCstNode | null | undefined,
  scopeId: number | null,
): DimensionInferenceResult {
  if (!node) return { dimension: DIMENSIONLESS };
  scopeId = tightenScopeToNode(db, scopeId, node);

  switch (node.type) {
    case "LiteralInteger":
    case "LiteralReal": {
      const raw = node.text?.trim() ?? "";
      const val = Number(raw);
      if (raw.length > 0 && Number.isFinite(val) && val === 0) {
        return { dimension: undefined, isZeroLiteral: true };
      }
      return { dimension: DIMENSIONLESS };
    }

    case "LiteralBoolean":
    case "LiteralString":
    case "NullExpression":
    case "LiteralInfinity":
      return { dimension: DIMENSIONLESS };

    case "InvocationExpression": {
      const rawFnNode =
        node.childForFieldName?.("type") ||
        findFirstDescendant(node, "QualifiedName") ||
        findFirstDescendant(node, "ID") ||
        findFirstDescendant(node, "Name");
      const rawFnText = rawFnNode?.text?.trim() || "";
      const fnName = (rawFnText.includes("::") ? rawFnText.split("::").pop()! : rawFnText).trim();

      // der(x): d/dt of x -> dimension of x minus TIME
      if (fnName === "der") {
        const argNode =
          findFirstDescendant(node, "Argument") || findFirstDescendant(node, "FeatureReferenceExpression");
        if (argNode) {
          const argRes = inferExpressionDimension(db, argNode, scopeId);
          if (argRes.error) return argRes;
          const argDim = argRes.dimension || DIMENSIONLESS;
          return { dimension: subtractDimensions(argDim, TIME) };
        }
        return { dimension: DIMENSIONLESS };
      }

      // sqrt(x): square root of x -> each dimension exponent divided by 2
      if (fnName === "sqrt") {
        const argNode =
          findFirstDescendant(node, "Argument") || findFirstDescendant(node, "FeatureReferenceExpression");
        if (argNode) {
          const argRes = inferExpressionDimension(db, argNode, scopeId);
          if (argRes.error) return argRes;
          if (argRes.isZeroLiteral) return { dimension: undefined, isZeroLiteral: true };
          const argDim = argRes.dimension || DIMENSIONLESS;
          return { dimension: multiplyDimension(argDim, 0.5) };
        }
        return { dimension: DIMENSIONLESS };
      }

      // abs(x), sign(x), sum(x)
      if (fnName === "abs" || fnName === "sign" || fnName === "sum") {
        const argNode =
          findFirstDescendant(node, "Argument") || findFirstDescendant(node, "FeatureReferenceExpression");
        if (argNode) {
          return inferExpressionDimension(db, argNode, scopeId);
        }
        return { dimension: DIMENSIONLESS };
      }

      // TimeOf(...), DurationOf(...)
      if (fnName === "TimeOf" || fnName === "DurationOf") {
        return { dimension: TIME };
      }

      // min(a, b), max(a, b)
      if (fnName === "min" || fnName === "max") {
        const argNodes = findCstDescendants(node, "Argument");
        if (argNodes.length >= 2) {
          const leftRes = inferExpressionDimension(db, argNodes[0], scopeId);
          if (leftRes.error) return leftRes;
          const rightRes = inferExpressionDimension(db, argNodes[1], scopeId);
          if (rightRes.error) return rightRes;
          if (leftRes.isZeroLiteral && rightRes.isZeroLiteral) {
            return { dimension: undefined, isZeroLiteral: true };
          }
          if (leftRes.isZeroLiteral) return { dimension: rightRes.dimension || DIMENSIONLESS };
          if (rightRes.isZeroLiteral) return { dimension: leftRes.dimension || DIMENSIONLESS };
          const leftDim = leftRes.dimension || DIMENSIONLESS;
          const rightDim = rightRes.dimension || DIMENSIONLESS;
          if (!areDimensionsEqual(leftDim, rightDim)) {
            return {
              error: {
                message: `Dimensional mismatch: arguments to '${fnName}' must have identical physical dimensions, got '${getDimensionLabel(leftDim)}' and '${getDimensionLabel(rightDim)}'.`,
                startOffset: node.startIndex ?? node.startOffset,
                endOffset: node.endIndex ?? node.endOffset,
              },
            };
          }
          return { dimension: leftDim };
        }
      }

      // Transcendental functions: sin, cos, tan, asin, acos, atan, exp, log, ln
      if (["sin", "cos", "tan", "asin", "acos", "atan", "exp", "log", "ln"].includes(fnName)) {
        const argNode =
          findFirstDescendant(node, "Argument") || findFirstDescendant(node, "FeatureReferenceExpression");
        if (argNode) {
          const argRes = inferExpressionDimension(db, argNode, scopeId);
          if (argRes.error) return argRes;
          const argDim = argRes.dimension || DIMENSIONLESS;
          if (!argRes.isZeroLiteral && !isDimensionless(argDim)) {
            return {
              error: {
                message: `Dimensional mismatch: argument to transcendental function '${fnName}' must be dimensionless, got '${getDimensionLabel(argDim)}'.`,
                startOffset: argNode.startIndex ?? argNode.startOffset ?? node.startIndex ?? node.startOffset,
                endOffset: argNode.endIndex ?? argNode.endOffset ?? node.endIndex ?? node.endOffset,
              },
            };
          }
        }
        return { dimension: DIMENSIONLESS };
      }

      // Fallback for custom calculations or function calls: check arguments for internal errors
      for (const argNode of findCstDescendants(node, "Argument")) {
        const res = inferExpressionDimension(db, argNode, scopeId);
        if (res.error) return res;
      }
      if (fnName) {
        const fnEntry = resolveFeatureChainInScope(db, scopeId, rawFnText || fnName);
        if (fnEntry) {
          const fnDim = resolveSymbolResultDimension(db, fnEntry);
          if (fnDim) return { dimension: fnDim };
        }
      }
      return { dimension: DIMENSIONLESS };
    }

    case "ConditionalExpression": {
      const condNode = node.childForFieldName ? node.childForFieldName("operand") : undefined;
      if (condNode) {
        const condRes = inferExpressionDimension(db, condNode, scopeId);
        if (condRes.error) return condRes;
      }
      let thenNode = node.childForFieldName ? node.childForFieldName("thenOperand") : undefined;
      let elseNode = node.childForFieldName ? node.childForFieldName("elseOperand") : undefined;
      if (!thenNode || !elseNode) {
        const children = node.children || [];
        const qIdx = children.findIndex((c) => c.text?.trim() === "?");
        const elseIdx = children.findIndex((c) => c.text?.trim() === "else");
        if (!thenNode && qIdx !== -1 && qIdx + 1 < children.length) {
          thenNode = children[qIdx + 1];
        }
        if (!elseNode && elseIdx !== -1 && elseIdx + 1 < children.length) {
          elseNode = children[elseIdx + 1];
        }
      }

      const thenRes = inferExpressionDimension(db, thenNode, scopeId);
      if (thenRes.error) return thenRes;
      const elseRes = inferExpressionDimension(db, elseNode, scopeId);
      if (elseRes.error) return elseRes;

      if (thenRes.isZeroLiteral && elseRes.isZeroLiteral) {
        return { dimension: undefined, isZeroLiteral: true };
      }
      if (thenRes.isZeroLiteral) {
        return { dimension: elseRes.dimension || DIMENSIONLESS };
      }
      if (elseRes.isZeroLiteral) {
        return { dimension: thenRes.dimension || DIMENSIONLESS };
      }

      const thenDim = thenRes.dimension || DIMENSIONLESS;
      const elseDim = elseRes.dimension || DIMENSIONLESS;
      if (!areDimensionsEqual(thenDim, elseDim)) {
        return {
          error: {
            message: `Dimensional mismatch: conditional branches must have identical physical dimensions, got '${getDimensionLabel(thenDim)}' and '${getDimensionLabel(elseDim)}'.`,
            startOffset: node.startIndex ?? node.startOffset,
            endOffset: node.endIndex ?? node.endOffset,
          },
        };
      }
      return { dimension: thenDim };
    }

    case "AdditiveExpression": {
      const operands: SysmlCstNode[] = node.childrenForFieldName ? node.childrenForFieldName("operand") : [];
      const operators: string[] = node.childrenForFieldName
        ? node.childrenForFieldName("operator").map((c: SysmlCstNode) => c.text?.trim() || "+")
        : [];
      if (operands.length < 2) return { dimension: DIMENSIONLESS };

      const lastOp = operands[operands.length - 1];
      if (lastOp && (lastOp.type === "EqualityExpression" || lastOp.type === "RelationalExpression")) {
        const prefixDim = inferArithmeticOperandSequence(db, operands.slice(0, -1), operators.slice(0, -1), scopeId);
        if (prefixDim.error) return prefixDim;
        return inferInlinedComparisonDimension(db, prefixDim, operators[operands.length - 2] || "+", lastOp, scopeId);
      }

      return inferArithmeticOperandSequence(db, operands, operators, scopeId);
    }

    case "MultiplicativeExpression": {
      const operands: SysmlCstNode[] = node.childrenForFieldName ? node.childrenForFieldName("operand") : [];
      const operators: string[] = node.childrenForFieldName
        ? node.childrenForFieldName("operator").map((c: SysmlCstNode) => c.text?.trim() || "*")
        : [];
      if (operands.length < 2) return { dimension: DIMENSIONLESS };

      const lastOp = operands[operands.length - 1];
      if (lastOp && (lastOp.type === "EqualityExpression" || lastOp.type === "RelationalExpression")) {
        const prefixDim = inferArithmeticOperandSequence(db, operands.slice(0, -1), operators.slice(0, -1), scopeId);
        if (prefixDim.error) return prefixDim;
        return inferInlinedComparisonDimension(db, prefixDim, operators[operands.length - 2] || "*", lastOp, scopeId);
      }

      return inferArithmeticOperandSequence(db, operands, operators, scopeId);
    }

    case "ExponentiationExpression": {
      const baseNode = node.childForFieldName
        ? (node.childForFieldName("base") ?? node.childrenForFieldName?.("operand")?.[0])
        : node.children?.[0];
      const expNode = node.childForFieldName
        ? (node.childForFieldName("exponent") ?? node.childrenForFieldName?.("operand")?.[1])
        : node.children?.[2];
      if (!baseNode || !expNode) return { dimension: DIMENSIONLESS };

      const baseRes = inferExpressionDimension(db, baseNode, scopeId);
      if (baseRes.error) return baseRes;
      const expRes = inferExpressionDimension(db, expNode, scopeId);
      if (expRes.error) return expRes;

      const baseDim = baseRes.dimension || DIMENSIONLESS;
      const expDim = expRes.dimension || DIMENSIONLESS;
      if (!expRes.isZeroLiteral && !isDimensionless(expDim)) {
        return {
          error: {
            message: `Dimensional mismatch: exponent must be dimensionless, got '${getDimensionLabel(expDim)}'.`,
            startOffset: expNode.startIndex ?? expNode.startOffset ?? node.startIndex ?? node.startOffset,
            endOffset: expNode.endIndex ?? expNode.endOffset ?? node.endIndex ?? node.endOffset,
          },
        };
      }

      const expVal = evalStaticNumericCst(expNode);
      if (expVal !== null && Number.isFinite(expVal)) {
        return { dimension: multiplyDimension(baseDim, expVal) };
      }
      return { dimension: baseDim };
    }

    case "RelationalExpression": {
      const operands: SysmlCstNode[] = [];
      const collect = (curNode: SysmlCstNode | undefined) => {
        let cur = curNode;
        while (cur && cur.type === "OwnedExpression" && cur.children?.length === 1) {
          cur = cur.children[0];
        }
        if (!cur) return;
        if (cur.type === "RelationalExpression") {
          const ops: SysmlCstNode[] = cur.childrenForFieldName ? cur.childrenForFieldName("operand") : [];
          if (ops.length >= 2) {
            for (const op of ops) collect(op);
            return;
          }
          if (cur.children && cur.children.length === 3) {
            collect(cur.children[0]);
            collect(cur.children[2]);
            return;
          }
        }
        operands.push(cur);
      };
      collect(node);
      if (operands.length < 2) return { dimension: DIMENSIONLESS };

      const results: DimensionInferenceResult[] = [];
      for (const opNode of operands) {
        const res = inferExpressionDimension(db, opNode, scopeId);
        if (res.error) return res;
        results.push(res);
      }

      for (let i = 0; i < results.length - 1; i++) {
        const left = results[i]!;
        const right = results[i + 1]!;
        if (left.isZeroLiteral || right.isZeroLiteral) continue;

        const leftDim = left.dimension || DIMENSIONLESS;
        const rightDim = right.dimension || DIMENSIONLESS;
        if (!areDimensionsEqual(leftDim, rightDim)) {
          return {
            error: {
              message: `Dimensional mismatch: cannot compare incompatible physical dimensions '${getDimensionLabel(leftDim)}' and '${getDimensionLabel(rightDim)}'.`,
              startOffset: node.startIndex ?? node.startOffset,
              endOffset: node.endIndex ?? node.endOffset,
            },
          };
        }
      }
      return { dimension: DIMENSIONLESS };
    }

    case "EqualityExpression": {
      const operands: SysmlCstNode[] = [];
      const collect = (curNode: SysmlCstNode | undefined) => {
        let cur = curNode;
        while (cur && cur.type === "OwnedExpression" && cur.children?.length === 1) {
          cur = cur.children[0];
        }
        if (!cur) return;
        if (cur.type === "EqualityExpression") {
          const ops: SysmlCstNode[] = cur.childrenForFieldName ? cur.childrenForFieldName("operand") : [];
          if (ops.length >= 2) {
            for (const op of ops) collect(op);
            return;
          }
          const filtered = (cur.children || []).filter(
            (child) =>
              child.type !== "EqualityOperator" &&
              !["==", "!=", "===", "!==", "(", ")", " ", "", ";"].includes(child.type),
          );
          if (filtered.length >= 2) {
            for (const op of filtered) collect(op);
            return;
          }
        }
        operands.push(cur);
      };
      collect(node);
      if (operands.length < 2) return { dimension: DIMENSIONLESS };

      const results: DimensionInferenceResult[] = [];
      for (const opNode of operands) {
        const res = inferExpressionDimension(db, opNode, scopeId);
        if (res.error) return res;
        results.push(res);
      }

      for (let i = 0; i < results.length - 1; i++) {
        const left = results[i]!;
        const right = results[i + 1]!;
        if (
          left.isZeroLiteral ||
          right.isZeroLiteral ||
          operands[i]?.type === "NullExpression" ||
          operands[i + 1]?.type === "NullExpression"
        ) {
          continue;
        }

        const leftDim = left.dimension || DIMENSIONLESS;
        const rightDim = right.dimension || DIMENSIONLESS;
        if (!isDimensionless(leftDim) && !isDimensionless(rightDim) && !areDimensionsEqual(leftDim, rightDim)) {
          return {
            error: {
              message: `Dimensional mismatch: cannot test equality between incompatible physical dimensions '${getDimensionLabel(leftDim)}' and '${getDimensionLabel(rightDim)}'.`,
              startOffset: node.startIndex ?? node.startOffset,
              endOffset: node.endIndex ?? node.endOffset,
            },
          };
        }
      }
      return { dimension: DIMENSIONLESS };
    }

    case "UnaryExpression": {
      const opNode = node.childForFieldName ? node.childForFieldName("operator") : node.children?.[0];
      const operand = node.childForFieldName ? node.childForFieldName("operand") : node.children?.[1];
      if (!operand) return { dimension: DIMENSIONLESS };
      const res = inferExpressionDimension(db, operand, scopeId);
      if (res.error) return res;
      const opText = opNode?.text?.trim() || "";
      if (res.isZeroLiteral && (opText === "-" || opText === "+")) {
        return { dimension: undefined, isZeroLiteral: true };
      }
      return res;
    }

    case "FeatureReferenceExpression":
    case "PrimaryExpression": {
      const operand = node.childForFieldName ? node.childForFieldName("operand") : null;
      if (operand) return inferExpressionDimension(db, operand, scopeId);

      // Extract full dotted / qualified feature chain (`car.mass`, `sled.v`, `Pkg::attr`, `a.b.c`)
      const chainPath = extractReferencedChain(node);
      if (chainPath) {
        const feature = resolveFeatureChainInScope(db, scopeId, chainPath);
        if (feature) {
          const dim = resolveSymbolResultDimension(db, feature);
          return { dimension: dim || DIMENSIONLESS };
        }
        return { dimension: DIMENSIONLESS };
      }

      // If PrimaryExpression has `base` + `featureChain` where `base` is a complex expression
      const baseNode = node.childForFieldName ? node.childForFieldName("base") : null;
      const chainNode = node.childForFieldName ? node.childForFieldName("featureChain") : null;
      if (baseNode && !chainNode) {
        return inferExpressionDimension(db, baseNode, scopeId);
      }

      return inferTransparentWrapper(db, node, scopeId);
    }

    case "MeasurementExpression": {
      const unitNode = node.childForFieldName ? node.childForFieldName("unit") : null;
      if (unitNode) {
        return inferUnitDimension(db, unitNode, scopeId);
      }
      for (const child of node.children || []) {
        if (
          child.type === "UnitBinaryExpression" ||
          child.type === "UnitExponentExpression" ||
          child.type === "FeatureReferenceExpression"
        ) {
          return inferUnitDimension(db, child, scopeId);
        }
      }
      return { dimension: DIMENSIONLESS };
    }

    case "OwnedExpression":
    case "OwnedExpressionReference":
    case "OwnedExpressionMember":
    case "SequenceExpression":
    case "ExpressionBody":
    case "ResultExpressionMember":
      return inferTransparentWrapper(db, node, scopeId);

    default:
      return inferTransparentWrapper(db, node, scopeId);
  }
}

/**
 * Extracts a pure dotted/qualified feature reference path (e.g. `car.mass`, `sled.v`, `Pkg::attr`, `Pkg::car.mass`)
 * from a `FeatureReferenceExpression` or `PrimaryExpression` CST node, or `null` if it contains calls/operators.
 */
function extractReferencedChain(node: SysmlCstNode): string | null {
  const leaves = collectCstLeaves(node);
  if (leaves.length === 0) {
    const raw = stripLeadingChars(node.text?.trim(), ":.");
    return isSysmlIdentLeaf(raw) ? stripSurroundingQuotes(raw) : null;
  }
  let idx = 0;
  if (leaves[0]?.text === "." || leaves[0]?.text === "::") idx++;
  const chain = readDottedChainFromLeaves(leaves, idx);
  if (chain && chain.nextIdx === leaves.length) {
    return chain.text
      .split("::")
      .map((seg) =>
        seg
          .split(".")
          .map((p) => stripSurroundingQuotes(p))
          .join("."),
      )
      .join("::");
  }
  return null;
}

function getDirectSuperNames(db: QueryDB, entry: SymbolEntry): string[] {
  const out: string[] = [];
  if (entry.inherits) {
    for (const inh of entry.inherits) {
      if (inh) out.push(inh);
    }
  }
  for (const ch of db.childrenOf(entry.id)) {
    if (
      (ch.ruleName === "OwnedSubclassification" ||
        ch.ruleName === "Subclassification" ||
        ch.ruleName === "OwnedFeatureTyping" ||
        ch.ruleName === "ConjugatedPortTyping" ||
        ch.ruleName === "OwnedSubsetting" ||
        ch.ruleName === "OwnedRedefinition" ||
        ch.kind === "Specialization") &&
      ch.name
    ) {
      out.push(ch.name);
    }
  }
  if (entry.metadata?.["typeSpecifier"]) {
    out.push(String(entry.metadata["typeSpecifier"]));
  }
  return out;
}

function lookupDimByNameUnquoted(db: QueryDB, name: string): SymbolEntry[] {
  const clean = stripSurroundingQuotes(name.trim());
  const out: SymbolEntry[] = [];
  const seen = new Set<number>();
  for (const s of [...(db.byName(name) || []), ...(db.byName(clean) || []), ...(db.byName(`'${clean}'`) || [])]) {
    if (!seen.has(s.id)) {
      seen.add(s.id);
      out.push(s);
    }
  }
  return out;
}

function findMemberInSymbolOrSupertypes(
  db: QueryDB,
  owner: SymbolEntry,
  memberName: string,
  visited = new Set<number>(),
  visitedImpIds = new Set<number>(),
): SymbolEntry | null {
  if (visited.has(owner.id)) return null;
  visited.add(owner.id);
  const cleanTarget = stripSurroundingQuotes(memberName.trim());

  // 1. Direct non-import / non-specialization children
  for (const child of db.childrenOf(owner.id)) {
    if (
      child.kind !== "Import" &&
      child.kind !== "Specialization" &&
      child.kind !== "Reference" &&
      stripSurroundingQuotes(child.name.trim()) === cleanTarget
    ) {
      return child;
    }
  }

  // 1b. Namespace / Package imports (e.g. `ISQ` importing `ISQMechanics::*`, `SI` importing `SIBaseUnits::*`)
  for (const child of db.childrenOf(owner.id)) {
    if (child.kind !== "Import" || visitedImpIds.has(child.id)) continue;
    visitedImpIds.add(child.id);
    const rawImp = (
      child.name ||
      db.childrenOf(child.id).find((c) => c.kind === "Reference" && c.name)?.name ||
      ""
    ).trim();
    if (!rawImp) continue;
    const cleanImp = rawImp.replace(/::\*+$/, "").trim();
    const isWildcard = child.ruleName === "NamespaceImport" || rawImp.endsWith("::*") || rawImp.endsWith("::**");
    if (isWildcard) {
      const targetPkg =
        resolveDirectImportPkgForDim(db, owner.id, cleanImp) ??
        resolveSimpleOrQualifiedType(db, owner.id, cleanImp, visitedImpIds);
      if (targetPkg) {
        const hit = findMemberInSymbolOrSupertypes(db, targetPkg, cleanTarget, visited, visitedImpIds);
        if (hit) return hit;
      }
      if (!cleanImp.includes("::")) {
        for (const altPkg of lookupDimByNameUnquoted(db, cleanImp)) {
          if (
            altPkg.id === targetPkg?.id ||
            (altPkg.kind !== "Package" && altPkg.kind !== "Definition") ||
            isStdlibShortUnitEntry(db, altPkg)
          ) {
            continue;
          }
          const hit = findMemberInSymbolOrSupertypes(db, altPkg, cleanTarget, visited, visitedImpIds);
          if (hit) return hit;
        }
      }
    } else {
      const tail = stripSurroundingQuotes(cleanImp.split("::").pop()?.trim() ?? "");
      if (tail === cleanTarget) {
        const memSym =
          resolveDirectImportPkgForDim(db, owner.id, cleanImp) ??
          resolveSimpleOrQualifiedType(db, owner.id, cleanImp, visitedImpIds);
        if (memSym) return memSym;
      }
    }
  }

  // 2. Supertypes / typed definitions
  for (const rawSup of getDirectSuperNames(db, owner)) {
    const cleanSup = rawSup.startsWith("~") ? rawSup.slice(1).trim() : rawSup.trim();
    if (!cleanSup) continue;
    const supEntry = resolveSimpleOrQualifiedType(db, owner.parentId, cleanSup, visitedImpIds);
    if (supEntry) {
      const found = findMemberInSymbolOrSupertypes(db, supEntry, cleanTarget, visited, visitedImpIds);
      if (found) return found;
    }
  }

  return null;
}

function resolveDirectImportPkgForDim(db: QueryDB, scopeId: number | null, impPath: string): SymbolEntry | null {
  const segs = impPath
    .split("::")
    .map((s) => stripSurroundingQuotes(s.trim()))
    .filter(Boolean);
  if (segs.length === 0) return null;
  let cur: SymbolEntry | null = null;
  let curScopeId = scopeId;
  let guard = 0;
  while (curScopeId !== null && guard++ < 64 && !cur) {
    const scopeSym = db.symbol(curScopeId);
    if (!scopeSym) break;
    for (const ch of db.childrenOf(scopeSym.id)) {
      if (
        (ch.kind === "Definition" || ch.kind === "Package" || ch.kind === "Alias") &&
        stripSurroundingQuotes(ch.name) === segs[0]
      ) {
        cur = ch;
        break;
      }
    }
    curScopeId = scopeSym.parentId;
  }
  if (!cur) {
    const globals = lookupDimByNameUnquoted(db, segs[0]!).filter((c) => !isStdlibShortUnitEntry(db, c));
    cur =
      globals.find(
        (c) => (c.kind === "Package" || c.kind === "Definition") && !c.resourceId?.startsWith("sysml2://stdlib/"),
      ) ??
      globals.find(
        (c) => (c.kind === "Package" || c.kind === "Definition") && c.resourceId?.startsWith("sysml2://stdlib/omg/"),
      ) ??
      globals.find((c) => c.kind === "Package" || c.kind === "Definition") ??
      globals[0] ??
      null;
  }
  for (let i = 1; i < segs.length && cur; i++) {
    cur = findMemberInSymbolOrSupertypes(db, cur, segs[i]!);
  }
  return cur;
}

function resolveSimpleOrQualifiedType(
  db: QueryDB,
  scopeId: number | null,
  typePath: string,
  visitedImpIds = new Set<number>(),
): SymbolEntry | null {
  const qSegs = typePath
    .split("::")
    .map((s) => stripSurroundingQuotes(s.trim()))
    .filter(Boolean);
  if (qSegs.length === 0) return null;

  if (qSegs.length > 1) {
    const roots = lookupDimByNameUnquoted(db, qSegs[0]!);
    for (const root of roots) {
      let cur: SymbolEntry | null = root;
      for (let i = 1; i < qSegs.length && cur; i++) {
        cur = findMemberInSymbolOrSupertypes(db, cur, qSegs[i]!, new Set<number>(), visitedImpIds);
      }
      if (cur) return cur;
    }
  }

  const leafName = qSegs[qSegs.length - 1]!;
  // Walk enclosing scopes for local/sibling definitions/packages and imported members first
  let curScopeId = scopeId;
  let guard = 0;
  const visitedScopes = new Set<number>();
  while (curScopeId !== null && guard++ < 64 && !visitedScopes.has(curScopeId)) {
    visitedScopes.add(curScopeId);
    const scopeSym = db.symbol(curScopeId);
    if (!scopeSym) break;
    const children = db.childrenOf(scopeSym.id);
    for (const ch of children) {
      if (
        (ch.kind === "Definition" || ch.kind === "Package" || ch.kind === "Alias") &&
        stripSurroundingQuotes(ch.name) === leafName
      ) {
        return ch;
      }
    }
    let stdlibHit: SymbolEntry | null = null;
    for (const ch of children) {
      if (ch.kind !== "Import" || visitedImpIds.has(ch.id)) continue;
      visitedImpIds.add(ch.id);
      const rawImp = (ch.name || db.childrenOf(ch.id).find((c) => c.kind === "Reference" && c.name)?.name || "").trim();
      if (!rawImp) continue;
      const cleanImp = rawImp.replace(/::\*+$/, "").trim();
      const isWildcard = ch.ruleName === "NamespaceImport" || rawImp.endsWith("::*") || rawImp.endsWith("::**");
      let hit: SymbolEntry | null = null;
      if (isWildcard) {
        const targetPkg =
          resolveDirectImportPkgForDim(db, scopeSym.id, cleanImp) ??
          resolveSimpleOrQualifiedType(db, scopeSym.id, cleanImp, visitedImpIds);
        if (targetPkg) {
          const found = findMemberInSymbolOrSupertypes(db, targetPkg, leafName, new Set<number>(), visitedImpIds);
          if (found && !isStdlibShortUnitEntry(db, found)) hit = found;
        }
      } else {
        const tail = stripSurroundingQuotes(cleanImp.split("::").pop()?.trim() ?? "");
        if (tail === leafName) {
          const memSym =
            resolveDirectImportPkgForDim(db, scopeSym.id, cleanImp) ??
            resolveSimpleOrQualifiedType(db, scopeSym.id, cleanImp, visitedImpIds);
          if (memSym) hit = memSym;
        }
      }
      if (hit) {
        if (!hit.resourceId?.startsWith("sysml2://stdlib/")) return hit;
        if (!stdlibHit) stdlibHit = hit;
      }
    }
    if (stdlibHit) return stdlibHit;
    curScopeId = scopeSym.parentId;
  }

  const all = lookupDimByNameUnquoted(db, leafName).filter(
    (c) =>
      !isStdlibShortUnitEntry(db, c) && c.kind !== "Import" && c.kind !== "Reference" && c.kind !== "Specialization",
  );
  return (
    all.find((c) => c.kind === "Definition" && !c.resourceId?.startsWith("sysml2://stdlib/")) ??
    all.find((c) => c.kind === "Package" && !c.resourceId?.startsWith("sysml2://stdlib/")) ??
    all.find((c) => c.kind === "Definition" && c.resourceId?.startsWith("sysml2://stdlib/omg/")) ??
    all.find((c) => c.kind === "Package" && c.resourceId?.startsWith("sysml2://stdlib/omg/")) ??
    all.find((c) => c.kind === "Definition") ??
    all.find((c) => c.kind === "Package") ??
    all[0] ??
    null
  );
}

/**
 * Resolves a single identifier, qualified name (`Pkg::attr`), or dotted feature chain (`car.mass`, `a.b.c`)
 * starting from `scopeId`, walking enclosing parents, inherited supertypes, imports, and feature types.
 */
function resolveFeatureChainInScope(db: QueryDB, scopeId: number | null, chainPath: string): SymbolEntry | null {
  if (!chainPath) return null;

  // Split into `::` namespace prefix (if any) followed by `.` feature hops
  const dotParts = chainPath.split(".");
  const firstPart = dotParts[0]!;
  const restDots = dotParts
    .slice(1)
    .map((s) => stripSurroundingQuotes(s.trim()))
    .filter(Boolean);

  let current: SymbolEntry | null = null;

  if (firstPart.includes("::")) {
    const qSegs = firstPart
      .split("::")
      .map((s) => stripSurroundingQuotes(s.trim()))
      .filter(Boolean);
    if (qSegs.length > 0) {
      const rootCandidates: SymbolEntry[] = [];
      let curScope = scopeId;
      let guard = 0;
      const isCandidateRoot = (c: SymbolEntry) =>
        c.kind !== "Import" && c.kind !== "Reference" && c.kind !== "Specialization";
      while (curScope !== null && guard++ < 64) {
        const s = db.symbol(curScope);
        if (!s) break;
        if (isCandidateRoot(s) && stripSurroundingQuotes(s.name) === qSegs[0]) rootCandidates.push(s);
        for (const ch of db.childrenOf(s.id)) {
          if (isCandidateRoot(ch) && stripSurroundingQuotes(ch.name) === qSegs[0]) rootCandidates.push(ch);
        }
        curScope = s.parentId;
      }
      const globals = lookupDimByNameUnquoted(db, qSegs[0]!).filter(isCandidateRoot);
      for (const c of globals) {
        if (!c.resourceId?.startsWith("sysml2://stdlib/") && !rootCandidates.some((r) => r.id === c.id)) {
          rootCandidates.push(c);
        }
      }
      for (const c of globals) {
        if (c.resourceId?.startsWith("sysml2://stdlib/omg/") && !rootCandidates.some((r) => r.id === c.id)) {
          rootCandidates.push(c);
        }
      }
      for (const c of globals) {
        if (!rootCandidates.some((r) => r.id === c.id)) rootCandidates.push(c);
      }
      for (const root of rootCandidates) {
        let step: SymbolEntry | null = root;
        for (let i = 1; i < qSegs.length && step; i++) {
          step = findMemberInSymbolOrSupertypes(db, step, qSegs[i]!);
        }
        if (step) {
          current = step;
          break;
        }
      }
    }
  } else {
    const rootName = stripSurroundingQuotes(firstPart.trim());
    // 1. Walk enclosing scopes + inherited supertypes + imports
    let curScope = scopeId;
    let guard = 0;
    while (curScope !== null && guard++ < 64 && !current) {
      const scopeSym = db.symbol(curScope);
      if (!scopeSym) break;
      current = findMemberInSymbolOrSupertypes(db, scopeSym, rootName);
      if (current) break;

      // Check imports in this scope
      for (const ch of db.childrenOf(scopeSym.id)) {
        if (ch.kind === "Import" && ch.name) {
          const imp = ch.name.replace(/::\*+$/, "");
          const pkgName = imp.split("::").pop() || imp;
          for (const pkg of lookupDimByNameUnquoted(db, pkgName)) {
            const member = findMemberInSymbolOrSupertypes(db, pkg, rootName);
            if (member && !isStdlibShortUnitEntry(db, member)) {
              current = member;
              break;
            }
          }
          if (current) break;
        }
      }
      curScope = scopeSym.parentId;
    }

    // 2. Fallback to workspace index (filtering out stdlib short unit symbols & preferring non-stdlib usages/defs)
    if (!current) {
      const candidates = lookupDimByNameUnquoted(db, rootName).filter(
        (c) =>
          !isStdlibShortUnitEntry(db, c) &&
          c.kind !== "Import" &&
          c.kind !== "Specialization" &&
          c.kind !== "Reference",
      );
      current = candidates.find((c) => !c.resourceId?.startsWith("sysml2://stdlib/")) ?? candidates[0] ?? null;
    }
  }

  if (!current) return null;

  // Traverse remaining `.` feature chain hops (`car` -> `mass` -> ...)
  for (const seg of restDots) {
    const next = findMemberInSymbolOrSupertypes(db, current, seg);
    if (!next) return null;
    current = next;
  }

  return current;
}

function isReturnParamChild(db: QueryDB, owner: SymbolEntry, child: SymbolEntry): boolean {
  if (
    child.name === "return" ||
    child.ruleName === "ReturnParameterMember" ||
    child.metadata?.["direction"] === "out" ||
    child.metadata?.["direction"] === "return"
  ) {
    return true;
  }
  const before = db.cstText(Math.max(owner.startOffset, child.startOffset - 16), child.startOffset, owner);
  return Boolean(before && /\breturn\s*$/.test(before));
}

function resolveSymbolResultDimension(
  db: QueryDB,
  entry: SymbolEntry,
  visited = new Set<number>(),
): DimensionVector | null {
  if (visited.has(entry.id)) return null;
  visited.add(entry.id);

  // 1. Direct OwnedFeatureTyping, ConjugatedPortTyping, or metadata.typeSpecifier
  for (const child of db.childrenOf(entry.id)) {
    if ((child.ruleName === "OwnedFeatureTyping" || child.ruleName === "ConjugatedPortTyping") && child.name) {
      const before = db.cstText(Math.max(entry.startOffset, child.startOffset - 24), child.startOffset, entry);
      if (before && /\bfeatured\s+by\s*$/.test(before)) continue;
      const cleanTypeName = stripLeadingChars(child.name.trim(), "~").trim();
      if (!cleanTypeName) continue;
      const dim = resolveTypeDimension(db, cleanTypeName);
      if (dim) return dim;
      const typeSym = resolveSimpleOrQualifiedType(db, entry.parentId, cleanTypeName);
      if (typeSym) {
        const symDim = resolveTypeDimension(db, typeSym) ?? resolveSymbolResultDimension(db, typeSym, visited);
        if (symDim) return symDim;
      }
    }
  }
  if (entry.metadata?.["typeSpecifier"]) {
    const spec = String(entry.metadata["typeSpecifier"]);
    const dim = resolveTypeDimension(db, spec);
    if (dim) return dim;
  }
  if (entry.resourceId?.startsWith("sysml2://stdlib/")) {
    const rawOrdered = entry.metadata?.["isOrdered"];
    if (
      typeof rawOrdered === "string" &&
      rawOrdered !== "ordered" &&
      rawOrdered !== "nonunique" &&
      /^[A-Za-z_][A-Za-z0-9_:]*$/.test(rawOrdered.trim())
    ) {
      const dim = resolveTypeDimension(db, rawOrdered.trim());
      if (dim) return dim;
    }
  }

  // 1b. Follow AliasMember / Alias (`alias time for duration;`)
  if ((entry.kind === "Alias" || entry.ruleName === "AliasMember") && entry.inherits && entry.inherits.length > 0) {
    for (const aliasTargetName of entry.inherits) {
      const cleanAlias = stripSurroundingQuotes(aliasTargetName.trim());
      if (!cleanAlias) continue;
      const directDim = resolveTypeDimension(db, cleanAlias);
      if (directDim && !isDimensionless(directDim)) return directDim;
      const aliasTarget = resolveFeatureChainInScope(db, entry.parentId, cleanAlias);
      if (aliasTarget) {
        const targetDim = resolveSymbolResultDimension(db, aliasTarget, visited);
        if (targetDim && !isDimensionless(targetDim)) return targetDim;
      }
    }
  }

  // 2. If CalculationDefinition / CalculationUsage, check return parameter (`out` / `return` / ReturnParameterMember)
  for (const child of db.childrenOf(entry.id)) {
    if (isReturnParamChild(db, entry, child)) {
      const retDim = resolveSymbolResultDimension(db, child, visited);
      if (retDim) return retDim;
    }
  }

  // 2b. If entry itself is an untyped return parameter of a CalculationUsage (e.g. `calc vel : Velocity { ... return v; }`)
  if (entry.parentId !== null) {
    const parentSym = db.symbol(entry.parentId);
    if (parentSym && (parentSym.ruleName === "CalculationUsage" || parentSym.ruleName === "KermlCalculationUsage")) {
      if (isReturnParamChild(db, parentSym, entry)) {
        const parentDim = resolveSymbolResultDimension(db, parentSym, visited);
        if (parentDim) return parentDim;
      }
    }
  }

  // 3. Follow redefinition / subsetting (`attribute :>> mass = ...`) to inherit the base feature's dimension
  let inheritedDim: DimensionVector | null = null;
  for (const child of db.childrenOf(entry.id)) {
    if ((child.ruleName === "OwnedRedefinition" || child.ruleName === "OwnedSubsetting") && child.name) {
      const target = resolveFeatureChainInScope(db, entry.parentId, child.name);
      if (target) {
        const candDim = resolveSymbolResultDimension(db, target, visited);
        if (candDim && !isDimensionless(candDim)) return candDim;
        if (candDim && !inheritedDim) inheritedDim = candDim;
      }
    }
  }

  // 3b. Infer dimension from explicit FeatureValue expression when no non-dimensionless declared type exists
  // (e.g. `timePerDistance :> scalarQuantities = time / distance;`)
  if (entry.kind === "Usage") {
    const cst = db.cstNode(entry.id) as SysmlCstNode | null | undefined;
    if (cst) {
      let exprNode: SysmlCstNode | null | undefined = null;
      for (const child of cst.children || []) {
        if (child.type === "FeatureValue" || child.type === "_ValuePart" || child.type === "ValuePart") {
          exprNode =
            child.children?.find((c: SysmlCstNode) => c.type === "OwnedExpression") ||
            child.childForFieldName?.("ownedRelatedElement") ||
            child;
          break;
        }
      }
      if (exprNode) {
        const valRes = inferExpressionDimension(db, exprNode, entry.parentId ?? entry.id);
        if (!valRes.error && valRes.dimension && !isDimensionless(valRes.dimension)) {
          return valRes.dimension;
        }
      }
    }
  }

  if (inheritedDim) return inheritedDim;

  // 4. If entry itself is a Definition (e.g., AttributeDefinition), resolve directly
  if (entry.kind === "Definition") {
    return resolveTypeDimension(db, entry);
  }

  return null;
}

/**
 * Infers the dimension of a unit expression (e.g. `kg`, `m/s`, `m²`, `m^2`).
 */
export function inferUnitDimension(
  db: QueryDB,
  node: SysmlCstNode | null | undefined,
  scopeId?: number | null,
): DimensionInferenceResult {
  if (!node) return { dimension: DIMENSIONLESS };

  switch (node.type) {
    case "UnitBinaryExpression": {
      const left = node.childForFieldName ? node.childForFieldName("left") : node.children?.[0];
      const opNode = node.childForFieldName ? node.childForFieldName("operator") : node.children?.[1];
      const right = node.childForFieldName ? node.childForFieldName("right") : node.children?.[2];

      const leftRes = inferUnitDimension(db, left, scopeId);
      if (leftRes.error) return leftRes;
      const rightRes = inferUnitDimension(db, right, scopeId);
      if (rightRes.error) return rightRes;

      const op = opNode?.text?.trim() || "*";
      const leftDim = leftRes.dimension || DIMENSIONLESS;
      const rightDim = rightRes.dimension || DIMENSIONLESS;

      if (op === "/") {
        return { dimension: subtractDimensions(leftDim, rightDim) };
      } else {
        return { dimension: addDimensions(leftDim, rightDim) };
      }
    }

    case "UnitExponentExpression": {
      const base = node.childForFieldName ? node.childForFieldName("base") : node.children?.[0];
      const expNodes = node.childrenForFieldName ? node.childrenForFieldName("exponent") : [];
      const expNode = node.childForFieldName ? node.childForFieldName("exponent") : node.children?.[2];

      const baseRes = inferUnitDimension(db, base, scopeId);
      if (baseRes.error) return baseRes;
      const baseDim = baseRes.dimension || DIMENSIONLESS;

      let expText =
        expNodes.length > 0 ? expNodes.map((c) => c.text?.trim() || "").join("") : expNode?.text?.trim() || "";
      if (!expText || expText === "-") {
        const fullText = node.text?.trim() || "";
        const caretIdx = fullText.indexOf("^");
        const starStarIdx = fullText.indexOf("**");
        if (caretIdx !== -1) expText = fullText.slice(caretIdx + 1).trim();
        else if (starStarIdx !== -1) expText = fullText.slice(starStarIdx + 2).trim();
      }
      const expVal = parseInt(expText || "1", 10);
      if (!isNaN(expVal)) {
        return { dimension: multiplyDimension(baseDim, expVal) };
      }
      return { dimension: baseDim };
    }

    case "FeatureReferenceExpression":
    default: {
      const cleanedRaw = stripSurroundingQuotes(stripLeadingChars(node.text?.trim(), ":."));
      const normalizedUnit = normalizeUnicodeUnitText(cleanedRaw);
      if (/[*/^()]/.test(normalizedUnit)) {
        const parsed = evalExactUnitText(normalizedUnit, db);
        if (parsed) {
          return { dimension: parsed.dimension };
        }
      }
      const rawText = stripSurroundingQuotes(
        (cleanedRaw.includes("::") ? cleanedRaw.split("::").pop()! : cleanedRaw).split(".")[0]?.trim() ?? "",
      );
      // Handle superscripts directly (e.g. m², m³)
      if (rawText.endsWith("²") || rawText.endsWith("\u00B2")) {
        const baseName = rawText.slice(0, -1);
        const baseDim = KNOWN_DIMENSIONS[baseName] || (scopeId ? resolveTypeDimension(db, baseName) : null);
        if (baseDim) return { dimension: multiplyDimension(baseDim, 2) };
      } else if (rawText.endsWith("³") || rawText.endsWith("\u00B3")) {
        const baseName = rawText.slice(0, -1);
        const baseDim = KNOWN_DIMENSIONS[baseName] || (scopeId ? resolveTypeDimension(db, baseName) : null);
        if (baseDim) return { dimension: multiplyDimension(baseDim, 3) };
      }

      if (KNOWN_DIMENSIONS[rawText]) {
        return { dimension: KNOWN_DIMENSIONS[rawText] };
      }

      const typeDim = resolveTypeDimension(db, cleanedRaw || rawText);
      if (typeDim) {
        return { dimension: typeDim };
      }

      for (const child of node.children || []) {
        if (child.type === "(" || child.type === ")") continue;
        const res = inferUnitDimension(db, child, scopeId);
        if (res.error || (res.dimension && !isDimensionless(res.dimension))) return res;
      }
      return { dimension: DIMENSIONLESS };
    }
  }
}

/**
 * Multiplier mapping unit symbols/names to coherent SI base units (`m`, `kg`, `s`, `A`, `K`, `mol`, `cd`).
 */
export const UNIT_SI_SCALE_FACTORS: Record<string, number> = {
  // Base SI units (coherent scale = 1)
  m: 1,
  Metre: 1,
  Meter: 1,
  kg: 1,
  Kilogram: 1,
  s: 1,
  Second: 1,
  A: 1,
  Ampere: 1,
  K: 1,
  Kelvin: 1,
  mol: 1,
  Mole: 1,
  cd: 1,
  Candela: 1,

  // Coherent SI derived units
  N: 1,
  Newton: 1,
  Pa: 1,
  Pascal: 1,
  J: 1,
  Joule: 1,
  W: 1,
  Watt: 1,
  V: 1,
  Volt: 1,
  Ohm: 1,
  Ω: 1,
  Hz: 1,
  Hertz: 1,
  C: 1,
  Coulomb: 1,
  F: 1,
  Farad: 1,
  S: 1,
  Siemens: 1,
  Wb: 1,
  Weber: 1,
  T: 1,
  Tesla: 1,
  H: 1,
  Henry: 1,
  lm: 1,
  Lumen: 1,
  lx: 1,
  Lux: 1,
  Bq: 1,
  Becquerel: 1,
  Gy: 1,
  Gray: 1,
  Sv: 1,
  Sievert: 1,
  kat: 1,
  Katal: 1,
  "m²": 1,
  m2: 1,
  "m³": 1,
  m3: 1,

  // Length
  km: 1e3,
  cm: 1e-2,
  mm: 1e-3,
  um: 1e-6,
  µm: 1e-6,
  nm: 1e-9,
  ft: 0.3048,
  in: 0.0254,
  yd: 0.9144,
  mi: 1609.344,

  // Mass (coherent SI base is kg = 1)
  g: 1e-3,
  Gram: 1e-3,
  mg: 1e-6,
  ug: 1e-9,
  µg: 1e-9,
  t: 1e3,
  lb: 0.45359237,

  // Time
  ms: 1e-3,
  us: 1e-6,
  µs: 1e-6,
  ns: 1e-9,
  min: 60,
  h: 3600,
  hr: 3600,

  // Current
  mA: 1e-3,
  uA: 1e-6,
  kA: 1e3,

  // Voltage
  mV: 1e-3,
  kV: 1e3,
  MV: 1e6,

  // Power
  mW: 1e-3,
  kW: 1e3,
  MW: 1e6,
  GW: 1e9,

  // Energy
  mJ: 1e-3,
  kJ: 1e3,
  MJ: 1e6,
  GJ: 1e9,

  // Force
  mN: 1e-3,
  kN: 1e3,
  MN: 1e6,
  lbf: 4.4482216152605,

  // Pressure
  kPa: 1e3,
  MPa: 1e6,
  GPa: 1e9,
  bar: 1e5,
  mbar: 1e2,
  psi: 6894.757293168,

  // Frequency
  kHz: 1e3,
  MHz: 1e6,
  GHz: 1e9,
};

/**
 * Computes the multiplicative scale factor converting a unit CST subtree to coherent SI base units.
 * Returns `null` if any unit symbol is unknown or cannot be statically scaled.
 */
export function computeUnitScaleFactor(node: SysmlCstNode | null | undefined): number | null {
  if (!node) return null;

  switch (node.type) {
    case "UnitBinaryExpression": {
      const left = node.childForFieldName ? node.childForFieldName("left") : node.children?.[0];
      const opNode = node.childForFieldName ? node.childForFieldName("operator") : node.children?.[1];
      const right = node.childForFieldName ? node.childForFieldName("right") : node.children?.[2];
      const leftScale = computeUnitScaleFactor(left);
      const rightScale = computeUnitScaleFactor(right);
      if (leftScale === null || rightScale === null) return null;
      const op = opNode?.text?.trim() || "*";
      if (op === "/") {
        return rightScale === 0 ? null : leftScale / rightScale;
      }
      return leftScale * rightScale;
    }

    case "UnitExponentExpression": {
      const base = node.childForFieldName ? node.childForFieldName("base") : node.children?.[0];
      const expNodes = node.childrenForFieldName ? node.childrenForFieldName("exponent") : [];
      const expNode = node.childForFieldName ? node.childForFieldName("exponent") : node.children?.[2];
      const baseScale = computeUnitScaleFactor(base);
      if (baseScale === null) return null;

      let expText =
        expNodes.length > 0 ? expNodes.map((c) => c.text?.trim() || "").join("") : expNode?.text?.trim() || "";
      if (!expText || expText === "-") {
        const fullText = node.text?.trim() || "";
        const caretIdx = fullText.indexOf("^");
        const starStarIdx = fullText.indexOf("**");
        if (caretIdx !== -1) expText = fullText.slice(caretIdx + 1).trim();
        else if (starStarIdx !== -1) expText = fullText.slice(starStarIdx + 2).trim();
      }
      const expVal = parseInt(expText || "1", 10);
      if (isNaN(expVal)) return null;
      return Math.pow(baseScale, expVal);
    }

    case "FeatureReferenceExpression":
    default: {
      const cleanedRaw = stripLeadingChars(node.text?.trim(), ":.");
      const rawText =
        (cleanedRaw.includes("::") ? cleanedRaw.split("::").pop()! : cleanedRaw).split(".")[0]?.trim() ?? "";
      if (rawText.endsWith("²") || rawText.endsWith("\u00B2")) {
        const baseScale = UNIT_SI_SCALE_FACTORS[rawText.slice(0, -1)];
        if (baseScale !== undefined) return baseScale * baseScale;
      } else if (rawText.endsWith("³") || rawText.endsWith("\u00B3")) {
        const baseScale = UNIT_SI_SCALE_FACTORS[rawText.slice(0, -1)];
        if (baseScale !== undefined) return baseScale * baseScale * baseScale;
      }

      if (Object.prototype.hasOwnProperty.call(UNIT_SI_SCALE_FACTORS, rawText)) {
        return UNIT_SI_SCALE_FACTORS[rawText]!;
      }

      for (const child of node.children || []) {
        if (child.type === "(" || child.type === ")") continue;
        const scale = computeUnitScaleFactor(child);
        if (scale !== null) return scale;
      }
      return null;
    }
  }
}

/**
 * Exact rational multiplier mapping unit symbols/names to coherent SI base units
 * (`m`, `kg`, `s`, `A`, `K`, `mol`, `cd`).
 */
export const UNIT_EXACT_SI_SCALE: Record<string, Rational> = (() => {
  const out: Record<string, Rational> = {};
  for (const [k, v] of Object.entries(UNIT_SI_SCALE_FACTORS)) {
    out[k] = Rational.fromNumber(v);
  }
  out["d"] = new Rational(86400n, 1n, true);
  out["day"] = new Rational(86400n, 1n, true);
  out["hr"] = new Rational(3600n, 1n, true);
  out["h"] = new Rational(3600n, 1n, true);
  out["min"] = new Rational(60n, 1n, true);
  return out;
})();

export interface ExactUnitInfo {
  dimension: DimensionVector;
  scale: Rational;
  display: string;
}

const EXACT_UNIT_DIM_ALIASES: Record<string, DimensionVector> = {
  d: TIME,
  day: TIME,
  hr: TIME,
  yd: LENGTH,
  mi: LENGTH,
  µm: LENGTH,
  µg: MASS,
  µs: TIME,
  GJ: ENERGY,
  mbar: PRESSURE,
};

function lookupExactBaseUnit(rawSym: string, db?: QueryDB): { dimension: DimensionVector; scale: Rational } | null {
  const sym = stripSurroundingQuotes(stripLeadingChars(rawSym.trim(), ":."));
  const shortSym = (sym.includes("::") ? sym.split("::").pop()! : sym).split(".")[0]?.trim() ?? "";
  if (!shortSym) return null;

  if (shortSym.endsWith("²") || shortSym.endsWith("\u00B2")) {
    const base = lookupExactBaseUnit(shortSym.slice(0, -1), db);
    if (base) return { dimension: multiplyDimension(base.dimension, 2), scale: base.scale.pow(2) };
  }
  if (shortSym.endsWith("³") || shortSym.endsWith("\u00B3")) {
    const base = lookupExactBaseUnit(shortSym.slice(0, -1), db);
    if (base) return { dimension: multiplyDimension(base.dimension, 3), scale: base.scale.pow(3) };
  }

  const dim = KNOWN_DIMENSIONS[shortSym] ?? EXACT_UNIT_DIM_ALIASES[shortSym];
  const scale = Object.prototype.hasOwnProperty.call(UNIT_EXACT_SI_SCALE, shortSym)
    ? UNIT_EXACT_SI_SCALE[shortSym]!
    : undefined;
  if (dim && scale) {
    return { dimension: dim, scale };
  }

  // Fallback: inspect stdlib `unitConversion` / `ConversionByConvention` / `MeasurementReferences` in QueryDB
  if (db) {
    const matches = db.byName(shortSym);
    for (const m of matches) {
      const text = db.cstText(m.startOffset, m.endOffset, m) ?? "";
      const convMatch = text.match(
        /unitConversion\s*(?:\(|=)\s*([+-]?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)\s*\*\s*([A-Za-z_][A-Za-z0-9_]*)/,
      );
      if (convMatch) {
        const factor = Rational.fromDecimalString(convMatch[1]!);
        const refUnit = lookupExactBaseUnit(convMatch[2]!, undefined);
        if (refUnit) {
          return { dimension: refUnit.dimension, scale: factor.mul(refUnit.scale) };
        }
      }
      // Support `ConversionByConvention` (`attribute :>> referenceUnit = ...; attribute :>> conversionFactor = ...;`)
      let refUnitName: string | null = null;
      let convFactorText: string | null = null;
      for (const child of db.childrenOf(m.id)) {
        const cText = db.cstText(child.startOffset, child.endOffset, child) ?? "";
        const refM = cText.match(/referenceUnit\s*=\s*([A-Za-z_][A-Za-z0-9_:]*)/);
        if (refM) refUnitName = refM[1]!;
        const facM = cText.match(/conversionFactor\s*=\s*([+-]?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)/);
        if (facM) convFactorText = facM[1]!;
      }
      if (!refUnitName || !convFactorText) {
        const inlineRef = text.match(/referenceUnit\s*=\s*([A-Za-z_][A-Za-z0-9_:]*)/);
        const inlineFac = text.match(/conversionFactor\s*=\s*([+-]?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)/);
        if (inlineRef) refUnitName = inlineRef[1]!;
        if (inlineFac) convFactorText = inlineFac[1]!;
      }
      if (refUnitName && convFactorText) {
        const factor = Rational.fromDecimalString(convFactorText);
        const refUnit = lookupExactBaseUnit(refUnitName, undefined);
        if (refUnit) {
          return { dimension: refUnit.dimension, scale: factor.mul(refUnit.scale) };
        }
      }
      const resolvedDim = resolveTypeDimension(db, m);
      if (resolvedDim && scale) {
        return { dimension: resolvedDim, scale };
      }
    }
  }
  return null;
}

const SUPERSCRIPT_CHAR_MAP: Record<string, string> = {
  "⁺": "+",
  "⁻": "-",
  "⁰": "0",
  "¹": "1",
  "²": "2",
  "³": "3",
  "⁴": "4",
  "⁵": "5",
  "⁶": "6",
  "⁷": "7",
  "⁸": "8",
  "⁹": "9",
};

function normalizeUnicodeUnitText(unitText: string): string {
  return unitText
    .replace(/[⋅·∙×]/g, "*")
    .replace(/÷/g, "/")
    .replace(/−/g, "-")
    .replace(/[⁺⁻⁰¹²³⁴⁵⁶⁷⁸⁹]+/g, (seq) => `^${Array.from(seq, (ch) => SUPERSCRIPT_CHAR_MAP[ch] ?? ch).join("")}`);
}

function evalExactUnitText(unitText: string, db?: QueryDB): { dimension: DimensionVector; scale: Rational } | null {
  const s = normalizeUnicodeUnitText(unitText.trim());
  if (!s) return null;

  // Tokenize unit expression supporting `*`, `/`, `^`, `**`, `(`, `)`, integers, and unit symbols
  const toks: string[] = [];
  let i = 0;
  while (i < s.length) {
    const ch = s[i]!;
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    if (s.startsWith("**", i)) {
      toks.push("**");
      i += 2;
      continue;
    }
    if ("*/^()+-".includes(ch)) {
      toks.push(ch);
      i++;
      continue;
    }
    if (ch === "'" || ch === '"') {
      const q = ch;
      let j = i + 1;
      while (j < s.length && s[j] !== q) j++;
      toks.push(s.slice(i, j + 1));
      i = j + 1;
      continue;
    }
    let j = i;
    while (j < s.length && !/[\s*/^()+-]/.test(s[j]!)) j++;
    toks.push(s.slice(i, j));
    i = j;
  }

  let pos = 0;
  const peek = (): string | undefined => toks[pos];
  const next = (): string | undefined => toks[pos++];

  function parseMulDiv(): { dimension: DimensionVector; scale: Rational } | null {
    let left = parsePow();
    if (!left) return null;
    while (peek() === "*" || peek() === "/") {
      const op = next()!;
      const right = parsePow();
      if (!right) return null;
      if (op === "*") {
        left = {
          dimension: addDimensions(left.dimension, right.dimension),
          scale: left.scale.mul(right.scale),
        };
      } else {
        if (right.scale.isZero()) return null;
        left = {
          dimension: subtractDimensions(left.dimension, right.dimension),
          scale: left.scale.div(right.scale),
        };
      }
    }
    return left;
  }

  function parsePow(): { dimension: DimensionVector; scale: Rational } | null {
    const base = parseAtom();
    if (!base) return null;
    if (peek() === "^" || peek() === "**") {
      next();
      let sign = 1;
      if (peek() === "-") {
        next();
        sign = -1;
      } else if (peek() === "+") {
        next();
      }
      const expTok = next();
      if (!expTok || !/^\d+$/.test(expTok)) return null;
      const exp = sign * parseInt(expTok, 10);
      return {
        dimension: multiplyDimension(base.dimension, exp),
        scale: base.scale.pow(exp),
      };
    }
    return base;
  }

  function parseAtom(): { dimension: DimensionVector; scale: Rational } | null {
    const t = peek();
    if (!t) return null;
    if (t === "(") {
      next();
      const inner = parseMulDiv();
      if (peek() === ")") next();
      return inner;
    }
    next();
    if (/^\d+$/.test(t)) {
      return { dimension: DIMENSIONLESS, scale: Rational.fromDecimalString(t) };
    }
    return lookupExactBaseUnit(t, db);
  }

  const res = parseMulDiv();
  if (!res || pos < toks.length) return null;
  return res;
}

/**
 * Computes exact SI dimension vector and exact Rational scale factor from a unit CST node or unit text.
 */
export function computeExactUnitScale(
  nodeOrText: SysmlCstNode | string | null | undefined,
  db?: QueryDB,
): ExactUnitInfo | null {
  if (!nodeOrText) return null;
  if (typeof nodeOrText === "string") {
    const display = nodeOrText.trim();
    const res = evalExactUnitText(display, db);
    return res ? { ...res, display } : null;
  }
  const display = nodeOrText.text?.trim() ?? "";
  if (!display) return null;
  const res = evalExactUnitText(display, db);
  return res ? { ...res, display } : null;
}
