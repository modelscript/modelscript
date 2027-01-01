// SPDX-License-Identifier: AGPL-3.0-or-later
// Portable Execution Device Descriptor & Capability Discovery (L3, zero stage0 deps).

import { stdAlloc, stdHostExec } from "../alloc/arena";

export const DEV_CPU: i32 = 0;
export const DEV_VULKAN: i32 = 1;
export const DEV_WEBGPU: i32 = 2;
export const DEV_AMDGPU: i32 = 3;
export const DEV_INTEL_XE: i32 = 4;

export const ADDR_GLOBAL: i32 = 0;
export const ADDR_SHARED: i32 = 1;
export const ADDR_UNIFORM: i32 = 2;

export struct GlobalPtr<T> {
  raw: ptr<T>;
}

export struct SharedPtr<T> {
  raw: ptr<T>;
}

export struct UniformPtr<T> {
  raw: ptr<T>;
}

export function globalPtrWrap<T>(p: ptr<T>): GlobalPtr<T> {
  let sp: usize = stdAlloc(8);
  let g: GlobalPtr<T> = sp as GlobalPtr<T>;
  g.raw = p;
  return g;
}

export function sharedPtrWrap<T>(p: ptr<T>): SharedPtr<T> {
  let sp: usize = stdAlloc(8);
  let g: SharedPtr<T> = sp as SharedPtr<T>;
  g.raw = p;
  return g;
}

export function uniformPtrWrap<T>(p: ptr<T>): UniformPtr<T> {
  let sp: usize = stdAlloc(8);
  let g: UniformPtr<T> = sp as UniformPtr<T>;
  g.raw = p;
  return g;
}

export struct DeviceInfo {
  kind: i32;
  id: i32;
  subgroupSize: i32;
  sharedMemBytes: i32;
  supportsF16: bool;
  supportsBf16: bool;
  supportsCoopMatrix: bool;
  unifiedMemory: bool;
}

export function deviceMake(
  kind: i32,
  id: i32,
  subgroupSize: i32,
  sharedMemBytes: i32,
  supportsF16: bool,
  supportsBf16: bool,
  supportsCoopMatrix: bool,
  unifiedMemory: bool
): DeviceInfo {
  let dp: usize = stdAlloc(sizeof(DeviceInfo));
  let d: DeviceInfo = dp as DeviceInfo;
  d.kind = kind;
  d.id = id;
  d.subgroupSize = subgroupSize;
  d.sharedMemBytes = sharedMemBytes;
  d.supportsF16 = supportsF16;
  d.supportsBf16 = supportsBf16;
  d.supportsCoopMatrix = supportsCoopMatrix;
  d.unifiedMemory = unifiedMemory;
  return d;
}

export function deviceCpu(): DeviceInfo {
  return deviceMake(DEV_CPU, 0, 4, 65536, true, true, false, true);
}

export function deviceBest(): DeviceInfo {
  // Default portable fallback to CPU with unified memory semantics;
  // use deviceProbeHost() for active host device discovery.
  return deviceCpu();
}

export function deviceProbeHost(): DeviceInfo {
  let outBuf: ptr<u8> = stdAlloc(64) as ptr<u8>;
  let cmd: ptr<u8> = "test -e /dev/dri/renderD128 && echo GPU || echo CPU" as ptr<u8>;
  let n: i32 = stdHostExec(cmd as usize, 51, outBuf as usize, 64);
  if (n >= 3 && outBuf[0] == 71u8 && outBuf[1] == 80u8 && outBuf[2] == 85u8) {
    return deviceMake(DEV_VULKAN, 0, 32, 32768, true, true, true, false);
  }
  return deviceCpu();
}

export function deviceSupportsF16(d: DeviceInfo): bool {
  return d.supportsF16;
}

export function deviceIsUnified(d: DeviceInfo): bool {
  return d.unifiedMemory;
}
