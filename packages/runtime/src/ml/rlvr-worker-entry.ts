// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/runtime — Node `worker_threads` entry point for hard-preemptive
 * RLVR rollout execution.
 *
 * Runs inside an isolated V8 worker isolate with `resourceLimits` memory caps.
 * When a rollout enters an infinite loop or exceeds its wall-clock deadline,
 * the host `RlvrWorkerPool` hard-terminates this worker via `worker.terminate()`
 * and respawns a fresh replacement worker without ever blocking the host event loop.
 */

import { parentPort } from "node:worker_threads";

export type RlvrWorkerTaskKind = "eval-fn" | "module-handler" | "echo" | "sleep" | "spin" | "custom";

export interface RlvrWorkerTask {
  /** Optional caller-provided task identifier. */
  id?: string | undefined;
  /** Built-in execution mode or "custom" when using a custom workerScript. */
  kind: RlvrWorkerTaskKind;
  /** JavaScript function body for `kind: "eval-fn"`, invoked as `async (payload, ctx) => ...`. */
  code?: string | undefined;
  /** Module specifier or file URL for `kind: "module-handler"`. */
  moduleUrl?: string | undefined;
  /** Export name to invoke for `kind: "module-handler"` (default: "default"). */
  exportName?: string | undefined;
  /** Duration in milliseconds for `kind: "sleep"` or `kind: "spin"` (`< 0` or `Infinity` spins forever). */
  durationMs?: number | undefined;
  /** Arbitrary structured-cloneable input payload passed to the task. */
  payload?: unknown;
  /** Optional per-task timeout override in milliseconds. */
  timeoutMs?: number | undefined;
}

export interface RlvrWorkerRequestMessage {
  requestId: number;
  task: RlvrWorkerTask;
}

export interface RlvrWorkerResponseMessage<TResult = unknown> {
  requestId: number;
  ok: boolean;
  result?: TResult | undefined;
  error?: string | undefined;
  stack?: string | undefined;
  oom?: boolean | undefined;
}

export interface RlvrWorkerTaskContext {
  readonly taskId?: string | undefined;
  readonly startedAtMs: number;
}

const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor as new (
  ...args: string[]
) => (...fnArgs: unknown[]) => Promise<unknown>;

function isOomError(err: unknown): boolean {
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

/**
 * Executes a single `RlvrWorkerTask` inside the current worker isolate.
 */
export async function executeRlvrWorkerTask(task: RlvrWorkerTask): Promise<unknown> {
  const ctx: RlvrWorkerTaskContext = {
    taskId: task.id,
    startedAtMs: Date.now(),
  };

  switch (task.kind) {
    case "echo":
      return task.payload;

    case "sleep": {
      const ms = Math.max(0, Number(task.durationMs ?? 0));
      await new Promise<void>((resolve) => {
        setTimeout(resolve, ms);
      });
      return task.payload;
    }

    case "spin": {
      const durationMs = task.durationMs ?? Number.POSITIVE_INFINITY;
      const start = performance.now();
      while (durationMs < 0 || !Number.isFinite(durationMs) || performance.now() - start < durationMs) {
        // Intentional synchronous CPU spin for hard-preemption testing / benchmarks
      }
      return task.payload;
    }

    case "eval-fn": {
      if (typeof task.code !== "string" || task.code.length === 0) {
        throw new Error('RlvrWorkerTask with kind "eval-fn" requires a non-empty `code` string.');
      }
      const fn = new AsyncFunction("payload", "ctx", task.code);
      return await fn(task.payload, ctx);
    }

    case "module-handler": {
      if (typeof task.moduleUrl !== "string" || task.moduleUrl.length === 0) {
        throw new Error('RlvrWorkerTask with kind "module-handler" requires a non-empty `moduleUrl` string.');
      }
      const mod = (await import(task.moduleUrl)) as Record<string, unknown>;
      const exportName = task.exportName ?? "default";
      const handler = mod[exportName];
      if (typeof handler !== "function") {
        throw new Error(`Module "${task.moduleUrl}" does not export a callable "${exportName}" function.`);
      }
      return await (handler as (payload: unknown, context: RlvrWorkerTaskContext) => unknown)(task.payload, ctx);
    }

    case "custom":
      return task.payload;

    default: {
      const exhaustive: never = task.kind;
      throw new Error(`Unsupported RlvrWorkerTask kind: ${String(exhaustive)}`);
    }
  }
}

if (parentPort) {
  const port = parentPort;
  port.on("message", (msg: RlvrWorkerRequestMessage) => {
    void (async () => {
      try {
        const result = await executeRlvrWorkerTask(msg.task);
        const response: RlvrWorkerResponseMessage = {
          requestId: msg.requestId,
          ok: true,
          result,
        };
        port.postMessage(response);
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        const stack = err instanceof Error ? err.stack : undefined;
        const response: RlvrWorkerResponseMessage = {
          requestId: msg.requestId,
          ok: false,
          error: message,
          stack,
          oom: isOomError(err),
        };
        port.postMessage(response);
      }
    })();
  });
}
