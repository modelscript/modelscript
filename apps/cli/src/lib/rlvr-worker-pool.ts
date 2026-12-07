// SPDX-License-Identifier: AGPL-3.0-or-later

import { RlvrWorkerPool as CoreRlvrWorkerPool, type RlvrWorkerPoolProtocol } from "@modelscript/rlvr-core";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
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

interface WorkerVerifyPayload {
  envId: string;
  submission: RlvrBatchSubmission;
}

function resolveDefaultWorkerEntry(): URL {
  const jsUrl = new URL("./rlvr-worker.js", import.meta.url);
  if (fs.existsSync(fileURLToPath(jsUrl))) {
    return jsUrl;
  }
  const hereDir = path.dirname(fileURLToPath(import.meta.url));
  const distCandidate = path.resolve(hereDir, "../../dist/lib/rlvr-worker.js");
  if (fs.existsSync(distCandidate)) {
    return pathToFileURL(distCandidate);
  }
  return new URL("./rlvr-worker.ts", import.meta.url);
}

const CLI_WORKER_PROTOCOL: RlvrWorkerPoolProtocol = {
  buildRequest(requestId, task) {
    const payload = task.payload as WorkerVerifyPayload;
    const req: RlvrWorkerVerifyRequest = {
      jobId: requestId,
      type: "verify",
      envId: payload.envId,
      seed: payload.submission.seed,
      files: payload.submission.files,
      tenantId: payload.submission.tenantId ?? "rlvr-batch",
    };
    return req;
  },
  parseResponse(rawMsg) {
    const msg = rawMsg as RlvrWorkerVerifyResponse | null | undefined;
    if (!msg || typeof msg.jobId !== "number") {
      return null;
    }
    return {
      requestId: msg.jobId,
      ok: Boolean(msg.ok && msg.result),
      result: msg.result,
      error: msg.error ?? (msg.ok ? undefined : "Worker verification failed"),
    };
  },
};

export class RlvrWorkerPool {
  private readonly jobTimeoutMs: number;
  private readonly pool: CoreRlvrWorkerPool;
  private isShuttingDown = false;

  constructor(options: RlvrWorkerPoolOptions = {}) {
    const cpuCount = os.cpus().length || 2;
    const numWorkers = Math.max(1, options.numWorkers ?? Math.min(4, Math.max(1, cpuCount - 1)));
    const maxJobsPerWorker = Math.max(1, options.maxJobsPerWorker ?? 500);
    this.jobTimeoutMs = Math.max(100, options.jobTimeoutMs ?? 15_000);
    const workerData: RlvrWorkerData = {
      envDirs: options.envDirs ? [...options.envDirs] : [],
    };
    const workerUrl = options.workerUrl ?? resolveDefaultWorkerEntry();

    this.pool = new CoreRlvrWorkerPool({
      workers: numWorkers,
      maxRolloutsPerWorker: maxJobsPerWorker,
      defaultTimeoutMs: this.jobTimeoutMs,
      maxMemoryMb: null,
      workerScript: workerUrl,
      workerData,
      protocol: CLI_WORKER_PROTOCOL,
    });
  }

  public async verifyOne(envId: string, submission: RlvrBatchSubmission): Promise<RlvrBatchVerifyItemResult> {
    if (this.isShuttingDown) {
      throw new Error("RlvrWorkerPool is shutting down");
    }

    const res = await this.pool.exec<RlvrBatchVerifyItemResult>({
      kind: "custom",
      payload: { envId, submission } satisfies WorkerVerifyPayload,
    });

    if (this.isShuttingDown && res.status === "error" && res.error === "RlvrWorkerPool has been shut down") {
      throw new Error("RlvrWorkerPool shut down");
    }
    if (res.status === "ok" && res.result) {
      return res.result;
    }
    if (res.status === "timed-out") {
      return {
        seed: submission.seed,
        reward: 0,
        passed: false,
        rewardHacking: false,
        timedOut: true,
        error: `Worker verification timed out after ${this.jobTimeoutMs}ms and was terminated.`,
      };
    }
    return {
      seed: submission.seed,
      reward: 0,
      passed: false,
      rewardHacking: false,
      error: res.error ?? "Worker verification failed",
    };
  }

  public async runBatchVerify(
    envId: string,
    submissions: readonly RlvrBatchSubmission[],
  ): Promise<RlvrBatchVerifyItemResult[]> {
    return Promise.all(submissions.map((sub) => this.verifyOne(envId, sub)));
  }

  public getStats(): RlvrWorkerPoolStats {
    const stats = this.pool.getStats();
    return {
      numWorkers: stats.workers,
      activeJobs: stats.activeTasks,
      queuedJobs: stats.queuedTasks,
      totalCompleted: stats.completedTasks,
      recycledCount: stats.recycles,
      terminatedTimeouts: stats.timeouts,
    };
  }

  public async shutdown(): Promise<void> {
    if (this.isShuttingDown) return;
    this.isShuttingDown = true;
    await this.pool.shutdown();
  }
}
