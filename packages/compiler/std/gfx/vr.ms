// SPDX-License-Identifier: AGPL-3.0-or-later
// VR / Stereo Camera Rig, Side-by-Side Eye Viewports, & VrGrab Manipulation Constraints.

import { stdAlloc, stdArenaMark, stdArenaReset } from "../alloc/arena";
import { clampF32, cosF32, MATH_PI, maxF32, minF32, sinF32 } from "../math/elementary";
import { mat4LookAt, mat4Mul, mat4New, mat4Perspective } from "./math";
import { gfxCmdSetViewport } from "./rhi";
import { VrGrab } from "./view";

export struct VrStereoRig {
  ipd: f32;
  fovYDeg: f32;
  zNear: f32;
  zFar: f32;
  eyeW: i32;
  eyeH: i32;
}

export fn vrCreateStereoRig(
  ipd: f32,
  fovYDeg: f32,
  zNear: f32,
  zFar: f32,
  eyeW: i32,
  eyeH: i32
): usize {
  let rigPtr: usize = stdAlloc(sizeof(VrStereoRig) as i32);
  if (rigPtr == 0) return 0;
  let rig: VrStereoRig = changetype<VrStereoRig>(rigPtr);
  let safeNear: f32 = zNear > (1.0e-4 as f32) ? zNear : (0.05 as f32);
  let safeFar: f32 = zFar > safeNear + (0.1 as f32) ? zFar : (safeNear + (1000.0 as f32));
  rig.ipd = ipd >= (0.0 as f32) ? ipd : (0.064 as f32);
  rig.fovYDeg = fovYDeg > (1.0 as f32) ? fovYDeg : (90.0 as f32);
  rig.zNear = safeNear;
  rig.zFar = safeFar;
  rig.eyeW = eyeW > 0 ? eyeW : 1;
  rig.eyeH = eyeH > 0 ? eyeH : 1;
  return rigPtr;
}

export fn vrComputeEyeMatrices(
  rigPtr: usize,
  headPosPtr: usize,
  headYaw: f32,
  headPitch: f32,
  eyeIdx: i32,
  outViewProjPtr: usize
): void {
  if (rigPtr == 0 || headPosPtr == 0 || outViewProjPtr == 0) return;
  let rig: VrStereoRig = changetype<VrStereoRig>(rigPtr);

  let hx: f32 = load<f32>(headPosPtr);
  let hy: f32 = load<f32>(headPosPtr + 4);
  let hz: f32 = load<f32>(headPosPtr + 8);

  let deg2rad: f64 = MATH_PI / 180.0;
  let yawRad: f32 = ((headYaw as f64) * deg2rad) as f32;
  let clampedPitch: f32 = clampF32(headPitch, -85.0 as f32, 85.0 as f32);
  let pitchRad: f32 = ((clampedPitch as f64) * deg2rad) as f32;

  let sy: f32 = sinF32(yawRad);
  let cy: f32 = cosF32(yawRad);
  let cp: f32 = cosF32(pitchRad);

  let fx: f32 = sy * cp;
  let fy: f32 = sinF32(pitchRad);
  let fz: f32 = -cy * cp;

  // Horizontal right vector in head space (forward x worldUp normalized)
  let rx: f32 = cy;
  let rz: f32 = sy;

  let eyeSign: f32 = eyeIdx == 0 ? (-0.5 as f32) : (0.5 as f32);
  let offset: f32 = rig.ipd * eyeSign;
  let ex: f32 = hx + rx * offset;
  let ey: f32 = hy;
  let ez: f32 = hz + rz * offset;

  let aspect: f32 = (rig.eyeW as f32) / (rig.eyeH > 0 ? (rig.eyeH as f32) : (1.0 as f32));
  let fovYRad: f32 = ((rig.fovYDeg as f64) * deg2rad) as f32;

  let mark: usize = stdArenaMark();
  let tmpProj: usize = mat4New();
  let tmpView: usize = mat4New();

  mat4Perspective(tmpProj, fovYRad, aspect, rig.zNear, rig.zFar);
  mat4LookAt(
    tmpView,
    ex,
    ey,
    ez,
    ex + fx,
    ey + fy,
    ez + fz,
    0.0 as f32,
    1.0 as f32,
    0.0 as f32
  );
  mat4Mul(outViewProjPtr, tmpProj, tmpView);
  stdArenaReset(mark);
}

export fn vrApplyViewportForEye(encPtr: usize, rigPtr: usize, eyeIdx: i32): void {
  if (encPtr == 0 || rigPtr == 0) return;
  let rig: VrStereoRig = changetype<VrStereoRig>(rigPtr);
  let vx: i32 = eyeIdx == 0 ? 0 : rig.eyeW;
  gfxCmdSetViewport(encPtr, vx, 0, rig.eyeW, rig.eyeH);
}

export fn vrSolveGrabConstraint(
  grabKind: i32,
  minVal: f32,
  maxVal: f32,
  curVal: f32,
  delta: f32
): f32 {
  if (grabKind == (VrGrab.None as i32)) return curVal;
  if (
    grabKind == (VrGrab.Free3D as i32) ||
    grabKind == (VrGrab.PlaneXZ as i32) ||
    grabKind == (VrGrab.HingeX as i32) ||
    grabKind == (VrGrab.HingeY as i32) ||
    grabKind == (VrGrab.HingeZ as i32) ||
    grabKind == (VrGrab.Slider as i32)
  ) {
    let lo: f32 = minF32(minVal, maxVal);
    let hi: f32 = maxF32(minVal, maxVal);
    return clampF32(curVal + delta, lo, hi);
  }
  return curVal;
}
