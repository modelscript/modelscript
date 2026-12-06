// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Static Analysis & Semantic Linter for `@modelscript/pds3`.
 *
 * Implements diagnostic rules PDS31001–PDS34002 for NASA PDS3 ODL syntax,
 * block balance, duplicate keywords in scope, `PDS_VERSION_ID` validation,
 * unit expressions, and terminating `END` markers.
 */

import { Pds3ErrorCode } from "../errors.js";
import { parsePds3 } from "../parser/index.js";
import type { Pds3Attribute, Pds3Block, Pds3DiagnosticSeverity, Pds3Program } from "../types.js";

export interface Pds3Diagnostic {
  code: number;
  id: string;
  rule: string;
  severity: Pds3DiagnosticSeverity;
  message: string;
  line: number;
  column: number;
  startOffset: number;
  endOffset: number;
}

const CODE_BY_ID: Record<string, number> = {
  [Pds3ErrorCode.SYNTAX_ERROR.id]: Pds3ErrorCode.SYNTAX_ERROR.code,
  [Pds3ErrorCode.UNCLOSED_BLOCK.id]: Pds3ErrorCode.UNCLOSED_BLOCK.code,
  [Pds3ErrorCode.MISMATCHED_BLOCK_END.id]: Pds3ErrorCode.MISMATCHED_BLOCK_END.code,
  [Pds3ErrorCode.DUPLICATE_KEYWORD.id]: Pds3ErrorCode.DUPLICATE_KEYWORD.code,
  [Pds3ErrorCode.UNEXPECTED_END_BLOCK.id]: Pds3ErrorCode.UNEXPECTED_END_BLOCK.code,
  [Pds3ErrorCode.INVALID_PDS_VERSION.id]: Pds3ErrorCode.INVALID_PDS_VERSION.code,
  [Pds3ErrorCode.MISSING_PDS_VERSION.id]: Pds3ErrorCode.MISSING_PDS_VERSION.code,
  [Pds3ErrorCode.INVALID_UNIT_EXPRESSION.id]: Pds3ErrorCode.INVALID_UNIT_EXPRESSION.code,
  [Pds3ErrorCode.MISSING_END_STATEMENT.id]: Pds3ErrorCode.MISSING_END_STATEMENT.code,
  [Pds3ErrorCode.EMPTY_BLOCK.id]: Pds3ErrorCode.EMPTY_BLOCK.code,
};

function checkDuplicateKeywords(attrs: Pds3Attribute[], scopeName: string, out: Pds3Diagnostic[]): void {
  const seen = new Set<string>();
  for (const attr of attrs) {
    const qualifiedKey = attr.isPointer ? `^${attr.key}` : attr.key;
    if (seen.has(qualifiedKey)) {
      const def = Pds3ErrorCode.DUPLICATE_KEYWORD;
      out.push({
        code: def.code,
        id: def.id,
        rule: def.rule,
        severity: def.severity,
        message: def.message(qualifiedKey, scopeName),
        line: attr.keySpan.line,
        column: attr.keySpan.col,
        startOffset: attr.keySpan.startOffset,
        endOffset: attr.keySpan.endOffset,
      });
    } else {
      seen.add(qualifiedKey);
    }
  }
}

function checkBlockTree(block: Pds3Block, out: Pds3Diagnostic[]): void {
  if (block.attributes.length === 0 && block.children.length === 0) {
    const def = Pds3ErrorCode.EMPTY_BLOCK;
    out.push({
      code: def.code,
      id: def.id,
      rule: def.rule,
      severity: def.severity,
      message: def.message(block.kind, block.name),
      line: block.span.line,
      column: block.span.col,
      startOffset: block.span.startOffset,
      endOffset: block.span.endOffset,
    });
  }
  checkDuplicateKeywords(block.attributes, `${block.kind.toUpperCase()} '${block.path}'`, out);
  for (const child of block.children) {
    checkBlockTree(child, out);
  }
}

/**
 * Runs all static semantic checks on a PDS3 ODL source string or parsed `Pds3Program`.
 */
export function lintPds3(textOrProgram: string | Pds3Program): Pds3Diagnostic[] {
  const program = typeof textOrProgram === "string" ? parsePds3(textOrProgram) : textOrProgram;
  const diagnostics: Pds3Diagnostic[] = [];

  // 1. Parser syntax & structural diagnostics
  for (const pd of program.parseDiagnostics) {
    diagnostics.push({
      code: CODE_BY_ID[pd.code] ?? Pds3ErrorCode.SYNTAX_ERROR.code,
      id: pd.code,
      rule: pd.rule,
      severity: pd.severity,
      message: pd.message,
      line: pd.span.line,
      column: pd.span.col,
      startOffset: pd.span.startOffset,
      endOffset: pd.span.endOffset,
    });
  }

  // 2. PDS_VERSION_ID validation
  const versionAttr = program.attributes.find((a) => !a.isPointer && a.key === "PDS_VERSION_ID");
  if (!versionAttr || program.pdsVersionId === undefined) {
    const def = Pds3ErrorCode.MISSING_PDS_VERSION;
    const firstAttr = program.attributes[0];
    diagnostics.push({
      code: def.code,
      id: def.id,
      rule: def.rule,
      severity: def.severity,
      message: def.message(),
      line: firstAttr ? firstAttr.span.line : 1,
      column: firstAttr ? firstAttr.span.col : 1,
      startOffset: firstAttr ? firstAttr.span.startOffset : 0,
      endOffset: firstAttr ? firstAttr.span.endOffset : 0,
    });
  } else if (program.pdsVersionId.toUpperCase() !== "PDS3") {
    const def = Pds3ErrorCode.INVALID_PDS_VERSION;
    diagnostics.push({
      code: def.code,
      id: def.id,
      rule: def.rule,
      severity: def.severity,
      message: def.message(program.pdsVersionId),
      line: versionAttr.value.span.line,
      column: versionAttr.value.span.col,
      startOffset: versionAttr.value.span.startOffset,
      endOffset: versionAttr.value.span.endOffset,
    });
  }

  // 3. Duplicate keywords within each lexical scope
  checkDuplicateKeywords(program.attributes, "top-level label scope", diagnostics);
  for (const block of program.blocks) {
    checkBlockTree(block, diagnostics);
  }

  // 4. Unit expression validation
  for (const attr of program.allAttributes) {
    if (attr.unit !== undefined) {
      const trimmed = attr.unit.trim();
      if (trimmed.length === 0 || !/^[A-Za-z0-9_/*^+\-.()\s]+$/.test(trimmed)) {
        const def = Pds3ErrorCode.INVALID_UNIT_EXPRESSION;
        diagnostics.push({
          code: def.code,
          id: def.id,
          rule: def.rule,
          severity: def.severity,
          message: def.message(attr.unit, attr.path),
          line: attr.value.span.line,
          column: attr.value.span.col,
          startOffset: attr.value.span.startOffset,
          endOffset: attr.value.span.endOffset,
        });
      }
    }
  }

  // 5. Terminating END statement check
  if (!program.hasEnd) {
    const def = Pds3ErrorCode.MISSING_END_STATEMENT;
    const lastAttr = program.allAttributes[program.allAttributes.length - 1];
    const lastBlock = program.allBlocks[program.allBlocks.length - 1];
    const anchor = lastAttr?.span ?? lastBlock?.span;
    diagnostics.push({
      code: def.code,
      id: def.id,
      rule: def.rule,
      severity: def.severity,
      message: def.message(),
      line: anchor ? anchor.line : 1,
      column: anchor ? anchor.col : 1,
      startOffset: anchor ? anchor.startOffset : 0,
      endOffset: anchor ? anchor.endOffset : 0,
    });
  }

  return diagnostics;
}
