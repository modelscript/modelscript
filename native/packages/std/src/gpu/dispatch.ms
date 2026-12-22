// SPDX-License-Identifier: AGPL-3.0-or-later
// Deterministic 3D GPU Workgroup & Subgroup CPU/WASM Dispatch Simulator.
// Supports 3D thread/workgroup/num_workgroups IDs, typed @shared workgroup memory,
// phase-stepped workgroupBarrier() synchronization, 32-bit shared atomics, and
// multi-lane subgroup ops (add/min/max/shuffle/ballot). Zero generics.
import { alloc } from "@modelscript/std/mem/arena";

// Unified GPU execution backend selection with deterministic fallback:
//   Vulkan -> Wgpu -> CpuSim
export const GPU_BACKEND_AUTO: i32 = 0;
export const GPU_BACKEND_VULKAN: i32 = 1;
export const GPU_BACKEND_WGPU: i32 = 2;
export const GPU_BACKEND_CPU_SIM: i32 = 3;

export class GpuBackendCaps {
  vulkanAvailable: bool;
  wgpuAvailable: bool;
  activeBackend: i32;
  wgpuVersion: u32;

  constructor(vulkanAvailable: bool, wgpuAvailable: bool, requested: i32, wgpuVersion: u32) {
    this.vulkanAvailable = vulkanAvailable;
    this.wgpuAvailable = wgpuAvailable;
    this.activeBackend = selectGpuBackend(requested, vulkanAvailable, wgpuAvailable);
    this.wgpuVersion = wgpuVersion;
  }
}

export function selectGpuBackend(requested: i32, vulkanReady: bool, wgpuReady: bool): i32 {
  if (requested == GPU_BACKEND_CPU_SIM) return GPU_BACKEND_CPU_SIM;
  if (requested == GPU_BACKEND_WGPU) {
    return GPU_BACKEND_WGPU if wgpuReady else GPU_BACKEND_CPU_SIM;
  }
  if (vulkanReady) return GPU_BACKEND_VULKAN;
  if (wgpuReady) return GPU_BACKEND_WGPU;
  return GPU_BACKEND_CPU_SIM;
}

export function selectGpuBackendAuto(vulkanReady: bool, wgpuReady: bool): i32 {
  return selectGpuBackend(GPU_BACKEND_AUTO, vulkanReady, wgpuReady);
}

export function gpuBackendName(backend: i32): u8* {
  if (backend == GPU_BACKEND_VULKAN) return "vulkan" as u8*;
  if (backend == GPU_BACKEND_WGPU) return "wgpu" as u8*;
  if (backend == GPU_BACKEND_CPU_SIM) return "cpu-sim" as u8*;
  return "auto" as u8*;
}

function simSafeSize(n: i32): i32 {
  return n if n > 0 else 1;
}

export class GpuSimState {
  // Dispatch grid & workgroup dimensions
  gridX: i32;
  gridY: i32;
  gridZ: i32;
  wgX: i32;
  wgY: i32;
  wgZ: i32;
  wgSize: i32;
  sgSize: i32;
  numSubgroups: i32;

  // Current invocation coordinates
  wgIdX: i32;
  wgIdY: i32;
  wgIdZ: i32;
  lidX: i32;
  lidY: i32;
  lidZ: i32;
  gidX: i32;
  gidY: i32;
  gidZ: i32;
  linearLocalId: i32;
  sgId: i32;
  sgLane: i32;
  curPhase: i32;
  barrierCount: i32;

  // Per-workgroup shared memory pool (f32 / i32 / u32)
  sharedCap: i32;
  sharedF32: f32*;
  sharedI32: i32*;
  sharedU32: u32*;

  // Per-workgroup subgroup exchange scratch (one slot per local invocation)
  sgF32: f32*;
  sgI32: i32*;
  sgPred: i32*;

  constructor(
    wgX: i32,
    wgY: i32,
    wgZ: i32,
    gridX: i32,
    gridY: i32,
    gridZ: i32,
    sgSize: i32,
    sharedCap: i32
  ) {
    let sx = simSafeSize(wgX);
    let sy = simSafeSize(wgY);
    let sz = simSafeSize(wgZ);
    let gx = simSafeSize(gridX);
    let gy = simSafeSize(gridY);
    let gz = simSafeSize(gridZ);
    let wgTotal = sx * sy * sz;
    let laneWidth = simSafeSize(sgSize);
    if (laneWidth > 32) laneWidth = 32;
    let sCap = sharedCap if sharedCap > 0 else (wgTotal if wgTotal > 256 else 256);

    this.gridX = gx;
    this.gridY = gy;
    this.gridZ = gz;
    this.wgX = sx;
    this.wgY = sy;
    this.wgZ = sz;
    this.wgSize = wgTotal;
    this.sgSize = laneWidth;
    this.numSubgroups = (wgTotal + laneWidth - 1) / laneWidth;

    this.wgIdX = 0;
    this.wgIdY = 0;
    this.wgIdZ = 0;
    this.lidX = 0;
    this.lidY = 0;
    this.lidZ = 0;
    this.gidX = 0;
    this.gidY = 0;
    this.gidZ = 0;
    this.linearLocalId = 0;
    this.sgId = 0;
    this.sgLane = 0;
    this.curPhase = 0;
    this.barrierCount = 0;

    this.sharedCap = sCap;
    unsafe {
      this.sharedF32 = alloc((sCap as usize) * (sizeof(f32) as usize)) as f32*;
      this.sharedI32 = alloc((sCap as usize) * (sizeof(i32) as usize)) as i32*;
      this.sharedU32 = alloc((sCap as usize) * (sizeof(u32) as usize)) as u32*;
      this.sgF32 = alloc((wgTotal as usize) * (sizeof(f32) as usize)) as f32*;
      this.sgI32 = alloc((wgTotal as usize) * (sizeof(i32) as usize)) as i32*;
      this.sgPred = alloc((wgTotal as usize) * (sizeof(i32) as usize)) as i32*;
    }
    this.clearShared();
  }

  clearShared(): void {
    let n = this.sharedCap;
    unsafe {
      for (let i = 0; i < n; i += 1) {
        this.sharedF32[i] = 0.0 as f32;
        this.sharedI32[i] = 0;
        this.sharedU32[i] = 0 as u32;
      }
      for (let i = 0; i < this.wgSize; i += 1) {
        this.sgF32[i] = 0.0 as f32;
        this.sgI32[i] = 0;
        this.sgPred[i] = 0;
      }
    }
  }

  // Coordinate & subgroup builtins
  localIdX(): i32 { return this.lidX; }
  localIdY(): i32 { return this.lidY; }
  localIdZ(): i32 { return this.lidZ; }
  localLinear(): i32 { return this.linearLocalId; }

  workgroupIdX(): i32 { return this.wgIdX; }
  workgroupIdY(): i32 { return this.wgIdY; }
  workgroupIdZ(): i32 { return this.wgIdZ; }

  threadIdX(): i32 { return this.gidX; }
  threadIdY(): i32 { return this.gidY; }
  threadIdZ(): i32 { return this.gidZ; }

  numWorkgroupsX(): i32 { return this.gridX; }
  numWorkgroupsY(): i32 { return this.gridY; }
  numWorkgroupsZ(): i32 { return this.gridZ; }

  subgroupSizeVal(): i32 { return this.sgSize; }
  subgroupIdVal(): i32 { return this.sgId; }
  subgroupInvocationId(): i32 { return this.sgLane; }
  phase(): i32 { return this.curPhase; }

  // Typed workgroup shared memory accessors (bounds-checked)
  sharedStoreF32(idx: i32, val: f32): void {
    if (idx < 0 || idx >= this.sharedCap) return;
    unsafe { this.sharedF32[idx] = val; }
  }

  sharedLoadF32(idx: i32): f32 {
    if (idx < 0 || idx >= this.sharedCap) return 0.0 as f32;
    unsafe { return this.sharedF32[idx]; }
  }

  sharedStoreI32(idx: i32, val: i32): void {
    if (idx < 0 || idx >= this.sharedCap) return;
    unsafe { this.sharedI32[idx] = val; }
  }

  sharedLoadI32(idx: i32): i32 {
    if (idx < 0 || idx >= this.sharedCap) return 0;
    unsafe { return this.sharedI32[idx]; }
  }

  sharedStoreU32(idx: i32, val: u32): void {
    if (idx < 0 || idx >= this.sharedCap) return;
    unsafe { this.sharedU32[idx] = val; }
  }

  sharedLoadU32(idx: i32): u32 {
    if (idx < 0 || idx >= this.sharedCap) return 0 as u32;
    unsafe { return this.sharedU32[idx]; }
  }

  // Deterministic 32-bit workgroup shared atomics
  sharedAtomicAddI32(idx: i32, delta: i32): i32 {
    if (idx < 0 || idx >= this.sharedCap) return 0;
    unsafe {
      let old = this.sharedI32[idx];
      this.sharedI32[idx] = old + delta;
      return old;
    }
  }

  sharedAtomicMinI32(idx: i32, val: i32): i32 {
    if (idx < 0 || idx >= this.sharedCap) return 0;
    unsafe {
      let old = this.sharedI32[idx];
      if (val < old) this.sharedI32[idx] = val;
      return old;
    }
  }

  sharedAtomicMaxI32(idx: i32, val: i32): i32 {
    if (idx < 0 || idx >= this.sharedCap) return 0;
    unsafe {
      let old = this.sharedI32[idx];
      if (val > old) this.sharedI32[idx] = val;
      return old;
    }
  }

  sharedAtomicExchangeI32(idx: i32, val: i32): i32 {
    if (idx < 0 || idx >= this.sharedCap) return 0;
    unsafe {
      let old = this.sharedI32[idx];
      this.sharedI32[idx] = val;
      return old;
    }
  }

  sharedAtomicCasI32(idx: i32, expected: i32, desired: i32): i32 {
    if (idx < 0 || idx >= this.sharedCap) return 0;
    unsafe {
      let old = this.sharedI32[idx];
      if (old == expected) this.sharedI32[idx] = desired;
      return old;
    }
  }

  // Subgroup lane publish & collective readback (exact across all active lanes in subgroup)
  sgPublishF32(val: f32): void {
    unsafe { this.sgF32[this.linearLocalId] = val; }
  }

  sgPublishI32(val: i32): void {
    unsafe { this.sgI32[this.linearLocalId] = val; }
  }

  sgPublishPred(pred: bool): void {
    let pv = 1 if pred else 0;
    unsafe { this.sgPred[this.linearLocalId] = pv; }
  }

  private sgBase(): i32 {
    return this.sgId * this.sgSize;
  }

  private sgEnd(): i32 {
    let e = this.sgBase() + this.sgSize;
    return e if e < this.wgSize else this.wgSize;
  }

  subgroupAddF32(): f32 {
    let s = this.sgBase();
    let e = this.sgEnd();
    let acc: f32 = 0.0 as f32;
    unsafe {
      for (let i = s; i < e; i += 1) {
        acc = acc + this.sgF32[i];
      }
    }
    return acc;
  }

  subgroupMinF32(): f32 {
    let s = this.sgBase();
    let e = this.sgEnd();
    unsafe {
      let best = this.sgF32[s];
      for (let i = s + 1; i < e; i += 1) {
        if (this.sgF32[i] < best) best = this.sgF32[i];
      }
      return best;
    }
  }

  subgroupMaxF32(): f32 {
    let s = this.sgBase();
    let e = this.sgEnd();
    unsafe {
      let best = this.sgF32[s];
      for (let i = s + 1; i < e; i += 1) {
        if (this.sgF32[i] > best) best = this.sgF32[i];
      }
      return best;
    }
  }

  subgroupAddI32(): i32 {
    let s = this.sgBase();
    let e = this.sgEnd();
    let acc = 0;
    unsafe {
      for (let i = s; i < e; i += 1) {
        acc = acc + this.sgI32[i];
      }
    }
    return acc;
  }

  subgroupShuffleF32(lane: i32): f32 {
    let s = this.sgBase();
    let e = this.sgEnd();
    let idx = s + lane;
    if (idx < s || idx >= e) return 0.0 as f32;
    unsafe { return this.sgF32[idx]; }
  }

  subgroupBallot(): i32 {
    let s = this.sgBase();
    let e = this.sgEnd();
    let mask = 0;
    unsafe {
      for (let i = s; i < e; i += 1) {
        if (this.sgPred[i] != 0) {
          let lane = i - s;
          mask = mask | (1 << lane);
        }
      }
    }
    return mask;
  }

  setWorkgroup(wgz: i32, wgy: i32, wgx: i32): void {
    this.wgIdX = wgx;
    this.wgIdY = wgy;
    this.wgIdZ = wgz;
  }

  setLocal(lz: i32, ly: i32, lx: i32): void {
    this.lidX = lx;
    this.lidY = ly;
    this.lidZ = lz;
    this.gidX = this.wgIdX * this.wgX + lx;
    this.gidY = this.wgIdY * this.wgY + ly;
    this.gidZ = this.wgIdZ * this.wgZ + lz;
    let lin = (lz * this.wgY + ly) * this.wgX + lx;
    this.linearLocalId = lin;
    this.sgId = lin / this.sgSize;
    this.sgLane = lin % this.sgSize;
  }
}

export function createGpuSimState(
  wgX: i32,
  wgY: i32,
  wgZ: i32,
  gridX: i32,
  gridY: i32,
  gridZ: i32,
  sgSize: i32,
  sharedCap: i32
): GpuSimState {
  return new GpuSimState(wgX, wgY, wgZ, gridX, gridY, gridZ, sgSize, sharedCap);
}

// Single-phase deterministic 3D dispatch across all workgroups and local invocations.
// Shared memory is cleared cleanly at the start of every workgroup.
export function dispatch3D(state: GpuSimState, fn: (s: GpuSimState) => void): void {
  for (let wgz = 0; wgz < state.gridZ; wgz += 1) {
    for (let wgy = 0; wgy < state.gridY; wgy += 1) {
      for (let wgx = 0; wgx < state.gridX; wgx += 1) {
        state.setWorkgroup(wgz, wgy, wgx);
        state.clearShared();
        state.curPhase = 0;
        for (let lz = 0; lz < state.wgZ; lz += 1) {
          for (let ly = 0; ly < state.wgY; ly += 1) {
            for (let lx = 0; lx < state.wgX; lx += 1) {
              state.setLocal(lz, ly, lx);
              fn(state);
            }
          }
        }
      }
    }
  }
}

// Multi-phase lockstep 3D dispatch modeling workgroupBarrier() synchronization.
// Every invocation in the workgroup completes `phase` before any invocation begins `phase + 1`.
// Subgroup publish values written during `phase` are visible to all subgroup ops in `phase + 1`.
export function dispatch3DPhases(
  state: GpuSimState,
  numPhases: i32,
  phaseFn: (s: GpuSimState, phase: i32) => void
): void {
  if (numPhases <= 0) return;
  for (let wgz = 0; wgz < state.gridZ; wgz += 1) {
    for (let wgy = 0; wgy < state.gridY; wgy += 1) {
      for (let wgx = 0; wgx < state.gridX; wgx += 1) {
        state.setWorkgroup(wgz, wgy, wgx);
        state.clearShared();
        for (let ph = 0; ph < numPhases; ph += 1) {
          state.curPhase = ph;
          for (let lz = 0; lz < state.wgZ; lz += 1) {
            for (let ly = 0; ly < state.wgY; ly += 1) {
              for (let lx = 0; lx < state.wgX; lx += 1) {
                state.setLocal(lz, ly, lx);
                phaseFn(state, ph);
              }
            }
          }
          if (ph + 1 < numPhases) {
            state.barrierCount += 1;
          }
        }
      }
    }
  }
}
