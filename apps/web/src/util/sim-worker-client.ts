// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Client wrapper for the lightweight 100% client-side WASM simulation worker
 * (`/lsp/server/dist/simWorker.js`).
 */

export interface FastSimRequest {
  libraryName: string;
  version: string;
  className: string;
  startTime?: number | undefined;
  stopTime?: number | undefined;
  numberOfIntervals?: number | undefined;
  interval?: number | undefined;
  rtol?: number | undefined;
  atol?: number | undefined;
  solver?: string | undefined;
  parameterOverrides?: Record<string, number> | undefined;
  timeoutMs?: number | undefined;
}

export interface FastSimResponse {
  ok: boolean;
  fallbackToLsp?: boolean | undefined;
  error?: string | undefined;
  t?: number[] | undefined;
  y?: number[][] | undefined;
  states?: string[] | undefined;
  experiment?: {
    startTime: number;
    stopTime: number;
    interval: number;
    tolerance: number;
    solver: string;
  };
  telemetry?: {
    executionTimeMs: number;
    stepCount: number;
    filesFetched: number;
  };
}

const DEFAULT_SIM_TIMEOUT_MS = 30_000;

interface PendingSimRequest {
  resolve: (res: FastSimResponse) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout> | null;
}

let worker: Worker | null = null;
let nextId = 1;
const pending = new Map<number, PendingSimRequest>();

function terminateAndRejectAll(error: Error): void {
  const currentWorker = worker;
  worker = null;
  if (currentWorker) {
    try {
      currentWorker.terminate();
    } catch {
      // Ignore worker termination errors
    }
  }
  const entries = Array.from(pending.values());
  pending.clear();
  for (const entry of entries) {
    if (entry.timer !== null) {
      clearTimeout(entry.timer);
      entry.timer = null;
    }
    entry.reject(error);
  }
}

/**
 * Cancels any in-flight WASM worker simulations, terminates the worker, and
 * rejects pending promises with an explicit `Error`.
 */
export function cancelWasmSimulation(reason = "WASM simulation cancelled"): void {
  terminateAndRejectAll(new Error(reason));
}

function getOrCreateWorker(): Worker {
  if (worker) return worker;
  const origin = typeof window !== "undefined" ? window.location.origin : "http://localhost";
  const w = new Worker(new URL("/lsp/server/dist/simWorker.js", origin), {
    name: "modelscript-wasm-sim",
  });
  w.onmessage = (event: MessageEvent<FastSimResponse & { id: number }>) => {
    const data = event.data;
    const entry = pending.get(data.id);
    if (entry) {
      pending.delete(data.id);
      if (entry.timer !== null) {
        clearTimeout(entry.timer);
        entry.timer = null;
      }
      entry.resolve(data);
    }
  };
  w.onerror = (err) => {
    const error = new Error(err.message || "WASM simulation worker failed");
    terminateAndRejectAll(error);
  };
  worker = w;
  return w;
}

export function simulateInWasmWorker(req: FastSimRequest): Promise<FastSimResponse> {
  if (typeof Worker === "undefined" || typeof window === "undefined") {
    return Promise.resolve({ ok: false, fallbackToLsp: true, error: "WebWorker unavailable" });
  }
  const id = nextId++;
  const origin = window.location.origin;
  const w = getOrCreateWorker();
  const { timeoutMs: requestedTimeoutMs, ...workerReq } = req;
  const timeoutMs = requestedTimeoutMs ?? DEFAULT_SIM_TIMEOUT_MS;

  return new Promise<FastSimResponse>((resolve, reject) => {
    const entry: PendingSimRequest = {
      resolve,
      reject,
      timer: null,
    };
    if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
      entry.timer = setTimeout(() => {
        terminateAndRejectAll(new Error(`WASM simulation timed out after ${timeoutMs}ms`));
      }, timeoutMs);
    }
    pending.set(id, entry);
    try {
      w.postMessage({
        id,
        type: "simulate",
        origin,
        ...workerReq,
      });
    } catch (err) {
      pending.delete(id);
      if (entry.timer !== null) {
        clearTimeout(entry.timer);
        entry.timer = null;
      }
      reject(err instanceof Error ? err : new Error(String(err)));
    }
  });
}
