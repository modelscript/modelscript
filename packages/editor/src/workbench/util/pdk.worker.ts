// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  BUILTIN_PDK_MANIFESTS,
  CleanroomPdkProvider,
  HttpRangePdkProvider,
  OpfsPdkCache,
  type PdkManifest,
  type PdkProvider,
} from "@modelscript/eda/pdk";

export type PdkWorkerRequest =
  | { id: number; op: "setPdk"; pdkId: string; customManifest?: PdkManifest | undefined }
  | { id: number; op: "getManifest" }
  | { id: number; op: "getFootprints"; trackId: string }
  | { id: number; op: "getCellTiming"; trackId: string; cornerId: string; cellNames: string[] }
  | { id: number; op: "getCellGdsMacros"; trackId: string; cellNames: string[] }
  | { id: number; op: "pinTrackOffline"; trackId: string; cornerId?: string | undefined }
  | { id: number; op: "getCacheStats" }
  | { id: number; op: "clearCache" };

export type PdkWorkerResponse = { id: number; ok: true; result: unknown } | { id: number; ok: false; error: string };

const sharedCache = new OpfsPdkCache();
let activeProvider: PdkProvider = new CleanroomPdkProvider();

function selectProvider(pdkId: string, customManifest?: PdkManifest): PdkProvider {
  if (pdkId === "cleanroom-180") return new CleanroomPdkProvider();
  const manifest = customManifest ?? BUILTIN_PDK_MANIFESTS[pdkId];
  if (!manifest) throw new Error(`Unknown PDK manifest '${pdkId}'.`);
  return new HttpRangePdkProvider({ manifest, cache: sharedCache });
}

if (typeof self !== "undefined") {
  self.addEventListener("message", (event: MessageEvent<PdkWorkerRequest>) => {
    const req = event.data;
    void (async () => {
      try {
        let result: unknown;
        switch (req.op) {
          case "setPdk":
            activeProvider = selectProvider(req.pdkId, req.customManifest);
            result = await activeProvider.getManifest();
            break;
          case "getManifest":
            result = await activeProvider.getManifest();
            break;
          case "getFootprints":
            result = await activeProvider.getFootprints(req.trackId);
            break;
          case "getCellTiming":
            result = await activeProvider.getCellTiming(req.trackId, req.cornerId, req.cellNames);
            break;
          case "getCellGdsMacros":
            result = await activeProvider.getCellGdsMacros(req.trackId, req.cellNames);
            break;
          case "pinTrackOffline":
            result = activeProvider.pinTrackOffline
              ? await activeProvider.pinTrackOffline(req.trackId, req.cornerId)
              : { downloadedBytes: 0, chunks: 0 };
            break;
          case "getCacheStats":
            result = await activeProvider.getCacheStats();
            break;
          case "clearCache":
            await activeProvider.clearCache();
            result = true;
            break;
        }
        (self as unknown as { postMessage(msg: PdkWorkerResponse): void }).postMessage({
          id: req.id,
          ok: true,
          result,
        });
      } catch (err) {
        (self as unknown as { postMessage(msg: PdkWorkerResponse): void }).postMessage({
          id: req.id,
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    })();
  });
}
