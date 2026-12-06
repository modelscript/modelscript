// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Semantic and structural linter for `@modelscript/csound`
 * (Csound / MUSIC-N, 1957–1985, MIT).
 */

import { CsoundErrorCode } from "../errors.js";
import { parseCsound } from "../parser/index.js";
import type { CsoundExpr, CsoundProgram, CsoundSpan } from "../types.js";

export interface CsoundDiagnostic {
  code: string;
  rule: string;
  severity: "error" | "warning" | "info";
  message: string;
  span: CsoundSpan;
}

interface OpcodeAritySpec {
  minArgs: number;
  maxArgs: number | undefined;
}

const KNOWN_OPCODES: Record<string, OpcodeAritySpec> = {
  oscil: { minArgs: 2, maxArgs: 4 },
  oscili: { minArgs: 2, maxArgs: 4 },
  oscil3: { minArgs: 2, maxArgs: 4 },
  poscil: { minArgs: 2, maxArgs: 4 },
  poscil3: { minArgs: 2, maxArgs: 4 },
  foscil: { minArgs: 5, maxArgs: 7 },
  foscili: { minArgs: 5, maxArgs: 7 },
  phasor: { minArgs: 1, maxArgs: 2 },
  linen: { minArgs: 4, maxArgs: 4 },
  linenr: { minArgs: 4, maxArgs: 4 },
  adsr: { minArgs: 4, maxArgs: 5 },
  madsr: { minArgs: 4, maxArgs: 6 },
  line: { minArgs: 3, maxArgs: 3 },
  expon: { minArgs: 3, maxArgs: 3 },
  linseg: { minArgs: 3, maxArgs: undefined },
  expseg: { minArgs: 3, maxArgs: undefined },
  butterlp: { minArgs: 2, maxArgs: 3 },
  butterhp: { minArgs: 2, maxArgs: 3 },
  butterbp: { minArgs: 3, maxArgs: 4 },
  butterbr: { minArgs: 3, maxArgs: 4 },
  reson: { minArgs: 3, maxArgs: 5 },
  tone: { minArgs: 2, maxArgs: 3 },
  atone: { minArgs: 2, maxArgs: 3 },
  moogladder: { minArgs: 3, maxArgs: 4 },
  reverb: { minArgs: 2, maxArgs: 3 },
  reverb2: { minArgs: 2, maxArgs: 4 },
  freeverb: { minArgs: 4, maxArgs: 6 },
  delay: { minArgs: 2, maxArgs: 3 },
  delayr: { minArgs: 1, maxArgs: 2 },
  delayw: { minArgs: 1, maxArgs: 1 },
  pan2: { minArgs: 2, maxArgs: 3 },
  out: { minArgs: 1, maxArgs: 16 },
  outs: { minArgs: 2, maxArgs: 2 },
  outq: { minArgs: 4, maxArgs: 4 },
  outh: { minArgs: 6, maxArgs: 6 },
  outo: { minArgs: 8, maxArgs: 8 },
  print: { minArgs: 1, maxArgs: undefined },
  prints: { minArgs: 1, maxArgs: undefined },
  printk: { minArgs: 2, maxArgs: 3 },
  display: { minArgs: 2, maxArgs: 3 },
  init: { minArgs: 1, maxArgs: 1 },
};

const BUILTIN_IDENTS = new Set(["sr", "kr", "ksmps", "nchnls", "0dbfs", "pi", "twopi", "e"]);

const OUTPUT_OPCODES = new Set(["out", "outs", "outq", "outh", "outo", "outx"]);

function collectExprIdentifiers(expr: CsoundExpr, out: Array<{ name: string; span: CsoundSpan }>): void {
  switch (expr.kind) {
    case "number":
      return;
    case "ident":
      out.push({ name: expr.name, span: expr.span });
      return;
    case "unary":
      collectExprIdentifiers(expr.operand, out);
      return;
    case "binary":
      collectExprIdentifiers(expr.left, out);
      collectExprIdentifiers(expr.right, out);
      return;
    case "call":
      for (const arg of expr.args) {
        collectExprIdentifiers(arg, out);
      }
      return;
  }
}

function isBuiltinOrPfield(name: string): boolean {
  const lower = name.toLowerCase();
  if (BUILTIN_IDENTS.has(lower)) return true;
  if (/^p\d+$/.test(lower)) return true;
  if (/^g[ika]/.test(lower)) return true;
  return false;
}

/**
 * Runs Csound / MUSIC-N semantic lints over source text or a parsed `CsoundProgram`.
 */
export function lintCsound(textOrProgram: string | CsoundProgram, uri?: string): CsoundDiagnostic[] {
  const program = typeof textOrProgram === "string" ? parseCsound(textOrProgram, uri) : textOrProgram;
  const diagnostics: CsoundDiagnostic[] = [...program.parseDiagnostics];

  // 1. Header validation (CSD3001)
  const headerValues = new Map<string, { value: number; span: CsoundSpan }>();
  for (const hdr of program.headers) {
    const key = hdr.name.toLowerCase();
    headerValues.set(key, { value: hdr.value, span: hdr.span });
    if (hdr.value <= 0) {
      diagnostics.push({
        code: CsoundErrorCode.INVALID_HEADER_CONSISTENCY.id,
        rule: CsoundErrorCode.INVALID_HEADER_CONSISTENCY.rule,
        severity: CsoundErrorCode.INVALID_HEADER_CONSISTENCY.severity,
        message: CsoundErrorCode.INVALID_HEADER_CONSISTENCY.message(`'${hdr.name}' must be positive, got ${hdr.value}`),
        span: hdr.span,
      });
    }
  }

  const srEntry = headerValues.get("sr");
  const krEntry = headerValues.get("kr");
  const ksmpsEntry = headerValues.get("ksmps");
  if (srEntry && krEntry && ksmpsEntry && srEntry.value > 0 && krEntry.value > 0 && ksmpsEntry.value > 0) {
    const expectedSr = krEntry.value * ksmpsEntry.value;
    if (Math.abs(srEntry.value - expectedSr) > 1e-6) {
      diagnostics.push({
        code: CsoundErrorCode.INVALID_HEADER_CONSISTENCY.id,
        rule: CsoundErrorCode.INVALID_HEADER_CONSISTENCY.rule,
        severity: CsoundErrorCode.INVALID_HEADER_CONSISTENCY.severity,
        message: CsoundErrorCode.INVALID_HEADER_CONSISTENCY.message(
          `sr (${srEntry.value}) does not equal kr * ksmps (${krEntry.value} * ${ksmpsEntry.value} = ${expectedSr})`,
        ),
        span: ksmpsEntry.span,
      });
    }
  }

  // 2. Instrument checks (CSD2001, CSD2002, CSD3002, CSD4001, CSD4002)
  const seenInstrIds = new Set<string>();
  const globalDefined = new Set<string>();
  for (const stmt of program.globalStatements) {
    if (stmt.kind === "assignment") {
      globalDefined.add(stmt.target.toLowerCase());
    } else {
      for (const target of stmt.targets) {
        globalDefined.add(target.toLowerCase());
      }
    }
  }

  for (const instr of program.instruments) {
    const instrKey = instr.id.toLowerCase();
    if (seenInstrIds.has(instrKey)) {
      diagnostics.push({
        code: CsoundErrorCode.DUPLICATE_INSTRUMENT.id,
        rule: CsoundErrorCode.DUPLICATE_INSTRUMENT.rule,
        severity: CsoundErrorCode.DUPLICATE_INSTRUMENT.severity,
        message: CsoundErrorCode.DUPLICATE_INSTRUMENT.message(instr.id),
        span: instr.headerSpan,
      });
    } else {
      seenInstrIds.add(instrKey);
    }

    const localDefined = new Set<string>(globalDefined);
    let hasOutput = false;

    for (const stmt of instr.statements) {
      if (stmt.kind === "assignment") {
        const refs: Array<{ name: string; span: CsoundSpan }> = [];
        collectExprIdentifiers(stmt.expr, refs);
        for (const ref of refs) {
          const lowerRef = ref.name.toLowerCase();
          if (!isBuiltinOrPfield(lowerRef) && !localDefined.has(lowerRef)) {
            diagnostics.push({
              code: CsoundErrorCode.UNDEFINED_SYMBOL.id,
              rule: CsoundErrorCode.UNDEFINED_SYMBOL.rule,
              severity: CsoundErrorCode.UNDEFINED_SYMBOL.severity,
              message: CsoundErrorCode.UNDEFINED_SYMBOL.message(ref.name),
              span: ref.span,
            });
          }
        }
        localDefined.add(stmt.target.toLowerCase());
        if (/^g[ika]/i.test(stmt.target)) {
          globalDefined.add(stmt.target.toLowerCase());
        }
      } else {
        const lowerOp = stmt.opcode.toLowerCase();
        if (OUTPUT_OPCODES.has(lowerOp)) {
          hasOutput = true;
        }
        const spec = KNOWN_OPCODES[lowerOp];
        if (!spec) {
          diagnostics.push({
            code: CsoundErrorCode.UNKNOWN_OPCODE.id,
            rule: CsoundErrorCode.UNKNOWN_OPCODE.rule,
            severity: CsoundErrorCode.UNKNOWN_OPCODE.severity,
            message: CsoundErrorCode.UNKNOWN_OPCODE.message(stmt.opcode),
            span: stmt.opcodeSpan,
          });
        } else {
          const argCount = stmt.args.length;
          if (argCount < spec.minArgs || (spec.maxArgs !== undefined && argCount > spec.maxArgs)) {
            const expectedStr =
              spec.maxArgs === undefined
                ? `at least ${spec.minArgs}`
                : spec.minArgs === spec.maxArgs
                  ? `${spec.minArgs}`
                  : `${spec.minArgs}–${spec.maxArgs}`;
            diagnostics.push({
              code: CsoundErrorCode.INVALID_OPCODE_ARITY.id,
              rule: CsoundErrorCode.INVALID_OPCODE_ARITY.rule,
              severity: CsoundErrorCode.INVALID_OPCODE_ARITY.severity,
              message: CsoundErrorCode.INVALID_OPCODE_ARITY.message(stmt.opcode, expectedStr, argCount),
              span: stmt.opcodeSpan,
            });
          }
        }

        for (const arg of stmt.args) {
          const refs: Array<{ name: string; span: CsoundSpan }> = [];
          collectExprIdentifiers(arg, refs);
          for (const ref of refs) {
            const lowerRef = ref.name.toLowerCase();
            if (!isBuiltinOrPfield(lowerRef) && !localDefined.has(lowerRef)) {
              diagnostics.push({
                code: CsoundErrorCode.UNDEFINED_SYMBOL.id,
                rule: CsoundErrorCode.UNDEFINED_SYMBOL.rule,
                severity: CsoundErrorCode.UNDEFINED_SYMBOL.severity,
                message: CsoundErrorCode.UNDEFINED_SYMBOL.message(ref.name),
                span: ref.span,
              });
            }
          }
        }

        for (const target of stmt.targets) {
          localDefined.add(target.toLowerCase());
          if (/^g[ika]/i.test(target)) {
            globalDefined.add(target.toLowerCase());
            hasOutput = true;
          }
        }
      }
    }

    if (!hasOutput) {
      diagnostics.push({
        code: CsoundErrorCode.MISSING_OUTPUT.id,
        rule: CsoundErrorCode.MISSING_OUTPUT.rule,
        severity: CsoundErrorCode.MISSING_OUTPUT.severity,
        message: CsoundErrorCode.MISSING_OUTPUT.message(
          `instrument 'instr ${instr.id}' has no audio output opcode (out/outs)`,
        ),
        span: instr.headerSpan,
      });
    }
  }

  // 3. Score checks (CSD4001)
  if (program.scoreStatements.length > 0) {
    const hasEnd = program.scoreStatements.some((s) => s.opcode === "e" || s.opcode === "s");
    if (!hasEnd) {
      const last = program.scoreStatements[program.scoreStatements.length - 1]!;
      diagnostics.push({
        code: CsoundErrorCode.MISSING_OUTPUT.id,
        rule: CsoundErrorCode.MISSING_OUTPUT.rule,
        severity: CsoundErrorCode.MISSING_OUTPUT.severity,
        message: CsoundErrorCode.MISSING_OUTPUT.message("score section is missing a terminating 'e' card"),
        span: last.span,
      });
    }
  }

  return diagnostics;
}
