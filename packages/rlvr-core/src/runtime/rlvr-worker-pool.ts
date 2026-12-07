// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/runtime — Hard-Preemptive `node:worker_threads` RLVR Rollout Worker Pool.
 *
 * Executes untrusted, stiff, or potentially non-terminating RLVR rollouts inside
 * isolated V8 worker threads with hard wall-clock preemption (`worker.terminate()`),
 * V8 heap ceilings (`resourceLimits.maxOldGenerationSizeMb`), and periodic worker
 * recycling (`maxRolloutsPerWorker`) to prevent WASM/JS linear-memory fragmentation.
 *
 * Works seamlessly under both compiled ESM (`node dist/`) and TypeScript dev/test
 * runners (`npx tsx`) by resolving compiled `rlvr-worker-entry.js` when present and
 * falling back to a self-contained `eval: true` worker bootstrap otherwise.
 */

import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Worker, type ResourceLimits, type WorkerOptions } from "node:worker_threads";

import type {
  RlvrWorkerRequestMessage,
  RlvrWorkerResponseMessage,
  RlvrWorkerTask,
  RlvrWorkerTaskContext,
  RlvrWorkerTaskKind,
} from "./rlvr-worker-entry.js";

export type {
  RlvrWorkerRequestMessage,
  RlvrWorkerResponseMessage,
  RlvrWorkerTask,
  RlvrWorkerTaskContext,
  RlvrWorkerTaskKind,
};

export type RlvrWorkerStatus = "ok" | "timed-out" | "oom" | "error";

export interface RlvrWorkerPoolProtocol {
  buildRequest(requestId: number, task: RlvrWorkerTask): unknown;
  parseResponse(msg: unknown): RlvrWorkerResponseMessage | null;
}

export interface RlvrWorkerPoolOptions {
  /** Number of worker threads maintained by the pool (default: 2). */
  workers?: number | undefined;
  /** Default hard wall-clock timeout per rollout in milliseconds (default: 2500). */
  defaultTimeoutMs?: number | undefined;
  /** V8 old-generation memory ceiling per worker in MiB (default: 128; pass 0 or null to disable). */
  maxMemoryMb?: number | null | undefined;
  /** Recycle a worker automatically after N completed rollouts to avoid fragmentation (default: 500). */
  maxRolloutsPerWorker?: number | undefined;
  /** Optional custom worker script path or URL; defaults to `rlvr-worker-entry.js` or inline bootstrap. */
  workerScript?: string | URL | undefined;
  /** Optional `workerData` forwarded to spawned workers. */
  workerData?: unknown;
  /** Optional custom message protocol adapter for custom `workerScript` entries. */
  protocol?: RlvrWorkerPoolProtocol | undefined;
}

export interface RlvrWorkerResult<TResult = unknown> {
  status: RlvrWorkerStatus;
  result?: TResult | undefined;
  error?: string | undefined;
  elapsedMs: number;
  workerId: number;
  recycled?: boolean | undefined;
}

export interface RlvrWorkerPoolStats {
  workers: number;
  activeTasks: number;
  queuedTasks: number;
  completedTasks: number;
  timeouts: number;
  recycles: number;
  respawns: number;
}

interface ActiveJob {
  requestId: number;
  startedAt: number;
  timeoutMs: number;
  timer: ReturnType<typeof setTimeout>;
  settled: boolean;
  resolve: (result: RlvrWorkerResult<unknown>) => void;
}

interface PendingTask {
  task: RlvrWorkerTask;
  timeoutMs: number;
  resolve: (result: RlvrWorkerResult<unknown>) => void;
}

interface WorkerSlot {
  readonly slotIndex: number;
  workerId: number;
  worker: Worker;
  busy: boolean;
  rolloutCount: number;
  activeJob: ActiveJob | null;
}

/**
 * Self-contained CommonJS bootstrap for `new Worker(code, { eval: true })`.
 * Used automatically when running directly from `.ts` sources under `npx tsx`
 * where Node's worker thread may not inherit the tsx TypeScript loader.
 */
const INLINE_NODE_WORKER_BOOTSTRAP = `
"use strict";
const { parentPort } = require("node:worker_threads");
const { performance: nodePerf } = require("node:perf_hooks");
const perf = typeof performance !== "undefined" ? performance : nodePerf;
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;

function isOomError(err) {
  if (!err || typeof err !== "object") return false;
  if (err.code === "ERR_WORKER_OUT_OF_MEMORY") return true;
  const msg = typeof err.message === "string" ? err.message : String(err);
  return /out of memory|allocation failed|heap limit|array buffer allocation failed/i.test(msg);
}

async function executeTask(task) {
  const ctx = { taskId: task.id, startedAtMs: Date.now() };
  switch (task.kind) {
    case "echo":
      return task.payload;
    case "sleep": {
      const ms = Math.max(0, Number(task.durationMs ?? 0));
      await new Promise((resolve) => setTimeout(resolve, ms));
      return task.payload;
    }
    case "spin": {
      const durationMs = task.durationMs ?? Number.POSITIVE_INFINITY;
      const start = perf.now();
      while (durationMs < 0 || !Number.isFinite(durationMs) || perf.now() - start < durationMs) {
        // Intentional synchronous CPU spin
      }
      return task.payload;
    }
    case "eval-fn": {
      if (typeof task.code !== "string" || task.code.length === 0) {
        throw new Error('RlvrWorkerTask with kind "eval-fn" requires a non-empty code string.');
      }
      const fn = new AsyncFunction("payload", "ctx", task.code);
      return await fn(task.payload, ctx);
    }
    case "module-handler": {
      if (typeof task.moduleUrl !== "string" || task.moduleUrl.length === 0) {
        throw new Error('RlvrWorkerTask with kind "module-handler" requires a non-empty moduleUrl string.');
      }
      const mod = await import(task.moduleUrl);
      const exportName = task.exportName ?? "default";
      const handler = mod[exportName];
      if (typeof handler !== "function") {
        throw new Error('Module "' + task.moduleUrl + '" does not export a callable "' + exportName + '" function.');
      }
      return await handler(task.payload, ctx);
    }
    case "custom":
      return task.payload;
    default:
      throw new Error("Unsupported RlvrWorkerTask kind: " + String(task.kind));
  }
}

if (parentPort) {
  parentPort.on("message", (msg) => {
    void (async () => {
      try {
        const result = await executeTask(msg.task);
        parentPort.postMessage({ requestId: msg.requestId, ok: true, result });
      } catch (err) {
        parentPort.postMessage({
          requestId: msg.requestId,
          ok: false,
          error: err instanceof Error ? err.message : String(err),
          stack: err instanceof Error ? err.stack : undefined,
          oom: isOomError(err),
        });
      }
    })();
  });
}
`;

function isOomMessageOrCode(err: unknown): boolean {
  if (!err || typeof err !== "object") {
    return false;
  }
  const maybeErr = err as { code?: unknown; message?: unknown };
  if (maybeErr.code === "ERR_WORKER_OUT_OF_MEMORY") {
    return true;
  }
  const msg = typeof maybeErr.message === "string" ? maybeErr.message : String(err);
  return /out of memory|allocation failed|heap limit|array buffer allocation failed/i.test(msg);
}

function resolveCompiledWorkerEntryUrl(): URL | null {
  try {
    if (!import.meta.url.endsWith(".js")) {
      return null;
    }
    const candidate = new URL("./rlvr-worker-entry.js", import.meta.url);
    if (existsSync(fileURLToPath(candidate))) {
      return candidate;
    }
  } catch {
    // Non-file URL or bundled environment — fall back to inline bootstrap
  }
  return null;
}

/**
 * Returns a self-contained browser `WebWorker` bootstrap script for hard-preemptive
 * in-browser RLVR rollouts. Callers can instantiate it via:
 *
 * ```ts
 * const blob = new Blob([createBrowserRolloutWorkerSource()], { type: "application/javascript" });
 * const worker = new Worker(URL.createObjectURL(blob), { type: "module" });
 * ```
 */
export function createBrowserRolloutWorkerSource(): string {
  return `// Auto-generated @modelscript/runtime browser RLVR rollout worker
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;

function isOomError(err) {
  if (!err || typeof err !== "object") return false;
  const msg = typeof err.message === "string" ? err.message : String(err);
  return /out of memory|allocation failed|heap limit|array buffer allocation failed/i.test(msg);
}

async function executeTask(task) {
  const ctx = { taskId: task.id, startedAtMs: Date.now() };
  switch (task.kind) {
    case "echo":
      return task.payload;
    case "sleep": {
      const ms = Math.max(0, Number(task.durationMs ?? 0));
      await new Promise((resolve) => setTimeout(resolve, ms));
      return task.payload;
    }
    case "spin": {
      const durationMs = task.durationMs ?? Number.POSITIVE_INFINITY;
      const start = performance.now();
      while (durationMs < 0 || !Number.isFinite(durationMs) || performance.now() - start < durationMs) {
        // Intentional synchronous CPU spin
      }
      return task.payload;
    }
    case "eval-fn": {
      if (typeof task.code !== "string" || task.code.length === 0) {
        throw new Error('RlvrWorkerTask with kind "eval-fn" requires a non-empty code string.');
      }
      const fn = new AsyncFunction("payload", "ctx", task.code);
      return await fn(task.payload, ctx);
    }
    case "module-handler": {
      if (typeof task.moduleUrl !== "string" || task.moduleUrl.length === 0) {
        throw new Error('RlvrWorkerTask with kind "module-handler" requires a non-empty moduleUrl string.');
      }
      const mod = await import(task.moduleUrl);
      const exportName = task.exportName ?? "default";
      const handler = mod[exportName];
      if (typeof handler !== "function") {
        throw new Error('Module "' + task.moduleUrl + '" does not export a callable "' + exportName + '" function.');
      }
      return await handler(task.payload, ctx);
    }
    case "custom":
      return task.payload;
    default:
      throw new Error("Unsupported RlvrWorkerTask kind: " + String(task.kind));
  }
}

self.onmessage = (event) => {
  const msg = event.data;
  void (async () => {
    try {
      const result = await executeTask(msg.task);
      self.postMessage({ requestId: msg.requestId, ok: true, result });
    } catch (err) {
      self.postMessage({
        requestId: msg.requestId,
        ok: false,
        error: err instanceof Error ? err.message : String(err),
        stack: err instanceof Error ? err.stack : undefined,
        oom: isOomError(err),
      });
    }
  })();
};
`;
}

/**
 * Hard-preemptive `node:worker_threads` pool for untrusted RLVR rollouts.
 */
export class RlvrWorkerPool {
  private readonly workerCount: number;
  private readonly defaultTimeoutMs: number;
  private readonly maxMemoryMb: number | null;
  private readonly maxRolloutsPerWorker: number;
  private readonly workerScript: string | URL | undefined;
  private readonly workerData: unknown;
  private readonly protocol: RlvrWorkerPoolProtocol | undefined;
  private readonly compiledEntryUrl: URL | null;

  private readonly slots: WorkerSlot[] = [];
  private readonly pendingQueue: PendingTask[] = [];
  private readonly intentionallyTerminated = new WeakSet<Worker>();
  private readonly pendingTerminations = new Set<Promise<number>>();

  private nextWorkerId = 1;
  private nextRequestId = 1;
  private activeTasks = 0;
  private completedTasks = 0;
  private timeouts = 0;
  private recycles = 0;
  private respawns = 0;
  private shutDown = false;
  private shutdownPromise: Promise<void> | null = null;

  constructor(options: RlvrWorkerPoolOptions = {}) {
    this.workerCount = Math.max(1, Math.floor(options.workers ?? 2));
    this.defaultTimeoutMs = Math.max(1, Math.floor(options.defaultTimeoutMs ?? 2500));
    this.maxMemoryMb =
      options.maxMemoryMb === null || options.maxMemoryMb === 0
        ? null
        : Math.max(16, Math.floor(options.maxMemoryMb ?? 128));
    this.maxRolloutsPerWorker = Math.max(1, Math.floor(options.maxRolloutsPerWorker ?? 500));
    this.workerScript = options.workerScript;
    this.workerData = options.workerData;
    this.protocol = options.protocol;
    this.compiledEntryUrl = this.workerScript === undefined ? resolveCompiledWorkerEntryUrl() : null;

    for (let i = 0; i < this.workerCount; i++) {
      const workerId = this.nextWorkerId++;
      const worker = this.spawnRawWorker();
      const slot: WorkerSlot = {
        slotIndex: i,
        workerId,
        worker,
        busy: false,
        rolloutCount: 0,
        activeJob: null,
      };
      this.wireWorkerListeners(slot, worker);
      worker.unref();
      this.slots.push(slot);
    }
  }

  /**
   * Executes a single rollout task on an idle worker with hard wall-clock preemption.
   */
  exec<TResult = unknown>(task: RlvrWorkerTask, timeoutMs?: number): Promise<RlvrWorkerResult<TResult>> {
    if (this.shutDown) {
      return Promise.resolve({
        status: "error",
        error: "RlvrWorkerPool has been shut down",
        elapsedMs: 0,
        workerId: -1,
      });
    }

    const effectiveTimeoutMs = Math.max(1, Math.floor(timeoutMs ?? task.timeoutMs ?? this.defaultTimeoutMs));

    return new Promise<RlvrWorkerResult<TResult>>((resolve) => {
      const pending: PendingTask = {
        task,
        timeoutMs: effectiveTimeoutMs,
        resolve: resolve as (result: RlvrWorkerResult<unknown>) => void,
      };

      const idleSlot = this.slots.find((s) => !s.busy);
      if (idleSlot) {
        this.dispatchToSlot(idleSlot, pending);
      } else {
        this.pendingQueue.push(pending);
      }
    });
  }

  /**
   * Executes a batch of rollout tasks in parallel across the pool while preserving
   * exact input order.
   */
  execBatch<TResult = unknown>(tasks: RlvrWorkerTask[], timeoutMs?: number): Promise<RlvrWorkerResult<TResult>[]> {
    return Promise.all(tasks.map((task) => this.exec<TResult>(task, timeoutMs)));
  }

  /**
   * Returns live pool health, throughput, preemption, recycle, and respawn counters.
   */
  getStats(): RlvrWorkerPoolStats {
    return {
      workers: this.shutDown ? 0 : this.slots.length,
      activeTasks: this.activeTasks,
      queuedTasks: this.pendingQueue.length,
      completedTasks: this.completedTasks,
      timeouts: this.timeouts,
      recycles: this.recycles,
      respawns: this.respawns,
    };
  }

  /**
   * Cleanly terminates all worker threads and fails any pending/in-flight tasks.
   */
  shutdown(): Promise<void> {
    if (this.shutdownPromise) {
      return this.shutdownPromise;
    }

    this.shutDown = true;

    while (this.pendingQueue.length > 0) {
      const pending = this.pendingQueue.shift();
      if (pending) {
        pending.resolve({
          status: "error",
          error: "RlvrWorkerPool has been shut down",
          elapsedMs: 0,
          workerId: -1,
        });
      }
    }

    const terminations: Promise<number>[] = [];
    for (const slot of this.slots) {
      if (slot.activeJob && !slot.activeJob.settled) {
        const job = slot.activeJob;
        job.settled = true;
        clearTimeout(job.timer);
        slot.activeJob = null;
        slot.busy = false;
        this.activeTasks = Math.max(0, this.activeTasks - 1);
        job.resolve({
          status: "error",
          error: "RlvrWorkerPool has been shut down",
          elapsedMs: performance.now() - job.startedAt,
          workerId: slot.workerId,
        });
      }
      terminations.push(this.terminateWorker(slot.worker));
    }

    for (const p of this.pendingTerminations) {
      terminations.push(p);
    }

    this.shutdownPromise = Promise.allSettled(terminations).then(() => {
      this.activeTasks = 0;
    });
    return this.shutdownPromise;
  }

  private spawnRawWorker(): Worker {
    const workerOpts: WorkerOptions = {};
    if (this.maxMemoryMb !== null) {
      const resourceLimits: ResourceLimits = {
        maxOldGenerationSizeMb: this.maxMemoryMb,
      };
      workerOpts.resourceLimits = resourceLimits;
    }
    if (this.workerData !== undefined) {
      workerOpts.workerData = this.workerData;
    }

    if (this.workerScript !== undefined) {
      return new Worker(this.workerScript, workerOpts);
    }
    if (this.compiledEntryUrl !== null) {
      return new Worker(this.compiledEntryUrl, workerOpts);
    }
    return new Worker(INLINE_NODE_WORKER_BOOTSTRAP, {
      ...workerOpts,
      eval: true,
    });
  }

  private terminateWorker(worker: Worker): Promise<number> {
    this.intentionallyTerminated.add(worker);
    const p = worker.terminate();
    this.pendingTerminations.add(p);
    void p.finally(() => {
      this.pendingTerminations.delete(p);
    });
    return p;
  }

  private respawnSlot(slot: WorkerSlot): void {
    const oldWorker = slot.worker;
    if (!this.shutDown) {
      const freshWorker = this.spawnRawWorker();
      slot.worker = freshWorker;
      slot.workerId = this.nextWorkerId++;
      slot.rolloutCount = 0;
      slot.busy = false;
      slot.activeJob = null;
      this.respawns++;
      this.wireWorkerListeners(slot, freshWorker);
      freshWorker.unref();
    }
    void this.terminateWorker(oldWorker);
  }

  private wireWorkerListeners(slot: WorkerSlot, worker: Worker): void {
    worker.on("message", (rawMsg: unknown) => {
      if (slot.worker !== worker || this.intentionallyTerminated.has(worker)) {
        return;
      }
      const msg = this.protocol ? this.protocol.parseResponse(rawMsg) : (rawMsg as RlvrWorkerResponseMessage);
      const job = slot.activeJob;
      if (!msg || !job || job.settled || msg.requestId !== job.requestId) {
        return;
      }

      job.settled = true;
      clearTimeout(job.timer);
      slot.activeJob = null;
      slot.busy = false;
      this.activeTasks = Math.max(0, this.activeTasks - 1);
      this.completedTasks++;
      slot.rolloutCount++;

      const elapsedMs = performance.now() - job.startedAt;
      const finishedWorkerId = slot.workerId;

      let recycled = false;
      if (!this.shutDown && slot.rolloutCount >= this.maxRolloutsPerWorker) {
        recycled = true;
        this.recycles++;
        this.respawnSlot(slot);
      } else if (!this.shutDown) {
        worker.unref();
      }

      if (msg.ok) {
        job.resolve({
          status: "ok",
          result: msg.result,
          elapsedMs,
          workerId: finishedWorkerId,
          recycled,
        });
      } else {
        job.resolve({
          status: msg.oom ? "oom" : "error",
          error: msg.error ?? "Worker task failed",
          elapsedMs,
          workerId: finishedWorkerId,
          recycled,
        });
      }

      this.drainQueue();
    });

    worker.on("error", (err: Error) => {
      if (slot.worker !== worker || this.intentionallyTerminated.has(worker)) {
        return;
      }
      const isOom = isOomMessageOrCode(err);
      const job = slot.activeJob;
      const crashedWorkerId = slot.workerId;

      if (job && !job.settled) {
        job.settled = true;
        clearTimeout(job.timer);
        slot.activeJob = null;
        slot.busy = false;
        this.activeTasks = Math.max(0, this.activeTasks - 1);
        this.respawnSlot(slot);
        job.resolve({
          status: isOom ? "oom" : "error",
          error: err.message || String(err),
          elapsedMs: performance.now() - job.startedAt,
          workerId: crashedWorkerId,
        });
        this.drainQueue();
      } else if (!this.shutDown) {
        this.respawnSlot(slot);
        this.drainQueue();
      }
    });

    worker.on("exit", (code: number) => {
      if (slot.worker !== worker || this.intentionallyTerminated.has(worker)) {
        return;
      }
      const job = slot.activeJob;
      const exitedWorkerId = slot.workerId;

      if (job && !job.settled) {
        job.settled = true;
        clearTimeout(job.timer);
        slot.activeJob = null;
        slot.busy = false;
        this.activeTasks = Math.max(0, this.activeTasks - 1);
        this.respawnSlot(slot);
        job.resolve({
          status: "error",
          error: `Worker ${exitedWorkerId} exited unexpectedly with code ${code}`,
          elapsedMs: performance.now() - job.startedAt,
          workerId: exitedWorkerId,
        });
        this.drainQueue();
      } else if (!this.shutDown) {
        this.respawnSlot(slot);
        this.drainQueue();
      }
    });
  }

  private dispatchToSlot(slot: WorkerSlot, pending: PendingTask): void {
    const requestId = this.nextRequestId++;
    const startedAt = performance.now();
    const dispatchedWorkerId = slot.workerId;

    slot.busy = true;
    this.activeTasks++;
    slot.worker.ref();

    const timer = setTimeout(() => {
      const currentJob = slot.activeJob;
      if (!currentJob || currentJob.requestId !== requestId || currentJob.settled) {
        return;
      }

      currentJob.settled = true;
      slot.activeJob = null;
      slot.busy = false;
      this.activeTasks = Math.max(0, this.activeTasks - 1);
      this.timeouts++;

      const elapsedMs = performance.now() - startedAt;

      // Hard-preempt the wedged worker and immediately respawn a clean replacement
      this.respawnSlot(slot);

      currentJob.resolve({
        status: "timed-out",
        error: `Worker ${dispatchedWorkerId} exceeded hard timeout of ${pending.timeoutMs}ms and was terminated`,
        elapsedMs,
        workerId: dispatchedWorkerId,
      });

      this.drainQueue();
    }, pending.timeoutMs);

    slot.activeJob = {
      requestId,
      startedAt,
      timeoutMs: pending.timeoutMs,
      timer,
      settled: false,
      resolve: pending.resolve,
    };

    const message: unknown = this.protocol
      ? this.protocol.buildRequest(requestId, pending.task)
      : ({
          requestId,
          task: pending.task,
        } satisfies RlvrWorkerRequestMessage);

    try {
      slot.worker.postMessage(message);
    } catch (err: unknown) {
      const currentJob = slot.activeJob;
      if (currentJob && !currentJob.settled) {
        currentJob.settled = true;
        clearTimeout(currentJob.timer);
        slot.activeJob = null;
        slot.busy = false;
        this.activeTasks = Math.max(0, this.activeTasks - 1);
        slot.worker.unref();
        currentJob.resolve({
          status: "error",
          error: err instanceof Error ? err.message : String(err),
          elapsedMs: performance.now() - startedAt,
          workerId: dispatchedWorkerId,
        });
        this.drainQueue();
      }
    }
  }

  private drainQueue(): void {
    if (this.shutDown) {
      return;
    }
    while (this.pendingQueue.length > 0) {
      const idleSlot = this.slots.find((s) => !s.busy);
      if (!idleSlot) {
        break;
      }
      const next = this.pendingQueue.shift();
      if (next) {
        this.dispatchToSlot(idleSlot, next);
      }
    }
  }
}
