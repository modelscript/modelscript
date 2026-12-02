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
import { extractCHeaderSymbols, lintCSource, type CHeaderSymbols } from "./rules.js";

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
export function lintCWorkspace(workspace: WorkspaceDocumentInput, rootUri?: string): WorkspaceLintDiagnostic[] {
  const docs = collectWorkspaceDocuments(workspace);
  const diagnostics: WorkspaceLintDiagnostic[] = [];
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
    for (const { tokens } of groupCstLeavesByLine(tree?.rootNode)) {
      if (tokens[0]?.text === "#" && tokens[1]?.text === "include") {
        const rest = tokens
          .slice(2)
          .map((t) => t.text)
          .join("")
          .trim();
        if (!rest.startsWith('"') || !rest.endsWith('"')) continue;
        const header = rest.slice(1, -1).trim();
        if (!header) continue;
        const resolved = resolveRelativeUri(uri, header, docs);
        if (!resolved) {
          diagnostics.push({
            uri,
            code: "C3001",
            rule: "unresolved-c-include",
            severity: "error",
            message: `C #include header "${header}" was not found in the workspace.`,
          });
        } else {
          outEdges.push(resolved);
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
        severity: d.severity,
        message: d.message,
        ...(d.line !== undefined ? { line: d.line } : {}),
        ...(d.col !== undefined ? { column: d.col } : {}),
      });
    }
  }

  return diagnostics;
}
