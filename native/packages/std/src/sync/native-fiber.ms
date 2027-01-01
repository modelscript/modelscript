// SPDX-License-Identifier: AGPL-3.0-or-later
// Ultra-lightweight native callee-saved stack-switching fibers (`NativeFiber`).
// On x86-64 POSIX C23 builds, runs 1,000+ fibers on a single OS thread with direct
// register swap (~15 ns) and per-fiber shadow-stack slabs. Gracefully reports
// `nativeFiberSupported() == false` on unsupported targets (use `FiberScheduler`).

import { Closeable } from "@modelscript/std/core/closeable";
import { alloc } from "@modelscript/std/mem/arena";
import {
  palNativeFiberCreate,
  palNativeFiberDestroy,
  palNativeFiberResume,
  palNativeFiberSupported,
  palNativeFiberYield,
} from "@modelscript/std/sys/pal/fiber";

function msNativeFiberSupported(): i32 {
  return palNativeFiberSupported();
}

function msNativeFiberCreate(stackBytes: i32, fnIdx: i32, arg: i32): i32 {
  return palNativeFiberCreate(stackBytes, fnIdx, arg);
}

function msNativeFiberResume(id: i32): i32 {
  return palNativeFiberResume(id);
}

function msNativeFiberYield(): void {
  palNativeFiberYield();
}

function msNativeFiberDestroy(id: i32): void {
  palNativeFiberDestroy(id);
}

export function nativeFiberSupported(): bool {
  unsafe {
    return msNativeFiberSupported() != 0;
  }
}

export function nativeFiberYield(): void {
  unsafe {
    msNativeFiberYield();
  }
}

export function nativeFiberCreate(fnIdx: i32, arg: i32, stackBytes: i32 = 32768): i32 {
  unsafe {
    return msNativeFiberCreate(stackBytes, fnIdx, arg);
  }
}

export function nativeFiberResume(id: i32): i32 {
  unsafe {
    return msNativeFiberResume(id);
  }
}

export function nativeFiberDestroy(id: i32): void {
  unsafe {
    msNativeFiberDestroy(id);
  }
}

export class NativeFiber implements Closeable {
  private handle: i32;
  private finished: bool;
  private active: bool;

  constructor(handle: i32) {
    this.handle = handle;
    this.finished = handle < 0;
    this.active = handle >= 0;
  }

  static create(fnIdx: i32, arg: i32, stackBytes: i32 = 32768): NativeFiber {
    let h: i32 = -1;
    unsafe {
      h = msNativeFiberCreate(stackBytes, fnIdx, arg);
    }
    return new NativeFiber(h);
  }

  id(): i32 {
    return this.handle;
  }

  isValid(): bool {
    return this.handle >= 0;
  }

  isDone(): bool {
    return this.finished;
  }

  // Returns true if the fiber yielded and should be resumed again, false if done or invalid.
  resume(): bool {
    if (!this.active || this.finished || this.handle < 0) return false;
    let r: i32 = -1;
    unsafe {
      r = msNativeFiberResume(this.handle);
    }
    if (r == 1) return true;
    this.finished = true;
    return false;
  }

  close(): void {
    if (!this.active) return;
    this.active = false;
    if (this.handle >= 0) {
      unsafe {
        msNativeFiberDestroy(this.handle);
      }
      this.handle = -1;
    }
    this.finished = true;
  }
}

export function spawnNativeFiber(fn: (i32) => void, arg: i32, stackBytes: i32 = 32768): NativeFiber {
  let idx: i32 = 0;
  let argPtr: i32 = 0;
  unsafe {
    let raw = fn as usize;
    idx = (raw as i32*)[0];
    let argv = alloc(16) as i64*;
    argv[0] = raw as i64;
    argv[1] = arg as i64;
    argPtr = (argv as usize) as i32;
  }
  return NativeFiber.create(idx, argPtr, stackBytes);
}
