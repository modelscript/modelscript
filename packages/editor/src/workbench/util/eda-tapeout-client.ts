// SPDX-License-Identifier: AGPL-3.0-or-later

import type { CadComponent, CameraTour } from "@modelscript/cad-viewer";
import type { TapeoutIncrementalSession, TapeoutIncrementalStats } from "@modelscript/eda/incremental";
import type { MemoryPdkProvider, PdkCacheStats, PdkManifest, PdkProvider } from "@modelscript/eda/pdk";
import type { TapeoutResult } from "@modelscript/eda/pnr";
import type { ElectroThermalResult } from "@modelscript/eda/signoff";
import type { AffineStaResult } from "@modelscript/eda/sta";
import type { GdsiiDieStyle } from "@modelscript/gdsii";
import type {
  EdaTapeoutWorkerResponse,
  PackedTapeoutCadComponent,
  Scene3dWorkerRequest,
  StudioWorkerRequest,
} from "./eda-tapeout.worker";

export interface Tapeout3dSceneResult {
  components: CadComponent[];
  tour: CameraTour | null;
}

export interface RunTapeout3dSceneOptions {
  rtlSource: string;
  language: "verilog" | "vhdl";
  extraSources?: string[] | undefined;
  clockPeriodNs?: number | undefined;
}

export interface StudioTapeoutWorkerOptions {
  rtlSource: string;
  language: "verilog" | "vhdl";
  extraSources?: string[] | undefined;
  topModule?: string | undefined;
  placerMode?: "auto" | "force" | "electrostatic" | undefined;
  utilization?: number | undefined;
  aspectRatio?: number | undefined;
  techProfile?: "modern" | "classic" | "vintage-nmos" | undefined;
  clockPeriodNs?: number | undefined;
  verifyLec?: boolean | undefined;
  dieStyle?: GdsiiDieStyle | undefined;
  forceColdRebuild?: boolean | undefined;
  pdkId?: string | undefined;
  trackId?: string | undefined;
  cornerId?: string | undefined;
  customManifest?: PdkManifest | undefined;
  localProvider?: MemoryPdkProvider | undefined;
}

export interface StudioTapeoutSnapshot {
  tapeout: TapeoutResult | null;
  sta: AffineStaResult | null;
  thermal: ElectroThermalResult | null;
  dieDataUrl: string;
  pass: 1 | 2 | null;
  notice?: string | undefined;
  cacheStats?: PdkCacheStats | undefined;
  incrementalStats?: TapeoutIncrementalStats | undefined;
}

const MAX_CACHE_ENTRIES = 8;
const resultCache = new Map<string, Tapeout3dSceneResult>();

function computeCacheKey(opts: RunTapeout3dSceneOptions): string {
  const extras = opts.extraSources?.length ? opts.extraSources.join("\0<<EXTRA>>\0") : "";
  return `${opts.language}:${opts.clockPeriodNs ?? 2.5}:${opts.rtlSource.length}:${extras.length}:${opts.rtlSource}\0${extras}`;
}

function rememberCachedResult(key: string, value: Tapeout3dSceneResult): void {
  if (resultCache.has(key)) {
    resultCache.delete(key);
  }
  resultCache.set(key, value);
  if (resultCache.size > MAX_CACHE_ENTRIES) {
    const oldest = resultCache.keys().next().value;
    if (oldest !== undefined) resultCache.delete(oldest);
  }
}

function unpackComponents(packed: PackedTapeoutCadComponent[]): CadComponent[] {
  return packed.map(
    (c) =>
      ({
        name: c.name,
        cad: c.cad,
        shapeType: c.shapeType,
        proceduralMesh: {
          vertices: c.proceduralMesh.vertices as unknown as number[],
          indices: c.proceduralMesh.indices as unknown as number[],
          normals: c.proceduralMesh.normals as unknown as number[],
          vertexColors: c.proceduralMesh.vertexColors as unknown as number[] | undefined,
          color: c.proceduralMesh.color,
          material: c.proceduralMesh.material,
        },
      }) as CadComponent,
  );
}

class WorkerCrashError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WorkerCrashError";
  }
}

function createCancelledError(): Error {
  const err = new Error("Cancelled");
  err.name = "QueryCancelledError";
  return err;
}

function isCancelledError(err: unknown): boolean {
  return (
    err instanceof Error &&
    (err.name === "QueryCancelledError" || (err as Error & { cancelled?: boolean }).cancelled === true)
  );
}

type PendingWorkerEntry =
  | {
      kind: "scene3d";
      resolve: (val: Tapeout3dSceneResult) => void;
      reject: (err: unknown) => void;
    }
  | {
      kind: "studio";
      resolve: (val: StudioTapeoutSnapshot) => void;
      reject: (err: unknown) => void;
      onPass1?: ((snapshot: StudioTapeoutSnapshot) => void) | undefined;
    };

const IDLE_TERMINATE_MS = 45_000;

export class EdaTapeoutWorkerClient {
  private worker: Worker | null = null;
  private workerFailed = false;
  private cancelView: Int32Array | null = null;
  private nextId = 1;
  private inThreadSeq = 0;
  private inThreadSession: TapeoutIncrementalSession | null = null;
  private readonly pending = new Map<number, PendingWorkerEntry>();
  private idleTimer: ReturnType<typeof setTimeout> | null = null;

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
        this.cancelView = null;
      }
    }, IDLE_TERMINATE_MS);
    if (typeof (this.idleTimer as { unref?: () => void }).unref === "function") {
      (this.idleTimer as { unref: () => void }).unref();
    }
  }

  public dispose(): void {
    this.clearIdleTimer();
    for (const [, entry] of this.pending) {
      entry.reject(createCancelledError());
    }
    this.pending.clear();
    if (this.worker) {
      try {
        this.worker.terminate();
      } catch {
        // Ignore worker termination errors
      }
      this.worker = null;
      this.cancelView = null;
    }
  }

  private ensureCancelBuffer(w: Worker): void {
    if (this.cancelView) return;
    if (typeof SharedArrayBuffer !== "undefined" && globalThis.crossOriginIsolated) {
      try {
        const sab = new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT);
        this.cancelView = new Int32Array(sab);
        w.postMessage({ op: "initCancelBuffer", buffer: sab });
      } catch {
        this.cancelView = null;
      }
    }
  }

  private ensureWorker(): Worker | null {
    if (this.workerFailed) return null;
    if (this.worker) return this.worker;
    if (typeof Worker === "undefined") return null;
    try {
      const w = new Worker(new URL("./eda-tapeout.worker.js", import.meta.url), { type: "module" });
      w.addEventListener("message", (event: MessageEvent<EdaTapeoutWorkerResponse>) => {
        const res = event.data;
        const entry = this.pending.get(res.id);
        if (!entry) return;

        if (!res.ok) {
          this.pending.delete(res.id);
          if (res.cancelled) {
            entry.reject(createCancelledError());
          } else {
            entry.reject(new Error(res.error));
          }
          if (this.pending.size === 0) {
            this.scheduleIdleTerminate();
          }
          return;
        }

        if (res.op === "studio" && entry.kind === "studio") {
          const snapshot: StudioTapeoutSnapshot = {
            tapeout: res.tapeout,
            sta: res.sta,
            thermal: res.thermal,
            dieDataUrl: res.dieDataUrl,
            pass: res.pass,
            notice: res.notice,
            cacheStats: res.cacheStats,
            incrementalStats: res.incrementalStats,
          };
          if (res.pass === 1) {
            entry.onPass1?.(snapshot);
            return;
          }
          this.pending.delete(res.id);
          entry.resolve(snapshot);
          if (this.pending.size === 0) {
            this.scheduleIdleTerminate();
          }
          return;
        }

        if (entry.kind === "scene3d" && res.op !== "studio") {
          this.pending.delete(res.id);
          entry.resolve({
            components: unpackComponents(res.components),
            tour: res.tour as CameraTour | null,
          });
          if (this.pending.size === 0) {
            this.scheduleIdleTerminate();
          }
        }
      });
      w.addEventListener("error", () => {
        this.clearIdleTimer();
        this.workerFailed = true;
        this.worker?.terminate();
        this.worker = null;
        this.cancelView = null;
        for (const [, entry] of this.pending) {
          entry.reject(new WorkerCrashError("EDA tapeout worker crashed"));
        }
        this.pending.clear();
      });
      this.worker = w;
      this.ensureCancelBuffer(w);
      return w;
    } catch {
      this.workerFailed = true;
      return null;
    }
  }

  private cancelActiveRequests(op: "scene3d" | "studio"): number | undefined {
    this.inThreadSeq++;
    let cancelledAny = false;
    for (const [oldId, oldEntry] of this.pending) {
      if (oldEntry.kind !== op) continue;
      this.pending.delete(oldId);
      oldEntry.reject(createCancelledError());
      cancelledAny = true;
    }
    if (cancelledAny && this.cancelView) {
      Atomics.add(this.cancelView, 0, 1);
    }
    if (this.pending.size === 0 && this.worker) {
      this.scheduleIdleTerminate();
    }
    return this.cancelView ? Atomics.load(this.cancelView, 0) : undefined;
  }

  private async getInThreadSession(): Promise<{
    session: TapeoutIncrementalSession;
    QueryCancelledError: typeof import("@modelscript/eda/incremental").QueryCancelledError;
  }> {
    const incMod = await import("@modelscript/eda/incremental");
    if (!this.inThreadSession) {
      this.inThreadSession = new incMod.TapeoutIncrementalSession();
    }
    return { session: this.inThreadSession, QueryCancelledError: incMod.QueryCancelledError };
  }

  public async runScene3d(opts: RunTapeout3dSceneOptions): Promise<Tapeout3dSceneResult> {
    const key = computeCacheKey(opts);
    const cached = resultCache.get(key);
    if (cached) {
      rememberCachedResult(key, cached);
      return cached;
    }

    const cancelEpoch = this.cancelActiveRequests("scene3d");
    this.clearIdleTimer();
    const w = this.ensureWorker();
    if (w) {
      try {
        const res = await new Promise<Tapeout3dSceneResult>((resolve, reject) => {
          const id = this.nextId++;
          this.pending.set(id, { kind: "scene3d", resolve, reject });
          const req: Scene3dWorkerRequest = {
            op: "scene3d",
            id,
            cancelEpoch,
            rtlSource: opts.rtlSource,
            language: opts.language,
            extraSources: opts.extraSources,
            clockPeriodNs: opts.clockPeriodNs,
          };
          try {
            w.postMessage(req);
          } catch (err) {
            this.pending.delete(id);
            if (this.pending.size === 0) {
              this.scheduleIdleTerminate();
            }
            reject(err instanceof Error ? err : new Error(String(err)));
          }
        });
        rememberCachedResult(key, res);
        return res;
      } catch (err) {
        if (isCancelledError(err)) {
          throw err;
        }
        if (!(err instanceof WorkerCrashError)) {
          throw err;
        }
        // Fall through to in-thread execution only when the worker itself failed to load or crashed.
      }
    }

    const seq = this.inThreadSeq;
    const { session } = await this.getInThreadSession();
    if (seq !== this.inThreadSeq) {
      throw createCancelledError();
    }
    session.setCancellationChecker(() => seq !== this.inThreadSeq);
    try {
      const result = session.run({
        rtlSource: opts.rtlSource,
        language: opts.language,
        extraSources: opts.extraSources && opts.extraSources.length > 0 ? opts.extraSources : undefined,
        clockPeriodNs: opts.clockPeriodNs ?? 2.5,
        verifyLec: false,
        maxPolygons: 12000,
      });
      const res: Tapeout3dSceneResult = {
        components: result.components as unknown as CadComponent[],
        tour: result.tour as CameraTour | null,
      };
      rememberCachedResult(key, res);
      return res;
    } finally {
      session.setCancellationChecker(null);
    }
  }

  public async runStudio(
    opts: StudioTapeoutWorkerOptions,
    onPass1?: (snapshot: StudioTapeoutSnapshot) => void,
  ): Promise<StudioTapeoutSnapshot> {
    const cancelEpoch = this.cancelActiveRequests("studio");

    if (!opts.localProvider) {
      this.clearIdleTimer();
      const w = this.ensureWorker();
      if (w) {
        try {
          return await new Promise<StudioTapeoutSnapshot>((resolve, reject) => {
            const id = this.nextId++;
            this.pending.set(id, { kind: "studio", resolve, reject, onPass1 });
            const req: StudioWorkerRequest = {
              op: "studio",
              id,
              cancelEpoch,
              rtlSource: opts.rtlSource,
              language: opts.language,
              extraSources: opts.extraSources,
              topModule: opts.topModule,
              placerMode: opts.placerMode,
              utilization: opts.utilization,
              aspectRatio: opts.aspectRatio,
              techProfile: opts.techProfile,
              clockPeriodNs: opts.clockPeriodNs,
              verifyLec: opts.verifyLec,
              dieStyle: opts.dieStyle,
              forceColdRebuild: opts.forceColdRebuild,
              pdkId: opts.pdkId,
              trackId: opts.trackId,
              cornerId: opts.cornerId,
              customManifest: opts.customManifest,
            };
            try {
              w.postMessage(req);
            } catch (err) {
              this.pending.delete(id);
              if (this.pending.size === 0) {
                this.scheduleIdleTerminate();
              }
              reject(err instanceof Error ? err : new Error(String(err)));
            }
          });
        } catch (err) {
          if (isCancelledError(err)) {
            throw err;
          }
          if (!(err instanceof WorkerCrashError)) {
            throw err;
          }
          // Fall through to in-thread execution when worker failed to load or crashed.
        }
      }
    }

    return this.runStudioInThread(opts, onPass1);
  }

  private async runStudioInThread(
    opts: StudioTapeoutWorkerOptions,
    onPass1?: (snapshot: StudioTapeoutSnapshot) => void,
  ): Promise<StudioTapeoutSnapshot> {
    const seq = this.inThreadSeq;
    const [{ session, QueryCancelledError }, pdkMod, gdsiiMod] = await Promise.all([
      this.getInThreadSession(),
      import("@modelscript/eda/pdk"),
      import("@modelscript/gdsii"),
    ]);

    const checkCancelled = (): void => {
      if (seq !== this.inThreadSeq) {
        throw new QueryCancelledError();
      }
    };
    checkCancelled();

    const dieStyle: GdsiiDieStyle = opts.dieStyle ?? "optical-microscope";
    const baseRunOpts = {
      rtlSource: opts.rtlSource,
      language: opts.language,
      extraSources: opts.extraSources && opts.extraSources.length > 0 ? opts.extraSources : undefined,
      topModule: opts.topModule,
      placerMode: opts.placerMode,
      utilization: opts.utilization,
      aspectRatio: opts.aspectRatio,
      techProfile: opts.techProfile,
      clockPeriodNs: opts.clockPeriodNs ?? 2.5,
      verifyLec: opts.verifyLec ?? true,
      dieStyle,
    };

    const runWithCancel = (runOpts: Parameters<TapeoutIncrementalSession["run"]>[0]) => {
      checkCancelled();
      session.setCancellationChecker(() => seq !== this.inThreadSeq);
      try {
        return session.run(runOpts);
      } finally {
        session.setCancellationChecker(null);
      }
    };

    const pdkId = opts.pdkId ?? "cleanroom-180";
    const hasCustomOrRemote = Boolean(opts.localProvider || opts.customManifest || pdkId !== "cleanroom-180");

    if (!hasCustomOrRemote) {
      const res = runWithCancel({
        ...baseRunOpts,
        forceColdRebuild: opts.forceColdRebuild,
      });
      const dieDataUrl = gdsiiMod.gdsiiToDieShotDataUrl(res.tapeout.library, {
        width: 640,
        height: 640,
        style: dieStyle,
      });
      return {
        tapeout: res.tapeout,
        sta: res.sta,
        thermal: res.thermal,
        dieDataUrl,
        pass: null,
        incrementalStats: res.stats,
      };
    }

    let provider: PdkProvider;
    if (opts.localProvider) {
      provider = opts.localProvider;
    } else if (pdkId === "sky130A" && !opts.customManifest) {
      const { createBundledSky130PdkProvider } = await import("@modelscript/pdk/sky130");
      provider = createBundledSky130PdkProvider();
    } else {
      const manifest = opts.customManifest ?? pdkMod.BUILTIN_PDK_MANIFESTS[pdkId];
      if (!manifest) {
        const cleanRes = runWithCancel({ ...baseRunOpts, forceColdRebuild: opts.forceColdRebuild });
        return {
          tapeout: cleanRes.tapeout,
          sta: cleanRes.sta,
          thermal: cleanRes.thermal,
          dieDataUrl: gdsiiMod.gdsiiToDieShotDataUrl(cleanRes.tapeout.library, {
            width: 640,
            height: 640,
            style: dieStyle,
          }),
          pass: null,
          notice: `Unknown PDK '${pdkId}'; showing built-in cleanroom baseline.`,
          incrementalStats: cleanRes.stats,
        };
      }
      provider = new pdkMod.HttpRangePdkProvider({ manifest, cache: pdkMod.createDefaultPdkCache() });
    }

    let pass1Snapshot: StudioTapeoutSnapshot | null = null;
    try {
      const manifest = await provider.getManifest();
      checkCancelled();
      const track = manifest.tracks.find((t) => t.id === opts.trackId) ?? manifest.tracks[0];
      if (!track) throw new Error(`No tracks declared in PDK '${manifest.id}'.`);
      const corner = track.corners.find((c) => c.id === opts.cornerId) ?? track.corners[0];
      if (!corner) throw new Error(`No corners declared in track '${track.id}'.`);

      const footprints = await provider.getFootprints(track.id);
      checkCancelled();

      const pass1Res = runWithCancel({
        ...baseRunOpts,
        forceColdRebuild: opts.forceColdRebuild,
        pdkData: {
          pdkId: manifest.id,
          trackId: track.id,
          cornerId: corner.id,
          footprints,
          track,
        },
      });
      const pass1CacheStats = await provider.getCacheStats();
      checkCancelled();

      pass1Snapshot = {
        tapeout: pass1Res.tapeout,
        sta: pass1Res.sta,
        thermal: pass1Res.thermal,
        dieDataUrl: gdsiiMod.gdsiiToDieShotDataUrl(pass1Res.tapeout.library, {
          width: 640,
          height: 640,
          style: dieStyle,
        }),
        pass: 1,
        cacheStats: pass1CacheStats,
        incrementalStats: pass1Res.stats,
      };
      onPass1?.(pass1Snapshot);

      const fillerName = track.stdCellMap.FILL_X1?.foundryCell ?? "FILL_X1";
      const ioPadName = track.stdCellMap.IO_PAD?.foundryCell ?? "IO_PAD";
      const usedFoundryCells = new Set<string>([fillerName, ioPadName]);
      for (const c of pass1Res.tapeout.placement.cells) {
        usedFoundryCells.add(c.macro.name);
      }
      if (pass1Res.tapeout.placement.tapCells) {
        for (const t of pass1Res.tapeout.placement.tapCells) {
          usedFoundryCells.add(t.name);
        }
      }
      const queryList = [...usedFoundryCells];

      const [streamedLib, streamedMacros] = await Promise.all([
        provider.getCellTiming(track.id, corner.id, queryList),
        provider.getCellGdsMacros(track.id, queryList),
      ]);
      checkCancelled();

      const pass2Res = runWithCancel({
        ...baseRunOpts,
        forceColdRebuild: false,
        pdkData: {
          pdkId: manifest.id,
          trackId: track.id,
          cornerId: corner.id,
          footprints,
          track,
          streamedLib,
          streamedMacros,
        },
      });
      const pass2CacheStats = await provider.getCacheStats();
      checkCancelled();

      return {
        tapeout: pass2Res.tapeout,
        sta: pass2Res.sta,
        thermal: pass2Res.thermal,
        dieDataUrl: gdsiiMod.gdsiiToDieShotDataUrl(pass2Res.tapeout.library, {
          width: 640,
          height: 640,
          style: dieStyle,
        }),
        pass: 2,
        cacheStats: pass2CacheStats,
        incrementalStats: pass2Res.stats,
      };
    } catch (err) {
      if (err instanceof QueryCancelledError || isCancelledError(err)) {
        throw err;
      }
      const cacheStats = await provider.getCacheStats().catch(() => undefined);
      checkCancelled();
      if (pass1Snapshot) {
        return {
          ...pass1Snapshot,
          notice: `Remote PDK mirror offline during cell streaming (${err instanceof Error ? err.message : String(err)}); showing Tier-1 layout.`,
          cacheStats,
        };
      }
      const cleanRes = runWithCancel({ ...baseRunOpts, forceColdRebuild: opts.forceColdRebuild });
      return {
        tapeout: cleanRes.tapeout,
        sta: cleanRes.sta,
        thermal: cleanRes.thermal,
        dieDataUrl: gdsiiMod.gdsiiToDieShotDataUrl(cleanRes.tapeout.library, {
          width: 640,
          height: 640,
          style: dieStyle,
        }),
        pass: null,
        notice: `Remote PDK mirror offline (${err instanceof Error ? err.message : String(err)}); showing built-in cleanroom baseline.`,
        cacheStats,
        incrementalStats: cleanRes.stats,
      };
    }
  }
}

const sceneClient = new EdaTapeoutWorkerClient();
const studioClient = new EdaTapeoutWorkerClient();

/**
 * Runs RTL-to-GDSII cleanroom synthesis, placement, routing, STA, electro-thermal signoff,
 * and 3D CAD + flythrough extraction off the main thread in a dedicated Web Worker
 * (with automatic LRU caching and in-thread fallback for SSR/Node/tests).
 */
export function runTapeout3dSceneInWorker(opts: RunTapeout3dSceneOptions): Promise<Tapeout3dSceneResult> {
  return sceneClient.runScene3d(opts);
}

/**
 * Runs progressive incremental RTL-to-GDSII tapeout, STA, electro-thermal signoff, and die-shot
 * rendering in the dedicated EDA tapeout Web Worker (with automatic fallback for local `.mspdk`
 * providers, SSR, and non-worker environments).
 */
export function runStudioTapeoutInWorker(
  opts: StudioTapeoutWorkerOptions,
  onPass1?: (snapshot: StudioTapeoutSnapshot) => void,
): Promise<StudioTapeoutSnapshot> {
  return studioClient.runStudio(opts, onPass1);
}

export function disposeEdaTapeoutWorkers(): void {
  sceneClient.dispose();
  studioClient.dispose();
}
