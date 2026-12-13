// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @fileoverview WebAssembly-Native Salsa Incremental Query Engine & QueryDB Bridge.
 *
 * Manages demand-driven memoized semantic queries (`instantiate`, `classInstance`,
 * `resolveSimpleName`, `variability`, `causality`, `effectiveModification`, and `lint__*` hooks)
 * over a `SymbolIndex` and `CSTTree` using the Salsa Red-Green verification algorithm
 * with early cut-off (backdating) and reverse-dependency invalidation.
 */

import { TaxonomyIndex } from "@modelscript/dsl";
import {
  defaultSymbolInteropRegistry,
  type SymbolInteropLibrary,
  type SymbolInteropRegistry,
} from "../interop/symbol_interop.js";
import {
  type CSTTree,
  type CycleInfo,
  Durability,
  type ExpressionEvaluator,
  getSymbolDomain,
  LanguageDomainId,
  type Memo,
  type ParityReport,
  type QueryCacheStore,
  type QueryDB,
  type QueryFn,
  type QueryHooks,
  type Revision,
  type ShapeBinding,
  type SpecializationArgs,
  type SymbolEntry,
  type SymbolId,
  type SymbolIndex,
} from "../runtime.js";
import { stableMemoCacheKey } from "./cache_store.js";
import { LinearRevisionStore } from "./linear_revision_store.js";
import {
  checkAlgebraicLoopsForSymbol,
  checkEquationBalanceForSymbol,
  computeGeometricShapeBinding,
  computePhysicalQuantityParity,
  type EquationHelperHost,
} from "./query_domain_helpers.js";
import {
  ensureFQNIndexedOnEngine,
  getCstNodeRangeFromEngine,
  getCstTextFromEngine,
} from "./query_engine/cst_access.js";
import { buildQueryDBFacade, type QueryDBEngineHost } from "./query_engine/db_facade.js";
import {
  deleteMemoFromState,
  disposeDocumentOnEngine,
  invalidateEngine,
  linkMemoReverseDeps as linkMemoReverseDepsHelper,
  markLintDirtyTransitive as markLintDirtyTransitiveHelper,
  unlinkMemoReverseDeps as unlinkMemoReverseDepsHelper,
  updateEngineIndex,
} from "./query_engine/invalidation.js";
import {
  type LintHost,
  registerLintHookOnMap,
  runAllLintsIncrementalAsync,
  runAllLintsSync,
  runLintsForSymbol,
  type RunLintsOptions,
} from "./query_engine/lint_runner.js";
import { crossDomainBindingOnEngine, resolvePolyglotSymbolOnEngine } from "./query_engine/polyglot_resolution.js";
import {
  computeSymbolFingerprint,
  type CorrespondenceIndexLike,
  DependencyTracker,
  isStdlibResourceId,
  type LintDiagnostic,
  type LintResult,
  QueryCancelledError,
  type QueryDependencyRecord,
  type QueryEngineInternalState,
  shallowEqual,
  stableStringifyArgs,
} from "./query_engine/types.js";

export type { RunLintsOptions } from "./query_engine/lint_runner.js";
export {
  QueryCancelledError,
  type CorrespondenceIndexLike,
  type CorrespondenceRecordLike,
  type LintDiagnostic,
  type LintResult,
  type QueryDependencyRecord,
} from "./query_engine/types.js";

/**
 * WebAssembly-native Salsa incremental query engine (`QueryEngine`).
 */
export class WasmQueryEngine {
  /** Monotonically increasing global revision counter incremented on every input invalidation. */
  public currentRevision: Revision = 0;
  /** Primary Salsa memoization table mapping 53-bit packed numeric query keys to cached `Memo` entries. */
  private memos = new Map<number, Memo>();
  /** Random unique identifier for this query engine instance (used for debugging and cache isolation). */
  public instanceId = Math.random();

  /** Next sequential integer ID to assign to a newly encountered query name. */
  private static nextQueryId = 1;
  /** Global intern table mapping query names (e.g. `"instantiate"`, `"variability"`) to compact integer IDs. */
  private static queryIds = new Map<string, number>();

  /** Returns or assigns a compact interned integer ID for `queryName`. */
  private getQueryId(queryName: string): number {
    let id = WasmQueryEngine.queryIds.get(queryName);
    if (id === undefined) {
      id = WasmQueryEngine.nextQueryId++;
      WasmQueryEngine.queryIds.set(queryName, id);
    }
    return id;
  }

  /** Next sequential collision-free numeric memo key ID allocated by this engine instance. */
  private nextMemoKeyId = 1;
  /** Two-level collision-free intern table for unparameterized queries: `queryId -> symbolId -> memoKeyId`. */
  private memoKeyByQuery = new Map<number, Map<SymbolId, number>>();
  /** Three-level collision-free intern table for parameterized queries: `queryId -> symbolId -> argsHash -> memoKeyId`. */
  private paramMemoKeyByQuery = new Map<number, Map<SymbolId, Map<string, number>>>();
  /** O(1) reverse lookup from `memoKeyId` to exact `SymbolId`. */
  private keySymbolIds = new Float64Array(256);

  /** Optional persistent external cache store (e.g. IndexedDB / disk cache) for preflight memo hydration. */
  private cacheStore?: QueryCacheStore | undefined;
  /** Maximum number of memoized query entries retained before eviction triggers. */
  private maxMemos: number;
  /** Trait-based interop registry for O(1) zero-allocation foreign symbol capability queries. */
  public interopRegistry: SymbolInteropRegistry = defaultSymbolInteropRegistry;

  /** Returns the registered `SymbolInteropLibrary` for `symbolId`'s 8-bit language domain, if any. */
  public getForeignSymbolInterop(symbolId: SymbolId): SymbolInteropLibrary | undefined {
    return this.interopRegistry.getForSymbol(symbolId);
  }

  /** Returns the `InteropTrait` bitmask for a foreign `symbolId` in O(1) without DTO allocation. */
  public getForeignSymbolTraits(symbolId: SymbolId, index?: SymbolIndex): number {
    return this.interopRegistry.getTraits(symbolId, index);
  }

  /** 3-tier Salsa durability last-changed revision table (`[Low, Medium, High]`). */
  private lastChangedAt: [Revision, Revision, Revision] = [0, 0, 0];
  /** Zero-GC dense typed-array SoA store for per-symbol revisions and durability overrides. */
  private revisionStore = new LinearRevisionStore();
  /** Pre-allocated reusable pool of `DependencyTracker` frames to eliminate per-`execute()` GC churn. */
  private trackerPool: DependencyTracker[] = [];
  /** Per-domain durability override table (defaults to `Durability.Low`). */
  private domainDurabilities = new Map<LanguageDomainId, Durability>();
  /** Global structure revision bumped whenever symbols are added or removed (tracks `db.allEntries()`). */
  private globalStructureRevision: Revision = 0;
  /** Set of active non-default polyglot domain IDs present in this workspace. */
  private activeDomains = new Set<number>();

  /** Optional synchronous cooperative cancellation check polled during `fetch` and `execute`. */
  private cancelCheck: (() => boolean) | null = null;
  private cancelPollCounter = 0;
  private cancelPollInterval = 64;

  /** Configures a synchronous cancellation predicate polled every `pollInterval` query steps (default 64). */
  public setCancellationChecker(fn: (() => boolean) | null, pollInterval = 64): void {
    this.cancelCheck = fn;
    this.cancelPollInterval = Math.max(1, pollInterval);
    this.cancelPollCounter = 0;
  }

  /** Polls the cooperative cancellation checker if configured, throwing `QueryCancelledError` when cancelled. */
  private checkCancelled(): void {
    if (this.cancelCheck && ++this.cancelPollCounter % this.cancelPollInterval === 0 && this.cancelCheck()) {
      throw new QueryCancelledError();
    }
  }

  /** Assigns a Salsa durability tier (`Low`, `Medium`, `High`) to a specific symbol input. */
  public setInputDurability(symbolId: SymbolId, durability: Durability): void {
    this.revisionStore.setDurability(symbolId, durability);
  }

  /** Returns the Salsa durability tier of a symbol input (auto-classifies stdlib resources as `High`). */
  public getInputDurability(symbolId: SymbolId): Durability {
    const explicit = this.revisionStore.getExplicitDurability(symbolId);
    if (explicit !== undefined) return explicit;
    const entry = this.index.symbols.get(symbolId);
    if (entry?.resourceId && isStdlibResourceId(entry.resourceId)) {
      return Durability.High;
    }
    const dom = getSymbolDomain(symbolId);
    if (dom !== LanguageDomainId.Default) {
      return this.domainDurabilities.get(dom) ?? Durability.Low;
    }
    return Durability.Low;
  }

  /** Assigns a Salsa durability tier to all symbols belonging to `resourceId` (e.g. `Durability.High` for MSL). */
  public setResourceDurability(resourceId: string, durability: Durability): void {
    const byRes = this.index.symbolsByResource?.get(resourceId);
    if (byRes) {
      for (const id of byRes) {
        this.revisionStore.setDurability(id, durability);
      }
      return;
    }
    for (const [id, entry] of this.index.symbols) {
      if (entry.resourceId === resourceId) {
        this.revisionStore.setDurability(id, durability);
      }
    }
  }

  /** Assigns a default Salsa durability tier to all symbols in a polyglot `LanguageDomainId`. */
  public setDomainDurability(domain: LanguageDomainId, durability: Durability): void {
    this.domainDurabilities.set(domain, durability);
  }

  /** Records that an input of durability `d` changed at `this.currentRevision`. */
  private bumpDurabilityRevision(d: Durability): void {
    for (let tier = Durability.Low; tier <= d; tier++) {
      this.lastChangedAt[tier] = this.currentRevision;
    }
  }

  /** Registers any non-default polyglot domain bit from `symbolId` in `activeDomains`. */
  private registerSymbolDomain(symbolId: SymbolId): void {
    if (symbolId > 0) {
      const dom = getSymbolDomain(symbolId);
      if (dom !== LanguageDomainId.Default) {
        this.activeDomains.add(dom);
      }
    }
  }

  /** Ontological taxonomy index for subtype and classification queries across polyglot domains. */
  public taxonomy: TaxonomyIndex = new TaxonomyIndex();

  /** Reverse dependency graph mapping each input `SymbolId` to the set of memo keys that read it. */
  private inputReverseDependencies = new Map<SymbolId, Set<number>>();
  /** Reverse dependency graph mapping symbol names to the set of memo keys that queried `byName(name)`. */
  private byNameReverseDependencies = new Map<string, Set<number>>();
  /** Revision table tracking when each symbol name's `byName` lookup set was last modified. */
  private byNameRevisions = new Map<string, Revision>();
  /** Snapshot of the last known name for each `SymbolId` to detect renames during `updateIndex`/`invalidate`. */
  private symbolNames = new Map<SymbolId, string>();
  /** Lightweight 32-bit structural fingerprint per `SymbolId` to detect in-place `updateIndex(this.index)` edits. */
  private symbolFingerprints = new Map<SymbolId, number>();
  /** Structured failure records from any `lint__*` hooks that threw during `runLints`. */
  private lintFailuresBySymbol = new Map<
    SymbolId,
    Array<{ symbolId: SymbolId; symbolName: string; lintName: string; message: string }>
  >();

  /** Optional cross-language TGG correspondence index linking symbols across polyglot domains. */
  private correspondenceIndex?: CorrespondenceIndexLike | undefined;
  /** Mapping from `SymbolId` to its slot index within `correspondenceIndex` for cascading staleness propagation. */
  private correspondenceSlotMap?: Map<SymbolId, number> | undefined;
  /** Reverse mapping from correspondence slot index to the set of `SymbolId`s sharing that slot (O(1) lookup). */
  private correspondenceSlotToSymbols?: Map<number, Set<SymbolId>> | undefined;
  /** Multi-slot map from SymbolId to all hypergraph slots it participates in. */
  private correspondenceSlotsBySymbol?: Map<SymbolId, Set<number>>;

  /** Lightweight telemetry counters for Salsa cache performance and invalidation analysis. */
  private stats = {
    fastHits: 0,
    durabilityHits: 0,
    deepVerifyHits: 0,
    backdateHits: 0,
    recomputes: 0,
    evictions: 0,
    cycles: 0,
  };

  /** Returns a snapshot of Salsa query engine telemetry counters. */
  public getStats(): {
    fastHits: number;
    durabilityHits: number;
    deepVerifyHits: number;
    backdateHits: number;
    recomputes: number;
    evictions: number;
    cycles: number;
    memoCount: number;
  } {
    return { ...this.stats, memoCount: this.memos.size };
  }

  /** Resets Salsa telemetry counters to zero. */
  public resetStats(): void {
    this.stats.fastHits = 0;
    this.stats.durabilityHits = 0;
    this.stats.deepVerifyHits = 0;
    this.stats.backdateHits = 0;
    this.stats.recomputes = 0;
    this.stats.evictions = 0;
    this.stats.cycles = 0;
  }

  /** Attaches a cross-language Triple Graph Grammar (TGG) correspondence index and optional symbol-to-slot map(s). */
  public setCorrespondenceIndex(
    corr: CorrespondenceIndexLike | undefined,
    slotMap?: Map<SymbolId, number>,
    slotsBySymbol?: Map<SymbolId, Set<number>>,
  ): void {
    this.correspondenceIndex = corr;
    if (slotsBySymbol) {
      this.correspondenceSlotsBySymbol = slotsBySymbol;
    }
    if (slotMap) {
      this.correspondenceSlotMap = slotMap;
      const rev = new Map<number, Set<SymbolId>>();
      if (slotsBySymbol && slotsBySymbol.size > 0) {
        for (const [symId, slots] of slotsBySymbol.entries()) {
          for (const slot of slots) {
            let set = rev.get(slot);
            if (!set) {
              set = new Set();
              rev.set(slot, set);
            }
            set.add(symId);
          }
        }
      } else {
        for (const [symId, slot] of slotMap.entries()) {
          let set = rev.get(slot);
          if (!set) {
            set = new Set();
            rev.set(slot, set);
          }
          set.add(symId);
        }
      }
      this.correspondenceSlotToSymbols = rev;
    }
    if (this.byNameReverseDependencies.has("__tgg_correspondence__")) {
      this.currentRevision++;
      this.invalidateByName("__tgg_correspondence__");
    }
  }

  /** Returns the currently attached cross-language TGG correspondence index, if any. */
  public getCorrespondenceIndex(): CorrespondenceIndexLike | undefined {
    return this.correspondenceIndex;
  }

  /** Associates a `SymbolId` with a slot index in the TGG correspondence index for cascading invalidation. */
  public mapSymbolToCorrespondenceSlot(symbolId: SymbolId, slot: number): void {
    if (!this.correspondenceSlotMap) {
      this.correspondenceSlotMap = new Map();
    }
    if (!this.correspondenceSlotToSymbols) {
      this.correspondenceSlotToSymbols = new Map();
    }
    const prevSlot = this.correspondenceSlotMap.get(symbolId);
    if (prevSlot !== undefined && prevSlot !== slot) {
      const prevSet = this.correspondenceSlotToSymbols.get(prevSlot);
      if (prevSet) {
        prevSet.delete(symbolId);
        if (prevSet.size === 0) this.correspondenceSlotToSymbols.delete(prevSlot);
      }
    }
    this.correspondenceSlotMap.set(symbolId, slot);
    let set = this.correspondenceSlotToSymbols.get(slot);
    if (!set) {
      set = new Set();
      this.correspondenceSlotToSymbols.set(slot, set);
    }
    set.add(symbolId);
  }

  /** Set of query names considered volatile whose memos can be bulk-purged via `flushVolatile()`. */
  public volatileQueryNames = new Set<string>([
    "arrayDimensions",
    "effectiveModification",
    "isProtected",
    "isFinal",
    "isEvaluate",
    "isOuter",
    "isInner",
    "isReplaceable",
    "isConnectorType",
    "flowPrefix",
    "causality",
    "variability",
    "classInstance",
    "resolvedArrayDimensions",
    "resolvedArrayDimensionAt",
    "resolvedDimParamValue",
    "cyclicDimensionInfo",
  ]);

  /** Marks a query name as volatile so its memoized results are cleared when `flushVolatile()` is called. */
  public markVolatile(queryName: string): void {
    this.volatileQueryNames.add(queryName);
  }

  /** Purges all memoized entries belonging to queries registered in `volatileQueryNames`. */
  public flushVolatile(): void {
    const volatileModIds = new Set<number>();
    for (const name of this.volatileQueryNames) {
      const id = WasmQueryEngine.queryIds.get(name);
      if (id !== undefined) volatileModIds.add(id % 1000);
    }
    if (volatileModIds.size === 0 && this.volatileQueryNames.size === 0) return;

    const toDelete: number[] = [];
    for (const [key, memo] of this.memos) {
      if (memo.queryName !== undefined) {
        if (this.volatileQueryNames.has(memo.queryName)) {
          toDelete.push(key);
        }
      } else {
        const queryId = Math.floor(key / 100000) % 1000;
        if (volatileModIds.has(queryId)) {
          toDelete.push(key);
        }
      }
    }
    const state = this.getInternalState();
    for (const key of toDelete) {
      deleteMemoFromState(state, key);
    }
  }

  /**
   * Purges all memoized query entries and reverse dependency tracking to bound memory.
   */
  public clearMemos(): void {
    this._queryDBCache = null;
    this._trackedDBCache = null;
    this.memos.clear();
    this.inputReverseDependencies.clear();
    this.byNameReverseDependencies.clear();
    this.queryReverseDependencies.clear();
    this.domainReverseDependencies.clear();
  }

  private queryReverseDependencies = new Map<number, Set<number>>();
  private domainReverseDependencies = new Map<LanguageDomainId, Set<number>>();

  /**
   * Invalidates all cached memos that depend on `byName(name)` lookups, advancing
   * the name's revision to `currentRevision` and marking dependent symbols dirty for re-linting.
   */
  public invalidateByName(name: string): void {
    if (!name) return;
    this._queryDBCache = null;
    this._trackedDBCache = null;
    this.byNameRevisions.set(name, this.currentRevision);
    const dependentKeys = this.byNameReverseDependencies.get(name);
    if (dependentKeys) {
      const keysCopy = Array.from(dependentKeys);
      const state = this.getInternalState();
      markLintDirtyTransitiveHelper(state, keysCopy);
      for (const key of keysCopy) {
        deleteMemoFromState(state, key);
      }
    }
  }

  /** Per-domain revision counter tracking modifications across polyglot `LanguageDomainId` partitions. */
  private domainRevisions = new Map<LanguageDomainId, Revision>();

  /** Returns the current revision number for a specific polyglot `LanguageDomainId`. */
  public getDomainRevision(domain: LanguageDomainId): Revision {
    return this.domainRevisions.get(domain) ?? 0;
  }

  /** Increments and returns the revision counter for a specific polyglot `LanguageDomainId`. */
  public incrementDomainRevision(domain: LanguageDomainId): Revision {
    const next = (this.domainRevisions.get(domain) ?? 0) + 1;
    this.domainRevisions.set(domain, next);
    return next;
  }

  /** Checks whether the specified `LanguageDomainId` has been modified since `sinceRevision`. */
  public hasDomainChanged(domain: LanguageDomainId, sinceRevision: Revision): boolean {
    return (this.domainRevisions.get(domain) ?? 0) > sinceRevision;
  }

  /** Bumps the global and domain revisions and marks all symbols in `domain` as modified at `currentRevision`. */
  public invalidateDomain(domain: LanguageDomainId): void {
    this._queryDBCache = null;
    this._trackedDBCache = null;
    this.currentRevision++;
    this.incrementDomainRevision(domain);
    this.bumpDurabilityRevision(this.domainDurabilities.get(domain) ?? Durability.Low);
    this.globalStructureRevision = this.currentRevision;
    const state = this.getInternalState();
    const domainDepKeys = this.domainReverseDependencies.get(domain);
    if (domainDepKeys) {
      markLintDirtyTransitiveHelper(state, domainDepKeys);
    }
    for (const id of this.index.symbols.keys()) {
      if (getSymbolDomain(id) === domain) {
        this.revisionStore.setRevision(id, this.currentRevision);
        for (const cacheDirtySet of this.dirtyLintSymbols.values()) {
          cacheDirtySet.add(id);
        }
        const depKeys = this.inputReverseDependencies.get(id);
        if (depKeys) {
          markLintDirtyTransitiveHelper(state, depKeys);
        }
      }
    }
  }

  /** Cached lint diagnostics grouped by resource URI (`"__all__"` or document URI) and `SymbolId`. */
  private lintCache = new Map<string, Map<SymbolId, LintDiagnostic[]>>();
  /** Set of `SymbolId`s whose cached lint results are dirty and require re-evaluation per resource key. */
  private dirtyLintSymbols = new Map<string, Set<SymbolId>>();
  /** Revision at which each resource URI's lint cache was last synchronized. */
  public lintCacheRevision = new Map<string, Revision>();

  /** Currently active dependency tracker collecting inputs and sub-queries during `execute()`. */
  private activeTracker: DependencyTracker | null = null;
  /** Call stack of currently executing queries used to detect and recover from dependency cycles. */
  private executionStack: {
    key: number;
    queryName: string;
    symbolId: SymbolId;
    inCycle: boolean;
    isCycleHead: boolean;
  }[] = [];
  /** Set of packed memo keys currently undergoing `deepVerify` to guard against verification cycles. */
  private activeVerifications = new Set<number>();
  /** Grammar rule name -> `QueryHooks` dispatch table registered for this language engine. */
  private hooksByRule: Map<string, QueryHooks>;

  // Virtual entry infrastructure (specialization)
  private virtualEntries = new Map<SymbolId, SymbolEntry>();
  private virtualChildrenOf = new Map<SymbolId, SymbolEntry[]>();
  private virtualsByBase = new Map<SymbolId, Set<SymbolId>>();
  private specializationArgs = new Map<SymbolId, SpecializationArgs>();
  private specializationBases = new Map<SymbolId, SymbolId>();
  private specializeCache = new Map<string, SymbolId>();
  private nextVirtualId: SymbolId = -1;

  /** Optional callback for evaluating constant/parameter AST expressions within `db.evaluate()`. */
  private evaluator: ExpressionEvaluator | null;
  /** Backing syntax tree (`CSTTree`) used to recover CST nodes and source text slices by byte range. */
  private tree: CSTTree | null;

  /**
   * Constructs a new `WasmQueryEngine` bound to a `SymbolIndex` and grammar rule `queryHooks` map.
   */
  constructor(
    public index: SymbolIndex,
    queryHooks: Map<string, QueryHooks>,
    options?: {
      evaluator?: ExpressionEvaluator | undefined;
      tree?: CSTTree | undefined;
      cacheStore?: QueryCacheStore | undefined;
      maxMemos?: number | undefined;
    },
  ) {
    this.hooksByRule = queryHooks;
    this.evaluator = options?.evaluator ?? null;
    this.tree = options?.tree ?? null;
    this.cacheStore = options?.cacheStore;
    this.maxMemos = options?.maxMemos ?? 2_000_000;

    for (const [id, entry] of this.index.symbols.entries()) {
      this.revisionStore.setRevision(id, 0);
      this.symbolNames.set(id, entry.name);
      if (!entry.resourceId || !isStdlibResourceId(entry.resourceId)) {
        this.symbolFingerprints.set(id, computeSymbolFingerprint(entry));
      }
      this.registerSymbolDomain(id);
    }
  }

  private getInternalState(): QueryEngineInternalState {
    /* eslint-disable-next-line @typescript-eslint/no-this-alias */
    const engine = this;
    return {
      get currentRevision() {
        return engine.currentRevision;
      },
      set currentRevision(v: Revision) {
        engine.currentRevision = v;
      },
      get globalStructureRevision() {
        return engine.globalStructureRevision;
      },
      set globalStructureRevision(v: Revision) {
        engine.globalStructureRevision = v;
      },
      get index() {
        return engine.index;
      },
      set index(v: SymbolIndex) {
        engine.index = v;
      },
      memos: this.memos,
      inputReverseDependencies: this.inputReverseDependencies,
      byNameReverseDependencies: this.byNameReverseDependencies,
      byNameRevisions: this.byNameRevisions,
      queryReverseDependencies: this.queryReverseDependencies,
      domainReverseDependencies: this.domainReverseDependencies,
      dirtyLintSymbols: this.dirtyLintSymbols,
      lintCache: this.lintCache,
      lintCacheRevision: this.lintCacheRevision,
      symbolNames: this.symbolNames,
      symbolFingerprints: this.symbolFingerprints,
      activeDomains: this.activeDomains,
      virtualEntries: this.virtualEntries,
      virtualsByBase: this.virtualsByBase,
      correspondenceIndex: this.correspondenceIndex,
      correspondenceSlotMap: this.correspondenceSlotMap,
      correspondenceSlotToSymbols: this.correspondenceSlotToSymbols,
      correspondenceSlotsBySymbol: this.correspondenceSlotsBySymbol,
      memoKey: (q, id, h) => engine.memoKey(q, id, h),
      symbolIdFromKey: (k) => engine.symbolIdFromKey(k),
      registerSymbolDomain: (id) => engine.registerSymbolDomain(id),
      setSymbolRevision: (id, r) => engine.revisionStore.setRevision(id, r),
      hasSymbolRevision: (id) => engine.revisionStore.hasRevision(id),
      getInputDurability: (id) => engine.getInputDurability(id),
      incrementDomainRevision: (d) => engine.incrementDomainRevision(d),
      bumpDurabilityRevision: (d) => engine.bumpDurabilityRevision(d),
      invalidateByName: (n) => engine.invalidateByName(n),
    };
  }

  private getLintHost(): LintHost {
    return {
      index: this.index,
      currentRevision: this.currentRevision,
      hooksByRule: this.hooksByRule,
      lintCache: this.lintCache,
      dirtyLintSymbols: this.dirtyLintSymbols,
      lintCacheRevision: this.lintCacheRevision,
      lintFailuresBySymbol: this.lintFailuresBySymbol,
      resolveEntry: (id) => this.resolveEntry(id),
      getCstNode: (id) => this.getCstNode(id),
      fetch: (q, id) => this.fetch(q, id),
      getQueryDB: () => this.toQueryDB(),
      runLintHookDirect: (hookKey, id) => this.runLintHookDirect(hookKey, id),
      checkCancelled: () => this.checkCancelled(),
    };
  }

  /** Executes a `lint__*` hook directly via the untracked `QueryDB` without allocating a Salsa memo or dependency tracker. */
  private runLintHookDirect(hookKey: string, symbolId: SymbolId): unknown {
    this.checkCancelled();
    const entry = this.resolveEntry(symbolId);
    if (!entry) return undefined;
    const hooks = this.hooksByRule.get(entry.ruleName);
    const rawQuery = hooks?.[hookKey];
    if (!rawQuery) return undefined;
    const queryFn: QueryFn | undefined =
      typeof rawQuery === "function" ? rawQuery : typeof rawQuery.execute === "function" ? rawQuery.execute : undefined;
    if (!queryFn) return undefined;
    return queryFn(this.toQueryDB(), entry);
  }

  /** Evicts a single memo entry using durability-aware LRU. */
  private evictOneMemo(): void {
    let victimKey: number | undefined;
    let lowestDurability = Durability.High + 1;
    let scanned = 0;
    for (const [k, m] of this.memos) {
      const dur = m.durability ?? Durability.Low;
      if (dur < lowestDurability) {
        lowestDurability = dur;
        victimKey = k;
        if (dur === Durability.Low) break;
      }
      if (++scanned >= 8) break;
    }
    if (victimKey !== undefined) {
      deleteMemoFromState(this.getInternalState(), victimKey);
      this.stats.evictions++;
    }
  }

  /** Returns the currently attached backing `CSTTree`, or `null` if none is set. */
  getTree(): CSTTree | null {
    return this.tree;
  }

  /** Updates the backing `CSTTree` used for CST node and text slice recovery. */
  setTree(tree: CSTTree | null): void {
    this._queryDBCache = null;
    this._trackedDBCache = null;
    this.tree = tree;
  }

  /** Returns the current global Salsa revision counter (`currentRevision`). */
  getRevision(): Revision {
    return this.currentRevision;
  }

  /** Returns the total number of memoized query entries currently stored in `memos`. */
  getMemoCount(): number {
    return this.memos.size;
  }

  /** Returns a shallow clone of the internal memoization map for snapshotting or persistence. */
  public dumpMemos(): Map<number, Memo> {
    return new Map(this.memos);
  }

  /** Hydrates pre-computed `Memo` entries into the internal memoization table. */
  public hydrateMemos(memos: Map<number, Memo>): void {
    const state = this.getInternalState();
    for (const [rawKey, rawMemo] of memos) {
      const key =
        rawMemo.queryName !== undefined && rawMemo.symbolId !== undefined
          ? this.memoKey(rawMemo.queryName, rawMemo.symbolId, rawMemo.argsHash)
          : rawKey;

      const memo: Memo =
        rawMemo.verified_at > this.currentRevision || rawMemo.changed_at > this.currentRevision
          ? {
              ...rawMemo,
              verified_at: Math.min(rawMemo.verified_at, this.currentRevision),
              changed_at: Math.min(rawMemo.changed_at, this.currentRevision),
            }
          : rawMemo;

      const prevMemo = this.memos.get(key);
      if (prevMemo) {
        unlinkMemoReverseDepsHelper(state, key, prevMemo);
      } else if (this.memos.size >= this.maxMemos) {
        this.evictOneMemo();
      }
      this.memos.set(key, memo);
      linkMemoReverseDepsHelper(state, key, memo);
    }
  }

  /** Looks up the raw `Memo` record for `(queryName, symbolId, argsHash)` without triggering evaluation. */
  public getMemoFor(queryName: string, symbolId: SymbolId, argsHash?: string): Memo | undefined {
    const key = this.memoKey(queryName, symbolId, argsHash);
    return this.memos.get(key);
  }

  /** Allocates a fresh collision-free sequential numeric memo key ID and records its `symbolId`. */
  private allocateMemoKeyId(symbolId: SymbolId): number {
    const id = this.nextMemoKeyId++;
    if (id >= this.keySymbolIds.length) {
      const next = new Float64Array(this.keySymbolIds.length * 2);
      next.set(this.keySymbolIds);
      this.keySymbolIds = next;
    }
    this.keySymbolIds[id] = symbolId;
    return id;
  }

  /** Returns a collision-free numeric key for `(queryName, symbolId, argsHash)`. */
  public memoKey(queryName: string, symbolId: SymbolId, argsHash?: string): number {
    const qId = this.getQueryId(queryName);
    if (!argsHash) {
      let bySym = this.memoKeyByQuery.get(qId);
      if (!bySym) {
        bySym = new Map<SymbolId, number>();
        this.memoKeyByQuery.set(qId, bySym);
      }
      let key = bySym.get(symbolId);
      if (key === undefined) {
        key = this.allocateMemoKeyId(symbolId);
        bySym.set(symbolId, key);
      }
      return key;
    }

    let bySym = this.paramMemoKeyByQuery.get(qId);
    if (!bySym) {
      bySym = new Map<SymbolId, Map<string, number>>();
      this.paramMemoKeyByQuery.set(qId, bySym);
    }
    let byArgs = bySym.get(symbolId);
    if (!byArgs) {
      byArgs = new Map<string, number>();
      bySym.set(symbolId, byArgs);
    }
    let key = byArgs.get(argsHash);
    if (key === undefined) {
      key = this.allocateMemoKeyId(symbolId);
      byArgs.set(argsHash, key);
    }
    return key;
  }

  /** Returns the exact `SymbolId` associated with `key` in O(1). */
  private symbolIdFromKey(key: number): SymbolId {
    if (key > 0 && key < this.nextMemoKeyId) {
      return this.keySymbolIds[key]!;
    }
    const compactSym = Math.floor(key / 100_000_000);
    const domain = Math.floor(compactSym / 500_000);
    const localSeq = compactSym % 500_000;
    const absSymbolId = domain > 0 ? (((domain & 0x7f) << 24) | localSeq) >>> 0 : localSeq;
    const signBit = key % 10;
    return signBit === 1 ? -absSymbolId : absSymbolId;
  }

  /** Resolves a `SymbolId` (either a regular indexed ID or a negative virtual specialized ID) to its `SymbolEntry`. */
  public resolveEntry(id: SymbolId): SymbolEntry | undefined {
    const resolvedId: SymbolId =
      typeof id === "object" && id !== null && "id" in (id as object) ? (id as unknown as { id: SymbolId }).id : id;
    if (resolvedId < 0) {
      return this.virtualEntries.get(resolvedId) ?? this.index.symbols.get(resolvedId);
    }
    return this.index.symbols.get(resolvedId);
  }

  /** Iterates over all symbol entries in both the primary `SymbolIndex` and the specialized `virtualEntries` table. */
  public *allEntries(): IterableIterator<SymbolEntry> {
    for (const entry of this.index.symbols.values()) {
      yield entry;
    }
    for (const entry of this.virtualEntries.values()) {
      yield entry;
    }
  }

  /** Extracts raw source text for the character span `[startOffset, endOffset]` from the backing CST or document store. */
  public getCstText(startOffset: number, endOffset: number, entry?: SymbolEntry): string | null {
    return getCstTextFromEngine(this.tree, this.index, startOffset, endOffset, entry);
  }

  /** Recovers the linear CST node corresponding to `id`'s recorded offset range. */
  public getCstNode(id: SymbolId): unknown | null {
    const entry = this.resolveEntry(id);
    if (!entry) return null;
    return this.getCstNodeRange(entry.startOffset, entry.endOffset, entry);
  }

  /** Recovers the smallest CST node enclosing `[startOffset, endOffset]` from the backing syntax tree. */
  public getCstNodeRange(startOffset: number, endOffset: number, entry?: SymbolEntry): unknown | null {
    return getCstNodeRangeFromEngine(this.tree, this.index, startOffset, endOffset, entry);
  }

  /** Alias for `getCstText` conforming to the `QueryDB` interface. */
  public cstText(startOffset: number, endOffset: number, entry?: SymbolEntry): string | null {
    return this.getCstText(startOffset, endOffset, entry);
  }

  /** Alias for `getCstNode` conforming to the `QueryDB` interface. */
  public cstNode(id: SymbolId): unknown | null {
    return this.getCstNode(id);
  }

  /** Alias for `getCstNodeRange` conforming to the `QueryDB` interface. */
  public cstNodeRange(startOffset: number, endOffset: number, entry?: SymbolEntry): unknown | null {
    return this.getCstNodeRange(startOffset, endOffset, entry);
  }

  /** Evaluates or fetches the memoized result of `queryName` for `id`. */
  public query<T = unknown>(queryName: string, id: SymbolId): T {
    return this.fetch(queryName, id) as T;
  }

  /** Evaluates or fetches the memoized result of a parameterized query `queryName` for `id` with `args`. */
  public queryWith<T = unknown>(
    queryName: string,
    id: SymbolId,
    args: Record<string, unknown>,
    hashOverride?: string,
  ): T {
    const argsHash = stableStringifyArgs(args, hashOverride);
    return this.fetch(queryName, id, argsHash, args) as T;
  }

  /**
   * Evaluates or retrieves the memoized 3D formal verification overlay for a class/component symbol.
   */
  public verification3DOverlay<T = unknown>(symbolId: SymbolId): T {
    return this.query<T>("verification3DOverlay", symbolId);
  }

  /** Replaces the backing syntax tree reference (`this.tree`). */
  public updateTree(tree: CSTTree | null): void {
    this._queryDBCache = null;
    this._trackedDBCache = null;
    this.tree = tree;
  }

  /** Updates the backing `SymbolIndex` after a workspace re-index and triggers incremental Salsa invalidation. */
  public updateIndex(
    newIndex: SymbolIndex,
    _resourceId?: string,
    explicitChangedIds?: Set<SymbolId>,
    structuralChangedIds?: Set<SymbolId>,
    explicitChangedNames?: Set<string>,
  ): void {
    this._queryDBCache = null;
    this._trackedDBCache = null;
    updateEngineIndex(
      this.getInternalState(),
      newIndex,
      explicitChangedIds,
      structuralChangedIds,
      explicitChangedNames,
    );
  }

  /** Pre-warms the memoization table for a batch of `symbolIds` and `queryNames`. */
  public async preflight(symbolIds: SymbolId[], queryNames?: string[]): Promise<void> {
    if (this.cacheStore && queryNames && queryNames.length > 0 && symbolIds.length > 0) {
      const keys: number[] = [];
      for (const id of symbolIds) {
        for (const q of queryNames) {
          keys.push(stableMemoCacheKey(q, id));
        }
      }
      try {
        const cached = await this.cacheStore.getMemos(keys);
        if (cached && cached.size > 0) {
          this.hydrateMemos(cached);
        }
      } catch {
        /* ignore cache preflight errors */
      }
    }

    for (const id of symbolIds) {
      if (queryNames) {
        for (const q of queryNames) {
          try {
            this.fetch(q, id);
          } catch {
            // Speculative warmup query; errors will surface on explicit demand
          }
        }
      }
    }
  }

  /** Advances `currentRevision` and propagates invalidations through reverse dependency graphs. */
  public invalidate(
    changedSymbolIds: Set<SymbolId> | SymbolId[],
    structuralChangedIds?: Set<SymbolId>,
    changedNames?: Set<string>,
  ): void {
    this._queryDBCache = null;
    this._trackedDBCache = null;
    invalidateEngine(this.getInternalState(), changedSymbolIds, structuralChangedIds, changedNames);
  }

  /** Replaces `this.index` with `newIndex` and immediately invalidates `changedSymbolIds`. */
  public swapIndex(newIndex: SymbolIndex, changedSymbolIds: Set<SymbolId>, structuralChangedIds?: Set<SymbolId>): void {
    this._queryDBCache = null;
    this._trackedDBCache = null;
    this.index = newIndex;
    if (structuralChangedIds) {
      this.invalidate(changedSymbolIds, structuralChangedIds);
    } else {
      this.invalidate(changedSymbolIds);
    }
  }

  /** Returns any structured failure records collected from throwing `lint__*` hooks. */
  public getLintFailures(): Array<{ symbolId: SymbolId; symbolName: string; lintName: string; message: string }> {
    const out: Array<{ symbolId: SymbolId; symbolName: string; lintName: string; message: string }> = [];
    for (const items of this.lintFailuresBySymbol.values()) {
      out.push(...items);
    }
    return out;
  }

  /** Clears recorded lint hook failure records (optionally for a specific symbol). */
  public clearLintFailures(symbolId?: SymbolId): void {
    if (symbolId !== undefined) {
      this.lintFailuresBySymbol.delete(symbolId);
    } else {
      this.lintFailuresBySymbol.clear();
    }
  }

  /** Executes registered `lint__*` query hooks (or those matching `options`) for `symbolId`'s grammar rule and returns their raw `LintResult`s. */
  public runLints(symbolId: SymbolId, options?: RunLintsOptions): { lintName: string; result: LintResult }[] {
    return runLintsForSymbol(this.getLintHost(), symbolId, options);
  }

  /** Standard prefix (`"lint__"`) identifying semantic linter hooks in `QueryHooks`. */
  static readonly LINT_PREFIX = "lint__";

  /** Registers an incremental lint hook for a specific AST rule or grammar construct. */
  public registerLintHook(ruleName: string, lintName: string, fn: QueryFn): void {
    registerLintHookOnMap(this.hooksByRule, ruleName, lintName, fn);
  }

  /** Synchronously runs registered `lint__*` hooks across all symbols (or `resourceId`). */
  public runAllLints(resourceId?: string, options?: RunLintsOptions): LintDiagnostic[] {
    return runAllLintsSync(this.getLintHost(), resourceId, options);
  }

  /** Incrementally evaluates dirty `lint__*` hooks asynchronously with cooperative yielding. */
  public async runAllLintsAsync(
    resourceId?: string,
    yieldFn?: () => Promise<boolean>,
    viewportRange?: {
      startOffset?: number | undefined;
      endOffset?: number | undefined;
    },
    options?: RunLintsOptions,
  ): Promise<LintDiagnostic[]> {
    return runAllLintsIncrementalAsync(this.getLintHost(), resourceId, yieldFn, viewportRange, options);
  }

  /** Purges cached diagnostics and dirty sets for a closed or deleted document. */
  public disposeDocument(resourceId: string): void {
    this._queryDBCache = null;
    this._trackedDBCache = null;
    disposeDocumentOnEngine(this.getInternalState(), resourceId);
    const norm = (u: string) => u.replace(/^([a-z0-9+-]+):\/{0,3}/i, "$1:///");
    const targetNorm = norm(resourceId);
    for (const key of Array.from(this.lintCache.keys())) {
      if (key.startsWith(`${resourceId}::`) || key.startsWith(`${targetNorm}::`)) {
        this.lintCache.delete(key);
        this.dirtyLintSymbols.delete(key);
        this.lintCacheRevision.delete(key);
      }
    }
  }

  private getEquationHelperHost(): EquationHelperHost {
    return {
      index: this.index,
      resolveEntry: (id) => this.resolveEntry(id),
      getCstNode: (id) => this.getCstNode(id),
      hasHook: (ruleName, queryName) => Boolean(this.hooksByRule.get(ruleName)?.[queryName]),
      query: <T = unknown>(queryName: string, id: SymbolId) => this.fetch(queryName, id) as T,
    };
  }

  /** Evaluates bipartite structural equation balancing for a symbol. */
  public checkEquationBalance(symbolId: SymbolId): {
    isBalanced: boolean;
    varCount: number;
    eqCount: number;
    difference: number;
    status: "balanced" | "under-determined" | "over-determined";
  } {
    return checkEquationBalanceForSymbol(this.getEquationHelperHost(), symbolId);
  }

  /** Computes strongly connected components (algebraic loops) for equations in a symbol. */
  public checkAlgebraicLoops(symbolId: SymbolId): {
    hasLoops: boolean;
    loopCount: number;
    loops: { size: number; vars: string[] }[];
  } {
    return checkAlgebraicLoopsForSymbol(this.getEquationHelperHost(), symbolId);
  }

  // -- Salsa 3.0 Query Execution --

  /** Entry point of the Salsa `fetch -> deepVerify -> execute -> backdate` pipeline. */
  private fetch(queryName: string, symbolId: SymbolId, argsHash?: string, args?: Record<string, unknown>): unknown {
    this.checkCancelled();
    const key = this.memoKey(queryName, symbolId, argsHash);

    if (this.activeTracker) {
      this.activeTracker.recordQuery(queryName, symbolId, argsHash, key, args);
    }

    const memo = this.memos.get(key);

    if (memo && memo.verified_at === this.currentRevision) {
      if (this.memos.size >= this.maxMemos * 0.75) {
        this.memos.delete(key);
        this.memos.set(key, memo);
      }
      this.stats.fastHits++;
      return memo.value;
    }

    if (memo && memo.durability !== undefined && this.lastChangedAt[memo.durability] <= memo.verified_at) {
      memo.verified_at = this.currentRevision;
      if (this.memos.size >= this.maxMemos * 0.75) {
        this.memos.delete(key);
        this.memos.set(key, memo);
      }
      this.stats.durabilityHits++;
      return memo.value;
    }

    if (memo && this.deepVerify(memo, key)) {
      memo.verified_at = this.currentRevision;
      if (this.memos.size >= this.maxMemos * 0.75) {
        this.memos.delete(key);
        this.memos.set(key, memo);
      }
      this.stats.deepVerifyHits++;
      return memo.value;
    }

    return this.execute(queryName, symbolId, argsHash, args);
  }

  /** Salsa deep verification step. */
  private deepVerify(memo: Memo, memoKey: number): boolean {
    if (this.activeVerifications.has(memoKey)) return false;
    this.activeVerifications.add(memoKey);
    const prevTracker = this.activeTracker;
    this.activeTracker = null;
    try {
      const verifiedAt = memo.verified_at;

      if (memo.readsAllEntries && this.globalStructureRevision > verifiedAt) {
        return false;
      }

      if (memo.inputs && this.revisionStore.hasAnyInputChangedSince(memo.inputs, verifiedAt)) {
        return false;
      }

      if (memo.byNames) {
        const byNames = memo.byNames;
        const len = byNames.length;
        for (let i = 0; i < len; i++) {
          const rev = this.byNameRevisions.get(byNames[i]!) ?? 0;
          if (rev > verifiedAt) return false;
        }
      }

      if (memo.domains) {
        const domains = memo.domains;
        const len = domains.length;
        for (let i = 0; i < len; i++) {
          const rev = this.domainRevisions.get(domains[i]!) ?? 0;
          if (rev > verifiedAt) return false;
        }
      }

      if (memo.queries) {
        const queries = memo.queries;
        const len = queries.length;
        for (let i = 0; i < len; i++) {
          const dep = queries[i]!;
          const depKey = dep.key ?? this.memoKey(dep.queryName, dep.symbolId, dep.argsHash);
          for (let s = 0; s < this.executionStack.length; s++) {
            if (this.executionStack[s]!.key === depKey) return false;
          }
          try {
            this.fetch(dep.queryName, dep.symbolId, dep.argsHash, dep.args);
          } catch (e) {
            if (e instanceof QueryCancelledError) throw e;
            return false;
          }
          const depMemo = this.memos.get(depKey);
          if (!depMemo) return false;
          if (depMemo.changed_at > verifiedAt) return false;
        }
      }

      return true;
    } finally {
      this.activeTracker = prevTracker;
      this.activeVerifications.delete(memoKey);
    }
  }

  /** Executes a query hook for `(queryName, symbolId, args)`, capturing dependencies and backdating. */
  private execute(queryName: string, symbolId: SymbolId, argsHash?: string, args?: Record<string, unknown>): unknown {
    this.checkCancelled();
    const entry = this.resolveEntry(symbolId);
    if (!entry) return undefined;

    const hooks =
      this.hooksByRule.get(entry.ruleName) ??
      (!queryName.startsWith("lint__") ? this.hooksByRule.get(`@kind:${entry.kind}`) : undefined);
    const rawQuery = hooks?.[queryName];
    if (!rawQuery) return undefined;
    const queryFn: QueryFn | undefined =
      typeof rawQuery === "function" ? rawQuery : typeof rawQuery.execute === "function" ? rawQuery.execute : undefined;
    if (!queryFn) return undefined;

    const key = this.memoKey(queryName, symbolId, argsHash);

    for (let i = 0; i < this.executionStack.length; i++) {
      const frame = this.executionStack[i]!;
      if (frame.key === key) {
        this.stats.cycles++;
        frame.isCycleHead = true;
        for (let j = i; j < this.executionStack.length; j++) {
          this.executionStack[j]!.inCycle = true;
        }
        type ExtendedCycleRecoveryFn = (
          cycle: CycleInfo & QueryDB,
          self: SymbolEntry,
          args?: Record<string, unknown>,
        ) => unknown;
        const recoveryFn: ExtendedCycleRecoveryFn | undefined =
          typeof rawQuery === "object" && rawQuery !== null && typeof rawQuery.recovery === "function"
            ? (rawQuery.recovery as ExtendedCycleRecoveryFn)
            : undefined;
        if (recoveryFn) {
          const participants = [
            ...this.executionStack.slice(i).map((f) => ({ queryName: f.queryName, symbolId: f.symbolId })),
            { queryName, symbolId },
          ];
          const savedTracker = this.activeTracker;
          this.activeTracker = null;
          try {
            const cycleDb = Object.assign(Object.create(this.createTrackedDB()), { participants }) as CycleInfo &
              QueryDB;
            return recoveryFn(cycleDb, entry, args);
          } finally {
            this.activeTracker = savedTracker;
          }
        }
        return undefined;
      }
    }

    const execFrame = { key, queryName, symbolId, inCycle: false, isCycleHead: false };
    this.executionStack.push(execFrame);
    const prevTracker = this.activeTracker;
    const tracker = this.trackerPool.pop() ?? new DependencyTracker();
    tracker.reset();
    this.activeTracker = tracker;

    let result: unknown;
    let inputs: Int32Array | undefined;
    let queries: QueryDependencyRecord[] | undefined;
    let byNames: string[] | undefined;
    let domains: LanguageDomainId[] | undefined;
    let baseDurability: Durability = Durability.High;
    let readsAllEntries = false;
    try {
      const db = this.createTrackedDB();
      result = queryFn(db, entry, args);

      this.stats.recomputes++;

      if (execFrame.inCycle) {
        return result;
      }

      if (!tracker.hasInputs() && !tracker.queries && !tracker.byNames && !tracker.domains) {
        tracker.recordInput(symbolId);
      }

      inputs = tracker.finishInputs();
      queries = tracker.queries;
      byNames = tracker.byNames;
      domains = tracker.domains;
      baseDurability = tracker.durability;
      readsAllEntries = tracker.readsAllEntries;
    } finally {
      this.activeTracker = prevTracker;
      this.executionStack.pop();
      tracker.reset();
      if (this.trackerPool.length < 64) {
        this.trackerPool.push(tracker);
      }
    }

    const oldMemo = this.memos.get(key);
    let changedAt = this.currentRevision;
    if (oldMemo && shallowEqual(oldMemo.value, result)) {
      changedAt = oldMemo.changed_at;
      this.stats.backdateHits++;
    }

    let durability: Durability = baseDurability;
    if (durability > Durability.Low && inputs) {
      for (let i = 0; i < inputs.length; i++) {
        const d = this.getInputDurability(inputs[i]!);
        if (d < durability) {
          durability = d;
          if (durability === Durability.Low) break;
        }
      }
    }
    if (durability > Durability.Low && domains) {
      for (const dom of domains) {
        const d = this.domainDurabilities.get(dom) ?? Durability.Low;
        if (d < durability) {
          durability = d;
          if (durability === Durability.Low) break;
        }
      }
    }
    if (durability > Durability.Low && queries) {
      for (const q of queries) {
        const depKey = q.key ?? this.memoKey(q.queryName, q.symbolId, q.argsHash);
        const depDur = this.memos.get(depKey)?.durability ?? Durability.Low;
        if (depDur < durability) {
          durability = depDur;
          if (durability === Durability.Low) break;
        }
      }
    }

    const memo: Memo = {
      value: result,
      verified_at: this.currentRevision,
      changed_at: changedAt,
      durability,
      readsAllEntries: readsAllEntries || undefined,
      queryName,
      symbolId,
      argsHash,
      inputs,
      queries,
      byNames,
      domains,
    };

    const state = this.getInternalState();
    const prevMemo = this.memos.get(key);
    if (prevMemo) {
      unlinkMemoReverseDepsHelper(state, key, prevMemo);
    }
    if (!prevMemo && this.memos.size >= this.maxMemos) {
      this.evictOneMemo();
    }
    this.memos.set(key, memo);
    linkMemoReverseDepsHelper(state, key, memo);

    return result;
  }

  /** Shared helper to create or retrieve a specialized virtual symbol entry and maintain reverse indices. */
  private specializeSymbol<T = unknown>(baseId: SymbolId, args: SpecializationArgs<T>): SymbolId {
    const cacheKey = `${baseId}:${args.hash}`;
    const existing = this.specializeCache.get(cacheKey);
    if (existing !== undefined) return existing;

    const base = this.resolveEntry(baseId);
    if (!base) throw new Error(`Cannot specialize unknown symbol ${baseId}`);

    const virtualId = this.nextVirtualId--;
    const virtualEntry: SymbolEntry = {
      ...base,
      id: virtualId,
      startOffset: base.startOffset,
      endOffset: base.endOffset,
      metadata: { ...base.metadata },
    };

    this.virtualEntries.set(virtualId, virtualEntry);
    if (virtualEntry.parentId !== null) {
      let list = this.virtualChildrenOf.get(virtualEntry.parentId);
      if (!list) {
        list = [];
        this.virtualChildrenOf.set(virtualEntry.parentId, list);
      }
      list.push(virtualEntry);
    }
    let byBase = this.virtualsByBase.get(baseId);
    if (!byBase) {
      byBase = new Set();
      this.virtualsByBase.set(baseId, byBase);
    }
    byBase.add(virtualId);

    this.specializationArgs.set(virtualId, args as SpecializationArgs);
    this.specializationBases.set(virtualId, baseId);
    this.specializeCache.set(cacheKey, virtualId);
    this.revisionStore.setRevision(virtualId, this.currentRevision);

    return virtualId;
  }

  private _trackedDBCache: QueryDB | null = null;
  private _queryDBCache: QueryDB | null = null;

  private getQueryDBHost(): QueryDBEngineHost {
    /* eslint-disable-next-line @typescript-eslint/no-this-alias */
    const engine = this;
    return {
      get currentRevision() {
        return engine.currentRevision;
      },
      get index() {
        return engine.index;
      },
      get activeTracker() {
        return engine.activeTracker;
      },
      evaluator: this.evaluator,
      taxonomy: this.taxonomy,
      specializationBases: this.specializationBases,
      specializationArgs: this.specializationArgs,
      virtualChildrenOf: this.virtualChildrenOf,
      ensureFQNIndexed: (fqn) => engine.ensureFQNIndexed(fqn),
      resolveEntry: (id) => engine.resolveEntry(id),
      allEntries: () => engine.allEntries(),
      fetch: (q, id, h, a) => engine.fetch(q, id, h, a),
      resolvePolyglotSymbol: (fqn, dom) => engine.resolvePolyglotSymbol(fqn, dom),
      crossDomainBinding: (id) => engine.crossDomainBinding(id),
      physicalQuantityParity: (mId, sId) => engine.physicalQuantityParity(mId, sId),
      geometricShapeBinding: (cId, fId) => engine.geometricShapeBinding(cId, fId),
      getDomainRevision: (dom) => engine.getDomainRevision(dom),
      hasDomainChanged: (dom, rev) => engine.hasDomainChanged(dom, rev),
      specializeSymbol: (baseId, args) => engine.specializeSymbol(baseId, args),
      getCstText: (s, e, entry) => engine.getCstText(s, e, entry),
      getCstNode: (id) => engine.getCstNode(id),
      getCstNodeRange: (s, e, entry) => engine.getCstNodeRange(s, e, entry),
      verification3DOverlay: <T = unknown>(id: SymbolId) => engine.verification3DOverlay<T>(id),
      flushVolatile: () => engine.flushVolatile(),
      clearMemos: () => engine.clearMemos(),
    };
  }

  private createTrackedDB(): QueryDB {
    if (this._trackedDBCache) return this._trackedDBCache;
    const db = buildQueryDBFacade(this.getQueryDBHost(), true);
    this._trackedDBCache = db;
    return db;
  }

  /** Ensures that all lazy-loaded workspace files along the package hierarchy of `fqn` have been indexed. */
  public ensureFQNIndexed(fqn: string): void {
    ensureFQNIndexedOnEngine(this.index, fqn, (changedIds, structIds) => this.invalidate(changedIds, structIds));
  }

  /** Resolves a cross-language symbol reference to its `SymbolId`. */
  public resolvePolyglotSymbol(fqn: string, targetDomain?: LanguageDomainId): SymbolId | null {
    return resolvePolyglotSymbolOnEngine(
      {
        index: this.index,
        correspondenceIndex: this.correspondenceIndex,
        correspondenceSlotMap: this.correspondenceSlotMap,
        correspondenceSlotToSymbols: this.correspondenceSlotToSymbols,
        resolveEntry: (id) => this.resolveEntry(id),
        allEntries: () => this.allEntries(),
      },
      fqn,
      targetDomain,
    );
  }

  /** Returns all cross-domain counterpart `SymbolId`s bound to `symbolId`. */
  public crossDomainBinding(symbolId: SymbolId): SymbolId[] {
    return crossDomainBindingOnEngine(
      {
        index: this.index,
        correspondenceIndex: this.correspondenceIndex,
        correspondenceSlotMap: this.correspondenceSlotMap,
        correspondenceSlotToSymbols: this.correspondenceSlotToSymbols,
        resolveEntry: (id) => this.resolveEntry(id),
        allEntries: () => this.allEntries(),
      },
      symbolId,
    );
  }

  /** Verifies dimensional, unit, and type compatibility between a Modelica variable symbol and a SysML v2 attribute symbol. */
  public physicalQuantityParity(modelicaVarId: SymbolId, sysmlAttrId: SymbolId): ParityReport {
    return computePhysicalQuantityParity(this.resolveEntry(modelicaVarId), this.resolveEntry(sysmlAttrId));
  }

  /** Computes the geometric shape and mesh binding summary between a CAD solid symbol and an FEA mesh symbol. */
  public geometricShapeBinding(cadSymbolId: SymbolId, feaMeshId: SymbolId): ShapeBinding {
    return computeGeometricShapeBinding(
      cadSymbolId,
      feaMeshId,
      this.resolveEntry(cadSymbolId),
      this.resolveEntry(feaMeshId),
    );
  }

  /** Returns a cached, untracked `QueryDB` facade suitable for external consumers. */
  public toQueryDB(): QueryDB {
    if (this._queryDBCache) return this._queryDBCache;
    const db = buildQueryDBFacade(this.getQueryDBHost(), false);
    this._queryDBCache = db;
    return db;
  }
}

/** Canonical `QueryEngine` value alias for `WasmQueryEngine`. */
export const QueryEngine = WasmQueryEngine;
/** Canonical `QueryEngine` type alias for `WasmQueryEngine`. */
export type QueryEngine = WasmQueryEngine;
