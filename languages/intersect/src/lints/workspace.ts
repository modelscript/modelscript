// SPDX-License-Identifier: AGPL-3.0-or-later

import { getOrLoadLanguageWasmParser } from "@modelscript/dsl";
import { createWasmParserSync } from "@modelscript/intersect/wasm-parser";
import {
  collectWorkspaceDocuments,
  findIncludeCycle,
  groupCstLeavesByLine,
  resolveRelativeUri,
  type CstNodeLike,
  type WorkspaceDocumentInput,
  type WorkspaceLintDiagnostic,
} from "@modelscript/runtime";
import { parseIntersect } from "../parser/index.js";
import { lintIntersect } from "./intersect-linter.js";

function getIntersectWasmParser() {
  return getOrLoadLanguageWasmParser("intersect", import.meta.url, createWasmParserSync);
}

function cleanDirectiveToken(raw: string): string {
  return raw.replace(/^['"]|['"]$/g, "").trim();
}

function findTargetOnLineOrNext(
  tokens: CstNodeLike[],
  keywordIdx: number,
  nextRowTokens: CstNodeLike[] | undefined,
): { targetRaw: string; consumedNextRow: boolean } {
  for (let j = keywordIdx + 1; j < tokens.length; j++) {
    const t = tokens[j]?.text ?? "";
    if (t === "=" || t === ":" || t === ";" || t === "/") continue;
    const cleaned = cleanDirectiveToken(t);
    if (cleaned) {
      return { targetRaw: cleaned, consumedNextRow: false };
    }
  }
  const nextTok = nextRowTokens?.find((tok) => {
    const t = tok.text;
    return t !== "/" && t !== "=" && t !== ":";
  });
  const cleanedNext = nextTok ? cleanDirectiveToken(nextTok.text) : "";
  return {
    targetRaw: cleanedNext && cleanedNext !== "/" ? cleanedNext : "",
    consumedNextRow: Boolean(cleanedNext && cleanedNext !== "/"),
  };
}

/**
 * Performs multi-file INTERSECT workspace linting by resolving ECLIPSE `INCLUDE`
 * directives and `.ixpy` sidecar `IMPORT_IXPY` / `IXPY_FILE` references,
 * detecting missing targets (`IX3001`) and cycles (`IX3002`), and running
 * `lintIntersect` across the merged deck and IxPy scripts.
 */
export function lintIntersectWorkspace(workspace: WorkspaceDocumentInput, rootUri?: string): WorkspaceLintDiagnostic[] {
  const docs = collectWorkspaceDocuments(workspace);
  const diagnostics: WorkspaceLintDiagnostic[] = [];
  const entries = Array.from(docs.entries());
  if (entries.length === 0) return diagnostics;

  const firstEntry = entries[0];
  if (!firstEntry) return diagnostics;

  const entryUri = rootUri ?? firstEntry[0];
  const edges = new Map<string, string[]>();
  const visited = new Set<string>();
  const parser = getIntersectWasmParser();

  function expand(uri: string, wrapAsIxpy: boolean): string[] {
    if (visited.has(uri)) return [];
    visited.add(uri);

    const text = docs.get(uri) ?? "";
    const outEdges: string[] = [];
    edges.set(uri, outEdges);

    const lines = text.split(/\r?\n/);
    const tree = parser.parse(text);
    const cstLines = groupCstLeavesByLine(tree?.rootNode);
    const tokensByRow = new Map(cstLines.map((l) => [l.row, l.tokens]));

    const rowReplacements = new Map<number, string[]>();
    const skipRows = new Set<number>();

    for (let i = 0; i < cstLines.length; i++) {
      const cur = cstLines[i];
      if (!cur) continue;
      const rawLineTrimmed = (lines[cur.row] ?? "").trim();
      if (rawLineTrimmed.startsWith("#") || rawLineTrimmed.startsWith("--")) continue;

      for (let tIdx = 0; tIdx < cur.tokens.length; tIdx++) {
        const kw = cur.tokens[tIdx]?.text.toUpperCase() ?? "";
        if (kw !== "INCLUDE" && kw !== "IMPORT_IXPY" && kw !== "IXPY_FILE") continue;

        const next = cstLines[i + 1];
        const nextRowTokens = next && next.row > cur.row ? next.tokens : tokensByRow.get(cur.row + 1);
        const { targetRaw, consumedNextRow } = findTargetOnLineOrNext(cur.tokens, tIdx, nextRowTokens);
        if (!targetRaw) break;

        skipRows.add(cur.row);
        if (consumedNextRow && next) skipRows.add(next.row);

        const isIxpyRef = kw === "IMPORT_IXPY" || kw === "IXPY_FILE" || targetRaw.toLowerCase().endsWith(".ixpy");
        const resolved = resolveRelativeUri(uri, targetRaw, docs);
        if (!resolved) {
          diagnostics.push({
            uri,
            code: "IX3001",
            rule: "unresolved-intersect-include",
            severity: "error",
            message: isIxpyRef
              ? `INTERSECT IxPy reference '${targetRaw}' was not found in the workspace.`
              : `INTERSECT INCLUDE target '${targetRaw}' was not found in the workspace.`,
          });
        } else {
          outEdges.push(resolved);
          const childLines = expand(resolved, isIxpyRef || resolved.toLowerCase().endsWith(".ixpy"));
          rowReplacements.set(cur.row, childLines);
        }
        break;
      }
    }

    const resultLines: string[] = [];
    if (wrapAsIxpy) {
      const safeName = uri.split(/[\\/]/).pop() ?? uri;
      resultLines.push(`START_PYTHON "${safeName}"`);
    }

    for (let row = 0; row < lines.length; row++) {
      const replaced = rowReplacements.get(row);
      if (replaced !== undefined) {
        resultLines.push(...replaced);
      } else if (!skipRows.has(row)) {
        resultLines.push(lines[row] ?? "");
      }
    }

    if (wrapAsIxpy) {
      resultLines.push("END_PYTHON");
    }

    return resultLines;
  }

  const expandedLines = expand(entryUri, false);
  const cycle = findIncludeCycle(edges, entryUri);
  if (cycle) {
    diagnostics.push({
      uri: entryUri,
      code: "IX3002",
      rule: "cyclic-intersect-include",
      severity: "error",
      message: `Circular INTERSECT include dependency: ${cycle.join(" -> ")}.`,
    });
  }

  const deck = parseIntersect(expandedLines.join("\n"), entryUri);
  for (const d of lintIntersect(deck)) {
    diagnostics.push({
      uri: entryUri,
      code: String(d.code),
      rule: d.rule ?? "intersect-lint",
      severity: d.severity,
      message: d.message,
      ...(d.range !== undefined ? { range: d.range } : {}),
    });
  }

  return diagnostics;
}
