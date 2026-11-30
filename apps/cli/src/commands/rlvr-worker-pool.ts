// SPDX-License-Identifier: AGPL-3.0-or-later

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Worker } from "node:worker_threads";
import type {
  RlvrBatchVerifyItemResult,
  RlvrWorkerData,
  RlvrWorkerVerifyRequest,
  RlvrWorkerVerifyResponse,
} from "./rlvr-worker.js";

export interface RlvrWorkerPoolOptions {
  numWorkers?: number | undefined;
  maxJobsPerWorker?: number | undefined;
  jobTimeoutMs?: number | undefined;
  envDirs?: string[] | undefined;
  workerUrl?: URL | undefined;
}

export interface RlvrWorkerPoolStats {
  numWorkers: number;
  activeJobs: number;
  queuedJobs: number;
  totalCompleted: number;
  recycledCount: number;
  terminatedTimeouts: number;
}

export interface RlvrBatchSubmission {
  seed: number;
  files: Record<string, string>;
  tenantId?: string | undefined;
}

interface PendingJob {
  jobId: number;
  envId: string;
  submission: RlvrBatchSubmission;
  resolve: (res: RlvrBatchVerifyItemResult) => void;
  reject: (err: Error) => void;
}

interface WorkerSlot {
  id: number;
  worker: Worker;
  busy: boolean;
  jobsCompleted: number;
  currentJob: PendingJob | null;
  timer: NodeJS.Timeout | null;
  terminating: boolean;
}

function resolveDefaultWorkerEntry(): { url: URL; execArgv?: string[] } {
  const jsUrl = new URL("./rlvr-worker.js", import.meta.url);
  if (fs.existsSync(fileURLToPath(jsUrl))) {
    return { url: jsUrl };
  }
  const hereDir = path.dirname(fileURLToPath(import.meta.url));
  const distCandidate = path.resolve(hereDir, "../../dist/commands/rlvr-worker.js");
  if (fs.existsSync(distCandidate)) {
    return { url: pathToFileURL(distCandidate) };
  }
  const tsUrl = new URL("./rlvr-worker.ts", import.meta.url);
  return { url: tsUrl };
}

export class RlvrWorkerPool {
  private readonly numWorkers: number;
  private readonly maxJobsPerWorker: number;
  private readonly jobTimeoutMs: number;
  private readonly envDirs: string[];
  private readonly workerEntry: { url: URL; execArgv?: string[] };

  private slots: WorkerSlot[] = [];
  private queue: PendingJob[] = [];
  private nextJobId = 1;
  private totalCompleted = 0;
  private recycledCount = 0;
  private terminatedTimeouts = 0;
  private isShuttingDown = false;

  constructor(options: RlvrWorkerPoolOptions = {}) {
    const cpuCount = os.cpus().length || 2;
    this.numWorkers = Math.max(1, options.numWorkers ?? Math.min(4, Math.max(1, cpuCount - 1)));
    this.maxJobsPerWorker = Math.max(1, options.maxJobsPerWorker ?? 500);
    this.jobTimeoutMs = Math.max(100, options.jobTimeoutMs ?? 15_000);
    this.envDirs = options.envDirs ? [...options.envDirs] : [];
    this.workerEntry = options.workerUrl ? { url: options.workerUrl } : resolveDefaultWorkerEntry();

    for (let i = 0; i < this.numWorkers; i++) {
      this.slots.push(this.spawnSlot(i));
    }
  }

  private spawnSlot(id: number): WorkerSlot {
    const data: RlvrWorkerData = { envDirs: this.envDirs };
    const worker = new Worker(this.workerEntry.url, {
      workerData: data,
      ...(this.workerEntry.execArgv ? { execArgv: this.workerEntry.execArgv } : {}),
    });

    const slot: WorkerSlot = {
      id,
      worker,
      busy: false,
      jobsCompleted: 0,
      currentJob: null,
      timer: null,
      terminating: false,
    };

    worker.on("message", (msg: RlvrWorkerVerifyResponse) => {
      this.handleWorkerMessage(slot, msg);
    });

    worker.on("error", (err) => {
      this.handleWorkerFailure(slot, err instanceof Error ? err : new Error(String(err)));
    });

    worker.on("exit", (code) => {
      if (slot.terminating || this.isShuttingDown) return;
      if (slot.currentJob) {
        this.handleWorkerFailure(slot, new Error(`RLVR worker #${slot.id} exited unexpectedly (code ${code})`));
      } else {
        this.replaceSlot(slot);
      }
    });

    return slot;
  }

  private clearSlotTimer(slot: WorkerSlot): void {
    if (slot.timer) {
      clearTimeout(slot.timer);
      slot.timer = null;
    }
  }

  private replaceSlot(slot: WorkerSlot): void {
    if (this.isShuttingDown) return;
    const idx = this.slots.indexOf(slot);
    if (idx === -1) return;
    const fresh = this.spawnSlot(slot.id);
    this.slots[idx] = fresh;
    this.drainQueue();
  }

  private async recycleSlot(slot: WorkerSlot): Promise<void> {
    slot.terminating = true;
    this.clearSlotTimer(slot);
    this.recycledCount++;
    try {
      await slot.worker.terminate();
    } catch {
      // ignore termination errors
    }
    this.replaceSlot(slot);
  }

  private handleWorkerMessage(slot: WorkerSlot, msg: RlvrWorkerVerifyResponse): void {
    const job = slot.currentJob;
    if (!job || job.jobId !== msg.jobId) return;

    this.clearSlotTimer(slot);
    slot.currentJob = null;
    slot.busy = false;
    slot.jobsCompleted++;
    this.totalCompleted++;

    if (msg.ok && msg.result) {
      job.resolve(msg.result);
    } else {
      job.resolve({
        seed: job.submission.seed,
        reward: 0,
        passed: false,
        rewardHacking: false,
        error: msg.error ?? "Worker verification failed",
      });
    }

    if (!this.isShuttingDown && slot.jobsCompleted >= this.maxJobsPerWorker) {
      void this.recycleSlot(slot);
    } else {
      this.drainQueue();
    }
  }

  private handleWorkerFailure(slot: WorkerSlot, err: Error): void {
    if (slot.terminating) return;
    slot.terminating = true;
    this.clearSlotTimer(slot);
    const job = slot.currentJob;
    slot.currentJob = null;
    slot.busy = false;

    if (job) {
      this.totalCompleted++;
      job.resolve({
        seed: job.submission.seed,
        reward: 0,
        passed: false,
        rewardHacking: false,
        error: err.message,
      });
    }

    void slot.worker
      .terminate()
      .catch(() => {})
      .finally(() => {
        this.replaceSlot(slot);
      });
  }

  private handleJobTimeout(slot: WorkerSlot, job: PendingJob): void {
    if (slot.terminating || slot.currentJob !== job) return;
    slot.terminating = true;
    this.clearSlotTimer(slot);
    slot.currentJob = null;
    slot.busy = false;
    this.terminatedTimeouts++;
    this.totalCompleted++;

    job.resolve({
      seed: job.submission.seed,
      reward: 0,
      passed: false,
      rewardHacking: false,
      timedOut: true,
      error: `Worker verification timed out after ${this.jobTimeoutMs}ms and was terminated.`,
    });

    void slot.worker
      .terminate()
      .catch(() => {})
      .finally(() => {
        this.replaceSlot(slot);
      });
  }

  private dispatchJob(slot: WorkerSlot, job: PendingJob): void {
    slot.busy = true;
    slot.currentJob = job;
    slot.timer = setTimeout(() => {
      this.handleJobTimeout(slot, job);
    }, this.jobTimeoutMs);

    const req: RlvrWorkerVerifyRequest = {
      jobId: job.jobId,
      type: "verify",
      envId: job.envId,
      seed: job.submission.seed,
      files: job.submission.files,
      tenantId: job.submission.tenantId ?? "rlvr-batch",
    };
    slot.worker.postMessage(req);
  }

  private drainQueue(): void {
    if (this.isShuttingDown) return;
    while (this.queue.length > 0) {
      const idleSlot = this.slots.find((s) => !s.busy && !s.terminating);
      if (!idleSlot) break;
      const nextJob = this.queue.shift()!;
      this.dispatchJob(idleSlot, nextJob);
    }
  }

  public verifyOne(envId: string, submission: RlvrBatchSubmission): Promise<RlvrBatchVerifyItemResult> {
    if (this.isShuttingDown) {
      return Promise.reject(new Error("RlvrWorkerPool is shutting down"));
    }
    return new Promise<RlvrBatchVerifyItemResult>((resolve, reject) => {
      const job: PendingJob = {
        jobId: this.nextJobId++,
        envId,
        submission,
        resolve,
        reject,
      };
      this.queue.push(job);
      this.drainQueue();
    });
  }

  public async runBatchVerify(
    envId: string,
    submissions: readonly RlvrBatchSubmission[],
  ): Promise<RlvrBatchVerifyItemResult[]> {
    return Promise.all(submissions.map((sub) => this.verifyOne(envId, sub)));
  }

  public getStats(): RlvrWorkerPoolStats {
    return {
      numWorkers: this.slots.length,
      activeJobs: this.slots.filter((s) => s.busy).length,
      queuedJobs: this.queue.length,
      totalCompleted: this.totalCompleted,
      recycledCount: this.recycledCount,
      terminatedTimeouts: this.terminatedTimeouts,
    };
  }

  public async shutdown(): Promise<void> {
    if (this.isShuttingDown) return;
    this.isShuttingDown = true;

    while (this.queue.length > 0) {
      const job = this.queue.shift()!;
      job.reject(new Error("RlvrWorkerPool shut down"));
    }

    await Promise.all(
      this.slots.map(async (slot) => {
        slot.terminating = true;
        this.clearSlotTimer(slot);
        if (slot.currentJob) {
          slot.currentJob.reject(new Error("RlvrWorkerPool shut down"));
          slot.currentJob = null;
        }
        try {
          await slot.worker.terminate();
        } catch {
          // ignore
        }
      }),
    );
    this.slots = [];
  }
}
