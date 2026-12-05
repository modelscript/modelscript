// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  QueryCancelledError,
  TapeoutIncrementalSession,
  type TapeoutIncrementalStats,
  type TapeoutSessionResult,
  type TapeoutSessionRunOptions,
} from "@modelscript/eda/incremental";
import {
  BUILTIN_PDK_MANIFESTS,
  CleanroomPdkProvider,
  HttpRangePdkProvider,
  OpfsPdkCache,
  type PdkCacheStats,
  type PdkManifest,
  type PdkProvider,
} from "@modelscript/eda/pdk";
import type { TapeoutResult } from "@modelscript/eda/pnr";
import type { ElectroThermalResult } from "@modelscript/eda/signoff";
import type { AffineStaResult } from "@modelscript/eda/sta";
import { gdsiiToDieShotDataUrl, type GdsiiDieStyle } from "@modelscript/gdsii";
import type { GdsiiCadComponent, GdsiiCameraTour } from "@modelscript/gdsii/cad";
import { createBundledSky130PdkProvider } from "@modelscript/pdk/sky130";

export interface InitCancelBufferRequest {
  op: "initCancelBuffer";
  buffer: SharedArrayBuffer;
}

export interface Scene3dWorkerRequest {
  op?: "scene3d" | undefined;
  id: number;
  cancelEpoch?: number | undefined;
  rtlSource: string;
  language: "verilog" | "vhdl";
  extraSources?: string[] | undefined;
  topModule?: string | undefined;
  clockPeriodNs?: number | undefined;
  forceColdRebuild?: boolean | undefined;
}

export interface StudioWorkerRequest {
  op: "studio";
  id: number;
  cancelEpoch?: number | undefined;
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
}

export type EdaTapeoutWorkerRequest = InitCancelBufferRequest | Scene3dWorkerRequest | StudioWorkerRequest;

export interface PackedTapeoutCadComponent {
  name: string;
  cad: GdsiiCadComponent["cad"];
  shapeType?: string | undefined;
  proceduralMesh: {
    vertices: Float32Array;
    indices: Uint32Array;
    normals: Float32Array;
    vertexColors?: Float32Array | undefined;
    color?: [number, number, number, number] | undefined;
    material?: string | undefined;
  };
}

export type EdaTapeoutWorkerResponse =
  | {
      id: number;
      op?: "scene3d" | undefined;
      ok: true;
      components: PackedTapeoutCadComponent[];
      tour: GdsiiCameraTour | null;
      stats?: TapeoutIncrementalStats | undefined;
    }
  | {
      id: number;
      op: "studio";
      ok: true;
      pass: 1 | 2 | null;
      tapeout: TapeoutResult;
      sta: AffineStaResult;
      thermal: ElectroThermalResult;
      dieDataUrl: string;
      notice?: string | undefined;
      cacheStats?: PdkCacheStats | undefined;
      incrementalStats: TapeoutIncrementalStats;
    }
  | {
      id: number;
      op?: "scene3d" | "studio" | undefined;
      ok: false;
      cancelled?: boolean | undefined;
      error: string;
    };

function toFloat32Transferable(arr: Float32Array | number[], transferables: Transferable[]): Float32Array {
  // Always clone so cached TapeoutIncrementalSession Scene3dBlob buffers are never detached on transfer.
  const cloned = new Float32Array(arr);
  if (cloned.buffer instanceof ArrayBuffer) {
    transferables.push(cloned.buffer);
  }
  return cloned;
}

function toUint32Transferable(arr: Uint32Array | number[], transferables: Transferable[]): Uint32Array {
  const cloned = new Uint32Array(arr);
  if (cloned.buffer instanceof ArrayBuffer) {
    transferables.push(cloned.buffer);
  }
  return cloned;
}

export function packComponentsForTransfer(components: GdsiiCadComponent[]): {
  packed: PackedTapeoutCadComponent[];
  transferables: Transferable[];
} {
  const transferables: Transferable[] = [];
  const packed: PackedTapeoutCadComponent[] = components.map((comp) => {
    const verts = toFloat32Transferable(comp.proceduralMesh.vertices, transferables);
    const idxs = toUint32Transferable(comp.proceduralMesh.indices, transferables);
    const norms = toFloat32Transferable(comp.proceduralMesh.normals, transferables);

    let vertexColors: Float32Array | undefined;
    if (comp.proceduralMesh.vertexColors && comp.proceduralMesh.vertexColors.length > 0) {
      vertexColors = toFloat32Transferable(comp.proceduralMesh.vertexColors, transferables);
    }

    return {
      name: comp.name,
      cad: comp.cad,
      shapeType: comp.shapeType,
      proceduralMesh: {
        vertices: verts,
        indices: idxs,
        normals: norms,
        vertexColors,
        color: comp.proceduralMesh.color,
        material: comp.proceduralMesh.material,
      },
    };
  });
  return { packed, transferables };
}

const session = new TapeoutIncrementalSession();
const pdkCache = new OpfsPdkCache();
let activeProviderKey = "cleanroom-180::";
let activeProvider: PdkProvider = new CleanroomPdkProvider();
let cancelView: Int32Array | null = null;
const latestIdByOp: Record<"scene3d" | "studio", number> = {
  scene3d: 0,
  studio: 0,
};

function getActivePdkProvider(pdkId?: string, customManifest?: PdkManifest): PdkProvider {
  const id = pdkId ?? "cleanroom-180";
  const mirrorSig = customManifest?.mirrors.map((m) => `${m.kind}:${m.baseUrl}`).join("|") ?? "";
  const nextKey = `${id}::${mirrorSig}`;
  if (nextKey === activeProviderKey) {
    return activeProvider;
  }
  if (id === "cleanroom-180" && !customManifest) {
    activeProvider = new CleanroomPdkProvider();
    activeProviderKey = nextKey;
    return activeProvider;
  }
  if (id === "sky130A" && !customManifest) {
    activeProvider = createBundledSky130PdkProvider();
    activeProviderKey = nextKey;
    return activeProvider;
  }
  const manifest = customManifest ?? BUILTIN_PDK_MANIFESTS[id];
  if (!manifest) {
    throw new Error(`Unknown PDK '${id}'.`);
  }
  activeProvider = new HttpRangePdkProvider({ manifest, cache: pdkCache });
  activeProviderKey = nextKey;
  return activeProvider;
}

function isRequestCancelled(op: "scene3d" | "studio", id: number, cancelEpoch?: number): boolean {
  if (latestIdByOp[op] !== id) return true;
  if (cancelView && cancelEpoch !== undefined) {
    return Atomics.load(cancelView, 0) !== cancelEpoch;
  }
  return false;
}

function isCancelledError(err: unknown): boolean {
  return err instanceof QueryCancelledError || (err instanceof Error && err.name === "QueryCancelledError");
}

function postWorkerMessage(msg: EdaTapeoutWorkerResponse, transfer?: Transferable[]): void {
  const poster = self as unknown as {
    postMessage(data: EdaTapeoutWorkerResponse, transfer?: Transferable[]): void;
  };
  if (transfer && transfer.length > 0) {
    poster.postMessage(msg, transfer);
  } else {
    poster.postMessage(msg);
  }
}

function runSessionWithCancel(
  op: "scene3d" | "studio",
  id: number,
  cancelEpoch: number | undefined,
  opts: TapeoutSessionRunOptions,
): TapeoutSessionResult {
  if (isRequestCancelled(op, id, cancelEpoch)) {
    throw new QueryCancelledError();
  }
  session.setCancellationChecker(() => isRequestCancelled(op, id, cancelEpoch));
  try {
    return session.run(opts);
  } finally {
    session.setCancellationChecker(null);
  }
}

function handleScene3dRequest(req: Scene3dWorkerRequest): void {
  if (isRequestCancelled("scene3d", req.id, req.cancelEpoch)) {
    postWorkerMessage({ id: req.id, op: "scene3d", ok: false, cancelled: true, error: "Cancelled" });
    return;
  }
  const result = runSessionWithCancel("scene3d", req.id, req.cancelEpoch, {
    rtlSource: req.rtlSource,
    language: req.language,
    extraSources: req.extraSources && req.extraSources.length > 0 ? req.extraSources : undefined,
    topModule: req.topModule,
    clockPeriodNs: req.clockPeriodNs ?? 2.5,
    verifyLec: false,
    maxPolygons: 24000,
    forceColdRebuild: req.forceColdRebuild,
  });
  if (isRequestCancelled("scene3d", req.id, req.cancelEpoch)) {
    postWorkerMessage({ id: req.id, op: "scene3d", ok: false, cancelled: true, error: "Cancelled" });
    return;
  }
  const { packed, transferables } = packComponentsForTransfer(result.components);
  postWorkerMessage(
    {
      id: req.id,
      op: "scene3d",
      ok: true,
      components: packed,
      tour: result.tour,
      stats: result.stats,
    },
    transferables,
  );
}

async function handleStudioRequest(req: StudioWorkerRequest): Promise<void> {
  const dieStyle: GdsiiDieStyle = req.dieStyle ?? "optical-microscope";
  const baseRunOpts: Omit<TapeoutSessionRunOptions, "pdkData" | "forceColdRebuild"> = {
    rtlSource: req.rtlSource,
    language: req.language,
    extraSources: req.extraSources && req.extraSources.length > 0 ? req.extraSources : undefined,
    topModule: req.topModule,
    placerMode: req.placerMode,
    utilization: req.utilization,
    aspectRatio: req.aspectRatio,
    techProfile: req.techProfile,
    clockPeriodNs: req.clockPeriodNs ?? 2.5,
    verifyLec: req.verifyLec ?? true,
    dieStyle,
  };

  const pdkId = req.pdkId ?? "cleanroom-180";
  const isRemoteOrCustom = pdkId !== "cleanroom-180" || Boolean(req.customManifest);

  if (!isRemoteOrCustom) {
    const res = runSessionWithCancel("studio", req.id, req.cancelEpoch, {
      ...baseRunOpts,
      forceColdRebuild: req.forceColdRebuild,
    });
    const dieDataUrl = gdsiiToDieShotDataUrl(res.tapeout.library, {
      width: 640,
      height: 640,
      style: dieStyle,
    });
    postWorkerMessage({
      id: req.id,
      op: "studio",
      ok: true,
      pass: null,
      tapeout: res.tapeout,
      sta: res.sta,
      thermal: res.thermal,
      dieDataUrl,
      incrementalStats: res.stats,
    });
    return;
  }

  let provider: PdkProvider;
  try {
    provider = getActivePdkProvider(pdkId, req.customManifest);
  } catch (err) {
    const cleanRes = runSessionWithCancel("studio", req.id, req.cancelEpoch, {
      ...baseRunOpts,
      forceColdRebuild: req.forceColdRebuild,
    });
    const dieDataUrl = gdsiiToDieShotDataUrl(cleanRes.tapeout.library, {
      width: 640,
      height: 640,
      style: dieStyle,
    });
    postWorkerMessage({
      id: req.id,
      op: "studio",
      ok: true,
      pass: null,
      tapeout: cleanRes.tapeout,
      sta: cleanRes.sta,
      thermal: cleanRes.thermal,
      dieDataUrl,
      notice: `PDK unavailable (${err instanceof Error ? err.message : String(err)}); showing built-in cleanroom baseline.`,
      incrementalStats: cleanRes.stats,
    });
    return;
  }

  let pass1Result: TapeoutSessionResult | null = null;
  let pass1DieUrl = "";
  try {
    const manifest = await provider.getManifest();
    if (isRequestCancelled("studio", req.id, req.cancelEpoch)) {
      throw new QueryCancelledError();
    }
    const track = manifest.tracks.find((t) => t.id === req.trackId) ?? manifest.tracks[0];
    if (!track) throw new Error(`No tracks declared in PDK '${manifest.id}'.`);
    const corner = track.corners.find((c) => c.id === req.cornerId) ?? track.corners[0];
    if (!corner) throw new Error(`No corners declared in track '${track.id}'.`);

    const footprints = await provider.getFootprints(track.id);
    if (isRequestCancelled("studio", req.id, req.cancelEpoch)) {
      throw new QueryCancelledError();
    }

    pass1Result = runSessionWithCancel("studio", req.id, req.cancelEpoch, {
      ...baseRunOpts,
      forceColdRebuild: req.forceColdRebuild,
      pdkData: {
        pdkId: manifest.id,
        trackId: track.id,
        cornerId: corner.id,
        footprints,
        track,
      },
    });
    pass1DieUrl = gdsiiToDieShotDataUrl(pass1Result.tapeout.library, {
      width: 640,
      height: 640,
      style: dieStyle,
    });
    const pass1CacheStats = await provider.getCacheStats();
    if (isRequestCancelled("studio", req.id, req.cancelEpoch)) {
      throw new QueryCancelledError();
    }

    postWorkerMessage({
      id: req.id,
      op: "studio",
      ok: true,
      pass: 1,
      tapeout: pass1Result.tapeout,
      sta: pass1Result.sta,
      thermal: pass1Result.thermal,
      dieDataUrl: pass1DieUrl,
      cacheStats: pass1CacheStats,
      incrementalStats: pass1Result.stats,
    });

    const fillerName = track.stdCellMap.FILL_X1?.foundryCell ?? "FILL_X1";
    const ioPadName = track.stdCellMap.IO_PAD?.foundryCell ?? "IO_PAD";
    const usedFoundryCells = new Set<string>([fillerName, ioPadName]);
    for (const c of pass1Result.tapeout.placement.cells) {
      usedFoundryCells.add(c.macro.name);
    }
    if (pass1Result.tapeout.placement.tapCells) {
      for (const t of pass1Result.tapeout.placement.tapCells) {
        usedFoundryCells.add(t.name);
      }
    }
    const queryList = [...usedFoundryCells];

    const [streamedLib, streamedMacros] = await Promise.all([
      provider.getCellTiming(track.id, corner.id, queryList),
      provider.getCellGdsMacros(track.id, queryList),
    ]);
    if (isRequestCancelled("studio", req.id, req.cancelEpoch)) {
      throw new QueryCancelledError();
    }

    const pass2Result = runSessionWithCancel("studio", req.id, req.cancelEpoch, {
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
    const pass2DieUrl = gdsiiToDieShotDataUrl(pass2Result.tapeout.library, {
      width: 640,
      height: 640,
      style: dieStyle,
    });
    const pass2CacheStats = await provider.getCacheStats();
    if (isRequestCancelled("studio", req.id, req.cancelEpoch)) {
      throw new QueryCancelledError();
    }

    postWorkerMessage({
      id: req.id,
      op: "studio",
      ok: true,
      pass: 2,
      tapeout: pass2Result.tapeout,
      sta: pass2Result.sta,
      thermal: pass2Result.thermal,
      dieDataUrl: pass2DieUrl,
      cacheStats: pass2CacheStats,
      incrementalStats: pass2Result.stats,
    });
  } catch (err) {
    if (isCancelledError(err)) {
      throw err;
    }
    const cacheStats = await provider.getCacheStats().catch(() => undefined);
    if (isRequestCancelled("studio", req.id, req.cancelEpoch)) {
      throw new QueryCancelledError();
    }
    if (pass1Result) {
      postWorkerMessage({
        id: req.id,
        op: "studio",
        ok: true,
        pass: 1,
        tapeout: pass1Result.tapeout,
        sta: pass1Result.sta,
        thermal: pass1Result.thermal,
        dieDataUrl: pass1DieUrl,
        notice: `Remote PDK mirror offline during cell streaming (${err instanceof Error ? err.message : String(err)}); showing Tier-1 layout.`,
        cacheStats,
        incrementalStats: pass1Result.stats,
      });
      return;
    }

    const cleanRes = runSessionWithCancel("studio", req.id, req.cancelEpoch, {
      ...baseRunOpts,
      forceColdRebuild: req.forceColdRebuild,
    });
    const cleanDieUrl = gdsiiToDieShotDataUrl(cleanRes.tapeout.library, {
      width: 640,
      height: 640,
      style: dieStyle,
    });
    postWorkerMessage({
      id: req.id,
      op: "studio",
      ok: true,
      pass: null,
      tapeout: cleanRes.tapeout,
      sta: cleanRes.sta,
      thermal: cleanRes.thermal,
      dieDataUrl: cleanDieUrl,
      notice: `Remote PDK mirror offline (${err instanceof Error ? err.message : String(err)}); showing built-in cleanroom baseline.`,
      cacheStats,
      incrementalStats: cleanRes.stats,
    });
  }
}

if (typeof self !== "undefined") {
  self.addEventListener("message", (event: MessageEvent<EdaTapeoutWorkerRequest>) => {
    const req = event.data;
    if (req.op === "initCancelBuffer") {
      cancelView = new Int32Array(req.buffer);
      return;
    }
    const op = req.op === "studio" ? "studio" : "scene3d";
    if (req.id > latestIdByOp[op]) {
      latestIdByOp[op] = req.id;
    }

    if (req.op === "studio") {
      void handleStudioRequest(req).catch((err) => {
        if (isCancelledError(err)) {
          postWorkerMessage({ id: req.id, op: "studio", ok: false, cancelled: true, error: "Cancelled" });
          return;
        }
        postWorkerMessage({
          id: req.id,
          op: "studio",
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        });
      });
      return;
    }

    try {
      handleScene3dRequest(req);
    } catch (err) {
      if (isCancelledError(err)) {
        postWorkerMessage({ id: req.id, op: "scene3d", ok: false, cancelled: true, error: "Cancelled" });
        return;
      }
      postWorkerMessage({
        id: req.id,
        op: "scene3d",
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });
}
