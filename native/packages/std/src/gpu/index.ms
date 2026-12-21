// SPDX-License-Identifier: AGPL-3.0-or-later
// GPU subgroup/workgroup collectives & host dispatch simulator barrel (`@modelscript/std/gpu`).
export {
  gpuGlobalLinearId2D,
  gpuLocalIdX,
  gpuLocalIdY,
  gpuLocalIdZ,
  gpuLocalLinearId2D,
  gpuLocalLinearId3D,
  gpuNumWorkgroupsX,
  gpuNumWorkgroupsY,
  gpuNumWorkgroupsZ,
  gpuSubgroupInvocationId,
  gpuSubgroupSize,
  gpuWorkgroupIdX,
  gpuWorkgroupIdY,
  gpuWorkgroupIdZ,
  subgroupBallotPred,
  subgroupReduceAddF32,
  subgroupShuffleF32,
  workgroupInclusiveScanAddF32,
  workgroupReduceAddF32,
  workgroupReduceAddF32Auto,
} from "./collective";
export {
  GpuSimState,
  createGpuSimState,
  dispatch3D,
  dispatch3DPhases,
} from "./dispatch";
