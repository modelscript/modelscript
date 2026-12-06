// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  cstToAnnisqlDocument,
  parseAnnisqlSource,
  spanOf,
  type AnnisAttrConstraint,
  type AnnisDocumentModel,
  type GenericSyntaxNode,
} from "./ast.js";
import { AnnisqlErrorCode } from "./errors.js";

export interface AnnisqlLintDiagnostic {
  readonly code: string;
  readonly rule: string;
  readonly severity: "error" | "warning" | "info";
  readonly message: string;
  readonly startOffset: number;
  readonly endOffset: number;
}

function validateRegex(pattern: string): string | null {
  try {
    new RegExp(`^(?:${pattern})$`);
    return null;
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
}

function checkConstraints(constraints: readonly AnnisAttrConstraint[], diagnostics: AnnisqlLintDiagnostic[]): void {
  for (const c of constraints) {
    if (c.valueKind === "regex") {
      const err = validateRegex(c.pattern);
      if (err !== null) {
        diagnostics.push({
          code: AnnisqlErrorCode.INVALID_REGEX.code,
          rule: AnnisqlErrorCode.INVALID_REGEX.rule,
          severity: AnnisqlErrorCode.INVALID_REGEX.severity,
          message: AnnisqlErrorCode.INVALID_REGEX.message(c.pattern, err),
          startOffset: c.valueSpan.startOffset,
          endOffset: c.valueSpan.endOffset,
        });
      }
    }
  }
}

/**
 * Runs semantic ANNIS Query Language checks on an `AnnisDocumentModel`:
 * - `AQL1001`: Syntax errors
 * - `AQL2001`: Undefined `#N` node reference in relation constraint
 * - `AQL2002`: Empty query
 * - `AQL3001`: Invalid regex literal
 */
export function lintAnnisqlModel(doc: AnnisDocumentModel): AnnisqlLintDiagnostic[] {
  const diagnostics: AnnisqlLintDiagnostic[] = [];

  for (const err of doc.parseErrors) {
    diagnostics.push({
      code: AnnisqlErrorCode.PARSE_ERROR.code,
      rule: AnnisqlErrorCode.PARSE_ERROR.rule,
      severity: AnnisqlErrorCode.PARSE_ERROR.severity,
      message: AnnisqlErrorCode.PARSE_ERROR.message(err.message),
      startOffset: err.startOffset,
      endOffset: err.endOffset,
    });
  }

  if (doc.queries.length === 0 && doc.parseErrors.length === 0) {
    diagnostics.push({
      code: AnnisqlErrorCode.EMPTY_QUERY.code,
      rule: AnnisqlErrorCode.EMPTY_QUERY.rule,
      severity: AnnisqlErrorCode.EMPTY_QUERY.severity,
      message: AnnisqlErrorCode.EMPTY_QUERY.message(),
      startOffset: 0,
      endOffset: 0,
    });
    return diagnostics;
  }

  for (const q of doc.queries) {
    if (q.nodes.length === 0 && q.relations.length === 0) {
      diagnostics.push({
        code: AnnisqlErrorCode.EMPTY_QUERY.code,
        rule: AnnisqlErrorCode.EMPTY_QUERY.rule,
        severity: AnnisqlErrorCode.EMPTY_QUERY.severity,
        message: AnnisqlErrorCode.EMPTY_QUERY.message(),
        startOffset: q.span.startOffset,
        endOffset: q.span.endOffset,
      });
      continue;
    }

    const nodeCount = q.nodes.length;
    for (const node of q.nodes) {
      checkConstraints(node.constraints, diagnostics);
    }

    for (const rel of q.relations) {
      checkConstraints(rel.edgeAttrs, diagnostics);

      if (rel.leftRef < 1 || rel.leftRef > nodeCount) {
        diagnostics.push({
          code: AnnisqlErrorCode.UNDEFINED_NODE_REF.code,
          rule: AnnisqlErrorCode.UNDEFINED_NODE_REF.rule,
          severity: AnnisqlErrorCode.UNDEFINED_NODE_REF.severity,
          message: AnnisqlErrorCode.UNDEFINED_NODE_REF.message(rel.leftRaw, nodeCount),
          startOffset: rel.leftSpan.startOffset,
          endOffset: rel.leftSpan.endOffset,
        });
      }
      if (rel.rightRef < 1 || rel.rightRef > nodeCount) {
        diagnostics.push({
          code: AnnisqlErrorCode.UNDEFINED_NODE_REF.code,
          rule: AnnisqlErrorCode.UNDEFINED_NODE_REF.rule,
          severity: AnnisqlErrorCode.UNDEFINED_NODE_REF.severity,
          message: AnnisqlErrorCode.UNDEFINED_NODE_REF.message(rel.rightRaw, nodeCount),
          startOffset: rel.rightSpan.startOffset,
          endOffset: rel.rightSpan.endOffset,
        });
      }
    }
  }

  return diagnostics;
}

/**
 * Runs static semantic lints over a parsed `@modelscript/annisql` WASM GLR CST.
 */
export function lintAnnisqlDocument(rootNode: GenericSyntaxNode, sourceText?: string): AnnisqlLintDiagnostic[] {
  const model = cstToAnnisqlDocument(rootNode, sourceText);
  const diagnostics = lintAnnisqlModel(model);

  const rootHasErr = typeof rootNode.hasError === "function" ? rootNode.hasError() : Boolean(rootNode.hasError);
  if (rootHasErr && !diagnostics.some((d) => d.code === AnnisqlErrorCode.PARSE_ERROR.code)) {
    diagnostics.unshift({
      code: AnnisqlErrorCode.PARSE_ERROR.code,
      rule: AnnisqlErrorCode.PARSE_ERROR.rule,
      severity: AnnisqlErrorCode.PARSE_ERROR.severity,
      message: "ANNISQL syntax error in query.",
      ...spanOf(rootNode),
    });
  }

  return diagnostics;
}

/**
 * Convenience wrapper that parses raw AQL text and runs `lintAnnisqlModel`.
 */
export function lintAnnisqlSource(sourceText: string): AnnisqlLintDiagnostic[] {
  return lintAnnisqlModel(parseAnnisqlSource(sourceText));
}
