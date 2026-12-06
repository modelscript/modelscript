// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Static Analysis & Linter for `@modelscript/hpgl` (HP-GL / HP-GL/2).
 *
 * Implements diagnostic rules HPGL1001–HPGL4003 covering syntax errors,
 * unknown mnemonics, odd coordinate lists, parameter arity/range checks,
 * degenerate scaling windows, missing initialization, and unparked pens.
 */

import { HpglErrorCode, type HpglDiagnosticSeverity } from "../errors.js";
import { KNOWN_HPGL_COMMANDS, parseHpgl } from "../parser/index.js";
import type { HpglProgram, HpglSpan } from "../types.js";

export interface HpglDiagnostic {
  code: number;
  id: string;
  rule: string;
  severity: HpglDiagnosticSeverity;
  message: string;
  line: number;
  column: number;
  startOffset: number;
  endOffset: number;
}

function makeDiagnostic(
  code: number,
  id: string,
  rule: string,
  severity: HpglDiagnosticSeverity,
  message: string,
  span: HpglSpan,
): HpglDiagnostic {
  return {
    code,
    id,
    rule,
    severity,
    message,
    line: span.line,
    column: span.col,
    startOffset: span.startOffset,
    endOffset: span.endOffset,
  };
}

/**
 * Validates an HP-GL / HP-GL/2 source string or parsed `HpglProgram`.
 */
export function lintHpgl(textOrProgram: string | HpglProgram): HpglDiagnostic[] {
  const program = typeof textOrProgram === "string" ? parseHpgl(textOrProgram) : textOrProgram;
  const diagnostics: HpglDiagnostic[] = [];

  for (const err of program.parseDiagnostics) {
    diagnostics.push(makeDiagnostic(err.code, err.id, err.rule, "error", err.message, err.span));
  }

  if (program.commands.length === 0) {
    if (program.parseDiagnostics.length === 0) {
      diagnostics.push(
        makeDiagnostic(
          HpglErrorCode.EMPTY_PROGRAM.code,
          HpglErrorCode.EMPTY_PROGRAM.id,
          HpglErrorCode.EMPTY_PROGRAM.rule,
          HpglErrorCode.EMPTY_PROGRAM.severity,
          HpglErrorCode.EMPTY_PROGRAM.message(),
          program.span,
        ),
      );
    }
    return diagnostics;
  }

  if (!program.hasInitialize) {
    const firstSpan = program.commands[0]?.span ?? program.span;
    diagnostics.push(
      makeDiagnostic(
        HpglErrorCode.MISSING_INITIALIZE.code,
        HpglErrorCode.MISSING_INITIALIZE.id,
        HpglErrorCode.MISSING_INITIALIZE.rule,
        HpglErrorCode.MISSING_INITIALIZE.severity,
        HpglErrorCode.MISSING_INITIALIZE.message(),
        firstSpan,
      ),
    );
  }

  let currentPen = 0;
  let penDown = false;
  let lastPenSpan: HpglSpan = program.span;

  for (const cmd of program.commands) {
    if (!KNOWN_HPGL_COMMANDS.has(cmd.mnemonic)) {
      diagnostics.push(
        makeDiagnostic(
          HpglErrorCode.UNKNOWN_COMMAND.code,
          HpglErrorCode.UNKNOWN_COMMAND.id,
          HpglErrorCode.UNKNOWN_COMMAND.rule,
          HpglErrorCode.UNKNOWN_COMMAND.severity,
          HpglErrorCode.UNKNOWN_COMMAND.message(cmd.mnemonic),
          cmd.span,
        ),
      );
      continue;
    }

    switch (cmd.mnemonic) {
      case "IN":
      case "DF": {
        currentPen = 0;
        penDown = false;
        break;
      }
      case "SP": {
        if (cmd.args.length > 1) {
          diagnostics.push(
            makeDiagnostic(
              HpglErrorCode.INVALID_ARITY.code,
              HpglErrorCode.INVALID_ARITY.id,
              HpglErrorCode.INVALID_ARITY.rule,
              HpglErrorCode.INVALID_ARITY.severity,
              HpglErrorCode.INVALID_ARITY.message("SP", "0 or 1", cmd.args.length),
              cmd.span,
            ),
          );
        } else {
          const pen = cmd.args[0] ?? 0;
          if (pen < 0 || !Number.isInteger(pen)) {
            diagnostics.push(
              makeDiagnostic(
                HpglErrorCode.INVALID_PEN_NUMBER.code,
                HpglErrorCode.INVALID_PEN_NUMBER.id,
                HpglErrorCode.INVALID_PEN_NUMBER.rule,
                HpglErrorCode.INVALID_PEN_NUMBER.severity,
                HpglErrorCode.INVALID_PEN_NUMBER.message(pen),
                cmd.span,
              ),
            );
          } else {
            currentPen = pen;
            lastPenSpan = cmd.span;
          }
        }
        break;
      }
      case "PU":
      case "PD":
      case "PA":
      case "PR": {
        if (cmd.mnemonic === "PU") penDown = false;
        if (cmd.mnemonic === "PD") penDown = true;

        if (cmd.args.length % 2 !== 0) {
          diagnostics.push(
            makeDiagnostic(
              HpglErrorCode.ODD_COORDINATE_COUNT.code,
              HpglErrorCode.ODD_COORDINATE_COUNT.id,
              HpglErrorCode.ODD_COORDINATE_COUNT.rule,
              HpglErrorCode.ODD_COORDINATE_COUNT.severity,
              HpglErrorCode.ODD_COORDINATE_COUNT.message(cmd.mnemonic, cmd.args.length),
              cmd.span,
            ),
          );
        }
        if (
          currentPen === 0 &&
          cmd.args.length >= 2 &&
          (cmd.mnemonic === "PD" || ((cmd.mnemonic === "PA" || cmd.mnemonic === "PR") && penDown))
        ) {
          diagnostics.push(
            makeDiagnostic(
              HpglErrorCode.DRAW_WITHOUT_PEN.code,
              HpglErrorCode.DRAW_WITHOUT_PEN.id,
              HpglErrorCode.DRAW_WITHOUT_PEN.rule,
              HpglErrorCode.DRAW_WITHOUT_PEN.severity,
              HpglErrorCode.DRAW_WITHOUT_PEN.message(cmd.mnemonic),
              cmd.span,
            ),
          );
        }
        break;
      }
      case "CI": {
        if (cmd.args.length < 1 || cmd.args.length > 2) {
          diagnostics.push(
            makeDiagnostic(
              HpglErrorCode.INVALID_ARITY.code,
              HpglErrorCode.INVALID_ARITY.id,
              HpglErrorCode.INVALID_ARITY.rule,
              HpglErrorCode.INVALID_ARITY.severity,
              HpglErrorCode.INVALID_ARITY.message("CI", "1 or 2", cmd.args.length),
              cmd.span,
            ),
          );
        } else if ((cmd.args[0] ?? 0) <= 0) {
          diagnostics.push(
            makeDiagnostic(
              HpglErrorCode.INVALID_PARAMETER_RANGE.code,
              HpglErrorCode.INVALID_PARAMETER_RANGE.id,
              HpglErrorCode.INVALID_PARAMETER_RANGE.rule,
              HpglErrorCode.INVALID_PARAMETER_RANGE.severity,
              HpglErrorCode.INVALID_PARAMETER_RANGE.message("CI", "circle radius must be positive"),
              cmd.span,
            ),
          );
        }
        if (currentPen === 0) {
          diagnostics.push(
            makeDiagnostic(
              HpglErrorCode.DRAW_WITHOUT_PEN.code,
              HpglErrorCode.DRAW_WITHOUT_PEN.id,
              HpglErrorCode.DRAW_WITHOUT_PEN.rule,
              HpglErrorCode.DRAW_WITHOUT_PEN.severity,
              HpglErrorCode.DRAW_WITHOUT_PEN.message("CI"),
              cmd.span,
            ),
          );
        }
        break;
      }
      case "AA":
      case "AR": {
        if (cmd.args.length < 3 || cmd.args.length > 4) {
          diagnostics.push(
            makeDiagnostic(
              HpglErrorCode.INVALID_ARITY.code,
              HpglErrorCode.INVALID_ARITY.id,
              HpglErrorCode.INVALID_ARITY.rule,
              HpglErrorCode.INVALID_ARITY.severity,
              HpglErrorCode.INVALID_ARITY.message(cmd.mnemonic, "3 or 4", cmd.args.length),
              cmd.span,
            ),
          );
        }
        if (currentPen === 0) {
          diagnostics.push(
            makeDiagnostic(
              HpglErrorCode.DRAW_WITHOUT_PEN.code,
              HpglErrorCode.DRAW_WITHOUT_PEN.id,
              HpglErrorCode.DRAW_WITHOUT_PEN.rule,
              HpglErrorCode.DRAW_WITHOUT_PEN.severity,
              HpglErrorCode.DRAW_WITHOUT_PEN.message(cmd.mnemonic),
              cmd.span,
            ),
          );
        }
        break;
      }
      case "EA":
      case "ER":
      case "RA":
      case "RR": {
        if (cmd.args.length !== 2) {
          diagnostics.push(
            makeDiagnostic(
              HpglErrorCode.INVALID_ARITY.code,
              HpglErrorCode.INVALID_ARITY.id,
              HpglErrorCode.INVALID_ARITY.rule,
              HpglErrorCode.INVALID_ARITY.severity,
              HpglErrorCode.INVALID_ARITY.message(cmd.mnemonic, "2", cmd.args.length),
              cmd.span,
            ),
          );
        }
        if (currentPen === 0) {
          diagnostics.push(
            makeDiagnostic(
              HpglErrorCode.DRAW_WITHOUT_PEN.code,
              HpglErrorCode.DRAW_WITHOUT_PEN.id,
              HpglErrorCode.DRAW_WITHOUT_PEN.rule,
              HpglErrorCode.DRAW_WITHOUT_PEN.severity,
              HpglErrorCode.DRAW_WITHOUT_PEN.message(cmd.mnemonic),
              cmd.span,
            ),
          );
        }
        break;
      }
      case "VS": {
        if (cmd.args.length > 2) {
          diagnostics.push(
            makeDiagnostic(
              HpglErrorCode.INVALID_ARITY.code,
              HpglErrorCode.INVALID_ARITY.id,
              HpglErrorCode.INVALID_ARITY.rule,
              HpglErrorCode.INVALID_ARITY.severity,
              HpglErrorCode.INVALID_ARITY.message("VS", "0 to 2", cmd.args.length),
              cmd.span,
            ),
          );
        } else if (cmd.args.length >= 1 && (cmd.args[0] ?? 0) <= 0) {
          diagnostics.push(
            makeDiagnostic(
              HpglErrorCode.INVALID_PARAMETER_RANGE.code,
              HpglErrorCode.INVALID_PARAMETER_RANGE.id,
              HpglErrorCode.INVALID_PARAMETER_RANGE.rule,
              HpglErrorCode.INVALID_PARAMETER_RANGE.severity,
              HpglErrorCode.INVALID_PARAMETER_RANGE.message("VS", "pen velocity must be positive"),
              cmd.span,
            ),
          );
        }
        break;
      }
      case "IP": {
        if (cmd.args.length !== 0 && cmd.args.length !== 4) {
          diagnostics.push(
            makeDiagnostic(
              HpglErrorCode.INVALID_ARITY.code,
              HpglErrorCode.INVALID_ARITY.id,
              HpglErrorCode.INVALID_ARITY.rule,
              HpglErrorCode.INVALID_ARITY.severity,
              HpglErrorCode.INVALID_ARITY.message("IP", "0 or 4", cmd.args.length),
              cmd.span,
            ),
          );
        } else if (cmd.args.length === 4 && (cmd.args[0] === cmd.args[2] || cmd.args[1] === cmd.args[3])) {
          diagnostics.push(
            makeDiagnostic(
              HpglErrorCode.INVALID_SCALING_WINDOW.code,
              HpglErrorCode.INVALID_SCALING_WINDOW.id,
              HpglErrorCode.INVALID_SCALING_WINDOW.rule,
              HpglErrorCode.INVALID_SCALING_WINDOW.severity,
              HpglErrorCode.INVALID_SCALING_WINDOW.message("IP", "P1 and P2 must span non-zero width and height"),
              cmd.span,
            ),
          );
        }
        break;
      }
      case "SC": {
        if (cmd.args.length !== 0 && cmd.args.length !== 4 && cmd.args.length !== 5) {
          diagnostics.push(
            makeDiagnostic(
              HpglErrorCode.INVALID_ARITY.code,
              HpglErrorCode.INVALID_ARITY.id,
              HpglErrorCode.INVALID_ARITY.rule,
              HpglErrorCode.INVALID_ARITY.severity,
              HpglErrorCode.INVALID_ARITY.message("SC", "0, 4, or 5", cmd.args.length),
              cmd.span,
            ),
          );
        } else if (cmd.args.length >= 4 && (cmd.args[0] === cmd.args[1] || cmd.args[2] === cmd.args[3])) {
          diagnostics.push(
            makeDiagnostic(
              HpglErrorCode.INVALID_SCALING_WINDOW.code,
              HpglErrorCode.INVALID_SCALING_WINDOW.id,
              HpglErrorCode.INVALID_SCALING_WINDOW.rule,
              HpglErrorCode.INVALID_SCALING_WINDOW.severity,
              HpglErrorCode.INVALID_SCALING_WINDOW.message("SC", "Xmin/Xmax and Ymin/Ymax must be distinct"),
              cmd.span,
            ),
          );
        }
        break;
      }
      default:
        break;
    }
  }

  if (currentPen > 0) {
    diagnostics.push(
      makeDiagnostic(
        HpglErrorCode.PEN_NOT_PARKED.code,
        HpglErrorCode.PEN_NOT_PARKED.id,
        HpglErrorCode.PEN_NOT_PARKED.rule,
        HpglErrorCode.PEN_NOT_PARKED.severity,
        HpglErrorCode.PEN_NOT_PARKED.message(currentPen),
        lastPenSpan,
      ),
    );
  }

  return diagnostics;
}
