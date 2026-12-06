// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  cstToTextGridDocument,
  parseTextGridSource,
  spanOf,
  type GenericSyntaxNode,
  type TextGridDocument,
} from "./ast.js";
import { TextGridErrorCode } from "./errors.js";

export interface TextGridLintDiagnostic {
  readonly code: string;
  readonly rule: string;
  readonly severity: "error" | "warning" | "info";
  readonly message: string;
  readonly startOffset: number;
  readonly endOffset: number;
}

/**
 * Runs semantic Praat TextGrid checks on a `TextGridDocument`:
 * - `TG1001`: Syntax errors
 * - `TG2001`: `xmin > xmax` on document, tier, or interval
 * - `TG2002`: Tier bounds exceeding global `[xmin, xmax]`
 * - `TG2003`: Overlapping or out-of-order intervals or points
 * - `TG2004`: Declared `size` mismatch (global or per-tier)
 */
export function lintTextGridModel(doc: TextGridDocument): TextGridLintDiagnostic[] {
  const diagnostics: TextGridLintDiagnostic[] = [];

  for (const err of doc.parseErrors) {
    diagnostics.push({
      code: TextGridErrorCode.PARSE_ERROR.code,
      rule: TextGridErrorCode.PARSE_ERROR.rule,
      severity: TextGridErrorCode.PARSE_ERROR.severity,
      message: TextGridErrorCode.PARSE_ERROR.message(err.message),
      startOffset: err.startOffset,
      endOffset: err.endOffset,
    });
  }

  if (doc.xmin !== undefined && doc.xmax !== undefined && doc.xmin > doc.xmax) {
    diagnostics.push({
      code: TextGridErrorCode.INVALID_BOUNDS.code,
      rule: TextGridErrorCode.INVALID_BOUNDS.rule,
      severity: TextGridErrorCode.INVALID_BOUNDS.severity,
      message: TextGridErrorCode.INVALID_BOUNDS.message("document", doc.xmin, doc.xmax),
      startOffset: doc.xminSpan?.startOffset ?? doc.span.startOffset,
      endOffset: doc.xmaxSpan?.endOffset ?? doc.span.endOffset,
    });
  }

  if (doc.declaredSize !== undefined && doc.declaredSize !== doc.tiers.length) {
    diagnostics.push({
      code: TextGridErrorCode.SIZE_MISMATCH.code,
      rule: TextGridErrorCode.SIZE_MISMATCH.rule,
      severity: TextGridErrorCode.SIZE_MISMATCH.severity,
      message: TextGridErrorCode.SIZE_MISMATCH.message("TextGrid items", doc.declaredSize, doc.tiers.length),
      startOffset: doc.sizeSpan?.startOffset ?? 0,
      endOffset: doc.sizeSpan?.endOffset ?? 0,
    });
  }

  for (const tier of doc.tiers) {
    if (tier.xmin !== undefined && tier.xmax !== undefined && tier.xmin > tier.xmax) {
      diagnostics.push({
        code: TextGridErrorCode.INVALID_BOUNDS.code,
        rule: TextGridErrorCode.INVALID_BOUNDS.rule,
        severity: TextGridErrorCode.INVALID_BOUNDS.severity,
        message: TextGridErrorCode.INVALID_BOUNDS.message(`tier '${tier.name}'`, tier.xmin, tier.xmax),
        startOffset: tier.xminSpan?.startOffset ?? tier.span.startOffset,
        endOffset: tier.xmaxSpan?.endOffset ?? tier.span.endOffset,
      });
    }

    if (
      doc.xmin !== undefined &&
      doc.xmax !== undefined &&
      tier.xmin !== undefined &&
      tier.xmax !== undefined &&
      (tier.xmin < doc.xmin || tier.xmax > doc.xmax)
    ) {
      diagnostics.push({
        code: TextGridErrorCode.TIER_OUT_OF_BOUNDS.code,
        rule: TextGridErrorCode.TIER_OUT_OF_BOUNDS.rule,
        severity: TextGridErrorCode.TIER_OUT_OF_BOUNDS.severity,
        message: TextGridErrorCode.TIER_OUT_OF_BOUNDS.message(tier.name, tier.xmin, tier.xmax, doc.xmin, doc.xmax),
        startOffset: tier.xminSpan?.startOffset ?? tier.span.startOffset,
        endOffset: tier.xmaxSpan?.endOffset ?? tier.span.endOffset,
      });
    }

    const isPointTier = tier.tierClass === "TextTier" || (tier.points.length > 0 && tier.intervals.length === 0);
    const actualCount = isPointTier ? tier.points.length : tier.intervals.length;
    if (tier.declaredSize !== undefined && tier.declaredSize !== actualCount) {
      diagnostics.push({
        code: TextGridErrorCode.SIZE_MISMATCH.code,
        rule: TextGridErrorCode.SIZE_MISMATCH.rule,
        severity: TextGridErrorCode.SIZE_MISMATCH.severity,
        message: TextGridErrorCode.SIZE_MISMATCH.message(`tier '${tier.name}'`, tier.declaredSize, actualCount),
        startOffset: tier.sizeSpan?.startOffset ?? tier.span.startOffset,
        endOffset: tier.sizeSpan?.endOffset ?? tier.span.endOffset,
      });
    }

    let prevXmax: number | undefined;
    for (const iv of tier.intervals) {
      if (iv.xmin !== undefined && iv.xmax !== undefined && iv.xmin > iv.xmax) {
        diagnostics.push({
          code: TextGridErrorCode.INVALID_BOUNDS.code,
          rule: TextGridErrorCode.INVALID_BOUNDS.rule,
          severity: TextGridErrorCode.INVALID_BOUNDS.severity,
          message: TextGridErrorCode.INVALID_BOUNDS.message(
            `interval [${iv.index}] in tier '${tier.name}'`,
            iv.xmin,
            iv.xmax,
          ),
          startOffset: iv.xminSpan?.startOffset ?? iv.span.startOffset,
          endOffset: iv.xmaxSpan?.endOffset ?? iv.span.endOffset,
        });
      }
      if (
        tier.xmin !== undefined &&
        tier.xmax !== undefined &&
        iv.xmin !== undefined &&
        iv.xmax !== undefined &&
        (iv.xmin < tier.xmin || iv.xmax > tier.xmax)
      ) {
        diagnostics.push({
          code: TextGridErrorCode.INTERVAL_OVERLAP_OR_ORDER.code,
          rule: TextGridErrorCode.INTERVAL_OVERLAP_OR_ORDER.rule,
          severity: TextGridErrorCode.INTERVAL_OVERLAP_OR_ORDER.severity,
          message: TextGridErrorCode.INTERVAL_OVERLAP_OR_ORDER.message(
            tier.name,
            `interval [${iv.index}] [${iv.xmin}, ${iv.xmax}] exceeds tier bounds [${tier.xmin}, ${tier.xmax}].`,
          ),
          startOffset: iv.span.startOffset,
          endOffset: iv.span.endOffset,
        });
      }
      if (prevXmax !== undefined && iv.xmin !== undefined && iv.xmin < prevXmax) {
        diagnostics.push({
          code: TextGridErrorCode.INTERVAL_OVERLAP_OR_ORDER.code,
          rule: TextGridErrorCode.INTERVAL_OVERLAP_OR_ORDER.rule,
          severity: TextGridErrorCode.INTERVAL_OVERLAP_OR_ORDER.severity,
          message: TextGridErrorCode.INTERVAL_OVERLAP_OR_ORDER.message(
            tier.name,
            `interval [${iv.index}] starts at ${iv.xmin} before previous interval ended at ${prevXmax}.`,
          ),
          startOffset: iv.xminSpan?.startOffset ?? iv.span.startOffset,
          endOffset: iv.xminSpan?.endOffset ?? iv.span.endOffset,
        });
      }
      if (iv.xmax !== undefined) {
        prevXmax = iv.xmax;
      }
    }

    let prevPoint: number | undefined;
    for (const pt of tier.points) {
      if (
        tier.xmin !== undefined &&
        tier.xmax !== undefined &&
        pt.number !== undefined &&
        (pt.number < tier.xmin || pt.number > tier.xmax)
      ) {
        diagnostics.push({
          code: TextGridErrorCode.INTERVAL_OVERLAP_OR_ORDER.code,
          rule: TextGridErrorCode.INTERVAL_OVERLAP_OR_ORDER.rule,
          severity: TextGridErrorCode.INTERVAL_OVERLAP_OR_ORDER.severity,
          message: TextGridErrorCode.INTERVAL_OVERLAP_OR_ORDER.message(
            tier.name,
            `point [${pt.index}] at ${pt.number} exceeds tier bounds [${tier.xmin}, ${tier.xmax}].`,
          ),
          startOffset: pt.numberSpan?.startOffset ?? pt.span.startOffset,
          endOffset: pt.numberSpan?.endOffset ?? pt.span.endOffset,
        });
      }
      if (prevPoint !== undefined && pt.number !== undefined && pt.number < prevPoint) {
        diagnostics.push({
          code: TextGridErrorCode.INTERVAL_OVERLAP_OR_ORDER.code,
          rule: TextGridErrorCode.INTERVAL_OVERLAP_OR_ORDER.rule,
          severity: TextGridErrorCode.INTERVAL_OVERLAP_OR_ORDER.severity,
          message: TextGridErrorCode.INTERVAL_OVERLAP_OR_ORDER.message(
            tier.name,
            `point [${pt.index}] at ${pt.number} precedes previous point at ${prevPoint}.`,
          ),
          startOffset: pt.numberSpan?.startOffset ?? pt.span.startOffset,
          endOffset: pt.numberSpan?.endOffset ?? pt.span.endOffset,
        });
      }
      if (pt.number !== undefined) {
        prevPoint = pt.number;
      }
    }
  }

  return diagnostics;
}

/**
 * Runs static semantic lints over a parsed `@modelscript/textgrid` WASM GLR CST.
 */
export function lintTextGridDocument(rootNode: GenericSyntaxNode, sourceText?: string): TextGridLintDiagnostic[] {
  const model = cstToTextGridDocument(rootNode, sourceText);
  const diagnostics = lintTextGridModel(model);

  const rootHasErr = typeof rootNode.hasError === "function" ? rootNode.hasError() : Boolean(rootNode.hasError);
  if (rootHasErr && !diagnostics.some((d) => d.code === TextGridErrorCode.PARSE_ERROR.code)) {
    diagnostics.unshift({
      code: TextGridErrorCode.PARSE_ERROR.code,
      rule: TextGridErrorCode.PARSE_ERROR.rule,
      severity: TextGridErrorCode.PARSE_ERROR.severity,
      message: "TextGrid syntax error in document.",
      ...spanOf(rootNode),
    });
  }

  return diagnostics;
}

/**
 * Convenience wrapper that parses raw TextGrid text and runs `lintTextGridModel`.
 */
export function lintTextGridSource(sourceText: string): TextGridLintDiagnostic[] {
  return lintTextGridModel(parseTextGridSource(sourceText));
}
