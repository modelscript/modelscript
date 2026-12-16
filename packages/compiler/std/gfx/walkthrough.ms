// SPDX-License-Identifier: AGPL-3.0-or-later
// First-Person Walkthrough & Fly Camera Controller + SceneCameraStop Tour Interpolation.

import { stdAlloc } from "../alloc/arena";
import {
  asinF64,
  atan2F64,
  clampF32,
  clampF64,
  cosF32,
  MATH_PI,
  sinF32,
  sqrtF32,
} from "../math/elementary";
import { mat4LookAt } from "./math";
import { SceneCameraStop, SceneIr, sceneIrGetCameraStop } from "./scene_ir";

export const WALK_MODE_WALK: i32 = 0;
export const WALK_MODE_FLY: i32 = 1;

export const KEY_W: i32 = 1;
export const KEY_S: i32 = 2;
export const KEY_A: i32 = 4;
export const KEY_D: i32 = 8;
export const KEY_SPACE: i32 = 16;
export const KEY_SHIFT: i32 = 32;
export const KEY_Q: i32 = 64;
export const KEY_E: i32 = 128;

export struct WalkController {
  mode: i32;
  posX: f32;
  posY: f32;
  posZ: f32;
  velY: f32;
  yaw: f32;
  pitch: f32;
  eyeHeight: f32;
  floorY: f32;
  moveSpeed: f32;
  tourActive: i32;
  tourTime: f32;
  tourDuration: f32;
}

export fn walkCreate(posX: f32, posY: f32, posZ: f32): usize {
  let ctrlPtr: usize = stdAlloc(sizeof(WalkController) as i32);
  if (ctrlPtr == 0) return 0;
  let ctrl: WalkController = changetype<WalkController>(ctrlPtr);
  let eyeH: f32 = 1.7 as f32;
  ctrl.mode = WALK_MODE_WALK;
  ctrl.posX = posX;
  ctrl.posY = posY;
  ctrl.posZ = posZ;
  ctrl.velY = 0.0 as f32;
  ctrl.yaw = 0.0 as f32;
  ctrl.pitch = 0.0 as f32;
  ctrl.eyeHeight = eyeH;
  ctrl.floorY = posY - eyeH;
  ctrl.moveSpeed = 5.0 as f32;
  ctrl.tourActive = 0;
  ctrl.tourTime = 0.0 as f32;
  ctrl.tourDuration = 4.0 as f32;
  return ctrlPtr;
}

export fn walkStartTour(ctrlPtr: usize, durationSec: f32): void {
  if (ctrlPtr == 0) return;
  let ctrl: WalkController = changetype<WalkController>(ctrlPtr);
  ctrl.tourActive = 1;
  ctrl.tourTime = 0.0 as f32;
  ctrl.tourDuration = durationSec > (0.01 as f32) ? durationSec : (4.0 as f32);
}

export fn walkStep(ctrlPtr: usize, dt: f32, keyMask: i32, mouseDx: f32, mouseDy: f32): void {
  if (ctrlPtr == 0) return;
  let ctrl: WalkController = changetype<WalkController>(ctrlPtr);

  let sens: f32 = 0.15 as f32;
  ctrl.yaw = ctrl.yaw + mouseDx * sens;
  ctrl.pitch = clampF32(ctrl.pitch - mouseDy * sens, -85.0 as f32, 85.0 as f32);

  let stepDt: f32 = dt > (0.0 as f32) ? dt : (0.0 as f32);
  if (stepDt <= (0.0 as f32)) return;

  let deg2rad: f64 = MATH_PI / 180.0;
  let yawRad: f32 = ((ctrl.yaw as f64) * deg2rad) as f32;
  let pitchRad: f32 = ((ctrl.pitch as f64) * deg2rad) as f32;

  let sy: f32 = sinF32(yawRad);
  let cy: f32 = cosF32(yawRad);
  let sp: f32 = sinF32(pitchRad);
  let cp: f32 = cosF32(pitchRad);

  // Forward & right vectors
  let fwdX: f32 = sy;
  let fwdY: f32 = 0.0 as f32;
  let fwdZ: f32 = -cy;
  if (ctrl.mode == WALK_MODE_FLY) {
    fwdX = sy * cp;
    fwdY = sp;
    fwdZ = -cy * cp;
  }

  let rightX: f32 = cy;
  let rightZ: f32 = sy;

  let moveX: f32 = 0.0 as f32;
  let moveY: f32 = 0.0 as f32;
  let moveZ: f32 = 0.0 as f32;

  if ((keyMask & KEY_W) != 0) {
    moveX = moveX + fwdX;
    moveY = moveY + fwdY;
    moveZ = moveZ + fwdZ;
  }
  if ((keyMask & KEY_S) != 0) {
    moveX = moveX - fwdX;
    moveY = moveY - fwdY;
    moveZ = moveZ - fwdZ;
  }
  if ((keyMask & KEY_D) != 0) {
    moveX = moveX + rightX;
    moveZ = moveZ + rightZ;
  }
  if ((keyMask & KEY_A) != 0) {
    moveX = moveX - rightX;
    moveZ = moveZ - rightZ;
  }

  if (ctrl.mode == WALK_MODE_FLY) {
    if ((keyMask & KEY_E) != 0) moveY = moveY + (1.0 as f32);
    if ((keyMask & KEY_Q) != 0) moveY = moveY - (1.0 as f32);
  }

  let mLen: f32 = sqrtF32(moveX * moveX + moveY * moveY + moveZ * moveZ);
  if (mLen > (1.0e-5 as f32)) {
    let invLen: f32 = (1.0 as f32) / mLen;
    let speed: f32 = ctrl.moveSpeed > (0.0 as f32) ? ctrl.moveSpeed : (5.0 as f32);
    if ((keyMask & KEY_SHIFT) != 0) {
      speed = speed * (2.5 as f32);
    }
    let dist: f32 = speed * stepDt;
    ctrl.posX = ctrl.posX + moveX * invLen * dist;
    ctrl.posY = ctrl.posY + moveY * invLen * dist;
    ctrl.posZ = ctrl.posZ + moveZ * invLen * dist;
  }

  if (ctrl.mode == WALK_MODE_WALK) {
    let minEyeY: f32 = ctrl.floorY + ctrl.eyeHeight;
    if ((keyMask & KEY_SPACE) != 0 && ctrl.posY <= minEyeY + (0.002 as f32)) {
      ctrl.velY = 5.0 as f32;
    }
    ctrl.velY = ctrl.velY - (9.81 as f32) * stepDt;
    ctrl.posY = ctrl.posY + ctrl.velY * stepDt;
    if (ctrl.posY <= minEyeY) {
      ctrl.posY = minEyeY;
      ctrl.velY = 0.0 as f32;
    }
  } else {
    ctrl.velY = 0.0 as f32;
  }
}

function setLookDirection(ctrl: WalkController, dx: f32, dy: f32, dz: f32): void {
  let len: f32 = sqrtF32(dx * dx + dy * dy + dz * dz);
  if (len <= (1.0e-6 as f32)) return;
  let inv: f64 = 1.0 / (len as f64);
  let fx: f64 = (dx as f64) * inv;
  let fy: f64 = clampF64((dy as f64) * inv, -1.0, 1.0);
  let fz: f64 = (dz as f64) * inv;
  let rad2deg: f64 = 180.0 / MATH_PI;
  let pitchDeg: f32 = (asinF64(fy) * rad2deg) as f32;
  let yawDeg: f32 = (atan2F64(fx, -fz) * rad2deg) as f32;
  ctrl.yaw = yawDeg;
  ctrl.pitch = clampF32(pitchDeg, -85.0 as f32, 85.0 as f32);
}

export fn walkStepTour(ctrlPtr: usize, scPtr: usize, dt: f32): i32 {
  if (ctrlPtr == 0 || scPtr == 0) return 0;
  let ctrl: WalkController = changetype<WalkController>(ctrlPtr);
  let sc: SceneIr = changetype<SceneIr>(scPtr);
  let nStops: i32 = sc.camStopCount;
  if (nStops <= 0) {
    ctrl.tourActive = 0;
    return 0;
  }

  if (ctrl.tourDuration <= (0.0 as f32)) {
    let segs: i32 = nStops > 1 ? (nStops - 1) : 1;
    ctrl.tourDuration = (segs as f32) * (2.0 as f32);
  }

  if (ctrl.tourActive == 0) {
    if (ctrl.tourTime <= (0.0 as f32)) {
      ctrl.tourActive = 1;
    } else {
      return 0;
    }
  }

  let stepDt: f32 = dt > (0.0 as f32) ? dt : (0.0 as f32);
  ctrl.tourTime = ctrl.tourTime + stepDt;
  let u: f32 = clampF32(ctrl.tourTime / ctrl.tourDuration, 0.0 as f32, 1.0 as f32);

  if (nStops == 1) {
    let sPtr: usize = sceneIrGetCameraStop(scPtr, 1);
    if (sPtr != 0) {
      let stop: SceneCameraStop = changetype<SceneCameraStop>(sPtr);
      ctrl.posX = stop.eyeX;
      ctrl.posY = stop.eyeY;
      ctrl.posZ = stop.eyeZ;
      setLookDirection(
        ctrl,
        stop.targetX - stop.eyeX,
        stop.targetY - stop.eyeY,
        stop.targetZ - stop.eyeZ
      );
    }
  } else {
    let nSeg: i32 = nStops - 1;
    let segPos: f32 = u * (nSeg as f32);
    let segIdx: i32 = segPos as i32;
    if (segIdx >= nSeg) segIdx = nSeg - 1;
    if (segIdx < 0) segIdx = 0;
    let localT: f32 = clampF32(segPos - (segIdx as f32), 0.0 as f32, 1.0 as f32);
    let smooth: f32 = localT * localT * ((3.0 as f32) - (2.0 as f32) * localT);

    let aPtr: usize = sceneIrGetCameraStop(scPtr, segIdx + 1);
    let bPtr: usize = sceneIrGetCameraStop(scPtr, segIdx + 2);
    if (aPtr != 0 && bPtr != 0) {
      let a: SceneCameraStop = changetype<SceneCameraStop>(aPtr);
      let b: SceneCameraStop = changetype<SceneCameraStop>(bPtr);

      let eyeX: f32 = a.eyeX + (b.eyeX - a.eyeX) * smooth;
      let eyeY: f32 = a.eyeY + (b.eyeY - a.eyeY) * smooth;
      let eyeZ: f32 = a.eyeZ + (b.eyeZ - a.eyeZ) * smooth;
      let tgtX: f32 = a.targetX + (b.targetX - a.targetX) * smooth;
      let tgtY: f32 = a.targetY + (b.targetY - a.targetY) * smooth;
      let tgtZ: f32 = a.targetZ + (b.targetZ - a.targetZ) * smooth;

      ctrl.posX = eyeX;
      ctrl.posY = eyeY;
      ctrl.posZ = eyeZ;
      setLookDirection(ctrl, tgtX - eyeX, tgtY - eyeY, tgtZ - eyeZ);
    }
  }

  if (ctrl.tourTime >= ctrl.tourDuration) {
    ctrl.tourTime = ctrl.tourDuration;
    ctrl.tourActive = 0;
  }
  return ctrl.tourActive;
}

export fn walkBuildViewMatrix(ctrlPtr: usize, outMat4Ptr: usize): void {
  if (ctrlPtr == 0 || outMat4Ptr == 0) return;
  let ctrl: WalkController = changetype<WalkController>(ctrlPtr);

  let deg2rad: f64 = MATH_PI / 180.0;
  let yawRad: f32 = ((ctrl.yaw as f64) * deg2rad) as f32;
  let pitchRad: f32 = ((ctrl.pitch as f64) * deg2rad) as f32;
  let cp: f32 = cosF32(pitchRad);
  let fx: f32 = sinF32(yawRad) * cp;
  let fy: f32 = sinF32(pitchRad);
  let fz: f32 = -cosF32(yawRad) * cp;

  mat4LookAt(
    outMat4Ptr,
    ctrl.posX,
    ctrl.posY,
    ctrl.posZ,
    ctrl.posX + fx,
    ctrl.posY + fy,
    ctrl.posZ + fz,
    0.0 as f32,
    1.0 as f32,
    0.0 as f32
  );
}
