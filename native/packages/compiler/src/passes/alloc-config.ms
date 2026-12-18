// SPDX-License-Identifier: AGPL-3.0-or-later
// Target-aware configuration for whole-program static memory management.
import { StringView } from "@modelscript/std/text/string-view";
import { getPkgTarget } from "../module/package";

export const ALLOC_FALLBACK_ARENA: i32 = 0;
export const ALLOC_FALLBACK_HEAP: i32 = 1;
export const ALLOC_FALLBACK_RC: i32 = 2;

class AllocConfigState {
  explainAlloc: i32;
  allocStats: i32;
  stackAllocLimitOverride: i32; // < 0 means use target default; 0 disables stack alloc
  allocFallback: i32;
  warnRedundantStackGuard: i32;
  warnPtrLaunder: i32;
  warnRcCycle: i32;
  enableAutoPlacement: i32;

  constructor() {
    this.explainAlloc = 0;
    this.allocStats = 0;
    this.stackAllocLimitOverride = -1;
    this.allocFallback = ALLOC_FALLBACK_ARENA;
    this.warnRedundantStackGuard = 0;
    this.warnPtrLaunder = 0;
    this.warnRcCycle = 0;
    this.enableAutoPlacement = 1;
  }
}

let gAllocConfig: AllocConfigState? = null;

function allocConfig(): AllocConfigState {
  let st = gAllocConfig;
  if (st != null) return st;
  let created = new AllocConfigState();
  gAllocConfig = created;
  return created;
}

export function setExplainAlloc(enabled: bool): void {
  allocConfig().explainAlloc = 1 if enabled else 0;
}

export function getExplainAlloc(): bool {
  return allocConfig().explainAlloc != 0;
}

export function setAllocStats(enabled: bool): void {
  allocConfig().allocStats = 1 if enabled else 0;
}

export function getAllocStats(): bool {
  return allocConfig().allocStats != 0;
}

export function setStackAllocLimit(bytes: i32): void {
  allocConfig().stackAllocLimitOverride = bytes;
}

// Target-configurable automatic stack cutoff (bytes) between Stack (__sp / native stack) and Scratch:
// - Embedded ARM/Thumb targets default to 256 B (protecting tiny MCU/ISR stacks).
// - Freestanding / kernel / bare-metal x86_64/ARM targets default to 512 B.
// - WASM (256 KiB shadow stack) and hosted POSIX targets (x86_64/arm64) default to 4096 B.
// - `--stack-alloc-limit=0` disables automatic stack placement completely (e.g. ISR-safe builds).
export function getStackAllocLimit(): i32 {
  let ov = allocConfig().stackAllocLimitOverride;
  if (ov >= 0) return ov;
  let t = getPkgTarget();
  if (t.len > 0) {
    if (
      t.equals(StringView.fromCString("embedded" as usize)) ||
      t.startsWith(StringView.fromCString("arm-none" as usize)) ||
      t.startsWith(StringView.fromCString("thumb" as usize))
    ) {
      return 256;
    }
    if (
      t.equals(StringView.fromCString("freestanding" as usize)) ||
      t.equals(StringView.fromCString("kernel" as usize)) ||
      t.equals(StringView.fromCString("baremetal" as usize)) ||
      t.equals(StringView.fromCString("bare-metal" as usize))
    ) {
      return 512;
    }
  }
  return 4096;
}

// Target stack alignment requirement for `BUILTIN_STACK_ALLOC` (`__stackAlloc`):
// - x86_64 / ARM64 / AArch64 / POSIX / kernel ABIs: 16-byte stack pointer alignment.
// - WASM linear shadow stack (`__sp`) & ARM Thumb / embedded MCUs: 8-byte alignment.
// All backends honor the invariant: `aligned = (size <= 0) ? align : ((size + align - 1) & -align)`,
// allocate on stack iff `aligned <= getStackAllocLimit()` and stack headroom fits, else spill to `scratchAlloc`.
export function getStackAlignment(): i32 {
  let t = getPkgTarget();
  if (t.len > 0) {
    if (
      t.startsWith(StringView.fromCString("x86_64" as usize)) ||
      t.startsWith(StringView.fromCString("arm64" as usize)) ||
      t.startsWith(StringView.fromCString("aarch64" as usize)) ||
      t.equals(StringView.fromCString("posix" as usize)) ||
      t.equals(StringView.fromCString("kernel" as usize))
    ) {
      return 16;
    }
  }
  return 8;
}

export function setWarnPtrLaunder(enabled: bool): void {
  allocConfig().warnPtrLaunder = 1 if enabled else 0;
}

export function getWarnPtrLaunder(): bool {
  return allocConfig().warnPtrLaunder != 0;
}

export function setWarnRcCycle(enabled: bool): void {
  allocConfig().warnRcCycle = 1 if enabled else 0;
}

export function getWarnRcCycle(): bool {
  return allocConfig().warnRcCycle != 0;
}

export function setAllocFallback(mode: i32): void {
  allocConfig().allocFallback = mode;
}

export function getAllocFallback(): i32 {
  return allocConfig().allocFallback;
}

export function setWarnRedundantStackGuard(enabled: bool): void {
  allocConfig().warnRedundantStackGuard = 1 if enabled else 0;
}

export function getWarnRedundantStackGuard(): bool {
  return allocConfig().warnRedundantStackGuard != 0;
}

export function setAutoPlacementEnabled(enabled: bool): void {
  allocConfig().enableAutoPlacement = 1 if enabled else 0;
}

export function getAutoPlacementEnabled(): bool {
  return allocConfig().enableAutoPlacement != 0;
}
