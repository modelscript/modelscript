// SPDX-License-Identifier: AGPL-3.0-or-later
// Interactive Browser / Host Canvas + WebAudio Desktop Shell Demo.
// Drives DesktopShell + DesktopSession + KeymapState over `media` host imports (createMediaHostImports).

import { stdAlloc, stdArenaInit } from "../std/alloc/arena";
import { KERR_INVAL, KERR_OK } from "../std/platform/sys/core/types";
import {
  INPUT_EV_KEY_DOWN,
  INPUT_EV_KEY_UP,
  INPUT_EV_POINTER_DOWN,
  INPUT_EV_POINTER_MOVE,
  INPUT_EV_POINTER_UP,
  PresentInputEvent,
} from "../std/platform/present/input";
import { KeymapState, keymapInit } from "../std/platform/present/keymap";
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

@external("media", "media_present_rgba8")
export declare function media_present_rgba8(
  rgbaPtr: usize,
  width: i32,
  height: i32,
  strideBytes: i32
): i32;

@external("media", "media_audio_init")
export declare function media_audio_init(sampleRate: i32, channels: i32): i32;

@external("media", "media_audio_push_f32")
export declare function media_audio_push_f32(
  pcmPtr: usize,
  frameCount: i32,
  channels: i32
): i32;

let gFbPtr: usize = 0;
let gDsPtr: usize = 0;
let gWinMemPtr: usize = 0;
let gKsPtr: usize = 0;
let gSessPtr: usize = 0;
let gEvPtr: usize = 0;
let gMediaPxPtr: usize = 0;
let gAudioPtr: usize = 0;
let gWidth: i32 = 0;
let gHeight: i32 = 0;

export function demoInit(width: i32, height: i32): i32 {
  if (width <= 0 || height <= 0) return KERR_INVAL;
  stdArenaInit(128);
  gWidth = width;
  gHeight = height;

  gFbPtr = stdAlloc(width * height * 4);
  gDsPtr = stdAlloc(sizeof(DesktopShell));
  gWinMemPtr = stdAlloc(desktopWindowsRequiredBytes(4));
  gKsPtr = stdAlloc(sizeof(KeymapState));
  gSessPtr = stdAlloc(sizeof(DesktopSession));
  gEvPtr = stdAlloc(sizeof(PresentInputEvent));
  gMediaPxPtr = stdAlloc(16 * 12 * 4);
  gAudioPtr = stdAlloc(64 * 2 * 4);

  if (desktopInit(gDsPtr, gWinMemPtr, 4, gFbPtr, width, height, width * 4) != KERR_OK) {
    return KERR_INVAL;
  }
  desktopAddWindow(gDsPtr, 4, 4, width / 2, height / 2, "EDIT" as usize, 4, 0xFF202028 as i32, 0, 0);
  desktopAddWindow(gDsPtr, 16, 8, (width * 3) / 5, (height * 3) / 5, "VIDEO" as usize, 5, 0xFF101820 as i32, 1, 1);

  keymapInit(gKsPtr, 400000000i64, 40000000i64);
  desktopSessionInit(gSessPtr, gDsPtr, gKsPtr);
  media_audio_init(48000, 2);
  return KERR_OK;
}

export function demoPointerMove(x: i32, y: i32): i32 {
  if (gSessPtr == 0 || gEvPtr == 0) return KERR_INVAL;
  let ev: PresentInputEvent = changetype<PresentInputEvent>(gEvPtr);
  ev.kind = INPUT_EV_POINTER_MOVE;
  ev.x = x;
  ev.y = y;
  ev.keyOrBtn = 0;
  ev.timestampNs = 0i64;
  return desktopSessionHandleEvent(gSessPtr, gEvPtr);
}

export function demoPointerButton(x: i32, y: i32, down: i32): i32 {
  if (gSessPtr == 0 || gEvPtr == 0) return KERR_INVAL;
  let ev: PresentInputEvent = changetype<PresentInputEvent>(gEvPtr);
  ev.kind = INPUT_EV_POINTER_DOWN if down != 0 else INPUT_EV_POINTER_UP;
  ev.x = x;
  ev.y = y;
  ev.keyOrBtn = 272;
  ev.timestampNs = 0i64;
  return desktopSessionHandleEvent(gSessPtr, gEvPtr);
}

export function demoKey(keyCode: i32, down: i32): i32 {
  if (gSessPtr == 0 || gEvPtr == 0) return KERR_INVAL;
  let ev: PresentInputEvent = changetype<PresentInputEvent>(gEvPtr);
  ev.kind = INPUT_EV_KEY_DOWN if down != 0 else INPUT_EV_KEY_UP;
  ev.x = 0;
  ev.y = 0;
  ev.keyOrBtn = keyCode;
  ev.timestampNs = 0i64;
  return desktopSessionHandleEvent(gSessPtr, gEvPtr);
}

export function demoTick(frameNum: i32): i32 {
  if (gSessPtr == 0 || gMediaPxPtr == 0 || gAudioPtr == 0) return KERR_INVAL;

  // Generate animated 16x12 video frame for active "VIDEO" window
  for (let y: i32 = 0; y < 12; y++) {
    for (let x: i32 = 0; x < 16; x++) {
      let r: i32 = ((x * 16) + frameNum * 7) & 255;
      let g: i32 = ((y * 20) + frameNum * 5) & 255;
      let b: i32 = 160;
      let px: i32 = r | (g << 8) | (b << 16) | (-16777216);
      store<i32>(gMediaPxPtr + (((y * 16 + x) * 4) as usize), px);
    }
  }

  let rc: i32 = desktopSessionStepFrame(gSessPtr, gMediaPxPtr, 16, 12);
  if (rc != KERR_OK) return rc;

  media_present_rgba8(gFbPtr, gWidth, gHeight, gWidth * 4);

  // Fill 64-frame stereo F32 tone buffer
  for (let i: i32 = 0; i < 64; i++) {
    let v: f32 = (((i + frameNum) & 15) as f32) * (0.01f32);
    store<f32>(gAudioPtr + ((i * 8) as usize), v);
    store<f32>(gAudioPtr + ((i * 8 + 4) as usize), v);
  }
  media_audio_push_f32(gAudioPtr, 64, 2);
  return KERR_OK;
}

export function demoGetTypedLen(): i32 {
  if (gSessPtr == 0) return -1;
  return changetype<DesktopSession>(gSessPtr).typedLen;
}

export function demoGetActiveWinX(): i32 {
  if (gSessPtr == 0 || gWinMemPtr == 0) return -1;
  let idx: i32 = changetype<DesktopSession>(gSessPtr).activeWinIdx;
  if (idx < 0) return -1;
  return changetype<DesktopWindow>(gWinMemPtr + ((idx * (sizeof(DesktopWindow) as i32)) as usize)).x;
}

export function main(): i32 {
  return demoInit(160, 120);
}
