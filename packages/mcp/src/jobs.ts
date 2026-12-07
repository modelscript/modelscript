// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @module @modelscript/mcp/jobs
 *
 * Asynchronous job manager with human-in-the-loop (`needs_input`) clarification support
 * for long-running ECAD, CAD, and simulation MCP workflows.
 */

import { randomUUID } from "node:crypto";

/**
 * Lifecycle status of an asynchronous MCP job.
 */
export type McpJobStatus = "queued" | "running" | "needs_input" | "completed" | "failed" | "cancelled";

/**
 * Clarification question emitted by an asynchronous job during human-in-the-loop suspension.
 */
export interface McpJobQuestion {
  id: string;
  prompt: string;
  choices?: string[] | undefined;
  defaultValue?: string | undefined;
  required: boolean;
}

/**
 * Public serializable snapshot of an asynchronous MCP job.
 */
export interface McpJobRecord {
  jobId: string;
  kind: string;
  status: McpJobStatus;
  progressPct: number;
  stage: string;
  createdAt: string;
  updatedAt: string;
  pendingQuestions: McpJobQuestion[];
  answers: Record<string, string>;
  result?: unknown;
  error?: string | undefined;
  logs: string[];
}

/**
 * Execution context passed to a job runner function.
 */
export interface JobRunContext {
  jobId: string;
  signal: AbortSignal;
  answers: Record<string, string>;
  reportProgress: (progressPct: number, stage: string, log?: string) => void;
  requestInput: (questions: McpJobQuestion[]) => Promise<Record<string, string>>;
}

interface InputWaiter {
  resolve: (answers: Record<string, string>) => void;
  reject: (reason: Error) => void;
}

interface InternalJobState {
  jobId: string;
  kind: string;
  status: McpJobStatus;
  progressPct: number;
  stage: string;
  createdAt: string;
  updatedAt: string;
  finishedAtMs?: number | undefined;
  pendingQuestions: McpJobQuestion[];
  answers: Record<string, string>;
  result?: unknown;
  error?: string | undefined;
  logs: string[];
  abortController: AbortController;
  timeoutMs: number;
  timeoutTimer?: NodeJS.Timeout | undefined;
  pendingRunner?: ((ctx: JobRunContext) => Promise<unknown>) | undefined;
  inputWaiter?: InputWaiter | undefined;
}

const DEFAULT_JOB_TIMEOUT_MS = 120_000;
const DEFAULT_MAX_COMPLETED_JOBS = 100;
const DEFAULT_COMPLETED_TTL_MS = 30 * 60_000;

/**
 * Configuration options for {@link McpJobManager} bounded job retention.
 */
export interface McpJobManagerOptions {
  maxCompletedJobs?: number | undefined;
  completedTtlMs?: number | undefined;
}

function isTerminalStatus(status: McpJobStatus): boolean {
  return status === "completed" || status === "failed" || status === "cancelled";
}

function cloneQuestion(question: McpJobQuestion): McpJobQuestion {
  return {
    id: question.id,
    prompt: question.prompt,
    required: question.required,
    ...(question.choices !== undefined ? { choices: [...question.choices] } : {}),
    ...(question.defaultValue !== undefined ? { defaultValue: question.defaultValue } : {}),
  };
}

function toPublicRecord(state: InternalJobState): McpJobRecord {
  return {
    jobId: state.jobId,
    kind: state.kind,
    status: state.status,
    progressPct: state.progressPct,
    stage: state.stage,
    createdAt: state.createdAt,
    updatedAt: state.updatedAt,
    pendingQuestions: state.pendingQuestions.map(cloneQuestion),
    answers: { ...state.answers },
    ...(state.result !== undefined ? { result: state.result } : {}),
    ...(state.error !== undefined ? { error: state.error } : {}),
    logs: [...state.logs],
  };
}

/**
 * Manages asynchronous MCP jobs, including progress tracking, timeout/cancellation
 * via `AbortController`, and interactive human-in-the-loop question/answer cycles.
 */
export class McpJobManager {
  private readonly jobs: Map<string, InternalJobState> = new Map();
  private readonly maxCompletedJobs: number;
  private readonly completedTtlMs: number;

  constructor(options?: McpJobManagerOptions) {
    this.maxCompletedJobs =
      options?.maxCompletedJobs !== undefined &&
      Number.isFinite(options.maxCompletedJobs) &&
      options.maxCompletedJobs >= 0
        ? Math.floor(options.maxCompletedJobs)
        : DEFAULT_MAX_COMPLETED_JOBS;
    this.completedTtlMs =
      options?.completedTtlMs !== undefined && Number.isFinite(options.completedTtlMs) && options.completedTtlMs >= 0
        ? options.completedTtlMs
        : DEFAULT_COMPLETED_TTL_MS;
  }

  /**
   * Registers and schedules a new asynchronous job.
   *
   * When `options.initialQuestions` is non-empty, the job enters `"needs_input"` immediately
   * and defers launching `runner` until all required questions are answered via {@link answerQuestion}.
   */
  public startJob(
    kind: string,
    runner: (ctx: JobRunContext) => Promise<unknown>,
    options?: { initialQuestions?: McpJobQuestion[] | undefined; timeoutMs?: number | undefined },
  ): McpJobRecord {
    const nowMs = Date.now();
    this.evictCompletedJobs(nowMs);
    const jobId = this.generateJobId();
    const now = new Date(nowMs).toISOString();
    const initialQuestions = options?.initialQuestions?.map(cloneQuestion) ?? [];
    const timeoutMs =
      options?.timeoutMs !== undefined && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
        ? options.timeoutMs
        : DEFAULT_JOB_TIMEOUT_MS;

    const awaitingInitialInput = initialQuestions.length > 0;
    const state: InternalJobState = {
      jobId,
      kind,
      status: awaitingInitialInput ? "needs_input" : "queued",
      progressPct: 0,
      stage: awaitingInitialInput ? "awaiting_user_input" : "queued",
      createdAt: now,
      updatedAt: now,
      pendingQuestions: initialQuestions,
      answers: {},
      logs: [],
      abortController: new AbortController(),
      timeoutMs,
      ...(awaitingInitialInput ? { pendingRunner: runner } : {}),
    };

    this.jobs.set(jobId, state);

    if (!awaitingInitialInput) {
      queueMicrotask(() => {
        this.launchRunner(state, runner);
      });
    }

    return toPublicRecord(state);
  }

  /**
   * Returns a defensive snapshot of the specified job, or `undefined` if not found.
   */
  public getJob(jobId: string): McpJobRecord | undefined {
    const state = this.jobs.get(jobId);
    return state ? toPublicRecord(state) : undefined;
  }

  /**
   * Submits answers to a job currently in `"needs_input"` status.
   * Once all required pending questions are answered, clears remaining questions and
   * starts or resumes execution.
   */
  public async answerQuestion(jobId: string, answers: Record<string, string>): Promise<McpJobRecord> {
    const state = this.jobs.get(jobId);
    if (!state) {
      throw new Error(`Job '${jobId}' not found.`);
    }
    if (state.status !== "needs_input") {
      throw new Error(`Job '${jobId}' is not awaiting input (current status: '${state.status}').`);
    }

    for (const [key, value] of Object.entries(answers)) {
      if (value !== undefined) {
        state.answers[key] = value;
      }
    }

    state.pendingQuestions = state.pendingQuestions.filter(
      (question) => !Object.hasOwn(answers, question.id) || answers[question.id] === undefined,
    );
    state.updatedAt = new Date().toISOString();

    const stillNeedsRequired = state.pendingQuestions.some((question) => question.required);
    if (!stillNeedsRequired) {
      state.pendingQuestions = [];
      state.status = "running";
      state.stage = "running";
      state.updatedAt = new Date().toISOString();

      if (state.pendingRunner) {
        const runner = state.pendingRunner;
        state.pendingRunner = undefined;
        queueMicrotask(() => {
          this.launchRunner(state, runner);
        });
      } else if (state.inputWaiter) {
        const waiter = state.inputWaiter;
        state.inputWaiter = undefined;
        waiter.resolve({ ...state.answers });
      }
    }

    return toPublicRecord(state);
  }

  /**
   * Cancels an active or queued job, aborts its `AbortSignal`, and rejects any pending input prompt.
   */
  public cancelJob(jobId: string): McpJobRecord | undefined {
    const state = this.jobs.get(jobId);
    if (!state) {
      return undefined;
    }

    if (isTerminalStatus(state.status)) {
      return toPublicRecord(state);
    }

    const nowMs = Date.now();
    this.markCancelled(state, nowMs);
    this.evictCompletedJobs(nowMs);
    return toPublicRecord(state);
  }

  /**
   * Cancels all active, queued, or awaiting-input jobs, clears their timers,
   * rejects pending input waiters, and aborts their signals.
   */
  public cancelAll(): void {
    const nowMs = Date.now();
    for (const state of this.jobs.values()) {
      if (!isTerminalStatus(state.status)) {
        this.markCancelled(state, nowMs);
      }
    }
    this.evictCompletedJobs(nowMs);
  }

  /**
   * Lists defensive snapshots of all tracked jobs in insertion order.
   */
  public listJobs(): McpJobRecord[] {
    return Array.from(this.jobs.values(), toPublicRecord);
  }

  private markCancelled(state: InternalJobState, nowMs: number): void {
    this.clearJobTimer(state);
    state.status = "cancelled";
    state.stage = "cancelled";
    state.pendingQuestions = [];
    state.pendingRunner = undefined;
    state.updatedAt = new Date(nowMs).toISOString();
    state.finishedAtMs = nowMs;

    if (state.inputWaiter) {
      const waiter = state.inputWaiter;
      state.inputWaiter = undefined;
      waiter.reject(new Error(`Job '${state.jobId}' was cancelled.`));
    }

    state.abortController.abort(new Error(`Job '${state.jobId}' was cancelled.`));
  }

  private evictCompletedJobs(nowMs = Date.now()): void {
    const terminalEntries: Array<[string, InternalJobState]> = [];
    for (const [jobId, state] of this.jobs.entries()) {
      if (!isTerminalStatus(state.status)) {
        continue;
      }
      const finishedAt = state.finishedAtMs ?? Date.parse(state.updatedAt);
      if (Number.isFinite(finishedAt) && nowMs - finishedAt >= this.completedTtlMs) {
        this.jobs.delete(jobId);
      } else {
        terminalEntries.push([jobId, state]);
      }
    }

    if (terminalEntries.length > this.maxCompletedJobs) {
      terminalEntries.sort((a, b) => (a[1].finishedAtMs ?? 0) - (b[1].finishedAtMs ?? 0));
      const excess = terminalEntries.length - this.maxCompletedJobs;
      for (let i = 0; i < excess; i++) {
        const entry = terminalEntries[i];
        if (entry) {
          this.jobs.delete(entry[0]);
        }
      }
    }
  }

  private generateJobId(): string {
    let candidate = `job_${randomUUID().slice(0, 8)}`;
    while (this.jobs.has(candidate)) {
      candidate = `job_${randomUUID().slice(0, 8)}`;
    }
    return candidate;
  }

  private clearJobTimer(state: InternalJobState): void {
    if (state.timeoutTimer !== undefined) {
      clearTimeout(state.timeoutTimer);
      state.timeoutTimer = undefined;
    }
  }

  private createRunContext(state: InternalJobState): JobRunContext {
    return {
      jobId: state.jobId,
      signal: state.abortController.signal,
      get answers(): Record<string, string> {
        return { ...state.answers };
      },
      reportProgress: (progressPct: number, stage: string, log?: string): void => {
        if (isTerminalStatus(state.status)) {
          return;
        }
        if (Number.isFinite(progressPct)) {
          state.progressPct = Math.max(0, Math.min(100, progressPct));
        }
        state.stage = stage;
        state.updatedAt = new Date().toISOString();
        if (log !== undefined) {
          state.logs.push(log);
        }
      },
      requestInput: (questions: McpJobQuestion[]): Promise<Record<string, string>> => {
        if (isTerminalStatus(state.status) || state.abortController.signal.aborted) {
          return Promise.reject(new Error(`Job '${state.jobId}' cannot request input after termination.`));
        }
        if (state.inputWaiter !== undefined) {
          return Promise.reject(new Error(`Job '${state.jobId}' is already awaiting user input.`));
        }
        if (questions.length === 0) {
          return Promise.resolve({ ...state.answers });
        }

        state.status = "needs_input";
        state.stage = "awaiting_user_input";
        state.pendingQuestions = questions.map(cloneQuestion);
        state.updatedAt = new Date().toISOString();

        return new Promise<Record<string, string>>((resolve, reject) => {
          state.inputWaiter = { resolve, reject };
        });
      },
    };
  }

  private launchRunner(state: InternalJobState, runner: (ctx: JobRunContext) => Promise<unknown>): void {
    if (isTerminalStatus(state.status) || state.abortController.signal.aborted) {
      return;
    }

    state.status = "running";
    if (state.stage === "queued" || state.stage === "awaiting_user_input") {
      state.stage = "running";
    }
    state.updatedAt = new Date().toISOString();

    state.timeoutTimer = setTimeout(() => {
      if (isTerminalStatus(state.status)) {
        return;
      }
      state.timeoutTimer = undefined;
      const timeoutError = new Error(`Job '${state.jobId}' timed out after ${state.timeoutMs}ms.`);
      const nowMs = Date.now();
      state.status = "failed";
      state.stage = "failed";
      state.error = timeoutError.message;
      state.pendingQuestions = [];
      state.updatedAt = new Date(nowMs).toISOString();
      state.finishedAtMs = nowMs;

      if (state.inputWaiter) {
        const waiter = state.inputWaiter;
        state.inputWaiter = undefined;
        waiter.reject(timeoutError);
      }

      state.abortController.abort(timeoutError);
      this.evictCompletedJobs(nowMs);
    }, state.timeoutMs);
    state.timeoutTimer.unref?.();

    const ctx = this.createRunContext(state);

    Promise.resolve()
      .then(() => runner(ctx))
      .then(
        (result) => {
          this.clearJobTimer(state);
          if (isTerminalStatus(state.status)) {
            return;
          }
          const nowMs = Date.now();
          state.status = "completed";
          state.progressPct = 100;
          state.stage = "completed";
          state.result = result;
          state.pendingQuestions = [];
          state.updatedAt = new Date(nowMs).toISOString();
          state.finishedAtMs = nowMs;
          this.evictCompletedJobs(nowMs);
        },
        (err: unknown) => {
          this.clearJobTimer(state);
          if (isTerminalStatus(state.status)) {
            return;
          }
          const nowMs = Date.now();
          state.status = state.abortController.signal.aborted ? "cancelled" : "failed";
          state.stage = state.status;
          if (state.status === "failed") {
            state.error = err instanceof Error ? err.message : String(err ?? "Unknown job error");
          }
          state.pendingQuestions = [];
          state.updatedAt = new Date(nowMs).toISOString();
          state.finishedAtMs = nowMs;
          this.evictCompletedJobs(nowMs);
        },
      );
  }
}
