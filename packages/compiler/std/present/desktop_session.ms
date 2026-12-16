// SPDX-License-Identifier: AGPL-3.0-or-later
// Interactive Desktop Session Event Loop (Window Drag/Activate/Close, Keymap Typing, VSYNC Frame Step).
// Zero-allocation: operates strictly on caller-provided DesktopSession, DesktopShell, and KeymapState.

import { KERR_INVAL, KERR_OK, memZero } from "../sys/core/types";
import {
  INPUT_EV_KEY_DOWN,
  INPUT_EV_KEY_UP,
  INPUT_EV_POINTER_DOWN,
  INPUT_EV_POINTER_MOVE,
  INPUT_EV_POINTER_UP,
  PresentInputEvent,
} from "./input";
import { keymapTranslateUtf8, keymapUpdateModifier } from "./keymap";
import {
  DesktopShell,
  DesktopWindow,
  desktopDrawText,
  desktopRenderFrame,
} from "./desktop_shell";

export const DESKTOP_SESSION_MAX_TYPED: i32 = 32;

export struct DesktopSession {
  dsPtr: usize;
  keymapPtr: usize;
  activeWinIdx: i32;
  dragging: i32;
  dragOffX: i32;
  dragOffY: i32;
  typedLen: i32;
  _pad0: i32;
  eventsProcessed: i64;
  framesPresented: i64;
  // Inline 32-byte UTF-8 input buffer
  typed0: i64;
  typed1: i64;
  typed2: i64;
  typed3: i64;
}

@no_alloc
function winAtIdx(ds: DesktopShell, idx: i32): usize {
  return ds.windowsPtr + ((idx * (sizeof(DesktopWindow) as i32)) as usize);
}

@no_alloc
export fn desktopSessionInit(
  sessPtr: usize,
  dsPtr: usize,
  keymapPtr: usize
): i32 {
  if (sessPtr == 0 || dsPtr == 0) return KERR_INVAL;
  memZero(sessPtr, sizeof(DesktopSession));
  let s: DesktopSession = changetype<DesktopSession>(sessPtr);
  s.dsPtr = dsPtr;
  s.keymapPtr = keymapPtr;
  s.activeWinIdx = -1;

  let ds: DesktopShell = changetype<DesktopShell>(dsPtr);
  for (let i: i32 = 0; i < ds.winCount; i++) {
    let w: DesktopWindow = changetype<DesktopWindow>(winAtIdx(ds, i));
    if (w.used != 0 && w.active != 0) {
      s.activeWinIdx = i;
    }
  }
  return KERR_OK;
}

@no_alloc
function hitTestWindow(ds: DesktopShell, x: i32, y: i32): i32 {
  // Test active pass (pass=1) then inactive pass (pass=0) to match Z-order
  for (let pass: i32 = 1; pass >= 0; pass--) {
    for (let i: i32 = ds.winCount - 1; i >= 0; i--) {
      let w: DesktopWindow = changetype<DesktopWindow>(winAtIdx(ds, i));
      if (w.used == 0 || w.active != pass) continue;
      if (x >= w.x && y >= w.y && x < w.x + w.w && y < w.y + w.h) {
        return i;
      }
    }
  }
  return -1;
}

@no_alloc
function activateWindow(s: DesktopSession, ds: DesktopShell, targetIdx: i32): void {
  for (let i: i32 = 0; i < ds.winCount; i++) {
    let w: DesktopWindow = changetype<DesktopWindow>(winAtIdx(ds, i));
    w.active = (i == targetIdx && w.used != 0) ? 1 : 0;
  }
  s.activeWinIdx = targetIdx;
}

@no_alloc
export fn desktopSessionHandleEvent(sessPtr: usize, evPtr: usize): i32 {
  if (sessPtr == 0 || evPtr == 0) return KERR_INVAL;
  let s: DesktopSession = changetype<DesktopSession>(sessPtr);
  if (s.dsPtr == 0) return KERR_INVAL;
  let ds: DesktopShell = changetype<DesktopShell>(s.dsPtr);
  let ev: PresentInputEvent = changetype<PresentInputEvent>(evPtr);

  if (ev.kind == INPUT_EV_POINTER_MOVE) {
    ds.cursorX = ev.x;
    ds.cursorY = ev.y;
    if (s.dragging != 0 && s.activeWinIdx >= 0 && s.activeWinIdx < ds.winCount) {
      let w: DesktopWindow = changetype<DesktopWindow>(winAtIdx(ds, s.activeWinIdx));
      if (w.used != 0) {
        w.x = ev.x - s.dragOffX;
        w.y = ev.y - s.dragOffY;
      }
    }
  } else if (ev.kind == INPUT_EV_POINTER_DOWN) {
    ds.cursorX = ev.x;
    ds.cursorY = ev.y;
    let hit: i32 = hitTestWindow(ds, ev.x, ev.y);
    if (hit >= 0) {
      activateWindow(s, ds, hit);
      let w: DesktopWindow = changetype<DesktopWindow>(winAtIdx(ds, hit));
      let titleH: i32 = w.h >= 24 ? 10 : 6;
      // Close button region: top-right [win.x + win.w - 6 .. win.x + win.w - 1, win.y + 1 .. win.y + 7]
      if (
        w.w >= 12 &&
        ev.x >= w.x + w.w - 6 &&
        ev.x < w.x + w.w - 1 &&
        ev.y >= w.y + 1 &&
        ev.y < w.y + 7
      ) {
        w.used = 0;
        w.active = 0;
        s.activeWinIdx = -1;
        s.dragging = 0;
      } else if (ev.y >= w.y && ev.y < w.y + titleH + 1) {
        s.dragging = 1;
        s.dragOffX = ev.x - w.x;
        s.dragOffY = ev.y - w.y;
      }
    }
  } else if (ev.kind == INPUT_EV_POINTER_UP) {
    ds.cursorX = ev.x;
    ds.cursorY = ev.y;
    s.dragging = 0;
  } else if (ev.kind == INPUT_EV_KEY_DOWN || ev.kind == INPUT_EV_KEY_UP) {
    if (s.keymapPtr != 0) {
      let pressed: i32 = ev.kind == INPUT_EV_KEY_DOWN ? 1 : 0;
      let isMod: i32 = keymapUpdateModifier(s.keymapPtr, ev.keyOrBtn, pressed);
      if (pressed != 0 && isMod == 0 && s.typedLen < DESKTOP_SESSION_MAX_TYPED) {
        let dstPtr: usize = ((&s.typed0) as usize) + (s.typedLen as usize);
        let n: i32 = keymapTranslateUtf8(
          s.keymapPtr,
          ev.keyOrBtn,
          dstPtr,
          DESKTOP_SESSION_MAX_TYPED - s.typedLen
        );
        if (n > 0) {
          s.typedLen = s.typedLen + n;
        }
      }
    }
  }

  s.eventsProcessed = s.eventsProcessed + (1 as i64);
  return KERR_OK;
}

@no_alloc
export fn desktopSessionStepFrame(
  sessPtr: usize,
  mediaPixelsPtr: usize,
  mediaW: i32,
  mediaH: i32
): i32 {
  if (sessPtr == 0) return KERR_INVAL;
  let s: DesktopSession = changetype<DesktopSession>(sessPtr);
  if (s.dsPtr == 0) return KERR_INVAL;

  let rc: i32 = desktopRenderFrame(s.dsPtr, mediaPixelsPtr, mediaW, mediaH);
  if (rc != KERR_OK) return rc;

  let ds: DesktopShell = changetype<DesktopShell>(s.dsPtr);
  if (s.activeWinIdx >= 0 && s.activeWinIdx < ds.winCount && s.typedLen > 0) {
    let w: DesktopWindow = changetype<DesktopWindow>(winAtIdx(ds, s.activeWinIdx));
    if (w.used != 0) {
      let titleH: i32 = w.h >= 24 ? 10 : 6;
      desktopDrawText(
        s.dsPtr,
        w.x + 3,
        w.y + titleH + 3,
        (&s.typed0) as usize,
        s.typedLen,
        0xFFFFFFFF as i32
      );
    }
  }

  s.framesPresented = s.framesPresented + (1 as i64);
  return KERR_OK;
}
