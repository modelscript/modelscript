// SPDX-License-Identifier: AGPL-3.0-or-later

import { LmnlErrorCode } from "./errors.js";
import { parseLmnl, type LmnlDocument, type LmnlOpenTag } from "./parser.js";

export interface LmnlLintDiagnostic {
  readonly code: number;
  readonly id: string;
  readonly rule: string;
  readonly severity: "error" | "warning" | "info";
  readonly message: string;
  readonly startOffset: number;
  readonly endOffset: number;
}

/**
 * Lints a parsed `LmnlDocument` for syntax errors, unclosed range tags,
 * mismatched range tags (supporting overlapping hierarchies), and malformed annotations.
 */
export function lintLmnlModel(doc: LmnlDocument): LmnlLintDiagnostic[] {
  const diagnostics: LmnlLintDiagnostic[] = doc.diagnostics.map((d) => ({
    code: d.code,
    id: d.id,
    rule: d.rule,
    severity: d.severity,
    message: d.message,
    startOffset: d.startOffset,
    endOffset: d.endOffset,
  }));

  const openStack: LmnlOpenTag[] = [];

  for (const node of doc.nodes) {
    if (node.kind === "open") {
      openStack.push(node);
      continue;
    }

    if (node.kind === "close") {
      // Search backwards to support overlapping ranges ([a}[b}{a]{b])
      let matchIdx = -1;
      for (let i = openStack.length - 1; i >= 0; i--) {
        if (openStack[i]!.name === node.name) {
          matchIdx = i;
          break;
        }
      }

      if (matchIdx === -1) {
        const top = openStack[openStack.length - 1];
        diagnostics.push({
          code: LmnlErrorCode.MISMATCHED_TAG.code,
          id: LmnlErrorCode.MISMATCHED_TAG.id,
          rule: LmnlErrorCode.MISMATCHED_TAG.rule,
          severity: LmnlErrorCode.MISMATCHED_TAG.severity,
          message: LmnlErrorCode.MISMATCHED_TAG.message(node.name, top?.name),
          startOffset: node.startOffset,
          endOffset: node.endOffset,
        });
        continue;
      }

      openStack.splice(matchIdx, 1);
    }
  }

  for (const unclosed of openStack) {
    diagnostics.push({
      code: LmnlErrorCode.UNCLOSED_TAG.code,
      id: LmnlErrorCode.UNCLOSED_TAG.id,
      rule: LmnlErrorCode.UNCLOSED_TAG.rule,
      severity: LmnlErrorCode.UNCLOSED_TAG.severity,
      message: LmnlErrorCode.UNCLOSED_TAG.message(unclosed.name),
      startOffset: unclosed.startOffset,
      endOffset: unclosed.endOffset,
    });
  }

  return diagnostics;
}

/**
 * Parses and lints a raw LMNL source string.
 */
export function lintLmnl(source: string): LmnlLintDiagnostic[] {
  return lintLmnlModel(parseLmnl(source));
}
