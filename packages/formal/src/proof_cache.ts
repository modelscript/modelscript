// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/runtime — Content-Addressed Verification Proof Cache.
 *
 * Caches formal verification certificates (IC3 inductive invariants, SMT-LIB witnesses,
 * SOS Gram matrix summaries, and reachability interval enclosures) keyed by structural
 * content fingerprints (`arenaFingerprint`, `exprFingerprint`, or SHA-256 content hashes).
 *
 * Supports:
 *   - Deterministic hit/miss deduplication via `getOrCompute(fingerprint, engine, computeFn)`
 *   - Fine-grained invalidation via `invalidate(fingerprint, engine?)`
 *   - Export to {@link ProofManifestItem}[] compatible with {@link ProofManifestGenerator}
 *   - Lossless JSON serialization / deserialization (`toJSON` / `fromJSON`)
 */

import type { DAEBuilder } from "@modelscript/runtime";
import { ProofManifestGenerator, type ProofManifestItem } from "@modelscript/runtime";
import { arenaFingerprint, exprFingerprint } from "./dae/arena_fingerprint.js";

export type ProofCacheStatus = ProofManifestItem["verificationStatus"];

export interface IntervalEnclosureRecord {
  lo: number;
  hi: number;
  name?: string | undefined;
}

export interface SosGramSummaryRecord {
  degree?: number | undefined;
  maxResidual?: number | undefined;
  minEigenvalue?: number | undefined;
  variables?: string[] | undefined;
  gramMatrix?: number[][] | undefined;
  [key: string]: unknown;
}

export interface ProofCacheEntry {
  fingerprint: string;
  engine: string;
  status: ProofCacheStatus;
  invariantOrCertificate: string;
  smtLibWitness?: string | undefined;
  sosGramSummary?: SosGramSummaryRecord | string | undefined;
  intervalEnclosures?: IntervalEnclosureRecord[] | Record<string, IntervalEnclosureRecord> | undefined;
  rigor?: "rigorous" | "float-sound" | "heuristic" | undefined;
  domain?: ProofManifestItem["domain"] | undefined;
  identifier?: string | undefined;
  witnessTraceId?: string | undefined;
  timestamp: string;
  hitCount: number;
}

export type ProofCacheComputeResult = Omit<ProofCacheEntry, "fingerprint" | "engine" | "timestamp" | "hitCount"> & {
  timestamp?: string | undefined;
  hitCount?: number | undefined;
};

export interface SerializedVerificationProofCache {
  schemaVersion: "1.0.0";
  entries: ProofCacheEntry[];
}

function makeKey(fingerprint: string, engine: string): string {
  return `${fingerprint}::${engine}`;
}

function cloneEnclosures(enclosures: ProofCacheEntry["intervalEnclosures"]): ProofCacheEntry["intervalEnclosures"] {
  if (!enclosures) return undefined;
  if (Array.isArray(enclosures)) {
    return enclosures.map((iv) => ({
      lo: iv.lo,
      hi: iv.hi,
      ...(iv.name !== undefined ? { name: iv.name } : {}),
    }));
  }
  const out: Record<string, IntervalEnclosureRecord> = {};
  for (const [k, iv] of Object.entries(enclosures)) {
    out[k] = {
      lo: iv.lo,
      hi: iv.hi,
      ...(iv.name !== undefined ? { name: iv.name } : {}),
    };
  }
  return out;
}

function cloneSosSummary(summary: ProofCacheEntry["sosGramSummary"]): ProofCacheEntry["sosGramSummary"] {
  if (summary === undefined || typeof summary === "string") return summary;
  return JSON.parse(JSON.stringify(summary)) as SosGramSummaryRecord;
}

function cloneEntry(entry: ProofCacheEntry): ProofCacheEntry {
  const cloned: ProofCacheEntry = {
    fingerprint: entry.fingerprint,
    engine: entry.engine,
    status: entry.status,
    invariantOrCertificate: entry.invariantOrCertificate,
    timestamp: entry.timestamp,
    hitCount: entry.hitCount,
  };
  if (entry.smtLibWitness !== undefined) cloned.smtLibWitness = entry.smtLibWitness;
  if (entry.sosGramSummary !== undefined) cloned.sosGramSummary = cloneSosSummary(entry.sosGramSummary);
  if (entry.intervalEnclosures !== undefined) cloned.intervalEnclosures = cloneEnclosures(entry.intervalEnclosures);
  if (entry.rigor !== undefined) cloned.rigor = entry.rigor;
  if (entry.domain !== undefined) cloned.domain = entry.domain;
  if (entry.identifier !== undefined) cloned.identifier = entry.identifier;
  if (entry.witnessTraceId !== undefined) cloned.witnessTraceId = entry.witnessTraceId;
  return cloned;
}

export class VerificationProofCache {
  private readonly entries = new Map<string, ProofCacheEntry>();
  private totalHits = 0;
  private totalMisses = 0;

  /** Computes a structural content fingerprint for a full {@link DAEBuilder} arena. */
  public static fingerprintArena(arena: DAEBuilder): string {
    return arenaFingerprint(arena);
  }

  /** Computes a structural content fingerprint for a single expression node in a {@link DAEBuilder} arena. */
  public static fingerprintExpr(arena: DAEBuilder, exprId: number): string {
    return exprFingerprint(arena, exprId);
  }

  /** Computes a SHA-256 content hash via {@link ProofManifestGenerator.hashContent}. */
  public static hashContent(content: string | Uint8Array): string {
    return ProofManifestGenerator.hashContent(content);
  }

  public get size(): number {
    return this.entries.size;
  }

  public stats(): { size: number; hits: number; misses: number } {
    return { size: this.entries.size, hits: this.totalHits, misses: this.totalMisses };
  }

  /** Retrieves a cached entry without mutating hit counters. */
  public peek(fingerprint: string, engine: string): ProofCacheEntry | undefined {
    const entry = this.entries.get(makeKey(fingerprint, engine));
    return entry ? cloneEntry(entry) : undefined;
  }

  public has(fingerprint: string, engine: string): boolean {
    return this.entries.has(makeKey(fingerprint, engine));
  }

  /**
   * Returns an existing cached proof entry (incrementing `hitCount`) or invokes `computeFn`
   * to compute, store, and return a new {@link ProofCacheEntry}.
   */
  public getOrCompute(fingerprint: string, engine: string, computeFn: () => ProofCacheComputeResult): ProofCacheEntry;
  public getOrCompute(
    fingerprint: string,
    engine: string,
    computeFn: () => Promise<ProofCacheComputeResult>,
  ): Promise<ProofCacheEntry>;
  public getOrCompute(
    fingerprint: string,
    engine: string,
    computeFn: () => ProofCacheComputeResult | Promise<ProofCacheComputeResult>,
  ): ProofCacheEntry | Promise<ProofCacheEntry> {
    const key = makeKey(fingerprint, engine);
    const existing = this.entries.get(key);
    if (existing) {
      existing.hitCount += 1;
      this.totalHits += 1;
      return cloneEntry(existing);
    }

    this.totalMisses += 1;
    const result = computeFn();
    if (result && typeof (result as Promise<ProofCacheComputeResult>).then === "function") {
      return (result as Promise<ProofCacheComputeResult>).then((resolved) =>
        this.storeComputed(fingerprint, engine, resolved),
      );
    }
    return this.storeComputed(fingerprint, engine, result as ProofCacheComputeResult);
  }

  private storeComputed(fingerprint: string, engine: string, res: ProofCacheComputeResult): ProofCacheEntry {
    const entry: ProofCacheEntry = {
      fingerprint,
      engine,
      status: res.status,
      invariantOrCertificate: res.invariantOrCertificate,
      timestamp: res.timestamp ?? new Date().toISOString(),
      hitCount: res.hitCount ?? 0,
    };
    if (res.smtLibWitness !== undefined) entry.smtLibWitness = res.smtLibWitness;
    if (res.sosGramSummary !== undefined) entry.sosGramSummary = cloneSosSummary(res.sosGramSummary);
    if (res.intervalEnclosures !== undefined) entry.intervalEnclosures = cloneEnclosures(res.intervalEnclosures);
    if (res.rigor !== undefined) entry.rigor = res.rigor;
    if (res.domain !== undefined) entry.domain = res.domain;
    if (res.identifier !== undefined) entry.identifier = res.identifier;
    if (res.witnessTraceId !== undefined) entry.witnessTraceId = res.witnessTraceId;

    this.entries.set(makeKey(fingerprint, engine), entry);
    return cloneEntry(entry);
  }

  /**
   * Invalidates cached entries matching `fingerprint` (or a specific `(fingerprint, engine)` pair).
   * Returns the number of removed entries.
   */
  public invalidate(fingerprint: string, engine?: string): number {
    if (engine !== undefined) {
      return this.entries.delete(makeKey(fingerprint, engine)) ? 1 : 0;
    }
    let removed = 0;
    for (const [k, entry] of this.entries.entries()) {
      if (entry.fingerprint === fingerprint) {
        this.entries.delete(k);
        removed++;
      }
    }
    return removed;
  }

  public clear(): void {
    this.entries.clear();
  }

  public listEntries(): ProofCacheEntry[] {
    return Array.from(this.entries.values(), cloneEntry);
  }

  /**
   * Exports cached proof certificates as {@link ProofManifestItem}[] compatible with
   * {@link ProofManifestGenerator.generateManifest}.
   */
  public exportWitnessItems(): ProofManifestItem[] {
    const items: ProofManifestItem[] = [];
    for (const entry of this.entries.values()) {
      const canonicalWitness = JSON.stringify({
        fingerprint: entry.fingerprint,
        engine: entry.engine,
        status: entry.status,
        invariantOrCertificate: entry.invariantOrCertificate,
        smtLibWitness: entry.smtLibWitness ?? null,
        sosGramSummary: entry.sosGramSummary ?? null,
        intervalEnclosures: entry.intervalEnclosures ?? null,
      });
      const sha256 = ProofManifestGenerator.hashContent(canonicalWitness);
      const item: ProofManifestItem = {
        domain: entry.domain ?? "formal_proof",
        identifier: entry.identifier ?? `ProofCache::${entry.engine}::${entry.fingerprint}`,
        sha256,
        verificationStatus: entry.status,
        engine: entry.engine,
        timestamp: entry.timestamp,
      };
      if (entry.rigor !== undefined) item.rigor = entry.rigor;
      if (entry.witnessTraceId !== undefined) {
        item.witnessTraceId = entry.witnessTraceId;
      } else if (entry.smtLibWitness !== undefined) {
        item.witnessTraceId = ProofManifestGenerator.hashContent(entry.smtLibWitness).slice(0, 16);
      } else {
        item.witnessTraceId = entry.fingerprint;
      }
      items.push(item);
    }
    return items;
  }

  /**
   * Serializes the proof cache to a JSON-compatible object (also invoked by `JSON.stringify(cache)`).
   */
  public toJSON(): SerializedVerificationProofCache {
    return {
      schemaVersion: "1.0.0",
      entries: this.listEntries(),
    };
  }

  /**
   * Reconstructs a {@link VerificationProofCache} from either a JSON string or serialized payload.
   */
  public static fromJSON(input: string | SerializedVerificationProofCache): VerificationProofCache {
    const parsed = (typeof input === "string" ? JSON.parse(input) : input) as SerializedVerificationProofCache;
    if (!parsed || !Array.isArray(parsed.entries)) {
      throw new Error("VerificationProofCache.fromJSON: invalid serialized cache payload.");
    }
    const cache = new VerificationProofCache();
    for (const raw of parsed.entries) {
      if (!raw || typeof raw.fingerprint !== "string" || typeof raw.engine !== "string") {
        throw new Error("VerificationProofCache.fromJSON: invalid cache entry.");
      }
      const cloned = cloneEntry(raw);
      cache.entries.set(makeKey(cloned.fingerprint, cloned.engine), cloned);
    }
    return cache;
  }
}

let sharedProofCacheInstance: VerificationProofCache | undefined;

/**
 * Computes a deterministic content-addressed SHA-256 fingerprint for C/Fortran
 * source buffers and optional analysis salt (browser- and Node-safe).
 */
export function computeSourceFingerprint(source: string, salt?: string): string {
  const payload = salt !== undefined ? `${salt}\0${source}` : source;
  return ProofManifestGenerator.hashContent(payload);
}

/**
 * Returns the process-wide shared {@link VerificationProofCache} for memoizing
 * expensive fixpoint and CEGAR verification results across LSP validations.
 */
export function getSharedVerificationProofCache(): VerificationProofCache {
  if (!sharedProofCacheInstance) {
    sharedProofCacheInstance = new VerificationProofCache();
  }
  return sharedProofCacheInstance;
}
