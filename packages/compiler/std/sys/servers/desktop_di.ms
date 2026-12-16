// SPDX-License-Identifier: AGPL-3.0-or-later
// Boot-Time Dependency Injection & Driver-Binding Wiring Layer.
// Uses std/runtime/di.ms (TaxonomyIndex + Tarjan SCC graph check + LIFO teardown) at boot time
// to wire driver backends and Track A shell protocols into CompositorServer and MediaServer
// without introducing any allocations to @no_alloc hot paths.

import { KERR_INVAL, KERR_NOENT, KERR_OK } from "../core/types";
import {
  DI_SCOPE_SINGLETON,
  diAddDependency,
  diAddSubtype,
  diGetCached,
  diNew,
  diRegister,
  diResolve,
  diSetCached,
  diVerifyGraph,
} from "../../runtime/di";
import {
  compositorServerSetDataDevice,
  compositorServerSetDisplayBackend,
  compositorServerSetInputBackend,
  compositorServerSetKeymap,
  compositorServerSetOutputMgr,
  compositorServerSetShell,
} from "./compositor_server";
import {
  mediaServerSetAudioBackend,
  mediaServerSetCaptureSource,
  mediaServerSetGpuBackend,
} from "./media_server";

// DI Taxonomy Type IDs (< DI_MAX_PROVIDERS = 128)
export const DI_TYPE_AUDIO_BACKEND: i32 = 10;
export const DI_TYPE_AUDIO_HDA: i32 = 11;
export const DI_TYPE_AUDIO_VIRTIO: i32 = 12;

export const DI_TYPE_DISPLAY_BACKEND: i32 = 20;
export const DI_TYPE_DISP_INTEL: i32 = 21;
export const DI_TYPE_DISP_VIRTIO: i32 = 22;
export const DI_TYPE_DISP_LFB: i32 = 23;

export const DI_TYPE_GPU_BACKEND: i32 = 30;
export const DI_TYPE_GPU_INTEL_XE: i32 = 31;

export const DI_TYPE_INPUT_BACKEND: i32 = 40;
export const DI_TYPE_INPUT_VIRTIO: i32 = 41;

export const DI_TYPE_SHELL_MGR: i32 = 50;
export const DI_TYPE_OUTPUT_MGR: i32 = 51;
export const DI_TYPE_DATA_DEVICE: i32 = 52;
export const DI_TYPE_KEYMAP: i32 = 53;
export const DI_TYPE_CAPTURE_SRC: i32 = 54;

export const DI_TYPE_COMPOSITOR_SRV: i32 = 60;
export const DI_TYPE_MEDIA_SRV: i32 = 61;

// Lifecycle Destroy IDs (checked via diGetDestroyLifo)
export const DI_DESTROY_AUDIO_HDA: i32 = 101;
export const DI_DESTROY_AUDIO_VIRTIO: i32 = 102;
export const DI_DESTROY_DISP_INTEL: i32 = 103;
export const DI_DESTROY_DISP_VIRTIO: i32 = 104;
export const DI_DESTROY_DISP_LFB: i32 = 105;
export const DI_DESTROY_GPU_XE: i32 = 106;
export const DI_DESTROY_INPUT_VIRTIO: i32 = 107;
export const DI_DESTROY_SHELL_MGR: i32 = 150;
export const DI_DESTROY_OUTPUT_MGR: i32 = 151;
export const DI_DESTROY_DATA_DEVICE: i32 = 152;
export const DI_DESTROY_KEYMAP: i32 = 153;
export const DI_DESTROY_CAPTURE_SRC: i32 = 154;
export const DI_DESTROY_COMP_SRV: i32 = 201;
export const DI_DESTROY_MEDIA_SRV: i32 = 202;

export fn desktopDiCreate(): usize {
  let diPtr: usize = diNew();
  if (diPtr == 0) return 0 as usize;

  // Register interface -> concrete driver subtype taxonomy edges
  diAddSubtype(diPtr, DI_TYPE_AUDIO_BACKEND, DI_TYPE_AUDIO_HDA);
  diAddSubtype(diPtr, DI_TYPE_AUDIO_BACKEND, DI_TYPE_AUDIO_VIRTIO);

  diAddSubtype(diPtr, DI_TYPE_DISPLAY_BACKEND, DI_TYPE_DISP_INTEL);
  diAddSubtype(diPtr, DI_TYPE_DISPLAY_BACKEND, DI_TYPE_DISP_VIRTIO);
  diAddSubtype(diPtr, DI_TYPE_DISPLAY_BACKEND, DI_TYPE_DISP_LFB);

  diAddSubtype(diPtr, DI_TYPE_GPU_BACKEND, DI_TYPE_GPU_INTEL_XE);
  diAddSubtype(diPtr, DI_TYPE_INPUT_BACKEND, DI_TYPE_INPUT_VIRTIO);
  return diPtr;
}

export fn desktopDiRegisterSingleton(
  diPtr: usize,
  typeId: i32,
  namePtr: usize,
  nameLen: i32,
  isDefault: i32,
  factoryId: i32,
  destroyId: i32,
  instPtr: usize
): i32 {
  if (diPtr == 0 || instPtr == 0) return -1;
  let provId: i32 = diRegister(
    diPtr, typeId, namePtr, nameLen, DI_SCOPE_SINGLETON, isDefault, factoryId, 0, destroyId
  );
  if (provId < 0) return provId;
  diSetCached(diPtr, provId, instPtr);
  return provId;
}

export fn desktopDiAddServerDependencies(
  diPtr: usize,
  compProvId: i32,
  mediaProvId: i32,
  audioNamePtr: usize,
  audioNameLen: i32,
  dispNamePtr: usize,
  dispNameLen: i32
): bool {
  if (diPtr == 0 || compProvId < 0 || mediaProvId < 0) return false;

  if (!diAddDependency(diPtr, compProvId, DI_TYPE_DISPLAY_BACKEND, dispNamePtr, dispNameLen)) return false;
  if (!diAddDependency(diPtr, compProvId, DI_TYPE_INPUT_BACKEND, 0 as usize, 0)) return false;
  if (!diAddDependency(diPtr, compProvId, DI_TYPE_SHELL_MGR, 0 as usize, 0)) return false;
  if (!diAddDependency(diPtr, compProvId, DI_TYPE_OUTPUT_MGR, 0 as usize, 0)) return false;
  if (!diAddDependency(diPtr, compProvId, DI_TYPE_DATA_DEVICE, 0 as usize, 0)) return false;
  if (!diAddDependency(diPtr, compProvId, DI_TYPE_KEYMAP, 0 as usize, 0)) return false;

  if (!diAddDependency(diPtr, mediaProvId, DI_TYPE_AUDIO_BACKEND, audioNamePtr, audioNameLen)) return false;
  if (!diAddDependency(diPtr, mediaProvId, DI_TYPE_GPU_BACKEND, 0 as usize, 0)) return false;
  if (!diAddDependency(diPtr, mediaProvId, DI_TYPE_CAPTURE_SRC, 0 as usize, 0)) return false;

  return true;
}

function resolveCachedOrZero(
  diPtr: usize,
  reqTypeId: i32,
  namePtr: usize,
  nameLen: i32
): usize {
  let provId: i32 = diResolve(diPtr, reqTypeId, namePtr, nameLen);
  if (provId < 0) return 0 as usize;
  return diGetCached(diPtr, provId);
}

export fn desktopDiVerifyAndWire(
  diPtr: usize,
  audioNamePtr: usize,
  audioNameLen: i32,
  dispNamePtr: usize,
  dispNameLen: i32
): i32 {
  if (diPtr == 0) return KERR_INVAL;
  if (!diVerifyGraph(diPtr)) return KERR_INVAL;

  let compSrvPtr: usize = resolveCachedOrZero(diPtr, DI_TYPE_COMPOSITOR_SRV, 0 as usize, 0);
  let medSrvPtr: usize = resolveCachedOrZero(diPtr, DI_TYPE_MEDIA_SRV, 0 as usize, 0);
  if (compSrvPtr == 0 || medSrvPtr == 0) return KERR_NOENT;

  let dispPtr: usize = resolveCachedOrZero(diPtr, DI_TYPE_DISPLAY_BACKEND, dispNamePtr, dispNameLen);
  let inPtr: usize = resolveCachedOrZero(diPtr, DI_TYPE_INPUT_BACKEND, 0 as usize, 0);
  let shellPtr: usize = resolveCachedOrZero(diPtr, DI_TYPE_SHELL_MGR, 0 as usize, 0);
  let outMgrPtr: usize = resolveCachedOrZero(diPtr, DI_TYPE_OUTPUT_MGR, 0 as usize, 0);
  let dataDevPtr: usize = resolveCachedOrZero(diPtr, DI_TYPE_DATA_DEVICE, 0 as usize, 0);
  let keymapPtr: usize = resolveCachedOrZero(diPtr, DI_TYPE_KEYMAP, 0 as usize, 0);

  if (dispPtr == 0 || inPtr == 0 || shellPtr == 0 || outMgrPtr == 0 || dataDevPtr == 0 || keymapPtr == 0) {
    return KERR_NOENT;
  }

  let rc: i32 = compositorServerSetDisplayBackend(compSrvPtr, dispPtr);
  if (rc != KERR_OK) return rc;
  rc = compositorServerSetInputBackend(compSrvPtr, inPtr);
  if (rc != KERR_OK) return rc;
  rc = compositorServerSetShell(compSrvPtr, shellPtr);
  if (rc != KERR_OK) return rc;
  rc = compositorServerSetOutputMgr(compSrvPtr, outMgrPtr);
  if (rc != KERR_OK) return rc;
  rc = compositorServerSetDataDevice(compSrvPtr, dataDevPtr);
  if (rc != KERR_OK) return rc;
  rc = compositorServerSetKeymap(compSrvPtr, keymapPtr);
  if (rc != KERR_OK) return rc;

  let audioPtr: usize = resolveCachedOrZero(diPtr, DI_TYPE_AUDIO_BACKEND, audioNamePtr, audioNameLen);
  let gpuPtr: usize = resolveCachedOrZero(diPtr, DI_TYPE_GPU_BACKEND, 0 as usize, 0);
  let capPtr: usize = resolveCachedOrZero(diPtr, DI_TYPE_CAPTURE_SRC, 0 as usize, 0);
  if (audioPtr == 0 || gpuPtr == 0 || capPtr == 0) return KERR_NOENT;

  rc = mediaServerSetAudioBackend(medSrvPtr, audioPtr);
  if (rc != KERR_OK) return rc;
  rc = mediaServerSetGpuBackend(medSrvPtr, gpuPtr);
  if (rc != KERR_OK) return rc;
  rc = mediaServerSetCaptureSource(medSrvPtr, capPtr);
  if (rc != KERR_OK) return rc;

  return KERR_OK;
}
