// SPDX-License-Identifier: AGPL-3.0-or-later

import type { LibraryDatabase } from "../database.js";
import { runChatTraceClusteringSweep } from "../services/qa-cluster-refinery.js";
import { logger } from "../util/logger.js";
import { PeriodicWorker } from "../util/periodic-worker.js";

const DEFAULT_CLUSTER_SWEEP_INTERVAL_MS = 5 * 60 * 1000;

const EMPTY_SWEEP_RESULT: ReturnType<typeof runChatTraceClusteringSweep> = {
  processedTraces: 0,
  createdClusters: 0,
  updatedClusters: 0,
  clusterIds: [],
};

/**
 * Starts a periodic background worker that sweeps public, opt-in chat interaction traces
 * into `chat_episode_clusters` via `runChatTraceClusteringSweep`.
 * Backed by `PeriodicWorker` for re-entrancy protection, `.unref()`'d timer lifecycle,
 * and idempotent `stop()`.
 */
export function startChatClusterSweepWorker(
  database: LibraryDatabase,
  options?: { intervalMs?: number },
): { stop: () => void; runOnce: () => ReturnType<typeof runChatTraceClusteringSweep> } {
  const intervalMs =
    typeof options?.intervalMs === "number" && Number.isFinite(options.intervalMs) && options.intervalMs > 0
      ? Math.floor(options.intervalMs)
      : DEFAULT_CLUSTER_SWEEP_INTERVAL_MS;

  let isRunning = false;

  const runOnce = (): ReturnType<typeof runChatTraceClusteringSweep> => {
    if (isRunning || !database.isOpen()) {
      return { ...EMPTY_SWEEP_RESULT, clusterIds: [] };
    }

    isRunning = true;
    try {
      return runChatTraceClusteringSweep(database);
    } catch (err) {
      logger.error("Failed to execute chat trace clustering sweep", {
        component: "cluster-sweep-worker",
        error: err,
      });
      return { ...EMPTY_SWEEP_RESULT, clusterIds: [] };
    } finally {
      isRunning = false;
    }
  };

  const worker = new PeriodicWorker({
    name: "ChatClusterSweepWorker",
    intervalMs,
    shouldSkip: () => !database.isOpen(),
    task: () => {
      runOnce();
    },
  });
  worker.start();

  return {
    stop: () => worker.stop(),
    runOnce,
  };
}
