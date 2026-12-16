// SPDX-License-Identifier: AGPL-3.0-or-later
// Bidirectional 2D P&ID <-> 3D Viewport Synchronization & Camera Flight Engine.

import { stdAlloc } from "../alloc/arena";
import { GfxDevice } from "./rhi";
import {
  SceneCameraStop,
  SceneEntity,
  SceneIr,
  sceneIrGetCameraStop,
  sceneIrGetEntity,
} from "./scene_ir";
import { D2_FLAG_JUMP_3D } from "./view";

export struct PlantSyncState {
  xrayMode: i32;
  activeRouteId: i32;
  inViewSheetId: i32;
  inViewMask: i32;
  flightActive: i32;
  flightT: f32;
  flightDuration: f32;
  startEyeX: f32;
  startEyeY: f32;
  startEyeZ: f32;
  endEyeX: f32;
  endEyeY: f32;
  endEyeZ: f32;
  startTargetX: f32;
  startTargetY: f32;
  startTargetZ: f32;
  endTargetX: f32;
  endTargetY: f32;
  endTargetZ: f32;
  selectedEntityId: i32;
  pickCountsPtr: usize;
  pickCountsCap: i32;
}

export fn syncCreate(): usize {
  let syncPtr: usize = stdAlloc(sizeof(PlantSyncState) as i32);
  if (syncPtr == 0) return 0;
  let st: PlantSyncState = changetype<PlantSyncState>(syncPtr);
  let zero: f32 = 0.0 as f32;
  st.xrayMode = 0;
  st.activeRouteId = 0;
  st.inViewSheetId = 0;
  st.inViewMask = 0;
  st.flightActive = 0;
  st.flightT = zero;
  st.flightDuration = 0.75 as f32;
  st.startEyeX = zero;
  st.startEyeY = zero;
  st.startEyeZ = zero;
  st.endEyeX = zero;
  st.endEyeY = zero;
  st.endEyeZ = zero;
  st.startTargetX = zero;
  st.startTargetY = zero;
  st.startTargetZ = zero;
  st.endTargetX = zero;
  st.endTargetY = zero;
  st.endTargetZ = zero;
  st.selectedEntityId = 0;
  st.pickCountsCap = 64;
  st.pickCountsPtr = stdAlloc(64 * 4);
  return syncPtr;
}

export fn syncUpdateFromPickBuffer(
  syncPtr: usize,
  scPtr: usize,
  devPtr: usize,
  stride: i32
): i32 {
  if (syncPtr == 0 || scPtr == 0 || devPtr == 0) return 0;
  let st: PlantSyncState = changetype<PlantSyncState>(syncPtr);
  let sc: SceneIr = changetype<SceneIr>(scPtr);
  let dev: GfxDevice = changetype<GfxDevice>(devPtr);

  if (dev.colorPtr == 0 || dev.width <= 0 || dev.height <= 0) {
    st.inViewMask = 0;
    return 0;
  }

  let entCount: i32 = sc.entityCount;
  if (entCount <= 0) {
    st.inViewMask = 0;
    return 0;
  }

  if (st.pickCountsPtr == 0 || entCount > st.pickCountsCap) {
    let newCap: i32 = st.pickCountsCap > 0 ? st.pickCountsCap : 64;
    while (newCap < entCount) {
      newCap *= 2;
    }
    st.pickCountsPtr = stdAlloc(newCap * 4);
    st.pickCountsCap = newCap;
  }
  if (st.pickCountsPtr == 0) return 0;

  let countsPtr: usize = st.pickCountsPtr;
  for (let i: i32 = 0; i < entCount; i += 1) {
    store<i32>(countsPtr + ((i * 4) as usize), 0);
  }

  let step: i32 = stride > 0 ? stride : 1;
  let w: i32 = dev.width;
  let h: i32 = dev.height;
  let colorPtr: usize = dev.colorPtr;
  let mask: i32 = 0;
  let bestEntId: i32 = 0;
  let bestCount: i32 = 0;

  for (let y: i32 = 0; y < h; y += step) {
    let rowBase: i32 = y * w;
    for (let x: i32 = 0; x < w; x += step) {
      let off: usize = ((rowBase + x) * 4) as usize;
      let r: i32 = load<u8>(colorPtr + off) as i32;
      let g: i32 = load<u8>(colorPtr + off + 1) as i32;
      let b: i32 = load<u8>(colorPtr + off + 2) as i32;
      let entId: i32 = r | (g << 8) | (b << 16);
      if (entId >= 1 && entId <= entCount) {
        let cPtr: usize = countsPtr + (((entId - 1) * 4) as usize);
        let cnt: i32 = load<i32>(cPtr) + 1;
        store<i32>(cPtr, cnt);
        mask = mask | (1 << ((entId - 1) & 31));
        if (cnt > bestCount) {
          bestCount = cnt;
          bestEntId = entId;
        }
      }
    }
  }

  st.inViewMask = mask;
  if (bestEntId > 0) {
    let entPtr: usize = sceneIrGetEntity(scPtr, bestEntId);
    if (entPtr != 0) {
      let ent: SceneEntity = changetype<SceneEntity>(entPtr);
      st.inViewSheetId = ent.sheetId;
    }
  }
  return bestEntId;
}

export fn syncOnClick2dEntity(
  syncPtr: usize,
  scPtr: usize,
  entityId: i32,
  curEyeX: f32,
  curEyeY: f32,
  curEyeZ: f32,
  curTargetX: f32,
  curTargetY: f32,
  curTargetZ: f32
): i32 {
  if (syncPtr == 0) return 0;
  let st: PlantSyncState = changetype<PlantSyncState>(syncPtr);
  st.selectedEntityId = entityId;

  if (scPtr == 0 || entityId <= 0) {
    st.flightActive = 0;
    return 0;
  }

  let entPtr: usize = sceneIrGetEntity(scPtr, entityId);
  if (entPtr == 0) {
    st.flightActive = 0;
    return 0;
  }
  let ent: SceneEntity = changetype<SceneEntity>(entPtr);

  let hasJump: bool = (ent.d2Flags & D2_FLAG_JUMP_3D) != 0;
  if (!hasJump && ent.camStopId <= 0) {
    st.flightActive = 0;
    return 0;
  }

  st.startEyeX = curEyeX;
  st.startEyeY = curEyeY;
  st.startEyeZ = curEyeZ;
  st.startTargetX = curTargetX;
  st.startTargetY = curTargetY;
  st.startTargetZ = curTargetZ;

  let setFromCamStop: bool = false;
  if (ent.camStopId > 0) {
    let camPtr: usize = sceneIrGetCameraStop(scPtr, ent.camStopId);
    if (camPtr != 0) {
      let cam: SceneCameraStop = changetype<SceneCameraStop>(camPtr);
      st.endEyeX = cam.eyeX;
      st.endEyeY = cam.eyeY;
      st.endEyeZ = cam.eyeZ;
      st.endTargetX = cam.targetX;
      st.endTargetY = cam.targetY;
      st.endTargetZ = cam.targetZ;
      setFromCamStop = true;
    }
  }

  if (!setFromCamStop) {
    st.endTargetX = ent.d3PosX;
    st.endTargetY = ent.d3PosY;
    st.endTargetZ = ent.d3PosZ;
    st.endEyeX = ent.d3PosX + (3.0 as f32);
    st.endEyeY = ent.d3PosY + (2.0 as f32);
    st.endEyeZ = ent.d3PosZ + (4.0 as f32);
  }

  st.flightT = 0.0 as f32;
  if (st.flightDuration <= (0.0 as f32)) {
    st.flightDuration = 0.75 as f32;
  }
  st.flightActive = 1;
  return 1;
}

function cubicEaseInOut(t: f32): f32 {
  let zero: f32 = 0.0 as f32;
  let one: f32 = 1.0 as f32;
  let half: f32 = 0.5 as f32;
  if (t <= zero) return zero;
  if (t >= one) return one;
  if (t < half) {
    return (4.0 as f32) * t * t * t;
  }
  let f: f32 = (-2.0 as f32) * t + (2.0 as f32);
  return one - (f * f * f) * half;
}

export fn syncStepCameraFlight(
  syncPtr: usize,
  dt: f32,
  outEyePtr: usize,
  outTargetPtr: usize
): i32 {
  if (syncPtr == 0) return 0;
  let st: PlantSyncState = changetype<PlantSyncState>(syncPtr);
  if (st.flightActive == 0) return 0;

  let dur: f32 = st.flightDuration > (0.0001 as f32) ? st.flightDuration : (0.75 as f32);
  let stepDt: f32 = dt > (0.0 as f32) ? dt : (0.0 as f32);
  st.flightT = st.flightT + stepDt / dur;

  let stillActive: i32 = 1;
  let u: f32 = st.flightT;
  if (u >= (1.0 as f32)) {
    u = 1.0 as f32;
    st.flightT = 1.0 as f32;
    st.flightActive = 0;
    stillActive = 0;
  }

  let e: f32 = cubicEaseInOut(u);
  let omt: f32 = (1.0 as f32) - e;

  if (outEyePtr != 0) {
    store<f32>(outEyePtr,     st.startEyeX * omt + st.endEyeX * e);
    store<f32>(outEyePtr + 4, st.startEyeY * omt + st.endEyeY * e);
    store<f32>(outEyePtr + 8, st.startEyeZ * omt + st.endEyeZ * e);
  }
  if (outTargetPtr != 0) {
    store<f32>(outTargetPtr,     st.startTargetX * omt + st.endTargetX * e);
    store<f32>(outTargetPtr + 4, st.startTargetY * omt + st.endTargetY * e);
    store<f32>(outTargetPtr + 8, st.startTargetZ * omt + st.endTargetZ * e);
  }

  return stillActive;
}
