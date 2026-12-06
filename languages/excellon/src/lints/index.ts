// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Static & DFM Linter for Excellon NC Drill programs (`EXC1001`–`EXC4003`).
 */

import { type ExcellonDiagnosticSeverity, ExcellonErrorCode } from "../errors.js";
import { parseExcellon } from "../parser/index.js";
import type { ExcellonProgram } from "../types.js";

export interface ExcellonDiagnostic {
  code: number;
  id: string;
  rule: string;
  severity: ExcellonDiagnosticSeverity;
  message: string;
  startOffset: number;
  endOffset: number;
  line: number;
  column: number;
  toolName?: string | undefined;
}

/**
 * Runs syntax, semantic, and manufacturing checks against an Excellon program or source string.
 */
export function lintExcellon(textOrProgram: string | ExcellonProgram): ExcellonDiagnostic[] {
  const program = typeof textOrProgram === "string" ? parseExcellon(textOrProgram) : textOrProgram;
  const diagnostics: ExcellonDiagnostic[] = [];

  // EXC1001: Parser syntax errors
  for (const err of program.parseDiagnostics) {
    diagnostics.push({
      code: ExcellonErrorCode.SYNTAX_ERROR.code,
      id: ExcellonErrorCode.SYNTAX_ERROR.id,
      rule: ExcellonErrorCode.SYNTAX_ERROR.rule,
      severity: ExcellonErrorCode.SYNTAX_ERROR.severity,
      message: ExcellonErrorCode.SYNTAX_ERROR.message(err.message),
      startOffset: err.span.startOffset,
      endOffset: err.span.endOffset,
      line: err.span.line,
      column: err.span.col,
    });
  }

  // EXC2001: Duplicate tool definitions & EXC3002: Non-positive tool diameter
  const seenTools = new Set<number>();
  for (const tool of program.toolDefinitions) {
    if (seenTools.has(tool.toolNumber)) {
      diagnostics.push({
        code: ExcellonErrorCode.DUPLICATE_TOOL.code,
        id: ExcellonErrorCode.DUPLICATE_TOOL.id,
        rule: ExcellonErrorCode.DUPLICATE_TOOL.rule,
        severity: ExcellonErrorCode.DUPLICATE_TOOL.severity,
        message: ExcellonErrorCode.DUPLICATE_TOOL.message(tool.name),
        startOffset: tool.span.startOffset,
        endOffset: tool.span.endOffset,
        line: tool.span.line,
        column: tool.span.col,
        toolName: tool.name,
      });
    } else {
      seenTools.add(tool.toolNumber);
    }

    if (!Number.isFinite(tool.diameter) || tool.diameter <= 0) {
      diagnostics.push({
        code: ExcellonErrorCode.INVALID_TOOL_DIAMETER.code,
        id: ExcellonErrorCode.INVALID_TOOL_DIAMETER.id,
        rule: ExcellonErrorCode.INVALID_TOOL_DIAMETER.rule,
        severity: ExcellonErrorCode.INVALID_TOOL_DIAMETER.severity,
        message: ExcellonErrorCode.INVALID_TOOL_DIAMETER.message(tool.name, tool.diameter),
        startOffset: tool.span.startOffset,
        endOffset: tool.span.endOffset,
        line: tool.span.line,
        column: tool.span.col,
        toolName: tool.name,
      });
    }
  }

  // EXC2002 / EXC3001: Tool selection & drill sequencing
  let activeTool: number | null = null;
  const usedTools = new Set<number>();

  for (const stmt of program.statements) {
    if (stmt.kind === "tool_select") {
      if (stmt.toolNumber === 0) {
        activeTool = null;
      } else {
        if (!program.tools.has(stmt.toolNumber)) {
          diagnostics.push({
            code: ExcellonErrorCode.UNDEFINED_TOOL.code,
            id: ExcellonErrorCode.UNDEFINED_TOOL.id,
            rule: ExcellonErrorCode.UNDEFINED_TOOL.rule,
            severity: ExcellonErrorCode.UNDEFINED_TOOL.severity,
            message: ExcellonErrorCode.UNDEFINED_TOOL.message(stmt.name),
            startOffset: stmt.span.startOffset,
            endOffset: stmt.span.endOffset,
            line: stmt.span.line,
            column: stmt.span.col,
            toolName: stmt.name,
          });
        }
        activeTool = stmt.toolNumber;
      }
      continue;
    }

    if (stmt.kind === "drill_hit" || stmt.kind === "slot") {
      if (activeTool === null) {
        diagnostics.push({
          code: ExcellonErrorCode.DRILL_BEFORE_TOOL_SELECT.code,
          id: ExcellonErrorCode.DRILL_BEFORE_TOOL_SELECT.id,
          rule: ExcellonErrorCode.DRILL_BEFORE_TOOL_SELECT.rule,
          severity: ExcellonErrorCode.DRILL_BEFORE_TOOL_SELECT.severity,
          message: ExcellonErrorCode.DRILL_BEFORE_TOOL_SELECT.message(
            stmt.kind === "slot" ? "G85 slot" : "XY drill hit",
          ),
          startOffset: stmt.span.startOffset,
          endOffset: stmt.span.endOffset,
          line: stmt.span.line,
          column: stmt.span.col,
        });
      } else {
        usedTools.add(activeTool);
      }
    }
  }

  // EXC3003: Header started without '%' / 'M95' terminator
  if ((program.hasHeaderStart || program.toolDefinitions.length > 0) && !program.hasHeaderEnd) {
    diagnostics.push({
      code: ExcellonErrorCode.MISSING_HEADER_END.code,
      id: ExcellonErrorCode.MISSING_HEADER_END.id,
      rule: ExcellonErrorCode.MISSING_HEADER_END.rule,
      severity: ExcellonErrorCode.MISSING_HEADER_END.severity,
      message: ExcellonErrorCode.MISSING_HEADER_END.message(),
      startOffset: 0,
      endOffset: Math.min(3, program.span.endOffset),
      line: 1,
      column: 1,
    });
  }

  // EXC4001: Missing M30/M02 program terminator
  if (!program.hasProgramEnd) {
    diagnostics.push({
      code: ExcellonErrorCode.MISSING_PROGRAM_END.code,
      id: ExcellonErrorCode.MISSING_PROGRAM_END.id,
      rule: ExcellonErrorCode.MISSING_PROGRAM_END.rule,
      severity: ExcellonErrorCode.MISSING_PROGRAM_END.severity,
      message: ExcellonErrorCode.MISSING_PROGRAM_END.message(),
      startOffset: Math.max(0, program.span.endOffset - 1),
      endOffset: program.span.endOffset,
      line: program.span.endLine ?? 1,
      column: 1,
    });
  }

  // EXC4002: Missing unit directive (INCH / METRIC)
  if (program.unit === null) {
    diagnostics.push({
      code: ExcellonErrorCode.MISSING_UNIT_SPEC.code,
      id: ExcellonErrorCode.MISSING_UNIT_SPEC.id,
      rule: ExcellonErrorCode.MISSING_UNIT_SPEC.rule,
      severity: ExcellonErrorCode.MISSING_UNIT_SPEC.severity,
      message: ExcellonErrorCode.MISSING_UNIT_SPEC.message(),
      startOffset: 0,
      endOffset: Math.min(3, program.span.endOffset),
      line: 1,
      column: 1,
    });
  }

  // EXC4003: Defined tool never selected/used
  for (const tool of program.tools.values()) {
    if (!usedTools.has(tool.toolNumber)) {
      diagnostics.push({
        code: ExcellonErrorCode.UNUSED_TOOL.code,
        id: ExcellonErrorCode.UNUSED_TOOL.id,
        rule: ExcellonErrorCode.UNUSED_TOOL.rule,
        severity: ExcellonErrorCode.UNUSED_TOOL.severity,
        message: ExcellonErrorCode.UNUSED_TOOL.message(tool.name),
        startOffset: tool.span.startOffset,
        endOffset: tool.span.endOffset,
        line: tool.span.line,
        column: tool.span.col,
        toolName: tool.name,
      });
    }
  }

  return diagnostics;
}
