// SPDX-License-Identifier: AGPL-3.0-or-later

import { ManifoldWorker, type ManifoldSurfaceMesh } from "./manifold-worker.js";
import type { Solid } from "./types.js";

interface PendingEval {
  resolve: (mesh: ManifoldSurfaceMesh) => void;
  reject: (err: Error) => void;
}

interface NodeWorkerLike {
  postMessage(value: unknown): void;
  terminate(): Promise<number>;
  ref?(): void;
  unref?(): void;
}

interface WorkerEvalResponse {
  id: number;
  mesh?: ManifoldSurfaceMesh | undefined;
  error?: string | undefined;
}

interface BrowserWorkerLike {
  postMessage(value: unknown): void;
  terminate(): void;
  onmessage: ((ev: MessageEvent<WorkerEvalResponse>) => void) | null;
  onerror: ((ev: ErrorEvent) => void) | null;
}

let sharedWorker: NodeWorkerLike | null = null;
let sharedBrowserWorker: BrowserWorkerLike | null = null;
let workerFailed = false;
let browserWorkerFailed = false;
let customBrowserWorkerUrl: string | null = null;
let nextRequestId = 1;
const pendingRequests = new Map<number, PendingEval>();

function normalizeWorkerMesh(mesh: ManifoldSurfaceMesh): ManifoldSurfaceMesh {
  return {
    ...mesh,
    vertices: mesh.vertices instanceof Float32Array ? mesh.vertices : new Float32Array(mesh.vertices),
    indices: mesh.indices instanceof Uint32Array ? mesh.indices : new Uint32Array(mesh.indices),
    normals: mesh.normals instanceof Float32Array ? mesh.normals : new Float32Array(mesh.normals),
    faceTagIndices:
      mesh.faceTagIndices instanceof Uint32Array ? mesh.faceTagIndices : new Uint32Array(mesh.faceTagIndices),
  };
}

function rejectPendingRequests(err: Error): void {
  for (const [, pending] of pendingRequests) {
    pending.reject(err);
  }
  pendingRequests.clear();
}

function handleWorkerResponse(msg: WorkerEvalResponse, onIdle?: () => void): void {
  const entry = pendingRequests.get(msg.id);
  if (!entry) return;
  pendingRequests.delete(msg.id);
  if (pendingRequests.size === 0 && onIdle) {
    onIdle();
  }
  if (msg.error || !msg.mesh) {
    entry.reject(new Error(msg.error || "Worker CSG evaluation returned empty mesh"));
    return;
  }
  entry.resolve(normalizeWorkerMesh(msg.mesh));
}

function evaluateInWorker(
  worker: { postMessage(value: unknown): void },
  solid: Solid,
  onSend?: () => void,
): Promise<ManifoldSurfaceMesh> {
  return new Promise<ManifoldSurfaceMesh>((resolve, reject) => {
    const id = nextRequestId++;
    pendingRequests.set(id, { resolve, reject });
    try {
      onSend?.();
      worker.postMessage({ id, solid });
    } catch (err) {
      pendingRequests.delete(id);
      reject(err instanceof Error ? err : new Error(String(err)));
    }
  });
}

/**
 * Registers a custom module Worker URL for browser/webview CSG evaluation, or `null` to
 * revert to the default sibling `./manifold-thread.js` URL. Resets browser worker failure state.
 */
export function registerBrowserCadWorkerUrl(url: string | null): void {
  if (sharedBrowserWorker && customBrowserWorkerUrl !== url) {
    try {
      sharedBrowserWorker.terminate();
    } catch {
      // Ignore termination failures when replacing an existing worker
    }
    sharedBrowserWorker = null;
    rejectPendingRequests(new Error("CAD worker URL changed"));
  }
  customBrowserWorkerUrl = url;
  browserWorkerFailed = false;
}

function ensureBrowserWorker(): BrowserWorkerLike | null {
  if (browserWorkerFailed) return null;
  if (typeof window === "undefined" || typeof Worker !== "function") return null;
  if (sharedBrowserWorker) return sharedBrowserWorker;

  try {
    const workerUrl = customBrowserWorkerUrl ?? new URL("./manifold-thread.js", import.meta.url);
    const w = new Worker(workerUrl, { type: "module" }) as unknown as BrowserWorkerLike;
    w.onmessage = (ev: MessageEvent<WorkerEvalResponse>) => {
      if (ev?.data) {
        handleWorkerResponse(ev.data);
      }
    };
    w.onerror = (ev: ErrorEvent) => {
      browserWorkerFailed = true;
      if (sharedBrowserWorker === w) {
        sharedBrowserWorker = null;
      }
      const err = ev?.error instanceof Error ? ev.error : new Error(ev?.message || "Browser CAD worker error");
      rejectPendingRequests(err);
    };
    sharedBrowserWorker = w;
    return w;
  } catch {
    browserWorkerFailed = true;
    return null;
  }
}

async function ensureNodeWorker(): Promise<NodeWorkerLike | null> {
  if (workerFailed) return null;
  const isNodeEnv =
    typeof process !== "undefined" &&
    Boolean(process.versions?.node) &&
    typeof (globalThis as { window?: unknown }).window === "undefined";
  if (!isNodeEnv) return null;
  if (sharedWorker) return sharedWorker;

  try {
    const fsMod = await import(/* @vite-ignore */ "node:" + "fs");
    const pathMod = await import(/* @vite-ignore */ "node:" + "path");
    const urlMod = await import(/* @vite-ignore */ "node:" + "url");
    const wtMod = await import(/* @vite-ignore */ "node:" + "worker_threads");

    const curDir = pathMod.dirname(urlMod.fileURLToPath(import.meta.url));
    const localWorker = pathMod.resolve(curDir, "manifold-thread.js");
    const distWorker = pathMod.resolve(curDir, "../dist/manifold-thread.js");
    const workerFile = fsMod.existsSync(localWorker) ? localWorker : fsMod.existsSync(distWorker) ? distWorker : null;
    if (!workerFile) {
      workerFailed = true;
      return null;
    }

    const w = new wtMod.Worker(workerFile);
    // Do not block Node process shutdown when no CSG evaluations are in flight
    if (typeof w.unref === "function") w.unref();
    w.on("message", (msg: WorkerEvalResponse) => {
      handleWorkerResponse(msg, () => {
        if (typeof w.unref === "function") w.unref();
      });
    });
    w.on("error", (err: Error) => {
      workerFailed = true;
      sharedWorker = null;
      rejectPendingRequests(err);
    });
    w.on("exit", (code: number) => {
      if (sharedWorker === w) sharedWorker = null;
      if (code !== 0) {
        rejectPendingRequests(new Error(`CAD worker exited with code ${code}`));
      }
    });
    sharedWorker = w;
    return w;
  } catch {
    workerFailed = true;
    return null;
  }
}

/**
 * Evaluates a `Solid` CSG tree into a triangulated `ManifoldSurfaceMesh`.
 * Offloads evaluation to a background Node `worker_threads` worker or browser Web Worker
 * when available, falling back seamlessly to synchronous `ManifoldWorker.evaluateSolid`.
 */
export async function evaluateSolidAsync(solid: Solid): Promise<ManifoldSurfaceMesh> {
  const nodeWorker = await ensureNodeWorker();
  if (nodeWorker) {
    try {
      return await evaluateInWorker(nodeWorker, solid, () => {
        if (typeof nodeWorker.ref === "function") nodeWorker.ref();
      });
    } catch {
      // Fallback to synchronous local evaluation if worker serialization fails (e.g. non-cloneable custom fields)
    }
  } else {
    const browserWorker = ensureBrowserWorker();
    if (browserWorker) {
      try {
        return await evaluateInWorker(browserWorker, solid);
      } catch {
        // Fallback to synchronous local evaluation if browser worker fails or is blocked by CSP
      }
    }
  }
  return ManifoldWorker.evaluateSolid(solid);
}

/**
 * Returns true if a pooled Node or browser CAD worker is currently active.
 */
export function hasActiveCadWorker(): boolean {
  return Boolean(sharedWorker || sharedBrowserWorker);
}

/**
 * Terminates any pooled Node or browser CAD worker and resets worker failure state.
 */
export async function disposeCadWorker(): Promise<void> {
  rejectPendingRequests(new Error("CAD worker disposed"));
  if (sharedWorker) {
    const w = sharedWorker;
    sharedWorker = null;
    await w.terminate();
  }
  if (sharedBrowserWorker) {
    const bw = sharedBrowserWorker;
    sharedBrowserWorker = null;
    bw.terminate();
  }
  workerFailed = false;
  browserWorkerFailed = false;
}

/**
 * Terminates the pooled background CSG worker thread if one is running.
 */
export async function terminateCadWorker(): Promise<void> {
  await disposeCadWorker();
}
