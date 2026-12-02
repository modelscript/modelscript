// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/kicad — Unified ModelScript Package Manager Integration for KiCad Libraries.
 *
 * Discovers, indexes, searches, scaffolds, and generates `sym-lib-table` /
 * `fp-lib-table` entries for KiCad symbol (`.kicad_sym`), footprint
 * (`.pretty/*.kicad_mod`), and 3D model (`.step` / `.stp` / `.wrl`) packages
 * managed under `.modelscript/packages/`, workspace-local roots, or KiCad
 * system library directories.
 */

import {
  MANIFEST_FILENAME,
  PACKAGES_DIR,
  parseModelScriptYaml,
  stringifyModelScriptYaml,
  type ModelScriptManifest,
} from "@modelscript/runtime";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseKiCadFootprint, parseKiCadSExpr, parseKiCadSymbolLib } from "./parser/kicad-parser.js";
import type { SExprList } from "./types.js";

// ── Public Interfaces ──

export interface KiCadIndexedSymbol {
  libraryName: string;
  libId: string;
  name: string;
  packageName: string;
  sourceFile: string;
  pinCount: number;
  description?: string | undefined;
  reference?: string | undefined;
  value?: string | undefined;
}

export interface KiCadIndexedFootprint {
  libraryName: string;
  footprintId: string;
  name: string;
  packageName: string;
  sourceFile: string;
  padCount: number;
  smdCount: number;
  throughHoleCount: number;
  description?: string | undefined;
  models3d: string[];
}

export interface KiCadIndexedModel3d {
  name: string;
  relPath: string;
  fullPath: string;
  packageName: string;
  format: "step" | "wrl";
}

export interface InstalledKiCadPackage {
  name: string;
  version: string;
  rootDir: string;
  description?: string | undefined;
  source: "modelscript-package" | "workspace-local" | "kicad-system";
  symbolLibs: Array<{ name: string; filePath: string }>;
  footprintDirs: Array<{ name: string; dirPath: string; modFiles: string[] }>;
  models3d: KiCadIndexedModel3d[];
}

export interface KiCadPackageCatalog {
  packages: InstalledKiCadPackage[];
  symbols: KiCadIndexedSymbol[];
  footprints: KiCadIndexedFootprint[];
  models3d: KiCadIndexedModel3d[];
}

export interface DiscoverKiCadPackagesOptions {
  includeSystemKiCad?: boolean | undefined;
  extraRoots?: string[] | undefined;
  additionalPackagesDirs?: string[] | undefined;
}

export interface ScaffoldKiCadPackageOptions {
  targetDir: string;
  name: string;
  version?: string | undefined;
  description?: string | undefined;
  license?: string | undefined;
  symbols?: Array<{ filename: string; content: string }> | undefined;
  footprints?: Array<{ libraryName: string; filename: string; content: string }> | undefined;
  models3d?: Array<{ relPath: string; content: string }> | undefined;
}

export interface ScaffoldedKiCadPackage {
  packageDir: string;
  manifestPath: string;
  symLibTablePath: string;
  fpLibTablePath: string;
  filesWritten: string[];
}

// ── Internal FS & S-Expr Helpers ──

const IGNORED_DIRS = new Set([".git", "node_modules", ".modelscript", "dist", "build", ".cache"]);

function isDirectory(p: string): boolean {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function isFile(p: string): boolean {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

function safeReadDir(dirPath: string): fs.Dirent[] {
  try {
    return fs.readdirSync(dirPath, { withFileTypes: true });
  } catch {
    return [];
  }
}

function canonicalDirKey(dirPath: string): string {
  const abs = path.resolve(dirPath);
  try {
    return fs.realpathSync(abs);
  } catch {
    return abs;
  }
}

function toPosixPath(p: string): string {
  return p.split(path.sep).join("/");
}

function stripExtensionCaseInsensitive(filename: string, ext: string): string {
  return filename.toLowerCase().endsWith(ext.toLowerCase())
    ? filename.slice(0, filename.length - ext.length)
    : filename;
}

function shortPackageLabel(packageName: string): string {
  const trimmed = packageName.trim();
  const slashIdx = trimmed.lastIndexOf("/");
  if (slashIdx >= 0 && slashIdx + 1 < trimmed.length) {
    return trimmed.slice(slashIdx + 1);
  }
  return trimmed || "kicad-local";
}

function readManifestSafe(dirPath: string): { manifest: ModelScriptManifest | null; hasManifestFile: boolean } {
  const manifestPath = path.join(dirPath, MANIFEST_FILENAME);
  if (!isFile(manifestPath)) {
    return { manifest: null, hasManifestFile: false };
  }
  try {
    const raw = fs.readFileSync(manifestPath, "utf8");
    return { manifest: parseModelScriptYaml(raw, manifestPath), hasManifestFile: true };
  } catch {
    return { manifest: null, hasManifestFile: true };
  }
}

function manifestDeclaresKiCad(manifest: ModelScriptManifest | null): {
  isKiCad: boolean;
  isExplicitNonKiCad: boolean;
} {
  if (!manifest) return { isKiCad: false, isExplicitNonKiCad: false };
  const raw = manifest as unknown as Record<string, unknown>;
  const topLang = typeof raw["language"] === "string" ? raw["language"].trim().toLowerCase() : undefined;
  const langs = Array.isArray(manifest.languages) ? manifest.languages.map((l) => String(l).trim().toLowerCase()) : [];
  const libLang = manifest.library?.language?.trim().toLowerCase();
  const libLangs = Array.isArray(manifest.library?.languages)
    ? manifest.library.languages.map((l) => String(l).trim().toLowerCase())
    : [];

  const declared = [topLang, ...langs, libLang, ...libLangs].filter((x): x is string => Boolean(x));
  if (declared.includes("kicad")) {
    return { isKiCad: true, isExplicitNonKiCad: false };
  }
  if (declared.length > 0) {
    return { isKiCad: false, isExplicitNonKiCad: true };
  }
  return { isKiCad: false, isExplicitNonKiCad: false };
}

interface CollectedAssets {
  symbolLibs: Array<{ name: string; filePath: string }>;
  footprintDirs: Array<{ name: string; dirPath: string; modFiles: string[] }>;
  models3d: KiCadIndexedModel3d[];
  hasLibTables: boolean;
}

function collectPackageAssets(
  rootDir: string,
  packageName: string,
  subPackageRootKeys: ReadonlySet<string>,
): CollectedAssets {
  const symbolLibs: Array<{ name: string; filePath: string }> = [];
  const footprintDirs: Array<{ name: string; dirPath: string; modFiles: string[] }> = [];
  const looseModsByDir = new Map<string, string[]>();
  const models3d: KiCadIndexedModel3d[] = [];
  let hasLibTables = false;

  const rootKey = canonicalDirKey(rootDir);

  const walk = (dirPath: string): void => {
    const entries = safeReadDir(dirPath);
    for (const entry of entries) {
      const fullPath = path.join(dirPath, entry.name);
      if (entry.isDirectory()) {
        if (IGNORED_DIRS.has(entry.name)) continue;
        const key = canonicalDirKey(fullPath);
        if (key !== rootKey && subPackageRootKeys.has(key)) continue;

        if (entry.name.toLowerCase().endsWith(".pretty")) {
          const modFiles: string[] = [];
          for (const child of safeReadDir(fullPath)) {
            if (child.isFile() && child.name.toLowerCase().endsWith(".kicad_mod")) {
              modFiles.push(path.join(fullPath, child.name));
            }
          }
          modFiles.sort((a, b) => a.localeCompare(b));
          footprintDirs.push({
            name: stripExtensionCaseInsensitive(entry.name, ".pretty"),
            dirPath: fullPath,
            modFiles,
          });
          continue;
        }

        walk(fullPath);
        continue;
      }

      if (!entry.isFile()) continue;
      const lower = entry.name.toLowerCase();
      if (lower === "sym-lib-table" || lower === "fp-lib-table") {
        hasLibTables = true;
      } else if (lower.endsWith(".kicad_sym")) {
        symbolLibs.push({
          name: stripExtensionCaseInsensitive(entry.name, ".kicad_sym"),
          filePath: fullPath,
        });
      } else if (lower.endsWith(".kicad_mod")) {
        const list = looseModsByDir.get(dirPath);
        if (list) {
          list.push(fullPath);
        } else {
          looseModsByDir.set(dirPath, [fullPath]);
        }
      } else if (lower.endsWith(".step") || lower.endsWith(".stp") || lower.endsWith(".wrl")) {
        const format: "step" | "wrl" = lower.endsWith(".wrl") ? "wrl" : "step";
        const ext = path.extname(entry.name);
        const name = entry.name.slice(0, entry.name.length - ext.length);
        const relPath = toPosixPath(path.relative(rootDir, fullPath));
        models3d.push({
          name,
          relPath,
          fullPath,
          packageName,
          format,
        });
      }
    }
  };

  walk(rootDir);

  for (const [dirPath, files] of looseModsByDir.entries()) {
    files.sort((a, b) => a.localeCompare(b));
    const dirBase = path.basename(dirPath);
    const libName =
      canonicalDirKey(dirPath) === rootKey || dirBase.toLowerCase() === "footprints"
        ? shortPackageLabel(packageName)
        : dirBase;
    footprintDirs.push({
      name: libName,
      dirPath,
      modFiles: files,
    });
  }

  symbolLibs.sort((a, b) => a.name.localeCompare(b.name) || a.filePath.localeCompare(b.filePath));
  footprintDirs.sort((a, b) => a.name.localeCompare(b.name) || a.dirPath.localeCompare(b.dirPath));
  models3d.sort((a, b) => a.relPath.localeCompare(b.relPath));

  return { symbolLibs, footprintDirs, models3d, hasLibTables };
}

function inspectCandidatePackage(
  rootDir: string,
  source: InstalledKiCadPackage["source"],
  fallbackName: string,
  subPackageRootKeys: ReadonlySet<string>,
): InstalledKiCadPackage | null {
  if (!isDirectory(rootDir)) return null;
  const { manifest } = readManifestSafe(rootDir);
  const { isKiCad, isExplicitNonKiCad } = manifestDeclaresKiCad(manifest);

  const pkgName = manifest?.name ?? fallbackName;
  const pkgVersion = manifest?.version ?? "0.0.0";
  const assets = collectPackageAssets(rootDir, pkgName, subPackageRootKeys);

  const hasKiCadFiles = assets.symbolLibs.length > 0 || assets.footprintDirs.length > 0;
  const hasAnyAssets = hasKiCadFiles || assets.models3d.length > 0;

  if (source === "kicad-system" && !hasAnyAssets) {
    return null;
  }

  // Non-KiCad packages (e.g. pure Modelica/STEP packages) without any KiCad files are skipped
  if (isExplicitNonKiCad && !hasKiCadFiles) {
    return null;
  }

  // Without a KiCad manifest, require concrete KiCad assets (or lib-tables)
  if (!isKiCad && !hasKiCadFiles && !assets.hasLibTables) {
    return null;
  }

  // If manifest declares KiCad, include even if currently empty; otherwise require assets
  if (!isKiCad && !hasAnyAssets) {
    return null;
  }

  const pkg: InstalledKiCadPackage = {
    name: pkgName,
    version: pkgVersion,
    rootDir: path.resolve(rootDir),
    ...(manifest?.description !== undefined ? { description: manifest.description } : {}),
    source,
    symbolLibs: assets.symbolLibs,
    footprintDirs: assets.footprintDirs,
    models3d: assets.models3d,
  };
  return pkg;
}

function collectManifestSubdirs(baseDir: string, maxDepth: number, skipIgnored: boolean): string[] {
  const results: string[] = [];
  const visit = (dirPath: string, depth: number): void => {
    if (depth > maxDepth) return;
    if (isFile(path.join(dirPath, MANIFEST_FILENAME))) {
      results.push(dirPath);
      return;
    }
    for (const entry of safeReadDir(dirPath)) {
      if (!entry.isDirectory()) continue;
      if (skipIgnored && IGNORED_DIRS.has(entry.name)) continue;
      visit(path.join(dirPath, entry.name), depth + 1);
    }
  };
  visit(baseDir, 0);
  return results;
}

function scanPackagesDir(
  packagesDir: string,
  candidates: Array<{ dir: string; source: InstalledKiCadPackage["source"]; fallbackName: string }>,
): void {
  if (!isDirectory(packagesDir)) return;
  for (const entry of safeReadDir(packagesDir)) {
    if (!entry.isDirectory()) continue;
    const entryPath = path.join(packagesDir, entry.name);
    if (entry.name.startsWith("@")) {
      for (const scopedEntry of safeReadDir(entryPath)) {
        if (!scopedEntry.isDirectory()) continue;
        const scopedDir = path.join(entryPath, scopedEntry.name);
        const scopedName = `${entry.name}/${scopedEntry.name}`;
        if (isFile(path.join(scopedDir, MANIFEST_FILENAME))) {
          candidates.push({ dir: scopedDir, source: "modelscript-package", fallbackName: scopedName });
        } else {
          const nested = collectManifestSubdirs(scopedDir, 3, true);
          if (nested.length > 0) {
            for (const sub of nested) {
              candidates.push({
                dir: sub,
                source: "modelscript-package",
                fallbackName: path.basename(sub),
              });
            }
          } else {
            candidates.push({ dir: scopedDir, source: "modelscript-package", fallbackName: scopedName });
          }
        }
      }
      continue;
    }

    if (isFile(path.join(entryPath, MANIFEST_FILENAME))) {
      candidates.push({ dir: entryPath, source: "modelscript-package", fallbackName: entry.name });
    } else {
      const nested = collectManifestSubdirs(entryPath, 3, true);
      if (nested.length > 0) {
        for (const sub of nested) {
          candidates.push({
            dir: sub,
            source: "modelscript-package",
            fallbackName: path.basename(sub),
          });
        }
      } else {
        candidates.push({ dir: entryPath, source: "modelscript-package", fallbackName: entry.name });
      }
    }
  }
}

// ── Core Discovery ──

/**
 * Discovers installed KiCad library packages in a ModelScript workspace
 * (`.modelscript/packages/<pkg>` and `@scope/<pkg>`), workspace-local
 * `modelscript.yaml` subdirectories, `additionalPackagesDirs`, `extraRoots`,
 * and optionally KiCad system installation paths.
 */
export function discoverInstalledKiCadPackages(
  workspaceDir: string,
  options?: DiscoverKiCadPackagesOptions,
): InstalledKiCadPackage[] {
  const candidates: Array<{ dir: string; source: InstalledKiCadPackage["source"]; fallbackName: string }> = [];

  // 1. Standard ModelScript package installation layout: <workspaceDir>/.modelscript/packages/
  const defaultPackagesDir = path.join(workspaceDir, PACKAGES_DIR);
  scanPackagesDir(defaultPackagesDir, candidates);

  // 2. Additional package directories
  for (const pkgDir of options?.additionalPackagesDirs ?? []) {
    scanPackagesDir(pkgDir, candidates);
  }

  // 3. Explicit extra roots (plus any nested modelscript.yaml subdirectories)
  for (const extraRoot of options?.extraRoots ?? []) {
    if (!isDirectory(extraRoot)) continue;
    if (isFile(path.join(extraRoot, MANIFEST_FILENAME))) {
      candidates.push({ dir: extraRoot, source: "workspace-local", fallbackName: path.basename(extraRoot) });
    } else {
      const nested = collectManifestSubdirs(extraRoot, 3, true);
      for (const sub of nested) {
        candidates.push({ dir: sub, source: "workspace-local", fallbackName: path.basename(sub) });
      }
      candidates.push({ dir: extraRoot, source: "workspace-local", fallbackName: path.basename(extraRoot) });
    }
  }

  // 4. Workspace-local subdirectories containing modelscript.yaml (excluding .modelscript, node_modules, etc.)
  if (isDirectory(workspaceDir)) {
    const workspaceManifests = collectManifestSubdirs(workspaceDir, 4, true);
    const wsKey = canonicalDirKey(workspaceDir);
    for (const sub of workspaceManifests) {
      if (canonicalDirKey(sub) === wsKey) continue;
      candidates.push({ dir: sub, source: "workspace-local", fallbackName: path.basename(sub) });
    }
    // Also check workspaceDir itself if it is a KiCad package or holds local KiCad libs outside .modelscript
    candidates.push({
      dir: workspaceDir,
      source: "workspace-local",
      fallbackName: path.basename(path.resolve(workspaceDir)) || "workspace",
    });
  }

  // 5. Optional system KiCad directories
  if (options?.includeSystemKiCad) {
    const systemDirs = ["/usr/share/kicad", "/usr/local/share/kicad"];
    try {
      const home = os.homedir();
      if (home) {
        systemDirs.push(path.join(home, ".local", "share", "kicad"));
      }
    } catch {
      // Ignore os.homedir() errors in restricted environments
    }
    for (const sysDir of systemDirs) {
      if (isDirectory(sysDir)) {
        candidates.push({ dir: sysDir, source: "kicad-system", fallbackName: "kicad-system" });
      }
    }
  }

  // Track all sub-package root keys so parent scans (e.g. workspaceDir or extraRoot) don't swallow child packages
  const allRootKeys = new Set<string>();
  for (const c of candidates) {
    allRootKeys.add(canonicalDirKey(c.dir));
  }

  const seenKeys = new Set<string>();
  const packages: InstalledKiCadPackage[] = [];

  for (const candidate of candidates) {
    const key = canonicalDirKey(candidate.dir);
    if (seenKeys.has(key)) continue;
    const pkg = inspectCandidatePackage(candidate.dir, candidate.source, candidate.fallbackName, allRootKeys);
    if (pkg) {
      seenKeys.add(key);
      packages.push(pkg);
    }
  }

  packages.sort((a, b) => a.name.localeCompare(b.name) || a.rootDir.localeCompare(b.rootDir));
  return packages;
}

// ── Indexing ──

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
  if (!list) return undefined;
  for (const item of list.items) {
    if (item.kind === "list" && item.head === head) return item;
  }
  return undefined;
}

function atomAt(list: SExprList | undefined, idx: number): string | undefined {
  const item = list?.items[idx];
  return item && item.kind === "atom" ? item.value : undefined;
}

interface SymbolPropertyMeta {
  description?: string | undefined;
  reference?: string | undefined;
  value?: string | undefined;
}

function extractSymbolMetadataMap(source: string): Map<string, SymbolPropertyMeta> {
  const metaMap = new Map<string, SymbolPropertyMeta>();
  const { roots } = parseKiCadSExpr(source);
  const root = roots.find((r) => r.head === "kicad_symbol_lib");
  if (!root) return metaMap;

  for (const symNode of childLists(root, "symbol")) {
    const rawId = atomAt(symNode, 0) ?? "";
    if (!rawId) continue;

    let description: string | undefined;
    let kiDescription: string | undefined;
    let reference: string | undefined;
    let value: string | undefined;

    for (const prop of childLists(symNode, "property")) {
      const key = (atomAt(prop, 0) ?? "").trim().toLowerCase();
      const val = atomAt(prop, 1) ?? "";
      if (!val) continue;
      if (key === "description") description = val;
      else if (key === "ki_description") kiDescription = val;
      else if (key === "reference") reference = val;
      else if (key === "value") value = val;
    }

    const finalDesc = description ?? kiDescription;
    metaMap.set(rawId, {
      ...(finalDesc !== undefined ? { description: finalDesc } : {}),
      ...(reference !== undefined ? { reference } : {}),
      ...(value !== undefined ? { value } : {}),
    });
  }

  return metaMap;
}

function extractFootprintDescription(source: string): string | undefined {
  const { roots } = parseKiCadSExpr(source);
  const root = roots.find((r) => r.head === "footprint");
  if (!root) return undefined;
  const descr = atomAt(findList(root, "descr"), 0);
  if (descr) return descr;
  for (const prop of childLists(root, "property")) {
    const key = (atomAt(prop, 0) ?? "").trim().toLowerCase();
    const val = atomAt(prop, 1);
    if ((key === "description" || key === "ki_description") && val) {
      return val;
    }
  }
  return undefined;
}

/**
 * Parses all symbol libraries, footprints, and 3D models in the given packages
 * into a searchable `KiCadPackageCatalog`.
 */
export function indexKiCadPackages(packages: readonly InstalledKiCadPackage[]): KiCadPackageCatalog {
  const symbols: KiCadIndexedSymbol[] = [];
  const footprints: KiCadIndexedFootprint[] = [];
  const models3d: KiCadIndexedModel3d[] = [];
  const seenModels = new Set<string>();

  for (const pkg of packages) {
    for (const model of pkg.models3d) {
      const modelKey = `${pkg.name}::${model.fullPath}`;
      if (!seenModels.has(modelKey)) {
        seenModels.add(modelKey);
        models3d.push(model);
      }
    }

    for (const symLib of pkg.symbolLibs) {
      let source: string;
      try {
        source = fs.readFileSync(symLib.filePath, "utf8");
      } catch {
        continue;
      }

      const parsedLib = parseKiCadSymbolLib(source);
      const propMetaMap = extractSymbolMetadataMap(source);

      for (const [rawId, symDef] of Object.entries(parsedLib.symbols)) {
        const colonIdx = rawId.indexOf(":");
        const name = colonIdx >= 0 ? rawId.slice(colonIdx + 1) : rawId;
        const libId = colonIdx >= 0 ? rawId : `${symLib.name}:${name}`;
        const meta = propMetaMap.get(rawId);

        symbols.push({
          libraryName: symLib.name,
          libId,
          name,
          packageName: pkg.name,
          sourceFile: symLib.filePath,
          pinCount: symDef.pins.length,
          ...(meta?.description !== undefined ? { description: meta.description } : {}),
          ...(meta?.reference !== undefined ? { reference: meta.reference } : {}),
          ...(meta?.value !== undefined ? { value: meta.value } : {}),
        });
      }
    }

    for (const fpDir of pkg.footprintDirs) {
      for (const modFile of fpDir.modFiles) {
        const modPath = path.isAbsolute(modFile) ? modFile : path.join(fpDir.dirPath, modFile);
        let source: string;
        try {
          source = fs.readFileSync(modPath, "utf8");
        } catch {
          continue;
        }

        const parsedFp = parseKiCadFootprint(source);
        if (parsedFp.diagnostics.some((d) => d.code === "K1002")) {
          continue;
        }

        const fp = parsedFp.footprint;
        const fileBaseName = stripExtensionCaseInsensitive(path.basename(modPath), ".kicad_mod");
        const colonIdx = fp.libId.indexOf(":");
        const rawFpName = colonIdx >= 0 ? fp.libId.slice(colonIdx + 1) : fp.libId;
        const name = rawFpName || fileBaseName;
        const footprintId = fp.libId.includes(":") ? fp.libId : `${fpDir.name}:${name}`;

        let smdCount = 0;
        let throughHoleCount = 0;
        for (const pad of fp.pads) {
          if (pad.padType === "smd") smdCount++;
          else if (pad.padType === "thru_hole" || pad.padType === "np_thru_hole") throughHoleCount++;
        }

        const description = extractFootprintDescription(source);

        footprints.push({
          libraryName: fpDir.name,
          footprintId,
          name,
          packageName: pkg.name,
          sourceFile: modPath,
          padCount: fp.pads.length,
          smdCount,
          throughHoleCount,
          ...(description !== undefined ? { description } : {}),
          models3d: (fp.models3d ?? []).map((m) => m.path),
        });
      }
    }
  }

  return {
    packages: [...packages],
    symbols,
    footprints,
    models3d,
  };
}

// ── Search ──

function matchesTokens(tokens: readonly string[], fields: readonly (string | undefined)[]): boolean {
  if (tokens.length === 0) return true;
  const haystack = fields
    .filter((f): f is string => Boolean(f))
    .join(" ")
    .toLowerCase();
  return tokens.every((tok) => haystack.includes(tok));
}

/**
 * Case-insensitive substring/token search across indexed symbols, footprints,
 * and 3D models.
 */
export function searchKiCadPackageCatalog(
  catalog: KiCadPackageCatalog,
  query: string,
  kind: "all" | "symbol" | "footprint" | "model3d" = "all",
): {
  symbols: KiCadIndexedSymbol[];
  footprints: KiCadIndexedFootprint[];
  models3d: KiCadIndexedModel3d[];
} {
  const tokens = query
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter((t) => t.length > 0);

  const includeSymbols = kind === "all" || kind === "symbol";
  const includeFootprints = kind === "all" || kind === "footprint";
  const includeModels = kind === "all" || kind === "model3d";

  const symbols = includeSymbols
    ? catalog.symbols.filter((sym) =>
        matchesTokens(tokens, [
          sym.name,
          sym.libId,
          sym.libraryName,
          sym.packageName,
          sym.description,
          sym.reference,
          sym.value,
        ]),
      )
    : [];

  const footprints = includeFootprints
    ? catalog.footprints.filter((fp) =>
        matchesTokens(tokens, [
          fp.name,
          fp.footprintId,
          fp.libraryName,
          fp.packageName,
          fp.description,
          ...fp.models3d,
        ]),
      )
    : [];

  const models3d = includeModels
    ? catalog.models3d.filter((m) => matchesTokens(tokens, [m.name, m.relPath, m.packageName, m.format]))
    : [];

  return { symbols, footprints, models3d };
}

// ── Lib-Table Generation ──

function escapeSExprString(value: string): string {
  return value
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replace(/\n/g, "\\n")
    .replace(/\r/g, "\\r")
    .replace(/\t/g, "\\t");
}

function formatLibTable(
  rootTag: "sym_lib_table" | "fp_lib_table",
  entries: ReadonlyArray<{ name: string; uri: string; descr: string; options?: string }>,
): string {
  const lines: string[] = [`(${rootTag}`, "  (version 7)"];
  for (const entry of entries) {
    const name = escapeSExprString(entry.name);
    const uri = escapeSExprString(entry.uri);
    const options = escapeSExprString(entry.options ?? "");
    const descr = escapeSExprString(entry.descr);
    lines.push(`  (lib (name "${name}")(type "KiCad")(uri "${uri}")(options "${options}")(descr "${descr}"))`);
  }
  lines.push(")");
  return `${lines.join("\n")}\n`;
}

/**
 * Generates KiCad `sym-lib-table` and `fp-lib-table` S-expressions pointing to
 * all symbol libraries and `.pretty` footprint directories across installed packages.
 */
export function generateLibTablesFromPackages(packages: readonly InstalledKiCadPackage[]): {
  symLibTable: string;
  fpLibTable: string;
} {
  const symEntries: Array<{ name: string; uri: string; descr: string }> = [];
  const fpEntries: Array<{ name: string; uri: string; descr: string }> = [];
  const seenSym = new Set<string>();
  const seenFp = new Set<string>();

  for (const pkg of packages) {
    const descr = pkg.description ? `${pkg.name}: ${pkg.description}` : pkg.name;

    for (const symLib of pkg.symbolLibs) {
      const uri = toPosixPath(symLib.filePath);
      const dedupeKey = `${symLib.name}::${uri}`;
      if (seenSym.has(dedupeKey)) continue;
      seenSym.add(dedupeKey);
      symEntries.push({
        name: symLib.name,
        uri,
        descr,
      });
    }

    for (const fpDir of pkg.footprintDirs) {
      const uri = toPosixPath(fpDir.dirPath);
      const dedupeKey = `${fpDir.name}::${uri}`;
      if (seenFp.has(dedupeKey)) continue;
      seenFp.add(dedupeKey);
      fpEntries.push({
        name: fpDir.name,
        uri,
        descr,
      });
    }
  }

  return {
    symLibTable: formatLibTable("sym_lib_table", symEntries),
    fpLibTable: formatLibTable("fp_lib_table", fpEntries),
  };
}

// ── Package Scaffolding ──

function resolveSafeSubpath(baseDir: string, relPath: string): string {
  const normalized = relPath.replace(/\\/g, "/").replace(/^\/+/, "");
  const resolved = path.resolve(baseDir, normalized);
  const rel = path.relative(baseDir, resolved);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new Error(`Invalid relative path '${relPath}': escapes target directory '${baseDir}'.`);
  }
  return resolved;
}

/**
 * Scaffolds a publishable ModelScript KiCad library package containing
 * `modelscript.yaml` (`language: kicad`, `domains: [electronics]`),
 * `symbols/`, `footprints/<lib>.pretty/`, `models3d/`, `sym-lib-table`,
 * and `fp-lib-table`.
 */
export function scaffoldKiCadLibraryPackage(options: ScaffoldKiCadPackageOptions): ScaffoldedKiCadPackage {
  const packageDir = path.resolve(options.targetDir);
  const symbolsDir = path.join(packageDir, "symbols");
  const footprintsDir = path.join(packageDir, "footprints");
  const models3dDir = path.join(packageDir, "models3d");

  fs.mkdirSync(symbolsDir, { recursive: true });
  fs.mkdirSync(footprintsDir, { recursive: true });
  fs.mkdirSync(models3dDir, { recursive: true });

  const filesWritten: string[] = [];

  const manifestObj = {
    name: options.name,
    version: options.version ?? "0.1.0",
    ...(options.description !== undefined ? { description: options.description } : {}),
    ...(options.license !== undefined ? { license: options.license } : {}),
    language: "kicad",
    languages: ["kicad"],
    domains: ["electronics"],
  } as ModelScriptManifest & { language: string; domains: string[] };

  const manifestPath = path.join(packageDir, MANIFEST_FILENAME);
  fs.writeFileSync(manifestPath, stringifyModelScriptYaml(manifestObj), "utf8");
  filesWritten.push(manifestPath);

  const descr = options.description ? `${options.name}: ${options.description}` : options.name;

  const symEntries: Array<{ name: string; uri: string; descr: string }> = [];
  const seenSymLibs = new Set<string>();
  for (const sym of options.symbols ?? []) {
    const rawName = path.basename(sym.filename);
    const fileName = rawName.toLowerCase().endsWith(".kicad_sym") ? rawName : `${rawName}.kicad_sym`;
    const destPath = resolveSafeSubpath(symbolsDir, fileName);
    fs.writeFileSync(destPath, sym.content, "utf8");
    filesWritten.push(destPath);

    const libName = stripExtensionCaseInsensitive(fileName, ".kicad_sym");
    if (!seenSymLibs.has(libName)) {
      seenSymLibs.add(libName);
      symEntries.push({
        name: libName,
        uri: `\${KIPRJMOD}/symbols/${fileName}`,
        descr,
      });
    }
  }

  const fpEntries: Array<{ name: string; uri: string; descr: string }> = [];
  const seenFpLibs = new Set<string>();
  for (const fp of options.footprints ?? []) {
    const rawLib = path.basename(fp.libraryName);
    const libName = stripExtensionCaseInsensitive(rawLib, ".pretty");
    const prettyFolder = `${libName}.pretty`;
    const prettyDir = resolveSafeSubpath(footprintsDir, prettyFolder);
    fs.mkdirSync(prettyDir, { recursive: true });

    const rawModName = path.basename(fp.filename);
    const modFileName = rawModName.toLowerCase().endsWith(".kicad_mod") ? rawModName : `${rawModName}.kicad_mod`;
    const destPath = resolveSafeSubpath(prettyDir, modFileName);
    fs.writeFileSync(destPath, fp.content, "utf8");
    filesWritten.push(destPath);

    if (!seenFpLibs.has(libName)) {
      seenFpLibs.add(libName);
      fpEntries.push({
        name: libName,
        uri: `\${KIPRJMOD}/footprints/${prettyFolder}`,
        descr,
      });
    }
  }

  for (const model of options.models3d ?? []) {
    const cleanedRel = model.relPath.replace(/\\/g, "/").replace(/^models3d\//i, "");
    const destPath = resolveSafeSubpath(models3dDir, cleanedRel);
    fs.mkdirSync(path.dirname(destPath), { recursive: true });
    fs.writeFileSync(destPath, model.content, "utf8");
    filesWritten.push(destPath);
  }

  const symLibTablePath = path.join(packageDir, "sym-lib-table");
  fs.writeFileSync(symLibTablePath, formatLibTable("sym_lib_table", symEntries), "utf8");
  filesWritten.push(symLibTablePath);

  const fpLibTablePath = path.join(packageDir, "fp-lib-table");
  fs.writeFileSync(fpLibTablePath, formatLibTable("fp_lib_table", fpEntries), "utf8");
  filesWritten.push(fpLibTablePath);

  return {
    packageDir,
    manifestPath,
    symLibTablePath,
    fpLibTablePath,
    filesWritten,
  };
}
