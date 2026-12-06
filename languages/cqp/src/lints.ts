// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  cstToCqpDocument,
  parseCqpSource,
  spanOf,
  type CqpAtomNode,
  type CqpBoolNode,
  type CqpDocumentModel,
  type CqpSequenceNode,
  type GenericSyntaxNode,
} from "./ast.js";
import { CqpErrorCode } from "./errors.js";

export interface CqpLintDiagnostic {
  readonly code: string;
  readonly rule: string;
  readonly severity: "error" | "warning" | "info";
  readonly message: string;
  readonly startOffset: number;
  readonly endOffset: number;
}

export interface CqpLintOptions {
  /** Override or extend the recognized structural `within` region tags. */
  knownStructuralTags?: Iterable<string> | undefined;
}

export const DEFAULT_KNOWN_WITHIN_TAGS = new Set([
  "s",
  "p",
  "text",
  "doc",
  "div",
  "head",
  "u",
  "turn",
  "np",
  "vp",
  "pp",
  "clause",
  "sent",
  "seg",
  "chapter",
  "section",
  "body",
  "title",
  "l",
  "lg",
  "ne",
]);

function validateRegexPattern(pattern: string): string | null {
  try {
    new RegExp(`^(?:${pattern})$`);
    return null;
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
}

function validateBoolExpr(expr: CqpBoolNode, diagnostics: CqpLintDiagnostic[]): void {
  switch (expr.kind) {
    case "or":
    case "and":
      for (const item of expr.items) validateBoolExpr(item, diagnostics);
      break;
    case "not":
      validateBoolExpr(expr.inner, diagnostics);
      break;
    case "attr": {
      const regexErr = validateRegexPattern(expr.pattern);
      if (regexErr !== null) {
        diagnostics.push({
          code: CqpErrorCode.INVALID_REGEX.code,
          rule: CqpErrorCode.INVALID_REGEX.rule,
          severity: CqpErrorCode.INVALID_REGEX.severity,
          message: CqpErrorCode.INVALID_REGEX.message(expr.pattern, regexErr),
          startOffset: expr.patternSpan.startOffset,
          endOffset: expr.patternSpan.endOffset,
        });
      }
      break;
    }
  }
}

function validateAtom(atom: CqpAtomNode, diagnostics: CqpLintDiagnostic[]): void {
  switch (atom.kind) {
    case "token":
      if (atom.expr) validateBoolExpr(atom.expr, diagnostics);
      break;
    case "group":
      for (const br of atom.branches) validateSequence(br, diagnostics);
      break;
    case "word": {
      const regexErr = validateRegexPattern(atom.pattern);
      if (regexErr !== null) {
        diagnostics.push({
          code: CqpErrorCode.INVALID_REGEX.code,
          rule: CqpErrorCode.INVALID_REGEX.rule,
          severity: CqpErrorCode.INVALID_REGEX.severity,
          message: CqpErrorCode.INVALID_REGEX.message(atom.pattern, regexErr),
          startOffset: atom.span.startOffset,
          endOffset: atom.span.endOffset,
        });
      }
      break;
    }
    case "capture":
      validateAtom(atom.target, diagnostics);
      break;
  }
}

function validateSequence(seq: CqpSequenceNode, diagnostics: CqpLintDiagnostic[]): void {
  for (const item of seq.items) {
    validateAtom(item.atom, diagnostics);
    if (item.quantifier && item.quantifier.max !== null && item.quantifier.min > item.quantifier.max) {
      diagnostics.push({
        code: CqpErrorCode.INVALID_QUANTIFIER.code,
        rule: CqpErrorCode.INVALID_QUANTIFIER.rule,
        severity: CqpErrorCode.INVALID_QUANTIFIER.severity,
        message: CqpErrorCode.INVALID_QUANTIFIER.message(item.quantifier.min, item.quantifier.max),
        startOffset: item.quantifier.span.startOffset,
        endOffset: item.quantifier.span.endOffset,
      });
    }
  }
}

/**
 * Core semantic linter operating on a `CqpDocumentModel`.
 */
export function lintCqpModel(doc: CqpDocumentModel, options: CqpLintOptions = {}): CqpLintDiagnostic[] {
  const diagnostics: CqpLintDiagnostic[] = [];
  const knownTags = options.knownStructuralTags ? new Set(options.knownStructuralTags) : DEFAULT_KNOWN_WITHIN_TAGS;

  for (const err of doc.parseErrors) {
    diagnostics.push({
      code: CqpErrorCode.PARSE_ERROR.code,
      rule: CqpErrorCode.PARSE_ERROR.rule,
      severity: CqpErrorCode.PARSE_ERROR.severity,
      message: CqpErrorCode.PARSE_ERROR.message(err.message),
      startOffset: err.startOffset,
      endOffset: err.endOffset,
    });
  }

  if (doc.queries.length === 0 && doc.parseErrors.length === 0) {
    diagnostics.push({
      code: CqpErrorCode.EMPTY_QUERY.code,
      rule: CqpErrorCode.EMPTY_QUERY.rule,
      severity: CqpErrorCode.EMPTY_QUERY.severity,
      message: CqpErrorCode.EMPTY_QUERY.message(),
      startOffset: 0,
      endOffset: 0,
    });
    return diagnostics;
  }

  for (const q of doc.queries) {
    if (q.branches.length === 0) {
      diagnostics.push({
        code: CqpErrorCode.EMPTY_QUERY.code,
        rule: CqpErrorCode.EMPTY_QUERY.rule,
        severity: CqpErrorCode.EMPTY_QUERY.severity,
        message: CqpErrorCode.EMPTY_QUERY.message(),
        startOffset: q.span.startOffset,
        endOffset: q.span.endOffset,
      });
    }
    for (const br of q.branches) {
      validateSequence(br, diagnostics);
    }
    if (q.within && !knownTags.has(q.within.tag)) {
      diagnostics.push({
        code: CqpErrorCode.UNKNOWN_WITHIN_TAG.code,
        rule: CqpErrorCode.UNKNOWN_WITHIN_TAG.rule,
        severity: CqpErrorCode.UNKNOWN_WITHIN_TAG.severity,
        message: CqpErrorCode.UNKNOWN_WITHIN_TAG.message(q.within.tag),
        startOffset: q.within.tagSpan.startOffset,
        endOffset: q.within.tagSpan.endOffset,
      });
    }
  }

  return diagnostics;
}

/**
 * Runs static semantic lints over a parsed `@modelscript/cqp` WASM GLR CST.
 */
export function lintCqpDocument(
  rootNode: GenericSyntaxNode,
  sourceText?: string,
  options: CqpLintOptions = {},
): CqpLintDiagnostic[] {
  const model = cstToCqpDocument(rootNode, sourceText);
  const diagnostics = lintCqpModel(model, options);

  const rootHasErr = typeof rootNode.hasError === "function" ? rootNode.hasError() : Boolean(rootNode.hasError);
  if (rootHasErr && !diagnostics.some((d) => d.code === CqpErrorCode.PARSE_ERROR.code)) {
    diagnostics.unshift({
      code: CqpErrorCode.PARSE_ERROR.code,
      rule: CqpErrorCode.PARSE_ERROR.rule,
      severity: CqpErrorCode.PARSE_ERROR.severity,
      message: "CQP syntax error in query.",
      ...spanOf(rootNode),
    });
  }

  return diagnostics;
}

/**
 * Convenience wrapper that parses raw CQP query text and runs `lintCqpModel`.
 */
export function lintCqpSource(sourceText: string, options: CqpLintOptions = {}): CqpLintDiagnostic[] {
  return lintCqpModel(parseCqpSource(sourceText), options);
}
