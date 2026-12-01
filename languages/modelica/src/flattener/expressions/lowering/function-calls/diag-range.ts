// SPDX-License-Identifier: AGPL-3.0-or-later

import type { DaeDiagnosticRange } from "@modelscript/runtime";
import type { SyntaxNode } from "../../../../../src-gen/bindings.js";

/**
 * Walks up from `node` to the nearest enclosing equation, component clause, or statement.
 */
export function findEnclosingStmtOrEqNode(node: SyntaxNode, stopAtParent = false): SyntaxNode {
  let cur: SyntaxNode | null | undefined = node;
  while (
    cur &&
    cur.type !== "simple_equation" &&
    cur.type !== "component_clause" &&
    cur.type !== "statement" &&
    cur.type !== "assignment_statement" &&
    (!stopAtParent || cur.parent)
  ) {
    cur = cur.parent;
  }
  return cur ?? node;
}

/**
 * Extracts a diagnostic range from the nearest enclosing equation, component clause, or statement.
 */
export function getStmtOrEqDiagRange(
  node: SyntaxNode | null | undefined,
  options?: { stopAtParent?: boolean; includePositions?: boolean; alwaysReturnObject?: boolean },
): DaeDiagnosticRange | undefined {
  if (!node) return undefined;
  const diagNode = findEnclosingStmtOrEqNode(node, options?.stopAtParent ?? false);
  const startB = diagNode.startIndex ?? diagNode.startOffset;
  const endB = diagNode.endIndex ?? diagNode.endOffset;
  const includePositions = options?.includePositions ?? true;
  if (options?.alwaysReturnObject) {
    return includePositions
      ? {
          startOffset: startB,
          endOffset: endB,
          startPosition: diagNode.startPosition,
          endPosition: diagNode.endPosition,
        }
      : { startOffset: startB, endOffset: endB };
  }
  if (startB == null || endB == null) return undefined;
  return includePositions
    ? {
        startOffset: startB,
        endOffset: endB,
        startPosition: diagNode.startPosition,
        endPosition: diagNode.endPosition,
      }
    : { startOffset: startB, endOffset: endB };
}

/**
 * Extracts a diagnostic range from an enclosing `component_clause` if present, otherwise `node`.
 */
export function getClauseOrCallDiagRange(
  node: SyntaxNode | null | undefined,
  includeOffsets = false,
): DaeDiagnosticRange | undefined {
  if (!node) return undefined;
  let n: SyntaxNode | null | undefined = node;
  while (n && n.type !== "component_clause" && n.parent) {
    if (n.type === "statement" || n.type === "function_call") break;
    n = n.parent;
  }
  const diagNode = n && n.type === "component_clause" ? n : node;
  if (includeOffsets) {
    return {
      startPosition: diagNode.startPosition,
      endPosition: diagNode.endPosition,
      startOffset: diagNode.startIndex ?? diagNode.startOffset,
      endOffset: diagNode.endIndex ?? diagNode.endOffset,
    };
  }
  return {
    startPosition: diagNode.startPosition,
    endPosition: diagNode.endPosition,
  };
}
