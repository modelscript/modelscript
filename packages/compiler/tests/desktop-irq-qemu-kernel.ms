// SPDX-License-Identifier: AGPL-3.0-or-later
// Stage 312 Dual-Target (WASM + Bare-Metal QEMU Live Async Hardware IRQs + Interactive Desktop Session).
// Verifies:
// 1) Bare-metal x86-64 LAPIC Timer async IRQ -> Notification wakeup + Audio IRQ vector 0x40 -> Notification
// 2) Zero-alloc Interactive DesktopSession loop (drag, close, keymap typing -> 5x7 text render, VSYNC step)

import { host_print, stdAlloc, stdArenaInit } from "../std/alloc/arena";
import { KERR_OK } from "../std/platform/sys/core/types";
import { serialInit, serialWrite } from "../std/platform/sys/rtos/x86_mmio";
import { idtLoad, idtSetGate } from "../std/platform/sys/rtos/x86_idt";
import { lapicEnable, lapicEoi, lapicTimerInit, lapicTimerStop } from "../std/platform/sys/rtos/x86_smp";
import { picMaskAll } from "../std/platform/sys/rtos/acpi_ioapic";
import { Notification, notifInit, notifSignal, notifTryPoll } from "../std/platform/sys/micro/ipc";
import {
  INPUT_EV_KEY_DOWN,
  INPUT_EV_KEY_UP,
  INPUT_EV_POINTER_DOWN,
  INPUT_EV_POINTER_MOVE,
  INPUT_EV_POINTER_UP,
  PresentInputEvent,
} from "../std/platform/present/input";
import { KEY_A, KEY_LEFTSHIFT, KeymapState, keymapInit } from "../std/platform/present/keymap";
import {
  DesktopShell,
  DesktopWindow,
  desktopAddWindow,
  desktopInit,
  desktopWindowsRequiredBytes,
} from "../std/platform/present/desktop_shell";
import {
  DesktopSession,
  desktopSessionHandleEvent,
  desktopSessionInit,
  desktopSessionStepFrame,
} from "../std/platform/present/desktop_session";

let gVsyncNotif: usize = 0;
let gAudioNotif: usize = 0;
let gTimerIrqsPtr: usize = 0;
let gAudioIrqsPtr: usize = 0;

@interrupt(0x20)
function vsyncTimerIsr(): void {
  if (gTimerIrqsPtr != 0) {
    let cur: i32 = volatileLoad<i32>(gTimerIrqsPtr);
    volatileStore<i32>(gTimerIrqsPtr, cur + 1);
  }
  if (gVsyncNotif != 0) {
    notifSignal(0usize, gVsyncNotif, 1i64);
  }
  ioBarrier();
  lapicEoi();
}

@interrupt(0x40)
function audioIrqIsr(): void {
  if (gAudioIrqsPtr != 0) {
    let cur: i32 = volatileLoad<i32>(gAudioIrqsPtr);
    volatileStore<i32>(gAudioIrqsPtr, cur + 1);
  }
  if (gAudioNotif != 0) {
    notifSignal(0usize, gAudioNotif, 2i64);
  }
  ioBarrier();
  lapicEoi();
}

function emitLog(isBareMetal: i32, msg: ptr<u8>, len: i32): void {
  if (isBareMetal != 0) {
    serialWrite(msg as usize, len);
  } else {
    host_print(msg as usize, len);
  }
}

function failCode(isBareMetal: i32, code: i32): i32 {
  let buf: usize = stdAlloc(32);
  store<u8>(buf + 0, 70u8);
  store<u8>(buf + 1, 65u8);
  store<u8>(buf + 2, 73u8);
  store<u8>(buf + 3, 76u8);
  store<u8>(buf + 4, 32u8);
  store<u8>(buf + 5, (48 + ((code / 100) % 10)) as u8);
  store<u8>(buf + 6, (48 + ((code / 10) % 10)) as u8);
  store<u8>(buf + 7, (48 + (code % 10)) as u8);
  store<u8>(buf + 8, 10u8);
  emitLog(isBareMetal, buf as ptr<u8>, 9);
  return code;
}

function sendEv(
  sessPtr: usize,
  evPtr: usize,
  kind: i32,
  x: i32,
  y: i32,
  keyOrBtn: i32
): i32 {
  let ev: PresentInputEvent = (evPtr as PresentInputEvent);
  ev.kind = kind;
  ev.x = x;
  ev.y = y;
  ev.keyOrBtn = keyOrBtn;
  ev.timestampNs = 0i64;
  return desktopSessionHandleEvent(sessPtr, evPtr);
}

function runInteractiveDesktopTest(isBareMetal: i32): i32 {
  let w: i32 = 64;
  let h: i32 = 48;
  let stride: i32 = w * 4;
  let fb: usize = stdAlloc(stride * h);
  let dsPtr: usize = stdAlloc(sizeof(DesktopShell));
  let winMem: usize = stdAlloc(desktopWindowsRequiredBytes(4));
  if (desktopInit(dsPtr, winMem, 4, fb, w, h, stride) != KERR_OK) return failCode(isBareMetal, 1);

  if (desktopAddWindow(dsPtr, 4, 4, 24, 20, "EDIT" as usize, 4, 0xFF202028 as i32, 0, 0) != 0) {
    return failCode(isBareMetal, 2);
  }
  if (desktopAddWindow(dsPtr, 18, 8, 38, 26, "VIDEO" as usize, 5, 0xFF101820 as i32, 1, 1) != 1) {
    return failCode(isBareMetal, 3);
  }

  let ksPtr: usize = stdAlloc(sizeof(KeymapState));
  keymapInit(ksPtr, 400000000i64, 40000000i64);

  let sessPtr: usize = stdAlloc(sizeof(DesktopSession));
  if (desktopSessionInit(sessPtr, dsPtr, ksPtr) != KERR_OK) return failCode(isBareMetal, 4);
  let sess: DesktopSession = (sessPtr as DesktopSession);
  if (sess.activeWinIdx != 1) return failCode(isBareMetal, 5);

  let evPtr: usize = stdAlloc(sizeof(PresentInputEvent));
  // 1) Drag Window 1 by titlebar from (24,10) -> (30,14) => (+6, +4) -> (24,12)
  sendEv(sessPtr, evPtr, INPUT_EV_POINTER_MOVE, 24, 10, 0);
  sendEv(sessPtr, evPtr, INPUT_EV_POINTER_DOWN, 24, 10, 272);
  sendEv(sessPtr, evPtr, INPUT_EV_POINTER_MOVE, 30, 14, 0);
  sendEv(sessPtr, evPtr, INPUT_EV_POINTER_UP, 30, 14, 272);

  let win1: DesktopWindow = ((winMem + (sizeof(DesktopWindow) as usize)) as DesktopWindow);
  if (win1.x != 24 || win1.y != 12) return failCode(isBareMetal, 6);

  // 2) Type Shift + 'A' into active window
  sendEv(sessPtr, evPtr, INPUT_EV_KEY_DOWN, 0, 0, KEY_LEFTSHIFT);
  sendEv(sessPtr, evPtr, INPUT_EV_KEY_DOWN, 0, 0, KEY_A);
  sendEv(sessPtr, evPtr, INPUT_EV_KEY_UP, 0, 0, KEY_LEFTSHIFT);
  if (sess.typedLen != 1 || (load<u8>((&sess.typed0) as usize) as i32) != 65) {
    return failCode(isBareMetal, 7);
  }

  // 3) Render & present frame with live media pixels + typed overlay
  let mediaPx: usize = stdAlloc(12 * 8 * 4);
  for (let i: i32 = 0; i < 96; i++) {
    store<i32>(mediaPx + ((i * 4) as usize), 0xFF33AA55 as i32);
  }
  if (desktopSessionStepFrame(sessPtr, mediaPx, 12, 8) != KERR_OK) return failCode(isBareMetal, 8);
  if (sess.framesPresented != (1i64)) return failCode(isBareMetal, 9);

  // 4) Click close button on Window 0 at (24, 6) -> closes Window 0
  sendEv(sessPtr, evPtr, INPUT_EV_POINTER_DOWN, 24, 6, 272);
  let win0: DesktopWindow = (winMem as DesktopWindow);
  if (win0.used != 0) return failCode(isBareMetal, 10);

  emitLog(isBareMetal, "DESKTOP-SESSION-INTERACTIVE OK\n" as ptr<u8>, 31);
  return 0;
}

export function kernelMain(): i32 {
  serialInit();
  stdArenaInit(128);
  picMaskAll();

  gVsyncNotif = stdAlloc(sizeof(Notification));
  gAudioNotif = stdAlloc(sizeof(Notification));
  notifInit(gVsyncNotif);
  notifInit(gAudioNotif);
  gTimerIrqsPtr = stdAlloc(8);
  gAudioIrqsPtr = stdAlloc(8);
  volatileStore<i32>(gTimerIrqsPtr, 0);
  volatileStore<i32>(gAudioIrqsPtr, 0);

  let idtRaw: usize = stdAlloc(8192);
  let idt: usize = (idtRaw + (4095usize)) & (~(4095usize));
  let idtr: usize = stdAlloc(16);
  idtSetGate(idt, 0x20, fnAddr(vsyncTimerIsr), 0x8E as u8);
  idtSetGate(idt, 0x40, fnAddr(audioIrqIsr), 0x8E as u8);
  idtLoad(idtr, idt, 4095);

  lapicEnable();
  lapicTimerInit(0x20, 100000, 1);
  sti();

  // Wait for 3 real asynchronous hardware LAPIC timer IRQs waking gVsyncNotif
  let wakes: i32 = 0;
  for (let i: i32 = 0; i < 20000000; i++) {
    if (notifTryPoll(gVsyncNotif, 1i64) == (1i64)) {
      wakes = wakes + 1;
      if (wakes >= 3) break;
    }
    ioBarrier();
  }
  lapicTimerStop();

  let timerHits: i32 = volatileLoad<i32>(gTimerIrqsPtr);
  if (wakes < 3 || timerHits < 3) {
    cli();
    return failCode(1, 20);
  }
  serialWrite("IRQ-QEMU-LAPIC-ASYNC OK\n" as usize, 24);

  // Trigger audio IRQ vector 0x40 -> verify audioIrqIsr signals gAudioNotif
  intTrigger(0x40);
  cli();
  if (volatileLoad<i32>(gAudioIrqsPtr) < 1 || notifTryPoll(gAudioNotif, 2i64) != (2i64)) {
    return failCode(1, 21);
  }
  serialWrite("IRQ-QEMU-AUDIO-NOTIF OK\n" as usize, 24);

  let rc: i32 = runInteractiveDesktopTest(1);
  if (rc != 0) return rc;

  serialWrite("DESKTOP-IRQ-QEMU-ALL OK\n" as usize, 24);
  return 0;
}

export function main(): i32 {
  stdArenaInit(128);
  let probe: usize = stdAlloc(8);
  if (probe >= (0x00200000 as usize)) {
    return kernelMain();
  }
  let rc: i32 = runInteractiveDesktopTest(0);
  if (rc != 0) return rc;
  host_print("DESKTOP-IRQ-QEMU-ALL OK\n" as usize, 24);
  return 0;
}
