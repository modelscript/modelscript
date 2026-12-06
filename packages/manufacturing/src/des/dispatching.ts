// SPDX-License-Identifier: AGPL-3.0-or-later

/** Priority dispatching rule for selecting the next queued job at a workstation. */
export type DispatchRule = "FIFO" | "SPT" | "EDD" | "CRITICAL_RATIO";

/** Shop-floor material flow control policy. */
export type ControlPolicy = "PUSH" | "KANBAN" | "CONWIP";

/** Job descriptor evaluated by dispatching rules. */
export interface DispatchJob {
  jobId: string;
  partFamily: string;
  arrivalSec: number;
  processingSec: number;
  dueDateSec: number;
  remainingWorkSec: number;
}

/** Sequence-dependent setup/changeover time matrix indexed by `[fromFamily][toFamily]` in seconds. */
export type ChangeoverMatrix = Record<string, Record<string, number>>;

/** Looks up sequence-dependent changeover duration in seconds between part families. */
export function lookupChangeoverSec(
  matrix: ChangeoverMatrix | undefined,
  fromFamily: string | undefined,
  toFamily: string,
): number {
  if (!matrix || !fromFamily) {
    return 0;
  }
  const row = matrix[fromFamily];
  if (!row) {
    return 0;
  }
  const value = row[toFamily];
  if (value !== undefined && Number.isFinite(value)) {
    return Math.max(0, value);
  }
  return 0;
}

function jobPriorityScore(job: DispatchJob, rule: DispatchRule, nowSec: number): number {
  switch (rule) {
    case "FIFO":
      return job.arrivalSec;
    case "SPT":
      return job.processingSec;
    case "EDD":
      return job.dueDateSec;
    case "CRITICAL_RATIO": {
      const remaining = Math.max(1e-6, job.remainingWorkSec);
      return (job.dueDateSec - nowSec) / remaining;
    }
  }
}

/** Selects the highest-priority job (lowest score) from `queue` according to `rule`. */
export function selectNextJob<T extends DispatchJob>(
  queue: readonly T[],
  rule: DispatchRule,
  nowSec: number,
): T | undefined {
  let bestJob: T | undefined;
  let bestScore = Infinity;

  for (const job of queue) {
    const score = jobPriorityScore(job, rule, nowSec);
    if (bestJob === undefined || score < bestScore) {
      bestJob = job;
      bestScore = score;
    }
  }

  return bestJob;
}
