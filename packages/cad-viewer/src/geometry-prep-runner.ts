// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Reusable browser Web Worker runner for CAD 3D geometry preparation
 * (crease-edge extraction and planar section contour slicing), with seamless
 * synchronous fallback when `Worker` is unavailable or blocked.
 */

import { sliceSectionContoursAtPlane } from "@modelscript/cad";
import {
  extractCreaseEdgesFromBuffers,
  type GeometryPrepRequest,
  type GeometryPrepResponse,
} from "./geometry-prep.worker";

interface PendingRequest {
  resolve: (result: Float32Array) => void;
  reject: (err: Error) => void;
}

interface BrowserWorkerLike {
  postMessage(value: unknown, transfer?: Transferable[]): void;
  terminate(): void;
  onmessage: ((ev: MessageEvent<GeometryPrepResponse>) => void) | null;
  onerror: ((ev: ErrorEvent) => void) | null;
}

const IDLE_TERMINATE_MS = 45_000;

let sharedWorker: BrowserWorkerLike | null = null;
let workerFailed = false;
let customWorkerUrl: string | null = null;
let nextRequestId = 1;
const pendingRequests = new Map<number, PendingRequest>();
let idleTimer: ReturnType<typeof setTimeout> | null = null;

function clearIdleTimer(): void {
  if (idleTimer !== null) {
    clearTimeout(idleTimer);
    idleTimer = null;
  }
}

function scheduleIdleTermination(): void {
  clearIdleTimer();
  if (!sharedWorker || pendingRequests.size > 0) return;
  idleTimer = setTimeout(() => {
    idleTimer = null;
    if (sharedWorker && pendingRequests.size === 0) {
      const w = sharedWorker;
      sharedWorker = null;
      try {
        w.terminate();
      } catch {
        // Ignore termination failures during idle reap
      }
    }
  }, IDLE_TERMINATE_MS);
  if (typeof (idleTimer as { unref?: () => void }).unref === "function") {
    (idleTimer as { unref: () => void }).unref();
  }
}

function rejectPendingRequests(err: Error): void {
  for (const [, pending] of pendingRequests) {
    pending.reject(err);
  }
  pendingRequests.clear();
}

function handleWorkerResponse(msg: GeometryPrepResponse): void {
  const entry = pendingRequests.get(msg.id);
  if (!entry) return;
  pendingRequests.delete(msg.id);
  if (pendingRequests.size === 0) {
    scheduleIdleTermination();
  }
  if (msg.error || !msg.result) {
    entry.reject(new Error(msg.error || "Geometry prep worker returned an empty buffer"));
    return;
  }
  const normalized = msg.result instanceof Float32Array ? msg.result : new Float32Array(msg.result);
  entry.resolve(normalized);
}

/**
 * Registers a custom module Worker URL for browser geometry preparation, or `null` to
 * revert to the default sibling `./geometry-prep.worker.js` URL. Resets failure state.
 */
export function registerBrowserGeometryPrepWorkerUrl(url: string | null): void {
  if (sharedWorker && customWorkerUrl !== url) {
    clearIdleTimer();
    try {
      sharedWorker.terminate();
    } catch {
      // Ignore termination failures when replacing an existing worker
    }
    sharedWorker = null;
    rejectPendingRequests(new Error("Geometry prep worker URL changed"));
  }
  customWorkerUrl = url;
  workerFailed = false;
}

function ensureWorker(): BrowserWorkerLike | null {
  if (workerFailed) return null;
  if (typeof Worker !== "function") return null;
  if (sharedWorker) return sharedWorker;

  try {
    const workerUrl = customWorkerUrl ?? new URL("./geometry-prep.worker.js", import.meta.url);
    const w = new Worker(workerUrl, { type: "module" }) as unknown as BrowserWorkerLike;
    w.onmessage = (ev: MessageEvent<GeometryPrepResponse>) => {
      if (ev?.data) {
        handleWorkerResponse(ev.data);
      }
    };
    w.onerror = (ev: ErrorEvent) => {
      clearIdleTimer();
      workerFailed = true;
      if (sharedWorker === w) {
        sharedWorker = null;
      }
      const err = ev?.error instanceof Error ? ev.error : new Error(ev?.message || "Geometry prep worker error");
      rejectPendingRequests(err);
    };
    sharedWorker = w;
    return w;
  } catch {
    workerFailed = true;
    return null;
  }
}

function runInWorker(worker: BrowserWorkerLike, req: GeometryPrepRequest): Promise<Float32Array> {
  clearIdleTimer();
  return new Promise<Float32Array>((resolve, reject) => {
    pendingRequests.set(req.id, { resolve, reject });
    try {
      worker.postMessage(req);
    } catch (err) {
      pendingRequests.delete(req.id);
      if (pendingRequests.size === 0) {
        scheduleIdleTermination();
      }
      reject(err instanceof Error ? err : new Error(String(err)));
    }
  });
}

/**
 * Extracts crisp CAD crease edges `[x0, y0, z0, x1, y1, z1, ...]` from raw position
 * and index buffers, offloading to the pooled Web Worker when available and falling
 * back synchronously otherwise.
 */
export async function extractCreaseEdgesAsync(
  positions: Float32Array,
  indices: Uint32Array | null = null,
  thresholdDeg = 32,
): Promise<Float32Array> {
  const worker = ensureWorker();
  if (worker) {
    try {
      return await runInWorker(worker, {
        id: nextRequestId++,
        kind: "crease-edges",
        positions,
        indices,
        thresholdDeg,
      });
    } catch {
      // Fall back to synchronous computation if worker fails or cannot clone buffers
    }
  }
  return extractCreaseEdgesFromBuffers(positions, indices, thresholdDeg);
}

/**
 * Slices planar cross-section contour line segments `[x0, y0, z0, x1, y1, z1, ...]`
 * against the plane `normal · p + constant = 0`, offloading to the pooled Web Worker
 * when available and falling back synchronously otherwise.
 */
export async function sliceSectionContoursAsync(
  positions: Float32Array,
  indices: Uint32Array | null | undefined,
  normal: readonly [number, number, number],
  constant: number,
): Promise<Float32Array> {
  const normalizedIndices = indices ?? null;
  const worker = ensureWorker();
  if (worker) {
    try {
      return await runInWorker(worker, {
        id: nextRequestId++,
        kind: "slice-contours",
        positions,
        indices: normalizedIndices,
        normal,
        constant,
      });
    } catch {
      // Fall back to synchronous slicing if worker fails
    }
  }
  return new Float32Array(sliceSectionContoursAtPlane(positions, normalizedIndices, normal, constant));
}

/**
 * Returns true if a pooled browser geometry-prep Web Worker is currently active.
 */
export function hasActiveGeometryPrepWorker(): boolean {
  return Boolean(sharedWorker);
}

/**
 * Terminates the pooled geometry-prep Web Worker if active and resets failure state.
 */
export function disposeGeometryPrepWorker(): void {
  clearIdleTimer();
  rejectPendingRequests(new Error("Geometry prep worker disposed"));
  if (sharedWorker) {
    const w = sharedWorker;
    sharedWorker = null;
    try {
      w.terminate();
    } catch {
      // Ignore termination failures during cleanup
    }
  }
  workerFailed = false;
}
