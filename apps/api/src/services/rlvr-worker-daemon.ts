// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Externalized RLVR worker daemon for multi-node evaluation job execution.
 *
 * Polls `RlvrHubStore` for stale `running` jobs to reclaim and pending `queued`
 * jobs to execute asynchronously, writing results and signed certificates back
 * to the durable store.
 */

import type { RlvrEvalJob, RlvrEvalJobResult, RlvrHubStore, RlvrVerificationCertificate } from "./rlvr-store.js";

export interface RlvrWorkerEvalOutcome {
  evaluation: Record<string, unknown>;
  certificate?: unknown;
}

export interface RlvrExternalWorkerDaemonOptions {
  hubStore: RlvrHubStore;
  evaluateJob: (job: RlvrEvalJob) => Promise<{ evaluation: Record<string, unknown>; certificate?: unknown }>;
  maxConcurrent?: number | undefined;
  pollIntervalMs?: number | undefined;
  staleReclaimMs?: number | undefined;
}

export interface RlvrWorkerTickResult {
  reclaimed: number;
  claimed: number;
  completed: number;
  failed: number;
}

/**
 * Polling worker daemon that reclaims stale `running` RLVR jobs and executes
 * pending `queued` jobs up to `maxConcurrent` in parallel.
 */
export class RlvrExternalWorkerDaemon {
  readonly #hubStore: RlvrHubStore;
  readonly #evaluateJob: (job: RlvrEvalJob) => Promise<RlvrWorkerEvalOutcome>;
  readonly #maxConcurrent: number;
  readonly #pollIntervalMs: number;
  readonly #staleReclaimMs: number;

  #running = false;
  #activeCount = 0;
  #timer: ReturnType<typeof setTimeout> | null = null;
  #activeTick: Promise<RlvrWorkerTickResult> | null = null;

  constructor(options: RlvrExternalWorkerDaemonOptions) {
    this.#hubStore = options.hubStore;
    this.#evaluateJob = options.evaluateJob;
    this.#maxConcurrent =
      typeof options.maxConcurrent === "number" && Number.isFinite(options.maxConcurrent) && options.maxConcurrent >= 1
        ? Math.trunc(options.maxConcurrent)
        : 4;
    this.#pollIntervalMs =
      typeof options.pollIntervalMs === "number" &&
      Number.isFinite(options.pollIntervalMs) &&
      options.pollIntervalMs >= 1
        ? Math.trunc(options.pollIntervalMs)
        : 1000;
    this.#staleReclaimMs =
      typeof options.staleReclaimMs === "number" &&
      Number.isFinite(options.staleReclaimMs) &&
      options.staleReclaimMs >= 0
        ? Math.trunc(options.staleReclaimMs)
        : 60_000;
  }

  get isRunning(): boolean {
    return this.#running;
  }

  get activeCount(): number {
    return this.#activeCount;
  }

  /**
   * Reclaims stale running jobs, claims up to `maxConcurrent` pending queued jobs,
   * runs `evaluateJob`, and records `completed` or `failed` status in `hubStore`.
   */
  async tickOnce(): Promise<{ reclaimed: number; claimed: number; completed: number; failed: number }> {
    const reclaimed = this.#hubStore.reclaimStaleRunningJobs(this.#staleReclaimMs);
    const availableSlots = Math.max(0, this.#maxConcurrent - this.#activeCount);
    if (availableSlots === 0) {
      return { reclaimed, claimed: 0, completed: 0, failed: 0 };
    }

    const pending = this.#hubStore.listPendingQueuedJobs(availableSlots);
    const claimedJobs: RlvrEvalJob[] = [];

    for (const candidate of pending) {
      const current = this.#hubStore.getEvalJob(candidate.jobId);
      if (!current || current.status !== "queued") {
        continue;
      }
      const runningJob = this.#hubStore.updateEvalJob(candidate.jobId, {
        status: "running",
        startedAtMs: Date.now(),
      });
      if (runningJob) {
        claimedJobs.push(runningJob);
      }
    }

    if (claimedJobs.length === 0) {
      return { reclaimed, claimed: 0, completed: 0, failed: 0 };
    }

    let completed = 0;
    let failed = 0;

    await Promise.all(
      claimedJobs.map(async (job) => {
        this.#activeCount++;
        try {
          const outcome = await this.#evaluateJob(job);
          const patch: Partial<Omit<RlvrEvalJob, "jobId" | "createdAtMs">> = {
            status: "completed",
            completedAtMs: Date.now(),
            result: outcome.evaluation as unknown as RlvrEvalJobResult,
          };
          if (outcome.certificate !== undefined) {
            patch.certificate = outcome.certificate as RlvrVerificationCertificate;
          }
          this.#hubStore.updateEvalJob(job.jobId, patch);
          completed++;
        } catch (err: unknown) {
          const errorMessage =
            err instanceof Error && err.message.trim().length > 0
              ? err.message
              : typeof err === "string" && err.trim().length > 0
                ? err
                : "RLVR evaluation job failed";
          this.#hubStore.updateEvalJob(job.jobId, {
            status: "failed",
            completedAtMs: Date.now(),
            error: errorMessage,
          });
          failed++;
        } finally {
          this.#activeCount = Math.max(0, this.#activeCount - 1);
        }
      }),
    );

    return {
      reclaimed,
      claimed: claimedJobs.length,
      completed,
      failed,
    };
  }

  /**
   * Starts the background polling loop using `.unref()`'d timers so Node
   * processes can exit cleanly when no other work remains.
   */
  start(): void {
    if (this.#running) {
      return;
    }
    this.#running = true;
    this.#scheduleNextTick(0);
  }

  /**
   * Stops the polling loop and awaits any in-flight tick to finish.
   */
  async stop(): Promise<void> {
    this.#running = false;
    if (this.#timer !== null) {
      clearTimeout(this.#timer);
      this.#timer = null;
    }
    if (this.#activeTick !== null) {
      try {
        await this.#activeTick;
      } catch {
        // Ignore tick errors during shutdown
      }
    }
  }

  #scheduleNextTick(delayMs: number): void {
    if (!this.#running) {
      return;
    }
    const timer = setTimeout(() => {
      this.#timer = null;
      if (!this.#running) {
        return;
      }
      const tickPromise = this.tickOnce();
      this.#activeTick = tickPromise;
      tickPromise
        .catch(() => undefined)
        .finally(() => {
          if (this.#activeTick === tickPromise) {
            this.#activeTick = null;
          }
          if (this.#running) {
            this.#scheduleNextTick(this.#pollIntervalMs);
          }
        });
    }, delayMs);
    timer.unref();
    this.#timer = timer;
  }
}
