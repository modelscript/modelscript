// SPDX-License-Identifier: AGPL-3.0-or-later
// Track F Verification: Walkthrough Controller, VR Stereo Rig & Constraints, and Hydraulic Animation.

import { stdAlloc, stdArenaInit } from "../std/alloc/arena";
import { ScratchPool, scratchPoolNew } from "../std/alloc/scratch-pool";
import { absF32 } from "../std/math/elementary";
import {
  GFX_CMD_SET_VIEWPORT,
  GfxEncoder,
  gfxCreateEncoder,
} from "../std/gfx/rhi";
import { mat4New } from "../std/gfx/math";
import { VrGrab, IconKind, GeomKind } from "../std/gfx/view";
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
  KEY_D,
  KEY_E,
  KEY_Q,
  KEY_S,
  KEY_SHIFT,
  KEY_SPACE,
  KEY_W,
  WALK_MODE_FLY,
  WALK_MODE_WALK,
  WalkController,
  walkBuildViewMatrix,
  walkCreate,
  walkStartTour,
  walkStep,
  walkStepTour,
} from "../std/gfx/walkthrough";
import {
  VrStereoRig,
  vrApplyViewportForEye,
  vrComputeEyeMatrices,
  vrCreateStereoRig,
  vrSolveGrabConstraint,
} from "../std/gfx/vr";
import { animUpdateHydraulics } from "../std/gfx/animate";
import {
  HeadLossFormula,
  PipeId,
  PipeNodeId,
  PipeNodeKind,
  WaterNetworkSolver,
  waterNetworkSolverNew,
} from "../std/sci/fluids-biochem-em";

export fn runWalkthroughTest(): i32 {
  let ctrlPtr: usize = walkCreate(0.0 as f32, 1.7 as f32, 5.0 as f32);
  if (ctrlPtr == 0) return 1;
  let ctrl: WalkController = changetype<WalkController>(ctrlPtr);
  if (ctrl.mode != WALK_MODE_WALK) return 2;
  if (absF32(ctrl.floorY) > (1.0e-5 as f32)) return 3;

  // Walk forward (KEY_W, yaw=0 -> -Z)
  let z0: f32 = ctrl.posZ;
  walkStep(ctrlPtr, 0.5 as f32, KEY_W, 0.0 as f32, 0.0 as f32);
  let dzWalk: f32 = z0 - ctrl.posZ;
  if (dzWalk < (2.0 as f32)) return 4;
  if (absF32(ctrl.posY - (1.7 as f32)) > (1.0e-4 as f32)) return 5;

  // Sprint forward (KEY_W | KEY_SHIFT) should travel faster than normal walk
  let z1: f32 = ctrl.posZ;
  walkStep(ctrlPtr, 0.5 as f32, KEY_W | KEY_SHIFT, 0.0 as f32, 0.0 as f32);
  let dzSprint: f32 = z1 - ctrl.posZ;
  if (dzSprint <= dzWalk * (2.0 as f32)) return 6;

  // Jump in Walk mode and land back at floorY + eyeHeight
  walkStep(ctrlPtr, 0.1 as f32, KEY_SPACE, 0.0 as f32, 0.0 as f32);
  if (ctrl.posY <= (1.7 as f32)) return 7;
  for (let i: i32 = 0; i < 30; i += 1) {
    walkStep(ctrlPtr, 0.1 as f32, 0, 0.0 as f32, 0.0 as f32);
  }
  if (absF32(ctrl.posY - (1.7 as f32)) > (1.0e-4 as f32)) return 8;
  if (absF32(ctrl.velY) > (1.0e-4 as f32)) return 9;

  // Pitch clamping [-85, 85] deg
  walkStep(ctrlPtr, 0.0 as f32, 0, 0.0 as f32, -5000.0 as f32);
  if (absF32(ctrl.pitch - (85.0 as f32)) > (1.0e-4 as f32)) return 10;
  walkStep(ctrlPtr, 0.0 as f32, 0, 0.0 as f32, 5000.0 as f32);
  if (absF32(ctrl.pitch + (85.0 as f32)) > (1.0e-4 as f32)) return 11;

  // Reset pitch & switch to Fly mode: E moves up, Q moves down, W+D moves forward+right
  ctrl.pitch = 0.0 as f32;
  ctrl.yaw = 0.0 as f32;
  ctrl.mode = WALK_MODE_FLY;
  let yBeforeFly: f32 = ctrl.posY;
  walkStep(ctrlPtr, 0.5 as f32, KEY_E, 0.0 as f32, 0.0 as f32);
  if (ctrl.posY <= yBeforeFly + (1.0 as f32)) return 12;
  let yAfterUp: f32 = ctrl.posY;
  walkStep(ctrlPtr, 1.0 as f32, KEY_Q, 0.0 as f32, 0.0 as f32);
  if (ctrl.posY >= yAfterUp - (2.0 as f32)) return 13;

  let xBeforeStrafe: f32 = ctrl.posX;
  let zBeforeStrafe: f32 = ctrl.posZ;
  walkStep(ctrlPtr, 0.5 as f32, KEY_W | KEY_D, 0.0 as f32, 0.0 as f32);
  if (ctrl.posX <= xBeforeStrafe || ctrl.posZ >= zBeforeStrafe) return 14;

  // Camera tour interpolation across SceneCameraStops
  let scPtr: usize = sceneIrCreate();
  if (scPtr == 0) return 15;
  sceneIrAddCameraStop(
    scPtr,
    0.0 as f32, 2.0 as f32, 10.0 as f32,
    0.0 as f32, 1.0 as f32, 0.0 as f32,
    60.0 as f32
  );
  sceneIrAddCameraStop(
    scPtr,
    10.0 as f32, 4.0 as f32, 10.0 as f32,
    5.0 as f32, 1.0 as f32, 0.0 as f32,
    60.0 as f32
  );
  sceneIrAddCameraStop(
    scPtr,
    10.0 as f32, 2.0 as f32, 0.0 as f32,
    0.0 as f32, 1.0 as f32, 0.0 as f32,
    60.0 as f32
  );

  walkStartTour(ctrlPtr, 2.0 as f32);
  let activeMid: i32 = walkStepTour(ctrlPtr, scPtr, 0.5 as f32);
  if (activeMid != 1) return 16;
  if (ctrl.posX <= (0.1 as f32) || ctrl.posX >= (9.9 as f32)) return 17;
  if (ctrl.posY <= (2.1 as f32)) return 18;

  // Finish tour
  walkStepTour(ctrlPtr, scPtr, 0.5 as f32);
  walkStepTour(ctrlPtr, scPtr, 0.5 as f32);
  let activeEnd: i32 = walkStepTour(ctrlPtr, scPtr, 0.5 as f32);
  if (activeEnd != 0) return 19;
  if (absF32(ctrl.posX - (10.0 as f32)) > (1.0e-3 as f32)) return 20;
  if (absF32(ctrl.posY - (2.0 as f32)) > (1.0e-3 as f32)) return 21;
  if (absF32(ctrl.posZ) > (1.0e-3 as f32)) return 22;

  // Build look-at view matrix and verify homogeneous bottom row [0, 0, 0, 1]
  let viewMat: usize = mat4New();
  walkBuildViewMatrix(ctrlPtr, viewMat);
  if (absF32(load<f32>(viewMat + 12)) > (1.0e-5 as f32)) return 23;
  if (absF32(load<f32>(viewMat + 28)) > (1.0e-5 as f32)) return 24;
  if (absF32(load<f32>(viewMat + 44)) > (1.0e-5 as f32)) return 25;
  if (absF32(load<f32>(viewMat + 60) - (1.0 as f32)) > (1.0e-5 as f32)) return 26;

  // Also test walking backwards (KEY_S)
  let zBeforeBack: f32 = ctrl.posZ;
  ctrl.mode = WALK_MODE_WALK;
  ctrl.yaw = 0.0 as f32;
  ctrl.pitch = 0.0 as f32;
  ctrl.floorY = ctrl.posY - ctrl.eyeHeight;
  walkStep(ctrlPtr, 0.5 as f32, KEY_S, 0.0 as f32, 0.0 as f32);
  if (ctrl.posZ <= zBeforeBack) return 27;

  return 0;
}

export fn runVrStereoTest(): i32 {
  let ipd: f32 = 0.064 as f32;
  let rigPtr: usize = vrCreateStereoRig(
    ipd,
    90.0 as f32,
    0.1 as f32,
    100.0 as f32,
    640,
    720
  );
  if (rigPtr == 0) return 101;
  let rig: VrStereoRig = changetype<VrStereoRig>(rigPtr);
  if (rig.eyeW != 640 || rig.eyeH != 720) return 102;

  let headPos: usize = stdAlloc(12);
  store<f32>(headPos, 0.0 as f32);
  store<f32>(headPos + 4, 1.7 as f32);
  store<f32>(headPos + 8, 5.0 as f32);

  let leftVp: usize = mat4New();
  let rightVp: usize = mat4New();
  vrComputeEyeMatrices(rigPtr, headPos, 0.0 as f32, 0.0 as f32, 0, leftVp);
  vrComputeEyeMatrices(rigPtr, headPos, 0.0 as f32, 0.0 as f32, 1, rightVp);

  // Translation X element in column 3 (offset 48) must differ by (proj[0] * ipd)
  let leftTx: f32 = load<f32>(leftVp + 48);
  let rightTx: f32 = load<f32>(rightVp + 48);
  // aspect = 640/720, f = 1/tan(45deg) = 1.0 => proj[0] = 720/640 = 1.125
  // leftTx - rightTx = 1.125 * 0.064 = 0.072
  let diffTx: f32 = leftTx - rightTx;
  if (absF32(diffTx - (0.072 as f32)) > (1.0e-4 as f32)) return 103;
  if (leftTx <= (0.0 as f32) || rightTx >= (0.0 as f32)) return 104;

  // Verify vrApplyViewportForEye emits left (x=0) and right (x=640) viewport cmds
  let encPtr: usize = gfxCreateEncoder(8);
  vrApplyViewportForEye(encPtr, rigPtr, 0);
  vrApplyViewportForEye(encPtr, rigPtr, 1);
  let enc: GfxEncoder = changetype<GfxEncoder>(encPtr);
  if (enc.cmdCount != 2) return 105;

  let slot0: usize = enc.cmdPtr;
  if (load<i32>(slot0) != GFX_CMD_SET_VIEWPORT) return 106;
  if (load<i32>(slot0 + 4) != 0 || load<i32>(slot0 + 8) != 0) return 107;
  if (load<i32>(slot0 + 12) != 640 || load<i32>(slot0 + 16) != 720) return 108;

  let slot1: usize = enc.cmdPtr + (24 as usize);
  if (load<i32>(slot1) != GFX_CMD_SET_VIEWPORT) return 109;
  if (load<i32>(slot1 + 4) != 640 || load<i32>(slot1 + 8) != 0) return 110;
  if (load<i32>(slot1 + 12) != 640 || load<i32>(slot1 + 16) != 720) return 111;

  // Verify vrSolveGrabConstraint across VrGrab kinds
  let vNone: f32 = vrSolveGrabConstraint(VrGrab.None as i32, 0.0 as f32, 1.0 as f32, 0.5 as f32, 10.0 as f32);
  if (absF32(vNone - (0.5 as f32)) > (1.0e-5 as f32)) return 112;

  let vHingeMax: f32 = vrSolveGrabConstraint(VrGrab.HingeY as i32, 0.0 as f32, 90.0 as f32, 45.0 as f32, 80.0 as f32);
  if (absF32(vHingeMax - (90.0 as f32)) > (1.0e-5 as f32)) return 113;

  let vHingeMin: f32 = vrSolveGrabConstraint(VrGrab.HingeX as i32, -30.0 as f32, 30.0 as f32, 0.0 as f32, -80.0 as f32);
  if (absF32(vHingeMin + (30.0 as f32)) > (1.0e-5 as f32)) return 114;

  let vSlider: f32 = vrSolveGrabConstraint(VrGrab.Slider as i32, 0.0 as f32, 1.0 as f32, 0.25 as f32, 0.4 as f32);
  if (absF32(vSlider - (0.65 as f32)) > (1.0e-5 as f32)) return 115;

  let vPlane: f32 = vrSolveGrabConstraint(VrGrab.PlaneXZ as i32, -5.0 as f32, 5.0 as f32, 4.5 as f32, 2.0 as f32);
  if (absF32(vPlane - (5.0 as f32)) > (1.0e-5 as f32)) return 116;

  let vFree: f32 = vrSolveGrabConstraint(VrGrab.Free3D as i32, -2.0 as f32, 2.0 as f32, -1.5 as f32, -2.0 as f32);
  if (absF32(vFree + (2.0 as f32)) > (1.0e-5 as f32)) return 117;

  let vHingeZ: f32 = vrSolveGrabConstraint(VrGrab.HingeZ as i32, 0.0 as f32, 180.0 as f32, 100.0 as f32, 10.0 as f32);
  if (absF32(vHingeZ - (110.0 as f32)) > (1.0e-5 as f32)) return 118;

  return 0;
}

export fn runHydraulicAnimTest(): i32 {
  let pool: ptr<ScratchPool> = scratchPoolNew(65536);
  let poolPtr: usize = pool as usize;
  if (poolPtr == 0) return 201;

  // 3-node hydraulic network: Reservoir(50m) --pipe0(valve)--> Junction --pipe1--> Reservoir(10m)
  let solver: ptr<WaterNetworkSolver> = waterNetworkSolverNew(pool, 3, 2, HeadLossFormula.HazenWilliams);
  let solverPtr: usize = solver as usize;
  if (solverPtr == 0) return 202;

  solver.setNode(0 as PipeNodeId, PipeNodeKind.Reservoir, 0.0, 0.0, 50.0);
  solver.setNode(1 as PipeNodeId, PipeNodeKind.Junction, 0.0, 0.0, 0.0);
  solver.setNode(2 as PipeNodeId, PipeNodeKind.Reservoir, 0.0, 0.0, 10.0);
  solver.setPipe(0 as PipeId, 0 as PipeNodeId, 1 as PipeNodeId, 100.0, 0.25, 130.0, 80.0);
  solver.setPipe(1 as PipeId, 1 as PipeNodeId, 2 as PipeNodeId, 100.0, 0.25, 130.0, 80.0);

  let scPtr: usize = sceneIrCreate();
  if (scPtr == 0) return 203;
  let entResId: i32 = sceneIrAddEntity(scPtr, "RES-1" as usize, 5, 1, 0);
  let entValveId: i32 = sceneIrAddEntity(scPtr, "VLV-1" as usize, 5, 1, 0);
  let entTankId: i32 = sceneIrAddEntity(scPtr, "TNK-1" as usize, 5, 1, 0);

  let entRes: SceneEntity = changetype<SceneEntity>(sceneIrGetEntity(scPtr, entResId));
  entRes.iconKind = IconKind.Generic as i32;
  let entValve: SceneEntity = changetype<SceneEntity>(sceneIrGetEntity(scPtr, entValveId));
  entValve.iconKind = IconKind.GateValve as i32;
  entValve.geomKind = GeomKind.HandwheelValve as i32;
  let entTank: SceneEntity = changetype<SceneEntity>(sceneIrGetEntity(scPtr, entTankId));
  entTank.iconKind = IconKind.TankOpen as i32;
  entTank.geomKind = GeomKind.TankRibbed as i32;
  entTank.d3ScaleY = 0.5 as f32;

  let rt0Id: i32 = sceneIrAddRoute(scPtr, entResId, entValveId, 1, 0, 0, 0.25 as f32, 0.0 as f32);
  let rt1Id: i32 = sceneIrAddRoute(scPtr, entValveId, entTankId, 1, 0, 0, 0.25 as f32, 0.0 as f32);
  let rt0: SceneRoute = changetype<SceneRoute>(sceneIrGetRoute(scPtr, rt0Id));
  let rt1: SceneRoute = changetype<SceneRoute>(sceneIrGetRoute(scPtr, rt1Id));

  // Step 1: Valve 100% open
  let rcOpen: i32 = animUpdateHydraulics(scPtr, solverPtr, poolPtr, 0, 1.0, 0.5 as f32);
  if (rcOpen != 0) return 204;
  let speedOpen: f32 = rt0.flowSpeed;
  if (speedOpen <= (0.5 as f32)) return 205;
  if (absF32(rt1.flowSpeed - speedOpen) > (1.0e-3 as f32)) return 206;
  // Tank received positive inflow -> d3ScaleY increased above 0.5
  let tankScaleAfterOpen: f32 = entTank.d3ScaleY;
  if (tankScaleAfterOpen <= (0.5 as f32)) return 207;

  // Step 2: Valve throttled to 20%
  let rcMid: i32 = animUpdateHydraulics(scPtr, solverPtr, poolPtr, 0, 0.2, 0.1 as f32);
  if (rcMid != 0) return 208;
  let speedMid: f32 = rt0.flowSpeed;
  if (speedMid <= (0.0 as f32) || speedMid >= speedOpen * (0.5 as f32)) return 209;

  // Step 3: Valve nearly closed (clamped at 0.05 even if 0.0 passed)
  let rcClosed: i32 = animUpdateHydraulics(scPtr, solverPtr, poolPtr, 0, 0.0, 0.1 as f32);
  if (rcClosed != 0) return 210;
  let speedClosed: f32 = rt0.flowSpeed;
  if (speedClosed <= (0.0 as f32) || speedClosed >= speedMid) return 211;

  // Step 4: Re-open valve to 1.0 -> flowSpeed recovers to speedOpen (no cumulative drift)
  let rcReopen: i32 = animUpdateHydraulics(scPtr, solverPtr, poolPtr, 0, 1.0, 0.0 as f32);
  if (rcReopen != 0) return 212;
  if (absF32(rt0.flowSpeed - speedOpen) > (1.0e-2 as f32)) return 213;

  return 0;
}

export fn runAllTests(): i32 {
  stdArenaInit(64);
  let r1: i32 = runWalkthroughTest();
  if (r1 != 0) return r1;
  let r2: i32 = runVrStereoTest();
  if (r2 != 0) return r2;
  let r3: i32 = runHydraulicAnimTest();
  if (r3 != 0) return r3;
  return 0;
}
