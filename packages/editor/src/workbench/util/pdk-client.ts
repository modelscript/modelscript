// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  BUILTIN_PDK_MANIFESTS,
  CleanroomPdkProvider,
  HttpRangePdkProvider,
  OpfsPdkCache,
  type LibertyLibrary,
  type PdkCacheStats,
  type PdkManifest,
  type PdkProvider,
  type PdkTrackFootprints,
} from "@modelscript/eda";
import type { GdsiiStructure } from "@modelscript/gdsii";
import type { PdkWorkerRequest, PdkWorkerResponse } from "./pdk.worker";

const IDLE_TERMINATE_MS = 45_000;

/**
 * Main-thread `PdkProvider` client backed by a dedicated Web Worker + OPFS cache,
 * seamlessly falling back to an in-thread provider in SSR or test environments.
 */
export class WorkerPdkClient implements PdkProvider {
  private worker: Worker | null = null;
  private inThreadProvider: PdkProvider = new CleanroomPdkProvider();
  private customManifest: PdkManifest | undefined;
  private activeWorkerPdkSynced = true;
  private nextId = 1;
  private readonly pending = new Map<number, { resolve: (val: unknown) => void; reject: (err: unknown) => void }>();
  private idleTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(private pdkId = "cleanroom-180") {
    this.initProvider(pdkId);
  }

  private clearIdleTimer(): void {
    if (this.idleTimer !== null) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  private scheduleIdleTerminate(): void {
    this.clearIdleTimer();
    if (!this.worker || this.pending.size > 0) return;
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      if (this.pending.size > 0) return;
      if (this.worker) {
        try {
          this.worker.terminate();
        } catch {
          // Ignore worker termination errors
        }
        this.worker = null;
        this.activeWorkerPdkSynced = false;
      }
    }, IDLE_TERMINATE_MS);
    if (typeof (this.idleTimer as { unref?: () => void }).unref === "function") {
      (this.idleTimer as { unref: () => void }).unref();
    }
  }

  private initProvider(pdkId: string, customManifest?: PdkManifest): void {
    this.pdkId = pdkId;
    this.customManifest = customManifest;
    if (pdkId === "cleanroom-180" && !customManifest) {
      this.inThreadProvider = new CleanroomPdkProvider();
    } else {
      const m = customManifest ?? BUILTIN_PDK_MANIFESTS[pdkId];
      if (m) {
        this.inThreadProvider = new HttpRangePdkProvider({ manifest: m, cache: new OpfsPdkCache() });
      }
    }
  }

  private ensureWorker(): Worker | null {
    if (this.worker) return this.worker;
    if (typeof Worker === "undefined") return null;
    try {
      const w = new Worker(new URL("./pdk.worker.js", import.meta.url), { type: "module" });
      w.addEventListener("message", (event: MessageEvent<PdkWorkerResponse>) => {
        const res = event.data;
        const entry = this.pending.get(res.id);
        if (!entry) return;
        this.pending.delete(res.id);
        if (res.ok) entry.resolve(res.result);
        else entry.reject(new Error(res.error));
        if (this.pending.size === 0) {
          this.scheduleIdleTerminate();
        }
      });
      w.addEventListener("error", (event: ErrorEvent) => {
        this.clearIdleTimer();
        const err = new Error(event.message || "PDK worker error");
        for (const entry of this.pending.values()) {
          entry.reject(err);
        }
        this.pending.clear();
        if (this.worker === w) {
          this.worker = null;
          this.activeWorkerPdkSynced = false;
        }
      });
      this.worker = w;
      this.activeWorkerPdkSynced = this.pdkId === "cleanroom-180" && !this.customManifest;
      return w;
    } catch {
      return null;
    }
  }

  public dispose(): void {
    this.clearIdleTimer();
    const err = new Error("WorkerPdkClient disposed");
    for (const entry of this.pending.values()) {
      entry.reject(err);
    }
    this.pending.clear();
    if (this.worker) {
      this.worker.terminate();
      this.worker = null;
    }
    this.activeWorkerPdkSynced = false;
  }

  private callWorker<T>(msg: PdkWorkerRequest): Promise<T> {
    this.clearIdleTimer();
    const w = this.ensureWorker();
    if (!w) {
      throw new Error("Web Worker unavailable");
    }
    return new Promise<T>((resolve, reject) => {
      this.pending.set(msg.id, { resolve: resolve as (v: unknown) => void, reject });
      try {
        if (msg.op === "setPdk") {
          this.activeWorkerPdkSynced = true;
        } else if (!this.activeWorkerPdkSynced) {
          w.postMessage({ id: 0, op: "setPdk", pdkId: this.pdkId, customManifest: this.customManifest });
          this.activeWorkerPdkSynced = true;
        }
        w.postMessage(msg);
      } catch (err) {
        this.pending.delete(msg.id);
        if (this.pending.size === 0) {
          this.scheduleIdleTerminate();
        }
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  public async setActivePdk(pdkId: string, customManifest?: PdkManifest): Promise<PdkManifest> {
    this.initProvider(pdkId, customManifest);
    const w = this.ensureWorker();
    if (w) {
      return this.callWorker<PdkManifest>({ id: this.nextId++, op: "setPdk", pdkId, customManifest });
    }
    return this.inThreadProvider.getManifest();
  }

  public async getManifest(): Promise<PdkManifest> {
    const w = this.ensureWorker();
    if (w) return this.callWorker<PdkManifest>({ id: this.nextId++, op: "getManifest" });
    return this.inThreadProvider.getManifest();
  }

  public async getFootprints(trackId: string): Promise<PdkTrackFootprints> {
    const w = this.ensureWorker();
    if (w) return this.callWorker<PdkTrackFootprints>({ id: this.nextId++, op: "getFootprints", trackId });
    return this.inThreadProvider.getFootprints(trackId);
  }

  public async getCellTiming(trackId: string, cornerId: string, cellNames: readonly string[]): Promise<LibertyLibrary> {
    const w = this.ensureWorker();
    if (w) {
      return this.callWorker<LibertyLibrary>({
        id: this.nextId++,
        op: "getCellTiming",
        trackId,
        cornerId,
        cellNames: [...cellNames],
      });
    }
    return this.inThreadProvider.getCellTiming(trackId, cornerId, cellNames);
  }

  public async getCellGdsMacros(
    trackId: string,
    cellNames: readonly string[],
  ): Promise<Record<string, GdsiiStructure>> {
    const w = this.ensureWorker();
    if (w) {
      return this.callWorker<Record<string, GdsiiStructure>>({
        id: this.nextId++,
        op: "getCellGdsMacros",
        trackId,
        cellNames: [...cellNames],
      });
    }
    return this.inThreadProvider.getCellGdsMacros(trackId, cellNames);
  }

  public async pinTrackOffline(
    trackId: string,
    cornerId?: string,
  ): Promise<{ downloadedBytes: number; chunks: number }> {
    const w = this.ensureWorker();
    if (w) return this.callWorker({ id: this.nextId++, op: "pinTrackOffline", trackId, cornerId });
    return this.inThreadProvider.pinTrackOffline
      ? this.inThreadProvider.pinTrackOffline(trackId, cornerId)
      : { downloadedBytes: 0, chunks: 0 };
  }

  public async getCacheStats(): Promise<PdkCacheStats> {
    const w = this.ensureWorker();
    if (w) return this.callWorker<PdkCacheStats>({ id: this.nextId++, op: "getCacheStats" });
    return this.inThreadProvider.getCacheStats();
  }

  public async clearCache(): Promise<void> {
    const w = this.ensureWorker();
    if (w) {
      await this.callWorker<boolean>({ id: this.nextId++, op: "clearCache" });
      return;
    }
    await this.inThreadProvider.clearCache();
  }

  public getPdkId(): string {
    return this.pdkId;
  }
}
