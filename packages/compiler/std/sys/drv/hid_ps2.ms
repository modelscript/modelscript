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

export fn hidPs2QueueBytes(): i32 {
  return HID_QUEUE_CAP * (sizeof(PresentInputEvent) as i32);
}

@no_alloc
export fn hidPs2Init(
  stPtr: usize,
  qMemPtr: usize,
  screenW: i32,
  screenH: i32
): i32 {
  if (stPtr == 0 || qMemPtr == 0 || screenW <= 0 || screenH <= 0) return KERR_INVAL;
  memZero(stPtr, sizeof(HidPs2State));
  memZero(qMemPtr, hidPs2QueueBytes());
  let st: HidPs2State = changetype<HidPs2State>(stPtr);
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
  let ev: PresentInputEvent = changetype<PresentInputEvent>(ep);
  ev.kind = kind;
  ev.x = x;
  ev.y = y;
  ev.keyOrBtn = keyOrBtn;
  ev.timestampNs = 0 as i64;
  st.tail = nxt;
  st.eventsQueued = st.eventsQueued + (1 as i64);
  return KERR_OK;
}

@no_alloc
export fn hidPs2PushPs2Scancode(stPtr: usize, scancode: i32): i32 {
  if (stPtr == 0) return KERR_INVAL;
  let st: HidPs2State = changetype<HidPs2State>(stPtr);
  let released: bool = (scancode & 0x80) != 0;
  let key: i32 = scancode & 0x7F;
  return enqueueEv(
    st,
    released ? INPUT_EV_KEY_UP : INPUT_EV_KEY_DOWN,
    st.curX,
    st.curY,
    key
  );
}

@no_alloc
export fn hidPs2PushUsbBootKbdReport(stPtr: usize, reportPtr: usize): i32 {
  if (stPtr == 0 || reportPtr == 0) return KERR_INVAL;
  let st: HidPs2State = changetype<HidPs2State>(stPtr);
  let mods: i32 = load<u8>(reportPtr) as i32;
  let keyUsage: i32 = load<u8>(reportPtr + (2 as usize)) as i32;
  if (keyUsage != 0) {
    // Map USB HID usage 0x04..0x1D (A..Z) -> evdev KEY_A (30) style or normalized code
    let normKey: i32 = keyUsage >= 4 && keyUsage <= 29 ? (30 + (keyUsage - 4)) : keyUsage;
    return enqueueEv(st, INPUT_EV_KEY_DOWN, st.curX, st.curY, normKey);
  }
  if ((mods & 0x02) != 0) {
    return enqueueEv(st, INPUT_EV_KEY_DOWN, st.curX, st.curY, 42); // KEY_LEFTSHIFT
  }
  return KERR_OK;
}

@no_alloc
export fn hidPs2PushUsbBootMouseReport(stPtr: usize, reportPtr: usize): i32 {
  if (stPtr == 0 || reportPtr == 0) return KERR_INVAL;
  let st: HidPs2State = changetype<HidPs2State>(stPtr);
  let btns: i32 = load<u8>(reportPtr) as i32;
  let dxRaw: i32 = load<u8>(reportPtr + (1 as usize)) as i32;
  let dyRaw: i32 = load<u8>(reportPtr + (2 as usize)) as i32;
  let dx: i32 = dxRaw >= 128 ? (dxRaw - 256) : dxRaw;
  let dy: i32 = dyRaw >= 128 ? (dyRaw - 256) : dyRaw;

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
      (btns & 1) != 0 ? INPUT_EV_POINTER_DOWN : INPUT_EV_POINTER_UP,
      st.curX,
      st.curY,
      272
    );
  }
  st.prevBtns = btns;
  return KERR_OK;
}

@no_alloc
export fn hidPs2PollPresentEvent(
  stPtr: usize,
  outEvPtr: usize,
  nowNs: i64
): i32 {
  if (stPtr == 0 || outEvPtr == 0) return KERR_INVAL;
  let st: HidPs2State = changetype<HidPs2State>(stPtr);
  if (st.head == st.tail) return 0;

  let srcPtr: usize = st.qPtr + ((st.head * (sizeof(PresentInputEvent) as i32)) as usize);
  let s: PresentInputEvent = changetype<PresentInputEvent>(srcPtr);
  let d: PresentInputEvent = changetype<PresentInputEvent>(outEvPtr);
  d.kind = s.kind;
  d.x = s.x;
  d.y = s.y;
  d.keyOrBtn = s.keyOrBtn;
  d.timestampNs = nowNs;
  st.head = (st.head + 1) % HID_QUEUE_CAP;
  return 1;
}
