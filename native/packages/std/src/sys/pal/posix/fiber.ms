// SPDX-License-Identifier: AGPL-3.0-or-later
// POSIX PAL capability: native callee-saved stack-switching fibers (`@modelscript/std/sys/pal/fiber`).
// Bridged by `emit/c23-runtime.ms` on supported x86-64 POSIX C23 builds.

@external("env", "ms_native_fiber_supported")
declare function msNativeFiberSupported(): i32;

@external("env", "ms_native_fiber_create")
declare function msNativeFiberCreate(stackBytes: i32, fnIdx: i32, arg: i32): i32;

@external("env", "ms_native_fiber_resume")
declare function msNativeFiberResume(id: i32): i32;

@external("env", "ms_native_fiber_yield")
declare function msNativeFiberYield(): void;

@external("env", "ms_native_fiber_destroy")
declare function msNativeFiberDestroy(id: i32): void;

export function palNativeFiberSupported(): i32 {
  unsafe { return msNativeFiberSupported(); }
}

export function palNativeFiberCreate(stackBytes: i32, fnIdx: i32, arg: i32): i32 {
  unsafe { return msNativeFiberCreate(stackBytes, fnIdx, arg); }
}

export function palNativeFiberResume(id: i32): i32 {
  unsafe { return msNativeFiberResume(id); }
}

export function palNativeFiberYield(): void {
  unsafe { msNativeFiberYield(); }
}

export function palNativeFiberDestroy(id: i32): void {
  unsafe { msNativeFiberDestroy(id); }
}
