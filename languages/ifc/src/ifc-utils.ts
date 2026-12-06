// SPDX-License-Identifier: AGPL-3.0-or-later

import type { IfcParamValue } from "./types.js";

const IFC_GUID_CHARS = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz_$";
const IFC_GUID_CHAR_SET = new Set<number>();
for (let i = 0; i < IFC_GUID_CHARS.length; i++) {
  IFC_GUID_CHAR_SET.add(IFC_GUID_CHARS.charCodeAt(i));
}

function hexDigitValue(code: number): number {
  if (code >= 48 && code <= 57) return code - 48;
  if (code >= 65 && code <= 70) return code - 55;
  if (code >= 97 && code <= 102) return code - 87;
  return -1;
}

function parseHexChunk(str: string, start: number, len: number): number | null {
  if (start + len > str.length) return null;
  let value = 0;
  for (let i = 0; i < len; i++) {
    const d = hexDigitValue(str.charCodeAt(start + i));
    if (d < 0) return null;
    value = value * 16 + d;
  }
  return value;
}

/**
 * Decodes an ISO 10303-21 SPF string literal (handling outer quotes, `''` escapes,
 * `\X2\...\X0\` UTF-16BE, `\X4\...\X0\` UTF-32BE, `\X\HH`, `\S\c`, and `\\` escapes)
 * in a single linear pass with zero regex backtracking.
 */
export function decodeSpfString(raw: string): string {
  let inner = raw;
  const trimmed = raw.trim();
  if (trimmed.length >= 2 && trimmed.charCodeAt(0) === 39 && trimmed.charCodeAt(trimmed.length - 1) === 39) {
    inner = trimmed.slice(1, -1);
  }

  let out = "";
  let i = 0;
  const len = inner.length;

  while (i < len) {
    const ch = inner.charCodeAt(i);

    // Escaped single quote '' -> '
    if (ch === 39 /* ' */ && i + 1 < len && inner.charCodeAt(i + 1) === 39) {
      out += "'";
      i += 2;
      continue;
    }

    // Backslash directives (\X2\...\X0\, \X4\...\X0\, \X\HH, \S\c, \\)
    if (ch === 92 /* \ */) {
      // \\ -> \
      if (i + 1 < len && inner.charCodeAt(i + 1) === 92) {
        out += "\\";
        i += 2;
        continue;
      }

      // \X2\...\X0\ (UTF-16BE 4-hex-digit code units)
      if (inner.startsWith("\\X2\\", i)) {
        const endMarker = inner.indexOf("\\X0\\", i + 4);
        if (endMarker !== -1) {
          let j = i + 4;
          let decoded = "";
          let valid = (endMarker - j) % 4 === 0;
          while (valid && j + 4 <= endMarker) {
            const unit = parseHexChunk(inner, j, 4);
            if (unit === null) {
              valid = false;
              break;
            }
            decoded += String.fromCharCode(unit);
            j += 4;
          }
          if (valid) {
            out += decoded;
            i = endMarker + 4;
            continue;
          }
        }
      }

      // \X4\...\X0\ (UTF-32BE 8-hex-digit code points)
      if (inner.startsWith("\\X4\\", i)) {
        const endMarker = inner.indexOf("\\X0\\", i + 4);
        if (endMarker !== -1) {
          let j = i + 4;
          let decoded = "";
          let valid = (endMarker - j) % 8 === 0;
          while (valid && j + 8 <= endMarker) {
            const cp = parseHexChunk(inner, j, 8);
            if (cp === null || cp > 0x10ffff) {
              valid = false;
              break;
            }
            decoded += String.fromCodePoint(cp);
            j += 8;
          }
          if (valid) {
            out += decoded;
            i = endMarker + 4;
            continue;
          }
        }
      }

      // \X\HH (single ISO 8859-1 byte)
      if (inner.startsWith("\\X\\", i) && i + 5 <= len) {
        const byteVal = parseHexChunk(inner, i + 3, 2);
        if (byteVal !== null) {
          out += String.fromCharCode(byteVal);
          i += 5;
          continue;
        }
      }

      // \S\c (ISO 8859-1 codepoint + 0x80)
      if (inner.startsWith("\\S\\", i) && i + 4 <= len) {
        out += String.fromCharCode(inner.charCodeAt(i + 3) + 0x80);
        i += 4;
        continue;
      }

      // \N\ -> newline, \T\ -> tab
      if (inner.startsWith("\\N\\", i)) {
        out += "\n";
        i += 3;
        continue;
      }
      if (inner.startsWith("\\T\\", i)) {
        out += "\t";
        i += 3;
        continue;
      }
    }

    out += inner[i]!;
    i++;
  }

  return out;
}

/**
 * Splits a top-level comma-separated ISO 10303-21 SPF argument list
 * in a single linear pass, respecting `'...'` strings (with `''` escapes)
 * and nested parentheses `(...)`.
 */
export function splitSpfArgs(argsRaw: string): string[] {
  if (argsRaw.trim().length === 0) return [];
  const result: string[] = [];
  let depth = 0;
  let inString = false;
  let start = 0;
  const len = argsRaw.length;

  for (let i = 0; i < len; i++) {
    const ch = argsRaw.charCodeAt(i);
    if (ch === 39 /* ' */) {
      if (inString && i + 1 < len && argsRaw.charCodeAt(i + 1) === 39) {
        i++;
        continue;
      }
      inString = !inString;
    } else if (!inString) {
      if (ch === 40 /* ( */) {
        depth++;
      } else if (ch === 41 /* ) */) {
        if (depth > 0) depth--;
      } else if (ch === 44 /* , */ && depth === 0) {
        result.push(argsRaw.slice(start, i).trim());
        start = i + 1;
      }
    }
  }

  result.push(argsRaw.slice(start).trim());
  return result;
}

function isKeywordChar(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 48 && code <= 57) || code === 95;
}

function isDigitChar(code: number): boolean {
  return code >= 48 && code <= 57;
}

/**
 * Checks whether a trimmed token is a valid SPF integer or real literal without regex backtracking.
 * Returns `{ value, isInteger }` or `null`.
 */
function tryParseSpfNumber(s: string): { value: number; isInteger: boolean } | null {
  const len = s.length;
  if (len === 0) return null;
  let i = 0;
  if (s.charCodeAt(i) === 43 /* + */ || s.charCodeAt(i) === 45 /* - */) i++;
  if (i >= len) return null;

  let intDigits = 0;
  while (i < len && isDigitChar(s.charCodeAt(i))) {
    intDigits++;
    i++;
  }
  if (intDigits === 0) return null;

  let isInteger = true;
  if (i < len && s.charCodeAt(i) === 46 /* . */) {
    isInteger = false;
    i++;
    while (i < len && isDigitChar(s.charCodeAt(i))) i++;
  }

  if (i < len && (s.charCodeAt(i) === 101 /* e */ || s.charCodeAt(i) === 69) /* E */) {
    isInteger = false;
    i++;
    if (i < len && (s.charCodeAt(i) === 43 /* + */ || s.charCodeAt(i) === 45) /* - */) i++;
    let expDigits = 0;
    while (i < len && isDigitChar(s.charCodeAt(i))) {
      expDigits++;
      i++;
    }
    if (expDigits === 0) return null;
  }

  if (i !== len) return null;
  const num = Number(s);
  if (!Number.isFinite(num)) return null;
  return { value: num, isInteger };
}

/**
 * Parses a single trimmed or untrimmed ISO 10303-21 SPF parameter token into a structured `IfcParamValue`.
 */
export function parseSpfParam(raw: string): IfcParamValue {
  const s = raw.trim();
  if (s.length === 0 || s === "$") return null;
  if (s === "*") return { kind: "derived" };

  // Entity reference #123
  if (s.charCodeAt(0) === 35 /* # */ && s.length > 1) {
    let allDigits = true;
    for (let i = 1; i < s.length; i++) {
      if (!isDigitChar(s.charCodeAt(i))) {
        allDigits = false;
        break;
      }
    }
    if (allDigits) {
      return { kind: "ref", id: Number.parseInt(s.slice(1), 10), raw: s };
    }
  }

  // String literal '...'
  if (s.length >= 2 && s.charCodeAt(0) === 39 /* ' */ && s.charCodeAt(s.length - 1) === 39) {
    return { kind: "string", value: decodeSpfString(s) };
  }

  // Enumeration / Boolean .VALUE.
  if (s.length >= 3 && s.charCodeAt(0) === 46 /* . */ && s.charCodeAt(s.length - 1) === 46) {
    return { kind: "enum", value: s.slice(1, -1) };
  }

  // List (...)
  if (s.length >= 2 && s.charCodeAt(0) === 40 /* ( */ && s.charCodeAt(s.length - 1) === 41 /* ) */) {
    const inner = s.slice(1, -1).trim();
    if (inner.length === 0) return { kind: "list", items: [] };
    return { kind: "list", items: parseSpfArgs(inner) };
  }

  // Typed parameter KEYWORD(...)
  const firstCode = s.charCodeAt(0);
  if (firstCode >= 65 && firstCode <= 90 && s.charCodeAt(s.length - 1) === 41 /* ) */) {
    let k = 1;
    while (k < s.length && isKeywordChar(s.charCodeAt(k))) k++;
    const typeName = s.slice(0, k);
    while (k < s.length && s.charCodeAt(k) <= 32) k++;
    if (k < s.length && s.charCodeAt(k) === 40 /* ( */) {
      const inner = s.slice(k + 1, -1);
      const innerTrimmed = inner.trim();
      if (innerTrimmed.length === 0) {
        return { kind: "typed", type: typeName, value: null };
      }
      const innerParts = splitSpfArgs(inner);
      const value: IfcParamValue =
        innerParts.length === 1
          ? parseSpfParam(innerParts[0]!)
          : { kind: "list", items: innerParts.map(parseSpfParam) };
      return { kind: "typed", type: typeName, value };
    }
  }

  // Numeric literal (integer or real)
  const num = tryParseSpfNumber(s);
  if (num !== null) {
    return { kind: "number", value: num.value, isInteger: num.isInteger };
  }

  // Binary literal "..." or fallback string
  return { kind: "string", value: s };
}

/**
 * Parses an ISO 10303-21 SPF argument list into an array of `IfcParamValue`.
 */
export function parseSpfArgs(argsRaw: string): IfcParamValue[] {
  return splitSpfArgs(argsRaw).map(parseSpfParam);
}

/**
 * Validates that `guid` is a 22-character IFC base64 GlobalId (`[0-9A-Za-z_$]{22}`).
 */
export function validateIfcGuid(guid: string): boolean {
  if (typeof guid !== "string" || guid.length !== 22) return false;
  for (let i = 0; i < 22; i++) {
    if (!IFC_GUID_CHAR_SET.has(guid.charCodeAt(i))) return false;
  }
  return true;
}

/**
 * Extracts a string (or enum) value from an `IfcParamValue`, unwrapping typed wrappers.
 */
export function extractParamString(val: IfcParamValue | undefined): string | undefined {
  if (val === undefined || val === null) return undefined;
  if (val.kind === "string" || val.kind === "enum") return val.value;
  if (val.kind === "typed") return extractParamString(val.value);
  return undefined;
}

/**
 * Extracts a finite numeric value from an `IfcParamValue`, unwrapping typed wrappers.
 */
export function extractParamNumber(val: IfcParamValue | undefined): number | undefined {
  if (val === undefined || val === null) return undefined;
  if (val.kind === "number") return val.value;
  if (val.kind === "typed") return extractParamNumber(val.value);
  return undefined;
}

/**
 * Extracts a `#id` integer reference from an `IfcParamValue`, unwrapping typed wrappers.
 */
export function extractParamRef(val: IfcParamValue | undefined): number | undefined {
  if (val === undefined || val === null) return undefined;
  if (val.kind === "ref") return val.id;
  if (val.kind === "typed") return extractParamRef(val.value);
  return undefined;
}

/**
 * Extracts list items from an `IfcParamValue`, unwrapping typed wrappers.
 */
export function extractParamList(val: IfcParamValue | undefined): IfcParamValue[] {
  if (val === undefined || val === null) return [];
  if (val.kind === "list") return val.items;
  if (val.kind === "typed") return extractParamList(val.value);
  return [];
}

/**
 * Extracts a scalar property value (`string | number | boolean | null`) and optional IFC value type
 * from an `IfcParamValue` (e.g. `IFCLABEL('2HR')`, `IFCBOOLEAN(.T.)`, `IFCTHERMALTRANSMITTANCEMEASURE(0.22)`).
 */
export function extractPropertyScalar(val: IfcParamValue | undefined): {
  value: string | number | boolean | null;
  valueType?: string;
} {
  if (val === undefined || val === null) return { value: null };
  if (val.kind === "typed") {
    const inner = extractPropertyScalar(val.value);
    if ((val.type === "IFCBOOLEAN" || val.type === "IFCLOGICAL") && val.value?.kind === "enum") {
      if (val.value.value === "T") return { value: true, valueType: val.type };
      if (val.value.value === "F") return { value: false, valueType: val.type };
      return { value: null, valueType: val.type };
    }
    return { value: inner.value, valueType: val.type };
  }
  if (val.kind === "string") return { value: val.value };
  if (val.kind === "number") return { value: val.value };
  if (val.kind === "enum") {
    if (val.value === "T") return { value: true };
    if (val.value === "F") return { value: false };
    if (val.value === "U") return { value: null };
    return { value: val.value };
  }
  if (val.kind === "ref") return { value: val.raw };
  if (val.kind === "list") {
    const parts = val.items.map((item) => extractPropertyScalar(item).value).filter((v) => v !== null);
    return { value: parts.length > 0 ? parts.join(", ") : null };
  }
  return { value: null };
}
