// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  computeSourceFingerprint,
  getSharedVerificationProofCache,
  type VerificationProofCache,
} from "@modelscript/formal";
import {
  Diagnostic,
  DiagnosticRelatedInformation,
  DiagnosticSeverity,
  DiagnosticTag,
  Range,
} from "vscode-languageserver";

export interface AsyncCegarTask {
  uri: string;
  version: number;
  langId: "c" | "fortran";
  source: string;
  baseDiagnostics?: Diagnostic[] | undefined;
}

export interface AsyncCegarResult {
  uri: string;
  version: number;
  diagnostics: Diagnostic[];
  cacheHit: boolean;
  elapsedMs: number;
}

export interface AsyncCegarSchedulerOptions {
  /** Per-URI debounce delay in milliseconds before scheduling execution (default: 25). */
  debounceMs?: number | undefined;
  /** Maximum number of concurrent CEGAR verification executions (default: 2). */
  maxConcurrent?: number | undefined;
  /** Maximum number of cached diagnostic buffers in the bounded LRU cache (default: 128). */
  maxCacheEntries?: number | undefined;
  /** Optional proof cache override (defaults to `getSharedVerificationProofCache()`). */
  proofCache?: VerificationProofCache | undefined;
  /** Optional default completion callback invoked for every non-stale task completion. */
  onComplete?: ((result: AsyncCegarResult) => void) | undefined;
}

interface RawLspRangeLike {
  start: { line: number; character: number };
  end: { line: number; character: number };
}

interface RawRelatedLocationLike {
  location?: { uri?: string | undefined; range: RawLspRangeLike } | undefined;
  message: string;
  uri?: string | undefined;
  range?: RawLspRangeLike | undefined;
  line?: number | undefined;
  col?: number | undefined;
  column?: number | undefined;
  endLine?: number | undefined;
  endCol?: number | undefined;
  endColumn?: number | undefined;
}

interface RawLspDiagnosticLike {
  range: RawLspRangeLike;
  severity: 1 | 2 | 3 | 4;
  code: string | number;
  rule?: string | undefined;
  source: string;
  message: string;
  tags?: ReadonlyArray<1 | 2 | "unnecessary" | "deprecated"> | undefined;
  relatedInformation?: ReadonlyArray<RawRelatedLocationLike> | undefined;
}

interface PendingWaiter {
  resolve: () => void;
}

const DEFAULT_DEBOUNCE_MS = 25;
const DEFAULT_MAX_CONCURRENT = 2;
const DEFAULT_MAX_CACHE_ENTRIES = 128;

function nowMs(): number {
  const perf = (globalThis as { performance?: { now?: () => number } | undefined }).performance;
  return typeof perf?.now === "function" ? perf.now() : Date.now();
}

function getCacheSalt(langId: "c" | "fortran"): string {
  return langId === "c" ? "async-cegar:c:aiCegar=true:v1" : "async-cegar:fortran:v1";
}

function getEngineKey(langId: "c" | "fortran"): string {
  return langId === "c" ? "async-cegar-c" : "async-cegar-fortran";
}

function cloneRange(range: Range): Range {
  return {
    start: { line: range.start.line, character: range.start.character },
    end: { line: range.end.line, character: range.end.character },
  };
}

function cloneDiagnostic(diag: Diagnostic): Diagnostic {
  const cloned: Diagnostic = {
    range: cloneRange(diag.range),
    message: diag.message,
  };
  if (diag.severity !== undefined) cloned.severity = diag.severity;
  if (diag.code !== undefined) cloned.code = diag.code;
  if (diag.codeDescription !== undefined) cloned.codeDescription = { href: diag.codeDescription.href };
  if (diag.source !== undefined) cloned.source = diag.source;
  if (diag.tags !== undefined) cloned.tags = [...diag.tags];
  if (diag.relatedInformation !== undefined) {
    cloned.relatedInformation = diag.relatedInformation.map((rel) => ({
      location: {
        uri: rel.location.uri,
        range: cloneRange(rel.location.range),
      },
      message: rel.message,
    }));
  }
  if (diag.data !== undefined) {
    cloned.data =
      typeof diag.data === "object" && diag.data !== null ? { ...(diag.data as Record<string, unknown>) } : diag.data;
  }
  return cloned;
}

function cloneDiagnostics(diags: readonly Diagnostic[]): Diagnostic[] {
  return diags.map(cloneDiagnostic);
}

function mapSeverity(sev: 1 | 2 | 3 | 4): DiagnosticSeverity {
  if (sev === 1) return DiagnosticSeverity.Error;
  if (sev === 2) return DiagnosticSeverity.Warning;
  if (sev === 3) return DiagnosticSeverity.Information;
  return DiagnosticSeverity.Hint;
}

function mapTags(
  rawTags: ReadonlyArray<1 | 2 | "unnecessary" | "deprecated"> | undefined,
): DiagnosticTag[] | undefined {
  if (!rawTags || rawTags.length === 0) return undefined;
  const out: DiagnosticTag[] = [];
  for (const tag of rawTags) {
    if (tag === 1 || tag === "unnecessary") {
      if (!out.includes(DiagnosticTag.Unnecessary)) out.push(DiagnosticTag.Unnecessary);
    } else if (tag === 2 || tag === "deprecated") {
      if (!out.includes(DiagnosticTag.Deprecated)) out.push(DiagnosticTag.Deprecated);
    }
  }
  return out.length > 0 ? out : undefined;
}

function convertRelatedInformation(
  rawRelated: ReadonlyArray<RawRelatedLocationLike> | undefined,
  defaultUri: string,
): DiagnosticRelatedInformation[] | undefined {
  if (!rawRelated || rawRelated.length === 0) return undefined;
  const out: DiagnosticRelatedInformation[] = [];

  for (const rel of rawRelated) {
    if (!rel || typeof rel.message !== "string" || !rel.message) continue;
    if (rel.location?.range) {
      out.push({
        location: {
          uri: rel.location.uri || defaultUri,
          range: cloneRange(rel.location.range),
        },
        message: rel.message,
      });
      continue;
    }
    if (rel.range) {
      out.push({
        location: {
          uri: rel.uri || defaultUri,
          range: cloneRange(rel.range),
        },
        message: rel.message,
      });
      continue;
    }
    if (typeof rel.line === "number") {
      const startLine = Math.max(0, rel.line - 1);
      const startChar = Math.max(0, (rel.col ?? rel.column ?? 1) - 1);
      const endLine = Math.max(startLine, (rel.endLine ?? rel.line) - 1);
      const endChar =
        endLine === startLine
          ? Math.max(startChar + 1, (rel.endCol ?? rel.endColumn ?? startChar + 2) - 1)
          : Math.max(0, (rel.endCol ?? rel.endColumn ?? 1) - 1);
      out.push({
        location: {
          uri: rel.uri || defaultUri,
          range: {
            start: { line: startLine, character: startChar },
            end: { line: endLine, character: endChar },
          },
        },
        message: rel.message,
      });
    }
  }

  return out.length > 0 ? out : undefined;
}

function convertLspDiagnostics(
  rawDiags: readonly RawLspDiagnosticLike[],
  uri: string,
  langId: "c" | "fortran",
): Diagnostic[] {
  return rawDiags.map((raw) => {
    const tags = mapTags(raw.tags);
    const relatedInformation = convertRelatedInformation(raw.relatedInformation, uri);
    const diag: Diagnostic = {
      range: cloneRange(raw.range),
      severity: mapSeverity(raw.severity),
      code: raw.code,
      source: raw.source,
      message: raw.message,
      data: {
        ...(raw.rule ? { rule: raw.rule } : {}),
        langId,
      },
    };
    if (tags) diag.tags = tags;
    if (relatedInformation) diag.relatedInformation = relatedInformation;
    return diag;
  });
}

function diagnosticDedupKey(d: Diagnostic): string {
  return `${d.range.start.line}:${d.range.start.character}:${d.range.end.line}:${d.range.end.character}:${String(d.code ?? "")}:${d.message}`;
}

function mergeDiagnostics(
  baseDiagnostics: readonly Diagnostic[] | undefined,
  cegarDiagnostics: readonly Diagnostic[],
): Diagnostic[] {
  if (!baseDiagnostics || baseDiagnostics.length === 0) {
    return cloneDiagnostics(cegarDiagnostics);
  }
  const merged: Diagnostic[] = cloneDiagnostics(baseDiagnostics);
  const seen = new Set<string>(merged.map(diagnosticDedupKey));
  for (const diag of cegarDiagnostics) {
    const key = diagnosticDedupKey(diag);
    if (!seen.has(key)) {
      seen.add(key);
      merged.push(cloneDiagnostic(diag));
    }
  }
  return merged;
}

/**
 * Browser-safe asynchronous background CEGAR verification scheduler for C and Fortran buffers.
 *
 * Features per-URI debouncing, bounded concurrency, stale-version cancellation, and
 * content-addressed memoization via `computeSourceFingerprint` + `VerificationProofCache`.
 */
export class AsyncCegarScheduler {
  private readonly debounceMs: number;
  private readonly maxConcurrent: number;
  private readonly maxCacheEntries: number;
  private readonly proofCache: VerificationProofCache;
  private readonly defaultOnComplete: ((result: AsyncCegarResult) => void) | undefined;

  private readonly latestVersionByUri = new Map<string, number>();
  private readonly activeSeqByUri = new Map<string, number>();
  private readonly debounceTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly pendingResolversByUri = new Map<string, Set<() => void>>();
  private readonly execTimers = new Map<ReturnType<typeof setTimeout>, () => void>();
  private readonly waitQueue: PendingWaiter[] = [];
  private readonly diagnosticCache = new Map<string, Diagnostic[]>();

  private nextSeq = 0;
  private activeCount = 0;
  private disposed = false;

  private cModulePromise: Promise<typeof import("@modelscript/c")> | undefined;
  private fortranModulePromise: Promise<typeof import("@modelscript/fortran")> | undefined;

  constructor(options: AsyncCegarSchedulerOptions = {}) {
    this.debounceMs = Math.max(0, options.debounceMs ?? DEFAULT_DEBOUNCE_MS);
    this.maxConcurrent = Math.max(1, Math.floor(options.maxConcurrent ?? DEFAULT_MAX_CONCURRENT));
    this.maxCacheEntries = Math.max(1, Math.floor(options.maxCacheEntries ?? DEFAULT_MAX_CACHE_ENTRIES));
    this.proofCache = options.proofCache ?? getSharedVerificationProofCache();
    this.defaultOnComplete = options.onComplete;
  }

  public isDisposed(): boolean {
    return this.disposed;
  }

  public getLatestVersion(uri: string): number | undefined {
    return this.latestVersionByUri.get(uri);
  }

  public getActiveCount(): number {
    return this.activeCount;
  }

  public getPendingCount(): number {
    return this.debounceTimers.size + this.waitQueue.length;
  }

  public clearCache(): void {
    this.diagnosticCache.clear();
  }

  /**
   * Schedules background CEGAR verification for `task`.
   *
   * - Identical buffered sources resolve on the next microtask with `cacheHit: true`.
   * - Rapid edits for the same URI debounce and discard stale-version callbacks.
   */
  public schedule(task: AsyncCegarTask, onComplete?: (result: AsyncCegarResult) => void): Promise<AsyncCegarResult> {
    const startedAt = nowMs();
    if (this.disposed) {
      return Promise.resolve(this.cancelledResult(task, startedAt));
    }

    const prevVersion = this.latestVersionByUri.get(task.uri);
    if (prevVersion !== undefined && task.version < prevVersion) {
      return Promise.resolve(this.cancelledResult(task, startedAt));
    }

    this.supersedeUri(task.uri);
    this.latestVersionByUri.set(task.uri, task.version);
    const seq = ++this.nextSeq;
    this.activeSeqByUri.set(task.uri, seq);

    const fingerprint = computeSourceFingerprint(task.source, getCacheSalt(task.langId));
    const cacheKey = `${fingerprint}::${task.langId}`;
    const engineKey = getEngineKey(task.langId);

    const cached = this.diagnosticCache.get(cacheKey);
    if (cached !== undefined && this.proofCache.has(fingerprint, engineKey)) {
      this.diagnosticCache.delete(cacheKey);
      this.diagnosticCache.set(cacheKey, cached);
      this.proofCache.getOrCompute(fingerprint, engineKey, () => ({
        status: cached.some((d) => d.severity === DiagnosticSeverity.Error) ? "FALSIFIED" : "CERTIFIED_SAFE",
        invariantOrCertificate: `${engineKey}:${cached.length}-diags`,
        domain: "formal_proof",
      }));

      return new Promise<AsyncCegarResult>((resolve) => {
        const settleCancelled = () => resolve(this.cancelledResult(task, startedAt));
        this.trackPendingResolver(task.uri, settleCancelled);
        queueMicrotask(() => {
          this.untrackPendingResolver(task.uri, settleCancelled);
          if (!this.isCurrent(task.uri, task.version, seq)) {
            settleCancelled();
            return;
          }
          const result: AsyncCegarResult = {
            uri: task.uri,
            version: task.version,
            diagnostics: mergeDiagnostics(task.baseDiagnostics, cached),
            cacheHit: true,
            elapsedMs: Math.max(0, nowMs() - startedAt),
          };
          this.emitComplete(result, onComplete);
          resolve(result);
        });
      });
    }

    return new Promise<AsyncCegarResult>((resolve) => {
      const settleCancelled = () => resolve(this.cancelledResult(task, startedAt));
      this.trackPendingResolver(task.uri, settleCancelled);

      const timer = setTimeout(() => {
        this.debounceTimers.delete(task.uri);
        if (!this.isCurrent(task.uri, task.version, seq)) {
          this.untrackPendingResolver(task.uri, settleCancelled);
          settleCancelled();
          return;
        }
        void this.enqueueExecution(task, seq, fingerprint, cacheKey, engineKey, startedAt, onComplete).then(
          (result) => {
            this.untrackPendingResolver(task.uri, settleCancelled);
            resolve(result);
          },
          () => {
            this.untrackPendingResolver(task.uri, settleCancelled);
            settleCancelled();
          },
        );
      }, this.debounceMs);

      this.debounceTimers.set(task.uri, timer);
    });
  }

  /**
   * Cancels any pending or in-flight CEGAR callback for `uri`.
   */
  public cancel(uri: string): void {
    this.activeSeqByUri.set(uri, ++this.nextSeq);
    this.latestVersionByUri.delete(uri);
    this.supersedeUri(uri);
  }

  /**
   * Cancels all pending and in-flight CEGAR callbacks across all URIs.
   */
  public cancelAll(): void {
    for (const uri of Array.from(this.activeSeqByUri.keys())) {
      this.activeSeqByUri.set(uri, ++this.nextSeq);
    }
    this.latestVersionByUri.clear();
    for (const timer of this.debounceTimers.values()) {
      clearTimeout(timer);
    }
    this.debounceTimers.clear();
    for (const uri of Array.from(this.pendingResolversByUri.keys())) {
      this.flushPendingResolvers(uri);
    }
  }

  /**
   * Cancels all pending tasks and clears all timers so the event loop can exit cleanly.
   */
  public dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.cancelAll();

    for (const [timer, done] of Array.from(this.execTimers.entries())) {
      clearTimeout(timer);
      this.execTimers.delete(timer);
      done();
    }

    while (this.waitQueue.length > 0) {
      const waiter = this.waitQueue.shift();
      waiter?.resolve();
    }
  }

  private isCurrent(uri: string, version: number, seq: number): boolean {
    return !this.disposed && this.activeSeqByUri.get(uri) === seq && this.latestVersionByUri.get(uri) === version;
  }

  private cancelledResult(task: AsyncCegarTask, startedAt: number): AsyncCegarResult {
    return {
      uri: task.uri,
      version: task.version,
      diagnostics: [],
      cacheHit: false,
      elapsedMs: Math.max(0, nowMs() - startedAt),
    };
  }

  private emitComplete(result: AsyncCegarResult, onComplete?: (result: AsyncCegarResult) => void): void {
    if (onComplete) {
      onComplete(result);
    }
    if (this.defaultOnComplete && this.defaultOnComplete !== onComplete) {
      this.defaultOnComplete(result);
    }
  }

  private supersedeUri(uri: string): void {
    const existingTimer = this.debounceTimers.get(uri);
    if (existingTimer !== undefined) {
      clearTimeout(existingTimer);
      this.debounceTimers.delete(uri);
    }
    this.flushPendingResolvers(uri);
  }

  private trackPendingResolver(uri: string, resolver: () => void): void {
    let set = this.pendingResolversByUri.get(uri);
    if (!set) {
      set = new Set<() => void>();
      this.pendingResolversByUri.set(uri, set);
    }
    set.add(resolver);
  }

  private untrackPendingResolver(uri: string, resolver: () => void): void {
    const set = this.pendingResolversByUri.get(uri);
    if (!set) return;
    set.delete(resolver);
    if (set.size === 0) {
      this.pendingResolversByUri.delete(uri);
    }
  }

  private flushPendingResolvers(uri: string): void {
    const set = this.pendingResolversByUri.get(uri);
    if (!set) return;
    this.pendingResolversByUri.delete(uri);
    for (const resolve of set) {
      resolve();
    }
  }

  private async acquireSlot(): Promise<boolean> {
    if (this.disposed) return false;
    if (this.activeCount < this.maxConcurrent) {
      this.activeCount += 1;
      return true;
    }
    await new Promise<void>((resolve) => {
      this.waitQueue.push({ resolve });
    });
    if (this.disposed) return false;
    this.activeCount += 1;
    return true;
  }

  private releaseSlot(): void {
    if (this.activeCount > 0) {
      this.activeCount -= 1;
    }
    if (!this.disposed && this.activeCount < this.maxConcurrent && this.waitQueue.length > 0) {
      const next = this.waitQueue.shift();
      next?.resolve();
    }
  }

  private nextAsyncTurn(): Promise<void> {
    if (this.disposed) return Promise.resolve();
    return new Promise<void>((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        resolve();
      };
      const timer = setTimeout(() => {
        this.execTimers.delete(timer);
        done();
      }, 0);
      this.execTimers.set(timer, done);
    });
  }

  private storeCachedDiagnostics(
    fingerprint: string,
    cacheKey: string,
    engineKey: string,
    diagnostics: Diagnostic[],
  ): void {
    const copy = cloneDiagnostics(diagnostics);
    if (this.diagnosticCache.has(cacheKey)) {
      this.diagnosticCache.delete(cacheKey);
    } else if (this.diagnosticCache.size >= this.maxCacheEntries) {
      const oldestKey = this.diagnosticCache.keys().next().value;
      if (oldestKey !== undefined) {
        this.diagnosticCache.delete(oldestKey);
      }
    }
    this.diagnosticCache.set(cacheKey, copy);

    this.proofCache.invalidate(fingerprint, engineKey);
    this.proofCache.getOrCompute(fingerprint, engineKey, () => ({
      status: copy.some((d) => d.severity === DiagnosticSeverity.Error) ? "FALSIFIED" : "CERTIFIED_SAFE",
      invariantOrCertificate: `${engineKey}:${copy.length}-diags`,
      domain: "formal_proof",
    }));
  }

  private async runValidator(task: AsyncCegarTask): Promise<Diagnostic[]> {
    if (task.langId === "c") {
      this.cModulePromise ??= import("@modelscript/c");
      const { validateC } = await this.cModulePromise;
      const raw = validateC(task.source, { aiCegar: true }) as unknown as RawLspDiagnosticLike[];
      return convertLspDiagnostics(raw, task.uri, "c");
    }

    this.fortranModulePromise ??= import("@modelscript/fortran");
    const { validateFortran } = await this.fortranModulePromise;
    const raw = validateFortran(task.source) as unknown as RawLspDiagnosticLike[];
    return convertLspDiagnostics(raw, task.uri, "fortran");
  }

  private async enqueueExecution(
    task: AsyncCegarTask,
    seq: number,
    fingerprint: string,
    cacheKey: string,
    engineKey: string,
    startedAt: number,
    onComplete?: (result: AsyncCegarResult) => void,
  ): Promise<AsyncCegarResult> {
    const acquired = await this.acquireSlot();
    if (!acquired) {
      return this.cancelledResult(task, startedAt);
    }
    try {
      if (!this.isCurrent(task.uri, task.version, seq)) {
        return this.cancelledResult(task, startedAt);
      }

      await this.nextAsyncTurn();
      if (!this.isCurrent(task.uri, task.version, seq)) {
        return this.cancelledResult(task, startedAt);
      }

      // Check cache again in case an identical buffer completed while waiting in the queue
      const warm = this.diagnosticCache.get(cacheKey);
      if (warm !== undefined && this.proofCache.has(fingerprint, engineKey)) {
        const result: AsyncCegarResult = {
          uri: task.uri,
          version: task.version,
          diagnostics: mergeDiagnostics(task.baseDiagnostics, warm),
          cacheHit: true,
          elapsedMs: Math.max(0, nowMs() - startedAt),
        };
        this.emitComplete(result, onComplete);
        return result;
      }

      const cegarDiags = await this.runValidator(task);
      this.storeCachedDiagnostics(fingerprint, cacheKey, engineKey, cegarDiags);

      if (!this.isCurrent(task.uri, task.version, seq)) {
        return this.cancelledResult(task, startedAt);
      }

      const result: AsyncCegarResult = {
        uri: task.uri,
        version: task.version,
        diagnostics: mergeDiagnostics(task.baseDiagnostics, cegarDiags),
        cacheHit: false,
        elapsedMs: Math.max(0, nowMs() - startedAt),
      };
      this.emitComplete(result, onComplete);
      return result;
    } finally {
      this.releaseSlot();
    }
  }
}

let sharedAsyncCegarScheduler: AsyncCegarScheduler | undefined;

/**
 * Returns the process-wide shared {@link AsyncCegarScheduler} instance.
 */
export function getSharedAsyncCegarScheduler(options?: AsyncCegarSchedulerOptions): AsyncCegarScheduler {
  if (!sharedAsyncCegarScheduler || sharedAsyncCegarScheduler.isDisposed()) {
    sharedAsyncCegarScheduler = new AsyncCegarScheduler(options);
  }
  return sharedAsyncCegarScheduler;
}
