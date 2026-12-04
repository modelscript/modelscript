// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Hard-preemptive `node:worker_threads` pool for simulation execution.
 *
 * Isolates synchronous CPU-bound Modelica compilation (`prepareNativeSimulation`)
 * and PSCAD EMT solving (`EmtSolver.solve()`) off the Express event loop with:
 * - V8 old-generation heap limits (`resourceLimits: { maxOldGenerationSizeMb: 512 }`)
 * - Hard wall-clock deadline preemption (`worker.terminate()`)
 * - Seamless worker script resolution across compiled `dist/*.js` and `tsx` `.ts` dev/test runs
 * - Lazy worker spawning and `unref()` when idle so test runners exit cleanly
 */

import type { EmtNetlist, EmtNetlistInput, EmtSolverOptions, EmtSolverResult } from "@modelscript/pscad";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Worker, type ResourceLimits } from "node:worker_threads";
import type { NativeSimSpec } from "./native-sim-runner.js";
import {
  isWorkerOomError,
  type NativeSimPrepWorkerResult,
  type PscadSimulateWorkerInput,
  type PscadSimulateWorkerOutput,
  type SimWorkerRequestMessage,
  type SimWorkerResponseMessage,
  type SimWorkerTask,
} from "./sim-worker.js";

export type {
  NativeSimPrepWorkerResult,
  PscadSimulateWorkerInput,
  PscadSimulateWorkerOutput,
  SimWorkerRequestMessage,
  SimWorkerResponseMessage,
  SimWorkerTask,
};

export const DEFAULT_SIM_WORKER_MEMORY_MB = 512;
export const DEFAULT_SIM_WORKER_TIMEOUT_MS = 30_000;
export const DEFAULT_SIM_WORKER_POOL_SIZE = 2;
export const DEFAULT_MAX_TASKS_PER_WORKER = 250;
export const DEFAULT_SIM_WORKER_MAX_QUEUE_DEPTH = 64;

export type SimWorkerStatus = "ok" | "timed-out" | "oom" | "error";

export interface SimWorkerPoolOptions {
  /** Maximum number of worker threads maintained by the pool (default: 2). */
  workers?: number | undefined;
  /** Default hard wall-clock timeout per task in milliseconds (default: 30000). */
  defaultTimeoutMs?: number | undefined;
  /** V8 old-generation memory ceiling per worker in MiB (default: 512). */
  maxOldGenerationSizeMb?: number | undefined;
  /** Recycle an idle worker automatically after N completed tasks (default: 250). */
  maxTasksPerWorker?: number | undefined;
  /** Maximum number of queued tasks allowed when all workers are busy (default: 64). */
  maxQueueDepth?: number | undefined;
  /** Optional explicit worker script override (mainly for testing). */
  workerScript?: string | URL | undefined;
  /** Optional explicit worker execArgv override. */
  workerExecArgv?: string[] | undefined;
}

export interface SimWorkerResult<TResult = unknown> {
  status: SimWorkerStatus;
  result?: TResult | undefined;
  error?: string | undefined;
  elapsedMs: number;
  workerId: number;
  terminated?: boolean | undefined;
  recycled?: boolean | undefined;
}

export interface SimWorkerExecOptions {
  /** Per-task hard wall-clock timeout in milliseconds. */
  timeoutMs?: number | undefined;
  /** Optional custom pool instance instead of the shared API worker pool. */
  pool?: SimWorkerPool | undefined;
}

export interface SimWorkerPoolStats {
  maxWorkers: number;
  spawnedWorkers: number;
  activeTasks: number;
  queuedTasks: number;
  completedTasks: number;
  timeouts: number;
  oomErrors: number;
  recycles: number;
  respawns: number;
  terminations: number;
}

interface ActiveJob {
  requestId: number;
  startedAt: number;
  timeoutMs: number;
  timer: ReturnType<typeof setTimeout>;
  settled: boolean;
  resolve: (result: SimWorkerResult<unknown>) => void;
}

interface PendingTask {
  task: SimWorkerTask;
  timeoutMs: number;
  resolve: (result: SimWorkerResult<unknown>) => void;
}

interface WorkerSlot {
  readonly slotIndex: number;
  workerId: number;
  worker: Worker | null;
  busy: boolean;
  taskCount: number;
  activeJob: ActiveJob | null;
}

interface ResolvedWorkerEntry {
  target: string | URL;
  execArgv: string[];
}

/**
 * Extracts `tsx` loader flags from `process.execArgv` (or walks up ancestor
 * `node_modules` directories for `tsx/dist/loader.mjs`) so `node:worker_threads`
 * can load `.ts` worker modules cleanly under `tsx` without inheriting `--test`
 * or `--eval` flags that Node rejects inside worker `execArgv`.
 */
function resolveTsxWorkerExecArgv(): string[] {
  const extracted: string[] = [];
  const execArgv = process.execArgv;

  for (let i = 0; i < execArgv.length; i++) {
    const arg = execArgv[i];
    if (!arg) continue;
    if (arg === "--import" || arg === "--require" || arg === "--loader") {
      const next = execArgv[i + 1];
      if (next && /tsx/i.test(next)) {
        extracted.push(arg, next);
        i++;
      }
    } else if (/^--(import|require|loader)=.*tsx/i.test(arg)) {
      extracted.push(arg);
    }
  }

  if (extracted.length > 0) {
    return extracted;
  }

  let dir = path.dirname(fileURLToPath(import.meta.url));
  for (let depth = 0; depth < 8; depth++) {
    const loaderPath = path.join(dir, "node_modules", "tsx", "dist", "loader.mjs");
    if (existsSync(loaderPath)) {
      const preflightPath = path.join(dir, "node_modules", "tsx", "dist", "preflight.cjs");
      const out: string[] = [];
      if (existsSync(preflightPath)) {
        out.push("--require", preflightPath);
      }
      out.push("--import", pathToFileURL(loaderPath).href);
      return out;
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }

  return ["--import", "tsx"];
}

function resolveSimWorkerEntry(customScript?: string | URL, customExecArgv?: string[]): ResolvedWorkerEntry {
  if (customScript !== undefined) {
    const scriptStr = customScript instanceof URL ? customScript.href : customScript;
    const isTs = scriptStr.endsWith(".ts") || scriptStr.endsWith(".mts");
    return {
      target: customScript,
      execArgv: customExecArgv ?? (isTs ? resolveTsxWorkerExecArgv() : []),
    };
  }

  const selfUrl = import.meta.url;
  const preferTs = selfUrl.endsWith(".ts") || selfUrl.endsWith(".mts");
  const primary = new URL(preferTs ? "./sim-worker.ts" : "./sim-worker.js", selfUrl);
  if (existsSync(fileURLToPath(primary))) {
    return {
      target: primary,
      execArgv: customExecArgv ?? (preferTs ? resolveTsxWorkerExecArgv() : []),
    };
  }

  const fallback = new URL(preferTs ? "./sim-worker.js" : "./sim-worker.ts", selfUrl);
  if (existsSync(fileURLToPath(fallback))) {
    const isTs = !preferTs;
    return {
      target: fallback,
      execArgv: customExecArgv ?? (isTs ? resolveTsxWorkerExecArgv() : []),
    };
  }

  throw new Error(`Unable to locate sim-worker entry next to ${selfUrl}`);
}

function sanitizeEmtNetlistForWorker(netlist: EmtNetlist | EmtNetlistInput): EmtNetlist | EmtNetlistInput {
  const maybeBlocks = netlist.customFortranBlocks;
  if (!maybeBlocks || !maybeBlocks.some((b) => typeof b.step === "function" || typeof b.dsoutStep === "function")) {
    return netlist;
  }
  return {
    ...netlist,
    customFortranBlocks: maybeBlocks.map((block) => ({
      ...block,
      step: undefined,
      dsoutStep: undefined,
    })),
  };
}

function sanitizeEmtOptionsForWorker(options: EmtSolverOptions): EmtSolverOptions {
  if (
    options.onStep === undefined &&
    options.boundaryFeeds === undefined &&
    options.fmuCompanions === undefined &&
    options.drmLicenseOptions === undefined
  ) {
    return options;
  }
  return {
    ...options,
    onStep: undefined,
    boundaryFeeds: undefined,
    fmuCompanions: undefined,
    drmLicenseOptions: undefined,
  };
}

/**
 * Worker-thread isolation pool for CPU-bound simulation tasks.
 */
export class SimWorkerPool {
  private readonly workerCount: number;
  private readonly defaultTimeoutMs: number;
  private readonly maxOldGenerationSizeMb: number;
  private readonly maxTasksPerWorker: number;
  private readonly maxQueueDepth: number;
  private readonly resolvedEntry: ResolvedWorkerEntry;

  private readonly slots: WorkerSlot[] = [];
  private readonly pendingQueue: PendingTask[] = [];
  private readonly intentionallyTerminated = new WeakSet<Worker>();
  private readonly pendingTerminations = new Set<Promise<number>>();

  private nextWorkerId = 1;
  private nextRequestId = 1;
  private activeTasks = 0;
  private completedTasks = 0;
  private timeouts = 0;
  private oomErrors = 0;
  private recycles = 0;
  private respawns = 0;
  private terminations = 0;
  private shutDown = false;
  private shutdownPromise: Promise<void> | null = null;

  constructor(options: SimWorkerPoolOptions = {}) {
    const envSize = Number(process.env["SIM_WORKER_POOL_SIZE"]);
    const defaultSize = Number.isFinite(envSize) && envSize >= 1 ? envSize : DEFAULT_SIM_WORKER_POOL_SIZE;
    this.workerCount = Math.max(1, Math.floor(options.workers ?? defaultSize));
    this.defaultTimeoutMs = Math.max(1, Math.floor(options.defaultTimeoutMs ?? DEFAULT_SIM_WORKER_TIMEOUT_MS));

    const envMem = Number(process.env["SIM_WORKER_MAX_MEMORY_MB"]);
    const defaultMem = Number.isFinite(envMem) && envMem >= 64 ? envMem : DEFAULT_SIM_WORKER_MEMORY_MB;
    this.maxOldGenerationSizeMb = Math.max(32, Math.floor(options.maxOldGenerationSizeMb ?? defaultMem));
    this.maxTasksPerWorker = Math.max(1, Math.floor(options.maxTasksPerWorker ?? DEFAULT_MAX_TASKS_PER_WORKER));

    const envQueueDepth = Number(process.env["SIM_WORKER_MAX_QUEUE_DEPTH"]);
    const defaultQueueDepth =
      Number.isFinite(envQueueDepth) && envQueueDepth >= 1 ? envQueueDepth : DEFAULT_SIM_WORKER_MAX_QUEUE_DEPTH;
    this.maxQueueDepth = Math.max(0, Math.floor(options.maxQueueDepth ?? defaultQueueDepth));

    this.resolvedEntry = resolveSimWorkerEntry(options.workerScript, options.workerExecArgv);

    for (let i = 0; i < this.workerCount; i++) {
      this.slots.push({
        slotIndex: i,
        workerId: 0,
        worker: null,
        busy: false,
        taskCount: 0,
        activeJob: null,
      });
    }
  }

  /**
   * Executes a simulation task inside an isolated V8 worker thread with hard
   * wall-clock deadline enforcement (`worker.terminate()`).
   */
  exec<TResult = unknown>(task: SimWorkerTask, timeoutMs?: number): Promise<SimWorkerResult<TResult>> {
    if (this.shutDown) {
      return Promise.resolve({
        status: "error",
        error: "SimWorkerPool has been shut down",
        elapsedMs: 0,
        workerId: -1,
      });
    }

    const idleSlot = this.slots.find((s) => !s.busy);
    if (!idleSlot && this.pendingQueue.length >= this.maxQueueDepth) {
      return Promise.resolve({
        status: "error",
        error: "Simulation worker pool queue saturated",
        elapsedMs: 0,
        workerId: -1,
        terminated: false,
      });
    }

    const effectiveTimeoutMs = Math.max(1, Math.floor(timeoutMs ?? this.defaultTimeoutMs));

    return new Promise<SimWorkerResult<TResult>>((resolve) => {
      const pending: PendingTask = {
        task,
        timeoutMs: effectiveTimeoutMs,
        resolve: resolve as (result: SimWorkerResult<unknown>) => void,
      };

      if (idleSlot) {
        this.dispatchToSlot(idleSlot, pending);
      } else {
        this.pendingQueue.push(pending);
      }
    });
  }

  /**
   * Returns live worker pool health and preemption counters.
   */
  getStats(): SimWorkerPoolStats {
    return {
      maxWorkers: this.shutDown ? 0 : this.slots.length,
      spawnedWorkers: this.shutDown ? 0 : this.slots.filter((s) => s.worker !== null).length,
      activeTasks: this.activeTasks,
      queuedTasks: this.pendingQueue.length,
      completedTasks: this.completedTasks,
      timeouts: this.timeouts,
      oomErrors: this.oomErrors,
      recycles: this.recycles,
      respawns: this.respawns,
      terminations: this.terminations,
    };
  }

  /**
   * Terminates all active and idle workers and rejects any pending tasks.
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
          error: "SimWorkerPool has been shut down",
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
          error: "SimWorkerPool has been shut down",
          elapsedMs: performance.now() - job.startedAt,
          workerId: slot.workerId,
        });
      }
      if (slot.worker) {
        const w = slot.worker;
        slot.worker = null;
        terminations.push(this.terminateWorker(w));
      }
    }

    for (const p of this.pendingTerminations) {
      terminations.push(p);
    }

    this.shutdownPromise = Promise.allSettled(terminations).then(() => {
      this.activeTasks = 0;
    });
    return this.shutdownPromise;
  }

  private ensureSlotWorker(slot: WorkerSlot): Worker {
    if (slot.worker) {
      return slot.worker;
    }

    const resourceLimits: ResourceLimits = {
      maxOldGenerationSizeMb: this.maxOldGenerationSizeMb,
    };

    const workerEnv: Record<string, string> = {};
    if (process.env["NODE_ENV"]) {
      workerEnv["NODE_ENV"] = process.env["NODE_ENV"];
    }

    const worker = new Worker(this.resolvedEntry.target, {
      execArgv: this.resolvedEntry.execArgv,
      resourceLimits,
      env: workerEnv,
    });

    if (slot.workerId !== 0) {
      this.respawns++;
    }
    slot.workerId = this.nextWorkerId++;
    slot.worker = worker;
    slot.taskCount = 0;

    this.wireWorkerListeners(slot, worker);
    return worker;
  }

  private terminateWorker(worker: Worker): Promise<number> {
    this.intentionallyTerminated.add(worker);
    this.terminations++;
    const p = worker.terminate();
    this.pendingTerminations.add(p);
    void p.finally(() => {
      this.pendingTerminations.delete(p);
    });
    return p;
  }

  private wireWorkerListeners(slot: WorkerSlot, worker: Worker): void {
    worker.on("message", (msg: SimWorkerResponseMessage) => {
      if (slot.worker !== worker || this.intentionallyTerminated.has(worker)) {
        return;
      }
      const job = slot.activeJob;
      if (!job || job.settled || msg.requestId !== job.requestId) {
        return;
      }

      job.settled = true;
      clearTimeout(job.timer);
      slot.activeJob = null;
      slot.busy = false;
      this.activeTasks = Math.max(0, this.activeTasks - 1);
      this.completedTasks++;
      slot.taskCount++;

      const elapsedMs = performance.now() - job.startedAt;
      const finishedWorkerId = slot.workerId;

      let recycled = false;
      if (!this.shutDown && slot.taskCount >= this.maxTasksPerWorker) {
        recycled = true;
        this.recycles++;
        slot.worker = null;
        slot.taskCount = 0;
        void this.terminateWorker(worker);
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
        const isOom = Boolean(msg.oom);
        if (isOom) {
          this.oomErrors++;
        }
        job.resolve({
          status: isOom ? "oom" : "error",
          error: msg.error ?? "Simulation worker task failed",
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
      const isOom = isWorkerOomError(err);
      if (isOom) {
        this.oomErrors++;
      }
      const job = slot.activeJob;
      const crashedWorkerId = slot.workerId;

      slot.worker = null;
      slot.taskCount = 0;
      void this.terminateWorker(worker);

      if (job && !job.settled) {
        job.settled = true;
        clearTimeout(job.timer);
        slot.activeJob = null;
        slot.busy = false;
        this.activeTasks = Math.max(0, this.activeTasks - 1);
        job.resolve({
          status: isOom ? "oom" : "error",
          error: err.message || String(err),
          elapsedMs: performance.now() - job.startedAt,
          workerId: crashedWorkerId,
        });
      } else {
        slot.busy = false;
      }

      this.drainQueue();
    });

    worker.on("exit", (code: number) => {
      if (slot.worker !== worker || this.intentionallyTerminated.has(worker)) {
        return;
      }
      const job = slot.activeJob;
      const exitedWorkerId = slot.workerId;

      slot.worker = null;
      slot.taskCount = 0;

      if (job && !job.settled) {
        job.settled = true;
        clearTimeout(job.timer);
        slot.activeJob = null;
        slot.busy = false;
        this.activeTasks = Math.max(0, this.activeTasks - 1);
        job.resolve({
          status: "error",
          error: `Simulation worker ${exitedWorkerId} exited unexpectedly with code ${code}`,
          elapsedMs: performance.now() - job.startedAt,
          workerId: exitedWorkerId,
        });
      } else {
        slot.busy = false;
      }

      this.drainQueue();
    });
  }

  private dispatchToSlot(slot: WorkerSlot, pending: PendingTask): void {
    let worker: Worker;
    try {
      worker = this.ensureSlotWorker(slot);
    } catch (err: unknown) {
      pending.resolve({
        status: "error",
        error: err instanceof Error ? err.message : String(err),
        elapsedMs: 0,
        workerId: -1,
      });
      return;
    }

    const requestId = this.nextRequestId++;
    const startedAt = performance.now();
    const dispatchedWorkerId = slot.workerId;

    slot.busy = true;
    this.activeTasks++;
    worker.ref();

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
      const wedgedWorker = slot.worker;
      slot.worker = null;
      slot.taskCount = 0;

      const finishTimeout = () => {
        currentJob.resolve({
          status: "timed-out",
          error: `Simulation worker ${dispatchedWorkerId} exceeded hard timeout of ${pending.timeoutMs}ms and was terminated`,
          elapsedMs,
          workerId: dispatchedWorkerId,
          terminated: true,
        });
        this.drainQueue();
      };

      if (wedgedWorker) {
        void this.terminateWorker(wedgedWorker).finally(finishTimeout);
      } else {
        finishTimeout();
      }
    }, pending.timeoutMs);

    slot.activeJob = {
      requestId,
      startedAt,
      timeoutMs: pending.timeoutMs,
      timer,
      settled: false,
      resolve: pending.resolve,
    };

    const message: SimWorkerRequestMessage = {
      requestId,
      task: pending.task,
    };

    try {
      worker.postMessage(message);
    } catch (err: unknown) {
      const currentJob = slot.activeJob;
      if (currentJob && !currentJob.settled) {
        currentJob.settled = true;
        clearTimeout(currentJob.timer);
        slot.activeJob = null;
        slot.busy = false;
        this.activeTasks = Math.max(0, this.activeTasks - 1);
        worker.unref();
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

let sharedPool: SimWorkerPool | null = null;

/**
 * Returns the lazily initialized process-wide `SimWorkerPool`.
 */
export function getSharedSimWorkerPool(): SimWorkerPool {
  if (!sharedPool) {
    sharedPool = new SimWorkerPool({
      maxOldGenerationSizeMb: DEFAULT_SIM_WORKER_MEMORY_MB,
    });
  }
  return sharedPool;
}

/**
 * Terminates and clears the process-wide `SimWorkerPool`, if initialized.
 */
export async function shutdownSharedSimWorkerPool(): Promise<void> {
  if (!sharedPool) return;
  const pool = sharedPool;
  sharedPool = null;
  await pool.shutdown();
}

/**
 * Executes an arbitrary `SimWorkerTask` inside an isolated worker thread.
 */
export function runInSimWorker<TResult = unknown>(
  task: SimWorkerTask,
  execOptions: SimWorkerExecOptions = {},
): Promise<SimWorkerResult<TResult>> {
  const pool = execOptions.pool ?? getSharedSimWorkerPool();
  return pool.exec<TResult>(task, execOptions.timeoutMs);
}

/**
 * Executes `EmtSolver.solve()` on a structured-cloneable `EmtNetlist` inside an
 * isolated worker thread with memory and wall-clock limits.
 */
export function runEmtSolveInWorker(
  netlist: EmtNetlist | EmtNetlistInput,
  options: EmtSolverOptions,
  execOptions: SimWorkerExecOptions = {},
): Promise<SimWorkerResult<EmtSolverResult>> {
  return runInSimWorker<EmtSolverResult>(
    {
      kind: "emt-solve",
      netlist: sanitizeEmtNetlistForWorker(netlist),
      options: sanitizeEmtOptionsForWorker(options),
    },
    execOptions,
  );
}

/**
 * Executes the full PSCAD parse + netlist + lint + `EmtSolver.solve()` pipeline
 * inside an isolated worker thread.
 */
export function runPscadSimulateInWorker(
  input: PscadSimulateWorkerInput,
  execOptions: SimWorkerExecOptions = {},
): Promise<SimWorkerResult<PscadSimulateWorkerOutput>> {
  return runInSimWorker<PscadSimulateWorkerOutput>(
    {
      kind: "pscad-simulate",
      input,
    },
    execOptions,
  );
}

/**
 * Executes Modelica flattening and C simulation preparation (`prepareNativeSimulation`)
 * inside an isolated worker thread with hard deadline preemption.
 */
export function runPrepareNativeSimulationInWorker(
  workingDir: string,
  spec: NativeSimSpec,
  execOptions: SimWorkerExecOptions = {},
): Promise<SimWorkerResult<NativeSimPrepWorkerResult | null>> {
  return runInSimWorker<NativeSimPrepWorkerResult | null>(
    {
      kind: "prepare-native-sim",
      workingDir,
      spec,
    },
    execOptions,
  );
}
