// SPDX-License-Identifier: AGPL-3.0-or-later

import { getOrLoadLanguageWasmParser } from "@modelscript/dsl";
import {
  collectWorkspaceDocuments,
  findIncludeCycle,
  groupCstLeavesByLine,
  resolveRelativeUri,
  type WorkspaceDocumentInput,
  type WorkspaceLintDiagnostic,
} from "@modelscript/runtime";
import { createWasmParserSync } from "@modelscript/tnavigator/wasm-parser";
import { parseTNavigator } from "../parser/index.js";
import { lintTNavigator } from "./tnavigator-linter.js";

function getTNavigatorWasmParser() {
  return getOrLoadLanguageWasmParser("tnavigator", import.meta.url, createWasmParserSync);
}

function stripQuotes(raw: string): string {
  return raw.replace(/^['"]|['"]$/g, "").trim();
}

function isQuotedToken(raw: string): boolean {
  return (
    (raw.startsWith("'") && raw.endsWith("'") && raw.length >= 2) ||
    (raw.startsWith('"') && raw.endsWith('"') && raw.length >= 2)
  );
}

function looksLikeFilePath(raw: string): boolean {
  const cleaned = stripQuotes(raw);
  if (!cleaned || cleaned === "/") return false;
  return cleaned.includes("/") || /\.(?:py|tnav|inc|data|dat|wf|txt)$/i.test(cleaned);
}

interface ParsedDirective {
  kind: "INCLUDE" | "PYTHON_SCRIPT" | "WORKFLOW";
  targetRaw: string;
  isScriptRef: boolean;
}

/**
 * Performs multi-file RFD tNavigator workspace linting by resolving `INCLUDE` directives
 * and `PYTHON_SCRIPT` / `WORKFLOW` file references, detecting missing files (`TN3001`)
 * and dependency cycles (`TN3002`), and running `lintTNavigator` over the expanded deck.
 */
export function lintTNavigatorWorkspace(
  workspace: WorkspaceDocumentInput,
  rootUri?: string,
): WorkspaceLintDiagnostic[] {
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
  const parser = getTNavigatorWasmParser();

  function expand(uri: string): void {
    if (visited.has(uri)) return;
    visited.add(uri);
    const text = docs.get(uri) ?? "";
    const outEdges: string[] = [];
    edges.set(uri, outEdges);

    const lines = text.split(/\r?\n/);
    const tree = parser.parse(text);
    const cstLines = groupCstLeavesByLine(tree?.rootNode);
    const directivesByRow = new Map<number, ParsedDirective>();
    const skipRows = new Set<number>();

    let inInlinePython = false;

    for (let i = 0; i < cstLines.length; i++) {
      const cur = cstLines[i];
      if (!cur || cur.tokens.length === 0) continue;
      const kw = (cur.tokens[0]?.text ?? "").toUpperCase();

      if (inInlinePython) {
        if (kw === "END_PYTHON_SCRIPT" || kw.startsWith("END_PYTHON_SCRIPT")) {
          inInlinePython = false;
        }
        continue;
      }

      if (kw === "INCLUDE") {
        let targetRaw = "";
        const sameLineTok = cur.tokens[1];
        if (sameLineTok && sameLineTok.text !== "/") {
          targetRaw = stripQuotes(sameLineTok.text);
        } else {
          const next = cstLines[i + 1];
          const targetTok = next && next.row > cur.row ? next.tokens[0] : undefined;
          if (targetTok && targetTok.text !== "/") {
            targetRaw = stripQuotes(targetTok.text);
            if (next && targetRaw) skipRows.add(next.row);
          }
        }
        if (targetRaw && targetRaw !== "/") {
          directivesByRow.set(cur.row, { kind: "INCLUDE", targetRaw, isScriptRef: false });
        }
        continue;
      }

      if (kw === "PYTHON_SCRIPT" || kw === "WORKFLOW") {
        let targetRaw = "";
        const sameLineCandidate = cur.tokens.slice(1).find((t) => t.text !== "/" && t.text !== ",");
        if (
          sameLineCandidate &&
          (isQuotedToken(sameLineCandidate.text) ||
            looksLikeFilePath(sameLineCandidate.text) ||
            cur.tokens.some((t) => t.text === "/"))
        ) {
          targetRaw = stripQuotes(sameLineCandidate.text);
        } else if (cur.tokens.length === 1) {
          const next = cstLines[i + 1];
          const nextTokens = next && next.row > cur.row ? next.tokens : undefined;
          const firstNext = nextTokens?.[0]?.text ?? "";
          const firstNextUpper = firstNext.toUpperCase();
          if (
            next &&
            nextTokens &&
            firstNext &&
            firstNextUpper !== "END_PYTHON_SCRIPT" &&
            firstNextUpper !== "END_WORKFLOW"
          ) {
            const singleOrSlashed = nextTokens.length === 1 || (nextTokens.length === 2 && nextTokens[1]?.text === "/");
            if (
              singleOrSlashed &&
              (isQuotedToken(firstNext) || (nextTokens.length === 2 && looksLikeFilePath(firstNext)))
            ) {
              targetRaw = stripQuotes(firstNext);
              if (next && targetRaw) skipRows.add(next.row);
            }
          }
        }

        if (targetRaw && targetRaw !== "/") {
          directivesByRow.set(cur.row, { kind: kw, targetRaw, isScriptRef: true });
        } else if (kw === "PYTHON_SCRIPT") {
          inInlinePython = true;
        }
      }
    }

    for (let row = 0; row < lines.length; row++) {
      if (skipRows.has(row)) continue;
      const directive = directivesByRow.get(row);
      if (directive) {
        const resolved = resolveRelativeUri(uri, directive.targetRaw, docs);
        if (!resolved) {
          diagnostics.push({
            uri,
            code: "TN3001",
            rule: directive.kind === "INCLUDE" ? "unresolved-tnavigator-include" : "unresolved-tnavigator-workflow",
            severity: "error",
            message: `tNavigator ${directive.kind} target '${directive.targetRaw}' was not found in the workspace.`,
            line: row + 1,
          });
        } else {
          outEdges.push(resolved);
          if (directive.isScriptRef && resolved.toLowerCase().endsWith(".py")) {
            if (!edges.has(resolved)) edges.set(resolved, []);
          } else {
            expand(resolved);
          }
        }
        if (directive.isScriptRef) {
          expandedLines.push(`-- [tnavigator ${directive.kind} file ref: ${directive.targetRaw}]`);
        }
      } else {
        expandedLines.push(lines[row] ?? "");
      }
    }
  }

  expand(entryUri);

  const cycle = findIncludeCycle(edges, entryUri);
  if (cycle) {
    diagnostics.push({
      uri: entryUri,
      code: "TN3002",
      rule: "cyclic-tnavigator-include",
      severity: "error",
      message: `Circular tNavigator INCLUDE/WORKFLOW dependency: ${cycle.join(" -> ")}.`,
    });
  }

  const deck = parseTNavigator(expandedLines.join("\n"), entryUri);
  for (const d of lintTNavigator(deck)) {
    diagnostics.push({
      uri: entryUri,
      code: `M${d.code}`,
      rule: d.rule ?? "tnavigator-lint",
      severity: d.severity,
      message: d.message,
      ...(d.range
        ? {
            line: d.range.startLine,
            column: d.range.startColumn,
            endLine: d.range.endLine,
            endColumn: d.range.endColumn,
            range: d.range,
          }
        : {}),
    });
  }

  return diagnostics;
}
