// SPDX-License-Identifier: AGPL-3.0-or-later

import { getOrLoadLanguageWasmParser } from "@modelscript/dsl";
import { createWasmParserSync, type SyntaxNode } from "@modelscript/fortran/parser";
import {
  collectWorkspaceDocuments,
  findIncludeCycle,
  groupCstLeavesByLine,
  resolveRelativeUri,
  type WorkspaceDocumentInput,
  type WorkspaceLintDiagnostic,
} from "@modelscript/runtime";
import { collectFormalFactsForFortranSource } from "../formal/fortran-cfg-lowerer.js";
import { verifyFortranWorkspace } from "../formal/workspace-verifier.js";
import { extractFortranModuleSymbols, lintFortranSource, type FortranModuleInfo } from "./index.js";
import { normalizeFortranSource } from "./normalize.js";

function getFortranWasmParser() {
  try {
    return getOrLoadLanguageWasmParser("fortran", import.meta.url, createWasmParserSync);
  } catch {
    return null;
  }
}

function isSpaceOrTab(ch: number): boolean {
  return ch === 32 || ch === 9;
}

function isIdentStart(ch: number): boolean {
  return (ch >= 65 && ch <= 90) || (ch >= 97 && ch <= 122) || ch === 95;
}

function isIdentPart(ch: number): boolean {
  return isIdentStart(ch) || (ch >= 48 && ch <= 57);
}

function splitLinesNoRegex(text: string): string[] {
  const lines: string[] = [];
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text.charCodeAt(i);
    if (ch === 10) {
      const end = i > start && text.charCodeAt(i - 1) === 13 ? i - 1 : i;
      lines.push(text.slice(start, end));
      start = i + 1;
    }
  }
  if (start <= text.length) {
    const end = text.length > start && text.charCodeAt(text.length - 1) === 13 ? text.length - 1 : text.length;
    lines.push(text.slice(start, end));
  }
  return lines;
}

function stripBangCommentOutsideQuotes(line: string): string {
  let quote = 0;
  for (let i = 0; i < line.length; i++) {
    const ch = line.charCodeAt(i);
    if (quote === 39 || quote === 34) {
      if (ch === quote) {
        if (i + 1 < line.length && line.charCodeAt(i + 1) === quote) {
          i++;
          continue;
        }
        quote = 0;
      }
    } else if (ch === 39 || ch === 34) {
      quote = ch;
    } else if (ch === 33) {
      return line.slice(0, i).trim();
    }
  }
  return line.trim();
}

function stripSurroundingQuotesAndTrim(raw: string): string {
  let s = raw.trim();
  while (s.length > 0 && (s.charCodeAt(0) === 34 || s.charCodeAt(0) === 39)) {
    s = s.slice(1);
  }
  while (s.length > 0 && (s.charCodeAt(s.length - 1) === 34 || s.charCodeAt(s.length - 1) === 39)) {
    s = s.slice(0, -1);
  }
  return s.trim();
}

interface IncludeRef {
  target: string;
  line: number;
  column: number;
  endColumn: number;
}

function extractHashIncludesNoRegex(text: string): IncludeRef[] {
  const results: IncludeRef[] = [];
  const rawLines = splitLinesNoRegex(text);
  for (let row = 0; row < rawLines.length; row++) {
    const rawLine = rawLines[row]!;
    let i = 0;
    while (i < rawLine.length && isSpaceOrTab(rawLine.charCodeAt(i))) i++;
    if (i >= rawLine.length || rawLine.charCodeAt(i) !== 35) continue; // '#'
    const hashCol = i;
    i++;
    while (i < rawLine.length && isSpaceOrTab(rawLine.charCodeAt(i))) i++;
    const kwStart = i;
    while (i < rawLine.length && isIdentPart(rawLine.charCodeAt(i))) i++;
    if (rawLine.slice(kwStart, i).toLowerCase() !== "include") continue;
    while (i < rawLine.length && isSpaceOrTab(rawLine.charCodeAt(i))) i++;
    if (i >= rawLine.length) continue;
    const delim = rawLine.charCodeAt(i);
    if (delim === 34 || delim === 39 || delim === 60) {
      const closeChar = delim === 60 ? 62 : delim;
      const startPath = i + 1;
      let endPath = startPath;
      while (endPath < rawLine.length && rawLine.charCodeAt(endPath) !== closeChar) endPath++;
      const inc = rawLine.slice(startPath, endPath).trim();
      const endCol = endPath < rawLine.length ? endPath + 1 : endPath;
      if (inc) results.push({ target: inc, line: row + 1, column: hashCol + 1, endColumn: endCol + 1 });
    } else {
      const inc = rawLine.slice(i).trim();
      if (inc)
        results.push({ target: inc, line: row + 1, column: hashCol + 1, endColumn: rawLine.trimEnd().length + 1 });
    }
  }
  return results;
}

function scanFortranLinesFallback(text: string): ReturnType<typeof groupCstLeavesByLine> {
  const rawLines = splitLinesNoRegex(text);
  const result: ReturnType<typeof groupCstLeavesByLine> = [];
  for (let row = 0; row < rawLines.length; row++) {
    const stripped = stripBangCommentOutsideQuotes(rawLines[row]!);
    if (!stripped) continue;
    const tokens: ReturnType<typeof groupCstLeavesByLine>[number]["tokens"] = [];
    let i = 0;
    while (i < stripped.length) {
      const ch = stripped.charCodeAt(i);
      if (isSpaceOrTab(ch)) {
        i++;
        continue;
      }
      const startCol = i;
      if (isIdentStart(ch)) {
        i++;
        while (i < stripped.length && isIdentPart(stripped.charCodeAt(i))) i++;
        tokens.push({
          type: "IDENTIFIER",
          text: stripped.slice(startCol, i),
          startPosition: { row, column: startCol },
        });
      } else if (ch === 34 || ch === 39) {
        i++;
        while (i < stripped.length && stripped.charCodeAt(i) !== ch) i++;
        if (i < stripped.length) i++;
        tokens.push({
          type: "TOKEN",
          text: stripped.slice(startCol, i),
          startPosition: { row, column: startCol },
        });
      } else {
        i++;
        tokens.push({
          type: "TOKEN",
          text: stripped.slice(startCol, i),
          startPosition: { row, column: startCol },
        });
      }
    }
    if (tokens.length > 0) {
      result.push({ row, tokens });
    }
  }
  return result;
}

function collectUseModulesFromCst(
  root: SyntaxNode,
): Array<{ name: string; line: number; column: number; endLine: number; endColumn: number }> {
  const used: Array<{ name: string; line: number; column: number; endLine: number; endColumn: number }> = [];
  const stack: SyntaxNode[] = [root];
  while (stack.length > 0) {
    const node = stack.pop()!;
    if (node.type === "UseStatement") {
      const modNode = node.childForFieldName("module");
      if (modNode) {
        const modName = modNode.text.trim();
        if (modName) {
          used.push({
            name: modName,
            line: modNode.startPosition.row + 1,
            column: modNode.startPosition.column + 1,
            endLine: modNode.endPosition.row + 1,
            endColumn: modNode.endPosition.column + 1,
          });
        }
      }
      continue;
    }
    for (let i = node.namedChildren.length - 1; i >= 0; i--) {
      stack.push(node.namedChildren[i]!);
    }
  }
  return used;
}

const BUILTIN_FORTRAN_MODULES = new Set(["iso_c_binding", "iso_fortran_env", "ieee_arithmetic", "omp_lib", "mpi"]);

export interface LintFortranWorkspaceOptions {
  rootUri?: string | undefined;
  formalVerification?: boolean | undefined;
  tier?: "fast" | "deep" | "formal" | undefined;
}

/**
 * Performs multi-file Fortran workspace linting across `.f`/`.f90`/`.f95`/`.h`
 * files, resolving `USE <module>` (including cross-file variables, derived types,
 * and procedure signatures) and `#include`/`INCLUDE` dependencies, detecting
 * cycles, running `lintFortranSource`, and optionally running cross-file formal verification.
 */
export function lintFortranWorkspace(
  workspace: WorkspaceDocumentInput,
  options?: LintFortranWorkspaceOptions,
): WorkspaceLintDiagnostic[];
export function lintFortranWorkspace(
  workspace: WorkspaceDocumentInput,
  rootUri?: string,
  options?: LintFortranWorkspaceOptions,
): WorkspaceLintDiagnostic[];
export function lintFortranWorkspace(
  workspace: WorkspaceDocumentInput,
  rootUriOrOptions?: string | LintFortranWorkspaceOptions,
  maybeOptions?: LintFortranWorkspaceOptions,
): WorkspaceLintDiagnostic[] {
  const opts = typeof rootUriOrOptions === "object" ? rootUriOrOptions : maybeOptions;
  const rootUri = typeof rootUriOrOptions === "string" ? rootUriOrOptions : opts?.rootUri;
  const docs = collectWorkspaceDocuments(workspace);
  const diagnostics: WorkspaceLintDiagnostic[] = [];
  const entries = Array.from(docs.entries());
  if (entries.length === 0) return diagnostics;

  const entryUri = rootUri ?? entries[0]![0];
  const isFormalTier = Boolean(opts?.formalVerification || opts?.tier === "formal");
  const moduleToUri = new Map<string, string>();
  const externalModules = new Map<string, FortranModuleInfo>();
  const edges = new Map<string, string[]>();
  const parser = getFortranWasmParser();
  const parsedLines = new Map<string, ReturnType<typeof groupCstLeavesByLine>>();
  const parsedRoots = new Map<string, SyntaxNode | null>();

  for (const [uri, text] of entries) {
    const norm = normalizeFortranSource(text);
    const tree = parser ? parser.parse(norm.code) : null;
    const root = (tree?.rootNode as SyntaxNode | undefined) ?? null;
    parsedRoots.set(uri, root);
    const lines = root ? groupCstLeavesByLine(root) : scanFortranLinesFallback(norm.code);
    parsedLines.set(uri, lines);

    const fileMods = extractFortranModuleSymbols(text);
    for (const [modUpper, modInfo] of fileMods.entries()) {
      externalModules.set(modUpper, modInfo);
      moduleToUri.set(modUpper.toLowerCase(), uri);
    }

    if (fileMods.size === 0) {
      for (const { tokens } of lines) {
        const first = tokens[0];
        const second = tokens[1];
        if (first?.text.toLowerCase() === "module" && second && second.text.toLowerCase() !== "procedure") {
          moduleToUri.set(second.text.toLowerCase(), uri);
        }
      }
    }
  }

  for (const [uri, text] of entries) {
    const outEdges: string[] = [];
    edges.set(uri, outEdges);

    const formalFacts = isFormalTier ? collectFormalFactsForFortranSource(text).formalFacts : undefined;
    for (const d of lintFortranSource(text, { externalModules, ...(formalFacts ? { formalFacts } : {}) })) {
      diagnostics.push({
        uri,
        code: d.id ?? String(d.code),
        rule: d.rule ?? "fortran-lint",
        severity: d.severity,
        message: d.message,
        line: d.line,
        column: d.column,
        endLine: d.endLine,
        endColumn: d.endColumn,
      });
    }

    for (const incRef of extractHashIncludesNoRegex(text)) {
      const resolved = resolveRelativeUri(uri, incRef.target, docs);
      if (!resolved) {
        diagnostics.push({
          uri,
          code: "F3001",
          rule: "unresolved-fortran-include",
          severity: "error",
          message: `Fortran INCLUDE '${incRef.target}' was not found in the workspace.`,
          line: incRef.line,
          column: incRef.column,
          endLine: incRef.line,
          endColumn: incRef.endColumn,
        });
      } else {
        outEdges.push(resolved);
      }
    }

    for (const { row, tokens } of parsedLines.get(uri) ?? []) {
      const first = tokens[0]?.text.toLowerCase();
      if (first === "include") {
        const rest = tokens
          .slice(1)
          .map((t) => t.text)
          .join("");
        const inc = stripSurroundingQuotesAndTrim(rest);
        if (!inc) continue;
        const resolved = resolveRelativeUri(uri, inc, docs);
        if (!resolved) {
          const firstTok = tokens[0]!;
          const lastTok = tokens[tokens.length - 1]!;
          const startCol = (firstTok.startPosition?.column ?? 0) + 1;
          const endCol = (lastTok.startPosition?.column ?? 0) + lastTok.text.length + 1;
          diagnostics.push({
            uri,
            code: "F3001",
            rule: "unresolved-fortran-include",
            severity: "error",
            message: `Fortran INCLUDE '${inc}' was not found in the workspace.`,
            line: row + 1,
            column: startCol,
            endLine: row + 1,
            endColumn: Math.max(startCol + 1, endCol),
          });
        } else {
          outEdges.push(resolved);
        }
      }
    }

    const root = parsedRoots.get(uri) ?? null;
    const usedMods: Array<{ name: string; line: number; column: number; endLine: number; endColumn: number }> = root
      ? collectUseModulesFromCst(root)
      : (parsedLines.get(uri) ?? [])
          .filter((l) => l.tokens[0]?.text.toLowerCase() === "use")
          .map((l) => {
            const tok = l.tokens
              .slice(1)
              .find(
                (t) =>
                  t.type === "IDENTIFIER" &&
                  t.text.toLowerCase() !== "intrinsic" &&
                  t.text.toLowerCase() !== "non_intrinsic",
              );
            if (!tok) return null;
            const tokCol = tok.startPosition?.column ?? 0;
            return {
              name: tok.text,
              line: l.row + 1,
              column: tokCol + 1,
              endLine: l.row + 1,
              endColumn: tokCol + tok.text.length + 1,
            };
          })
          .filter((x): x is NonNullable<typeof x> => x !== null);

    for (const usedMod of usedMods) {
      const modLower = usedMod.name.toLowerCase();
      if (!modLower || BUILTIN_FORTRAN_MODULES.has(modLower)) continue;
      const targetUri = moduleToUri.get(modLower);
      if (!targetUri) {
        diagnostics.push({
          uri,
          code: "F3002",
          rule: "unresolved-fortran-module",
          severity: "error",
          message: `Fortran USE module '${usedMod.name}' is not defined in the workspace.`,
          line: usedMod.line,
          column: usedMod.column,
          endLine: usedMod.endLine,
          endColumn: usedMod.endColumn,
        });
      } else if (targetUri !== uri) {
        outEdges.push(targetUri);
      }
    }
  }

  const cycle = findIncludeCycle(edges, entryUri);
  if (cycle) {
    diagnostics.push({
      uri: entryUri,
      code: "F3003",
      rule: "cyclic-fortran-dependency",
      severity: "error",
      message: `Circular Fortran module/include dependency: ${cycle.join(" -> ")}.`,
    });
  }

  if (isFormalTier) {
    try {
      const wsFiles = entries.map(([uri, source]) => ({ uri, source }));
      const formalResult = verifyFortranWorkspace(wsFiles);
      const seenFormal = new Set<string>(diagnostics.map((d) => `${d.uri}:${d.line ?? 0}:${d.message}`));
      for (const fd of formalResult.diagnostics) {
        const chk = fd.check;
        if (chk.verdict !== "definite_bug" && chk.verdict !== "potential_bug") continue;
        const lineNum = chk.astNodeId ?? 1;
        const msg = `[${fd.routineName}] Formal Verifier (${chk.category}): ${chk.description}`;
        const key = `${fd.uri}:${lineNum}:${chk.category}:${chk.description}`;
        if (seenFormal.has(key)) continue;
        seenFormal.add(key);
        diagnostics.push({
          uri: fd.uri,
          code: "M4085",
          rule: `formal-${chk.category.replace(/_/g, "-")}`,
          severity: chk.verdict === "definite_bug" ? "error" : "warning",
          message: msg,
          line: lineNum,
          column: 1,
          endLine: lineNum,
          endColumn: 1,
        });
      }
    } catch {
      // Cross-file formal verification is best-effort
    }
  }

  return diagnostics;
}
