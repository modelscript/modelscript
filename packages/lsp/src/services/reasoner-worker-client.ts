// SPDX-License-Identifier: AGPL-3.0-or-later

import { axiomToTypeAndIris, type OWL2Axiom, type OWL2AxiomDelta } from "@modelscript/ontology";

export type ValidationTier = 1 | 2 | 3;

export interface ReasonerWorkerLike {
  postMessage(msg: unknown, transfer?: Transferable[]): void;
  onmessage?: ((ev: { data: unknown }) => void) | null | undefined;
  terminate?(): void;
}

interface WorkerResponseEnvelope {
  id?: unknown;
  result?: unknown;
  error?: unknown;
}

interface PendingWorkerRequest {
  uri: string;
  rev: number;
  resolve: (value: unknown) => void;
  reject: (reason: unknown) => void;
  cleanup: () => void;
}

const FIELDS_PER_AXIOM = 6;
const HEADER_WORDS = 2;

/**
 * Coordinates per-document revision tracking and debounced Tier 2 / Tier 3
 * asynchronous reasoning work, cancelling stale tasks cleanly on edits.
 */
export class TieredReasonerScheduler {
  private readonly revisions = new Map<string, number>();
  private readonly tier2Timers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly tier3Timers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly abortControllers = new Map<string, AbortController>();
  private disposed = false;

  /**
   * Increments the revision for `uri`, clears pending timers, and aborts any
   * in-flight `AbortController` associated with the previous revision.
   */
  public bumpRevision(uri: string): number {
    if (this.disposed) {
      return this.getRevision(uri);
    }
    const next = this.getRevision(uri) + 1;
    this.revisions.set(uri, next);

    this.clearTimer(this.tier2Timers, uri);
    this.clearTimer(this.tier3Timers, uri);

    const existing = this.abortControllers.get(uri);
    if (existing) {
      this.abortControllers.delete(uri);
      existing.abort();
    }

    return next;
  }

  /**
   * Returns the latest tracked revision number for `uri` (0 if unseen).
   */
  public getRevision(uri: string): number {
    return this.revisions.get(uri) ?? 0;
  }

  /**
   * Returns `true` if the scheduler is disposed or `rev` no longer matches the
   * latest revision for `uri`.
   */
  public isStale(uri: string, rev: number): boolean {
    return this.disposed || this.getRevision(uri) !== rev;
  }

  /**
   * Returns the `AbortSignal` bound to `(uri, rev)`, or `null` if stale.
   */
  public getSignal(uri: string, rev: number): AbortSignal | null {
    if (this.isStale(uri, rev)) {
      return null;
    }
    return this.getOrCreateController(uri).signal;
  }

  /**
   * Schedules a debounced Tier 2 task (e.g. incremental local OWL2 reasoning).
   */
  public scheduleTier2(
    uri: string,
    rev: number,
    delayMs: number,
    task: (signal: AbortSignal) => void | Promise<void>,
  ): void {
    this.scheduleTier(this.tier2Timers, uri, rev, delayMs, task);
  }

  /**
   * Schedules a debounced Tier 3 task (e.g. workspace-wide SHACL / drift analysis).
   */
  public scheduleTier3(
    uri: string,
    rev: number,
    delayMs: number,
    task: (signal: AbortSignal) => void | Promise<void>,
  ): void {
    this.scheduleTier(this.tier3Timers, uri, rev, delayMs, task);
  }

  /**
   * Cancels all pending timers and aborts all active controllers.
   */
  public dispose(): void {
    this.disposed = true;
    for (const timer of this.tier2Timers.values()) {
      clearTimeout(timer);
    }
    this.tier2Timers.clear();

    for (const timer of this.tier3Timers.values()) {
      clearTimeout(timer);
    }
    this.tier3Timers.clear();

    for (const controller of this.abortControllers.values()) {
      controller.abort();
    }
    this.abortControllers.clear();
    this.revisions.clear();
  }

  private clearTimer(timers: Map<string, ReturnType<typeof setTimeout>>, uri: string): void {
    const existing = timers.get(uri);
    if (existing !== undefined) {
      clearTimeout(existing);
      timers.delete(uri);
    }
  }

  private getOrCreateController(uri: string): AbortController {
    const existing = this.abortControllers.get(uri);
    if (existing && !existing.signal.aborted) {
      return existing;
    }
    const created = new AbortController();
    this.abortControllers.set(uri, created);
    return created;
  }

  private scheduleTier(
    timers: Map<string, ReturnType<typeof setTimeout>>,
    uri: string,
    rev: number,
    delayMs: number,
    task: (signal: AbortSignal) => void | Promise<void>,
  ): void {
    if (this.isStale(uri, rev)) {
      return;
    }
    this.clearTimer(timers, uri);

    const clampedDelay = Math.max(0, delayMs);
    const timer = setTimeout(() => {
      if (timers.get(uri) === timer) {
        timers.delete(uri);
      }
      if (this.isStale(uri, rev)) {
        return;
      }

      const controller = this.getOrCreateController(uri);
      if (controller.signal.aborted) {
        return;
      }

      try {
        const result = task(controller.signal);
        if (result !== undefined && result !== null) {
          void Promise.resolve(result).catch(() => {
            // Swallow rejected async tier tasks safely after cancellation or failure.
          });
        }
      } catch {
        // Swallow synchronous tier task errors to keep scheduler timers resilient.
      }
    }, clampedDelay);

    timers.set(uri, timer);
  }
}

/**
 * Bridges incremental OWL2 axiom deltas to an optional background worker using
 * zero-copy transferable `Uint32Array` buffers, falling back to inline execution
 * when no worker is attached.
 */
export class AsyncReasonerWorkerBridge {
  private readonly scheduler: TieredReasonerScheduler;
  private worker: ReasonerWorkerLike | null = null;
  private nextRequestId = 1;
  private readonly pendingRequests = new Map<number, PendingWorkerRequest>();
  private readonly messageHandler = (ev: { data: unknown }): void => {
    this.handleWorkerMessage(ev);
  };

  constructor(scheduler: TieredReasonerScheduler, worker?: ReasonerWorkerLike | null) {
    this.scheduler = scheduler;
    if (worker) {
      this.setWorker(worker);
    }
  }

  /**
   * Attaches or detaches the backing reasoner worker.
   */
  public setWorker(worker: ReasonerWorkerLike | null): void {
    if (this.worker === worker) {
      return;
    }
    if (this.worker && this.worker.onmessage === this.messageHandler) {
      this.worker.onmessage = null;
    }
    this.resolveAllPendingAsStale();
    this.worker = worker;
    if (this.worker) {
      this.worker.onmessage = this.messageHandler;
    }
  }

  /**
   * Returns `true` when a worker instance is currently attached.
   */
  public get hasWorker(): boolean {
    return this.worker !== null;
  }

  /**
   * Encodes an `OWL2AxiomDelta` into a flat transferable `Uint32Array` with
   * header `[assertionCount, retractionCount]` followed by 6 `u32` fields per record
   * (`type, sIdx, pIdx, oIdx, flags, extra`) referencing `stringTable`.
   */
  public encodeDeltaToPackedBuffer(delta: OWL2AxiomDelta): { buffer: Uint32Array; stringTable: string[] } {
    const stringTable: string[] = [];
    const stringIndex = new Map<string, number>();

    const intern = (value: string): number => {
      const existing = stringIndex.get(value);
      if (existing !== undefined) {
        return existing;
      }
      const idx = stringTable.length;
      stringTable.push(value);
      stringIndex.set(value, idx);
      return idx;
    };

    const packAxioms = (axioms: readonly OWL2Axiom[]): number[] => {
      const fields: number[] = [];
      for (const axiom of axioms) {
        const mapped = axiomToTypeAndIris(axiom);
        if (!mapped) {
          continue;
        }
        fields.push(
          mapped.type >>> 0,
          intern(mapped.sIri),
          intern(mapped.pIri),
          intern(mapped.oIri),
          (mapped.flags ?? 0) >>> 0,
          (mapped.extra ?? 0) >>> 0,
        );
      }
      return fields;
    };

    const assertionFields = packAxioms(delta.assertions);
    const retractionFields = packAxioms(delta.retractions);
    const assertionCount = assertionFields.length / FIELDS_PER_AXIOM;
    const retractionCount = retractionFields.length / FIELDS_PER_AXIOM;

    const buffer = new Uint32Array(HEADER_WORDS + assertionFields.length + retractionFields.length);
    buffer[0] = assertionCount >>> 0;
    buffer[1] = retractionCount >>> 0;
    buffer.set(assertionFields, HEADER_WORDS);
    buffer.set(retractionFields, HEADER_WORDS + assertionFields.length);

    return { buffer, stringTable };
  }

  /**
   * Dispatches `delta` to the attached worker (zero-copy) or executes `fallbackExecutor`
   * inline when no worker is attached, returning `null` if `(uri, rev)` is stale.
   */
  public async dispatchDelta<T>(
    uri: string,
    rev: number,
    delta: OWL2AxiomDelta,
    fallbackExecutor: () => T | Promise<T>,
  ): Promise<T | null> {
    if (this.scheduler.isStale(uri, rev)) {
      return null;
    }

    const activeWorker = this.worker;
    if (!activeWorker) {
      const fallbackResult = await fallbackExecutor();
      if (this.scheduler.isStale(uri, rev)) {
        return null;
      }
      return fallbackResult;
    }

    const signal = this.scheduler.getSignal(uri, rev);
    if (!signal || signal.aborted || this.scheduler.isStale(uri, rev)) {
      return null;
    }

    const { buffer, stringTable } = this.encodeDeltaToPackedBuffer(delta);
    const id = this.nextRequestId++;

    return new Promise<T | null>((resolve, reject) => {
      let settled = false;

      const onAbort = () => {
        if (settled) {
          return;
        }
        settled = true;
        this.pendingRequests.delete(id);
        resolve(null);
      };

      const cleanup = () => {
        signal.removeEventListener("abort", onAbort);
      };

      signal.addEventListener("abort", onAbort, { once: true });

      this.pendingRequests.set(id, {
        uri,
        rev,
        resolve: (value: unknown) => {
          if (settled) {
            return;
          }
          settled = true;
          cleanup();
          if (this.scheduler.isStale(uri, rev)) {
            resolve(null);
            return;
          }
          resolve(value as T);
        },
        reject: (reason: unknown) => {
          if (settled) {
            return;
          }
          settled = true;
          cleanup();
          reject(reason);
        },
        cleanup,
      });

      try {
        activeWorker.postMessage(
          {
            id,
            type: "applyDelta",
            uri,
            rev,
            packed: buffer,
            stringTable,
          },
          [buffer.buffer],
        );
      } catch (err: unknown) {
        if (!settled) {
          settled = true;
          this.pendingRequests.delete(id);
          cleanup();
          reject(err);
        }
      }
    });
  }

  /**
   * Detaches the worker and resolves all pending requests with `null`.
   */
  public dispose(): void {
    this.setWorker(null);
  }

  private handleWorkerMessage(ev: { data: unknown }): void {
    const raw = ev.data;
    if (!raw || typeof raw !== "object") {
      return;
    }
    const envelope = raw as WorkerResponseEnvelope;
    if (typeof envelope.id !== "number") {
      return;
    }

    const pending = this.pendingRequests.get(envelope.id);
    if (!pending) {
      return;
    }
    this.pendingRequests.delete(envelope.id);

    if (this.scheduler.isStale(pending.uri, pending.rev)) {
      pending.cleanup();
      pending.resolve(null);
      return;
    }

    if (envelope.error !== undefined && envelope.error !== null) {
      const message = typeof envelope.error === "string" ? envelope.error : JSON.stringify(envelope.error);
      pending.reject(new Error(message));
      return;
    }

    pending.resolve("result" in envelope ? envelope.result : raw);
  }

  private resolveAllPendingAsStale(): void {
    for (const [id, pending] of this.pendingRequests.entries()) {
      this.pendingRequests.delete(id);
      pending.cleanup();
      pending.resolve(null);
    }
  }
}
