// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  globalLibraryRegistry,
  type CleanroomModelSchema,
  type CleanroomParameterSchema,
  type DiagramComponentSpec,
} from "@modelscript/runtime";
import {
  getNexusStdLibWasmBytes,
  NEXUS_STD_LIB_DIAGRAMS,
  NEXUS_STD_LIB_PKG_JSON,
  NEXUS_STD_LIB_SYMBOLS,
} from "./nexus-std-lib-data.js";

export function registerBuiltInNexusLibrarySync(): void {
  if (globalLibraryRegistry.getPackagesForLanguage("nexus").length > 0) return;
  globalLibraryRegistry.registerLibraryBundle(NEXUS_STD_LIB_PKG_JSON, {
    symbols: NEXUS_STD_LIB_SYMBOLS,
    diagrams: NEXUS_STD_LIB_DIAGRAMS,
    wasmBytes: getNexusStdLibWasmBytes(),
  });
}

/**
 * Ensures the built-in `@modelscript/nexus-std-lib` package is registered in `globalLibraryRegistry`.
 */
export function ensureBuiltInNexusLibraryRegistered(): void {
  registerBuiltInNexusLibrarySync();
}

/**
 * Reconstructs `CleanroomModelSchema[]` from all `nexus` library packages registered in `globalLibraryRegistry`.
 */
export function getNexusSchemasFromLibraries(): CleanroomModelSchema[] {
  ensureBuiltInNexusLibraryRegistered();
  const out: CleanroomModelSchema[] = [];
  for (const pkg of globalLibraryRegistry.getPackagesForLanguage("nexus")) {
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
        category: (meta["category"] as string) ?? "Surface Hydraulics",
        domain: (meta["domain"] as string) ?? "surface_network",
        description: (meta["description"] as string) ?? "",
        provenance: (meta["provenance"] as string) ?? "Halliburton Landmark Nexus Hydraulics",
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
 * Case-insensitive lookup of a Nexus surface physics model schema by canonical name or alias.
 */
export function lookupNexusModelSchema(modelType: string): CleanroomModelSchema | undefined {
  const key = modelType.trim().toLowerCase();
  const schemas = getNexusSchemasFromLibraries();
  for (const s of schemas) {
    if (s.name.toLowerCase() === key || s.namePath.toLowerCase() === key) return s;
    if (s.aliases?.some((a) => a.toLowerCase() === key)) return s;
  }
  return undefined;
}
