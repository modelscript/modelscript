// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/kicad — Symbol & Footprint Library Table Parser (`sym-lib-table` / `fp-lib-table`).
 */

import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { parseKiCadFootprint, parseKiCadSExpr, parseKiCadSymbolLib } from "./parser/kicad-parser.js";
import type {
  KiCadDiagnostic,
  KiCadFootprint,
  KiCadLibSymbol,
  KiCadSchematic,
  KiCadSymbolPinInstance,
  SExprList,
} from "./types.js";

export interface KiCadLibTableEntry {
  name: string;
  type: string;
  uri: string;
  options: string;
  descr: string;
}

export interface KiCadLibTable {
  kind: "sym_lib_table" | "fp_lib_table" | "unknown";
  version?: number;
  entries: KiCadLibTableEntry[];
  diagnostics: KiCadDiagnostic[];
}

function childLists(list: SExprList | undefined, head?: string): SExprList[] {
  if (!list) return [];
  const out: SExprList[] = [];
  for (const item of list.items) {
    if (item.kind === "list" && (head === undefined || item.head === head)) {
      out.push(item);
    }
  }
  return out;
}

function findList(list: SExprList | undefined, head: string): SExprList | undefined {
  return childLists(list, head)[0];
}

function atomAt(list: SExprList | undefined, idx: number): string | undefined {
  const item = list?.items[idx];
  return item && item.kind === "atom" ? item.value : undefined;
}

/**
 * Parses a KiCad `sym-lib-table` or `fp-lib-table` S-expression file.
 */
export function parseKiCadLibTable(source: string): KiCadLibTable {
  const { roots, diagnostics } = parseKiCadSExpr(source);
  const root = roots.find((r) => r.head === "sym_lib_table" || r.head === "fp_lib_table") ?? roots[0];

  if (!root || (root.head !== "sym_lib_table" && root.head !== "fp_lib_table")) {
    if (!root) {
      diagnostics.push({
        code: "K1002",
        severity: "error",
        message: "Missing top-level '(sym_lib_table ...)' or '(fp_lib_table ...)' S-expression.",
      });
    }
    return {
      kind: "unknown",
      entries: [],
      diagnostics,
    };
  }

  const kind: "sym_lib_table" | "fp_lib_table" = root.head;
  const versionRaw = atomAt(findList(root, "version"), 0);
  const parsedVersion = versionRaw !== undefined ? Number.parseInt(versionRaw, 10) : Number.NaN;
  const version = Number.isFinite(parsedVersion) ? parsedVersion : undefined;

  const entries: KiCadLibTableEntry[] = [];
  for (const libNode of childLists(root, "lib")) {
    entries.push({
      name: atomAt(findList(libNode, "name"), 0) ?? "",
      type: atomAt(findList(libNode, "type"), 0) ?? "",
      uri: atomAt(findList(libNode, "uri"), 0) ?? "",
      options: atomAt(findList(libNode, "options"), 0) ?? "",
      descr: atomAt(findList(libNode, "descr"), 0) ?? "",
    });
  }

  return {
    kind,
    ...(version !== undefined ? { version } : {}),
    entries,
    diagnostics,
  };
}

/**
 * Expands KiCad library URI placeholders (`${KIPRJMOD}`, `${KICAD8_SYMBOL_DIR}`,
 * `${KICAD8_FOOTPRINT_DIR}`, `${KICAD7_SYMBOL_DIR}`, `${KICAD7_FOOTPRINT_DIR}`,
 * and arbitrary `${VAR}` references), checking `vars` first, then `process.env`.
 */
export function resolveKiCadLibUri(uri: string, vars?: Record<string, string>): string {
  return uri.replace(/\$\{([A-Za-z0-9_.-]+)\}/g, (match, name: string) => {
    if (vars && Object.prototype.hasOwnProperty.call(vars, name)) {
      const val = vars[name];
      if (val !== undefined) return val;
    }
    if (typeof process !== "undefined" && process.env && Object.prototype.hasOwnProperty.call(process.env, name)) {
      const envVal = process.env[name];
      if (envVal !== undefined) return envVal;
    }
    return match;
  });
}

function resolveLocalFilePath(filePath: string): string | null {
  if (!filePath) return null;
  let resolved = filePath;
  if (resolved.startsWith("file://")) {
    try {
      resolved = fileURLToPath(resolved);
    } catch {
      return null;
    }
  }
  try {
    if (!fs.existsSync(resolved)) return null;
    if (!fs.statSync(resolved).isFile()) return null;
    return resolved;
  } catch {
    return null;
  }
}

/**
 * Loads all symbols from a `.kicad_sym` library file on disk.
 * Returns `[]` if the file is missing or unreadable.
 */
export function loadKiCadSymbolLibraryFromFile(filePath: string): KiCadLibSymbol[] {
  const resolved = resolveLocalFilePath(filePath);
  if (!resolved) return [];
  try {
    const source = fs.readFileSync(resolved, "utf8");
    const parsed = parseKiCadSymbolLib(source);
    return Object.values(parsed.symbols);
  } catch {
    return [];
  }
}

/**
 * Loads a single `.kicad_mod` footprint file from disk.
 * Returns `null` if the file is missing, unreadable, or lacks a `(footprint ...)` root.
 */
export function loadKiCadFootprintFromFile(filePath: string): KiCadFootprint | null {
  const resolved = resolveLocalFilePath(filePath);
  if (!resolved) return null;
  try {
    const source = fs.readFileSync(resolved, "utf8");
    const parsed = parseKiCadFootprint(source);
    if (parsed.diagnostics.some((d) => d.code === "K1002")) return null;
    return parsed.footprint;
  } catch {
    return null;
  }
}

function transformLibPinToSheet(
  symAt: [number, number],
  symRotDeg: number,
  mirror: "x" | "y" | undefined,
  pinAt: [number, number],
): [number, number] {
  // KiCad lib_symbols use Y-up; schematic sheet uses Y-down.
  let lx = pinAt[0];
  let ly = -pinAt[1];
  if (mirror === "x") ly = -ly;
  else if (mirror === "y") lx = -lx;
  const rad = (-symRotDeg * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  const rx = lx * cos - ly * sin;
  const ry = lx * sin + ly * cos;
  return [symAt[0] + rx, symAt[1] + ry];
}

/**
 * Hydrates missing `libSymbols` definitions in a parsed `KiCadSchematic` from a
 * `KiCadLibTable` on disk and re-resolves world sheet coordinates for newly
 * hydrated symbol pins.
 */
export function hydrateSchematicLibSymbols(
  sch: KiCadSchematic,
  libTable: KiCadLibTable,
  vars?: Record<string, string>,
): KiCadSchematic {
  const originallyPresent = new Set(Object.keys(sch.libSymbols));
  const libSymbols: Record<string, KiCadLibSymbol> = { ...sch.libSymbols };
  const entryByName = new Map<string, KiCadLibTableEntry>();
  for (const entry of libTable.entries) {
    if (entry.name && !entryByName.has(entry.name)) {
      entryByName.set(entry.name, entry);
    }
  }
  const fileCache = new Map<string, KiCadLibSymbol[]>();

  const symbols = sch.symbols.map((sym) => {
    const libId = sym.libId;
    if (!libId) return sym;

    if (!libSymbols[libId]) {
      const colonIdx = libId.indexOf(":");
      if (colonIdx > 0) {
        const libName = libId.slice(0, colonIdx);
        const symName = libId.slice(colonIdx + 1);
        const entry = entryByName.get(libName);
        if (entry) {
          const resolvedUri = resolveKiCadLibUri(entry.uri, vars);
          let loaded = fileCache.get(resolvedUri);
          if (!loaded) {
            loaded = loadKiCadSymbolLibraryFromFile(resolvedUri);
            fileCache.set(resolvedUri, loaded);
          }
          const matched =
            loaded.find((s) => s.libId === libId) ??
            loaded.find((s) => s.libId === symName) ??
            loaded.find((s) => s.libId.endsWith(`:${symName}`));
          if (matched) {
            libSymbols[libId] = {
              ...matched,
              libId,
              isPower: matched.isPower || libId.startsWith("power:"),
            };
          }
        }
      }
    }

    const libDef = libSymbols[libId];
    if (!libDef || originallyPresent.has(libId)) {
      return sym;
    }

    const symUnit = sym.unit ?? 1;
    const symConvert = sym.convert ?? 1;
    const matchingPins = libDef.pins.filter(
      (p) =>
        (p.unit === undefined || p.unit === 0 || p.unit === symUnit) &&
        (p.convert === undefined || p.convert === 0 || p.convert === symConvert),
    );
    const resolvedPins: KiCadSymbolPinInstance[] = matchingPins.map((p) => ({
      number: p.number,
      name: p.name,
      electricalType: p.electricalType,
      sheetPos: transformLibPinToSheet(sym.at, sym.rotation, sym.mirror, p.at),
    }));

    return {
      ...sym,
      pins: resolvedPins,
    };
  });

  return {
    ...sch,
    libSymbols,
    symbols,
  };
}
