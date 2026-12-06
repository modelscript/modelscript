// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @module context
 *
 * Polyglot Modelica compiler context (`Context`) and library loader (`ModelicaLibrary`).
 *
 * Manages file system access, native WebAssembly GLR parsing (`Tree` cache),
 * multi-file `WorkspaceIndex` registration, Salsa `QueryEngine` memoization,
 * arena-native DAE flattening (`flattenArena` / `ModelicaFlattener`), and `.po`
 * internationalization translations.
 */

import type { TaxonomyIndex } from "@modelscript/dsl";
import type { FileSystem, Parser, SyntaxNode, Tree } from "@modelscript/dsl/utils";
import {
  computeEditRanges,
  isIdentChar,
  isTypeLikeSymbol,
  MODELSCRIPT_CAS_PACKAGE,
  printArenaDAE,
  UnifiedWorkspace,
  type CSTTree,
  type DAEBuilder,
  type EditRange,
  type HomotopyMode,
  type LanguageDefinitionLike,
  type LanguageWorkspaceIndex,
  type QueryCacheStore,
  type QueryDB,
  type QueryEngine,
  type SymbolEntry,
  type SymbolId,
  type SymbolIndex,
  type WorkspaceCstNode,
  type WorkspaceParser,
} from "@modelscript/runtime";
import { MODELSCRIPT_GEOMETRY_PACKAGE } from "./extensions/geometry.js";
import { ModelicaPoParser, ModelicaTranslation } from "./extensions/po.js";
import { MODELSCRIPT_STUDIES_PACKAGE } from "./extensions/studies.js";
import { createModelicaQueryEngine, createModelicaWorkspaceIndex, injectPredefinedTypes } from "./factory.js";
import { ModelicaFlattener, type FlattenOptions } from "./flattener.js";
import {
  verifyModelicaFormal,
  type FormalVerificationOptions,
  type FormalVerificationResult,
} from "./formal/formal-verifier.js";
import { extractFirstClassFromCstNode, extractWithinFromSource } from "./workspace-hooks.js";

/** Preconditioner strategy used by the nonlinear initialization solver. */
export type PreconditionerMode = "none" | "branch-and-bound";

/**
 * Configuration options for nonlinear DAE initialization and homotopy continuation.
 */
export interface InitSolverConfig {
  /** Preconditioner mode for bounding nonlinear initialization systems. */
  preconditioner?: PreconditionerMode | undefined;
  /** Homotopy continuation strategy (`"actual"`, `"linear"`, `"homotopy"`, etc.). */
  homotopyMode?: HomotopyMode | undefined;
  /** Whether to construct convex McCormick relaxations during initialization. */
  mccormickRelaxation?: boolean | undefined;
  /** Maximum number of continuation steps along the homotopy path ($\lambda \in [0, 1]$). */
  maxHomotopySteps?: number | undefined;
}

/**
 * High-level compiler and code-generation options for Modelica flattening and export.
 */
export interface ModelicaCompilerOptions {
  /** Whether to scalarize array variables/equations (`"scalarize"`) or preserve array loops (`"preserve"`). */
  arrayMode?: "scalarize" | "preserve" | undefined;
  /** Whether to inline user-defined Modelica functions (`"inline"`) or preserve call sites (`"preserve"`). */
  functionInlining?: "inline" | "preserve" | undefined;
  /** Target Functional Mock-up Interface (FMI) specification version for FMU export. */
  fmiVersion?: "2.0" | "3.0" | undefined;
  /** Initialization and nonlinear solver configuration. */
  solver?: InitSolverConfig | undefined;
  /** Whether to algebraically canonicalize equations after flattening. */
  canonicalizeEquations?: boolean | undefined;
  /**
   * Batch mode: disables Salsa memoization and triggers manual GC between
   * compilation phases (parse → index → flatten).
   *
   * This should be enabled implicitly by one-shot execution environments
   * (like the CLI or CI pipelines) to stay within V8 heap limits. It should
   * NOT be used by long-lived processes (LSP, Web IDE) which rely on the cache.
   *
   * Requires Node.js to be started with `--expose-gc` for GC to take effect.
   */
  batch?: boolean | undefined;
}

export type { HomotopyMode };

/**
 * Hydrated descriptor representing a resolved Modelica class or symbol element in `Context`.
 */
export interface ModelicaClassHandle {
  id: SymbolId;
  db: QueryDB;
  entry: SymbolEntry;
  name: string;
  kind: string;
  classKind: string;
  compositeName: string;
  description: string | null;
  isClassInstance: boolean;
  resolveSimpleName?:
    ((name: string, includeProtected?: boolean, includeImports?: boolean) => ModelicaElement | null) | undefined;
}

/** Dynamic handle representing a resolved class or library element in `Context`. */
export type ModelicaElement = ModelicaClassHandle | ModelicaLibrary;

interface WasmParserFacade {
  resetParser?: (() => void) | undefined;
  exports?:
    | {
        resetParser?: (() => void) | undefined;
        lsp_setConfigEnableMultiFile?: ((enable: boolean) => void) | undefined;
        configEnableMultiFile?: { value: number } | undefined;
      }
    | undefined;
}

interface ExtendedWasmParser {
  reset?: (() => void) | undefined;
  languageBinding?: WasmParserFacade | undefined;
  getLanguage?: (() => WasmParserFacade | undefined) | undefined;
}

interface ExtendedWasmTree extends Tree {
  sourceCode?: string | undefined;
  _rangeNodeCache?: Map<number, SyntaxNode | null> | undefined;
}

interface DaeBodyCacheEntry {
  builder: DAEBuilder;
  revision: number;
  depRevisions: Map<string, number>;
}

interface ExtendedWorkspaceIndex {
  documents?: Map<string, { tree?: unknown }> | undefined;
  getFileStructuralRevision?: ((resUri: string) => number) | undefined;
  getDirtyDelta?: ((resUri: string) => number | undefined) | undefined;
}

function readSymbolMetaString(metadata: unknown, key: string): string | undefined {
  if (metadata && typeof metadata === "object") {
    const val = (metadata as Record<string, unknown>)[key];
    if (typeof val === "string") return val;
  }
  return undefined;
}

/**
 * Represents a loaded Modelica package/library directory or single-file `.mo` library
 * registered within a {@link Context}.
 */
export class ModelicaLibrary {
  /** Top-level Modelica package name inferred from `package.mo` or the file basename. */
  name: string;

  /**
   * Creates a new `ModelicaLibrary` descriptor and resolves its package name from disk.
   *
   * @param context - Owning compiler {@link Context}.
   * @param path - File system path to the library directory or `.mo` file.
   */
  constructor(
    public context: Context,
    public path: string,
  ) {
    const normalizedPath = path.replaceAll("\\", "/");
    const lastSlash = normalizedPath.lastIndexOf("/");
    const baseName = lastSlash >= 0 ? normalizedPath.slice(lastSlash + 1) : normalizedPath;
    const strippedName = baseName.endsWith(".mo") ? baseName.slice(0, -3) : baseName;
    this.name = strippedName || "Untitled";

    const stat = context.fs.stat(path);
    if (stat?.isDirectory()) {
      const pkgPath = context.fs.join(path, "package.mo");
      if (context.fs.stat(pkgPath)?.isFile()) {
        const text = context.fs.read(pkgPath);
        const parser =
          (
            Context as unknown as {
              _parsers?: Map<
                string,
                { parse: (s: string) => { rootNode?: Parameters<typeof extractFirstClassFromCstNode>[0] } | null }
              >;
            }
          )._parsers?.get(".mo") ??
          (UnifiedWorkspace.getGlobalParser(".mo") as
            | { parse: (s: string) => { rootNode?: Parameters<typeof extractFirstClassFromCstNode>[0] } | null }
            | undefined);
        if (parser && typeof parser.parse === "function") {
          const pkgTree = parser.parse(text);
          const pkgCls = extractFirstClassFromCstNode(pkgTree?.rootNode, new Set(["package"]));
          if (pkgCls?.name) {
            this.name = pkgCls.name;
          }
        }
      }
    }
  }
}

export { computeEditRanges, isIdentChar, type EditRange };

/**
 * Initialization options when constructing a {@link Context}.
 */
export interface ContextOptions {
  /**
   * Whether to automatically load the built-in ModelScript standard library packages
   * (`ModelScript.CAS`, `ModelScript.Studies`, `ModelScript.Geometry`). Defaults to `true`.
   */
  loadStdlib?: boolean | undefined;
}

/**
 * The polyglot compiler context managing file system resources and loaded Modelica code.
 *
 * NOTE: Context no longer extends Scope. It was historically the root scope with
 * no parent, but it doesn't participate in name resolution chains. Instead, it
 * owns a QueryEngine (Salsa-style incremental computation) and a WorkspaceIndex
 * (arena-backed symbol storage). Name resolution is handled by the QueryDB.
 */
export class Context {
  /** Hydrated top-level class descriptors registered in this context. */
  #classes: ModelicaClassHandle[] = [];
  /** Bounded LRU cache of flattened body-phase DAE snapshots for incremental patching. */
  _daeBodyCache?: Map<string, DaeBodyCacheEntry> | undefined;
  /** Virtual or physical file system adapter used to read source files and libraries. */
  #fs: FileSystem;
  /** List of Modelica libraries registered via {@link addLibrary}. */
  #libraries: ModelicaLibrary[] = [];
  /** Loaded `.po` translation tables keyed by locale identifier (e.g., `"de"`). */
  #translations = new Map<string, ModelicaTranslation>();
  /** Currently active translation language code, or `null` if translation is disabled. */
  #language: string | null = null;
  /** Multi-file symbol index managing lazy file registration and incremental re-indexing. */
  #workspaceIndex: LanguageWorkspaceIndex;
  /** Salsa incremental query engine wrapping the unified symbol index. */
  #queryEngine: QueryEngine;
  /** Parsed linear-memory CST trees keyed by document URI / resource path. */
  #trees = new Map<string, Tree>();
  /** Raw source text cache keyed by document URI for computing incremental edit ranges. */
  #fileTexts = new Map<string, string>();
  /** Byte-length delta of the most recent edit per document URI for fast DAE patching. */
  #fileDeltas = new Map<string, number>();
  /** Optional polyglot UnifiedWorkspace hosting registered foreign DSL language definitions and documents. */
  #foreignWorkspace: UnifiedWorkspace | null = null;

  /**
   * Caches a parsed CST tree with LRU eviction to prevent unbounded memory growth.
   */
  #cacheTree(uri: string, tree: Tree): void {
    if (this.#trees.size >= 2000) {
      const oldestKey = this.#trees.keys().next().value;
      if (oldestKey !== undefined) this.#trees.delete(oldestKey);
    }
    this.#trees.set(uri, tree);
  }

  /**
   * Caches raw source text with LRU eviction to prevent unbounded memory growth.
   */
  #cacheFileText(uri: string, text: string): void {
    if (this.#fileTexts.size >= 2000) {
      const oldestKey = this.#fileTexts.keys().next().value;
      if (oldestKey !== undefined) this.#fileTexts.delete(oldestKey);
    }
    this.#fileTexts.set(uri, text);
  }

  /**
   * Prunes cached CST trees and raw file texts to bound heap consumption.
   */
  pruneCaches(): void {
    this.#fileTexts.clear();
    for (const tree of this.#trees.values()) {
      const rangeCache = (tree as ExtendedWasmTree)._rangeNodeCache;
      if (rangeCache) {
        rangeCache.clear();
      }
    }
    this.#trees.clear();
    for (const parser of Context._parsers.values()) {
      const extParser = parser as unknown as ExtendedWasmParser;
      if (typeof extParser?.reset === "function") {
        extParser.reset();
      } else {
        const facade = extParser?.languageBinding ?? extParser?.getLanguage?.();
        if (typeof facade?.resetParser === "function") {
          facade.resetParser();
        } else if (typeof facade?.exports?.resetParser === "function") {
          facade.exports.resetParser();
        }
      }
    }
  }

  /** Explicit override for `MODELICAPATH`, or `null` to fall back to `process.env.MODELICAPATH`. */
  #modelicaPath: string | null = null;

  /**
   * Colon- or semicolon-separated search path for Modelica libraries (`MODELICAPATH`).
   * Falls back to `process.env.MODELICAPATH` when not explicitly overridden.
   */
  get modelicaPath(): string {
    return this.#modelicaPath ?? (typeof process !== "undefined" ? process.env["MODELICAPATH"] || "" : "");
  }

  set modelicaPath(value: string | null) {
    this.#modelicaPath = value;
  }

  /**
   * Discover `.modelscript/packages` directories by walking up from `startDir` (or `process.cwd()`).
   */
  #discoverLocalWorkspacePackagesDirs(startDir?: string): string[] {
    const baseDir =
      startDir ?? (typeof process !== "undefined" && typeof process.cwd === "function" ? process.cwd() : "");
    if (!baseDir) return [];

    const dirs: string[] = [];
    let current = this.#fs.resolve(baseDir);
    for (let depth = 0; depth < 32; depth++) {
      try {
        const candidate = this.#fs.join(current, ".modelscript", "packages");
        if (this.#fs.stat(candidate)?.isDirectory()) {
          dirs.push(candidate);
        }
      } catch {
        /* ignore */
      }
      const parent = this.#fs.resolve(current, "..");
      if (!parent || parent === current) break;
      current = parent;
    }
    return dirs;
  }

  /**
   * Search a directory for a direct or scoped (`@scope/<pkg>`) Modelica package matching `packageName`.
   */
  #findPackageInDirectory(searchDir: string, packageName: string): string | null {
    const pkgDir = this.#fs.join(searchDir, packageName);
    const pkgMo = this.#fs.join(pkgDir, "package.mo");
    try {
      if (this.#fs.stat(pkgMo)?.isFile()) {
        return pkgDir;
      }
    } catch {
      /* ignore */
    }

    const singleMo = this.#fs.join(searchDir, `${packageName}.mo`);
    try {
      if (this.#fs.stat(singleMo)?.isFile()) {
        return singleMo;
      }
    } catch {
      /* ignore */
    }

    const targetLower = packageName.toLowerCase();
    try {
      for (const scopeEntry of this.#fs.readdir(searchDir)) {
        if (!scopeEntry.isDirectory() || !scopeEntry.name.startsWith("@")) continue;
        const scopeDir = this.#fs.join(searchDir, scopeEntry.name);
        for (const pkgEntry of this.#fs.readdir(scopeDir)) {
          if (!pkgEntry.isDirectory()) continue;
          const scopedPkgDir = this.#fs.join(scopeDir, pkgEntry.name);
          const scopedPkgMo = this.#fs.join(scopedPkgDir, "package.mo");
          const scopedSingleMo = this.#fs.join(scopedPkgDir, `${packageName}.mo`);

          if (pkgEntry.name.toLowerCase() === targetLower) {
            if (this.#fs.stat(scopedPkgMo)?.isFile()) return scopedPkgDir;
            if (this.#fs.stat(scopedSingleMo)?.isFile()) return scopedSingleMo;
          }
          if (this.#fs.stat(scopedSingleMo)?.isFile()) {
            return scopedSingleMo;
          }
          if (this.#fs.stat(scopedPkgMo)?.isFile()) {
            try {
              const header = this.#fs.read(scopedPkgMo).slice(0, 4096);
              const match =
                /(?:^|\n)\s*(?:within\s+[^;]+;\s*)?(?:partial\s+)?(?:package|model|class|block|connector|record|function|type)\s+([A-Za-z_]\w*)\b/.exec(
                  header,
                );
              if (match?.[1] === packageName) {
                return scopedPkgDir;
              }
            } catch {
              /* ignore unreadable package.mo */
            }
          }
        }
      }
    } catch {
      /* ignore unreadable directory */
    }

    return null;
  }

  /**
   * Search configured MODELICAPATH directories and workspace `.modelscript/packages/`
   * directories (including `@scope/<name>` layouts) for a package or file.
   *
   * @param packageName - Name of the package to search for.
   * @returns Path to the directory or file if found, otherwise null.
   */
  findInModelicaPath(packageName: string, options?: { workspaceDir?: string | undefined }): string | null {
    const mp = this.modelicaPath;
    const searchDirs: string[] = [];
    const seenDirs = new Set<string>();
    const addSearchDir = (dir: string) => {
      if (dir && !seenDirs.has(dir)) {
        seenDirs.add(dir);
        searchDirs.push(dir);
      }
    };

    if (mp) {
      let segStart = 0;
      for (let i = 0; i <= mp.length; i++) {
        const ch = i < mp.length ? mp[i] : ";";
        if (ch === ":" || ch === ";") {
          addSearchDir(mp.slice(segStart, i).trim());
          segStart = i + 1;
        }
      }
    }

    for (const localPkgDir of this.#discoverLocalWorkspacePackagesDirs(options?.workspaceDir)) {
      addSearchDir(localPkgDir);
    }

    for (const searchDir of searchDirs) {
      const found = this.#findPackageInDirectory(searchDir, packageName);
      if (found) return found;
    }
    return null;
  }

  /**
   * Automatically locate and load a package from MODELICAPATH or `.modelscript/packages/` if found.
   */
  async loadFromModelicaPath(
    packageName: string,
    options?: { skipIndex?: boolean | undefined; workspaceDir?: string | undefined },
  ): Promise<ModelicaLibrary | null> {
    const found = this.findInModelicaPath(packageName, { workspaceDir: options?.workspaceDir });
    if (!found) return null;
    return this.addLibrary(found, options);
  }

  /**
   * Auto-load Modelica packages installed under the nearest `.modelscript/packages/` directory.
   */
  async loadWorkspacePackages(options?: {
    skipIndex?: boolean | undefined;
    workspaceDir?: string | undefined;
  }): Promise<ModelicaLibrary[]> {
    const pkgDirs = this.#discoverLocalWorkspacePackagesDirs(options?.workspaceDir);
    if (pkgDirs.length === 0) return [];

    const loadedPaths = new Set(this.#libraries.map((lib) => this.#fs.resolve(lib.path)));
    const loaded: ModelicaLibrary[] = [];
    const loadCandidateDir = async (dirPath: string): Promise<void> => {
      const resolved = this.#fs.resolve(dirPath);
      if (loadedPaths.has(resolved)) return;
      const pkgMo = this.#fs.join(dirPath, "package.mo");
      try {
        if (this.#fs.stat(pkgMo)?.isFile()) {
          loadedPaths.add(resolved);
          const lib = await this.addLibrary(dirPath, options);
          if (lib) loaded.push(lib);
        }
      } catch {
        /* ignore */
      }
    };

    const nearestPkgRoot = pkgDirs[0]!;
    try {
      for (const entry of this.#fs.readdir(nearestPkgRoot)) {
        if (!entry.isDirectory()) {
          if (entry.isFile() && entry.name.endsWith(".mo")) {
            const filePath = this.#fs.join(nearestPkgRoot, entry.name);
            const resolved = this.#fs.resolve(filePath);
            if (!loadedPaths.has(resolved)) {
              loadedPaths.add(resolved);
              const lib = await this.addLibrary(filePath, options);
              if (lib) loaded.push(lib);
            }
          }
          continue;
        }
        const entryPath = this.#fs.join(nearestPkgRoot, entry.name);
        if (entry.name.startsWith("@")) {
          try {
            for (const sub of this.#fs.readdir(entryPath)) {
              if (sub.isDirectory()) {
                await loadCandidateDir(this.#fs.join(entryPath, sub.name));
              }
            }
          } catch {
            /* ignore */
          }
        } else {
          await loadCandidateDir(entryPath);
        }
      }
    } catch {
      /* ignore */
    }
    return loaded;
  }

  /** Multi-file workspace symbol index owned by this context. */
  get workspaceIndex(): LanguageWorkspaceIndex {
    return this.#workspaceIndex;
  }

  /** Replaces the active {@link LanguageWorkspaceIndex} instance. */
  setWorkspaceIndex(index: LanguageWorkspaceIndex): void {
    this.#workspaceIndex = index;
  }

  /** Salsa incremental {@link QueryEngine} owned by this context. */
  get queryEngine(): QueryEngine {
    return this.#queryEngine;
  }

  /** Ontological / class-hierarchy taxonomy attached to the active query engine, if any. */
  get taxonomy(): TaxonomyIndex | undefined {
    return this.#queryEngine?.taxonomy;
  }

  /**
   * Checks whether `childName` is a subtype of `parentName` via the fast taxonomy cache
   * or the Salsa `isSubtype` query.
   */
  isSubtype(childName: string, parentName: string): boolean {
    if (childName === parentName) return true;
    const tax = this.#queryEngine?.taxonomy;
    if (tax?.has?.(childName) && tax?.has?.(parentName)) {
      if (tax.isSubtype(childName, parentName)) return true;
    }
    const db = this.#queryEngine?.toQueryDB();
    if (!db) return false;
    const childSym = db.byName(childName)?.[0];
    if (!childSym) return false;
    return db.query<(target: string | number) => boolean>("isSubtype", childSym.id)?.(parentName) ?? false;
  }

  /** Replaces the active Salsa {@link QueryEngine}. */
  setQueryEngine(engine: QueryEngine): void {
    this.#queryEngine = engine;
  }

  /**
   * Injects a pre-built unified `SymbolIndex` (e.g., deserialized from cache),
   * wires up on-demand CST node/text recovery, and hydrates top-level class descriptors.
   */
  setSymbolIndex(index: SymbolIndex): void {
    injectPredefinedTypes(index);
    const missingResources = new Set<string>();
    const contextTree: CSTTree = {
      getText: (startOffset: number, endOffset: number, entry?: SymbolEntry) => {
        if (!entry || !entry.resourceId || (startOffset === 0 && endOffset === 0)) return null;
        let text = this.#fileTexts.get(entry.resourceId);
        if (text === undefined) {
          const existingTree = this.#trees.get(entry.resourceId);
          if (existingTree) {
            const src = (existingTree as ExtendedWasmTree).sourceCode;
            if (src !== undefined) {
              text = src;
              this.#cacheFileText(entry.resourceId, text);
            } else {
              const offset = existingTree.rootNode.startIndex;
              return existingTree.rootNode.text.substring(startOffset - offset, endOffset - offset);
            }
          }
        }
        if (text === undefined) {
          if (missingResources.has(entry.resourceId)) return null;
          try {
            text = this.#fs.read(entry.resourceId);
            this.#cacheFileText(entry.resourceId, text);
          } catch {
            missingResources.add(entry.resourceId);
            return null;
          }
        }
        return text.substring(startOffset, endOffset);
      },
      getNode: (startOffset: number, endOffset: number, entry?: SymbolEntry) => {
        if (entry && entry.id < 0) return null;
        if (startOffset === 0 && endOffset === 0) return null;
        let tree = entry?.resourceId ? this.#trees.get(entry.resourceId) : undefined;
        if (!tree && entry?.resourceId) {
          if (missingResources.has(entry.resourceId)) return null;
          try {
            let text = this.#fileTexts.get(entry.resourceId);
            if (text === undefined) {
              text = this.#fs.read(entry.resourceId);
              this.#cacheFileText(entry.resourceId, text);
            }
            tree = this.parse(".mo", text);
            this.#cacheTree(entry.resourceId, tree);
          } catch {
            missingResources.add(entry.resourceId);
            return null;
          }
        }
        if (!tree && !entry?.resourceId) {
          for (const [resId, t] of this.#trees.entries()) {
            if (resId.includes("modelscript-cas") || resId.includes("modelscript-studies")) continue;
            if (t.rootNode && t.rootNode.startIndex <= startOffset && t.rootNode.endIndex >= endOffset) {
              tree = t;
              break;
            }
          }
        }
        if (!tree) return null;
        const extTree = tree as ExtendedWasmTree;
        let rangeCache = extTree._rangeNodeCache;
        if (!rangeCache) {
          rangeCache = new Map<number, SyntaxNode | null>();
          extTree._rangeNodeCache = rangeCache;
        } else if (rangeCache.size > 200) {
          rangeCache.clear();
        }
        const endIdx = Math.max(startOffset, endOffset);
        const rangeKey = startOffset * 0x4000000 + endIdx;
        const cachedNode = rangeCache.get(rangeKey);
        if (cachedNode !== undefined) return cachedNode;
        let node = tree.rootNode.descendantForIndex(startOffset, endIdx);
        if (node && node.endIndex > endIdx && startOffset < endIdx) {
          const srcText = (entry?.resourceId ? this.#fileTexts.get(entry.resourceId) : undefined) ?? extTree.sourceCode;
          if (srcText) {
            let adjStart = startOffset;
            while (adjStart < endIdx) {
              while (adjStart < endIdx && srcText.charCodeAt(adjStart) <= 32) adjStart++;
              if (adjStart + 1 < endIdx && srcText.charCodeAt(adjStart) === 47) {
                const nextCh = srcText.charCodeAt(adjStart + 1);
                if (nextCh === 47) {
                  adjStart += 2;
                  while (adjStart < endIdx && srcText.charCodeAt(adjStart) !== 10) adjStart++;
                  continue;
                }
                if (nextCh === 42) {
                  adjStart += 2;
                  while (
                    adjStart + 1 < endIdx &&
                    !(srcText.charCodeAt(adjStart) === 42 && srcText.charCodeAt(adjStart + 1) === 47)
                  ) {
                    adjStart++;
                  }
                  if (adjStart + 1 < endIdx) adjStart += 2;
                  continue;
                }
              }
              break;
            }
            if (adjStart > startOffset && adjStart < endIdx) {
              node = tree.rootNode.descendantForIndex(adjStart, endIdx) ?? node;
            }
          }
        }
        rangeCache.set(rangeKey, node);
        return node;
      },
    };
    if (typeof this.#workspaceIndex.setUnifiedIndex === "function") {
      this.#workspaceIndex.setUnifiedIndex(index);
    } else {
      (this.#workspaceIndex as unknown as { unifiedIndex?: unknown }).unifiedIndex = index;
    }
    this.#queryEngine = createModelicaQueryEngine(index, contextTree);

    // Hydrate root classes
    const db = this.#queryEngine.toQueryDB();
    for (const id of index.symbols.keys()) {
      const entry = index.symbols.get(id);
      if (entry && (entry.parentId === null || entry.parentId === id) && entry.kind === "Class") {
        if (!this.#classes.some((c) => c.id === id)) {
          this.#classes.push({
            id,
            db,
            entry,
            name: entry.name ?? "",
            kind: entry.kind ?? "Class",
            classKind:
              readSymbolMetaString(entry.metadata, "classKind") ??
              readSymbolMetaString(entry.metadata, "classPrefixes") ??
              "class",
            compositeName: entry.name ?? "",
            description: readSymbolMetaString(entry.metadata, "description") ?? null,
            isClassInstance: true,
          });
        }
      }
    }
  }

  /**
   * Retrieves the parsed CST {@link Tree} for `uri`, parsing it from disk on demand if not yet cached.
   */
  getTree(uri: string): Tree | undefined {
    let tree = this.#trees.get(uri);
    if (!tree) {
      try {
        const text = this.#fs.read(uri);
        tree = this.parse(".mo", text);
        this.#cacheTree(uri, tree);
      } catch {
        // ignore
      }
    }
    return tree;
  }

  /**
   * Slices the raw source text of `resourceId` between `startOffset` and `endOffset`.
   */
  getTreeText(resourceId: string | undefined, startOffset: number, endOffset: number): string | null {
    if (!resourceId) return null;
    const tree = this.#trees.get(resourceId);
    if (!tree) return null;
    const src = (tree as ExtendedWasmTree).sourceCode;
    if (src) return src.substring(startOffset, endOffset);
    const offset = tree.rootNode.startIndex;
    return tree.rootNode.text.substring(startOffset - offset, endOffset - offset);
  }

  /**
   * Recovers the smallest CST node spanning `[startOffset, endOffset)` in `resourceId`.
   */
  getTreeNode(resourceId: string | undefined, startOffset: number, endOffset: number): SyntaxNode | null {
    if (!resourceId) return null;
    const tree = this.#trees.get(resourceId);
    if (!tree) return null;
    return tree.rootNode.descendantForIndex(startOffset, Math.max(startOffset, endOffset));
  }

  /** Registry of file-extension-to-WASM-parser mappings shared across `Context` instances. */
  static _parsers = new Map<string, Parser>();

  /**
   * Initializes a new compiler Context.
   *
   * @param fs - The FileSystem implementation to use for reading files and checking paths.
   * @param cacheStore - Optional external store for memoizing queries
   * @param maxMemos - Optional max number of memos to keep in memory
   * @param options - Compiler context options (e.g. loadStdlib)
   */
  constructor(fs: FileSystem, cacheStore?: QueryCacheStore, maxMemos?: number, options?: ContextOptions) {
    const workspaceIndex = createModelicaWorkspaceIndex();

    // Provide a CSTTree that looks up trees by resourceId cached in Context,
    // with on-demand parsing fallback if the tree has not been loaded yet.
    const missingResources = new Set<string>();
    const contextTree: CSTTree = {
      getText: (startOffset: number, endOffset: number, entry?: SymbolEntry) => {
        if (!entry || !entry.resourceId || (startOffset === 0 && endOffset === 0)) return null;
        let text = this.#fileTexts.get(entry.resourceId);
        if (text === undefined) {
          const existingTree = this.#trees.get(entry.resourceId);
          if (existingTree) {
            const src = (existingTree as ExtendedWasmTree).sourceCode;
            if (src !== undefined) {
              text = src;
              this.#cacheFileText(entry.resourceId, text);
            } else {
              const offset = existingTree.rootNode.startIndex;
              return existingTree.rootNode.text.substring(startOffset - offset, endOffset - offset);
            }
          }
        }
        if (text === undefined) {
          if (missingResources.has(entry.resourceId)) return null;
          try {
            text = this.#fs.read(entry.resourceId);
            this.#cacheFileText(entry.resourceId, text);
          } catch {
            missingResources.add(entry.resourceId);
            return null;
          }
        }
        return text.substring(startOffset, endOffset);
      },
      getNode: (startOffset: number, endOffset: number, entry?: SymbolEntry) => {
        if (!entry || !entry.resourceId || entry.id < 0 || (startOffset === 0 && endOffset === 0)) return null;
        let tree = this.#trees.get(entry.resourceId);
        if (!tree && entry?.resourceId) {
          if (missingResources.has(entry.resourceId)) return null;
          try {
            let text = this.#fileTexts.get(entry.resourceId);
            if (text === undefined) {
              text = this.#fs.read(entry.resourceId);
              this.#cacheFileText(entry.resourceId, text);
            }
            tree = this.parse(".mo", text);
            this.#cacheTree(entry.resourceId, tree);
          } catch {
            missingResources.add(entry.resourceId);
            return null;
          }
        }
        if (!tree) return null;
        const extTree = tree as ExtendedWasmTree;
        let rangeCache = extTree._rangeNodeCache;
        if (!rangeCache) {
          rangeCache = new Map<number, SyntaxNode | null>();
          extTree._rangeNodeCache = rangeCache;
        } else if (rangeCache.size > 200) {
          rangeCache.clear();
        }
        const endIdx = Math.max(startOffset, endOffset);
        const rangeKey = startOffset * 0x4000000 + endIdx;
        const cachedNode = rangeCache.get(rangeKey);
        if (cachedNode !== undefined) return cachedNode;
        let node = tree.rootNode.descendantForIndex(startOffset, endIdx);
        if (node && node.endIndex > endIdx && startOffset < endIdx) {
          const srcText = (entry?.resourceId ? this.#fileTexts.get(entry.resourceId) : undefined) ?? extTree.sourceCode;
          if (srcText) {
            let adjStart = startOffset;
            while (adjStart < endIdx) {
              while (adjStart < endIdx && srcText.charCodeAt(adjStart) <= 32) adjStart++;
              if (adjStart + 1 < endIdx && srcText.charCodeAt(adjStart) === 47) {
                const nextCh = srcText.charCodeAt(adjStart + 1);
                if (nextCh === 47) {
                  adjStart += 2;
                  while (adjStart < endIdx && srcText.charCodeAt(adjStart) !== 10) adjStart++;
                  continue;
                }
                if (nextCh === 42) {
                  adjStart += 2;
                  while (
                    adjStart + 1 < endIdx &&
                    !(srcText.charCodeAt(adjStart) === 42 && srcText.charCodeAt(adjStart + 1) === 47)
                  ) {
                    adjStart++;
                  }
                  if (adjStart + 1 < endIdx) adjStart += 2;
                  continue;
                }
              }
              break;
            }
            if (adjStart > startOffset && adjStart < endIdx) {
              node = tree.rootNode.descendantForIndex(adjStart, endIdx) ?? node;
            }
          }
        }
        rangeCache.set(rangeKey, node);
        return node;
      },
    };

    const queryEngine = createModelicaQueryEngine(
      workspaceIndex.getIndex({ eager: true }),
      contextTree,
      cacheStore,
      maxMemos,
    );

    this.#fs = fs;
    this.#workspaceIndex = workspaceIndex;
    this.#queryEngine = queryEngine;
    if (options?.loadStdlib !== false) {
      this.load(MODELSCRIPT_CAS_PACKAGE, "modelscript-cas.mo");
      this.load(MODELSCRIPT_STUDIES_PACKAGE, "modelscript-studies.mo");
      this.load(MODELSCRIPT_GEOMETRY_PACKAGE, "modelscript-geometry.mo");
    }
  }

  /**
   * Create a Context optimized for batch (one-shot) compilation.
   * Uses a reasonable memo limit to prevent O(N^2) query re-evaluation while bounding memory.
   */
  static createBatch(fs: FileSystem, options?: ContextOptions): Context {
    return new Context(fs, undefined, 500_000, options);
  }

  /**
   * Trigger a manual GC pass if `--expose-gc` is enabled.
   * No-op in environments without `globalThis.gc`.
   */
  static gcBetweenPhases(): void {
    if (typeof globalThis.gc === "function") {
      globalThis.gc();
    }
  }

  /** Root scope identifier string (`"root"`). */
  readonly hash = "root";

  /**
   * Iterates over all top-level classes and libraries loaded in this context.
   */
  get elements(): IterableIterator<ModelicaElement> {
    const classes = this.#classes;
    const libraries = this.#libraries;
    return (function* () {
      yield* classes;
      yield* libraries;
    })();
  }

  /** Root context has no parent scope (`null`). */
  readonly parent: null = null;

  /**
   * Looks up a top-level class or library by its unqualified `name`.
   */
  getNamedElement(name: string): ModelicaElement | null {
    for (const element of this.elements) {
      if ("name" in element && element.name === name) {
        return element;
      }
    }
    return null;
  }

  /**
   * Resolve a dot-separated name to a named element within the loaded classes.
   * This replaces the `Scope.query()` method that was previously inherited.
   */
  query(name: string): ModelicaElement | null {
    return this.resolveName(name.split("."));
  }

  /**
   * Resolve a name (as an array of parts) through the loaded class hierarchy.
   * This replaces the `Scope.resolveName()` method that was previously inherited.
   */
  resolveName(parts: string[] | null | undefined): ModelicaElement | null {
    if (!parts || parts.length === 0) return null;
    const first = parts[0];
    if (!first) return null;
    let element: ModelicaElement | null = this.getNamedElement(first);
    if (!element) return null;
    const db = this.#queryEngine.toQueryDB();
    for (let i = 1; i < parts.length; i++) {
      const nameStr = parts[i];
      if (!nameStr) return null;
      if ("resolveSimpleName" in element && typeof element.resolveSimpleName === "function") {
        element = element.resolveSimpleName(nameStr, false, true);
      } else if ("id" in element && element.id !== undefined) {
        const children = db.childrenOf(element.id);
        const child = children.find((c) => c.name === nameStr);
        if (child) {
          element = {
            id: child.id,
            db,
            entry: child,
            name: child.name ?? "",
            kind: child.kind ?? "Class",
            classKind:
              readSymbolMetaString(child.metadata, "classKind") ??
              readSymbolMetaString(child.metadata, "classPrefixes") ??
              "class",
            compositeName: `${element.compositeName}.${child.name}`,
            description: readSymbolMetaString(child.metadata, "description") ?? null,
            isClassInstance: true,
          };
        } else {
          return null;
        }
      } else {
        return null;
      }
      if (!element) return null;
    }
    return element;
  }

  /**
   * Adds and parses a Modelica library from the specified file system path.
   *
   * @param path - The absolute file system path to the directory or file representing the library.
   * @returns The loaded ModelicaLibrary instance, or null if the path does not point to a valid library.
   */
  async addLibrary(path: string, options?: { skipIndex?: boolean | undefined }): Promise<ModelicaLibrary | null> {
    let library = this.getLibrary(path);
    if (library) return library;

    const stats = this.#fs.stat(path);
    if (stats?.isDirectory()) {
      const pkgPath = this.#fs.join(path, "package.mo");
      const trimmedPath = path.replaceAll("\\", "/");
      const nonEmptySegs = trimmedPath.split("/").filter(Boolean);
      const baseName = nonEmptySegs[nonEmptySegs.length - 1];
      const singleMoPath = baseName ? this.#fs.join(path, `${baseName}.mo`) : undefined;
      const hasPkgMo = Boolean(this.#fs.stat(pkgPath)?.isFile());
      const hasSingleMo = Boolean(singleMoPath && this.#fs.stat(singleMoPath)?.isFile());
      if (!hasPkgMo && !hasSingleMo) {
        return null;
      }
    }

    library = new ModelicaLibrary(this, path);
    this.#libraries.push(library);

    // Fast path: hydrate directly from pre-compiled .modelscript/index.msidx on disk if present & valid
    if (stats?.isDirectory()) {
      const msidxPath = this.#fs.join(path, ".modelscript", "index.msidx");
      const msidxStat = this.#fs.stat(msidxPath);
      if (msidxStat?.isFile()) {
        try {
          const fsAny = this.#fs as unknown as { readBytes?: (p: string) => Uint8Array };
          let msidxBytes: Uint8Array | null = null;
          if (typeof fsAny.readBytes === "function") {
            msidxBytes = fsAny.readBytes(msidxPath);
          } else if (typeof process !== "undefined" && process.versions?.node) {
            const nodeFs = await import("node:fs");
            msidxBytes = new Uint8Array(nodeFs.readFileSync(msidxPath));
          }
          if (msidxBytes && msidxBytes.byteLength >= 64) {
            const { mountPackageIndex } = await import("@modelscript/runtime");
            const mounted = mountPackageIndex(msidxBytes, {
              verifyHash: true,
              resolveResourceUri: (rel) => this.#fs.join(path, rel),
            });
            if (mounted.symbolCount > 0) {
              this.#workspaceIndex.hydrate(`library-msidx:${path}`, mounted.index);
              if (!options?.skipIndex) {
                this.finalizeLibraries();
              }
              return library;
            }
          }
        } catch {
          // Corrupt or ABI-mismatched .msidx — fall back to normal source crawl
        }
      }
    }

    // Crawl and register Modelica files
    const crawl = (dir: string, currentFQN: string) => {
      const s = this.#fs.stat(dir);
      if (!s) return;
      if (s.isFile()) {
        if (dir.endsWith(".mo") || dir.endsWith(".msim")) {
          const normDir = dir.replaceAll("\\", "/");
          const basename = normDir.slice(normDir.lastIndexOf("/") + 1);
          let parentFQN: string | undefined = currentFQN;

          if (basename === "package.mo") {
            const parts = currentFQN.split(".");
            parts.pop();
            parentFQN = parts.length > 0 ? parts.join(".") : undefined;
          }

          // For single-file libraries (path IS the .mo file, or directory containing
          // the single .mo file matching the library name), the top-level class is a
          // root class with no enclosing package.
          if (
            (dir === path || (basename && basename.endsWith(".mo") && basename.slice(0, -3) === library.name)) &&
            basename !== "package.mo"
          ) {
            parentFQN = undefined;
          }

          // Check within clause if present
          try {
            const textHeader = this.#fs.read(dir);
            if (textHeader) {
              const declaredWithin = extractWithinFromSource(
                textHeader,
                ((
                  Context as unknown as {
                    _parsers: Map<
                      string,
                      { parse: (s: string) => { rootNode?: Parameters<typeof extractFirstClassFromCstNode>[0] } | null }
                    >;
                  }
                )._parsers.get(".mo") ?? UnifiedWorkspace.getGlobalParser(".mo")) as Parameters<
                  typeof extractWithinFromSource
                >[1],
              );
              if (declaredWithin !== null) {
                const trimmedWithin = declaredWithin.trim();
                if (trimmedWithin) {
                  if (parentFQN && trimmedWithin !== parentFQN) {
                    console.warn(
                      `[modelica] Notice: ${dir} declares 'within ${trimmedWithin};' which differs from path hierarchy '${parentFQN}'. Using declared within.`,
                    );
                  }
                  parentFQN = trimmedWithin;
                } else if (basename !== "package.mo") {
                  // 'within;' with no name means root/top-level
                  parentFQN = undefined;
                }
              }
            }
          } catch {
            /* ignore read errors during registration */
          }

          // Register for lazy loading (tree is parsed for indexing, on-demand parsing handles flattening)
          this.#workspaceIndex.register(
            dir,
            () => {
              const text = this.#fs.read(dir);
              const tree = this.parse(".mo", text);
              return tree.rootNode as unknown as WorkspaceCstNode;
            },
            parentFQN,
          );
        } else if (dir.endsWith(".csv") && Context._parsers.has(".csv")) {
          const parentFQN = currentFQN || undefined;
          this.#workspaceIndex.register(
            dir,
            () => {
              const text = this.#fs.read(dir);
              const tree = this.parse(".csv", text);
              return tree.rootNode as unknown as WorkspaceCstNode;
            },
            parentFQN,
          );
        }
      } else if (s.isDirectory()) {
        const ignoreList = new Set(["node_modules", "dist", ".git", "testsuite"]);
        let entries = this.#fs.readdir(dir).filter((entry) => !ignoreList.has(entry.name));

        // Always sort package.mo FIRST so the enclosing package definition is registered before its members
        entries.sort((a, b) => {
          if (a.name === "package.mo") return -1;
          if (b.name === "package.mo") return 1;
          return a.name.localeCompare(b.name);
        });

        // Sort entries by package.order if present
        const orderFile = this.#fs.join(dir, "package.order");
        try {
          if (this.#fs.stat(orderFile)?.isFile()) {
            const orderContent = this.#fs.read(orderFile);
            if (orderContent) {
              const orderLines = orderContent
                .replaceAll("\r\n", "\n")
                .replaceAll("\r", "\n")
                .split("\n")
                .map((l) => l.trim())
                .filter((l) => l && !l.startsWith("#") && !l.startsWith("//"));
              if (orderLines.length > 0) {
                const orderMap = new Map<string, number>();
                orderLines.forEach((name, idx) => orderMap.set(name, idx));
                entries.sort((a, b) => {
                  if (a.name === "package.mo") return -1;
                  if (b.name === "package.mo") return 1;
                  const nameA = a.name.endsWith(".mo") ? a.name.slice(0, -3) : a.name;
                  const nameB = b.name.endsWith(".mo") ? b.name.slice(0, -3) : b.name;
                  const idxA = orderMap.has(nameA) ? orderMap.get(nameA)! : 999999;
                  const idxB = orderMap.has(nameB) ? orderMap.get(nameB)! : 999999;
                  if (idxA !== idxB) return idxA - idxB;
                  return a.name.localeCompare(b.name);
                });
              }
            }
          }
        } catch {
          /* ignore order read errors */
        }

        for (const entry of entries) {
          const entryMode = this.#fs.stat(this.#fs.join(dir, entry.name));
          if (entryMode?.isDirectory()) {
            const nextFQN = `${currentFQN}.${entry.name}`;
            crawl(this.#fs.join(dir, entry.name), nextFQN);
          } else {
            crawl(this.#fs.join(dir, entry.name), currentFQN);
          }
        }
      }
    };
    crawl(path, library.name);

    // Skip the expensive indexing step when batching multiple addLibrary calls.
    // The caller should call finalizeLibraries() once after all libraries are registered.
    if (options?.skipIndex) {
      if (this.#language) {
        this.loadTranslationsForLibrary(library, this.#language);
      }
      return library;
    }

    // Temporarily switch parser to single-file mode during bulk library indexing
    // to prevent unbounded linear WASM memory growth across thousands of files.
    const parser = Context._parsers.get(".mo") as unknown as ExtendedWasmParser | undefined;
    const facade = parser?.languageBinding ?? parser?.getLanguage?.();
    const prevMultiFile = facade?.exports?.configEnableMultiFile?.value;
    if (facade?.exports?.lsp_setConfigEnableMultiFile) {
      facade.exports.lsp_setConfigEnableMultiFile(false);
    }
    if (facade?.exports?.configEnableMultiFile) {
      facade.exports.configEnableMultiFile.value = 0;
    }

    let unified: SymbolIndex;
    try {
      unified = await this.#workspaceIndex.getIndexAsync();
    } finally {
      const docs = (this.#workspaceIndex as unknown as ExtendedWorkspaceIndex).documents;
      if (docs) {
        for (const [uri, doc] of docs.entries()) {
          if (doc && doc.tree && !this.#trees.has(uri)) {
            doc.tree = null;
          }
        }
      }
      if (prevMultiFile !== undefined) {
        if (facade?.exports?.lsp_setConfigEnableMultiFile) {
          facade.exports.lsp_setConfigEnableMultiFile(Boolean(prevMultiFile));
        }
        if (facade?.exports?.configEnableMultiFile) {
          facade.exports.configEnableMultiFile.value = prevMultiFile;
        }
      } else {
        if (facade?.exports?.lsp_setConfigEnableMultiFile) {
          facade.exports.lsp_setConfigEnableMultiFile(true);
        }
        if (facade?.exports?.configEnableMultiFile) {
          facade.exports.configEnableMultiFile.value = 1;
        }
      }
    }
    injectPredefinedTypes(unified);
    this.#queryEngine.updateIndex(unified);

    // Hydrate root classes
    const db = this.#queryEngine.toQueryDB();
    for (const id of this.#queryEngine.index.symbols.keys()) {
      const entry = this.#queryEngine.index.symbols.get(id);
      if (entry && (entry.parentId === null || entry.parentId === id) && entry.kind === "Class") {
        if (!this.#classes.some((c) => c.id === id)) {
          this.#classes.push({
            id,
            db,
            entry,
            name: entry.name ?? "",
            kind: entry.kind ?? "Class",
            classKind:
              readSymbolMetaString(entry.metadata, "classKind") ??
              readSymbolMetaString(entry.metadata, "classPrefixes") ??
              "class",
            compositeName: entry.name ?? "",
            description: readSymbolMetaString(entry.metadata, "description") ?? null,
            isClassInstance: true,
          });
        }
      }
    }

    if (this.#language) {
      this.loadTranslationsForLibrary(library, this.#language);
    }
    return library;
  }

  /**
   * Finalize all libraries that were added with `skipIndex: true`.
   * Performs a single indexing pass and hydrates root classes.
   * Call this once after batching multiple `addLibrary({ skipIndex: true })` calls.
   */
  async finalizeLibraries(): Promise<void> {
    const parser = Context._parsers.get(".mo") as unknown as ExtendedWasmParser | undefined;
    const facade = parser?.languageBinding ?? parser?.getLanguage?.();
    if (facade?.exports?.lsp_setConfigEnableMultiFile) {
      facade.exports.lsp_setConfigEnableMultiFile(false);
    }
    if (facade?.exports?.configEnableMultiFile) {
      facade.exports.configEnableMultiFile.value = 0;
    }

    let unified: SymbolIndex;
    try {
      unified = await this.#workspaceIndex.getIndexAsync();
    } finally {
      const docs = (this.#workspaceIndex as unknown as ExtendedWorkspaceIndex).documents;
      if (docs) {
        for (const [uri, doc] of docs.entries()) {
          if (doc && doc.tree && !this.#trees.has(uri)) {
            doc.tree = null;
          }
        }
      }
      if (facade?.exports?.lsp_setConfigEnableMultiFile) {
        facade.exports.lsp_setConfigEnableMultiFile(true);
      }
      if (facade?.exports?.configEnableMultiFile) {
        facade.exports.configEnableMultiFile.value = 1;
      }
    }
    injectPredefinedTypes(unified);
    this.#queryEngine.updateIndex(unified);

    // Hydrate root classes
    const db = this.#queryEngine.toQueryDB();
    for (const id of this.#queryEngine.index.symbols.keys()) {
      const entry = this.#queryEngine.index.symbols.get(id);
      if (entry && (entry.parentId === null || entry.parentId === id) && entry.kind === "Class") {
        if (!this.#classes.some((c) => c.id === id)) {
          this.#classes.push({
            id,
            db,
            entry,
            name: entry.name ?? "",
            kind: entry.kind ?? "Class",
            classKind:
              readSymbolMetaString(entry.metadata, "classKind") ??
              readSymbolMetaString(entry.metadata, "classPrefixes") ??
              "class",
            compositeName: entry.name ?? "",
            description: readSymbolMetaString(entry.metadata, "description") ?? null,
            isClassInstance: true,
          });
        }
      }
    }
  }

  /**
   * Returns the array of top-level classes loaded via `load()`.
   */
  get classes(): readonly ModelicaClassHandle[] {
    return this.#classes;
  }

  /**
   * Flattens a loaded Modelica class by name, generating the flattened DAE textual representation.
   *
   * @param name - The fully qualified name of the Modelica class to flatten.
   * @returns The flattened DAE output as a string, or null if the class is not found.
   */
  flatten(name: string, options?: FlattenOptions): string | null {
    const arena = this.flattenArena(name, undefined, undefined, options);
    if (!arena) return null;
    return printArenaDAE(arena, options?.omcCompatibility);
  }

  /**
   * Flatten a Modelica class using the arena-native pipeline.
   *
   * This is the new canonical flattening API. It bypasses the legacy object graph entirely,
   * using `ArenaQueryFlattener` → `DAEBuilder` directly.
   *
   * @param name - The fully qualified name of the Modelica class to flatten.
   * @returns An `DAEBuilder` containing the flattened DAE, or null if the class is not found.
   */
  flattenArena(name: string, classId?: SymbolId, uri?: string, options?: FlattenOptions): DAEBuilder | null {
    const hasCstError = (node: unknown): boolean => {
      const n = node as { hasError?: (() => boolean) | undefined } | null | undefined;
      return typeof n?.hasError === "function" && n.hasError();
    };
    if (uri) {
      const tree = this.#trees.get(uri);
      if (tree && hasCstError(tree.rootNode)) {
        return null;
      }
    }

    let symbolIds: SymbolId[] | undefined = undefined;

    if (classId !== undefined) {
      symbolIds = [classId];
    } else {
      const isClassLikeSymbolId = (id: SymbolId): boolean => {
        const entry = this.#queryEngine.index.symbols.get(id);
        return (
          entry !== undefined &&
          entry.kind !== "Extends" &&
          entry.kind !== "Import" &&
          entry.kind !== "Component" &&
          entry.kind !== "EnumerationLiteral"
        );
      };

      // 1. Try simple name lookup (which works if name is not fully qualified)
      const candidates = this.#queryEngine.index.byName.get(name);
      if (candidates && candidates.length > 0) {
        const classCandidates = candidates.filter(isClassLikeSymbolId);
        if (classCandidates.length > 0) {
          if (uri) {
            const matching = classCandidates.filter((id: SymbolId) => {
              const entry = this.#queryEngine.index.symbols.get(id);
              return entry && entry.resourceId === uri;
            });
            if (matching.length > 0) {
              symbolIds = matching;
            }
          }
          if (!symbolIds) {
            symbolIds = classCandidates;
          }
        }
      }

      // 2. Try multi-part resolution for fully qualified names ("A.B.C")
      if (!symbolIds || symbolIds.length === 0) {
        const parts = name.split(".");
        if (parts.length > 1) {
          let currentIds = this.#queryEngine.index.byName.get(parts[0] as string);
          if (currentIds && currentIds.length > 0) {
            const classCurrent = currentIds.filter(isClassLikeSymbolId);
            if (classCurrent.length > 0) {
              currentIds = classCurrent;
            }
          }
          if (uri && currentIds) {
            const matching = currentIds.filter((id: SymbolId) => {
              const entry = this.#queryEngine.index.symbols.get(id);
              return entry && entry.resourceId === uri;
            });
            if (matching.length > 0) {
              currentIds = matching;
            }
          }

          for (let i = 1; i < parts.length && currentIds && currentIds.length > 0; i++) {
            const part = parts[i];
            const nextIds: SymbolId[] = [];
            for (const parentId of currentIds) {
              const children = this.#queryEngine.index.childrenOf.get(parentId);
              if (children) {
                for (const childId of children) {
                  const childEntry = this.#queryEngine.index.symbols.get(childId);
                  if (childEntry && childEntry.name === part) {
                    nextIds.push(childId);
                  }
                }
              }
            }
            const classNext = nextIds.filter(isClassLikeSymbolId);
            currentIds = classNext.length > 0 ? classNext : nextIds;
          }
          if (currentIds && currentIds.length > 0) {
            symbolIds = currentIds;
          }
        }
      }
    }

    if (!symbolIds || symbolIds.length === 0) {
      console.error(`[Context] flattenArena: class '${name}' not found in index.`);
      return null;
    }

    let targetId = symbolIds[0];
    if (!name.includes(".") && symbolIds.length > 1) {
      const topLevel = symbolIds.find((id) => this.#queryEngine.index.symbols.get(id)?.parentId === null);
      if (topLevel !== undefined) {
        targetId = topLevel;
      }
    }
    const firstId = targetId;
    if (firstId === undefined) return null;

    const queryDB = this.#queryEngine.toQueryDB();
    const flattener = new ModelicaFlattener(queryDB, options);

    const entry = this.#queryEngine.index.symbols.get(firstId);
    const resourceUri = uri ?? entry?.resourceId;
    if (resourceUri) {
      const tree = this.#trees.get(resourceUri);
      if (tree && hasCstError(tree.rootNode)) {
        const cstNode = this.#queryEngine.toQueryDB().cstNode(firstId);
        if (!cstNode || hasCstError(cstNode)) {
          return null;
        }
      }
    }
    const backendKey = options?.backend ? `:${options.backend}` : "";
    const arrayModeKey = options?.arrayMode ? `:${options.arrayMode}` : "";
    const omcKey = options?.omcCompatibility ? ":omc" : "";
    const skipTblKey = options?.skipConstantTableInlining ? ":noTblInline" : "";
    const cacheKey = `${resourceUri ?? ""}:${name}${backendKey}${arrayModeKey}${omcKey}${skipTblKey}`;
    const cached = this._daeBodyCache?.get(cacheKey);
    const extWsIndex = this.#workspaceIndex as unknown as ExtendedWorkspaceIndex;

    const getFileRev = (resUri?: string) => {
      if (!resUri) return this.#workspaceIndex.structuralRevision;
      return extWsIndex.getFileStructuralRevision?.(resUri) ?? this.#workspaceIndex.structuralRevision;
    };

    const currentFileRevision = getFileRev(resourceUri);

    if (cached && cached.builder.ptr === 0) {
      this._daeBodyCache?.delete(cacheKey);
    } else if (cached) {
      const dirty = resourceUri ? this.#workspaceIndex.getDirtyRanges(resourceUri) : undefined;

      if (dirty && dirty.length > 0) {
        const delta = resourceUri
          ? (this.#fileDeltas.get(resourceUri) ?? extWsIndex.getDirtyDelta?.(resourceUri))
          : undefined;
        const patched = flattener.patch(firstId, cached.builder, dirty, delta);
        if (patched) {
          if (resourceUri) {
            this.#workspaceIndex.clearDirtyRanges(resourceUri);
            this.#fileDeltas.delete(resourceUri);
          }
          cached.revision = currentFileRevision;
          flattener.checkBalance(cached.builder, firstId);
          return cached.builder;
        }
      } else {
        let isClean = cached.revision === currentFileRevision;
        if (isClean && cached.depRevisions && cached.depRevisions.size > 0) {
          for (const [depUri, depRev] of cached.depRevisions) {
            if (getFileRev(depUri) !== depRev) {
              isClean = false;
              break;
            }
          }
        }
        if (isClean && !cached.builder.isMutatedBySim) {
          return cached.builder;
        }
      }
    }

    // Flatten from scratch (or partially from scratch)
    const dae = flattener.flatten(firstId, null, options);

    if (flattener.bodySnapshot == null) {
      throw new Error(
        `flattener.bodySnapshot is ${flattener.bodySnapshot}. cached was ${!!cached}. builder was ${cached?.builder}`,
      );
    }

    // Collect dependency file URIs from symbols referenced by firstId
    const depRevisions = new Map<string, number>();
    const visited = new Set<number>();
    const queue = [firstId];
    while (queue.length > 0) {
      const curr = queue.pop()!;
      if (visited.has(curr)) continue;
      visited.add(curr);
      const children = this.#queryEngine.index.childrenOf.get(curr);
      if (children) {
        for (const chId of children) {
          const chSym = this.#queryEngine.index.symbols.get(chId);
          if (chSym?.resourceId && chSym.resourceId !== resourceUri) {
            depRevisions.set(chSym.resourceId, getFileRev(chSym.resourceId));
          }
          queue.push(chId);
        }
      }
    }

    // Save snapshot of the body phase (bounded LRU of 4 entries to avoid retaining all arenas in batch mode)
    if (!this._daeBodyCache) this._daeBodyCache = new Map<string, DaeBodyCacheEntry>();
    const bodyCache = this._daeBodyCache;
    if (!bodyCache.has(cacheKey) && bodyCache.size >= 4) {
      const oldestKey = bodyCache.keys().next().value;
      if (oldestKey !== undefined) bodyCache.delete(oldestKey);
    }
    bodyCache.set(cacheKey, {
      builder: flattener.bodySnapshot, // already cloned inside flatten()
      revision: currentFileRevision,
      depRevisions,
    });

    return dae;
  }

  /**
   * Alias for flatten(), generating textual DAE output via the Arena printer.
   *
   * @param name - The fully qualified name of the Modelica class to flatten.
   * @returns The flattened DAE text, or null if the class is not found.
   */
  flattenText(name: string): string | null {
    return this.flatten(name);
  }

  /**
   * Retrieves the current FileSystem instance used by the context.
   *
   * @returns The active FileSystem instance.
   */
  get fs(): FileSystem {
    return this.#fs;
  }

  /**
   * Retrieves an already loaded library by its file system path.
   *
   * @param path - The file system path of the library to retrieve.
   * @returns The ModelicaLibrary if loaded, otherwise null.
   */
  getLibrary(path: string): ModelicaLibrary | null {
    for (const library of this.#libraries) {
      if (library.path == path) return library;
    }
    return null;
  }

  /**
   * Retrieves a registered tree-sitter parser for a specific file extension.
   *
   * @param extname - The file extension (e.g., ".mo") to find a parser for.
   * @returns The tree-sitter Parser instance.
   * @throws Error if no parser is registered for the given extension.
   */
  getParser(extname: string): Parser {
    const parser = Context._parsers.get(extname) ?? UnifiedWorkspace.getGlobalParser(extname);
    if (!parser) throw new Error(`no parser registered for extension '${extname}'`);
    return parser as unknown as Parser;
  }

  /**
   * Lists all loaded libraries within this context.
   *
   * @returns An iterable iterator over all loaded ModelicaLibrary instances.
   */
  listLibraries(): IterableIterator<ModelicaLibrary> {
    const libraries = this.#libraries;
    return (function* () {
      yield* libraries;
    })();
  }

  /**
   * Parses and loads raw Modelica source code into the context's classes array.
   *
   * @param input - The raw Modelica source code string.
   */
  load(input: string, resourceId?: string): Tree {
    const uri = resourceId ?? "synthetic-" + Math.random().toString();
    const prevText = this.#fileTexts.get(uri);
    let editRanges: { startOffset: number; endOffset: number; delta?: number | undefined }[] | undefined = undefined;

    if (prevText !== undefined && prevText !== input) {
      editRanges = computeEditRanges(prevText, input);
      this.#fileDeltas.set(uri, input.length - prevText.length);
    }
    this.#cacheFileText(uri, input);

    const oldTree = this.#trees.get(uri);
    let editBounds:
      { editStart: number; editOldEnd: number; editNewEnd: number; uri?: string | undefined } | undefined = undefined;
    if (editRanges && editRanges.length > 0 && prevText !== undefined) {
      const editStart = editRanges[0]!.startOffset;
      const lastRange = editRanges[editRanges.length - 1]!;
      const editNewEnd = lastRange.endOffset;
      const totalDelta = input.length - prevText.length;
      const editOldEnd = editNewEnd - totalDelta;
      editBounds = { editStart, editOldEnd, editNewEnd, uri };
    }

    const tree = this.parse(".mo", input, oldTree, editBounds);
    this.#cacheTree(uri, tree);

    this.#workspaceIndex.indexDocument(
      uri,
      () => tree.rootNode as unknown as WorkspaceCstNode,
      undefined,
      editRanges,
      false,
    );
    const unified = this.#workspaceIndex.getIndex({ eager: true });
    injectPredefinedTypes(unified);
    const changedInfo = this.#workspaceIndex.takeGlobalChangedIds();
    this.#queryEngine.updateIndex(unified, undefined, changedInfo?.changedIds, changedInfo?.structuralChangedIds);

    this.#classes = this.#classes.filter((c) => c.db.symbol(c.id)?.resourceId !== uri);
    const db = this.#queryEngine.toQueryDB();
    const rootCandidates = [
      ...(this.#queryEngine.index.childrenOf.get(0) ?? []),
      ...(this.#queryEngine.index.childrenOf.get(null) ?? []),
    ];
    const candidateIds = rootCandidates.length > 0 ? rootCandidates : this.#queryEngine.index.symbols.keys();
    for (const id of candidateIds) {
      const entry = this.#queryEngine.index.symbols.get(id);
      if (
        entry &&
        (entry.parentId === null || entry.parentId === 0 || entry.parentId === id) &&
        entry.kind === "Class" &&
        entry.resourceId === uri
      ) {
        this.#classes.push({
          id,
          db,
          entry,
          name: entry.name ?? "",
          kind: entry.kind ?? "Class",
          classKind:
            readSymbolMetaString(entry.metadata, "classKind") ??
            readSymbolMetaString(entry.metadata, "classPrefixes") ??
            "class",
          compositeName: entry.name ?? "",
          description: readSymbolMetaString(entry.metadata, "description") ?? null,
          isClassInstance: true,
        });
      }
    }
    this.#classes.sort((a, b) => a.id - b.id);
    return tree;
  }

  /**
   * Manually injects a pre-constructed Modelica class into the compiler context.
   *
   * @param classInstance - The root class instance to attach.
   */
  addClass(classInstance: ModelicaClassHandle): void {
    this.#classes.push(classInstance);
  }

  #syncForeignSymbolsToIndex(): void {
    if (!this.#foreignWorkspace) return;
    const foreignIdx = this.#foreignWorkspace.getIndex({ eager: true });
    const byUri = new Map<string, SymbolEntry[]>();
    for (const entry of foreignIdx.symbols.values()) {
      // Never mirror Modelica's own symbols back from UnifiedWorkspace over #workspaceIndex
      if (entry.language && entry.language.toLowerCase() === "modelica") continue;
      const resUri = entry.resourceId ?? `foreign://${entry.language ?? "builtins"}`;
      let bucket = byUri.get(resUri);
      if (!bucket) {
        bucket = [];
        byUri.set(resUri, bucket);
      }
      bucket.push(entry);
    }
    for (const [resUri, entries] of byUri.entries()) {
      this.#workspaceIndex.registerPrecompiledEntries(resUri, entries);
    }
    const unified = this.#workspaceIndex.getIndex({ eager: true });
    injectPredefinedTypes(unified);
    this.#queryEngine.updateIndex(unified);

    const db = this.#queryEngine.toQueryDB();
    for (const entry of foreignIdx.symbols.values()) {
      if (entry.language && entry.language.toLowerCase() === "modelica") continue;
      if ((entry.parentId === null || entry.parentId === 0 || entry.parentId === entry.id) && isTypeLikeSymbol(entry)) {
        if (!this.#classes.some((c) => c.id === entry.id)) {
          this.#classes.push({
            id: entry.id,
            db,
            entry,
            name: entry.name ?? "",
            kind: entry.kind,
            classKind:
              readSymbolMetaString(entry.metadata, "classKind") ??
              readSymbolMetaString(entry.metadata, "classPrefixes") ??
              (entry.kind === "Package" ? "package" : "class"),
            compositeName: entry.name ?? "",
            description: readSymbolMetaString(entry.metadata, "description") ?? null,
            isClassInstance: true,
          });
        }
      }
    }
  }

  /**
   * Attaches an externally managed polyglot `UnifiedWorkspace` (such as the LSP workspace's
   * unified symbol index) so Modelica queries, lints, and flattening resolve symbols from all
   * open non-Modelica files immediately.
   */
  attachExternalUnifiedWorkspace(unifiedWorkspace: UnifiedWorkspace): void {
    this.#foreignWorkspace = unifiedWorkspace;
    this.#syncForeignSymbolsToIndex();
  }

  /**
   * Re-synchronizes symbols from an attached external `UnifiedWorkspace` after foreign documents change.
   */
  syncExternalWorkspace(): void {
    this.#syncForeignSymbolsToIndex();
  }

  /**
   * Registers a foreign `@modelscript/dsl` `language(...)` definition (including `indexing.builtins`
   * and `indexing.indexFile`) into this compiler context so Modelica classes can directly instantiate,
   * connect, lint, flatten, and simulate components from that language.
   */
  registerLanguage(languageId: string, langDef: unknown): void {
    if (!this.#foreignWorkspace) {
      this.#foreignWorkspace = new UnifiedWorkspace();
    }
    this.#foreignWorkspace.registerLanguageDef(languageId, langDef as LanguageDefinitionLike | null | undefined);
    this.#syncForeignSymbolsToIndex();
  }

  /**
   * Parses/indexes a foreign-language document (e.g. `.raw`, `.dyr`) into this context's
   * unified symbol table via the registered DSL `language({ indexing })` configuration.
   */
  loadForeignDocument(input: string, uri: string, languageId?: string): void {
    if (!this.#foreignWorkspace) {
      this.#foreignWorkspace = new UnifiedWorkspace();
    }
    this.#foreignWorkspace.indexDocumentText(uri, input, languageId);
    this.#syncForeignSymbolsToIndex();
  }

  /**
   * Parses source code using the registered parser for the given extension.
   *
   * @param extname - The file extension determining which parser to use.
   * @param input - The source code to parse.
   * @param oldTree - An optional previous tree-sitter Tree for incremental parsing.
   * @param editBounds - Optional edit bounds for native WASM tree splicing.
   * @returns The parsed tree-sitter Tree.
   */
  parse(
    extname: string,
    input: string,
    oldTree?: Tree,
    editBounds?: { editStart: number; editOldEnd: number; editNewEnd: number; uri?: string | undefined },
  ): Tree {
    const parser = this.getParser(extname) as Parser & {
      parse(
        input: string,
        oldTree?: Tree,
        editStart?: number,
        editOldEnd?: number,
        editNewEnd?: number,
        uri?: string,
      ): Tree;
    };
    return parser.parse(
      input,
      oldTree,
      editBounds?.editStart ?? 0,
      editBounds?.editOldEnd ?? 0,
      editBounds?.editNewEnd ?? 0,
      editBounds?.uri ?? "",
    );
  }

  /**
   * Registers a tree-sitter parser for a specific file extension globally.
   *
   * @param extname - The file extension (e.g., ".mo").
   * @param parser - The WASM GLR Parser instance to register.
   */
  static registerParser(extname: string, parser: Parser) {
    UnifiedWorkspace.registerGlobalParser(extname, parser as unknown as WorkspaceParser);
    Context._parsers.set(extname, parser);
    if (extname === ".mo" || extname === "modelica") {
      const g = globalThis as Record<string, unknown>;
      let map = g["__msWasmParsers"] as Map<string, unknown> | undefined;
      if (!(map instanceof Map)) {
        map = new Map<string, unknown>();
        g["__msWasmParsers"] = map;
      }
      map.set("modelica", parser);
    }
  }

  /**
   * Gets the currently active translation language for the context.
   *
   * @returns The active language code (e.g., "en_US") or null if none is set.
   */
  get language(): string | null {
    return this.#language;
  }

  /**
   * Sets the active translation language for the context, loading PO files if necessary.
   *
   * @param lang - The language code to set (e.g., "en_US"), or null to disable translation.
   */
  setLanguage(lang: string | null) {
    this.#language = lang;
    if (lang && !this.#translations.has(lang)) {
      this.#translations.set(lang, new ModelicaTranslation());
      for (const library of this.#libraries) {
        this.loadTranslationsForLibrary(library, lang);
      }
    }
  }

  /**
   * Loads translation entries from PO files within a specific library for a given language.
   *
   * @param library - The library to load translations for.
   * @param lang - The language code corresponding to the PO files.
   */
  loadTranslationsForLibrary(library: ModelicaLibrary, lang: string) {
    const translation = this.#translations.get(lang);
    if (!translation) return;

    const poPaths = [
      this.#fs.join(library.path, "i18n", `${lang}.po`),
      this.#fs.join(library.path, `package.${lang}.po`),
    ];

    for (const poPath of poPaths) {
      if (this.#fs.stat(poPath)?.isFile()) {
        const content = this.#fs.read(poPath);
        const entries = ModelicaPoParser.parse(content);
        for (const entry of entries) {
          translation.addEntry(entry);
        }
      }
    }
  }

  /**
   * Translates a string identifier into the currently active language, matching on an optional context.
   *
   * @param id - The message identifier to translate.
   * @param ctxt - The optional context string for disambiguation.
   * @returns The translated string, or the original message identifier if no translation exists.
   */
  translate(id: string, ctxt?: string): string {
    if (!this.#language) return id;
    const translation = this.#translations.get(this.#language);
    return translation?.translate(id, ctxt) ?? id;
  }

  /**
   * Scans loaded libraries to determine which translation languages are available.
   *
   * @returns An array of available language codes (e.g., ["de", "en_US", "fr"]).
   */
  availableLanguages(): string[] {
    const languages = new Set<string>();
    for (const library of this.#libraries) {
      const i18nPath = this.#fs.join(library.path, "i18n");
      const stats = this.#fs.stat(i18nPath);
      if (stats?.isDirectory()) {
        try {
          for (const entry of this.#fs.readdir(i18nPath)) {
            const name = entry.name;
            if (name.endsWith(".po")) {
              languages.add(name.slice(0, -3));
            }
          }
        } catch {
          // ignore readdir errors
        }
      }
    }
    return [...languages].sort();
  }

  /**
   * Removes a loaded library from the context.
   *
   * @param path - The file system path of the library to remove.
   * @returns True if the library was found and removed, false otherwise.
   */
  removeLibrary(path: string): boolean {
    let i = this.#libraries.length;
    while (i--) {
      if (this.#libraries[i]?.path === path) {
        this.#libraries.splice(i, 1);
        this.#resolvedUriCache.clear();
        return true;
      }
    }
    return false;
  }

  #resolvedUriCache = new Map<string, string | null>();

  /**
   * Resolves a 'modelica://' URI into an absolute file system path.
   *
   * @param uri - The Modelica URI to resolve.
   * @returns The resolved absolute file path, or null if the URI is invalid or the library is not found.
   */
  resolveURI(uri: string): string | null {
    if (!uri.startsWith("modelica://")) return null;
    const cached = this.#resolvedUriCache.get(uri);
    if (cached !== undefined) return cached;
    const parts = uri.substring(11).split("/");
    const libraryName = parts.shift();
    if (!libraryName) return null;
    const relativePath = parts.join(this.#fs.sep);

    for (const library of this.#libraries) {
      if (library.name === libraryName) {
        const stats = this.#fs.stat(library.path);
        const result = stats?.isDirectory()
          ? this.#fs.resolve(this.#fs.join(library.path, relativePath))
          : this.#fs.resolve(this.#fs.join(this.#fs.join(library.path, ".."), libraryName, relativePath));
        this.#resolvedUriCache.set(uri, result);
        return result;
      }
    }
    console.warn(
      `resolveURI failed for ${uri}: library ${libraryName} not found among [${this.#libraries.map((l) => l.name).join(", ")}]`,
    );

    return null;
  }

  /**
   * Executes the on-demand `M7xxx` formal verification suite (structural BLT/Pantelides,
   * interval/octagon abstract interpretation, assert/guard satisfiability, and E-graph
   * algebraic checks) across classes loaded in this context.
   */
  async verifyFormal(options?: FormalVerificationOptions): Promise<FormalVerificationResult> {
    return verifyModelicaFormal(this, options);
  }
}
