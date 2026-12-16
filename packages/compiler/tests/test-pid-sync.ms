// SPDX-License-Identifier: AGPL-3.0-or-later
// End-to-end test for 2D P&ID Renderer (pid2d.ms) & Bidirectional Sync Engine (sync.ms).

import { stdAlloc, stdArenaInit } from "../std/alloc/arena";
import { absF32 } from "../std/math/elementary";
import { packRgba8Bytes } from "../std/gfx/math";
import {
  GFX_BACKEND_SOFT,
  GfxDevice,
  gfxCreateDevice,
} from "../std/gfx/rhi";
import {
  gfxSoftCountNonBgPixels,
  gfxSoftGetPixel,
  gfxSoftSubmit,
} from "../std/gfx/backend_soft";
import {
  gfx2dBegin,
  gfx2dCreate,
  gfx2dEncoder,
  gfx2dFlush,
} from "../std/gfx/gfx2d";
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
import {
  Crossing,
  D2_FLAG_JUMP_3D,
  IconKind,
  Router,
} from "../std/gfx/view";
import {
  PidView2d,
  pid2dCreateView,
  pid2dHitTest,
  pid2dRenderSheet,
} from "../std/gfx/pid2d";
import {
  PlantSyncState,
  syncCreate,
  syncOnClick2dEntity,
  syncStepCameraFlight,
  syncUpdateFromPickBuffer,
} from "../std/gfx/sync";

function approxEq(a: f32, b: f32, eps: f32): bool {
  return absF32(a - b) <= eps;
}

function encodePickColor(entityId: i32): i32 {
  let r: i32 = entityId & 255;
  let g: i32 = (entityId >> 8) & 255;
  let b: i32 = (entityId >> 16) & 255;
  return r | (g << 8) | (b << 16) | (255 << 24);
}

let lastNonBgPixels: i32 = 0;

export fn getLastNonBgPixels(): i32 {
  return lastNonBgPixels;
}

export fn runPidSyncTest(): i32 {
  stdArenaInit(128);

  let scPtr: usize = sceneIrCreate();
  if (scPtr == 0) return 1;

  // Sheet 101 entities: TankOpen, CentrifugalPump, GateValve (JUMP_3D + CamStop), PressureGauge
  let tankId: i32 = sceneIrAddEntity(scPtr, "TK-101" as usize, 6, 101, 0);
  if (tankId != 1) return 2;
  let tank: SceneEntity = changetype<SceneEntity>(sceneIrGetEntity(scPtr, tankId));
  tank.d2X = 40.0 as f32;
  tank.d2Y = 120.0 as f32;
  tank.d2W = 72.0 as f32;
  tank.d2H = 80.0 as f32;
  tank.iconKind = IconKind.TankOpen as i32;

  let pumpId: i32 = sceneIrAddEntity(scPtr, "PMP-101" as usize, 7, 101, 0);
  if (pumpId != 2) return 3;
  let pump: SceneEntity = changetype<SceneEntity>(sceneIrGetEntity(scPtr, pumpId));
  pump.d2X = 180.0 as f32;
  pump.d2Y = 128.0 as f32;
  pump.d2W = 64.0 as f32;
  pump.d2H = 64.0 as f32;
  pump.iconKind = IconKind.CentrifugalPump as i32;

  let valveId: i32 = sceneIrAddEntity(scPtr, "VLV-160102" as usize, 10, 101, 0);
  if (valveId != 3) return 4;
  let valve: SceneEntity = changetype<SceneEntity>(sceneIrGetEntity(scPtr, valveId));
  valve.d2X = 320.0 as f32;
  valve.d2Y = 132.0 as f32;
  valve.d2W = 56.0 as f32;
  valve.d2H = 56.0 as f32;
  valve.d2Flags = D2_FLAG_JUMP_3D;
  valve.iconKind = IconKind.GateValve as i32;
  valve.d3PosX = 14.8 as f32;
  valve.d3PosY = 0.9 as f32;
  valve.d3PosZ = 4.2 as f32;
  valve.camStopId = sceneIrAddCameraStop(
    scPtr,
    16.2 as f32, 1.5 as f32, 6.0 as f32,
    14.8 as f32, 0.9 as f32, 4.2 as f32,
    60.0 as f32
  );
  if (valve.camStopId != 1) return 5;

  let gaugeId: i32 = sceneIrAddEntity(scPtr, "PI-101" as usize, 6, 101, 0);
  if (gaugeId != 4) return 6;
  let gauge: SceneEntity = changetype<SceneEntity>(sceneIrGetEntity(scPtr, gaugeId));
  gauge.d2X = 324.0 as f32;
  gauge.d2Y = 40.0 as f32;
  gauge.d2W = 48.0 as f32;
  gauge.d2H = 48.0 as f32;
  gauge.iconKind = IconKind.PressureGauge as i32;

  // Sheet 204 entity (different sheet for pick-buffer sheet switch test)
  let tank204Id: i32 = sceneIrAddEntity(scPtr, "TK-204" as usize, 6, 204, 0);
  if (tank204Id != 5) return 7;
  let tank204: SceneEntity = changetype<SceneEntity>(sceneIrGetEntity(scPtr, tank204Id));
  tank204.d2X = 100.0 as f32;
  tank204.d2Y = 100.0 as f32;
  tank204.d2W = 72.0 as f32;
  tank204.d2H = 80.0 as f32;
  tank204.d2Flags = D2_FLAG_JUMP_3D;
  tank204.iconKind = IconKind.TankClosed as i32;
  tank204.d3PosX = 10.0 as f32;
  tank204.d3PosY = 2.0 as f32;
  tank204.d3PosZ = -5.0 as f32;

  // Routes on Sheet 101
  let r1Id: i32 = sceneIrAddRoute(
    scPtr, tankId, pumpId, 101,
    Router.Orthogonal as i32, Crossing.None as i32,
    0.25 as f32, 1.5 as f32
  );
  if (r1Id != 1) return 8;

  let r2Id: i32 = sceneIrAddRoute(
    scPtr, pumpId, valveId, 101,
    Router.Orthogonal as i32, Crossing.SolderDot as i32,
    0.30 as f32, 1.8 as f32
  );
  if (r2Id != 2) return 9;
  let r2: SceneRoute = changetype<SceneRoute>(sceneIrGetRoute(scPtr, r2Id));
  let pts2d: usize = stdAlloc(32); // 4 * (f32, f32)
  store<f32>(pts2d + 0,  244.0 as f32); store<f32>(pts2d + 4,  160.0 as f32);
  store<f32>(pts2d + 8,  280.0 as f32); store<f32>(pts2d + 12, 160.0 as f32);
  store<f32>(pts2d + 16, 280.0 as f32); store<f32>(pts2d + 20, 160.0 as f32);
  store<f32>(pts2d + 24, 320.0 as f32); store<f32>(pts2d + 28, 160.0 as f32);
  r2.pts2dPtr = pts2d;
  r2.pts2dCount = 4;

  let r3Id: i32 = sceneIrAddRoute(
    scPtr, valveId, gaugeId, 101,
    Router.Straight as i32, Crossing.None as i32,
    0.10 as f32, 0.5 as f32
  );
  if (r3Id != 3) return 10;

  // 1. Render P&ID sheet onto backend_soft
  let devPtr: usize = gfxCreateDevice(GFX_BACKEND_SOFT, 512, 320);
  if (devPtr == 0) return 11;
  let g2dPtr: usize = gfx2dCreate(devPtr, 2048);
  if (g2dPtr == 0) return 12;

  let viewPtr: usize = pid2dCreateView(101);
  if (viewPtr == 0) return 13;
  let view: PidView2d = changetype<PidView2d>(viewPtr);
  view.panX = 16.0 as f32;
  view.panY = 8.0 as f32;
  view.zoom = 1.1 as f32;
  view.selectedEntityId = pumpId;
  view.activeRouteId = r2Id;

  let bg: i32 = packRgba8Bytes(15, 23, 42, 255);
  gfx2dBegin(g2dPtr, bg);
  pid2dRenderSheet(g2dPtr, scPtr, viewPtr, 0.0 as f32, 0.0 as f32, 512.0 as f32, 320.0 as f32);
  gfx2dFlush(g2dPtr);
  gfxSoftSubmit(devPtr, gfx2dEncoder(g2dPtr));

  lastNonBgPixels = gfxSoftCountNonBgPixels(devPtr, bg);
  if (lastNonBgPixels <= 500) return 14;

  // Check valve center pixel is drawn (non-background)
  let valveScreenX: i32 = ((320.0 as f32 + 28.0 as f32) * view.zoom + view.panX) as i32;
  let valveScreenY: i32 = ((132.0 as f32 + 32.0 as f32) * view.zoom + view.panY) as i32;
  if (gfxSoftGetPixel(devPtr, valveScreenX, valveScreenY) == bg) return 15;

  // 2. Hit-testing with pan/zoom
  let clickValveX: f32 = (320.0 as f32 + 28.0 as f32) * view.zoom + view.panX;
  let clickValveY: f32 = (132.0 as f32 + 28.0 as f32) * view.zoom + view.panY;
  if (pid2dHitTest(scPtr, viewPtr, clickValveX, clickValveY) != valveId) return 16;

  let clickPumpX: f32 = (180.0 as f32 + 32.0 as f32) * view.zoom + view.panX;
  let clickPumpY: f32 = (128.0 as f32 + 32.0 as f32) * view.zoom + view.panY;
  if (pid2dHitTest(scPtr, viewPtr, clickPumpX, clickPumpY) != pumpId) return 17;

  if (pid2dHitTest(scPtr, viewPtr, 4.0 as f32, 4.0 as f32) != 0) return 18;

  // Entity 5 is on sheet 204, so it must NOT hit on sheet 101
  let sheet204X: f32 = (100.0 as f32 + 36.0 as f32) * view.zoom + view.panX;
  let sheet204Y: f32 = (100.0 as f32 + 40.0 as f32) * view.zoom + view.panY;
  if (pid2dHitTest(scPtr, viewPtr, sheet204X, sheet204Y) != 0) return 19;

  // 3. Pick buffer synchronization -> inViewMask & dominant sheetId switch
  let syncPtr: usize = syncCreate();
  if (syncPtr == 0) return 20;
  let st: PlantSyncState = changetype<PlantSyncState>(syncPtr);

  let pickDevPtr: usize = gfxCreateDevice(GFX_BACKEND_SOFT, 64, 64);
  if (pickDevPtr == 0) return 21;
  let pickDev: GfxDevice = changetype<GfxDevice>(pickDevPtr);
  let pickBytes: i32 = 64 * 64 * 4;
  for (let i: i32 = 0; i < pickBytes; i += 4) {
    store<i32>(pickDev.colorPtr + (i as usize), 0);
  }

  // Empty pick buffer should yield 0 and clear inViewMask
  if (syncUpdateFromPickBuffer(syncPtr, scPtr, pickDevPtr, 2) != 0) return 22;
  if (st.inViewMask != 0) return 23;

  // Paint small patch of pumpId (sheet 101) and larger dominant patch of tank204Id (sheet 204)
  let pumpPickCol: i32 = encodePickColor(pumpId);
  for (let y: i32 = 4; y < 14; y += 1) {
    for (let x: i32 = 4; x < 14; x += 1) {
      store<i32>(pickDev.colorPtr + (((y * 64 + x) * 4) as usize), pumpPickCol);
    }
  }
  let tank204PickCol: i32 = encodePickColor(tank204Id);
  for (let y: i32 = 20; y < 52; y += 1) {
    for (let x: i32 = 20; x < 52; x += 1) {
      store<i32>(pickDev.colorPtr + (((y * 64 + x) * 4) as usize), tank204PickCol);
    }
  }

  let domEnt: i32 = syncUpdateFromPickBuffer(syncPtr, scPtr, pickDevPtr, 2);
  if (domEnt != tank204Id) return 24;
  if (st.inViewSheetId != 204) return 25;
  let expectedMask: i32 = (1 << (pumpId - 1)) | (1 << (tank204Id - 1));
  if ((st.inViewMask & expectedMask) != expectedMask) return 26;

  // 4. Click-to-3D camera flight
  let startEyeX: f32 = 0.0 as f32;
  let startEyeY: f32 = 5.0 as f32;
  let startEyeZ: f32 = 20.0 as f32;
  let startTgtX: f32 = 0.0 as f32;
  let startTgtY: f32 = 0.0 as f32;
  let startTgtZ: f32 = 0.0 as f32;

  // Non-jump entity (tankId) selects without starting flight
  let started0: i32 = syncOnClick2dEntity(
    syncPtr, scPtr, tankId,
    startEyeX, startEyeY, startEyeZ,
    startTgtX, startTgtY, startTgtZ
  );
  if (started0 != 0 || st.selectedEntityId != tankId || st.flightActive != 0) return 27;

  // Jump-3D + camStopId entity (valveId) starts flight to SceneCameraStop
  let started1: i32 = syncOnClick2dEntity(
    syncPtr, scPtr, valveId,
    startEyeX, startEyeY, startEyeZ,
    startTgtX, startTgtY, startTgtZ
  );
  if (started1 != 1 || st.selectedEntityId != valveId || st.flightActive != 1) return 28;

  let outEye: usize = stdAlloc(12);
  let outTgt: usize = stdAlloc(12);

  // Step 1: t = 0.25 / 0.75 = 1/3 -> cubic ease = 4*(1/3)^3 = 4/27 ~= 0.148148
  let active1: i32 = syncStepCameraFlight(syncPtr, 0.25 as f32, outEye, outTgt);
  if (active1 != 1) return 29;
  let e1: f32 = (4.0 as f32) / (27.0 as f32);
  let expEyeX1: f32 = startEyeX * ((1.0 as f32) - e1) + (16.2 as f32) * e1;
  if (!approxEq(load<f32>(outEye), expEyeX1, 0.01 as f32)) return 30;

  // Step 2: t = 2/3 -> cubic ease = 23/27 ~= 0.851852
  let active2: i32 = syncStepCameraFlight(syncPtr, 0.25 as f32, outEye, outTgt);
  if (active2 != 1) return 31;
  let e2: f32 = (23.0 as f32) / (27.0 as f32);
  let expEyeX2: f32 = startEyeX * ((1.0 as f32) - e2) + (16.2 as f32) * e2;
  if (!approxEq(load<f32>(outEye), expEyeX2, 0.01 as f32)) return 32;

  // Step 3: t = 1.0 -> finishes (returns 0), reaches exact SceneCameraStop
  let active3: i32 = syncStepCameraFlight(syncPtr, 0.25 as f32, outEye, outTgt);
  if (active3 != 0 || st.flightActive != 0) return 33;
  if (!approxEq(load<f32>(outEye),     16.2 as f32, 0.001 as f32)) return 34;
  if (!approxEq(load<f32>(outEye + 4),  1.5 as f32, 0.001 as f32)) return 35;
  if (!approxEq(load<f32>(outEye + 8),  6.0 as f32, 0.001 as f32)) return 36;
  if (!approxEq(load<f32>(outTgt),     14.8 as f32, 0.001 as f32)) return 37;
  if (!approxEq(load<f32>(outTgt + 4),  0.9 as f32, 0.001 as f32)) return 38;
  if (!approxEq(load<f32>(outTgt + 8),  4.2 as f32, 0.001 as f32)) return 39;

  // Step 4: already finished
  if (syncStepCameraFlight(syncPtr, 0.016 as f32, outEye, outTgt) != 0) return 40;

  // 5. Jump-3D fallback to entity d3Pos when camStopId == 0 (tank204Id)
  let started2: i32 = syncOnClick2dEntity(
    syncPtr, scPtr, tank204Id,
    0.0 as f32, 0.0 as f32, 0.0 as f32,
    0.0 as f32, 0.0 as f32, 0.0 as f32
  );
  if (started2 != 1 || st.flightActive != 1) return 41;
  let active4: i32 = syncStepCameraFlight(syncPtr, 1.0 as f32, outEye, outTgt);
  if (active4 != 0) return 42;
  if (!approxEq(load<f32>(outTgt),     10.0 as f32, 0.001 as f32)) return 43;
  if (!approxEq(load<f32>(outTgt + 4),  2.0 as f32, 0.001 as f32)) return 44;
  if (!approxEq(load<f32>(outTgt + 8), -5.0 as f32, 0.001 as f32)) return 45;

  return 0;
}
