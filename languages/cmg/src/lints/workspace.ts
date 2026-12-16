// SPDX-License-Identifier: AGPL-3.0-or-later

import { createWasmParserSync } from "@modelscript/cmg/wasm-parser";
import { getOrLoadLanguageWasmParser } from "@modelscript/dsl";
import {
  collectWorkspaceDocuments,
  cstLineText,
  findIncludeCycle,
  groupCstLeavesByLine,
  resolveRelativeUri,
  type WorkspaceDocumentInput,
  type WorkspaceLintDiagnostic,
} from "@modelscript/runtime";
import { parseCmg } from "../parser/index.js";
import { lintCmg } from "./cmg-linter.js";

function getCmgWasmParser() {
  return getOrLoadLanguageWasmParser("cmg", import.meta.url, createWasmParserSync);
}

/**
 * Performs multi-file CMG reservoir deck workspace linting by resolving
 * `*INCLUDE` directives, detecting missing files (`CM3001`) or cycles (`CM3002`),
 * and running `lintCmg` on the expanded deck.
 */
export function lintCmgWorkspace(workspace: WorkspaceDocumentInput, rootUri?: string): WorkspaceLintDiagnostic[] {
  const docs = collectWorkspaceDocuments(workspace);
  const diagnostics: WorkspaceLintDiagnostic[] = [];
  const entries = Array.from(docs.entries());
  if (entries.length === 0) return diagnostics;

  const firstEntry = entries[0];
  if (!firstEntry) return diagnostics;

  const entryUri = rootUri ?? firstEntry[0];
  const edges = new Map<string, string[]>();
  const expandedLines: string[] = [];
  const visited = new Set<string>();
  const parser = getCmgWasmParser();

  function expand(uri: string): void {
    if (visited.has(uri)) return;
    visited.add(uri);
    const text = docs.get(uri) ?? "";
    const outEdges: string[] = [];
    edges.set(uri, outEdges);

    const lines = text.split(/\r?\n/);
    const tree = parser.parse(text);
    const cstLines = groupCstLeavesByLine(tree?.rootNode);
    const tokensByRow = new Map(cstLines.map((l) => [l.row, l.tokens]));
    const includeByRow = new Map<number, string>();
    const skipRows = new Set<number>();

    for (let i = 0; i < cstLines.length; i++) {
      const cur = cstLines[i];
      if (!cur) continue;
      const firstTok = cur.tokens.find((t) => t.type !== "DeckComment");
      if (!firstTok || firstTok.text.toUpperCase() !== "*INCLUDE") continue;

      const restSameLine = cur.tokens.filter((t) => t !== firstTok && t.type !== "DeckComment");
      let targetRaw = "";
      if (restSameLine.length > 0) {
        targetRaw = cstLineText(text, restSameLine)
          .replace(/^['"]|['"]$/g, "")
          .trim();
        skipRows.add(cur.row);
      } else {
        const next = cstLines[i + 1];
        const nextRowTokens = next && next.row > cur.row ? next.tokens : tokensByRow.get(cur.row + 1);
        const nextNonComment = (nextRowTokens ?? []).filter((t) => t.type !== "DeckComment");
        if (nextNonComment.length > 0) {
          targetRaw = cstLineText(text, nextNonComment)
            .replace(/^['"]|['"]$/g, "")
            .trim();
          skipRows.add(cur.row);
          if (next) skipRows.add(next.row);
        }
      }

      if (targetRaw) {
        const resolved = resolveRelativeUri(uri, targetRaw, docs);
        if (!resolved) {
          const startCol = (firstTok.startPosition?.column ?? 0) + 1;
          diagnostics.push({
            uri,
            code: "CM3001",
            rule: "unresolved-cmg-include",
            severity: "error",
            message: `CMG *INCLUDE target '${targetRaw}' was not found in the workspace.`,
            line: cur.row + 1,
            column: startCol,
            endLine: cur.row + 1,
            endColumn: startCol + firstTok.text.length,
          });
        } else {
          outEdges.push(resolved);
          includeByRow.set(cur.row, resolved);
        }
      }
    }

    for (let row = 0; row < lines.length; row++) {
      const incUri = includeByRow.get(row);
      if (incUri) {
        expand(incUri);
      }
      if (!skipRows.has(row)) {
        expandedLines.push(lines[row] ?? "");
      }
    }
  }

  expand(entryUri);
  const cycle = findIncludeCycle(edges, entryUri);
  if (cycle) {
    diagnostics.push({
      uri: entryUri,
      code: "CM3002",
      rule: "cyclic-cmg-include",
      severity: "error",
      message: `Circular CMG *INCLUDE dependency: ${cycle.join(" -> ")}.`,
    });
  }

  const deck = parseCmg(expandedLines.join("\n"));
  for (const d of lintCmg(deck)) {
    diagnostics.push({
      uri: entryUri,
      code: `M${d.code}`,
      rule: d.rule,
      severity: d.severity,
      message: d.message,
      ...(d.range
        ? {
            range: d.range,
            line: d.range.startLine,
            column: d.range.startColumn,
            endLine: d.range.endLine,
            endColumn: d.range.endColumn,
          }
        : {}),
    });
  }

  return diagnostics;
}
