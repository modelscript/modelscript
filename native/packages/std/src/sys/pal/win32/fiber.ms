// SPDX-License-Identifier: AGPL-3.0-or-later
// Win32 PAL capability: native fibers (uses cooperative FiberScheduler fallback on Win32).

export function palNativeFiberSupported(): i32 {
  return 0;
}

export function palNativeFiberCreate(_stackBytes: i32, _fnIdx: i32, _arg: i32): i32 {
  return -38;
}

export function palNativeFiberResume(_id: i32): i32 {
  return -38;
}

export function palNativeFiberYield(): void {}

export function palNativeFiberDestroy(_id: i32): void {}
