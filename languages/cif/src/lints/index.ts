// SPDX-License-Identifier: AGPL-3.0-or-later

import { lookupMosisLayerRule } from "../catalog/cif-std-schemas.js";
import { CifErrorCode, type CifSeverity } from "../errors.js";
import type { CifCommand, CifDocument } from "../types.js";

export interface CifDiagnostic {
  id: string;
  code: string;
  rule: string;
  severity: CifSeverity;
  message: string;
  line: number;
  column: number;
  endLine?: number | undefined;
  endColumn?: number | undefined;
  startOffset?: number | undefined;
  endOffset?: number | undefined;
  tags?: ("unnecessary" | "deprecated")[] | undefined;
  symbolId?: number | undefined;
  layer?: string | undefined;
}

interface CifDiagLoc {
  line: number;
  column: number;
  endLine: number;
  endColumn: number;
  startOffset?: number | undefined;
  endOffset?: number | undefined;
}

function buildLineStarts(text: string): number[] {
  const starts = [0];
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) starts.push(i + 1);
  }
  return starts;
}

function offsetToLineCol(starts: number[], offset: number): { line: number; column: number } {
  let lo = 0;
  let hi = starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if ((starts[mid] ?? 0) <= offset) lo = mid;
    else hi = mid - 1;
  }
  return { line: lo + 1, column: offset - (starts[lo] ?? 0) + 1 };
}

function resolveCifLoc(
  doc: CifDocument,
  starts: number[] | null,
  line: number,
  column: number,
  startOffset?: number,
  endOffset?: number,
): CifDiagLoc {
  if (typeof startOffset === "number" && typeof endOffset === "number" && endOffset > startOffset) {
    if (starts) {
      const s = offsetToLineCol(starts, startOffset);
      const e = offsetToLineCol(starts, endOffset);
      return {
        line: s.line,
        column: s.column,
        endLine: e.line,
        endColumn: e.column,
        startOffset,
        endOffset,
      };
    }
    return {
      line,
      column,
      endLine: line,
      endColumn: column + (endOffset - startOffset),
      startOffset,
      endOffset,
    };
  }
  if (doc.rawText !== undefined) {
    const rawLines = doc.rawText.split(/\r?\n/);
    const rawLine = rawLines[Math.max(0, line - 1)] ?? "";
    const trimmedEnd = rawLine.trimEnd().length;
    const endCol = Math.max(column + 1, trimmedEnd + 1);
    return { line, column, endLine: line, endColumn: endCol };
  }
  return { line, column, endLine: line, endColumn: column + 1 };
}

export interface CifLintOptions {
  /**
   * Value of 1 Mead-Conway lambda (λ) in CIF units (centimicrons).
   * Default: `100` (1 λ = 1.0 µm = 100 CIF units).
   */
  lambdaCifUnits?: number;
  /**
   * Enable MOSIS SCMOS / Mead-Conway minimum-width DRC checks.
   * Default: `true`.
   */
  checkDrc?: boolean;
}

function checkCommandList(
  commands: CifCommand[],
  doc: CifDocument,
  starts: number[] | null,
  scaleFactor: number,
  lambdaCifUnits: number,
  checkDrc: boolean,
  diags: CifDiagnostic[],
  symbolId?: number,
): void {
  let currentLayer: string | null = null;

  for (const cmd of commands) {
    const cmdLoc = resolveCifLoc(doc, starts, cmd.line, cmd.column, cmd.startOffset, cmd.endOffset);
    if (cmd.kind === "L") {
      currentLayer = cmd.layer;
      continue;
    }

    if (cmd.kind === "C") {
      if (!doc.symbols.has(cmd.symbolId)) {
        diags.push({
          id: CifErrorCode.UNDEFINED_SYMBOL_CALL.code,
          code: CifErrorCode.UNDEFINED_SYMBOL_CALL.code,
          rule: CifErrorCode.UNDEFINED_SYMBOL_CALL.rule,
          severity: CifErrorCode.UNDEFINED_SYMBOL_CALL.severity,
          message: CifErrorCode.UNDEFINED_SYMBOL_CALL.message(cmd.symbolId),
          ...cmdLoc,
          symbolId: cmd.symbolId,
        });
      }
      for (const t of cmd.transforms) {
        if (t.kind === "R" && t.x === 0 && t.y === 0) {
          diags.push({
            id: CifErrorCode.ZERO_ROTATION_VECTOR.code,
            code: CifErrorCode.ZERO_ROTATION_VECTOR.code,
            rule: CifErrorCode.ZERO_ROTATION_VECTOR.rule,
            severity: CifErrorCode.ZERO_ROTATION_VECTOR.severity,
            message: CifErrorCode.ZERO_ROTATION_VECTOR.message(`C ${cmd.symbolId} R`),
            ...cmdLoc,
            symbolId,
          });
        }
      }
      continue;
    }

    if (cmd.kind === "B" || cmd.kind === "P" || cmd.kind === "R" || cmd.kind === "W") {
      if (!currentLayer) {
        diags.push({
          id: CifErrorCode.GEOMETRY_BEFORE_LAYER.code,
          code: CifErrorCode.GEOMETRY_BEFORE_LAYER.code,
          rule: CifErrorCode.GEOMETRY_BEFORE_LAYER.rule,
          severity: CifErrorCode.GEOMETRY_BEFORE_LAYER.severity,
          message: CifErrorCode.GEOMETRY_BEFORE_LAYER.message(cmd.kind),
          ...cmdLoc,
          symbolId,
        });
      }

      const layerRule = currentLayer ? lookupMosisLayerRule(currentLayer) : undefined;

      if (cmd.kind === "B") {
        if (cmd.length <= 0 || cmd.width <= 0) {
          diags.push({
            id: CifErrorCode.NON_POSITIVE_BOX_DIM.code,
            code: CifErrorCode.NON_POSITIVE_BOX_DIM.code,
            rule: CifErrorCode.NON_POSITIVE_BOX_DIM.rule,
            severity: CifErrorCode.NON_POSITIVE_BOX_DIM.severity,
            message: CifErrorCode.NON_POSITIVE_BOX_DIM.message(cmd.length, cmd.width),
            ...cmdLoc,
            symbolId,
            layer: currentLayer ?? undefined,
          });
        } else if (checkDrc && layerRule) {
          const minFeature = Math.min(cmd.length, cmd.width) * scaleFactor;
          const required = layerRule.minWidthLambda * lambdaCifUnits;
          if (minFeature + 1e-9 < required) {
            diags.push({
              id: CifErrorCode.DRC_MIN_WIDTH_VIOLATION.code,
              code: CifErrorCode.DRC_MIN_WIDTH_VIOLATION.code,
              rule: CifErrorCode.DRC_MIN_WIDTH_VIOLATION.rule,
              severity: CifErrorCode.DRC_MIN_WIDTH_VIOLATION.severity,
              message: CifErrorCode.DRC_MIN_WIDTH_VIOLATION.message(
                layerRule.layer,
                minFeature,
                required,
                layerRule.minWidthLambda,
              ),
              ...cmdLoc,
              symbolId,
              layer: layerRule.layer,
            });
          }
        }
        if (cmd.direction && cmd.direction.x === 0 && cmd.direction.y === 0) {
          diags.push({
            id: CifErrorCode.ZERO_ROTATION_VECTOR.code,
            code: CifErrorCode.ZERO_ROTATION_VECTOR.code,
            rule: CifErrorCode.ZERO_ROTATION_VECTOR.rule,
            severity: CifErrorCode.ZERO_ROTATION_VECTOR.severity,
            message: CifErrorCode.ZERO_ROTATION_VECTOR.message("B"),
            ...cmdLoc,
            symbolId,
            layer: currentLayer ?? undefined,
          });
        }
      } else if (cmd.kind === "R") {
        if (cmd.diameter <= 0) {
          diags.push({
            id: CifErrorCode.NON_POSITIVE_ROUNDFLASH_DIM.code,
            code: CifErrorCode.NON_POSITIVE_ROUNDFLASH_DIM.code,
            rule: CifErrorCode.NON_POSITIVE_ROUNDFLASH_DIM.rule,
            severity: CifErrorCode.NON_POSITIVE_ROUNDFLASH_DIM.severity,
            message: CifErrorCode.NON_POSITIVE_ROUNDFLASH_DIM.message(cmd.diameter),
            ...cmdLoc,
            symbolId,
            layer: currentLayer ?? undefined,
          });
        } else if (checkDrc && layerRule) {
          const scaledDiameter = cmd.diameter * scaleFactor;
          const required = layerRule.minWidthLambda * lambdaCifUnits;
          if (scaledDiameter + 1e-9 < required) {
            diags.push({
              id: CifErrorCode.DRC_MIN_WIDTH_VIOLATION.code,
              code: CifErrorCode.DRC_MIN_WIDTH_VIOLATION.code,
              rule: CifErrorCode.DRC_MIN_WIDTH_VIOLATION.rule,
              severity: CifErrorCode.DRC_MIN_WIDTH_VIOLATION.severity,
              message: CifErrorCode.DRC_MIN_WIDTH_VIOLATION.message(
                layerRule.layer,
                scaledDiameter,
                required,
                layerRule.minWidthLambda,
              ),
              ...cmdLoc,
              symbolId,
              layer: layerRule.layer,
            });
          }
        }
      } else if (cmd.kind === "W") {
        if (cmd.width <= 0 || cmd.points.length < 2) {
          diags.push({
            id: CifErrorCode.NON_POSITIVE_WIRE_DIM.code,
            code: CifErrorCode.NON_POSITIVE_WIRE_DIM.code,
            rule: CifErrorCode.NON_POSITIVE_WIRE_DIM.rule,
            severity: CifErrorCode.NON_POSITIVE_WIRE_DIM.severity,
            message: CifErrorCode.NON_POSITIVE_WIRE_DIM.message(cmd.width, cmd.points.length),
            ...cmdLoc,
            symbolId,
            layer: currentLayer ?? undefined,
          });
        } else if (checkDrc && layerRule) {
          const scaledWidth = cmd.width * scaleFactor;
          const required = layerRule.minWidthLambda * lambdaCifUnits;
          if (scaledWidth + 1e-9 < required) {
            diags.push({
              id: CifErrorCode.DRC_MIN_WIDTH_VIOLATION.code,
              code: CifErrorCode.DRC_MIN_WIDTH_VIOLATION.code,
              rule: CifErrorCode.DRC_MIN_WIDTH_VIOLATION.rule,
              severity: CifErrorCode.DRC_MIN_WIDTH_VIOLATION.severity,
              message: CifErrorCode.DRC_MIN_WIDTH_VIOLATION.message(
                layerRule.layer,
                scaledWidth,
                required,
                layerRule.minWidthLambda,
              ),
              ...cmdLoc,
              symbolId,
              layer: layerRule.layer,
            });
          }
        }
      } else if (cmd.kind === "P") {
        if (cmd.points.length < 3) {
          diags.push({
            id: CifErrorCode.DEGENERATE_POLYGON.code,
            code: CifErrorCode.DEGENERATE_POLYGON.code,
            rule: CifErrorCode.DEGENERATE_POLYGON.rule,
            severity: CifErrorCode.DEGENERATE_POLYGON.severity,
            message: CifErrorCode.DEGENERATE_POLYGON.message(cmd.points.length),
            ...cmdLoc,
            symbolId,
            layer: currentLayer ?? undefined,
          });
        }
      }
    }
  }
}

function detectCallCycles(doc: CifDocument, starts: number[] | null, diags: CifDiagnostic[]): void {
  const visited = new Set<number>();
  const inStack = new Set<number>();
  const reportedCycles = new Set<string>();

  const dfs = (symId: number, path: number[]): void => {
    visited.add(symId);
    inStack.add(symId);
    const sym = doc.symbols.get(symId);
    if (sym) {
      for (const cmd of sym.commands) {
        if (cmd.kind !== "C") continue;
        const target = cmd.symbolId;
        if (inStack.has(target)) {
          const cycleStart = path.indexOf(target);
          const cycleNodes = [...path.slice(cycleStart >= 0 ? cycleStart : 0), target];
          const key = cycleNodes.join("->");
          if (!reportedCycles.has(key)) {
            reportedCycles.add(key);
            diags.push({
              id: CifErrorCode.RECURSIVE_SYMBOL_CYCLE.code,
              code: CifErrorCode.RECURSIVE_SYMBOL_CYCLE.code,
              rule: CifErrorCode.RECURSIVE_SYMBOL_CYCLE.rule,
              severity: CifErrorCode.RECURSIVE_SYMBOL_CYCLE.severity,
              message: CifErrorCode.RECURSIVE_SYMBOL_CYCLE.message(cycleNodes.map((n) => `DS ${n}`).join(" -> ")),
              ...resolveCifLoc(doc, starts, cmd.line, cmd.column, cmd.startOffset, cmd.endOffset),
              symbolId: symId,
            });
          }
        } else if (!visited.has(target) && doc.symbols.has(target)) {
          dfs(target, [...path, target]);
        }
      }
    }
    inStack.delete(symId);
  };

  for (const symId of doc.symbolOrder) {
    if (!visited.has(symId)) {
      dfs(symId, [symId]);
    }
  }
}

/**
 * Validates a parsed CIF 2.0 document for syntax, structural, semantic, call-cycle, and DRC errors.
 */
export function lintCif(doc: CifDocument, options?: CifLintOptions): CifDiagnostic[] {
  const lambdaCifUnits = options?.lambdaCifUnits ?? 100;
  const checkDrc = options?.checkDrc ?? true;
  const diags: CifDiagnostic[] = [];
  const starts = doc.rawText !== undefined ? buildLineStarts(doc.rawText) : null;

  // 1. Parse / syntax errors (CIF1001)
  for (const err of doc.parseErrors) {
    diags.push({
      id: CifErrorCode.SYNTAX_ERROR.code,
      code: CifErrorCode.SYNTAX_ERROR.code,
      rule: CifErrorCode.SYNTAX_ERROR.rule,
      severity: CifErrorCode.SYNTAX_ERROR.severity,
      message: CifErrorCode.SYNTAX_ERROR.message(err.message),
      ...resolveCifLoc(doc, starts, err.line, err.column, err.startOffset, err.endOffset),
    });
  }

  // 2. Missing E terminator (CIF1002)
  if (!doc.hasEndCommand) {
    const lastCmd = doc.allCommands[doc.allCommands.length - 1];
    diags.push({
      id: CifErrorCode.MISSING_END_COMMAND.code,
      code: CifErrorCode.MISSING_END_COMMAND.code,
      rule: CifErrorCode.MISSING_END_COMMAND.rule,
      severity: CifErrorCode.MISSING_END_COMMAND.severity,
      message: CifErrorCode.MISSING_END_COMMAND.message(),
      ...resolveCifLoc(doc, starts, lastCmd?.line ?? 1, lastCmd?.column ?? 1, lastCmd?.startOffset, lastCmd?.endOffset),
    });
  }

  // 3. Unmatched DF (CIF2002)
  for (const df of doc.unmatchedDefFinishes) {
    diags.push({
      id: CifErrorCode.UNMATCHED_DF.code,
      code: CifErrorCode.UNMATCHED_DF.code,
      rule: CifErrorCode.UNMATCHED_DF.rule,
      severity: CifErrorCode.UNMATCHED_DF.severity,
      message: CifErrorCode.UNMATCHED_DF.message(),
      ...resolveCifLoc(doc, starts, df.line, df.column, df.startOffset, df.endOffset),
    });
  }

  // 4. Nested DS (CIF2003)
  for (const nested of doc.nestedDefStarts) {
    diags.push({
      id: CifErrorCode.NESTED_DS.code,
      code: CifErrorCode.NESTED_DS.code,
      rule: CifErrorCode.NESTED_DS.rule,
      severity: CifErrorCode.NESTED_DS.severity,
      message: CifErrorCode.NESTED_DS.message(nested.id, nested.parentId),
      ...resolveCifLoc(doc, starts, nested.line, nested.column, nested.startOffset, nested.endOffset),
      symbolId: nested.id,
    });
  }

  // 5. Duplicate symbol IDs (CIF2004)
  for (const dup of doc.duplicateSymbolIds) {
    diags.push({
      id: CifErrorCode.DUPLICATE_SYMBOL_ID.code,
      code: CifErrorCode.DUPLICATE_SYMBOL_ID.code,
      rule: CifErrorCode.DUPLICATE_SYMBOL_ID.rule,
      severity: CifErrorCode.DUPLICATE_SYMBOL_ID.severity,
      message: CifErrorCode.DUPLICATE_SYMBOL_ID.message(dup.id),
      ...resolveCifLoc(doc, starts, dup.line, dup.column, dup.startOffset, dup.endOffset),
      symbolId: dup.id,
    });
  }

  // 6. Per-symbol checks (unmatched DS, scale factor, body commands)
  for (const sym of doc.symbols.values()) {
    const dsCmd = doc.allCommands.find((c) => c.kind === "DS" && c.symbolId === sym.id && c.line === sym.startLine);
    const dsLoc = resolveCifLoc(
      doc,
      starts,
      sym.startLine,
      dsCmd?.column ?? 1,
      dsCmd?.startOffset ?? sym.startOffset,
      dsCmd?.endOffset,
    );
    if (!sym.closed) {
      diags.push({
        id: CifErrorCode.UNMATCHED_DS.code,
        code: CifErrorCode.UNMATCHED_DS.code,
        rule: CifErrorCode.UNMATCHED_DS.rule,
        severity: CifErrorCode.UNMATCHED_DS.severity,
        message: CifErrorCode.UNMATCHED_DS.message(sym.id),
        ...dsLoc,
        symbolId: sym.id,
      });
    }
    if (sym.scaleA <= 0 || sym.scaleB <= 0) {
      diags.push({
        id: CifErrorCode.INVALID_SCALE_FACTOR.code,
        code: CifErrorCode.INVALID_SCALE_FACTOR.code,
        rule: CifErrorCode.INVALID_SCALE_FACTOR.rule,
        severity: CifErrorCode.INVALID_SCALE_FACTOR.severity,
        message: CifErrorCode.INVALID_SCALE_FACTOR.message(sym.id, sym.scaleA, sym.scaleB),
        ...dsLoc,
        symbolId: sym.id,
      });
    }
    const scaleFactor = sym.scaleA > 0 && sym.scaleB > 0 ? sym.scaleA / sym.scaleB : 1;
    checkCommandList(sym.commands, doc, starts, scaleFactor, lambdaCifUnits, checkDrc, diags, sym.id);
  }

  // 7. Top-level commands
  checkCommandList(doc.topLevelCommands, doc, starts, 1, lambdaCifUnits, checkDrc, diags);

  // 8. Recursive symbol call cycle detection (CIF3002)
  detectCallCycles(doc, starts, diags);

  return diags;
}

export { CifErrorCode };
