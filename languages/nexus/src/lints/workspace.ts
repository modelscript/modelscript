// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  collectWorkspaceDocuments,
  findIncludeCycle,
  resolveRelativeUri,
  type WorkspaceDocumentInput,
  type WorkspaceLintDiagnostic,
} from "@modelscript/runtime";
import { parseNexus } from "../parser/nexus-parser.js";
import { lintNexus } from "./nexus-linter.js";

const NEXUS_FILE_REF_KEYWORDS = new Set([
  "RUNCONTROL_FILE",
  "GRID_FILE",
  "PVT_FILE",
  "RELPERM_FILE",
  "EQUIL_FILE",
  "WELLS_FILE",
  "SURFACE_FILE",
  "RECURRENT_FILE",
  "NET_FILE",
  "NETWORK_FILE",
  "ROCK_FILE",
  "PROPS_FILE",
  "INITIAL_FILE",
  "INCLUDE",
]);

function stripBangComment(line: string): string {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
    } else if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
    } else if (ch === "!" && !inSingle && !inDouble) {
      return line.slice(0, i);
    }
  }
  return line;
}

function tokenizeNexusLine(line: string): string[] {
  const tokens: string[] = [];
  let cur = "";
  let quote: string | null = null;

  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else {
        cur += ch;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === " " || ch === "\t" || ch === ",") {
      if (cur.length > 0) {
        tokens.push(cur);
        cur = "";
      }
    } else {
      cur += ch;
    }
  }
  if (cur.length > 0) {
    tokens.push(cur);
  }
  return tokens;
}

function isNumericToken(tok: string | undefined): boolean {
  if (!tok) return false;
  const n = Number(tok);
  return Number.isFinite(n);
}

function extractTargetFromTokens(tokens: string[]): { keyword: string; target: string | undefined } | null {
  if (tokens.length === 0) return null;
  const kw = tokens[0]!.toUpperCase();

  // Check KEY=path single-token form (e.g. GRID_FILE=grid.dat)
  const eqIdx = kw.indexOf("=");
  if (eqIdx > 0) {
    const left = kw.slice(0, eqIdx);
    const right = tokens[0]!
      .slice(eqIdx + 1)
      .replace(/^['"]|['"]$/g, "")
      .trim();
    if (NEXUS_FILE_REF_KEYWORDS.has(left) || left.endsWith("_FILE")) {
      return { keyword: left, target: right || undefined };
    }
  }

  const isFileRefKw =
    NEXUS_FILE_REF_KEYWORDS.has(kw) ||
    kw.endsWith("_FILE") ||
    (kw === "RUNCONTROL" && tokens.length >= 2 && !isNumericToken(tokens[1] === "=" ? tokens[2] : tokens[1]));

  if (!isFileRefKw) return null;

  let target: string | undefined;
  if (tokens.length >= 2) {
    if (tokens[1] === "=" && tokens[2]) {
      target = tokens[2];
    } else if (tokens[1] && tokens[1] !== "=") {
      target = tokens[1];
    }
  }
  if (target) {
    target = target.replace(/^['"]|['"]$/g, "").trim();
  }
  return { keyword: kw, target: target || undefined };
}

/**
 * Performs multi-file Nexus reservoir + surface network workspace linting by resolving
 * `.fcs` master file references (`RUNCONTROL_FILE`, `GRID_FILE`, `PVT_FILE`, `RELPERM_FILE`,
 * `EQUIL_FILE`, `WELLS_FILE`, `SURFACE_FILE`, `RECURRENT_FILE`, `INCLUDE`, etc.), detecting
 * missing files (`NX3001`) and circular references (`NX3002`), and running `lintNexus`
 * on the assembled multi-file deck.
 */
export function lintNexusWorkspace(workspace: WorkspaceDocumentInput, rootUri?: string): WorkspaceLintDiagnostic[] {
  const docs = collectWorkspaceDocuments(workspace);
  const diagnostics: WorkspaceLintDiagnostic[] = [];
  const entries = Array.from(docs.entries());
  if (entries.length === 0) return diagnostics;

  const firstEntry = entries[0];
  if (!firstEntry) return diagnostics;

  let entryUri = rootUri;
  if (!entryUri) {
    const fcsEntry = entries.find(([u]) => u.toLowerCase().endsWith(".fcs"));
    entryUri = fcsEntry ? fcsEntry[0] : firstEntry[0];
  } else if (!docs.has(entryUri)) {
    const resolvedRoot = resolveRelativeUri("", entryUri, docs);
    if (resolvedRoot) {
      entryUri = resolvedRoot;
    } else {
      diagnostics.push({
        uri: entryUri,
        code: "NX3001",
        rule: "unresolved-nexus-include",
        severity: "error",
        message: `Nexus root file '${entryUri}' was not found in the workspace.`,
      });
      return diagnostics;
    }
  }

  const edges = new Map<string, string[]>();
  const expandedLines: string[] = [];
  const visited = new Set<string>();

  function expand(uri: string): void {
    if (visited.has(uri)) return;
    visited.add(uri);
    const text = docs.get(uri) ?? "";
    const outEdges: string[] = [];
    edges.set(uri, outEdges);

    const lines = text.split(/\r?\n/);

    for (let row = 0; row < lines.length; row++) {
      const rawLine = lines[row] ?? "";
      const trimmed = stripBangComment(rawLine).trim();
      if (trimmed.length === 0) {
        expandedLines.push(rawLine);
        continue;
      }

      const tokens = tokenizeNexusLine(trimmed);
      const ref = extractTargetFromTokens(tokens);
      if (!ref) {
        expandedLines.push(rawLine);
        continue;
      }

      let targetRaw = ref.target;
      // Support multi-line INCLUDE where target path is on the next non-empty line
      if (!targetRaw && ref.keyword === "INCLUDE") {
        let lookahead = row + 1;
        while (lookahead < lines.length) {
          const nextTrimmed = stripBangComment(lines[lookahead] ?? "").trim();
          if (nextTrimmed.length > 0) {
            const nextTokens = tokenizeNexusLine(nextTrimmed);
            if (nextTokens[0]) {
              targetRaw = nextTokens[0].replace(/^['"]|['"]$/g, "").trim();
              row = lookahead;
            }
            break;
          }
          lookahead++;
        }
      }

      if (!targetRaw) {
        continue;
      }

      const resolved = resolveRelativeUri(uri, targetRaw, docs);
      if (!resolved) {
        const idx = rawLine.indexOf(targetRaw);
        const column = idx >= 0 ? idx + 1 : 1;
        const endColumn = idx >= 0 ? column + targetRaw.length : rawLine.length + 1;
        diagnostics.push({
          uri,
          code: "NX3001",
          rule: "unresolved-nexus-include",
          severity: "error",
          message: `Nexus file reference '${targetRaw}' (${ref.keyword}) was not found in the workspace.`,
          line: row + 1,
          column,
          endLine: row + 1,
          endColumn,
        });
      } else {
        outEdges.push(resolved);
        expand(resolved);
      }
    }
  }

  expand(entryUri);

  const cycle = findIncludeCycle(edges, entryUri);
  if (cycle) {
    diagnostics.push({
      uri: entryUri,
      code: "NX3002",
      rule: "cyclic-nexus-include",
      severity: "error",
      message: `Circular Nexus file reference dependency: ${cycle.join(" -> ")}.`,
    });
  }

  const deck = parseNexus(expandedLines.join("\n"), entryUri);
  for (const d of lintNexus(deck)) {
    diagnostics.push({
      uri: entryUri,
      code: `M${d.code}`,
      rule: d.rule,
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
