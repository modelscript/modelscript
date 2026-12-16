// SPDX-License-Identifier: AGPL-3.0-or-later
// Bare-Metal x86-64 Multiboot1 Water Plant Kernel Test.
// Exercises SceneIr, procedural geom3d plant meshes, WaterNetworkSolver + animUpdateHydraulics,
// gfx3d + backend_soft, pid2dRenderSheet, syncOnClick2dEntity + syncStepCameraFlight,
// vrComputeEyeMatrices, and VirtIO-GPU PCI scanout in live QEMU.

import { stdAlloc, stdArenaInit } from "../std/alloc/arena";
import { ScratchPool, scratchPoolNew } from "../std/alloc/scratch-pool";
import { absF32 } from "../std/math/elementary";
import { serialInit, serialWrite } from "../std/sys/rtos/x86_mmio";
import { pmmAllocContiguous, pmmInit } from "../std/sys/mp/vmm";
import {
  PciDev,
  mmioRead8,
  mmioRead32,
  mmioWrite8,
  mmioWrite16,
  mmioWrite32,
  mmioWrite64,
  pciEnableAndMapBar,
  pciFindDevice,
  pciRead8,
  pciRead32,
} from "../std/sys/drv/pci";
import { virtioGpuInit, virtioGpuProbePci } from "../std/sys/drv/virtio_gpu";
import { mat4New, mat4Translate, packRgba8Bytes } from "../std/gfx/math";
import { GFX_BACKEND_SOFT, gfxCreateDevice } from "../std/gfx/rhi";
import { gfxSoftCountNonBgPixels, gfxSoftSubmit } from "../std/gfx/backend_soft";
import { gfx2dBegin, gfx2dCreate, gfx2dEncoder, gfx2dFlush } from "../std/gfx/gfx2d";
import {
  gfx3dBegin,
  gfx3dCreate,
  gfx3dDrawMesh,
  gfx3dEncoder,
  gfx3dEnd,
  gfx3dSetCamera,
  gfx3dSetLightDir,
} from "../std/gfx/gfx3d";
import {
  geomCreateFlangedPump,
  geomCreateHandwheelValve,
  geomCreateOpenBasin,
  geomCreatePipePolyline,
  geomCreateRibbedTank,
} from "../std/gfx/geom3d";
import {
  SceneEntity,
  SceneRoute,
  sceneIrAddCameraStop,
  sceneIrAddEntity,
  sceneIrAddRoute,
  sceneIrCreate,
  sceneIrGetEntity,
  sceneIrGetRoute,
} from "../std/gfx/scene_ir";
import { Crossing, D2_FLAG_JUMP_3D, GeomKind, IconKind, Router } from "../std/gfx/view";
import { pid2dCreateView, pid2dRenderSheet } from "../std/gfx/pid2d";
import {
  PlantSyncState,
  syncCreate,
  syncOnClick2dEntity,
  syncStepCameraFlight,
} from "../std/gfx/sync";
import { vrComputeEyeMatrices, vrCreateStereoRig } from "../std/gfx/vr";
import { animUpdateHydraulics } from "../std/gfx/animate";
import {
  HeadLossFormula,
  PipeId,
  PipeNodeId,
  PipeNodeKind,
  WaterNetworkSolver,
  waterNetworkSolverNew,
} from "../std/sci/fluids-biochem-em";
import {
  gfxBaremetalCreateVirtioTarget,
  gfxBaremetalPresent,
} from "../std/gfx/backend_virtio";

export fn kernelMain(): i32 {
  serialInit();
  stdArenaInit(256);

  // 1. Build Water Plant SceneIr (basin, pump, valve, ribbed tank, routed pipes, camera stop)
  let scPtr: usize = sceneIrCreate();
  if (scPtr == 0) return 1;

  let basinId: i32 = sceneIrAddEntity(scPtr, "BSN-101" as usize, 7, 101, 0);
  let pumpId: i32 = sceneIrAddEntity(scPtr, "PMP-101" as usize, 7, 101, 0);
  let valveId: i32 = sceneIrAddEntity(scPtr, "VLV-160102" as usize, 10, 101, 0);
  let tankId: i32 = sceneIrAddEntity(scPtr, "TK-101" as usize, 6, 101, 0);
  if (basinId != 1 || pumpId != 2 || valveId != 3 || tankId != 4) return 2;

  let basin: SceneEntity = changetype<SceneEntity>(sceneIrGetEntity(scPtr, basinId));
  basin.d2X = 14.0 as f32;
  basin.d2Y = 54.0 as f32;
  basin.d2W = 36.0 as f32;
  basin.d2H = 30.0 as f32;
  basin.iconKind = IconKind.TankOpen as i32;
  basin.geomKind = GeomKind.BasinOpen as i32;
  basin.d3PosX = -3.0 as f32;
  basin.d3PosY = 0.0 as f32;
  basin.d3PosZ = 0.0 as f32;
  basin.d3ScaleX = 1.0 as f32;
  basin.d3ScaleY = 1.0 as f32;
  basin.d3ScaleZ = 1.0 as f32;

  let pump: SceneEntity = changetype<SceneEntity>(sceneIrGetEntity(scPtr, pumpId));
  pump.d2X = 72.0 as f32;
  pump.d2Y = 55.0 as f32;
  pump.d2W = 30.0 as f32;
  pump.d2H = 30.0 as f32;
  pump.iconKind = IconKind.CentrifugalPump as i32;
  pump.geomKind = GeomKind.PumpFlanged as i32;
  pump.d3PosX = -1.2 as f32;
  pump.d3PosY = 0.0 as f32;
  pump.d3PosZ = 0.0 as f32;
  pump.d3ScaleX = 1.0 as f32;
  pump.d3ScaleY = 1.0 as f32;
  pump.d3ScaleZ = 1.0 as f32;

  let valve: SceneEntity = changetype<SceneEntity>(sceneIrGetEntity(scPtr, valveId));
  valve.d2X = 130.0 as f32;
  valve.d2Y = 57.0 as f32;
  valve.d2W = 26.0 as f32;
  valve.d2H = 26.0 as f32;
  valve.d2Flags = D2_FLAG_JUMP_3D;
  valve.iconKind = IconKind.GateValve as i32;
  valve.geomKind = GeomKind.HandwheelValve as i32;
  valve.d3PosX = 0.4 as f32;
  valve.d3PosY = 0.5 as f32;
  valve.d3PosZ = 0.0 as f32;
  valve.d3ScaleX = 1.0 as f32;
  valve.d3ScaleY = 1.0 as f32;
  valve.d3ScaleZ = 1.0 as f32;
  valve.camStopId = sceneIrAddCameraStop(
    scPtr,
    2.4 as f32, 1.8 as f32, 3.8 as f32,
    0.4 as f32, 0.5 as f32, 0.0 as f32,
    60.0 as f32
  );
  if (valve.camStopId != 1) return 3;

  let tank: SceneEntity = changetype<SceneEntity>(sceneIrGetEntity(scPtr, tankId));
  tank.d2X = 186.0 as f32;
  tank.d2Y = 48.0 as f32;
  tank.d2W = 38.0 as f32;
  tank.d2H = 42.0 as f32;
  tank.iconKind = IconKind.TankOpen as i32;
  tank.geomKind = GeomKind.TankRibbed as i32;
  tank.d3PosX = 2.4 as f32;
  tank.d3PosY = 0.0 as f32;
  tank.d3PosZ = 0.0 as f32;
  tank.d3ScaleX = 1.0 as f32;
  tank.d3ScaleY = 0.5 as f32;
  tank.d3ScaleZ = 1.0 as f32;

  let rt0Id: i32 = sceneIrAddRoute(
    scPtr, basinId, pumpId, 101,
    Router.Orthogonal as i32, Crossing.None as i32,
    0.25 as f32, 0.0 as f32
  );
  let rt1Id: i32 = sceneIrAddRoute(
    scPtr, pumpId, valveId, 101,
    Router.Orthogonal as i32, Crossing.SolderDot as i32,
    0.25 as f32, 0.0 as f32
  );
  let rt2Id: i32 = sceneIrAddRoute(
    scPtr, valveId, tankId, 101,
    Router.Orthogonal as i32, Crossing.None as i32,
    0.25 as f32, 0.0 as f32
  );
  if (rt0Id != 1 || rt1Id != 2 || rt2Id != 3) return 4;

  let rt1: SceneRoute = changetype<SceneRoute>(sceneIrGetRoute(scPtr, rt1Id));
  let pts2d: usize = stdAlloc(32);
  store<f32>(pts2d + 0,  102.0 as f32); store<f32>(pts2d + 4,  70.0 as f32);
  store<f32>(pts2d + 8,  116.0 as f32); store<f32>(pts2d + 12, 70.0 as f32);
  store<f32>(pts2d + 16, 116.0 as f32); store<f32>(pts2d + 20, 70.0 as f32);
  store<f32>(pts2d + 24, 130.0 as f32); store<f32>(pts2d + 28, 70.0 as f32);
  rt1.pts2dPtr = pts2d;
  rt1.pts2dCount = 4;

  let pipe3dPts: usize = stdAlloc(36);
  store<f32>(pipe3dPts + 0,  -0.6 as f32); store<f32>(pipe3dPts + 4,  0.5 as f32); store<f32>(pipe3dPts + 8,  0.0 as f32);
  store<f32>(pipe3dPts + 12,  0.4 as f32); store<f32>(pipe3dPts + 16, 0.5 as f32); store<f32>(pipe3dPts + 20, 0.0 as f32);
  store<f32>(pipe3dPts + 24,  1.6 as f32); store<f32>(pipe3dPts + 28, 0.5 as f32); store<f32>(pipe3dPts + 32, 0.0 as f32);
  rt1.pts3dPtr = pipe3dPts;
  rt1.pts3dCount = 3;

  // 2. Hydraulics: WaterNetworkSolver + ScratchPool + animUpdateHydraulics (valve open vs closed)
  let pool: ptr<ScratchPool> = scratchPoolNew(65536);
  let poolPtr: usize = pool as usize;
  if (poolPtr == 0) return 5;

  let solver: ptr<WaterNetworkSolver> = waterNetworkSolverNew(pool, 4, 3, HeadLossFormula.HazenWilliams);
  let solverPtr: usize = solver as usize;
  if (solverPtr == 0) return 6;

  solver.setNode(0 as PipeNodeId, PipeNodeKind.Reservoir, 0.0, 0.0, 50.0);
  solver.setNode(1 as PipeNodeId, PipeNodeKind.Junction,  0.0, 0.0, 0.0);
  solver.setNode(2 as PipeNodeId, PipeNodeKind.Junction,  0.0, 0.0, 0.0);
  solver.setNode(3 as PipeNodeId, PipeNodeKind.Reservoir, 0.0, 0.0, 10.0);
  solver.setPipe(0 as PipeId, 0 as PipeNodeId, 1 as PipeNodeId, 100.0, 0.25, 130.0, 80.0);
  solver.setPipe(1 as PipeId, 1 as PipeNodeId, 2 as PipeNodeId, 100.0, 0.25, 130.0, 80.0);
  solver.setPipe(2 as PipeId, 2 as PipeNodeId, 3 as PipeNodeId, 100.0, 0.25, 130.0, 80.0);

  let rcOpen: i32 = animUpdateHydraulics(scPtr, solverPtr, poolPtr, 1, 1.0, 0.5 as f32);
  if (rcOpen != 0) return 7;
  let speedOpen: f32 = rt1.flowSpeed;
  if (speedOpen <= (0.5 as f32)) return 8;
  if (tank.d3ScaleY <= (0.5 as f32)) return 9;

  let rcClosed: i32 = animUpdateHydraulics(scPtr, solverPtr, poolPtr, 1, 0.0, 0.1 as f32);
  if (rcClosed != 0) return 10;
  let speedClosed: f32 = rt1.flowSpeed;
  if (speedClosed <= (0.0 as f32) || speedClosed >= speedOpen * (0.5 as f32)) return 11;
  serialWrite("PLANT-QEMU-HYDRAULICS OK\n" as usize, 25);

  // 3. Procedural 3D Plant Meshes & Software 3D Render
  let bg: i32 = packRgba8Bytes(15, 23, 42, 255);
  let dev3d: usize = gfxCreateDevice(GFX_BACKEND_SOFT, 128, 128);
  if (dev3d == 0) return 12;

  let mBasin: usize = geomCreateOpenBasin(dev3d, 2.0 as f32, 1.6 as f32, 1.0 as f32, 0.14 as f32, 0.48 as f32, 0.54 as f32, 0.60 as f32);
  let mPump: usize = geomCreateFlangedPump(dev3d, 0.9 as f32, 0.18 as f32, 0.52 as f32, 0.85 as f32);
  let mValve: usize = geomCreateHandwheelValve(dev3d, 0.9 as f32, 30.0 as f32, 0.28 as f32, 0.72 as f32, 0.44 as f32);
  let mTank: usize = geomCreateRibbedTank(dev3d, 0.85 as f32, 2.0 as f32, 12, 0.62 as f32, 0.68 as f32, 0.74 as f32);
  let mPipe: usize = geomCreatePipePolyline(dev3d, pipe3dPts, 3, 0.11 as f32, 8, 0.20 as f32, 0.68 as f32, 0.92 as f32);
  if (mBasin == 0 || mPump == 0 || mValve == 0 || mTank == 0 || mPipe == 0) return 13;

  let g3d: usize = gfx3dCreate(dev3d);
  if (g3d == 0) return 14;
  gfx3dSetCamera(
    g3d,
    0.0 as f32, 3.0 as f32, 6.2 as f32,
    0.0 as f32, 0.6 as f32, 0.0 as f32,
    55.0 as f32, 0.1 as f32, 50.0 as f32
  );
  gfx3dSetLightDir(g3d, 0.5 as f32, 0.8 as f32, 0.6 as f32, 0.28 as f32);

  let modelMat: usize = mat4New();
  gfx3dBegin(g3d, bg);
  mat4Translate(modelMat, basin.d3PosX, basin.d3PosY, basin.d3PosZ);
  gfx3dDrawMesh(g3d, mBasin, modelMat);
  mat4Translate(modelMat, pump.d3PosX, pump.d3PosY, pump.d3PosZ);
  gfx3dDrawMesh(g3d, mPump, modelMat);
  mat4Translate(modelMat, valve.d3PosX, valve.d3PosY, valve.d3PosZ);
  gfx3dDrawMesh(g3d, mValve, modelMat);
  mat4Translate(modelMat, tank.d3PosX, tank.d3PosY, tank.d3PosZ);
  gfx3dDrawMesh(g3d, mTank, modelMat);
  mat4Translate(modelMat, 0.0 as f32, 0.0 as f32, 0.0 as f32);
  gfx3dDrawMesh(g3d, mPipe, modelMat);
  gfx3dEnd(g3d);
  gfxSoftSubmit(dev3d, gfx3dEncoder(g3d));
  if (gfxSoftCountNonBgPixels(dev3d, bg) <= 200) return 15;
  serialWrite("PLANT-QEMU-3D OK\n" as usize, 17);

  // 4. Synchronized 2D P&ID Sheet Render
  let dev2d: usize = gfxCreateDevice(GFX_BACKEND_SOFT, 256, 160);
  if (dev2d == 0) return 16;
  let g2d: usize = gfx2dCreate(dev2d, 2048);
  if (g2d == 0) return 17;
  let viewPtr: usize = pid2dCreateView(101);
  if (viewPtr == 0) return 18;
  let view: PidView2d = changetype<PidView2d>(viewPtr);
  view.selectedEntityId = pumpId;
  view.activeRouteId = rt1Id;

  gfx2dBegin(g2d, bg);
  pid2dRenderSheet(g2d, scPtr, viewPtr, 0.0 as f32, 0.0 as f32, 256.0 as f32, 160.0 as f32);
  gfx2dFlush(g2d);
  gfxSoftSubmit(dev2d, gfx2dEncoder(g2d));
  if (gfxSoftCountNonBgPixels(dev2d, bg) <= 200) return 19;
  serialWrite("PLANT-QEMU-PID OK\n" as usize, 18);

  // 5. Bidirectional Sync Camera Flight + VR Stereo Eye Matrices
  let syncPtr: usize = syncCreate();
  if (syncPtr == 0) return 20;
  let syncState: PlantSyncState = changetype<PlantSyncState>(syncPtr);

  let started: i32 = syncOnClick2dEntity(
    syncPtr, scPtr, valveId,
    0.0 as f32, 3.0 as f32, 6.2 as f32,
    0.0 as f32, 0.6 as f32, 0.0 as f32
  );
  if (started != 1 || syncState.flightActive != 1) return 21;

  let outEye: usize = stdAlloc(12);
  let outTgt: usize = stdAlloc(12);
  let active1: i32 = syncStepCameraFlight(syncPtr, 0.25 as f32, outEye, outTgt);
  let active2: i32 = syncStepCameraFlight(syncPtr, 0.25 as f32, outEye, outTgt);
  let active3: i32 = syncStepCameraFlight(syncPtr, 0.25 as f32, outEye, outTgt);
  if (active1 != 1 || active2 != 1 || active3 != 0 || syncState.flightActive != 0) return 22;
  if (absF32(load<f32>(outEye) - (2.4 as f32)) > (0.01 as f32)) return 23;
  if (absF32(load<f32>(outTgt) - (0.4 as f32)) > (0.01 as f32)) return 24;

  let rigPtr: usize = vrCreateStereoRig(0.064 as f32, 90.0 as f32, 0.1 as f32, 100.0 as f32, 128, 128);
  if (rigPtr == 0) return 25;
  let leftVp: usize = mat4New();
  let rightVp: usize = mat4New();
  vrComputeEyeMatrices(rigPtr, outEye, 0.0 as f32, 0.0 as f32, 0, leftVp);
  vrComputeEyeMatrices(rigPtr, outEye, 0.0 as f32, 0.0 as f32, 1, rightVp);
  if (load<f32>(leftVp + 48) <= load<f32>(rightVp + 48)) return 26;
  serialWrite("PLANT-QEMU-SYNC-VR OK\n" as usize, 22);

  // 6. VirtIO-GPU PCI Probe + Scanout
  let gpuSlot: i32 = virtioGpuProbePci();
  if (gpuSlot < 0) return 27;

  pmmInit(0x02000000 as usize, 1024);
  let pml4: usize = readCr3() as usize;
  let queueMem8k: usize = pmmAllocContiguous(2);
  if (queueMem8k == 0) return 28;

  let pciDev: usize = stdAlloc(sizeof(PciDev));
  if (pciFindDevice(0 as usize, 0x1AF4, 0x1050, pciDev) != 1) return 29;
  let pd: PciDev = changetype<PciDev>(pciDev);

  let commonCfg: usize = 0;
  let notifyBase: usize = 0;
  let notifyMult: i32 = 0;
  let capPtr: i32 = pciRead8(0 as usize, pd.bus, pd.dev, pd.func, 0x34) & 0xFC;
  let guard: i32 = 0;
  while (capPtr != 0 && guard < 48) {
    let capId: i32 = pciRead8(0 as usize, pd.bus, pd.dev, pd.func, capPtr);
    if (capId == 0x09) {
      let cfgType: i32 = pciRead8(0 as usize, pd.bus, pd.dev, pd.func, capPtr + 3);
      let barIdx: i32 = pciRead8(0 as usize, pd.bus, pd.dev, pd.func, capPtr + 4);
      let barOff: i32 = pciRead32(0 as usize, pd.bus, pd.dev, pd.func, capPtr + 8);
      if (cfgType == 1 && commonCfg == 0) {
        let barBase: usize = pciEnableAndMapBar(pml4, pciDev, barIdx, 0);
        if (barBase != 0) commonCfg = barBase + (barOff as usize);
      } else if (cfgType == 2 && notifyBase == 0) {
        let barBaseN: usize = pciEnableAndMapBar(pml4, pciDev, barIdx, 0);
        if (barBaseN != 0) {
          notifyBase = barBaseN + (barOff as usize);
          notifyMult = pciRead32(0 as usize, pd.bus, pd.dev, pd.func, capPtr + 16);
        }
      }
    }
    capPtr = pciRead8(0 as usize, pd.bus, pd.dev, pd.func, capPtr + 1) & 0xFC;
    guard += 1;
  }
  if (commonCfg == 0 || notifyBase == 0) return 30;

  mmioWrite8(commonCfg + (0x14 as usize), 0);
  let st: i32 = 3;
  mmioWrite8(commonCfg + (0x14 as usize), st);
  mmioWrite32(commonCfg + (0x00 as usize), 0);
  let devFeat0: i32 = mmioRead32(commonCfg + (0x04 as usize));
  mmioWrite32(commonCfg + (0x08 as usize), 0);
  mmioWrite32(commonCfg + (0x0C as usize), devFeat0 & 0x19);
  mmioWrite32(commonCfg + (0x08 as usize), 1);
  mmioWrite32(commonCfg + (0x0C as usize), 1);
  st = st | 8;
  mmioWrite8(commonCfg + (0x14 as usize), st);
  if ((mmioRead8(commonCfg + (0x14 as usize)) & 8) == 0) return 31;

  mmioWrite16(commonCfg + (0x16 as usize), 0);
  let qWord: i32 = mmioRead32(commonCfg + (0x18 as usize));
  let qMax: i32 = qWord & 0xFFFF;
  if (qMax < 4) return 32;
  let qsz: i32 = qMax <= 64 ? qMax : 64;
  mmioWrite32(commonCfg + (0x18 as usize), (qWord & ~0xFFFF) | qsz);

  let descPtr: usize = queueMem8k;
  let availPtr: usize = queueMem8k + (1024 as usize);
  let usedPtr: usize = queueMem8k + (4096 as usize);
  mmioWrite64(commonCfg + (0x20 as usize), descPtr as i64);
  mmioWrite64(commonCfg + (0x28 as usize), availPtr as i64);
  mmioWrite64(commonCfg + (0x30 as usize), usedPtr as i64);

  let qNotifyOff: i32 = (mmioRead32(commonCfg + (0x1C as usize)) >> 16) & 0xFFFF;
  let notifyAddr: usize = notifyBase + ((qNotifyOff * notifyMult) as usize);
  mmioWrite32(commonCfg + (0x1C as usize), 1);
  mmioWrite8(commonCfg + (0x14 as usize), st | 4);

  let gpuPtr: usize = virtioGpuInit(notifyAddr, descPtr, availPtr, usedPtr, qsz, 128, 128);
  if (gpuPtr == 0) return 33;

  let lfb: usize = stdAlloc(128 * 128 * 4);
  if (lfb == 0) return 34;
  let virtioTarget: usize = gfxBaremetalCreateVirtioTarget(gpuPtr, lfb, 128, 128);
  if (virtioTarget == 0) return 35;
  let presentRc: i32 = gfxBaremetalPresent(virtioTarget, dev3d);
  if (presentRc != 0) return 36;

  serialWrite("PLANT-QEMU-VIRTIO OK\n" as usize, 21);
  serialWrite("PLANT-QEMU-ALL OK\n" as usize, 18);
  return 0;
}

export fn main(): i32 {
  return kernelMain();
}
