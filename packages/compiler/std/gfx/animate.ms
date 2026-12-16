// SPDX-License-Identifier: AGPL-3.0-or-later
// Live Hydraulic Animation Bridge: WaterNetworkSolver -> SceneIr Routes & Tank Levels.

import { stdAlloc } from "../alloc/arena";
import { ScratchPool } from "../alloc/scratch-pool";
import { clampF32, clampF64, fmax, MATH_PI } from "../math/elementary";
import {
  HeadLossFormula,
  WaterNetworkResult,
  WaterNetworkSolver,
  waterSolveGgaKernel,
} from "../sci/fluids-biochem-em";
import { SceneEntity, SceneIr, SceneRoute, sceneIrGetEntity, sceneIrGetRoute } from "./scene_ir";
import { GeomKind, IconKind } from "./view";

struct ValveBaselineEntry {
  solverPtr: usize;
  pipeIdx: i32;
  baseLengthM: f64;
  baseRoughness: f64;
}

const VALVE_CACHE_CAP: i32 = 64;
let valveCachePtr: usize = 0;
let valveCacheCount: i32 = 0;

function lookupOrRegisterValveBaseline(
  solverPtr: usize,
  pipeIdx: i32,
  curLengthM: f64,
  curRoughness: f64
): usize {
  let stride: i32 = sizeof(ValveBaselineEntry) as i32;
  if (valveCachePtr == 0) {
    valveCachePtr = stdAlloc(VALVE_CACHE_CAP * stride);
    valveCacheCount = 0;
  }
  for (let i: i32 = 0; i < valveCacheCount; i += 1) {
    let ePtr: usize = valveCachePtr + ((i * stride) as usize);
    let e: ValveBaselineEntry = changetype<ValveBaselineEntry>(ePtr);
    if (e.solverPtr == solverPtr && e.pipeIdx == pipeIdx) {
      return ePtr;
    }
  }
  if (valveCacheCount < VALVE_CACHE_CAP) {
    let ePtr: usize = valveCachePtr + ((valveCacheCount * stride) as usize);
    let e: ValveBaselineEntry = changetype<ValveBaselineEntry>(ePtr);
    e.solverPtr = solverPtr;
    e.pipeIdx = pipeIdx;
    e.baseLengthM = curLengthM;
    e.baseRoughness = curRoughness;
    valveCacheCount += 1;
    return ePtr;
  }
  return 0;
}

export fn animUpdateHydraulics(
  scPtr: usize,
  solverPtr: usize,
  poolPtr: usize,
  valvePipeIdx: i32,
  valveOpening: f64,
  dt: f32
): i32 {
  if (scPtr == 0 || solverPtr == 0 || poolPtr == 0) return -1;

  let w: ptr<WaterNetworkSolver> = solverPtr as ptr<WaterNetworkSolver>;
  let pool: ptr<ScratchPool> = poolPtr as ptr<ScratchPool>;
  let sc: SceneIr = changetype<SceneIr>(scPtr);

  if (valvePipeIdx >= 0 && valvePipeIdx < w.nPipes) {
    let openClamped: f64 = clampF64(valveOpening, 0.05, 1.0);
    let basePtr: usize = lookupOrRegisterValveBaseline(
      solverPtr,
      valvePipeIdx,
      w.lengthM[valvePipeIdx],
      w.roughness[valvePipeIdx]
    );
    let baseLen: f64 = w.lengthM[valvePipeIdx];
    let baseRough: f64 = w.roughness[valvePipeIdx];
    if (basePtr != 0) {
      let baseEntry: ValveBaselineEntry = changetype<ValveBaselineEntry>(basePtr);
      baseLen = baseEntry.baseLengthM;
      baseRough = baseEntry.baseRoughness;
    }

    let isDarcy: bool = false;
    match (w.formula) {
      HazenWilliams => { isDarcy = false; },
      DarcyWeisbach => { isDarcy = true; }
    }

    if (!isDarcy) {
      // Hazen-Williams: lower C increases friction resistance (must stay > 1.0).
      w.roughness[valvePipeIdx] = fmax(2.0, baseRough * openClamped);
      w.lengthM[valvePipeIdx] = baseLen / (openClamped * openClamped);
    } else {
      // Darcy-Weisbach: higher roughness & equivalent length model valve throttling.
      w.roughness[valvePipeIdx] = baseRough / openClamped;
      w.lengthM[valvePipeIdx] = baseLen / (openClamped * openClamped);
    }
  }

  let res: WaterNetworkResult = waterSolveGgaKernel(w, pool, 1.0e-6, 50);

  let nRoutes: i32 = w.nPipes < sc.routeCount ? w.nPipes : sc.routeCount;
  for (let p: i32 = 0; p < nRoutes; p += 1) {
    let rPtr: usize = sceneIrGetRoute(scPtr, p + 1);
    if (rPtr == 0) continue;
    let rt: SceneRoute = changetype<SceneRoute>(rPtr);
    let d: f64 = w.diameterM[p];
    if (d <= 1.0e-4) {
      d = rt.diameter > (1.0e-4 as f32) ? (rt.diameter as f64) : 0.1;
    }
    let area: f64 = 0.25 * MATH_PI * d * d;
    let qM3s: f64 = w.flowLps[p] * 1.0e-3;
    rt.flowSpeed = (qM3s / area) as f32;
  }

  if (dt > (0.0 as f32)) {
    for (let i: i32 = 1; i <= sc.entityCount; i += 1) {
      let ePtr: usize = sceneIrGetEntity(scPtr, i);
      if (ePtr == 0) continue;
      let ent: SceneEntity = changetype<SceneEntity>(ePtr);
      let isTank: bool =
        ent.iconKind == (IconKind.TankOpen as i32) ||
        ent.iconKind == (IconKind.TankClosed as i32) ||
        ent.geomKind == (GeomKind.TankRibbed as i32) ||
        ent.geomKind == (GeomKind.BasinOpen as i32);
      if (!isTank) continue;

      let netFlowM3s: f64 = 0.0;
      let hasConn: bool = false;
      for (let p: i32 = 0; p < nRoutes; p += 1) {
        let rPtr: usize = sceneIrGetRoute(scPtr, p + 1);
        if (rPtr == 0) continue;
        let rt: SceneRoute = changetype<SceneRoute>(rPtr);
        let qM3s: f64 = w.flowLps[p] * 1.0e-3;
        if (rt.toEntityId == ent.id) {
          netFlowM3s = netFlowM3s + qM3s;
          hasConn = true;
        } else if (rt.fromEntityId == ent.id) {
          netFlowM3s = netFlowM3s - qM3s;
          hasConn = true;
        }
      }
      if (hasConn) {
        let sx: f64 = ent.d3ScaleX > (0.1 as f32) ? (ent.d3ScaleX as f64) : 1.0;
        let sz: f64 = ent.d3ScaleZ > (0.1 as f32) ? (ent.d3ScaleZ as f64) : 1.0;
        let tankArea: f64 = 4.0 * sx * sz;
        let dh: f32 = ((netFlowM3s * (dt as f64)) / tankArea) as f32;
        ent.d3ScaleY = clampF32(ent.d3ScaleY + dh, 0.05 as f32, 2.0 as f32);
      }
    }
  }

  return res.converged ? 0 : 1;
}
