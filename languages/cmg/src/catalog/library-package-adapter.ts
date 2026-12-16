// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  globalLibraryRegistry,
  type CleanroomModelSchema,
  type CleanroomParameterSchema,
  type DiagramComponentSpec,
} from "@modelscript/runtime";
import {
  CMG_STD_LIB_DIAGRAMS,
  CMG_STD_LIB_PKG_JSON,
  CMG_STD_LIB_SYMBOLS,
  getCmgStdLibWasmBytes,
} from "./cmg-std-lib-data.js";

export function registerBuiltInCmgLibrarySync(): void {
  if (globalLibraryRegistry.getPackagesForLanguage("cmg").length > 0) return;
  globalLibraryRegistry.registerLibraryBundle(CMG_STD_LIB_PKG_JSON, {
    symbols: CMG_STD_LIB_SYMBOLS,
    diagrams: CMG_STD_LIB_DIAGRAMS,
    wasmBytes: getCmgStdLibWasmBytes(),
  });
}

/**
 * Ensures the built-in `@modelscript/cmg-std-lib` package is registered in `globalLibraryRegistry`.
 */
export function ensureBuiltInCmgLibraryRegistered(): void {
  registerBuiltInCmgLibrarySync();
}

/**
 * Reconstructs `CleanroomModelSchema[]` from all `cmg` library packages registered in `globalLibraryRegistry`.
 */
export function getCmgSchemasFromLibraries(): CleanroomModelSchema[] {
  ensureBuiltInCmgLibraryRegistered();
  const out: CleanroomModelSchema[] = [];
  for (const pkg of globalLibraryRegistry.getPackagesForLanguage("cmg")) {
    const diagByPath = new Map<string, DiagramComponentSpec>();
    for (const d of pkg.diagrams) {
      diagByPath.set(d.namePath, d);
    }
    for (const sym of pkg.symbols) {
      const meta = (sym.metadata ?? {}) as Record<string, unknown>;
      const diag = diagByPath.get(sym.namePath);
      out.push({
        namePath: sym.namePath,
        name: sym.name,
        aliases: Array.isArray(meta["aliases"]) ? (meta["aliases"] as string[]) : [],
        label: (meta["label"] as string) ?? diag?.label ?? sym.name,
        category: (meta["category"] as string) ?? "GEM Compositional EOS",
        domain: (meta["domain"] as string) ?? "subsurface",
        description: (meta["description"] as string) ?? "",
        provenance: (meta["provenance"] as string) ?? "CMG Technical Reference",
        symbolKind: sym.kind,
        width: diag?.width ?? 88,
        height: diag?.height ?? 48,
        svg: diag?.svg,
        ports: diag?.ports ?? [],
        parameters: Array.isArray(meta["parameters"]) ? (meta["parameters"] as CleanroomParameterSchema[]) : [],
        wasmKernel: typeof meta["wasmKernel"] === "string" ? meta["wasmKernel"] : undefined,
        extra: meta["archetypeId"] !== undefined ? { archetypeId: meta["archetypeId"] } : undefined,
      });
    }
  }
  return out;
}

/**
 * Case-insensitive lookup of a CMG reservoir physics model schema by canonical name or alias.
 */
export function lookupCmgModelSchema(modelType: string): CleanroomModelSchema | undefined {
  const key = modelType.trim().toLowerCase();
  const schemas = getCmgSchemasFromLibraries();
  for (const s of schemas) {
    if (s.name.toLowerCase() === key || s.namePath.toLowerCase() === key) return s;
    if (s.aliases?.some((a) => a.toLowerCase() === key)) return s;
  }
  return undefined;
}
