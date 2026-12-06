// SPDX-License-Identifier: AGPL-3.0-or-later

import { type DAEBuilder, ExprKind, UnaryOp } from "../wasm_dae.js";
import type { PrinterState, Writer } from "./types.js";

/**
 * Computes a structural sorting rank for an expression node used when canonicalizing
 * commutative/associative operands.
 */
export function getExprRank(arena: DAEBuilder, id: number): number {
  if (id < 0) return 99;
  switch (arena.getExprKind(id)) {
    case ExprKind.Call:
    case ExprKind.Der:
    case ExprKind.Pre:
      return 5;
    case ExprKind.IntLiteral:
    case ExprKind.RealLiteral:
    case ExprKind.BoolLiteral:
    case ExprKind.StringLiteral:
    case ExprKind.EnumLiteral:
      return 10;
    case ExprKind.Name:
    case ExprKind.Subscript:
      return 20;
    case ExprKind.Binary:
    case ExprKind.Unary:
    case ExprKind.Negate:
      return 30;
    default:
      return 40;
  }
}

/**
 * Returns a lightweight string representation of simple expressions (names, literals, `der`)
 * for lexicographical tie-breaking during operand sorting.
 */
export function getExprStringFallback(arena: DAEBuilder, id: number): string {
  if (id < 0) return "";
  switch (arena.getExprKind(id)) {
    case ExprKind.Name:
      return arena.interner.resolve(arena.getExprData1(id)) ?? "";
    case ExprKind.EnumLiteral:
      return arena.interner.resolve(arena.getExprLeft(id)) ?? "";
    case ExprKind.IntLiteral:
      return String(arena.getExprData1(id));
    case ExprKind.RealLiteral:
      return String(arena.getExprRealValue(id));
    case ExprKind.BoolLiteral:
      return arena.getExprData1(id) !== 0 ? "true" : "false";
    case ExprKind.StringLiteral:
      return arena.interner.resolve(arena.getExprData1(id)) ?? "";
    case ExprKind.Der:
      return `der(${getExprStringFallback(arena, arena.getExprData1(id))})`;
    default:
      return "";
  }
}

/**
 * Check if an expression is a numeric literal (Int or Real).
 */
export function isNumericLiteral(arena: DAEBuilder, id: number): boolean {
  if (id < 0) return false;
  const k = arena.getExprKind(id);
  return k === ExprKind.IntLiteral || k === ExprKind.RealLiteral;
}

/**
 * Check if an expression is a negated numeric literal (Negate(lit) or Unary(Negate, lit)).
 */
export function isNegatedLiteral(arena: DAEBuilder, id: number): boolean {
  if (id < 0) return false;
  const k = arena.getExprKind(id);
  if (k === ExprKind.Negate) return isNumericLiteral(arena, arena.getExprLeft(id));
  if (k === ExprKind.Unary && (arena.getExprData1(id) as UnaryOp) === UnaryOp.Negate) {
    return isNumericLiteral(arena, arena.getExprLeft(id));
  }
  return false;
}

/**
 * Get the numeric value of a literal expression (Int or Real).
 */
export function getNumericValue(arena: DAEBuilder, id: number): number {
  if (arena.getExprKind(id) === ExprKind.IntLiteral) return arena.getExprData1(id);
  return arena.getExprRealValue(id);
}

/**
 * Print a real value in OMC canonical format.
 */
export function printRealValue(out: Writer, v: number): void {
  if (v === 0) {
    out.write("0.0");
    return;
  }
  if (Number.isInteger(v) && Math.abs(v) < 1e7) {
    out.write(v.toFixed(1));
    return;
  }
  let s: string;
  if (Number.isInteger(v) && Math.abs(v) >= 1e7) s = v.toExponential();
  else if (!Number.isInteger(v) && Math.abs(v) >= 1e6) s = v.toExponential();
  else if (Math.abs(v) < 0.001 && Math.abs(v) > 0) s = v.toExponential();
  else s = v.toString();
  out.write(s.replace(/e\+/g, "e"));
}

/**
 * Print a real literal in OMC canonical format matching `ExprKind.RealLiteral` output.
 */
export function printOmcRealValue(out: Writer, v: number): void {
  if (v === 0) {
    out.write("0.0");
    return;
  }
  if (
    Number.isInteger(v) &&
    (Math.abs(v) < 1e4 ||
      (Math.abs(v) < 1e5 && Math.abs(v) % 10000 !== 0) ||
      (Math.abs(v) >= 1e5 && Math.abs(v) < 1e6 && Math.abs(v) % 100000 !== 0))
  ) {
    out.write(v.toFixed(1));
    return;
  }
  let s: string;
  if (Number.isInteger(v) && (Math.abs(v) >= 1e5 || (Math.abs(v) >= 1e4 && Math.abs(v) % 10000 === 0))) {
    s = v.toExponential();
  } else if (!Number.isInteger(v) && Math.abs(v) >= 1e6) s = v.toExponential();
  else if (Math.abs(v) < 0.001 && Math.abs(v) > 0) s = v.toExponential().replace(/^(-?\d)\.((\d)\3{14})\3e/, "$1.$2e");
  else s = v.toString();
  out.write(s.replace(/e\+/g, "e"));
}

const TARGET_PACKAGE_PREFIXES = [
  "Modelica.Fluid.",
  "Modelica.Mechanics.",
  "Modelica.Mechanics.MultiBody.",
  "Modelica.Electrical.",
  "Modelica.Electrical.Machines.",
];

function getArenaPrefixes(state: PrinterState): Set<string> {
  if (state.arenaPrefixes) return state.arenaPrefixes;
  const prefixes = new Set<string>();
  const addFromName = (raw: string | null | undefined) => {
    if (!raw) return;
    const clean = raw.startsWith(".") ? raw.slice(1) : raw;
    for (const p of TARGET_PACKAGE_PREFIXES) {
      if (clean.startsWith(p)) prefixes.add(p);
    }
  };
  const a = state.arena;
  addFromName(a.name);
  for (const k of a.functions.keys()) {
    if (typeof k === "string") addFromName(k);
  }
  for (const fn of a.functions.values()) {
    addFromName(fn.name);
  }
  for (let i = 0; i < a.varCount; i++) {
    addFromName(a.getVarCustomType(i));
  }
  state.arenaPrefixes = prefixes;
  return prefixes;
}

/**
 * Normalizes internal Modelica function FQN prefixes to match OpenModelica's canonical
 * package paths (e.g. `Modelica.Electrical.Analog.Examples.*.Semiconductors.*` ->
 * `Modelica.Electrical.Analog.Semiconductors.*`).
 */
export function normalizeOmcFunctionName(state: PrinterState, fname: string): string {
  if (!state.omcCompatibility || state.isOldFrontend || !fname) return fname;
  const semiMatch = fname.match(/^Modelica\.Electrical\.Analog\.(?:[^.]+\.)+Semiconductors\.([A-Za-z_][A-Za-z0-9_]*)$/);
  if (semiMatch) {
    return `Modelica.Electrical.Analog.Semiconductors.${semiMatch[1]}`;
  }
  const prefixes = getArenaPrefixes(state);
  if (fname === "Utilities.checkBoundary" && prefixes.has("Modelica.Fluid.")) {
    return "Modelica.Fluid.Utilities.checkBoundary";
  }
  if (!fname.startsWith("Modelica.")) {
    if (fname.startsWith("Frames.") && prefixes.has("Modelica.Mechanics.MultiBody.")) {
      return `Modelica.Mechanics.MultiBody.${fname}`;
    }
    if (fname.startsWith("MultiBody.") && prefixes.has("Modelica.Mechanics.")) {
      return `Modelica.Mechanics.${fname}`;
    }
    if (fname.startsWith("Machines.") && prefixes.has("Modelica.Electrical.")) {
      return `Modelica.Electrical.${fname}`;
    }
  }
  return fname;
}

/**
 * Formats an expression node into a standalone string without writing to the primary output stream.
 */
export function printExprToString(
  state: PrinterState,
  id: number,
  printExprFn: (state: PrinterState, exprId: number) => void,
): string {
  const prev = state.out;
  let buf = "";
  state.out = {
    write: (s: string) => {
      buf += s;
    },
  };
  printExprFn(state, id);
  state.out = prev;
  return buf;
}
