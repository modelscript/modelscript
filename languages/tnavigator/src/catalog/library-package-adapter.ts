// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  globalLibraryRegistry,
  type CleanroomModelSchema,
  type CleanroomParameterSchema,
  type DiagramComponentSpec,
} from "@modelscript/runtime";
import {
  getTnavigatorStdLibWasmBytes,
  TNAVIGATOR_STD_LIB_DIAGRAMS,
  TNAVIGATOR_STD_LIB_PKG_JSON,
  TNAVIGATOR_STD_LIB_SYMBOLS,
} from "./tnavigator-std-lib-data.js";

export function registerBuiltInTNavigatorLibrarySync(): void {
  if (globalLibraryRegistry.getPackagesForLanguage("tnavigator").length > 0) return;
  globalLibraryRegistry.registerLibraryBundle(TNAVIGATOR_STD_LIB_PKG_JSON, {
    symbols: TNAVIGATOR_STD_LIB_SYMBOLS,
    diagrams: TNAVIGATOR_STD_LIB_DIAGRAMS,
    wasmBytes: getTnavigatorStdLibWasmBytes(),
  });
}

/**
 * Ensures the built-in `@modelscript/tnavigator-std-lib` package is registered in `globalLibraryRegistry`.
 */
export function ensureBuiltInTNavigatorLibraryRegistered(): void {
  registerBuiltInTNavigatorLibrarySync();
}

/**
 * Reconstructs `CleanroomModelSchema[]` from all `tnavigator` library packages registered in `globalLibraryRegistry`.
 */
export function getTNavigatorSchemasFromLibraries(): CleanroomModelSchema[] {
  ensureBuiltInTNavigatorLibraryRegistered();
  const out: CleanroomModelSchema[] = [];
  for (const pkg of globalLibraryRegistry.getPackagesForLanguage("tnavigator")) {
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
        category: (meta["category"] as string) ?? "Uncertainty Quantification",
        domain: (meta["domain"] as string) ?? "subsurface",
        description: (meta["description"] as string) ?? "",
        provenance: (meta["provenance"] as string) ?? "McKay, Beckman & Conover (1979)",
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
 * Case-insensitive lookup of a tNavigator UQ/HM/Arithmetic model schema by canonical name or alias.
 */
export function lookupTNavigatorModelSchema(modelType: string): CleanroomModelSchema | undefined {
  const key = modelType.trim().toLowerCase();
  const schemas = getTNavigatorSchemasFromLibraries();
  for (const s of schemas) {
    if (s.name.toLowerCase() === key || s.namePath.toLowerCase() === key) return s;
    if (s.aliases?.some((a) => a.toLowerCase() === key)) return s;
  }
  return undefined;
}
