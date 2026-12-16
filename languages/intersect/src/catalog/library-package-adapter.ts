// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  globalLibraryRegistry,
  type CleanroomModelSchema,
  type CleanroomParameterSchema,
  type DiagramComponentSpec,
} from "@modelscript/runtime";
import {
  INTERSECT_STD_LIB_DIAGRAMS,
  INTERSECT_STD_LIB_PKG_JSON,
  INTERSECT_STD_LIB_SYMBOLS,
  getIntersectStdLibWasmBytes,
} from "./intersect-std-lib-data.js";

export function registerBuiltInIntersectLibrarySync(): void {
  if (globalLibraryRegistry.getPackagesForLanguage("intersect").length > 0) return;
  globalLibraryRegistry.registerLibraryBundle(INTERSECT_STD_LIB_PKG_JSON, {
    symbols: INTERSECT_STD_LIB_SYMBOLS,
    diagrams: INTERSECT_STD_LIB_DIAGRAMS,
    wasmBytes: getIntersectStdLibWasmBytes(),
  });
}

/**
 * Ensures the built-in `@modelscript/intersect-std-lib` package is registered in `globalLibraryRegistry`.
 */
export function ensureBuiltInIntersectLibraryRegistered(): void {
  registerBuiltInIntersectLibrarySync();
}

/**
 * Reconstructs `CleanroomModelSchema[]` from all `intersect` library packages registered in `globalLibraryRegistry`.
 */
export function getIntersectSchemasFromLibraries(): CleanroomModelSchema[] {
  ensureBuiltInIntersectLibraryRegistered();
  const out: CleanroomModelSchema[] = [];
  for (const pkg of globalLibraryRegistry.getPackagesForLanguage("intersect")) {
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
        category: (meta["category"] as string) ?? "Field Management",
        domain: (meta["domain"] as string) ?? "subsurface",
        description: (meta["description"] as string) ?? "",
        provenance: (meta["provenance"] as string) ?? "Aziz & Settari (1979)",
        symbolKind: sym.kind,
        width: diag?.width ?? 84,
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
 * Case-insensitive lookup of an INTERSECT model schema by canonical name or alias.
 */
export function lookupIntersectModelSchema(modelType: string): CleanroomModelSchema | undefined {
  const key = modelType.trim().toLowerCase();
  const schemas = getIntersectSchemasFromLibraries();
  for (const s of schemas) {
    if (s.name.toLowerCase() === key || s.namePath.toLowerCase() === key) return s;
    if (s.aliases?.some((a) => a.toLowerCase() === key)) return s;
  }
  return undefined;
}
