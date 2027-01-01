// SPDX-License-Identifier: AGPL-3.0-or-later
// Target-aware configuration for whole-program static memory management.
import { String } from "@modelscript/std/text/string";
import { getPkgTarget } from "../module/package";

export const ALLOC_FALLBACK_ARENA: i32 = 0;
export const ALLOC_FALLBACK_HEAP: i32 = 1;
export const ALLOC_FALLBACK_RC: i32 = 2;
// Reserved: ALLOC_TIER_REGION = 11 (for Wave 2B scoped @region arena inference).

export const MEMORY_MODE_AUTO: i32 = 0;
export const MEMORY_MODE_GC: i32 = 1;
export const MEMORY_MODE_STATIC: i32 = 2;
export const MEMORY_MODE_RC: i32 = 3;

// Rung 5 vs. Rung 6 automatic backend selection results (`selectRung5Or6Backend`).
export const RUNG56_NONE: i32 = 0;   // 0 Rung 5/6 spills -> link neither ORC nor GC runtime
export const RUNG56_ORC: i32 = 1;    // Rung 5: ORC (atomic RC + cycle collector)
export const RUNG56_GC: i32 = 2;     // Rung 6: native tracing GC (Immix / nursery)
export const RUNG56_WASMGC: i32 = 3; // Rung 6: WasmGC for web targets
export const RUNG56_ERROR: i32 = -1; // Forbidden unbounded spill on restricted target

class AllocConfigState {
  explainAlloc: i32;
  allocStats: i32;
  stackAllocLimitOverride: i32; // < 0 means use target default; 0 disables stack alloc
  allocFallback: i32;
  memoryMode: i32;
  selectedRung56Backend: i32;
  forceRung6Test: i32;
  warnRedundantStackGuard: i32;
  warnPtrLaunder: i32;
  warnRcCycle: i32;
  enableAutoPlacement: i32;
  checkThreads: i32;
  regionInfer: i32;
  rcReuse: i32;
  rcCycleCollect: i32;
  wasmGcNative: i32;
  nativeGcTarget: i32;
  simdBroadcast: i32;

  constructor() {
    this.explainAlloc = 0;
    this.allocStats = 0;
    this.stackAllocLimitOverride = -1;
    this.allocFallback = ALLOC_FALLBACK_ARENA;
    this.memoryMode = MEMORY_MODE_AUTO;
    this.selectedRung56Backend = RUNG56_NONE;
    this.forceRung6Test = 0;
    this.warnRedundantStackGuard = 0;
    this.warnPtrLaunder = 0;
    this.warnRcCycle = 0;
    this.enableAutoPlacement = 1;
    this.checkThreads = 0;
    this.regionInfer = 1;
    this.rcReuse = 1;
    this.rcCycleCollect = 0;
    this.wasmGcNative = 0;
    this.nativeGcTarget = 0;
    this.simdBroadcast = 1;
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
      t.equals(String.fromCString("embedded" as usize)) ||
      t.startsWith(String.fromCString("arm-none" as usize)) ||
      t.startsWith(String.fromCString("thumb" as usize))
    ) {
      return 256;
    }
    if (
      t.equals(String.fromCString("freestanding" as usize)) ||
      t.equals(String.fromCString("kernel" as usize)) ||
      t.equals(String.fromCString("baremetal" as usize)) ||
      t.equals(String.fromCString("bare-metal" as usize))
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
      t.startsWith(String.fromCString("x86_64" as usize)) ||
      t.startsWith(String.fromCString("arm64" as usize)) ||
      t.startsWith(String.fromCString("aarch64" as usize)) ||
      t.equals(String.fromCString("posix" as usize)) ||
      t.equals(String.fromCString("kernel" as usize))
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

export function setCheckThreads(enabled: bool): void {
  allocConfig().checkThreads = 1 if enabled else 0;
}

export function getCheckThreads(): bool {
  return allocConfig().checkThreads != 0;
}

export function setRegionInfer(enabled: bool): void {
  allocConfig().regionInfer = 1 if enabled else 0;
}

export function getRegionInfer(): bool {
  return allocConfig().regionInfer != 0;
}

export function setRcReuse(enabled: bool): void {
  allocConfig().rcReuse = 1 if enabled else 0;
}

export function getRcReuse(): bool {
  return allocConfig().rcReuse != 0;
}

export function setSimdBroadcast(enabled: bool): void {
  allocConfig().simdBroadcast = 1 if enabled else 0;
}

export function getSimdBroadcast(): bool {
  return allocConfig().simdBroadcast != 0;
}

export function setMemoryMode(mode: i32): void {
  allocConfig().memoryMode = mode;
}

export function getMemoryMode(): i32 {
  return allocConfig().memoryMode;
}

export function applyMemoryModePreset(mode: i32): void {
  if (mode == MEMORY_MODE_RC) {
    setMemoryMode(MEMORY_MODE_RC);
    setAllocFallback(ALLOC_FALLBACK_RC);
    setRegionInfer(true);
    setRcReuse(true);
    setRcCycleCollect(true);
  } else if (mode == MEMORY_MODE_GC) {
    setMemoryMode(MEMORY_MODE_GC);
    setAllocFallback(ALLOC_FALLBACK_RC);
  } else if (mode == MEMORY_MODE_STATIC) {
    setMemoryMode(MEMORY_MODE_STATIC);
    setRegionInfer(true);
    setWarnRcCycle(true);
    setWarnPtrLaunder(true);
  } else {
    setMemoryMode(MEMORY_MODE_AUTO);
  }
}

export function setRcCycleCollect(enabled: bool): void {
  allocConfig().rcCycleCollect = 1 if enabled else 0;
}

export function getRcCycleCollect(): bool {
  return allocConfig().rcCycleCollect != 0;
}

export function setWasmGcNative(enabled: bool): void {
  allocConfig().wasmGcNative = 1 if enabled else 0;
}

export function getWasmGcNative(): bool {
  return allocConfig().wasmGcNative != 0;
}

export function setNativeGcTarget(enabled: bool): void {
  allocConfig().nativeGcTarget = 1 if enabled else 0;
}

export function getNativeGcTarget(): bool {
  return allocConfig().nativeGcTarget != 0;
}

export function setSelectedRung56Backend(backend: i32): void {
  allocConfig().selectedRung56Backend = backend;
}

export function getSelectedRung56Backend(): i32 {
  return allocConfig().selectedRung56Backend;
}

export function setForceRung6Test(enabled: bool): void {
  allocConfig().forceRung6Test = 1 if enabled else 0;
}

export function getForceRung6Test(): bool {
  return allocConfig().forceRung6Test != 0;
}

// Returns true for targets where unbounded Rung 5+ allocations (ORC / GC) are forbidden.
export function isNoUnboundedAllocTarget(): bool {
  let t = getPkgTarget();
  if (t.len <= 0) return false;
  return (
    t.equals(String.fromCString("kernel" as usize)) ||
    t.equals(String.fromCString("embedded" as usize)) ||
    t.equals(String.fromCString("freestanding" as usize)) ||
    t.equals(String.fromCString("baremetal" as usize)) ||
    t.equals(String.fromCString("bare-metal" as usize)) ||
    t.equals(String.fromCString("realtime" as usize)) ||
    t.startsWith(String.fromCString("arm-none" as usize)) ||
    t.startsWith(String.fromCString("thumb" as usize))
  );
}

// Returns true for browser / web WASM targets where Rung 6 maps to WasmGC.
export function isWebTarget(): bool {
  let t = getPkgTarget();
  if (t.len <= 0) return false;
  return (
    t.equals(String.fromCString("web" as usize)) ||
    t.equals(String.fromCString("browser" as usize)) ||
    t.equals(String.fromCString("wasm32-web" as usize))
  );
}
