// SPDX-License-Identifier: AGPL-3.0-or-later
// Capability-Gated Input Hit-Testing & Focus-Isolated Event Routing.
// Zero-allocation: operates strictly on caller-provided router buffers.

import { KERR_INVAL, KERR_NOSPC, KERR_OK, memZero } from "../sys/core/types";
import {
  PresentNode,
  PresentScene,
  presentSceneBuildDrawOrder,
  presentSceneNodePtr,
  presentSceneWorldPos,
} from "./scene";

export const INPUT_EV_POINTER_MOVE: i32 = 1;
export const INPUT_EV_POINTER_DOWN: i32 = 2;
export const INPUT_EV_POINTER_UP: i32 = 3;
export const INPUT_EV_KEY_DOWN: i32 = 4;
export const INPUT_EV_KEY_UP: i32 = 5;

export struct PresentInputEvent {
  kind: i32;
  x: i32;
  y: i32;
  keyOrBtn: i32;
  timestampNs: i64;
}

export struct PresentInputRoute {
  used: i32;
  _pad0: i32;
  ownerToken: i64;
  epPtr: usize;
}

export struct PresentInputRouter {
  maxRoutes: i32;
  routeCount: i32;
  focusedNodeId: i32;
  _pad0: i32;
  focusedToken: i64;
  routesPtr: usize;
  eventsDispatched: i64;
  scratchWx: i32;
  scratchWy: i32;
}

export fn presentInputRouterRequiredBytes(maxRoutes: i32): i32 {
  if (maxRoutes <= 0) return 0;
  return maxRoutes * (sizeof(PresentInputRoute) as i32);
}

export fn presentInputRouterInitAt(
  rPtr: usize,
  memPtr: usize,
  maxRoutes: i32
): usize {
  if (rPtr == 0 || memPtr == 0 || maxRoutes <= 0) return 0;
  memZero(memPtr, presentInputRouterRequiredBytes(maxRoutes));
  let r: PresentInputRouter = changetype<PresentInputRouter>(rPtr);
  r.maxRoutes = maxRoutes;
  r.routeCount = 0;
  r.focusedNodeId = -1;
  r._pad0 = 0;
  r.focusedToken = 0 as i64;
  r.routesPtr = memPtr;
  r.eventsDispatched = 0 as i64;
  r.scratchWx = 0;
  r.scratchWy = 0;
  return rPtr;
}

export fn presentInputRegisterRoute(
  rPtr: usize,
  ownerToken: i64,
  epPtr: usize
): i32 {
  if (rPtr == 0 || epPtr == 0) return KERR_INVAL;
  let r: PresentInputRouter = changetype<PresentInputRouter>(rPtr);
  if (r.routesPtr == 0 || r.maxRoutes <= 0) return KERR_INVAL;

  for (let i: i32 = 0; i < r.routeCount; i++) {
    let rp: usize = r.routesPtr + ((i * (sizeof(PresentInputRoute) as i32)) as usize);
    let rt: PresentInputRoute = changetype<PresentInputRoute>(rp);
    if (rt.used != 0 && rt.ownerToken == ownerToken) {
      rt.epPtr = epPtr;
      return KERR_OK;
    }
  }

  if (r.routeCount >= r.maxRoutes) return KERR_NOSPC;
  let idx: i32 = r.routeCount;
  r.routeCount = idx + 1;
  let rp: usize = r.routesPtr + ((idx * (sizeof(PresentInputRoute) as i32)) as usize);
  let rt: PresentInputRoute = changetype<PresentInputRoute>(rp);
  rt.used = 1;
  rt._pad0 = 0;
  rt.ownerToken = ownerToken;
  rt.epPtr = epPtr;
  return KERR_OK;
}

function lookupRouteEp(r: PresentInputRouter, ownerToken: i64): usize {
  for (let i: i32 = 0; i < r.routeCount; i++) {
    let rp: usize = r.routesPtr + ((i * (sizeof(PresentInputRoute) as i32)) as usize);
    let rt: PresentInputRoute = changetype<PresentInputRoute>(rp);
    if (rt.used != 0 && rt.ownerToken == ownerToken) {
      return rt.epPtr;
    }
  }
  return 0 as usize;
}

export fn presentInputHitTest(
  scenePtr: usize,
  x: i32,
  y: i32,
  outLocalX: ptr<i32>,
  outLocalY: ptr<i32>
): i32 {
  if (scenePtr == 0) return -1;
  let sc: PresentScene = changetype<PresentScene>(scenePtr);
  let count: i32 = presentSceneBuildDrawOrder(scenePtr);

  for (let i: i32 = count - 1; i >= 0; i--) {
    let nid: i32 = load<i32>(sc.orderPtr + ((i * 4) as usize));
    let np: usize = presentSceneNodePtr(scenePtr, nid);
    if (np == 0) continue;
    let n: PresentNode = changetype<PresentNode>(np);
    if (presentSceneWorldPos(scenePtr, nid, &sc.scratchWx, &sc.scratchWy) != KERR_OK) continue;
    let wx: i32 = sc.scratchWx;
    let wy: i32 = sc.scratchWy;

    if (x < wx || y < wy || x >= wx + n.width || y >= wy + n.height) continue;
    if (n.clipW > 0 && n.clipH > 0) {
      if (x < n.clipX || y < n.clipY || x >= n.clipX + n.clipW || y >= n.clipY + n.clipH) {
        continue;
      }
    }
    if ((outLocalX as usize) != 0) outLocalX[0] = x - wx;
    if ((outLocalY as usize) != 0) outLocalY[0] = y - wy;
    return nid;
  }
  return -1;
}

export fn presentInputRouteEvent(
  rPtr: usize,
  scenePtr: usize,
  evPtr: usize,
  outNodeId: ptr<i32>,
  outToken: ptr<i64>,
  outLocalX: ptr<i32>,
  outLocalY: ptr<i32>
): usize {
  if (rPtr == 0 || scenePtr == 0 || evPtr == 0) return 0 as usize;
  let r: PresentInputRouter = changetype<PresentInputRouter>(rPtr);
  let ev: PresentInputEvent = changetype<PresentInputEvent>(evPtr);

  if (ev.kind == INPUT_EV_KEY_DOWN || ev.kind == INPUT_EV_KEY_UP) {
    if (r.focusedNodeId < 0) return 0 as usize;
    let epPtr: usize = lookupRouteEp(r, r.focusedToken);
    if (epPtr == 0) return 0 as usize;
    if ((outNodeId as usize) != 0) outNodeId[0] = r.focusedNodeId;
    if ((outToken as usize) != 0) outToken[0] = r.focusedToken;
    if ((outLocalX as usize) != 0) outLocalX[0] = 0;
    if ((outLocalY as usize) != 0) outLocalY[0] = 0;
    r.eventsDispatched = r.eventsDispatched + (1 as i64);
    return epPtr;
  }

  let nid: i32 = presentInputHitTest(scenePtr, ev.x, ev.y, &r.scratchWx, &r.scratchWy);
  if (nid < 0) return 0 as usize;
  let np: usize = presentSceneNodePtr(scenePtr, nid);
  if (np == 0) return 0 as usize;
  let n: PresentNode = changetype<PresentNode>(np);

  if (ev.kind == INPUT_EV_POINTER_DOWN) {
    r.focusedNodeId = nid;
    r.focusedToken = n.ownerToken;
  }

  let epPtr: usize = lookupRouteEp(r, n.ownerToken);
  if (epPtr == 0) return 0 as usize;
  if ((outNodeId as usize) != 0) outNodeId[0] = nid;
  if ((outToken as usize) != 0) outToken[0] = n.ownerToken;
  if ((outLocalX as usize) != 0) outLocalX[0] = r.scratchWx;
  if ((outLocalY as usize) != 0) outLocalY[0] = r.scratchWy;
  r.eventsDispatched = r.eventsDispatched + (1 as i64);
  return epPtr;
}
