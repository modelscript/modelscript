// SPDX-License-Identifier: AGPL-3.0-or-later

import { TagmlErrorCode } from "./errors.js";
import { parseTagml, type TagmlDocument, type TagmlOpenTag } from "./parser.js";

export interface TagmlLintDiagnostic {
  readonly code: number;
  readonly id: string;
  readonly rule: string;
  readonly severity: "error" | "warning" | "info";
  readonly message: string;
  readonly startOffset: number;
  readonly endOffset: number;
}

function layersEqual(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  const setA = new Set(a);
  return b.every((layer) => setA.has(layer));
}

/**
 * Lints a parsed `TagmlDocument` for syntax errors, unclosed tags,
 * mismatched tag names or layer tags, invalid milestones, and duplicate `@id`s.
 */
export function lintTagmlModel(doc: TagmlDocument): TagmlLintDiagnostic[] {
  const diagnostics: TagmlLintDiagnostic[] = doc.diagnostics.map((d) => ({
    code: d.code,
    id: d.id,
    rule: d.rule,
    severity: d.severity,
    message: d.message,
    startOffset: d.startOffset,
    endOffset: d.endOffset,
  }));

  const openStack: TagmlOpenTag[] = [];
  const seenIds = new Set<string>();

  const recordIdAttrs = (attrs: TagmlOpenTag["attributes"]): void => {
    for (const attr of attrs) {
      if (attr.rawName === "@id") {
        const val = attr.value.trim();
        if (val.length > 0) {
          if (seenIds.has(val)) {
            diagnostics.push({
              code: TagmlErrorCode.DUPLICATE_ID.code,
              id: TagmlErrorCode.DUPLICATE_ID.id,
              rule: TagmlErrorCode.DUPLICATE_ID.rule,
              severity: TagmlErrorCode.DUPLICATE_ID.severity,
              message: TagmlErrorCode.DUPLICATE_ID.message(val),
              startOffset: attr.valueStartOffset,
              endOffset: attr.valueEndOffset,
            });
          } else {
            seenIds.add(val);
          }
        }
      }
    }
  };

  for (const node of doc.nodes) {
    if (node.kind === "open") {
      recordIdAttrs(node.attributes);
      openStack.push(node);
      continue;
    }

    if (node.kind === "milestone") {
      recordIdAttrs(node.attributes);
      continue;
    }

    if (node.kind === "close") {
      // Search backwards to allow overlapping hierarchies ([a>[b><a]<b])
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
          code: TagmlErrorCode.MISMATCHED_TAG.code,
          id: TagmlErrorCode.MISMATCHED_TAG.id,
          rule: TagmlErrorCode.MISMATCHED_TAG.rule,
          severity: TagmlErrorCode.MISMATCHED_TAG.severity,
          message: TagmlErrorCode.MISMATCHED_TAG.message(node.name, top?.name),
          startOffset: node.startOffset,
          endOffset: node.endOffset,
        });
        continue;
      }

      const openTag = openStack[matchIdx]!;
      openStack.splice(matchIdx, 1);

      if (node.layers.length > 0 && !layersEqual(node.layers, openTag.layers)) {
        diagnostics.push({
          code: TagmlErrorCode.MISMATCHED_LAYER.code,
          id: TagmlErrorCode.MISMATCHED_LAYER.id,
          rule: TagmlErrorCode.MISMATCHED_LAYER.rule,
          severity: TagmlErrorCode.MISMATCHED_LAYER.severity,
          message: TagmlErrorCode.MISMATCHED_LAYER.message(node.name, [...node.layers], [...openTag.layers]),
          startOffset: node.startOffset,
          endOffset: node.endOffset,
        });
      }
    }
  }

  for (const unclosed of openStack) {
    diagnostics.push({
      code: TagmlErrorCode.UNCLOSED_TAG.code,
      id: TagmlErrorCode.UNCLOSED_TAG.id,
      rule: TagmlErrorCode.UNCLOSED_TAG.rule,
      severity: TagmlErrorCode.UNCLOSED_TAG.severity,
      message: TagmlErrorCode.UNCLOSED_TAG.message(unclosed.name),
      startOffset: unclosed.startOffset,
      endOffset: unclosed.endOffset,
    });
  }

  return diagnostics;
}

/**
 * Parses and lints a TAGML source string.
 */
export function lintTagml(source: string): TagmlLintDiagnostic[] {
  return lintTagmlModel(parseTagml(source));
}
