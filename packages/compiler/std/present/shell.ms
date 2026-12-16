// SPDX-License-Identifier: AGPL-3.0-or-later
// Desktop Shell Window Lifecycle (xdg-shell / layer-shell semantics):
// Atomic configure/ack resize, popup grabs, layer anchors, and user-intent move proofs.

import { KERR_INVAL, KERR_NOSPC, KERR_OK, KERR_PERM, memZero } from "../sys/core/types";
import { PresentNode, presentSceneNodePtr, presentSceneSetLayout } from "./scene";

export const SHELL_ROLE_TOPLEVEL: i32 = 1;
export const SHELL_ROLE_POPUP: i32 = 2;
export const SHELL_ROLE_LAYER: i32 = 3;

export const SHELL_STATE_ACTIVATED: i32 = 1;
export const SHELL_STATE_MAXIMIZED: i32 = 2;
export const SHELL_STATE_FULLSCREEN: i32 = 4;
export const SHELL_STATE_RESIZING: i32 = 8;
export const SHELL_STATE_MINIMIZED: i32 = 16;

export const SHELL_ANCHOR_TOP: i32 = 1;
export const SHELL_ANCHOR_BOTTOM: i32 = 2;
export const SHELL_ANCHOR_LEFT: i32 = 4;
export const SHELL_ANCHOR_RIGHT: i32 = 8;

export struct ShellSurface {
  used: i32;
  role: i32;
  nodeId: i32;
  surfaceId: i32;
  parentShellId: i32;
  stateFlags: i32;
  anchorMask: i32;
  exclusiveZone: i32;
  pendingSerial: i32;
  ackedSerial: i32;
  pendingW: i32;
  pendingH: i32;
  curW: i32;
  curH: i32;
  grabSerial: i32;
  _pad0: i32;
  ownerToken: i64;
}

export struct ShellManager {
  maxSurfaces: i32;
  surfaceCount: i32;
  activeShellId: i32;
  nextSerial: i32;
  grabShellId: i32;
  moveShellId: i32;
  nextZOrder: i32;
  _pad0: i32;
  surfacesPtr: usize;
  scenePtr: usize;
}

export fn shellManagerRequiredBytes(maxSurfaces: i32): i32 {
  if (maxSurfaces <= 0) return 0;
  return maxSurfaces * (sizeof(ShellSurface) as i32);
}

export fn shellSurfacePtr(mgrPtr: usize, shellId: i32): usize {
  if (mgrPtr == 0 || shellId < 0) return 0;
  let m: ShellManager = changetype<ShellManager>(mgrPtr);
  if (m.surfacesPtr == 0 || shellId >= m.surfaceCount) return 0;
  return m.surfacesPtr + ((shellId * (sizeof(ShellSurface) as i32)) as usize);
}

export fn shellManagerInitAt(
  mgrPtr: usize,
  memPtr: usize,
  maxSurfaces: i32,
  scenePtr: usize
): usize {
  if (mgrPtr == 0 || memPtr == 0 || maxSurfaces <= 0 || scenePtr == 0) return 0;
  memZero(memPtr, shellManagerRequiredBytes(maxSurfaces));
  let m: ShellManager = changetype<ShellManager>(mgrPtr);
  m.maxSurfaces = maxSurfaces;
  m.surfaceCount = 0;
  m.activeShellId = -1;
  m.nextSerial = 1;
  m.grabShellId = -1;
  m.moveShellId = -1;
  m.nextZOrder = 10;
  m._pad0 = 0;
  m.surfacesPtr = memPtr;
  m.scenePtr = scenePtr;
  return mgrPtr;
}

function allocShellSurface(
  mgrPtr: usize,
  role: i32,
  parentShellId: i32,
  nodeId: i32,
  surfaceId: i32,
  anchorMask: i32,
  exclusiveZone: i32,
  grabSerial: i32,
  ownerToken: i64
): i32 {
  if (mgrPtr == 0 || nodeId < 0 || surfaceId < 0) return KERR_INVAL;
  let m: ShellManager = changetype<ShellManager>(mgrPtr);
  if (m.surfacesPtr == 0 || m.surfaceCount >= m.maxSurfaces) return KERR_NOSPC;
  let np: usize = presentSceneNodePtr(m.scenePtr, nodeId);
  if (np == 0) return KERR_INVAL;
  let n: PresentNode = changetype<PresentNode>(np);
  if (n.ownerToken != ownerToken) return KERR_PERM;

  let sid: i32 = m.surfaceCount;
  m.surfaceCount = sid + 1;
  let sp: usize = shellSurfacePtr(mgrPtr, sid);
  let s: ShellSurface = changetype<ShellSurface>(sp);
  s.used = 1;
  s.role = role;
  s.nodeId = nodeId;
  s.surfaceId = surfaceId;
  s.parentShellId = parentShellId;
  s.stateFlags = 0;
  s.anchorMask = anchorMask;
  s.exclusiveZone = exclusiveZone;
  s.pendingSerial = 0;
  s.ackedSerial = 0;
  s.pendingW = n.width;
  s.pendingH = n.height;
  s.curW = n.width;
  s.curH = n.height;
  s.grabSerial = grabSerial;
  s._pad0 = 0;
  s.ownerToken = ownerToken;
  return sid;
}

export fn shellCreateToplevel(
  mgrPtr: usize,
  nodeId: i32,
  surfaceId: i32,
  ownerToken: i64
): i32 {
  return allocShellSurface(mgrPtr, SHELL_ROLE_TOPLEVEL, -1, nodeId, surfaceId, 0, 0, 0, ownerToken);
}

export fn shellCreatePopup(
  mgrPtr: usize,
  parentShellId: i32,
  nodeId: i32,
  surfaceId: i32,
  grabSerial: i32,
  ownerToken: i64
): i32 {
  if (shellSurfacePtr(mgrPtr, parentShellId) == 0) return KERR_INVAL;
  let sid: i32 = allocShellSurface(
    mgrPtr, SHELL_ROLE_POPUP, parentShellId, nodeId, surfaceId, 0, 0, grabSerial, ownerToken
  );
  if (sid >= 0) {
    let m: ShellManager = changetype<ShellManager>(mgrPtr);
    m.grabShellId = sid;
  }
  return sid;
}

export fn shellCreateLayer(
  mgrPtr: usize,
  nodeId: i32,
  surfaceId: i32,
  anchorMask: i32,
  exclusiveZone: i32,
  ownerToken: i64
): i32 {
  return allocShellSurface(
    mgrPtr, SHELL_ROLE_LAYER, -1, nodeId, surfaceId, anchorMask, exclusiveZone, 0, ownerToken
  );
}

export fn shellConfigure(
  mgrPtr: usize,
  shellId: i32,
  width: i32,
  height: i32,
  stateFlags: i32
): i32 {
  let sp: usize = shellSurfacePtr(mgrPtr, shellId);
  if (sp == 0 || width <= 0 || height <= 0) return KERR_INVAL;
  let m: ShellManager = changetype<ShellManager>(mgrPtr);
  let s: ShellSurface = changetype<ShellSurface>(sp);
  let serial: i32 = m.nextSerial;
  m.nextSerial = serial + 1;
  s.pendingSerial = serial;
  s.pendingW = width;
  s.pendingH = height;
  s.stateFlags = stateFlags;
  return serial;
}

export fn shellAckConfigure(
  mgrPtr: usize,
  shellId: i32,
  ownerToken: i64,
  serial: i32
): i32 {
  let sp: usize = shellSurfacePtr(mgrPtr, shellId);
  if (sp == 0 || serial <= 0) return KERR_INVAL;
  let s: ShellSurface = changetype<ShellSurface>(sp);
  if (s.ownerToken != ownerToken) return KERR_PERM;
  if (s.pendingSerial != serial) return KERR_INVAL;

  s.ackedSerial = serial;
  s.curW = s.pendingW;
  s.curH = s.pendingH;

  let m: ShellManager = changetype<ShellManager>(mgrPtr);
  let np: usize = presentSceneNodePtr(m.scenePtr, s.nodeId);
  if (np == 0) return KERR_INVAL;
  let n: PresentNode = changetype<PresentNode>(np);
  return presentSceneSetLayout(
    m.scenePtr, s.nodeId, ownerToken, n.x, n.y, s.curW, s.curH, n.zOrder, n.opacity
  );
}

export fn shellStartInteractiveMove(
  mgrPtr: usize,
  shellId: i32,
  ownerToken: i64,
  inputSerial: i32,
  validInputSerial: i32
): i32 {
  let sp: usize = shellSurfacePtr(mgrPtr, shellId);
  if (sp == 0) return KERR_INVAL;
  let s: ShellSurface = changetype<ShellSurface>(sp);
  if (s.ownerToken != ownerToken) return KERR_PERM;
  if (inputSerial <= 0 || inputSerial != validInputSerial) return KERR_PERM;
  let m: ShellManager = changetype<ShellManager>(mgrPtr);
  m.moveShellId = shellId;
  return KERR_OK;
}

export fn shellActivate(mgrPtr: usize, shellId: i32): i32 {
  let sp: usize = shellSurfacePtr(mgrPtr, shellId);
  if (sp == 0) return KERR_INVAL;
  let m: ShellManager = changetype<ShellManager>(mgrPtr);
  if (m.activeShellId >= 0 && m.activeShellId != shellId) {
    let prevPtr: usize = shellSurfacePtr(mgrPtr, m.activeShellId);
    if (prevPtr != 0) {
      let prev: ShellSurface = changetype<ShellSurface>(prevPtr);
      prev.stateFlags = prev.stateFlags & ~SHELL_STATE_ACTIVATED;
    }
  }

  let s: ShellSurface = changetype<ShellSurface>(sp);
  s.stateFlags = s.stateFlags | SHELL_STATE_ACTIVATED;
  m.activeShellId = shellId;

  let np: usize = presentSceneNodePtr(m.scenePtr, s.nodeId);
  if (np != 0) {
    let n: PresentNode = changetype<PresentNode>(np);
    let z: i32 = m.nextZOrder;
    m.nextZOrder = z + 1;
    presentSceneSetLayout(
      m.scenePtr, s.nodeId, s.ownerToken, n.x, n.y, n.width, n.height, z, n.opacity
    );
  }
  return KERR_OK;
}
