// SPDX-License-Identifier: AGPL-3.0-or-later

import { SANDBOX_WORKER_CODE } from "./sandbox-worker-code.js";
import type { WorkerOutgoingMessage, WorkerStageMessage, WorkerTaskRequest } from "./worker-protocol.js";

export const DEFAULT_SANDBOX_TASK_TIMEOUT_MS = 30_000;

interface PendingTask {
  worker: Worker;
  cleanup: () => void;
  reject: (err: Error) => void;
}

let activeWorker: Worker | null = null;
let activeWorkerBlobUrl: string | null = null;
const pendingTasks = new Set<PendingTask>();

function resetActiveWorker(targetWorker?: Worker): void {
  if (targetWorker && activeWorker !== targetWorker) return;
  if (activeWorker) {
    try {
      activeWorker.terminate();
    } catch {
      // Ignore termination errors on a crashed/hung worker
    }
    activeWorker = null;
  }
  if (activeWorkerBlobUrl) {
    try {
      URL.revokeObjectURL(activeWorkerBlobUrl);
    } catch {
      // Ignore blob revocation errors
    }
    activeWorkerBlobUrl = null;
  }
}

function rejectPendingTasksForWorker(targetWorker: Worker | null, reason: Error): void {
  for (const task of Array.from(pendingTasks)) {
    if (targetWorker === null || task.worker === targetWorker) {
      pendingTasks.delete(task);
      task.cleanup();
      task.reject(reason);
    }
  }
}

function getOrCreateWorker(): Worker {
  if (activeWorker) return activeWorker;

  if (typeof window === "undefined" || typeof Worker === "undefined") {
    throw new Error("Web Workers are not supported in this environment");
  }

  const blob = new Blob([SANDBOX_WORKER_CODE], {
    type: "application/javascript",
  });
  activeWorkerBlobUrl = URL.createObjectURL(blob);
  activeWorker = new Worker(activeWorkerBlobUrl);

  return activeWorker;
}

export function terminateSandboxWorker(): void {
  const prevWorker = activeWorker;
  resetActiveWorker();
  rejectPendingTasksForWorker(prevWorker, new Error("Sandbox worker terminated"));
  rejectPendingTasksForWorker(null, new Error("Sandbox worker terminated"));
}

export interface SandboxTaskOptions {
  timeoutMs?: number | undefined;
}

export interface SandboxTaskResult<T = unknown> {
  result: T;
  durationMs: number;
  memoryUsageBytes?: number | undefined;
}

/**
 * Dispatches an engineering parse or lint task to the background Web Worker,
 * completely isolating heavy parsing from the main UI thread.
 */
export function runSandboxTask<T = unknown>(
  request: WorkerTaskRequest,
  onStageUpdate?: ((msg: WorkerStageMessage) => void) | undefined,
  options?: SandboxTaskOptions | number | undefined,
): Promise<SandboxTaskResult<T>> {
  const timeoutMs = typeof options === "number" ? options : (options?.timeoutMs ?? DEFAULT_SANDBOX_TASK_TIMEOUT_MS);

  return new Promise((resolve, reject) => {
    let worker: Worker | null = null;
    let timeoutHandle: ReturnType<typeof setTimeout> | null = null;
    let settled = false;

    const cleanup = () => {
      if (timeoutHandle !== null) {
        clearTimeout(timeoutHandle);
        timeoutHandle = null;
      }
      if (worker) {
        worker.removeEventListener("message", handleMessage);
        worker.removeEventListener("error", handleError);
      }
    };

    const settleResolve = (value: SandboxTaskResult<T>) => {
      if (settled) return;
      settled = true;
      pendingTasks.delete(taskEntry);
      cleanup();
      resolve(value);
    };

    const settleReject = (err: Error) => {
      if (settled) return;
      settled = true;
      pendingTasks.delete(taskEntry);
      cleanup();
      reject(err);
    };

    const handleMessage = (e: MessageEvent<WorkerOutgoingMessage>) => {
      const msg = e.data;
      if (!msg || msg.id !== request.id) return;

      if (msg.type === "STAGE_UPDATE") {
        onStageUpdate?.(msg);
      } else if (msg.type === "SUCCESS") {
        settleResolve({
          result: msg.result as T,
          durationMs: msg.durationMs,
          memoryUsageBytes: msg.memoryUsageBytes,
        });
      } else if (msg.type === "ERROR") {
        settleReject(new Error(msg.error));
      }
    };

    const handleError = (err: ErrorEvent) => {
      const crashErr = new Error(`Worker fatal crash: ${err?.message || "Unknown worker error"}`);
      const crashedWorker = worker;
      if (crashedWorker) {
        resetActiveWorker(crashedWorker);
        settleReject(crashErr);
        rejectPendingTasksForWorker(crashedWorker, crashErr);
      } else {
        settleReject(crashErr);
      }
    };

    let taskEntry!: PendingTask;

    try {
      worker = getOrCreateWorker();
      taskEntry = {
        worker,
        cleanup,
        reject: settleReject,
      };
      pendingTasks.add(taskEntry);

      worker.addEventListener("message", handleMessage);
      worker.addEventListener("error", handleError);

      if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
        timeoutHandle = setTimeout(() => {
          settleReject(new Error(`Sandbox worker task timed out after ${timeoutMs}ms`));
          terminateSandboxWorker();
        }, timeoutMs);
      }

      worker.postMessage(request);
    } catch (err) {
      cleanup();
      if (taskEntry) {
        pendingTasks.delete(taskEntry);
      }
      reject(err);
    }
  });
}
