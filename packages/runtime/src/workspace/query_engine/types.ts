// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  Durability,
  LanguageDomainId,
  type Memo,
  type Revision,
  type SymbolEntry,
  type SymbolId,
  type SymbolIndex,
} from "../../runtime.js";

/**
 * Secondary source location attached to a semantic lint diagnostic.
 */
export interface LintRelatedLocation {
  /** Explanation of why this related location is relevant. */
  message: string;
  /** Optional target document URI. */
  uri?: string | undefined;
  /** Optional start character offset. */
  startOffset?: number | undefined;
  /** Optional end character offset. */
  endOffset?: number | undefined;
  /** Optional 1-indexed start line. */
  line?: number | undefined;
  /** Optional 1-indexed start column. */
  col?: number | undefined;
  /** Optional 1-indexed end line. */
  endLine?: number | undefined;
  /** Optional 1-indexed end column. */
  endCol?: number | undefined;
}

/**
 * Raw diagnostic result returned by a `lint__*` semantic query hook before byte/offset
 * spans are resolved against the target `SymbolEntry`.
 */
export interface LintResult {
  /** Human-readable diagnostic message text. */
  message: string;
  /** Diagnostic severity level. */
  severity: "error" | "warning" | "info" | "hint";
  /** Optional explicit start character offset in the source document. */
  startOffset?: number | undefined;
  /** Optional explicit end character offset in the source document. */
  endOffset?: number | undefined;
  /** Optional named CST field on the symbol entry to highlight (e.g. `"name"`). */
  field?: string | undefined;
  /** Optional numeric compiler error/lint code (e.g. `3001` for `M3001`). */
  code?: number | undefined;
  /** Optional canonical rule slug. */
  rule?: string | undefined;
  /** Optional diagnostic tags (`"unnecessary"`, `"deprecated"`). */
  tags?: ("unnecessary" | "deprecated")[] | undefined;
  /** Optional related source locations. */
  relatedInformation?: LintRelatedLocation[] | undefined;
}

/**
 * Error thrown when an asynchronous or cooperative query/lint evaluation is preempted
 * by a newer workspace edit or cancellation token.
 */
export class QueryCancelledError extends Error {
  /** Creates a new `QueryCancelledError` with an optional custom message. */
  constructor(message = "Query computation was cancelled") {
    super(message);
    this.name = "QueryCancelledError";
  }
}

/**
 * Resolved semantic lint diagnostic associated with a specific `SymbolId` and source span.
 */
export interface LintDiagnostic {
  /** Target symbol ID that produced the diagnostic. */
  symbolId: SymbolId;
  /** Resolved start character offset in the source document. */
  startOffset: number;
  /** Resolved end character offset in the source document. */
  endOffset: number;
  /** Formatted diagnostic message text. */
  message: string;
  /** Diagnostic severity level. */
  severity: "error" | "warning" | "info" | "hint";
  /** Unprefixed name of the lint hook that emitted the diagnostic. */
  lintName: string;
  /** Optional numeric compiler error/lint code. */
  code?: number | undefined;
  /** Optional canonical rule slug. */
  rule?: string | undefined;
  /** Optional diagnostic tags (`"unnecessary"`, `"deprecated"`). */
  tags?: ("unnecessary" | "deprecated")[] | undefined;
  /** Optional related source locations. */
  relatedInformation?: LintRelatedLocation[] | undefined;
}

/**
 * Per-frame dependency collector record active during a single `WasmQueryEngine.execute()` invocation.
 */
export interface QueryDependencyRecord {
  queryName: string;
  symbolId: SymbolId;
  argsHash?: string | undefined;
  args?: Record<string, unknown> | undefined;
  key?: number | undefined;
}

/**
 * Tracks input symbol reads, sub-query invocations, `byName` lookups, and domain revision checks
 * during a single query execution frame.
 */
export class DependencyTracker {
  private inputBuffer: Int32Array = new Int32Array(32);
  private inputCount = 0;
  private inputSet?: Set<SymbolId> | undefined;

  public queries?: QueryDependencyRecord[] | undefined;
  private queryKeySet?: Set<number> | undefined;

  public byNames?: string[] | undefined;
  private byNameSet?: Set<string> | undefined;

  public domains?: LanguageDomainId[] | undefined;
  private domainSet?: Set<LanguageDomainId> | undefined;

  public durability: Durability = Durability.High;
  public readsAllEntries = false;

  /** Narrows this frame's durability to the minimum of its current durability and `d`. */
  narrowDurability(d: Durability): void {
    if (d < this.durability) this.durability = d;
  }

  /** Marks that this query enumerated all entries in the index (depends on global symbol additions/deletions). */
  recordAllEntries(): void {
    this.readsAllEntries = true;
    this.durability = Durability.Low;
  }

  /** Records a direct dependency on a symbol entry's input state without duplicate entries. */
  recordInput(symbolId: SymbolId): void {
    if (this.inputSet) {
      if (this.inputSet.has(symbolId)) return;
      this.inputSet.add(symbolId);
    } else {
      for (let i = 0; i < this.inputCount; i++) {
        if (this.inputBuffer[i] === symbolId) return;
      }
      if (this.inputCount >= 8) {
        const set = new Set<SymbolId>();
        for (let i = 0; i < this.inputCount; i++) set.add(this.inputBuffer[i]!);
        set.add(symbolId);
        this.inputSet = set;
      }
    }
    if (this.inputCount >= this.inputBuffer.length) {
      const next = new Int32Array(this.inputBuffer.length * 2);
      next.set(this.inputBuffer);
      this.inputBuffer = next;
    }
    this.inputBuffer[this.inputCount++] = symbolId;
  }

  /** Records a deduplicated dependency on another derived Salsa query (preserving `args` for `deepVerify`). */
  recordQuery(
    queryName: string,
    symbolId: SymbolId,
    argsHash?: string,
    key?: number,
    args?: Record<string, unknown>,
  ): void {
    if (!this.queries) {
      this.queries = [{ queryName, symbolId, argsHash, args, key }];
      return;
    }
    if (key !== undefined) {
      if (this.queryKeySet) {
        if (this.queryKeySet.has(key)) return;
        this.queryKeySet.add(key);
      } else {
        for (let i = 0; i < this.queries.length; i++) {
          if (this.queries[i]!.key === key) return;
        }
        if (this.queries.length >= 8) {
          const set = new Set<number>();
          for (let i = 0; i < this.queries.length; i++) {
            const k = this.queries[i]!.key;
            if (k !== undefined) set.add(k);
          }
          set.add(key);
          this.queryKeySet = set;
        }
      }
    } else {
      for (let i = 0; i < this.queries.length; i++) {
        const q = this.queries[i]!;
        if (q.queryName === queryName && q.symbolId === symbolId && q.argsHash === argsHash) return;
      }
    }
    this.queries.push({ queryName, symbolId, argsHash, args, key });
  }

  /** Records a deduplicated dependency on the global `byName` symbol resolution table. */
  recordByName(name: string): void {
    this.durability = Durability.Low;
    if (!this.byNames) {
      this.byNames = [name];
      return;
    }
    if (this.byNameSet) {
      if (this.byNameSet.has(name)) return;
      this.byNameSet.add(name);
    } else {
      for (let i = 0; i < this.byNames.length; i++) {
        if (this.byNames[i] === name) return;
      }
      if (this.byNames.length >= 8) {
        this.byNameSet = new Set(this.byNames);
        this.byNameSet.add(name);
      }
    }
    this.byNames.push(name);
  }

  /** Records a deduplicated dependency on a polyglot language domain's revision counter. */
  recordDomain(domain: LanguageDomainId): void {
    if (!this.domains) {
      this.domains = [domain];
      return;
    }
    if (this.domainSet) {
      if (this.domainSet.has(domain)) return;
      this.domainSet.add(domain);
    } else {
      for (let i = 0; i < this.domains.length; i++) {
        if (this.domains[i] === domain) return;
      }
      if (this.domains.length >= 8) {
        this.domainSet = new Set(this.domains);
        this.domainSet.add(domain);
      }
    }
    this.domains.push(domain);
  }

  /** Resets this tracker for zero-allocation reuse from `WasmQueryEngine.trackerPool`. */
  reset(): void {
    this.inputCount = 0;
    this.inputSet = undefined;
    this.queries = undefined;
    this.queryKeySet = undefined;
    this.byNames = undefined;
    this.byNameSet = undefined;
    this.domains = undefined;
    this.domainSet = undefined;
    this.durability = Durability.High;
    this.readsAllEntries = false;
  }

  /** Returns true if at least one direct symbol input dependency was recorded. */
  hasInputs(): boolean {
    return this.inputCount > 0;
  }

  /** Freezes and returns a compact Int32Array of recorded input symbol IDs. */
  finishInputs(): Int32Array | undefined {
    if (this.inputCount === 0) return undefined;
    return new Int32Array(this.inputBuffer.subarray(0, this.inputCount));
  }
}

/** Minimal record shape returned by cross-domain TGG correspondence indices. */
export interface CorrespondenceRecordLike {
  isRemoved?: boolean | undefined;
  domainNodes?: Record<number, number> | Record<string, number> | undefined;
}

/** Structural interface for cross-language TGG correspondence indices (e.g. DigitalThreadHypergraph / WasmCorrespondenceIndex). */
export interface CorrespondenceIndexLike {
  markStale?: ((idOrSlot: number) => void) | undefined;
  markStaleCascading?: ((slot: number) => number) | undefined;
  propagateAllStale?: (() => number) | undefined;
  getRecord?: ((slot: number) => CorrespondenceRecordLike | null | undefined) | undefined;
  resolveOrRegisterDomain?: ((language: string) => number) | undefined;
  findSlotsByDomainNode?: ((domain: number, nodeId: number) => number[] | null | undefined) | undefined;
  findThreadsByDomainNode?: ((domain: number, nodeId: number) => number[] | null | undefined) | undefined;
}

export interface MerkleHashable {
  merkleLow?: unknown;
  merkleHigh?: unknown;
  _merkleLow?: unknown;
  _merkleHigh?: unknown;
}

export interface CstSyntaxNodeLike {
  text?: string | undefined;
  startOffset?: number | undefined;
  endOffset?: number | undefined;
  startIndex?: number | undefined;
  endIndex?: number | undefined;
  children?: readonly CstSyntaxNodeLike[] | undefined;
  tree?: { sourceCode?: string | undefined; text?: string | undefined } | undefined;
  descendantForIndex?: ((start: number, end: number) => unknown) | undefined;
  descendantForByteRange?: ((start: number, end: number) => unknown) | undefined;
}

export interface CstTreeLike {
  getText?: ((start: number, end: number, entry?: SymbolEntry) => string | null | undefined) | undefined;
  getNode?: ((start: number, end: number, entry?: SymbolEntry) => unknown) | undefined;
  sourceCode?: string | undefined;
  rootNode?: CstSyntaxNodeLike | undefined;
}

export interface WorkspaceDocumentLike {
  getText?: (() => string) | undefined;
  tree?: CstTreeLike | undefined;
}

export interface WorkspaceLike {
  documents?: Map<string, WorkspaceDocumentLike> | undefined;
  ensureFQNIndexed?: ((fqn: string) => void) | undefined;
  takeLazyChangedIds?: (() => { changedIds: Set<SymbolId>; structuralChangedIds: Set<SymbolId> }) | undefined;
  getIndex?: (() => SymbolIndex | undefined) | undefined;
}

export type SymbolIndexWithWorkspace = SymbolIndex & {
  documents?: Map<string, WorkspaceDocumentLike> | undefined;
  workspace?: WorkspaceLike | undefined;
  workspaceIndex?: WorkspaceLike | undefined;
  globalWorkspaceIndex?: WorkspaceLike | undefined;
};

/**
 * Bounded recursive structural equality check used by Salsa backdating.
 */
export function shallowEqual(a: unknown, b: unknown, depth = 0): boolean {
  if (Object.is(a, b)) return true;
  if (a === null || b === null || typeof a !== "object" || typeof b !== "object") return false;
  if (depth > 10) return false;

  const aObj = a as MerkleHashable;
  const bObj = b as MerkleHashable;
  if (aObj.merkleLow !== undefined && bObj.merkleLow !== undefined) {
    if (aObj.merkleLow !== 0 || aObj.merkleHigh !== 0 || bObj.merkleLow !== 0 || bObj.merkleHigh !== 0) {
      return aObj.merkleLow === bObj.merkleLow && aObj.merkleHigh === bObj.merkleHigh;
    }
  }
  if (aObj._merkleLow !== undefined && bObj._merkleLow !== undefined) {
    if (aObj._merkleLow !== 0 || aObj._merkleHigh !== 0 || bObj._merkleLow !== 0 || bObj._merkleHigh !== 0) {
      return aObj._merkleLow === bObj._merkleLow && aObj._merkleHigh === bObj._merkleHigh;
    }
  }

  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (!shallowEqual(a[i], b[i], depth + 1)) return false;
    }
    return true;
  }
  if (Array.isArray(b)) return false;

  if (a instanceof Date || b instanceof Date) {
    return a instanceof Date && b instanceof Date && Object.is(a.getTime(), b.getTime());
  }

  if (a instanceof RegExp || b instanceof RegExp) {
    return a instanceof RegExp && b instanceof RegExp && a.source === b.source && a.flags === b.flags;
  }

  if (a instanceof Set || b instanceof Set) {
    if (!(a instanceof Set) || !(b instanceof Set) || a.size !== b.size) return false;
    for (const v of a) {
      if (!b.has(v)) return false;
    }
    return true;
  }

  if (a instanceof Map || b instanceof Map) {
    if (!(a instanceof Map) || !(b instanceof Map) || a.size !== b.size) return false;
    for (const [k, v] of a) {
      if (!b.has(k) || !shallowEqual(v, b.get(k), depth + 1)) return false;
    }
    return true;
  }

  if (ArrayBuffer.isView(a) || ArrayBuffer.isView(b)) {
    if (!ArrayBuffer.isView(a) || !ArrayBuffer.isView(b)) return false;
    if (a.constructor !== b.constructor || a.byteLength !== b.byteLength) return false;
    const viewA = new Uint8Array(a.buffer, a.byteOffset, a.byteLength);
    const viewB = new Uint8Array(b.buffer, b.byteOffset, b.byteLength);
    for (let i = 0; i < viewA.length; i++) {
      if (viewA[i] !== viewB[i]) return false;
    }
    return true;
  }

  const keysA = Object.keys(a as Record<string, unknown>);
  const keysB = Object.keys(b as Record<string, unknown>);
  if (keysA.length !== keysB.length) return false;

  for (const key of keysA) {
    if (!Object.prototype.hasOwnProperty.call(b, key)) return false;
    const valA = (a as Record<string, unknown>)[key];
    const valB = (b as Record<string, unknown>)[key];
    if (!Object.is(valA, valB) && !shallowEqual(valA, valB, depth + 1)) return false;
  }

  return true;
}

/**
 * Produces a deterministic, key-sorted JSON serialization of parameterized query arguments.
 */
export function stableStringifyArgs(args: Record<string, unknown>, hashOverride?: string): string {
  if (hashOverride !== undefined) return hashOverride;
  return JSON.stringify(args, (_key, value) => {
    if (typeof value === "bigint") return { __bigint__: value.toString() };
    if (typeof value === "number" && !Number.isFinite(value)) return { __num__: String(value) };
    if (value instanceof Set) return { __set__: Array.from(value) };
    if (value instanceof Map) return { __map__: Array.from(value.entries()) };
    if (value && typeof value === "object" && !Array.isArray(value)) {
      return Object.keys(value)
        .sort()
        .reduce(
          (acc, k) => {
            acc[k] = (value as Record<string, unknown>)[k];
            return acc;
          },
          {} as Record<string, unknown>,
        );
    }
    return value;
  });
}

/** Returns true when `resourceId` belongs to an immutable standard library or registry bundle. */
export function isStdlibResourceId(resourceId: string): boolean {
  return (
    resourceId.startsWith("modelscript-stdlib://") ||
    resourceId.startsWith("modelscript-stdpack://") ||
    resourceId.startsWith("modelscript-lib://") ||
    resourceId.startsWith("sysml2://stdlib/") ||
    resourceId.startsWith("dep-bundle:/") ||
    resourceId.startsWith("library-bundle:") ||
    resourceId.startsWith("modelica:/") ||
    resourceId.includes("/modelscript_registry/")
  );
}

/** Computes a fast 32-bit FNV-1a structural fingerprint of a `SymbolEntry` for in-place diff detection. */
export function computeSymbolFingerprint(entry: SymbolEntry): number {
  let h = 0x811c9dc5;
  const mixNum = (n: number) => {
    h ^= n | 0;
    h = Math.imul(h, 0x01000193) >>> 0;
  };
  const mixStr = (s: string | null | undefined) => {
    mixNum(0x1f);
    if (!s) return;
    for (let i = 0; i < s.length; i++) {
      h ^= s.charCodeAt(i);
      h = Math.imul(h, 0x01000193) >>> 0;
    }
  };
  mixNum(entry.startOffset);
  mixNum(entry.endOffset);
  mixNum(entry.parentId ?? -0x7fffffff);
  mixStr(entry.name);
  mixStr(entry.kind);
  mixStr(entry.ruleName);
  mixStr(entry.fieldName);
  mixStr(entry.resourceId);
  if (entry.exports) {
    mixNum(entry.exports.length);
    for (let i = 0; i < entry.exports.length; i++) mixStr(entry.exports[i]);
  }
  if (entry.inherits) {
    mixNum(entry.inherits.length);
    for (let i = 0; i < entry.inherits.length; i++) mixStr(entry.inherits[i]);
  }
  if (entry.metadata) {
    const keys = Object.keys(entry.metadata);
    mixNum(keys.length);
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i]!;
      mixStr(k);
      const v = entry.metadata[k];
      if (typeof v === "string") mixStr(v);
      else if (typeof v === "number") mixNum(v);
      else if (typeof v === "boolean") mixNum(v ? 1 : 0);
      else if (Array.isArray(v)) {
        mixNum(v.length);
        for (let j = 0; j < v.length; j++) {
          const item = v[j];
          if (typeof item === "string") mixStr(item);
          else if (typeof item === "number") mixNum(item);
          else if (typeof item === "boolean") mixNum(item ? 1 : 0);
          else if (item !== null && item !== undefined) {
            try {
              mixStr(JSON.stringify(item));
            } catch {
              mixStr(String(item));
            }
          }
        }
      } else if (v !== null && v !== undefined) {
        try {
          mixStr(JSON.stringify(v));
        } catch {
          mixStr(String(v));
        }
      }
    }
  }
  return h >>> 0;
}

/**
 * Shared internal engine state shape passed to `query_engine/` helper modules.
 */
export interface QueryEngineInternalState {
  currentRevision: Revision;
  globalStructureRevision: Revision;
  index: SymbolIndex;
  memos: Map<number, Memo>;
  inputReverseDependencies: Map<SymbolId, Set<number>>;
  byNameReverseDependencies: Map<string, Set<number>>;
  byNameRevisions: Map<string, Revision>;
  queryReverseDependencies: Map<number, Set<number>>;
  domainReverseDependencies: Map<LanguageDomainId, Set<number>>;
  dirtyLintSymbols: Map<string, Set<SymbolId>>;
  lintCache: Map<string, Map<SymbolId, LintDiagnostic[]>>;
  lintCacheRevision: Map<string, Revision>;
  symbolNames: Map<SymbolId, string>;
  symbolFingerprints: Map<SymbolId, number>;
  activeDomains: Set<number>;
  virtualEntries: Map<SymbolId, SymbolEntry>;
  virtualsByBase: Map<SymbolId, Set<SymbolId>>;
  correspondenceIndex?: CorrespondenceIndexLike | undefined;
  correspondenceSlotMap?: Map<SymbolId, number> | undefined;
  correspondenceSlotToSymbols?: Map<number, Set<SymbolId>> | undefined;
  correspondenceSlotsBySymbol?: Map<SymbolId, Set<number>> | undefined;
  memoKey(queryName: string, symbolId: SymbolId, argsHash?: string): number;
  symbolIdFromKey(key: number): SymbolId;
  registerSymbolDomain(symbolId: SymbolId): void;
  setSymbolRevision(symbolId: SymbolId, rev: Revision): void;
  hasSymbolRevision(symbolId: SymbolId): boolean;
  getInputDurability(symbolId: SymbolId): Durability;
  incrementDomainRevision(domain: LanguageDomainId): Revision;
  bumpDurabilityRevision(d: Durability): void;
  invalidateByName(name: string): void;
}
