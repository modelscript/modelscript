// SPDX-License-Identifier: AGPL-3.0-or-later
// Physical PS/2 Keyboard & USB HID Boot Keyboard/Mouse Ring Decoder.
// Zero-allocation: normalizes PS/2 Set-1 scancodes and USB HID Boot reports into PresentInputEvent.

import { KERR_INVAL, KERR_NOSPC, KERR_OK, memZero } from "../core/types";
import {
  INPUT_EV_KEY_DOWN,
  INPUT_EV_KEY_UP,
  INPUT_EV_POINTER_DOWN,
  INPUT_EV_POINTER_MOVE,
  INPUT_EV_POINTER_UP,
  PresentInputEvent,
} from "../../present/input";

export const HID_QUEUE_CAP: i32 = 16;

export struct HidPs2State {
  head: i32;
  tail: i32;
  curX: i32;
  curY: i32;
  prevBtns: i32;
  screenW: i32;
  screenH: i32;
  eventsQueued: i64;
  qPtr: usize;
}

export function hidPs2QueueBytes(): i32 {
  return HID_QUEUE_CAP * (sizeof(PresentInputEvent) as i32);
}

@no_alloc
export function hidPs2Init(
  stPtr: usize,
  qMemPtr: usize,
  screenW: i32,
  screenH: i32
): i32 {
  if (stPtr == 0 || qMemPtr == 0 || screenW <= 0 || screenH <= 0) return KERR_INVAL;
  memZero(stPtr, sizeof(HidPs2State));
  memZero(qMemPtr, hidPs2QueueBytes());
  let st: HidPs2State = (stPtr as HidPs2State);
  st.screenW = screenW;
  st.screenH = screenH;
  st.curX = screenW >> 1;
  st.curY = screenH >> 1;
  st.qPtr = qMemPtr;
  return KERR_OK;
}

@no_alloc
function enqueueEv(
  st: HidPs2State,
  kind: i32,
  x: i32,
  y: i32,
  keyOrBtn: i32
): i32 {
  let nxt: i32 = (st.tail + 1) % HID_QUEUE_CAP;
  if (nxt == st.head) return KERR_NOSPC;
  let ep: usize = st.qPtr + ((st.tail * (sizeof(PresentInputEvent) as i32)) as usize);
  let ev: PresentInputEvent = (ep as PresentInputEvent);
  ev.kind = kind;
  ev.x = x;
  ev.y = y;
  ev.keyOrBtn = keyOrBtn;
  ev.timestampNs = 0i64;
  st.tail = nxt;
  st.eventsQueued = st.eventsQueued + (1i64);
  return KERR_OK;
}

@no_alloc
export function hidPs2PushPs2Scancode(stPtr: usize, scancode: i32): i32 {
  if (stPtr == 0) return KERR_INVAL;
  let st: HidPs2State = (stPtr as HidPs2State);
  let released: bool = (scancode & 0x80) != 0;
  let key: i32 = scancode & 0x7F;
  return enqueueEv(
    st,
    INPUT_EV_KEY_UP if released else INPUT_EV_KEY_DOWN,
    st.curX,
    st.curY,
    key
  );
}

@no_alloc
export function hidPs2PushUsbBootKbdReport(stPtr: usize, reportPtr: usize): i32 {
  if (stPtr == 0 || reportPtr == 0) return KERR_INVAL;
  let st: HidPs2State = (stPtr as HidPs2State);
  let mods: i32 = load<u8>(reportPtr) as i32;
  let keyUsage: i32 = load<u8>(reportPtr + (2usize)) as i32;
  if (keyUsage != 0) {
    // Map USB HID usage 0x04..0x1D (A..Z) -> evdev KEY_A (30) style or normalized code
    let normKey: i32 = (30 + (keyUsage - 4)) if keyUsage >= 4 && keyUsage <= 29 else keyUsage;
    return enqueueEv(st, INPUT_EV_KEY_DOWN, st.curX, st.curY, normKey);
  }
  if ((mods & 0x02) != 0) {
    return enqueueEv(st, INPUT_EV_KEY_DOWN, st.curX, st.curY, 42); // KEY_LEFTSHIFT
  }
  return KERR_OK;
}

@no_alloc
export function hidPs2PushUsbBootMouseReport(stPtr: usize, reportPtr: usize): i32 {
  if (stPtr == 0 || reportPtr == 0) return KERR_INVAL;
  let st: HidPs2State = (stPtr as HidPs2State);
  let btns: i32 = load<u8>(reportPtr) as i32;
  let dxRaw: i32 = load<u8>(reportPtr + (1usize)) as i32;
  let dyRaw: i32 = load<u8>(reportPtr + (2usize)) as i32;
  let dx: i32 = (dxRaw - 256) if dxRaw >= 128 else dxRaw;
  let dy: i32 = (dyRaw - 256) if dyRaw >= 128 else dyRaw;

  st.curX = st.curX + dx;
  if (st.curX < 0) st.curX = 0;
  if (st.curX >= st.screenW) st.curX = st.screenW - 1;

  st.curY = st.curY + dy;
  if (st.curY < 0) st.curY = 0;
  if (st.curY >= st.screenH) st.curY = st.screenH - 1;

  if (dx != 0 || dy != 0) {
    enqueueEv(st, INPUT_EV_POINTER_MOVE, st.curX, st.curY, 0);
  }
  if ((btns & 1) != (st.prevBtns & 1)) {
    enqueueEv(
      st,
      INPUT_EV_POINTER_DOWN if (btns & 1) != 0 else INPUT_EV_POINTER_UP,
      st.curX,
      st.curY,
      272
    );
  }
  st.prevBtns = btns;
  return KERR_OK;
}

@no_alloc
export function hidPs2PollPresentEvent(
  stPtr: usize,
  outEvPtr: usize,
  nowNs: i64
): i32 {
  if (stPtr == 0 || outEvPtr == 0) return KERR_INVAL;
  let st: HidPs2State = (stPtr as HidPs2State);
  if (st.head == st.tail) return 0;

  let srcPtr: usize = st.qPtr + ((st.head * (sizeof(PresentInputEvent) as i32)) as usize);
  let s: PresentInputEvent = (srcPtr as PresentInputEvent);
  let d: PresentInputEvent = (outEvPtr as PresentInputEvent);
  d.kind = s.kind;
  d.x = s.x;
  d.y = s.y;
  d.keyOrBtn = s.keyOrBtn;
  d.timestampNs = nowNs;
  st.head = (st.head + 1) % HID_QUEUE_CAP;
  return 1;
}
