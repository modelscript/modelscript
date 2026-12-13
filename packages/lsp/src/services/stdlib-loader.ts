// SPDX-License-Identifier: AGPL-3.0-or-later

import { createWasmParser } from "@modelscript/dsl/bindings";
import { getStdlibsForLanguage } from "@modelscript/exchange/catalog";
import { clearIconCache } from "@modelscript/modelica/diagram";
import { createModelicaQueryEngine } from "@modelscript/modelica/factory";
import { globalLibraryRegistry, type CSTTree, type SymbolIndex, type WorkspaceParser } from "@modelscript/runtime";
import {
  FederatedQueryCacheStore,
  IndexedDBQueryCacheStore,
  MemoryQueryCacheStore,
} from "@modelscript/runtime/wasm_cache_store.js";
import type { Connection, TextDocuments } from "vscode-languageserver";
import type { TextDocument } from "vscode-languageserver-textdocument";
import { globalLanguageRegistry, type WasmParserInstance } from "../registry/LanguageRegistry.js";
import { ensureLazyLanguagePluginLoaded } from "../registry/lazy-clusters.js";
import { mountedLibraryMetadata, normalizeLibraryName } from "../utils/hierarchy-utils.js";
import {
  BrowserFileSystem,
  fetchWithTimeout,
  getRemoteLspCdnUrls,
  hasAssetHashManifest,
  isLocalOriginUrl,
  loadAssetHashes,
  readCachedStdlibZip,
  verifySha256,
  writeCachedStdlibZip,
} from "../vfs/browser-file-system.js";
import { findCuratedPackageFallbackAsync } from "../vfs/curated-package-fallbacks.js";
import {
  extractDeclaredDependenciesFromSource,
  loadDependencyFromRegistry,
  LoaderContext,
  loadMSL,
  loadSysML2StandardLibrary,
  mountCuratedFallbackPackage,
  mountPolyglotLibrary,
  resolveWorkspaceLibraryVersions,
} from "../vfs/library-loader.js";
import type { DocumentManager, SharedCompilerContext } from "./document-manager.js";
import type { ParserService, ParserServiceFacade, ParserServiceParser } from "./parser-service.js";
import type { WorkspaceManager } from "./workspace-manager.js";

export interface SemanticLegendSpec {
  tokenTypes: string[];
  tokenModifiers: string[];
}

export interface SyntaxTableEntry {
  syntaxNames?: string[] | undefined;
  fieldNames?: Record<string, number> | undefined;
  semanticLegend?: SemanticLegendSpec | undefined;
}

export interface WasmManifestEntry {
  id: string;
  wasm?: string | undefined;
  tables?: string | undefined;
  displayName?: string | undefined;
  fileExtensions?: string[] | undefined;
  extensions?: string[] | undefined;
  syntaxNames?: string[] | undefined;
  fieldNames?: Record<string, number> | undefined;
  semanticLegend?: SemanticLegendSpec | undefined;
}

export interface ValidationServiceRefLike {
  declaredDependencies: { name: string; version: string }[];
  dependenciesReady?: boolean | undefined;
  markDependencyLoaded(name: string, version: string): void;
  validateTextDocument?(
    doc: TextDocument,
    options?: { isSave?: boolean | undefined; skipLibrarySync?: boolean | undefined },
  ): Promise<void>;
  documentLSPBridges?:
    | Map<
        string,
        {
          positions: {
            rangeFromOffsets(
              start: number,
              end: number,
            ): { start: { line: number; character: number }; end: { line: number; character: number } };
          };
        }
      >
    | undefined;
}

export const DEFAULT_WASM_MANIFEST: WasmManifestEntry[] = [
  {
    id: "modelica",
    wasm: "modelscript-core.wasm",
    tables: "modelica.tables.bin",
    displayName: "Modelica",
    fileExtensions: [".mo"],
  },
  {
    id: "sysml2",
    wasm: "modelscript-core.wasm",
    tables: "sysml2.tables.bin",
    displayName: "SysML v2",
    fileExtensions: [".sysml", ".sysml2", ".kerml"],
  },
  {
    id: "step",
    wasm: "modelscript-core.wasm",
    tables: "step.tables.bin",
    displayName: "Step",
    fileExtensions: [".step"],
  },
  {
    id: "owl2",
    wasm: "modelscript-core.wasm",
    tables: "owl2.tables.bin",
    displayName: "Owl2",
    fileExtensions: [".owl", ".owl2", ".ofn", ".ttl"],
  },
  { id: "csv", wasm: "modelscript-core.wasm", tables: "csv.tables.bin", displayName: "Csv", fileExtensions: [".csv"] },
  { id: "las", wasm: "modelscript-core.wasm", tables: "las.tables.bin", displayName: "Las", fileExtensions: [".las"] },
  {
    id: "scad",
    wasm: "modelscript-core.wasm",
    tables: "scad.tables.bin",
    displayName: "Scad",
    fileExtensions: [".scad"],
  },
];

export interface StdlibLoaderHost {
  parserService: ParserService;
  connection: Connection;
  documents: TextDocuments<TextDocument>;
  documentManager: DocumentManager;
  workspaceManager: WorkspaceManager;
  syntaxTables: Map<string, SyntaxTableEntry>;
  loadingParserPromises: Map<string, Promise<void>>;
  failedParserLoads: Set<string>;
  loadingStdlibPromises: Map<string, Promise<void>>;
  failedStdlibKeys: Set<string>;
  getServerDistBase(): string;
  setServerDistBase(base: string): void;
  getLoaderCtx(): LoaderContext | null;
  setLoaderCtx(ctx: LoaderContext): void;
  getSharedFs(): BrowserFileSystem | undefined;
  getSharedContext(): SharedCompilerContext | null;
  getRegistryUrl(): string | undefined;
  getManifest(): WasmManifestEntry[];
  setManifest(manifest: WasmManifestEntry[]): void;
  isLazyLoadParsers(): boolean;
  setLazyLoadParsers(val: boolean): void;
  isUseLocalMsl(): boolean;
  setUseLocalMsl(val: boolean): void;
  isDisableRemoteLookups?(): boolean;
  getValidationServiceRef(): ValidationServiceRefLike | null;
  setValidationServiceRef(ref: ValidationServiceRefLike | null): void;
  getProjectDependenciesRef(): { name: string; version: string }[];
  setProjectDependenciesRef(deps: { name: string; version: string }[]): void;
  clearDiagramCache(): void;
  ensureSharedContext(): void;
  resolveNormalizedLanguageId(languageIdOrUri: string): string;
  registerParser(
    langId: string,
    parser: ParserServiceParser | WasmParserInstance | null | undefined,
    facade?: ParserServiceFacade | null | undefined,
  ): void;
  getParser(langId: string): ParserServiceParser | null;
  isParserReady(langId: string): boolean;
  setParserReady(val: boolean): void;
  getSharedCstTreeWrapper(): CSTTree;
  getReadyMessage(): string;
  sendProjectTreeChanged(): void;
}

function assignPluginParserFacade(
  plugin: { parser?: unknown; facade?: unknown; semanticLegend?: SemanticLegendSpec | undefined },
  loadedParser: ParserServiceParser,
  loadedFacade: ParserServiceFacade,
  semanticLegend?: SemanticLegendSpec | undefined,
): void {
  const pDesc = Object.getOwnPropertyDescriptor(plugin, "parser");
  if (!pDesc || pDesc.writable || typeof pDesc.set === "function") {
    try {
      plugin.parser = loadedParser;
    } catch {
      // Plugin object may be frozen or define a throwing setter for parser.
    }
  }
  const fDesc = Object.getOwnPropertyDescriptor(plugin, "facade");
  if (!fDesc || fDesc.writable || typeof fDesc.set === "function") {
    try {
      plugin.facade = loadedFacade;
    } catch {
      // Plugin object may be frozen or define a throwing setter for facade.
    }
  }
  if (semanticLegend) {
    const sDesc = Object.getOwnPropertyDescriptor(plugin, "semanticLegend");
    if (!sDesc || sDesc.writable || typeof sDesc.set === "function") {
      try {
        plugin.semanticLegend = semanticLegend;
      } catch {
        // Plugin object may be frozen or define a throwing setter for semanticLegend.
      }
    }
  }
}

export function getOrCreateLoaderContextImpl(host: StdlibLoaderHost): LoaderContext {
  const existing = host.getLoaderCtx();
  if (existing) return existing;
  host.ensureSharedContext();
  const localStore =
    typeof indexedDB !== "undefined"
      ? new IndexedDBQueryCacheStore("modelscript-lsp-cache")
      : new MemoryQueryCacheStore();
  const federatedEndpoints: string[] = [];
  const cacheStore = new FederatedQueryCacheStore(localStore, {
    getEndpoints: () => federatedEndpoints,
  });
  const createdLoaderCtx: LoaderContext = {
    connectionState: host.connection,
    logger: {
      log: (msg) => host.connection.console.info(msg),
      warn: (msg) => host.connection.console.warn(msg),
      error: (msg, e) => host.connection.console.error(`${msg} ${e}`),
    },
    sharedFs: host.getSharedFs() ?? new BrowserFileSystem(),
    sharedContext: host.getSharedContext(),
    globalWorkspaceIndex: host.workspaceManager.getWorkspaceIndex?.("modelica") ?? null,
    sysml2WorkspaceIndex: host.workspaceManager.getWorkspaceIndex?.("sysml2") ?? null,
    globalModelicaQueryEngine: host.workspaceManager.getQueryEngine?.("modelica") as
      LoaderContext["globalModelicaQueryEngine"] | undefined,
    serverDistBase: host.getServerDistBase() || undefined,
    documentTrees: host.documentManager.documentTrees,
    sysml2Parser: host.getParser("sysml2"),
    cacheStore,
    registryUrl: host.getRegistryUrl(),
    disableRemoteLookups: Boolean(host.isDisableRemoteLookups?.()),
    federatedEndpoints,
    onIndexHydrated: () => {
      const engine = host.workspaceManager.getQueryEngine?.("modelica") as
        { clearMemos?: () => void } | null | undefined;
      engine?.clearMemos?.();
    },
  };
  host.setLoaderCtx(createdLoaderCtx);
  // Minimal test-compatibility bridge: asserted by packages/lsp/tests/libraries-panel-unified.test.ts.
  (globalThis as { savedLoaderCtx?: LoaderContext }).savedLoaderCtx = createdLoaderCtx;
  return createdLoaderCtx;
}

export async function loadSingleWasmEntryImpl(host: StdlibLoaderHost, entry: WasmManifestEntry): Promise<void> {
  const serverDistBase = host.getServerDistBase();
  if (serverDistBase) {
    host.setServerDistBase(serverDistBase);
  }
  const isNode = typeof process !== "undefined" && Boolean(process.versions?.node);
  if (!serverDistBase && !isNode) return;
  if (host.isParserReady(entry.id)) {
    host.ensureSharedContext();
    return;
  }
  if (host.failedParserLoads.has(entry.id)) {
    return;
  }

  const existingPromise = host.loadingParserPromises.get(entry.id);
  if (existingPromise) {
    await existingPromise;
    host.ensureSharedContext();
    return;
  }

  const loadPromise = (async () => {
    const table = host.syntaxTables.get(entry.id.toLowerCase());
    const syntaxNames = entry.syntaxNames || table?.syntaxNames;
    const fieldNames = entry.fieldNames || table?.fieldNames;
    const exts = entry.fileExtensions || entry.extensions || [`.${entry.id}`];
    const candidates: string[] = [];

    if (serverDistBase) {
      if (entry.wasm) candidates.push(`${serverDistBase}/${entry.wasm}`);
      candidates.push(`${serverDistBase}/${entry.id}.wasm`);
      if (entry.id === "modelica") candidates.push(`${serverDistBase}/parser.wasm`);
    }

    if (isNode) {
      try {
        const modName = "node" + ":module";
        const { createRequire } = await import(/* @vite-ignore */ modName);
        const req = createRequire(import.meta.url);
        try {
          candidates.push(req.resolve(`@modelscript/${entry.id}/parser.wasm`));
        } catch {
          // Package root parser.wasm export not found; try dist path below.
        }
        try {
          candidates.push(req.resolve(`@modelscript/${entry.id}/dist/parser.wasm`));
        } catch {
          // Package dist/parser.wasm not found; remaining URL candidates will be tried.
        }
      } catch {
        // Node module resolution unavailable in this runtime; use URL candidates only.
      }
    }

    const uniqueCandidates = Array.from(new Set(candidates));

    try {
      let result: Awaited<ReturnType<typeof createWasmParser>> | null = null;
      let lastError: unknown = null;

      if (entry.tables && serverDistBase) {
        try {
          const coreUrl = `${serverDistBase}/modelscript-core.wasm`;
          const tablesUrl = `${serverDistBase}/${entry.tables}`;
          result = await createWasmParser(coreUrl, { tablesBlob: tablesUrl, syntaxNames, fieldNames });
        } catch (err) {
          lastError = err;
        }
      }

      if (!result && isNode) {
        try {
          const modName = "node" + ":module";
          const { createRequire } = await import(/* @vite-ignore */ modName);
          const req = createRequire(import.meta.url);
          const coreWasmPath = req.resolve("@modelscript/dsl/modelscript-core.wasm");
          for (const pkgSuffix of ["parser.tables.bin", "dist/parser.tables.bin"]) {
            try {
              const tablesPath = req.resolve(`@modelscript/${entry.id}/${pkgSuffix}`);
              result = await createWasmParser(coreWasmPath, { tablesBlob: tablesPath, syntaxNames, fieldNames });
              if (result) break;
            } catch {
              /* try next tablesBlob candidate */
            }
          }
        } catch {
          /* fall through to URL candidates */
        }
      }

      if (!result) {
        for (const candUrl of uniqueCandidates) {
          try {
            result = await createWasmParser(candUrl, { syntaxNames, fieldNames });
            if (result) break;
          } catch (err) {
            lastError = err;
          }
        }
      }

      // Lazy-download niche WASM parsers from Cloudflare-cached modelscript.org CDN when not bundled locally
      // Skip remote CDN fallback on localhost dev servers to avoid cross-origin CORS blocks.
      if (
        !result &&
        !host.isDisableRemoteLookups?.() &&
        !isLocalOriginUrl(serverDistBase || "") &&
        typeof fetch === "function"
      ) {
        const assetManifest = await loadAssetHashes(serverDistBase || "");
        const failClosed = hasAssetHashManifest(assetManifest);
        const wasmRel = entry.wasm || `${entry.id}.wasm`;
        const cdnFiles = Array.from(new Set([wasmRel, `${entry.id}.wasm`]));

        for (const fileRel of cdnFiles) {
          const expectedSha256 = assetManifest.assets[fileRel];
          if (failClosed && !expectedSha256) continue;
          const cacheKey = `v${assetManifest.version}:wasm:${fileRel}`;
          const candidateCdnUrls = getRemoteLspCdnUrls(fileRel, assetManifest.version).filter(
            (u) => !uniqueCandidates.includes(u),
          );

          for (const cdnUrl of candidateCdnUrls) {
            try {
              let wasmBytes = await readCachedStdlibZip(cdnUrl, cacheKey);
              if (wasmBytes && !(await verifySha256(wasmBytes, expectedSha256, failClosed))) {
                wasmBytes = null;
              }
              if (!wasmBytes) {
                const resp = await fetchWithTimeout(cdnUrl, 15_000);
                if (!resp.ok) continue;
                const respClone = resp.clone();
                const candidateBytes = new Uint8Array(await resp.arrayBuffer());
                const hasWasmMagic =
                  candidateBytes.length >= 4 &&
                  candidateBytes[0] === 0x00 &&
                  candidateBytes[1] === 0x61 &&
                  candidateBytes[2] === 0x73 &&
                  candidateBytes[3] === 0x6d;
                if (!hasWasmMagic) continue;
                if (!(await verifySha256(candidateBytes, expectedSha256, failClosed))) {
                  host.connection.console.warn(`[wasm-parser] SHA-256 verification failed for ${cdnUrl}`);
                  continue;
                }
                wasmBytes = candidateBytes;
                writeCachedStdlibZip(cdnUrl, cacheKey, wasmBytes, respClone);
              }
              result = await createWasmParser(wasmBytes, { syntaxNames, fieldNames });
              if (result) break;
            } catch (err) {
              lastError = err;
            }
          }
          if (result) break;
        }
      }

      if (!result && lastError) {
        throw lastError instanceof Error ? lastError : new Error(String(lastError));
      }

      if (result) {
        const loadedParser = result.parser as unknown as ParserServiceParser;
        const loadedFacade = result.facade as unknown as ParserServiceFacade;
        const semanticLegend = entry.semanticLegend ?? table?.semanticLegend;
        host.registerParser(entry.id, loadedParser, loadedFacade);
        host.ensureSharedContext();
        if (host.workspaceManager?.unifiedWorkspace && result.parser) {
          for (const ext of exts) {
            host.workspaceManager.unifiedWorkspace.registerParser(ext, result.parser as unknown as WorkspaceParser);
            host.workspaceManager.unifiedWorkspace.registerLanguageExtension(ext, entry.id);
          }
        }
        if (entry.id === "sysml2") {
          host.registerParser("sysml", loadedParser, loadedFacade);
          const existingSysml = globalLanguageRegistry.getPluginById("sysml");
          if (!existingSysml) {
            globalLanguageRegistry.register({
              id: "sysml",
              name: "SysML v2",
              extensions: [".sysml", ".sysml2", ".kerml"],
              parser: loadedParser,
              facade: loadedFacade,
              ...(semanticLegend ? { semanticLegend } : {}),
              disposables: [],
            });
          } else {
            assignPluginParserFacade(existingSysml, loadedParser, loadedFacade, semanticLegend);
          }
        }

        const existing = globalLanguageRegistry.getPluginById(entry.id);
        if (!existing) {
          globalLanguageRegistry.register({
            id: entry.id,
            name: entry.displayName || entry.id,
            extensions: exts,
            parser: loadedParser,
            facade: loadedFacade,
            ...(semanticLegend ? { semanticLegend } : {}),
            disposables: [],
          });
        } else {
          assignPluginParserFacade(existing, loadedParser, loadedFacade, semanticLegend);
        }

        host.connection.console.info(`ModelScript ${entry.displayName || entry.id} parser initialized`);
        if (typeof host.connection.sendRequest === "function") {
          void host.connection.sendRequest("workspace/semanticTokens/refresh").catch(() => {});
        }
      }
    } catch (e) {
      host.failedParserLoads.add(entry.id);
      host.connection.console.warn(`Failed to load ${entry.id} language: ${e}`);
    }
  })();

  host.loadingParserPromises.set(entry.id, loadPromise);
  try {
    await loadPromise;
  } finally {
    if (!host.isParserReady(entry.id)) {
      host.loadingParserPromises.delete(entry.id);
    }
  }
}

const inflightCatalogHydrations = new Map<string, Promise<void>>();
const failedCatalogHydrations = new Set<string>();
const hydratedSysmlWorkspaceIndices = new WeakSet<object>();

export function resetExternalizedCatalogHydrationCacheForTest(): void {
  inflightCatalogHydrations.clear();
  failedCatalogHydrations.clear();
}

export async function hydrateBrowserGzipJsonArray<T>(
  serverDistBase: string | null | undefined,
  assetName: string,
  target: T[],
  logger?: { warn?(msg: string): void; info?(msg: string): void },
): Promise<boolean> {
  if (target.length > 0 || !serverDistBase || typeof fetch !== "function") {
    return target.length > 0;
  }
  const base = serverDistBase.endsWith("/") ? serverDistBase : `${serverDistBase}/`;
  const url = `${base}${assetName}`;
  if (failedCatalogHydrations.has(url)) {
    return false;
  }
  const existing = inflightCatalogHydrations.get(url);
  if (existing) {
    await existing;
    return target.length > 0;
  }
  const promise = (async () => {
    try {
      const resp = await fetchWithTimeout(url, 30000);
      if (!resp.ok) {
        failedCatalogHydrations.add(url);
        logger?.warn?.(`[lsp] Failed to fetch externalized catalog ${assetName}: HTTP ${resp.status}`);
        return;
      }
      const bytes = new Uint8Array(await resp.arrayBuffer());
      const isGzip = bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b;
      let items: unknown = null;
      if (isGzip && typeof DecompressionStream === "function") {
        const ds = new DecompressionStream("gzip");
        const decompressed = await new Response(new Blob([bytes]).stream().pipeThrough(ds)).text();
        items = JSON.parse(decompressed);
      } else {
        items = JSON.parse(new TextDecoder().decode(bytes));
      }
      if (Array.isArray(items) && target.length === 0) {
        target.push(...(items as T[]));
        logger?.info?.(`[lsp] Hydrated ${assetName} (${target.length} entries)`);
      }
    } catch (err) {
      failedCatalogHydrations.add(url);
      logger?.warn?.(`[lsp] Failed to hydrate catalog ${assetName}: ${err}`);
    } finally {
      inflightCatalogHydrations.delete(url);
    }
  })();
  inflightCatalogHydrations.set(url, promise);
  await promise;
  return target.length > 0;
}

async function ensureSysml2SnapshotHydrated(host: StdlibLoaderHost): Promise<void> {
  const { KERML_STDLIB_URI, kermlStdlibEntries } = await import("@modelscript/sysml2/factory");
  const serverDistBase = host.getServerDistBase();
  if (Array.isArray(kermlStdlibEntries) && kermlStdlibEntries.length === 0 && serverDistBase) {
    await hydrateBrowserGzipJsonArray(
      serverDistBase,
      "sysml2-kerml-snapshot.json.gz",
      kermlStdlibEntries,
      host.connection.console,
    );
  }
  const wsIdx = host.workspaceManager?.getWorkspaceIndex?.("sysml2") as
    { registerPrecompiledEntries?: (uri: string, entries: unknown[]) => void } | undefined;
  if (
    wsIdx &&
    !hydratedSysmlWorkspaceIndices.has(wsIdx) &&
    typeof wsIdx.registerPrecompiledEntries === "function" &&
    Array.isArray(kermlStdlibEntries) &&
    kermlStdlibEntries.length > 0
  ) {
    wsIdx.registerPrecompiledEntries(KERML_STDLIB_URI, kermlStdlibEntries);
    hydratedSysmlWorkspaceIndices.add(wsIdx);
  }
}

export async function ensureStdlibForLanguageImpl(host: StdlibLoaderHost, langId: string): Promise<void> {
  const norm = langId.toLowerCase();
  if (norm === "pscad" || norm === "pscx" || norm === "pslx") {
    if (mountedLibraryMetadata.has("MASTER")) return;
    const [{ PSCAD_MASTER_LIB_DIAGRAMS, PSCAD_MASTER_LIB_SYMBOLS }, { ensureBuiltInPscadLibraryRegistered }] =
      await Promise.all([
        import("@modelscript/pscad/catalog/pscad-master-lib-data"),
        import("@modelscript/pscad/catalog/library-package-adapter"),
      ]);
    const serverDistBase = host.getServerDistBase();
    if (serverDistBase) {
      await Promise.all([
        PSCAD_MASTER_LIB_SYMBOLS.length === 0
          ? hydrateBrowserGzipJsonArray(
              serverDistBase,
              "pscad-master-lib-symbols.json.gz",
              PSCAD_MASTER_LIB_SYMBOLS,
              host.connection.console,
            )
          : Promise.resolve(true),
        PSCAD_MASTER_LIB_DIAGRAMS.length === 0
          ? hydrateBrowserGzipJsonArray(
              serverDistBase,
              "pscad-master-lib-diagrams.json.gz",
              PSCAD_MASTER_LIB_DIAGRAMS,
              host.connection.console,
            )
          : Promise.resolve(true),
      ]);
    }
    const pkg = ensureBuiltInPscadLibraryRegistered();
    if (pkg) {
      mountedLibraryMetadata.set("MASTER", {
        name: "MASTER",
        version: pkg.version,
        language: "pscad",
        description: "PSCAD Master Library (@modelscript/pscad-master-lib)",
        category: "library",
      });
      host.sendProjectTreeChanged();
    }
    return;
  }
  let sysmlSnapshotPromise: Promise<void> | null = null;
  if (norm === "sysml2" || norm === "sysml") {
    sysmlSnapshotPromise = ensureSysml2SnapshotHydrated(host);
  }
  if (norm === "c") {
    const { C_STD_LIB_NAME, ensureBuiltInCLibraryRegistered } = await import("@modelscript/c/stdlib");
    const pkg = ensureBuiltInCLibraryRegistered();
    if (!mountedLibraryMetadata.has(C_STD_LIB_NAME)) {
      if (host.getSharedFs()) {
        const loaderCtx = getOrCreateLoaderContextImpl(host);
        await mountCuratedFallbackPackage(C_STD_LIB_NAME, pkg.version, loaderCtx);
      }
      mountedLibraryMetadata.set(C_STD_LIB_NAME, {
        name: C_STD_LIB_NAME,
        version: pkg.version,
        language: "c",
        description: "ISO C11/C17 + POSIX.1-2017 Cleanroom Standard Library (libc)",
        category: "library",
      });
      host.sendProjectTreeChanged();
    }
    return;
  }
  if (norm === "kicad") {
    const { KICAD_STD_LIB_NAME, ensureBuiltInKiCadLibraryRegistered } = await import("@modelscript/kicad/stdlib");
    const pkg = ensureBuiltInKiCadLibraryRegistered();
    if (!mountedLibraryMetadata.has(KICAD_STD_LIB_NAME)) {
      mountedLibraryMetadata.set(KICAD_STD_LIB_NAME, {
        name: KICAD_STD_LIB_NAME,
        version: pkg.version,
        language: "kicad",
        description: "KiCad 8 Standard Symbol & Footprint Library",
        category: "library",
      });
      host.sendProjectTreeChanged();
    }
    return;
  }
  if (host.isDisableRemoteLookups?.() && !host.isUseLocalMsl()) return;

  const depName =
    norm === "modelica" || norm === "modelscript" ? "Modelica" : norm === "sysml2" || norm === "sysml" ? "SysML" : null;

  if (!depName) {
    // 1. Surface any built-in zero-I/O cleanroom stdlibs registered in globalLibraryRegistry
    const builtInPkgs = globalLibraryRegistry.getPackagesForLanguage(norm);
    let mountedBuiltIn = false;
    for (const pkg of builtInPkgs) {
      const normPkg = normalizeLibraryName(pkg.packageName);
      if (!mountedLibraryMetadata.has(normPkg)) {
        mountedLibraryMetadata.set(normPkg, {
          name: normPkg,
          version: pkg.version,
          language: norm,
          description: `${pkg.packageName} built-in cleanroom standard library`,
          category: pkg.manifest?.category ?? "library",
        });
        mountedBuiltIn = true;
      }
    }
    if (mountedBuiltIn) {
      host.sendProjectTreeChanged();
    }

    // 2. Polyglot lazy activation: check if language has additional standard libraries in catalog
    const polyglotLibs = getStdlibsForLanguage(norm);
    if (polyglotLibs.length === 0) return;

    const loaderCtx = getOrCreateLoaderContextImpl(host);
    const serverDistBase = host.getServerDistBase();
    if (!serverDistBase) return;
    host.setServerDistBase(serverDistBase);

    let anyMounted = false;
    let anyNeedsRevalidation = false;
    let anyLoadingNotified = false;
    await Promise.all(
      polyglotLibs.map(async (lib) => {
        const libKey = `${lib.packageName}@${lib.version}`;
        const normLibName = normalizeLibraryName(lib.packageName);
        if (host.failedStdlibKeys.has(libKey) || mountedLibraryMetadata.has(normLibName)) {
          return;
        }
        const existingPromise = host.loadingStdlibPromises.get(libKey);
        if (existingPromise) {
          await existingPromise;
          return;
        }

        let mountOk = false;
        const mountPromise = (async () => {
          const curatedFallback = await findCuratedPackageFallbackAsync(lib.packageName);
          const hasBuiltInOrCurated = builtInPkgs.length > 0 || Boolean(curatedFallback);
          // Fast path: in browser mode, mount zero-I/O curated fallback directly instead of
          // issuing doomed HTTP fetches for unshipped .zip archives (which hit SPA fallback HTML).
          if (curatedFallback && host.isLazyLoadParsers()) {
            try {
              const fallbackOk = await mountCuratedFallbackPackage(lib.packageName, lib.version, loaderCtx);
              if (fallbackOk) {
                const uw = host.workspaceManager?.unifiedWorkspace;
                if (uw && typeof uw.setDocument === "function") {
                  for (const [relPath, fileContent] of Object.entries(curatedFallback.files)) {
                    if (/\.(scad|step|stp|usda|usd|qif|urdf|xacro|cir|sp|lib|net)$/i.test(relPath)) {
                      const stdlibUri = `file:///stdlib/${lib.packageName}/${relPath}`;
                      try {
                        uw.setDocument(stdlibUri, fileContent);
                      } catch {
                        // Ignore indexing errors if parser for companion extension is not yet loaded
                      }
                    }
                  }
                }
                mountOk = true;
                anyMounted = true;
                if (norm !== "psse") {
                  anyNeedsRevalidation = true;
                }
                host.connection.console.info(`[lsp] Mounted curated fallback stdlib ${libKey} for ${norm}.`);
                return;
              }
            } catch (fallbackErr) {
              host.connection.console.warn(`[lsp] Curated fallback failed for stdlib ${libKey}: ${fallbackErr}`);
            }
          }

          anyLoadingNotified = true;
          host.connection.sendNotification("modelscript/status", {
            state: "loading",
            message: `ModelScript (activating ${lib.packageName} standard library...)`,
          });

          try {
            const ok = await mountPolyglotLibrary(serverDistBase, loaderCtx, {
              packageName: lib.packageName,
              version: lib.version,
              filename: lib.filename,
              language: lib.language,
              quietIfMissing: hasBuiltInOrCurated,
            });

            if (ok) {
              mountOk = true;
              host.connection.console.info(`[lsp] Successfully lazy-mounted stdlib ${libKey} for ${norm}.`);
            }
          } catch (mountErr) {
            host.connection.console.warn(`[lsp] Failed to mount polyglot stdlib ${libKey}: ${mountErr}`);
          }

          if (!mountOk) {
            try {
              const fallbackOk = await mountCuratedFallbackPackage(lib.packageName, lib.version, loaderCtx);
              if (fallbackOk) {
                mountOk = true;
                host.connection.console.info(`[lsp] Mounted curated fallback stdlib ${libKey} for ${norm}.`);
              }
            } catch (fallbackErr) {
              host.connection.console.warn(`[lsp] Curated fallback failed for stdlib ${libKey}: ${fallbackErr}`);
            }
          }

          if (mountOk) {
            anyMounted = true;
            anyNeedsRevalidation = true;
          }
        })();

        host.loadingStdlibPromises.set(libKey, mountPromise);
        try {
          await mountPromise;
        } finally {
          if (!mountOk) {
            host.failedStdlibKeys.add(libKey);
            host.loadingStdlibPromises.delete(libKey);
          }
        }
      }),
    );

    if (anyNeedsRevalidation) {
      const validationServiceRef = host.getValidationServiceRef();
      for (const doc of host.documents.all()) {
        const docLang = host.resolveNormalizedLanguageId(doc.languageId || doc.uri);
        if (docLang === norm) {
          try {
            await validationServiceRef?.validateTextDocument?.(doc);
          } catch (err) {
            host.connection.console.warn(`[lsp] Failed to validate open doc after ${norm} stdlib load: ${err}`);
          }
        }
      }
    }
    if (anyMounted) {
      host.sendProjectTreeChanged();
    }

    if (anyMounted || anyLoadingNotified) {
      host.connection.sendNotification("modelscript/status", {
        state: "ready",
        message: host.getReadyMessage(),
      });
    }
    return;
  }

  if (depName === "SysML" && host.isDisableRemoteLookups?.() && !host.isUseLocalMsl()) {
    return;
  }

  const existingStdlib = host.loadingStdlibPromises.get(depName);
  if (existingStdlib) {
    await existingStdlib;
    return;
  }

  const loaderCtx = getOrCreateLoaderContextImpl(host);
  const serverDistBase = host.getServerDistBase();
  if (!serverDistBase) return;
  host.setServerDistBase(serverDistBase);

  const dep =
    host.getProjectDependenciesRef().find((d) => d.name === depName) ??
    (depName === "Modelica" ? { name: "Modelica", version: "4.1.0" } : { name: "SysML", version: "2026.3.0" });

  let loadSucceeded = false;
  const stdlibPromise = (async () => {
    const validationServiceRef = host.getValidationServiceRef();
    if (validationServiceRef) {
      const alreadyDeclared = validationServiceRef.declaredDependencies?.some(
        (d: { name: string; version: string }) => d.name === dep.name && d.version === dep.version,
      );
      if (!alreadyDeclared) {
        validationServiceRef.declaredDependencies.push(dep);
      }
    }

    if (depName === "SysML") {
      loaderCtx.sysml2Parser = host.getParser("sysml2");
    }

    host.connection.sendNotification("modelscript/status", {
      state: "loading",
      message: `ModelScript (loading ${dep.name} standard library...)`,
    });

    try {
      if (host.isUseLocalMsl() && dep.name === "Modelica") {
        await loadMSL(serverDistBase, loaderCtx, dep.version, {
          skipRegistryRetry: Boolean(host.isDisableRemoteLookups?.()),
        });
      } else if (host.isUseLocalMsl() && dep.name === "SysML" && dep.version === "2026.3.0") {
        await Promise.all([
          sysmlSnapshotPromise ?? ensureSysml2SnapshotHydrated(host),
          loadSysML2StandardLibrary(serverDistBase, loaderCtx),
        ]);
      } else if (!host.isDisableRemoteLookups?.()) {
        try {
          await loadDependencyFromRegistry(dep, loaderCtx);
        } catch (regErr) {
          if (dep.name === "Modelica") {
            host.connection.console.warn(
              `[lsp] Registry load failed for Modelica, falling back to local MSL zip: ${regErr}`,
            );
            await loadMSL(serverDistBase, loaderCtx, dep.version, { skipRegistryRetry: true });
          } else if (dep.name === "SysML") {
            host.connection.console.warn(
              `[lsp] Registry load failed for SysML, falling back to local SysML zip: ${regErr}`,
            );
            await loadSysML2StandardLibrary(serverDistBase, loaderCtx);
          } else {
            throw regErr;
          }
        }
      }
      if (sysmlSnapshotPromise) {
        await sysmlSnapshotPromise;
      }
      if (validationServiceRef) {
        validationServiceRef.markDependencyLoaded(dep.name, dep.version);
      }
      loadSucceeded = true;
    } catch (err) {
      host.connection.console.warn(`[lsp] Failed to load ${dep.name}@${dep.version}: ${err}`);
    }

    if (loadSucceeded) {
      clearIconCache();
      host.clearDiagramCache();

      if (!validationServiceRef?.dependenciesReady) {
        const isModelicaDep = dep.name === "Modelica";
        const isSysmlDep = dep.name === "SysML";
        for (const doc of host.documents.all()) {
          const docLangId = (doc.languageId || "").toLowerCase();
          if (
            isModelicaDep &&
            docLangId !== "modelica" &&
            docLangId !== "modelscript" &&
            !/\.(mo|msx)$/i.test(doc.uri)
          ) {
            continue;
          }
          if (isSysmlDep && docLangId !== "sysml2" && docLangId !== "sysml" && !/\.(sysml|kerml)$/i.test(doc.uri)) {
            continue;
          }
          try {
            await validationServiceRef?.validateTextDocument?.(doc);
          } catch (err) {
            host.connection.console.warn(`[lsp] Failed to validate open document after ${dep.name} load: ${err}`);
          }
        }
      }

      host.sendProjectTreeChanged();
      host.connection.sendNotification("modelscript/status", {
        state: "ready",
        message: host.getReadyMessage(),
      });
    }
  })();

  host.loadingStdlibPromises.set(depName, stdlibPromise);
  try {
    await stdlibPromise;
  } finally {
    if (!loadSucceeded) {
      host.loadingStdlibPromises.delete(depName);
    }
  }
}

const inflightLibrarySyncByUri = new Map<string, Promise<void>>();
const lastSyncedDepsSigByUri = new Map<string, string>();
let lastMemoClearLibrarySig = "";

/**
 * Library bundles (registry `lsp-bundle`, local MSL zip) are hydrated into the shared `SymbolIndex` in place.
 * Salsa memoizes name-resolution results (including "not found") keyed on the index state at query time, so a
 * resolution cached while a bundle was still loading (e.g. `Blocks.Math.Gain` from inside `PID`) would otherwise
 * stay stale after hydration completes. Drop the Modelica engine's memos whenever the mounted-library set changes.
 */
function invalidateModelicaMemosIfLibrariesChanged(host: StdlibLoaderHost): void {
  const sig = Array.from(mountedLibraryMetadata.entries())
    .map(([k, v]) => `${k}@${v.version}`)
    .sort()
    .join(",");
  if (sig === lastMemoClearLibrarySig) return;
  lastMemoClearLibrarySig = sig;
  try {
    const engine = host.workspaceManager.getQueryEngine?.("modelica") as { clearMemos?: () => void } | null | undefined;
    engine?.clearMemos?.();
  } catch {
    // Best-effort cache invalidation.
  }
}

export async function syncDocumentLibraryVersionsImpl(
  host: StdlibLoaderHost,
  uri: string,
  text: string,
): Promise<void> {
  try {
    await syncDocumentLibraryVersionsCore(host, uri, text);
  } finally {
    invalidateModelicaMemosIfLibrariesChanged(host);
  }
}

async function syncDocumentLibraryVersionsCore(host: StdlibLoaderHost, uri: string, text: string): Promise<void> {
  if (host.isDisableRemoteLookups?.() && !host.isUseLocalMsl()) return;
  const existingSync = inflightLibrarySyncByUri.get(uri);
  if (existingSync) {
    await existingSync;
    return;
  }
  const declared = extractDeclaredDependenciesFromSource(text, uri);
  if (declared.length === 0) return;
  for (const dep of declared) {
    const depNorm = normalizeLibraryName(dep.name);
    const pending = host.loadingStdlibPromises?.get(depNorm) ?? host.loadingStdlibPromises?.get(dep.name);
    if (pending) {
      await pending.catch(() => {});
    }
  }
  const allSatisfied = declared.every((dep) => {
    const mounted = mountedLibraryMetadata.get(normalizeLibraryName(dep.name));
    return Boolean(mounted && mounted.version === dep.version);
  });
  const mountedSig = Array.from(mountedLibraryMetadata.entries())
    .map(([k, v]) => `${k}@${v.version}`)
    .sort()
    .join(",");
  const sig = `${declared.map((d) => `${d.name}@${d.version}`).join(",")}|${mountedSig}`;
  if (allSatisfied) {
    lastSyncedDepsSigByUri.set(uri, sig);
    return;
  }
  if (lastSyncedDepsSigByUri.get(uri) === sig) return;
  const loaderCtx = getOrCreateLoaderContextImpl(host);
  const serverDistBase = host.getServerDistBase();
  if (!loaderCtx || !serverDistBase) return;
  const syncPromise = (async () => {
    try {
      const resolved = await resolveWorkspaceLibraryVersions(text, loaderCtx, uri, serverDistBase);
      lastSyncedDepsSigByUri.set(uri, sig);
      const swapped = resolved.filter((r) => r.swapped);
      if (swapped.length > 0) {
        const deps = host.getProjectDependenciesRef();
        const validationServiceRef = host.getValidationServiceRef();
        for (const dep of swapped) {
          const existingIdx = deps.findIndex((d) => d.name === dep.name);
          if (existingIdx >= 0) {
            deps[existingIdx] = { name: dep.name, version: dep.version };
          } else {
            deps.push({ name: dep.name, version: dep.version });
          }
          validationServiceRef?.markDependencyLoaded?.(dep.name, dep.version);
        }
        host.clearDiagramCache();
        host.sendProjectTreeChanged();
        for (const doc of host.documents.all()) {
          try {
            await validationServiceRef?.validateTextDocument?.(doc, { skipLibrarySync: true });
          } catch {
            // Best-effort re-validation after library version swap; continue with remaining documents.
          }
        }
      }
    } catch (err) {
      host.connection.console.warn(`[lsp] syncDocumentLibraryVersions failed for ${uri}: ${err}`);
    } finally {
      inflightLibrarySyncByUri.delete(uri);
    }
  })();
  inflightLibrarySyncByUri.set(uri, syncPromise);
  await syncPromise;
}

export function openModelicaDocsNeedMslImpl(documents: TextDocuments<TextDocument>): boolean {
  for (const doc of documents.all()) {
    const lang = (doc.languageId || "").toLowerCase();
    if (lang !== "modelica" && lang !== "modelscript" && !/\.(mo|msx)$/i.test(doc.uri)) {
      continue;
    }
    const text = doc.getText();
    if (/\bModelica\s*\./.test(text) || /\buses\s*\(\s*Modelica\b/.test(text) || /\bComplex\b/.test(text)) {
      return true;
    }
  }
  return false;
}

export async function ensureLanguageParserLoadedImpl(host: StdlibLoaderHost, languageIdOrUri: string): Promise<void> {
  const serverDistBase = host.getServerDistBase();
  if (serverDistBase) {
    host.setServerDistBase(serverDistBase);
  }
  const langId = host.resolveNormalizedLanguageId(languageIdOrUri);
  await ensureLazyLanguagePluginLoaded(langId, {
    workspaceManager: host.workspaceManager,
    parserService: host.parserService,
    connection: host.connection,
  });
  if (langId === "pscad" || langId === "pscx" || langId === "pslx") {
    await ensureStdlibForLanguageImpl(host, langId);
  } else if (langId === "sysml2" || langId === "sysml") {
    await ensureSysml2SnapshotHydrated(host);
  }
  const isNode = typeof process !== "undefined" && Boolean(process.versions?.node);
  if (!serverDistBase && !isNode) return;
  host.ensureSharedContext();
  if (!host.isParserReady(langId)) {
    const manifest = host.getManifest();
    let entry = manifest.find((m) => m.id.toLowerCase() === langId.toLowerCase());
    if (!entry) {
      const plugin = globalLanguageRegistry.getPluginById(langId);
      if (plugin) {
        entry = {
          id: plugin.id,
          wasm: `${plugin.id}.wasm`,
          displayName: plugin.name,
          extensions: plugin.extensions,
        };
      }
    }
    if (entry && (entry.wasm || entry.id)) {
      await loadSingleWasmEntryImpl(host, entry);
    }
  }
  if (host.isLazyLoadParsers()) {
    // Avoid eagerly downloading & unzipping the 21 MB Modelica Standard Library when remote
    // lookups + local stdlibs are disabled (e.g. docs sandbox) or no open file needs MSL.
    if (
      (langId === "modelica" || langId === "modelscript") &&
      ((host.isDisableRemoteLookups?.() && !host.isUseLocalMsl()) || !openModelicaDocsNeedMslImpl(host.documents))
    ) {
      return;
    }
    // Trigger stdlib loading in background if not already loaded, after parser is ready
    void ensureStdlibForLanguageImpl(host, langId);
  }
}

export async function initWasmParsersImpl(
  host: StdlibLoaderHost,
  extensionUri: string,
  validationService?: ValidationServiceRefLike,
  projectDependencies: { name: string; version: string }[] = [
    { name: "Modelica", version: "4.1.0" },
    { name: "SysML", version: "2026.3.0" },
  ],
  useLocalMsl = false,
  onParsersReady?: () => void,
  options?: { lazyLoadParsers?: boolean | undefined; initialLanguageId?: string | undefined } | undefined,
): Promise<void> {
  try {
    let serverDistBase = `${extensionUri}/server/dist`;
    host.connection.console.info(`[wasm-parser] extensionUri: ${extensionUri}`);
    host.connection.console.info(`[wasm-parser] serverDistBase: ${serverDistBase}`);

    if (!serverDistBase.startsWith("http://") && !serverDistBase.startsWith("https://")) {
      const origin = typeof self !== "undefined" ? self.location?.origin : undefined;
      if (origin && (origin.startsWith("http://") || origin.startsWith("https://"))) {
        serverDistBase = `${origin}/static/devextensions/server/dist`;
        host.connection.console.info(`[wasm-parser] Using fallback serverDistBase: ${serverDistBase}`);
      }
    }

    host.setServerDistBase(serverDistBase);
    (globalThis as { serverDistBase?: string }).serverDistBase = serverDistBase;
    host.setLazyLoadParsers(Boolean(options?.lazyLoadParsers));
    host.setUseLocalMsl(useLocalMsl);
    host.setValidationServiceRef(validationService ?? null);
    host.setProjectDependenciesRef(projectDependencies);
    host.ensureSharedContext();
    const loaderCtx = getOrCreateLoaderContextImpl(host);
    loaderCtx.serverDistBase = serverDistBase;

    host.connection.sendNotification("modelscript/status", {
      state: "loading",
      message: "Initializing this.parser...",
    });

    let manifest: WasmManifestEntry[] = [];
    try {
      const manifestUrl = `${serverDistBase}/languages-manifest.json`;
      if (typeof fetch !== "undefined") {
        const resp = await fetch(manifestUrl);
        if (resp.ok) {
          manifest = (await resp.json()) as WasmManifestEntry[];
        }
      }
    } catch (err) {
      host.connection.console.warn(
        `[ParserService] Failed to fetch languages-manifest.json: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    if (!manifest || manifest.length === 0) {
      manifest = host.getManifest();
    } else {
      host.setManifest(manifest);
    }

    if (host.isLazyLoadParsers()) {
      const initialTargets = new Set<string>();
      if (options?.initialLanguageId) {
        initialTargets.add(host.resolveNormalizedLanguageId(options.initialLanguageId));
      }
      for (const doc of host.documents.all()) {
        initialTargets.add(host.resolveNormalizedLanguageId(doc.languageId || doc.uri));
      }
      await Promise.all(
        Array.from(initialTargets).map(async (langId) => {
          const entry = manifest.find((m) => m.id.toLowerCase() === langId.toLowerCase());
          if (entry && (entry.wasm || entry.tables)) {
            await loadSingleWasmEntryImpl(host, entry);
          }
        }),
      );
    } else {
      await Promise.all(manifest.map((entry) => loadSingleWasmEntryImpl(host, entry)));
    }

    if (typeof onParsersReady === "function") {
      try {
        onParsersReady();
      } catch (cbErr) {
        host.connection.console.error(`[lsp] onParsersReady early callback error: ${cbErr}`);
      }
    }

    host.ensureSharedContext();

    // Register expected stdlib dependencies before early syntax validation so
    // unresolved-library diagnostics (e.g. Modelica.Units.SI / Modelica.*) are
    // suppressed until the stdlib finishes loading instead of flashing false errors.
    if (validationService && (!host.isDisableRemoteLookups?.() || host.isUseLocalMsl())) {
      const earlyTargets = new Set<string>();
      if (options?.initialLanguageId) {
        earlyTargets.add(host.resolveNormalizedLanguageId(options.initialLanguageId));
      }
      for (const doc of host.documents.all()) {
        earlyTargets.add(host.resolveNormalizedLanguageId(doc.languageId || doc.uri));
      }
      for (const dep of projectDependencies) {
        const shouldPredeclare =
          !host.isLazyLoadParsers() ||
          (dep.name === "Modelica" &&
            (earlyTargets.size === 0 || earlyTargets.has("modelica") || earlyTargets.has("modelscript"))) ||
          (dep.name === "SysML" &&
            (earlyTargets.size === 0 || earlyTargets.has("sysml2") || earlyTargets.has("sysml"))) ||
          (dep.name !== "Modelica" && dep.name !== "SysML");
        if (
          shouldPredeclare &&
          !validationService.declaredDependencies.some((d) => d.name === dep.name && d.version === dep.version)
        ) {
          validationService.declaredDependencies.push(dep);
        }
      }
    }

    host.connection.console.info(
      `[lsp] Parser ready. Early-validating ${host.documents.all().length} open documents for syntax errors.`,
    );
    for (const doc of host.documents.all()) {
      try {
        await validationService?.validateTextDocument?.(doc);
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        host.connection.console.warn(`[lsp] Early validation failed for ${doc.uri}: ${msg}`);
      }
    }

    const cacheStore = loaderCtx.cacheStore;
    const isNodeRuntime = typeof process !== "undefined" && Boolean(process.versions?.node);
    const MAX_MEMOS = isNodeRuntime ? 2_000_000 : 200_000;

    const shouldInitModelicaEngine =
      !host.isLazyLoadParsers() ||
      !options?.initialLanguageId ||
      ["modelica", "modelscript"].includes(host.resolveNormalizedLanguageId(options.initialLanguageId));
    if (shouldInitModelicaEngine) {
      try {
        const modelicaWs = host.workspaceManager.getWorkspaceIndex("modelica") as
          { getIndex?: (opts?: { eager?: boolean }) => SymbolIndex } | undefined;
        const unified = modelicaWs?.getIndex?.({ eager: true }) ?? host.workspaceManager.unifiedWorkspace?.getIndex?.();
        if (unified) {
          host.workspaceManager.setQueryEngine(
            "modelica",
            createModelicaQueryEngine(unified, { getText: () => null, getNode: () => null }, cacheStore, MAX_MEMOS),
          );
        }
      } catch (qeErr: unknown) {
        const msg = qeErr instanceof Error ? qeErr.message : String(qeErr);
        host.connection.console.warn(`[lsp] Failed to initialize Modelica QueryEngine: ${msg}`);
      }
      const modelicaEngine = host.workspaceManager.getQueryEngine("modelica");
      const sharedContext = host.getSharedContext();
      if (sharedContext) {
        sharedContext.queryEngine = modelicaEngine;
      }
      modelicaEngine?.updateTree(host.getSharedCstTreeWrapper());
    }

    if (typeof onParsersReady === "function") {
      try {
        onParsersReady();
      } catch (cbErr) {
        host.connection.console.error(`[lsp] onParsersReady callback error: ${cbErr}`);
      }
    }

    const sharedContext = host.getSharedContext();
    loaderCtx.globalWorkspaceIndex = host.workspaceManager.getWorkspaceIndex("modelica") ?? null;
    loaderCtx.sysml2WorkspaceIndex = host.workspaceManager.getWorkspaceIndex("sysml2") ?? null;
    loaderCtx.sysml2Parser = host.getParser("sysml2");
    loaderCtx.sharedContext = sharedContext;

    if (host.isLazyLoadParsers()) {
      const initialTargets = new Set<string>();
      if (options?.initialLanguageId) {
        initialTargets.add(host.resolveNormalizedLanguageId(options.initialLanguageId));
      }
      for (const doc of host.documents.all()) {
        initialTargets.add(host.resolveNormalizedLanguageId(doc.languageId || doc.uri));
      }
      const customDeps: { name: string; version: string }[] = [];
      for (const dep of projectDependencies) {
        if (dep.name === "Modelica") {
          if (initialTargets.size === 0 || initialTargets.has("modelica") || initialTargets.has("modelscript")) {
            initialTargets.add("modelica");
          }
        } else if (dep.name === "SysML") {
          if (initialTargets.size === 0 || initialTargets.has("sysml2") || initialTargets.has("sysml")) {
            initialTargets.add("sysml2");
          }
        } else {
          customDeps.push(dep);
        }
      }
      const stdlibPromises: Promise<void>[] = [];
      if (!host.isDisableRemoteLookups?.() || host.isUseLocalMsl()) {
        for (const langId of initialTargets) {
          if (langId === "modelica" || langId === "modelscript" || langId === "sysml2" || langId === "pscad") {
            stdlibPromises.push(ensureStdlibForLanguageImpl(host, langId));
          }
        }
      }
      for (const dep of customDeps) {
        if (validationService) {
          validationService.declaredDependencies.push(dep);
        }
        stdlibPromises.push(
          (async () => {
            try {
              await loadDependencyFromRegistry(dep, loaderCtx);
            } catch (err) {
              host.connection.console.warn(`[lsp] Failed to load custom dependency ${dep.name}@${dep.version}: ${err}`);
            } finally {
              if (validationService) {
                validationService.markDependencyLoaded(dep.name, dep.version);
              }
            }
          })(),
        );
      }
      if (stdlibPromises.length > 0) {
        void Promise.all(stdlibPromises).then(() => {
          host.sendProjectTreeChanged();
        });
      } else {
        host.sendProjectTreeChanged();
        host.connection.sendNotification("modelscript/status", {
          state: "ready",
          message: host.getReadyMessage(),
        });
      }
      return;
    }

    host.connection.sendNotification("modelscript/status", {
      state: "loading",
      message: "ModelScript (loading libraries...)",
    });

    if (validationService) {
      for (const dep of projectDependencies) {
        validationService.declaredDependencies.push(dep);
      }
    }

    const loadPromises = projectDependencies.map(async (dep) => {
      try {
        if (useLocalMsl && dep.name === "Modelica") {
          await loadMSL(serverDistBase, loaderCtx, dep.version);
        } else if (useLocalMsl && dep.name === "SysML" && dep.version === "2026.3.0") {
          await loadSysML2StandardLibrary(serverDistBase, loaderCtx);
        } else {
          try {
            await loadDependencyFromRegistry(dep, loaderCtx);
          } catch (regErr) {
            if (dep.name === "Modelica") {
              host.connection.console.warn(
                `[lsp] Registry load failed for Modelica, falling back to local MSL zip: ${regErr}`,
              );
              await loadMSL(serverDistBase, loaderCtx, dep.version, { skipRegistryRetry: true });
            } else if (dep.name === "SysML") {
              host.connection.console.warn(
                `[lsp] Registry load failed for SysML, falling back to local SysML zip: ${regErr}`,
              );
              await loadSysML2StandardLibrary(serverDistBase, loaderCtx);
            } else {
              throw regErr;
            }
          }
        }
        if (validationService) validationService.markDependencyLoaded(dep.name, dep.version);
      } catch (err) {
        host.connection.console.warn(`[lsp] Failed to load ${dep.name}@${dep.version}: ${err}`);
        if (validationService) validationService.markDependencyLoaded(dep.name, dep.version);
      }
    });

    await Promise.all(loadPromises);

    host.connection.console.info(`[lsp] Dependencies loaded. Re-validating open documents.`);
    clearIconCache();
    host.clearDiagramCache();

    const validationServiceRef = host.getValidationServiceRef();
    for (const doc of host.documents.all()) {
      const langId = (doc.languageId || "").toLowerCase();
      if (langId === "step" && doc.getText().length > 262_144) continue;
      try {
        await validationServiceRef?.validateTextDocument?.(doc);
      } catch (err) {
        host.connection.console.warn(`[lsp] Failed to validate open document on init: ${err}`);
      }
    }

    host.sendProjectTreeChanged();

    host.connection.sendNotification("modelscript/status", {
      state: "ready",
      message: host.getReadyMessage(),
    });
  } catch (e: unknown) {
    const stack = e instanceof Error ? (e.stack ?? "") : "";
    host.connection.console.error(`Failed to initialize WASM parsers: ${e}\n${stack}`);
    host.setParserReady(false);
    host.connection.sendNotification("modelscript/status", {
      state: "error",
      message: "Parser initialization failed",
    });
  }
}
