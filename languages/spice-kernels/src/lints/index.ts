// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Semantic and structural linter for NASA JPL SPICE Text Kernels.
 */

import { SpiceKernelsErrorCode } from "../errors.js";
import { parseSpiceKernels } from "../parser/index.js";
import type { SpiceKernelsProgram, SpiceKernelsSpan } from "../types.js";

export interface SpiceKernelsDiagnostic {
  code: string;
  numericCode: number;
  rule: string;
  severity: "error" | "warning" | "info";
  message: string;
  line: number;
  col: number;
  startOffset: number;
  endOffset: number;
}

function makeDiag(
  code: string,
  numericCode: number,
  rule: string,
  severity: "error" | "warning" | "info",
  message: string,
  span: SpiceKernelsSpan,
): SpiceKernelsDiagnostic {
  return {
    code,
    numericCode,
    rule,
    severity,
    message,
    line: span.line,
    col: span.col,
    startOffset: span.startOffset,
    endOffset: span.endOffset,
  };
}

const FRAME_ATTR_SUFFIXES = [
  "_NAME",
  "_CLASS",
  "_CENTER",
  "_CLASS_ID",
  "_RELATIVE",
  "_SPEC",
  "_ANGLES",
  "_AXES",
  "_MATRIX",
  "_UNITS",
  "_SCLK",
  "_DEF_STD",
] as const;

function isFrameIdDeclarationKey(key: string): boolean {
  if (!key.startsWith("FRAME_")) return false;
  for (const suffix of FRAME_ATTR_SUFFIXES) {
    if (key.endsWith(suffix)) return false;
  }
  return true;
}

/**
 * Validates a SPICE Text Kernel string or parsed `SpiceKernelsProgram` and returns diagnostics.
 */
export function lintSpiceKernels(textOrProgram: string | SpiceKernelsProgram): SpiceKernelsDiagnostic[] {
  const program = typeof textOrProgram === "string" ? parseSpiceKernels(textOrProgram) : textOrProgram;
  const diagnostics: SpiceKernelsDiagnostic[] = [];

  // 1. Forward parser syntax diagnostics (SPK1001-SPK1003)
  for (const pd of program.parseDiagnostics) {
    diagnostics.push(makeDiag(pd.code, pd.numericCode, pd.rule, pd.severity, pd.message, pd.span));
  }

  // 2. SPK4001: Missing KPL/<TYPE> architecture header
  if (!program.header) {
    const err = SpiceKernelsErrorCode.MISSING_KPL_HEADER;
    diagnostics.push(
      makeDiag(err.id, err.code, err.rule, err.severity, err.message(), {
        startOffset: 0,
        endOffset: 0,
        line: 1,
        col: 1,
      }),
    );
  }

  // 3. SPK4003: Unclosed \begindata block
  for (const block of program.dataBlocks) {
    if (!block.closed) {
      const err = SpiceKernelsErrorCode.UNCLOSED_BEGINDATA;
      diagnostics.push(makeDiag(err.id, err.code, err.rule, err.severity, err.message(), block.startSpan));
    }
  }

  // 4. Assignment-level checks (SPK2001, SPK3001, SPK4002)
  const seenAssignKeys = new Set<string>();
  for (const a of program.assignments) {
    if (a.key.length > 32) {
      const err = SpiceKernelsErrorCode.LONG_VARIABLE_NAME;
      diagnostics.push(makeDiag(err.id, err.code, err.rule, err.severity, err.message(a.key, a.key.length), a.keySpan));
    }

    if (a.operator === "=") {
      if (seenAssignKeys.has(a.key)) {
        const err = SpiceKernelsErrorCode.DUPLICATE_ASSIGNMENT;
        diagnostics.push(makeDiag(err.id, err.code, err.rule, err.severity, err.message(a.key), a.keySpan));
      } else {
        seenAssignKeys.add(a.key);
      }
    }

    if (a.isVector && a.values.length === 0) {
      const err = SpiceKernelsErrorCode.INVALID_KERNEL_VALUE;
      diagnostics.push(
        makeDiag(err.id, err.code, err.rule, err.severity, err.message(a.key, "empty vector '()'"), a.span),
      );
      continue;
    }

    // Domain validation for BODY<id>_RADII
    if (/^BODY-?\d+_RADII$/.test(a.key)) {
      const nums = a.values.filter((v) => v.kind === "number").map((v) => Number(v.value));
      if (a.values.length !== 3 || nums.length !== 3 || nums.some((n) => !Number.isFinite(n) || n <= 0)) {
        const err = SpiceKernelsErrorCode.INVALID_KERNEL_VALUE;
        diagnostics.push(
          makeDiag(
            err.id,
            err.code,
            err.rule,
            err.severity,
            err.message(a.key, "expected 3 positive triaxial radii in km"),
            a.span,
          ),
        );
      }
    }

    // Domain validation for BODY<id>_GM
    if (/^BODY-?\d+_GM$/.test(a.key)) {
      const first = a.values[0];
      if (!first || first.kind !== "number" || typeof first.value !== "number" || first.value <= 0) {
        const err = SpiceKernelsErrorCode.INVALID_KERNEL_VALUE;
        diagnostics.push(
          makeDiag(
            err.id,
            err.code,
            err.rule,
            err.severity,
            err.message(a.key, "gravitational parameter GM must be a positive number"),
            a.span,
          ),
        );
      }
    }

    // Domain validation for DELTET/DELTA_T_A
    if (a.key === "DELTET/DELTA_T_A") {
      const first = a.values[0];
      if (!first || first.kind !== "number" || typeof first.value !== "number" || first.value <= 0) {
        const err = SpiceKernelsErrorCode.INVALID_KERNEL_VALUE;
        diagnostics.push(
          makeDiag(
            err.id,
            err.code,
            err.rule,
            err.severity,
            err.message(a.key, "DELTA_T_A must be a positive number"),
            a.span,
          ),
        );
      }
    }

    // Domain validation for FRAME_<id>_CLASS (must be 1..6)
    if (/^FRAME_-?\d+_CLASS$/.test(a.key)) {
      const first = a.values[0];
      const val = first && first.kind === "number" && typeof first.value === "number" ? first.value : NaN;
      if (!Number.isInteger(val) || val < 1 || val > 6) {
        const err = SpiceKernelsErrorCode.INVALID_KERNEL_VALUE;
        diagnostics.push(
          makeDiag(
            err.id,
            err.code,
            err.rule,
            err.severity,
            err.message(a.key, "frame class must be an integer between 1 and 6"),
            a.span,
          ),
        );
      }
    }

    // Domain validation for FRAME_<name> = <integer_id>
    if (isFrameIdDeclarationKey(a.key)) {
      const first = a.values[0];
      if (!first || first.kind !== "number" || typeof first.value !== "number" || !Number.isInteger(first.value)) {
        const err = SpiceKernelsErrorCode.INVALID_KERNEL_VALUE;
        diagnostics.push(
          makeDiag(
            err.id,
            err.code,
            err.rule,
            err.severity,
            err.message(a.key, "frame ID must be an integer NAIF code"),
            a.span,
          ),
        );
      }
    }
  }

  // 5. SPK2002: Meta-Kernel $PATH_SYMBOL resolution
  const kernelsToLoad = program.variables.get("KERNELS_TO_LOAD");
  if (kernelsToLoad) {
    const pathSymbolsVar = program.variables.get("PATH_SYMBOLS");
    const definedSymbols = new Set<string>();
    if (pathSymbolsVar) {
      for (const v of pathSymbolsVar.values) {
        if (typeof v.value === "string") {
          definedSymbols.add(v.value);
        }
      }
    }
    for (const v of kernelsToLoad.values) {
      if (typeof v.value === "string") {
        const symMatch = /\$([A-Za-z_][A-Za-z0-9_]*)/.exec(v.value);
        if (symMatch && symMatch[1] && !definedSymbols.has(symMatch[1])) {
          const err = SpiceKernelsErrorCode.UNDEFINED_SYMBOL;
          diagnostics.push(makeDiag(err.id, err.code, err.rule, err.severity, err.message(symMatch[1]), v.span));
        }
      }
    }
  }

  return diagnostics;
}
