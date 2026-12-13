// SPDX-License-Identifier: AGPL-3.0-or-later

import { createWasmParserSync } from "@modelscript/c/parser";
import { getOrLoadLanguageWasmParser } from "@modelscript/dsl";
import {
  collectWorkspaceDocuments,
  findIncludeCycle,
  groupCstLeavesByLine,
  resolveRelativeUri,
  type WorkspaceDocumentInput,
  type WorkspaceLintDiagnostic,
} from "@modelscript/runtime";
import { verifyCWorkspace } from "../formal/workspace-verifier.js";
import { C_STD_LIB_HEADERS } from "../stdlib/c-std-lib-data.js";
import {
  extractCHeaderSymbols,
  getStdCHeaderSymbols,
  lintCSource,
  type CDiagnosticRelatedInformation,
  type CDiagnosticTag,
  type CHeaderSymbols,
} from "./rules.js";

export interface CWorkspaceLintOptions {
  formalVerification?: boolean | undefined;
  tier?: "fast" | "deep" | "formal" | undefined;
}

export interface CWorkspaceLintDiagnostic extends WorkspaceLintDiagnostic {
  endCol?: number | undefined;
  startOffset?: number | undefined;
  endOffset?: number | undefined;
  tags?: CDiagnosticTag[] | undefined;
  relatedInformation?: CDiagnosticRelatedInformation[] | undefined;
}

const C_STD_URI_PREFIX = "file:///packages/libc/include/";

function resolveWorkspaceAngleInclude(header: string, docs: Map<string, string>): string | undefined {
  const normalized = header.replace(/^\/+/, "");
  const suffix = `/${normalized}`;
  for (const docUri of docs.keys()) {
    if (docUri === normalized || docUri.endsWith(suffix)) {
      return docUri;
    }
  }
  return undefined;
}

function getCWasmParser() {
  return getOrLoadLanguageWasmParser("c", import.meta.url, createWasmParserSync);
}

function createEmptyHeaderSymbols(): CHeaderSymbols {
  return {
    externalTypes: {
      typedefs: new Map(),
      structs: new Map(),
      enumDefs: new Map(),
      enumConstants: new Map(),
    },
    externalFunctions: new Map(),
    externalGlobals: new Map(),
    externalMacros: new Map(),
    externalFuncMacros: new Map(),
    includedStdHeaders: new Set(),
  };
}

function mergeHeaderSymbols(target: CHeaderSymbols, src: CHeaderSymbols): void {
  for (const [k, v] of src.externalTypes.typedefs.entries()) {
    target.externalTypes.typedefs.set(k, { ...v });
  }
  for (const [sName, fMap] of src.externalTypes.structs.entries()) {
    let destMap = target.externalTypes.structs.get(sName);
    if (!destMap) {
      destMap = new Map();
      target.externalTypes.structs.set(sName, destMap);
    }
    for (const [fn, ft] of fMap.entries()) {
      destMap.set(fn, { ...ft });
    }
  }
  for (const [eName, members] of src.externalTypes.enumDefs.entries()) {
    let destMembers = target.externalTypes.enumDefs.get(eName);
    if (!destMembers) {
      destMembers = new Set();
      target.externalTypes.enumDefs.set(eName, destMembers);
    }
    for (const m of members) destMembers.add(m);
  }
  for (const [cName, cVal] of src.externalTypes.enumConstants.entries()) {
    target.externalTypes.enumConstants.set(cName, cVal);
  }
  for (const [fnName, sig] of src.externalFunctions.entries()) {
    target.externalFunctions.set(fnName, {
      ...sig,
      returnType: { ...sig.returnType },
      params: sig.params.map((p) => ({ ...p })),
    });
  }
  for (const [gName, sym] of src.externalGlobals.entries()) {
    target.externalGlobals.set(gName, {
      ...sym,
      type: { ...sym.type },
    });
  }
  for (const [mName, mVal] of src.externalMacros.entries()) {
    target.externalMacros.set(mName, mVal);
  }
  if (src.externalFuncMacros) {
    if (!target.externalFuncMacros) target.externalFuncMacros = new Map();
    for (const [mName, def] of src.externalFuncMacros.entries()) {
      target.externalFuncMacros.set(mName, { ...def, params: [...def.params] });
    }
  }
  if (src.includedStdHeaders) {
    if (!target.includedStdHeaders) target.includedStdHeaders = new Set();
    for (const h of src.includedStdHeaders) {
      target.includedStdHeaders.add(h);
    }
  }
}

/**
 * Performs multi-file C workspace linting across `.c`/`.h` translation units,
 * resolving local `#include "..."` directives, extracting symbols from included
 * `.h` files with the WASM GLR parser, detecting missing headers or cycles,
 * and running `lintCSource` with imported header symbols.
 */
export function lintCWorkspace(
  workspace: WorkspaceDocumentInput,
  rootUriOrOptions?: string | CWorkspaceLintOptions,
  maybeOptions?: CWorkspaceLintOptions,
): CWorkspaceLintDiagnostic[] {
  const rootUri = typeof rootUriOrOptions === "string" ? rootUriOrOptions : undefined;
  const options: CWorkspaceLintOptions =
    (typeof rootUriOrOptions === "object" && rootUriOrOptions !== null ? rootUriOrOptions : maybeOptions) ?? {};

  const allDocs = collectWorkspaceDocuments(workspace);
  const docs = new Map<string, string>();
  for (const [uri, text] of allDocs.entries()) {
    const clean = uri.split(/[?#]/)[0]!.replace(/\\/g, "/");
    const base = clean.slice(clean.lastIndexOf("/") + 1);
    const dotIdx = base.indexOf(".");
    if (dotIdx === -1 || /\.(?:c|h|i|cc|cpp|cxx|hh|hpp|hxx)$/i.test(base)) {
      docs.set(uri, text);
    }
  }
  const diagnostics: CWorkspaceLintDiagnostic[] = [];
  const entries = Array.from(docs.entries());
  if (entries.length === 0) return diagnostics;

  const entryUri = rootUri ?? entries[0]![0];
  const edges = new Map<string, string[]>();
  const parser = getCWasmParser();

  // Pass 1: Build #include graph via WASM GLR CST (zero regex)
  for (const [uri, text] of entries) {
    const outEdges: string[] = [];
    edges.set(uri, outEdges);

    const tree = parser.parse(text);
    for (const { row, tokens } of groupCstLeavesByLine(tree?.rootNode)) {
      if (tokens[0]?.text === "#" && tokens[1]?.text === "include") {
        const rest = tokens
          .slice(2)
          .map((t) => t.text)
          .join("")
          .trim();
        if (rest.startsWith('"') && rest.endsWith('"')) {
          const header = rest.slice(1, -1).trim();
          if (!header) continue;
          const resolved = resolveRelativeUri(uri, header, docs);
          if (!resolved) {
            const firstTok = tokens[0]!;
            const lastTok = tokens[tokens.length - 1]!;
            const startLine = (firstTok.startPosition?.row ?? row) + 1;
            const startCol = (firstTok.startPosition?.column ?? 0) + 1;
            const endLine = (lastTok.startPosition?.row ?? row) + 1;
            const endCol = (lastTok.startPosition?.column ?? 0) + (lastTok.text?.length ?? 1) + 1;
            diagnostics.push({
              uri,
              code: "C3001",
              rule: "unresolved-c-include",
              severity: "error",
              message: `C #include header "${header}" was not found in the workspace.`,
              line: startLine,
              column: startCol,
              endLine,
              endColumn: endCol,
              endCol,
              ...(typeof firstTok.startIndex === "number" ? { startOffset: firstTok.startIndex } : {}),
              ...(typeof lastTok.endIndex === "number" ? { endOffset: lastTok.endIndex } : {}),
            });
          } else {
            outEdges.push(resolved);
          }
        } else if (rest.startsWith("<") && rest.endsWith(">")) {
          const header = rest.slice(1, -1).trim();
          if (!header) continue;
          // Project-local override / -isystem headers take precedence over built-in libc
          const overrideUri = resolveWorkspaceAngleInclude(header, docs);
          if (overrideUri) {
            outEdges.push(overrideUri);
          } else if (Object.prototype.hasOwnProperty.call(C_STD_LIB_HEADERS, header)) {
            outEdges.push(`${C_STD_URI_PREFIX}${header}`);
          }
        }
      }
    }
  }

  const cycle = findIncludeCycle(edges, entryUri);
  if (cycle) {
    diagnostics.push({
      uri: entryUri,
      code: "C3002",
      rule: "cyclic-c-include",
      severity: "error",
      message: `Circular C #include dependency: ${cycle.join(" -> ")}.`,
    });
  }

  // Pass 2: Extract header symbols recursively and lint every translation unit
  const headerCache = new Map<string, CHeaderSymbols>();

  const getHeaderSymbols = (headerUri: string, visiting: Set<string>): CHeaderSymbols => {
    const cached = headerCache.get(headerUri);
    if (cached) return cached;
    if (headerUri.startsWith(C_STD_URI_PREFIX)) {
      const stdName = headerUri.slice(C_STD_URI_PREFIX.length);
      const stdSyms = getStdCHeaderSymbols(stdName);
      if (stdSyms) {
        headerCache.set(headerUri, stdSyms);
        return stdSyms;
      }
      return createEmptyHeaderSymbols();
    }
    if (visiting.has(headerUri)) return createEmptyHeaderSymbols();

    visiting.add(headerUri);
    const deps = createEmptyHeaderSymbols();
    for (const depUri of edges.get(headerUri) ?? []) {
      mergeHeaderSymbols(deps, getHeaderSymbols(depUri, visiting));
    }
    const text = docs.get(headerUri) ?? "";
    const extracted = extractCHeaderSymbols(text, deps);
    mergeHeaderSymbols(deps, extracted);
    visiting.delete(headerUri);

    headerCache.set(headerUri, deps);
    return deps;
  };

  for (const [uri, text] of entries) {
    const imported = createEmptyHeaderSymbols();
    for (const depUri of edges.get(uri) ?? []) {
      mergeHeaderSymbols(imported, getHeaderSymbols(depUri, new Set([uri])));
    }

    for (const d of lintCSource(text, imported)) {
      diagnostics.push({
        uri,
        code: String(d.code),
        rule: d.rule ?? "c-lint",
        severity: d.severity === "hint" ? "info" : d.severity,
        message: d.message,
        ...(d.line !== undefined ? { line: d.line } : {}),
        ...(d.col !== undefined ? { column: d.col } : {}),
        ...(d.endLine !== undefined ? { endLine: d.endLine } : {}),
        ...(d.endCol !== undefined ? { endColumn: d.endCol, endCol: d.endCol } : {}),
        ...(d.startOffset !== undefined ? { startOffset: d.startOffset } : {}),
        ...(d.endOffset !== undefined ? { endOffset: d.endOffset } : {}),
        ...(d.line !== undefined && d.col !== undefined && d.endLine !== undefined && d.endCol !== undefined
          ? {
              range: {
                startLine: d.line,
                startColumn: d.col,
                endLine: d.endLine,
                endColumn: d.endCol,
                ...(d.startOffset !== undefined ? { startOffset: d.startOffset } : {}),
                ...(d.endOffset !== undefined ? { endOffset: d.endOffset } : {}),
              },
            }
          : {}),
        ...(d.tags !== undefined && d.tags.length > 0 ? { tags: d.tags } : {}),
        ...(d.relatedInformation !== undefined && d.relatedInformation.length > 0
          ? {
              relatedInformation: d.relatedInformation.map((rel) => ({
                ...rel,
                uri: rel.uri ?? uri,
              })),
            }
          : {}),
      });
    }
  }

  if (options.formalVerification === true || options.tier === "formal") {
    const verifyResult = verifyCWorkspace(entries.map(([uri, source]) => ({ uri, source })));
    for (const vd of verifyResult.diagnostics) {
      const col = vd.column ?? vd.col ?? 1;
      const duplicate = diagnostics.some(
        (existing) => existing.uri === vd.uri && existing.line === vd.line && existing.code === vd.code,
      );
      if (duplicate) continue;
      diagnostics.push({
        uri: vd.uri,
        code: vd.code,
        rule: vd.code.toLowerCase().replace(/_/g, "-"),
        severity: vd.severity,
        message: vd.message,
        line: vd.line,
        column: col,
        endLine: vd.line,
        endColumn: col + 1,
        endCol: col + 1,
      });
    }
  }

  return diagnostics;
}
