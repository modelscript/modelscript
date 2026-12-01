// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @fileoverview Tag-Driven Generic LSP Provider (GraalVM Instrumentation API pattern).
 *
 * Uses `SemanticCstTag` bitmasks from `@modelscript/dsl` to provide universal
 * `DocumentSymbol`, `FoldingRange`, and breakpoint-line extraction across all
 * 106+ languages without requiring custom per-language `PluginCustomHandlers`.
 */

import { getNodeSemanticTags, SemanticCstTag, type SemanticTagTable, type TaggableCstNode } from "@modelscript/dsl";
import {
  type DocumentSymbol,
  type FoldingRange,
  FoldingRangeKind,
  type Range,
  SymbolKind,
} from "vscode-languageserver";

function nodeToRange(node: TaggableCstNode): Range {
  const start = node.startPosition ?? { row: 0, column: 0 };
  const end = node.endPosition ?? start;
  return {
    start: { line: start.row, character: start.column },
    end: { line: end.row, character: end.column },
  };
}

function extractNodeName(node: TaggableCstNode): string {
  if (typeof node.childForFieldName === "function") {
    const nameField = node.childForFieldName("name") ?? node.childForFieldName("id");
    if (nameField?.text) return nameField.text.trim();
  }
  const kids = node.namedChildren ?? node.children ?? [];
  for (const child of kids) {
    const t = typeof child?.type === "string" ? child.type.toLowerCase() : "";
    if (t.includes("ident") || t === "name" || t === "id") {
      if (child.text) return child.text.trim();
    }
  }
  if (node.text) {
    const firstLine = node.text.split(/\r?\n/, 1)[0]?.trim() ?? "";
    if (firstLine.length > 0) return firstLine.slice(0, 64);
  }
  return node.type;
}

function mapTagMaskToSymbolKind(mask: number): SymbolKind {
  if ((mask & SemanticCstTag.Function) !== 0) return SymbolKind.Function;
  if ((mask & SemanticCstTag.Port) !== 0) return SymbolKind.Interface;
  if ((mask & SemanticCstTag.Parameter) !== 0) return SymbolKind.Property;
  if ((mask & SemanticCstTag.Component) !== 0) return SymbolKind.Field;
  if ((mask & SemanticCstTag.State) !== 0) return SymbolKind.EnumMember;
  if ((mask & SemanticCstTag.Requirement) !== 0) return SymbolKind.Object;
  if ((mask & SemanticCstTag.Equation) !== 0) return SymbolKind.Operator;
  if ((mask & SemanticCstTag.Scope) !== 0) return SymbolKind.Class;
  return SymbolKind.Variable;
}

const OUTLINE_MASK =
  SemanticCstTag.Declaration |
  SemanticCstTag.Component |
  SemanticCstTag.Function |
  SemanticCstTag.Port |
  SemanticCstTag.Parameter |
  SemanticCstTag.State |
  SemanticCstTag.Requirement;

/**
 * Extracts hierarchical LSP `DocumentSymbol[]` from any CST using `SemanticCstTag` bitmasks.
 */
export function extractDocumentSymbolsByTags(root: TaggableCstNode, table?: SemanticTagTable): DocumentSymbol[] {
  const result: DocumentSymbol[] = [];

  const visit = (node: TaggableCstNode, target: DocumentSymbol[]): void => {
    const mask = getNodeSemanticTags(node, table);
    const kids = node.namedChildren ?? node.children ?? [];

    if ((mask & SemanticCstTag.Root) === 0 && (mask & OUTLINE_MASK) !== 0) {
      const range = nodeToRange(node);
      const children: DocumentSymbol[] = [];
      for (const child of kids) {
        visit(child, children);
      }
      target.push({
        name: extractNodeName(node),
        kind: mapTagMaskToSymbolKind(mask),
        range,
        selectionRange: range,
        ...(children.length > 0 ? { children } : {}),
      });
      return;
    }

    for (const child of kids) {
      visit(child, target);
    }
  };

  visit(root, result);
  return result;
}

const FOLDABLE_MASK = SemanticCstTag.Scope | SemanticCstTag.Block | SemanticCstTag.Comment | SemanticCstTag.Import;

/**
 * Extracts LSP `FoldingRange[]` from any CST using `SemanticCstTag` bitmasks.
 */
export function extractFoldingRangesByTags(root: TaggableCstNode, table?: SemanticTagTable): FoldingRange[] {
  const ranges: FoldingRange[] = [];

  const visit = (node: TaggableCstNode): void => {
    const mask = getNodeSemanticTags(node, table);
    if ((mask & SemanticCstTag.Root) === 0 && (mask & FOLDABLE_MASK) !== 0) {
      const startLine = node.startPosition?.row ?? 0;
      const endLine = node.endPosition?.row ?? startLine;
      if (endLine > startLine) {
        let kind: FoldingRangeKind | undefined;
        if ((mask & SemanticCstTag.Comment) !== 0) kind = FoldingRangeKind.Comment;
        else if ((mask & SemanticCstTag.Import) !== 0) kind = FoldingRangeKind.Imports;
        else kind = FoldingRangeKind.Region;
        ranges.push({ startLine, endLine, kind });
      }
    }

    const kids = node.namedChildren ?? node.children ?? [];
    for (const child of kids) {
      visit(child);
    }
  };

  visit(root);
  return ranges;
}

const BREAKPOINT_MASK = SemanticCstTag.Equation | SemanticCstTag.Statement | SemanticCstTag.Transition;

/**
 * Extracts 0-based line numbers eligible for DAP simulation/algorithm breakpoints
 * across any language purely from `SemanticCstTag` bitmasks.
 */
export function extractBreakpointLinesByTags(root: TaggableCstNode, table?: SemanticTagTable): number[] {
  const lines = new Set<number>();

  const visit = (node: TaggableCstNode): void => {
    const mask = getNodeSemanticTags(node, table);
    if ((mask & BREAKPOINT_MASK) !== 0 && node.startPosition !== undefined) {
      lines.add(node.startPosition.row);
    }
    const kids = node.namedChildren ?? node.children ?? [];
    for (const child of kids) {
      visit(child);
    }
  };

  visit(root);
  return Array.from(lines).sort((a, b) => a - b);
}
