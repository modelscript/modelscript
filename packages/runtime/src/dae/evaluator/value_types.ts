// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Core value types and array/sequence utility helpers for arena expression evaluation.
 */

import type { DAEBuilder } from "../wasm_dae.js";

/** Minimal CST node shape used for enumeration literal extraction. */
export interface CstNodeLike {
  type?: string | undefined;
  text?: string | undefined;
  children?: CstNodeLike[] | undefined;
}

/** A record/object value produced by evaluating an ExprKind.Object expression. */
export interface ArenaObjectValue {
  readonly __kind: "object";
  readonly fields: Map<string, ArenaValue>;
}

export type ArenaValue = number | boolean | string | ArenaValue[] | ArenaObjectValue;

/** Type guard: is this ArenaValue a record/object? */
export function isArenaObject(v: ArenaValue): v is ArenaObjectValue {
  return typeof v === "object" && v !== null && !Array.isArray(v) && (v as ArenaObjectValue).__kind === "object";
}

export function getSequenceElements(
  dae: DAEBuilder,
  baseExprId: number,
  count: number,
  firstElement: number,
): number[] {
  if (count === 0) return [];
  const elements = [firstElement];
  for (let i = 1; i < count; i++) {
    const tupleId = baseExprId + i;
    elements.push(dae.getExprLeft(tupleId));
  }
  return elements;
}

/** Flatten a nested ArenaValue array into a 1D list of leaf values. */
export function flattenArenaArray(val: ArenaValue): ArenaValue[] {
  if (!Array.isArray(val)) return [val];
  const result: ArenaValue[] = [];
  for (const el of val) result.push(...flattenArenaArray(el));
  return result;
}

/** Get the shape (dimension extents) of a nested ArenaValue array. */
export function getArenaArrayShape(val: ArenaValue): number[] {
  if (!Array.isArray(val)) return [];
  const shape = [val.length];
  if (val.length > 0 && Array.isArray(val[0])) {
    shape.push(...getArenaArrayShape(val[0]));
  }
  return shape;
}

/** Build a filled array with the given shape and fill value. */
export function buildArenaFilledArray(shape: number[], value: ArenaValue): ArenaValue[] {
  if (shape.length === 0) return [];
  const n = shape[0];
  if (n === undefined || n < 0 || n > 1_000_000 || !Number.isInteger(n)) return [];
  if (shape.length === 1) {
    return Array(n).fill(value) as ArenaValue[];
  }
  const rest = shape.slice(1);
  const result: ArenaValue[] = [];
  for (let i = 0; i < n; i++) result.push(buildArenaFilledArray(rest, value));
  return result;
}

export function splitTopLevelIndices(text: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let current = "";
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === "(" || ch === "[" || ch === "{") depth++;
    else if (ch === ")" || ch === "]" || ch === "}") depth--;
    if (ch === "," && depth === 0) {
      parts.push(current.trim());
      current = "";
    } else {
      current += ch;
    }
  }
  if (current.trim()) parts.push(current.trim());
  return parts;
}
