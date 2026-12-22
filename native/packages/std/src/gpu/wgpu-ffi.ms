// SPDX-License-Identifier: AGPL-3.0-or-later
// WebGPU Native (`libwgpu_native.so`) C-ABI FFI bindings for ModelScript GPU compute dispatch.
// Uses explicit `dlopen`/`dlsym` probing plus typed WebGPU C API (webgpu.h / wgpu.h) bindings.
// All raw pointer operations, casts, FFI calls, and memory loads/stores are strictly `unsafe`.
// Zero generics.

export const WGPU_LIB_PATH: u8* = "/usr/local/lib/libwgpu_native.so" as u8*;
export const WGPU_RTLD_LAZY: i32 = 1;

// Standard WebGPU C API constants (`webgpu.h`).
export const WGPU_STYPE_SHADER_SOURCE_WGSL: u32 = 0x00000002 as u32;
export const WGPU_SHADER_STAGE_COMPUTE: u64 = 0x00000004 as u64;

export const WGPU_BUFFER_USAGE_MAP_READ: u64 = 0x00000001 as u64;
export const WGPU_BUFFER_USAGE_COPY_SRC: u64 = 0x00000004 as u64;
export const WGPU_BUFFER_USAGE_COPY_DST: u64 = 0x00000008 as u64;
export const WGPU_BUFFER_USAGE_UNIFORM: u64 = 0x00000040 as u64;
export const WGPU_BUFFER_USAGE_STORAGE: u64 = 0x00000080 as u64;

export const WGPU_BUFFER_BINDING_TYPE_UNIFORM: u32 = 2 as u32;
export const WGPU_BUFFER_BINDING_TYPE_STORAGE: u32 = 3 as u32;
export const WGPU_BUFFER_BINDING_TYPE_READ_ONLY_STORAGE: u32 = 4 as u32;

export const WGPU_MAP_MODE_READ: u64 = 0x00000001 as u64;
export const WGPU_WAIT_STATUS_SUCCESS: u32 = 1 as u32;
export const WGPU_REQUEST_ADAPTER_STATUS_SUCCESS: u32 = 1 as u32;
export const WGPU_REQUEST_DEVICE_STATUS_SUCCESS: u32 = 1 as u32;
export const WGPU_MAP_ASYNC_STATUS_SUCCESS: u32 = 1 as u32;

// Dynamic loader imports (`libdl`).
@external("dl", "dlopen")
@alloc(NoRetain)
declare function wgDlopenRaw(path: usize, flags: i32): usize;

@external("dl", "dlsym")
@alloc(NoRetain)
declare function wgDlsymRaw(handle: usize, symbol: usize): usize;

@external("dl", "dlclose")
@alloc(NoRetain)
declare function wgDlcloseRaw(handle: usize): i32;

// `libwgpu_native.so` C API imports.
@external("wgpu", "wgpuGetVersion")
@alloc(NoRetain)
declare function wgpuGetVersionRaw(): u32;

@external("wgpu", "wgpuCreateInstance")
@alloc(NoRetain)
declare function wgpuCreateInstanceRaw(desc: usize): usize;

@external("wgpu", "wgpuInstanceRelease")
@alloc(NoRetain)
declare function wgpuInstanceReleaseRaw(instance: usize): void;

@external("wgpu", "wgpuInstanceProcessEvents")
@alloc(NoRetain)
declare function wgpuInstanceProcessEventsRaw(instance: usize): void;

@external("wgpu", "wgpuInstanceWaitAny")
@alloc(NoRetain)
declare function wgpuInstanceWaitAnyRaw(instance: usize, futureCount: usize, futures: usize, timeoutNs: u64): u32;

@external("wgpu", "wgpuAdapterRelease")
@alloc(NoRetain)
declare function wgpuAdapterReleaseRaw(adapter: usize): void;

@external("wgpu", "wgpuDeviceGetQueue")
@alloc(NoRetain)
declare function wgpuDeviceGetQueueRaw(device: usize): usize;

@external("wgpu", "wgpuDeviceCreateBuffer")
@alloc(NoRetain)
declare function wgpuDeviceCreateBufferRaw(device: usize, desc: usize): usize;

@external("wgpu", "wgpuDeviceCreateShaderModule")
@alloc(NoRetain)
declare function wgpuDeviceCreateShaderModuleRaw(device: usize, desc: usize): usize;

@external("wgpu", "wgpuDeviceCreateBindGroupLayout")
@alloc(NoRetain)
declare function wgpuDeviceCreateBindGroupLayoutRaw(device: usize, desc: usize): usize;

@external("wgpu", "wgpuDeviceCreatePipelineLayout")
@alloc(NoRetain)
declare function wgpuDeviceCreatePipelineLayoutRaw(device: usize, desc: usize): usize;

@external("wgpu", "wgpuDeviceCreateComputePipeline")
@alloc(NoRetain)
declare function wgpuDeviceCreateComputePipelineRaw(device: usize, desc: usize): usize;

@external("wgpu", "wgpuDeviceCreateBindGroup")
@alloc(NoRetain)
declare function wgpuDeviceCreateBindGroupRaw(device: usize, desc: usize): usize;

@external("wgpu", "wgpuDeviceCreateCommandEncoder")
@alloc(NoRetain)
declare function wgpuDeviceCreateCommandEncoderRaw(device: usize, desc: usize): usize;

@external("wgpu", "wgpuDevicePoll")
@alloc(NoRetain)
declare function wgpuDevicePollRaw(device: usize, wait: u32, submissionIndex: usize): u32;

@external("wgpu", "wgpuDeviceRelease")
@alloc(NoRetain)
declare function wgpuDeviceReleaseRaw(device: usize): void;

@external("wgpu", "wgpuQueueWriteBuffer")
@alloc(NoRetain)
declare function wgpuQueueWriteBufferRaw(queue: usize, buffer: usize, offset: u64, data: usize, size: usize): void;

@external("wgpu", "wgpuQueueSubmit")
@alloc(NoRetain)
declare function wgpuQueueSubmitRaw(queue: usize, count: usize, commands: usize): void;

@external("wgpu", "wgpuQueueRelease")
@alloc(NoRetain)
declare function wgpuQueueReleaseRaw(queue: usize): void;

@external("wgpu", "wgpuCommandEncoderBeginComputePass")
@alloc(NoRetain)
declare function wgpuCommandEncoderBeginComputePassRaw(encoder: usize, desc: usize): usize;

@external("wgpu", "wgpuComputePassEncoderSetPipeline")
@alloc(NoRetain)
declare function wgpuComputePassEncoderSetPipelineRaw(pass: usize, pipeline: usize): void;

@external("wgpu", "wgpuComputePassEncoderSetBindGroup")
@alloc(NoRetain)
declare function wgpuComputePassEncoderSetBindGroupRaw(pass: usize, groupIdx: u32, group: usize, dynCount: usize, dynOffsets: usize): void;

@external("wgpu", "wgpuComputePassEncoderDispatchWorkgroups")
@alloc(NoRetain)
declare function wgpuComputePassEncoderDispatchWorkgroupsRaw(pass: usize, x: u32, y: u32, z: u32): void;

@external("wgpu", "wgpuComputePassEncoderEnd")
@alloc(NoRetain)
declare function wgpuComputePassEncoderEndRaw(pass: usize): void;

@external("wgpu", "wgpuCommandEncoderCopyBufferToBuffer")
@alloc(NoRetain)
declare function wgpuCommandEncoderCopyBufferToBufferRaw(
  encoder: usize,
  src: usize,
  srcOffset: u64,
  dst: usize,
  dstOffset: u64,
  size: u64
): void;

@external("wgpu", "wgpuCommandEncoderFinish")
@alloc(NoRetain)
declare function wgpuCommandEncoderFinishRaw(encoder: usize, desc: usize): usize;

@external("wgpu", "wgpuBufferGetConstMappedRange")
@alloc(NoRetain)
declare function wgpuBufferGetConstMappedRangeRaw(buffer: usize, offset: usize, size: usize): usize;

@external("wgpu", "wgpuBufferUnmap")
@alloc(NoRetain)
declare function wgpuBufferUnmapRaw(buffer: usize): void;

@external("wgpu", "wgpuBufferDestroy")
@alloc(NoRetain)
declare function wgpuBufferDestroyRaw(buffer: usize): void;

@external("wgpu", "wgpuBufferRelease")
@alloc(NoRetain)
declare function wgpuBufferReleaseRaw(buffer: usize): void;

export class WgpuContext {
  dlHandle: usize;
  instance: usize;
  adapter: usize;
  device: usize;
  queue: usize;
  version: u32;

  constructor() {
    this.dlHandle = 0 as usize;
    this.instance = 0 as usize;
    this.adapter = 0 as usize;
    this.device = 0 as usize;
    this.queue = 0 as usize;
    this.version = 0 as u32;
  }

  isValid(): bool {
    return this.device != (0 as usize) && this.queue != (0 as usize);
  }
}

export function wgpuDlopen(): usize {
  unsafe {
    return wgDlopenRaw(WGPU_LIB_PATH as usize, WGPU_RTLD_LAZY);
  }
}

export function wgpuFindSymbol(handle: usize, symbolName: u8*): usize {
  if (handle == (0 as usize)) return 0 as usize;
  unsafe {
    return wgDlsymRaw(handle, symbolName as usize);
  }
}

export function wgpuClose(handle: usize): void {
  if (handle == (0 as usize)) return;
  unsafe {
    let _rc = wgDlcloseRaw(handle);
  }
}

export function wgpuIsAvailable(): bool {
  let h = wgpuDlopen();
  if (h == (0 as usize)) return false;
  let sym = wgpuFindSymbol(h, "wgpuCreateInstance" as u8*);
  wgpuClose(h);
  return sym != (0 as usize);
}

export function wgpuVersionMajor(v: u32): u32 {
  return (v >> (24 as u32)) & (0xff as u32);
}

export function wgpuVersionMinor(v: u32): u32 {
  return (v >> (16 as u32)) & (0xff as u32);
}

export function wgpuVersionPatch(v: u32): u32 {
  return (v >> (8 as u32)) & (0xff as u32);
}

export function wgpuVersionBuild(v: u32): u32 {
  return v & (0xff as u32);
}

export function wgpuNativeVersion(): u32 {
  unsafe {
    return wgpuGetVersionRaw();
  }
}

export function wgpuCreateInstance(desc: usize): usize {
  unsafe {
    return wgpuCreateInstanceRaw(desc);
  }
}

export function wgpuInstanceRelease(instance: usize): void {
  if (instance == (0 as usize)) return;
  unsafe {
    wgpuInstanceReleaseRaw(instance);
  }
}

export function wgpuInstanceProcessEvents(instance: usize): void {
  unsafe {
    wgpuInstanceProcessEventsRaw(instance);
  }
}

export function wgpuInstanceWaitAny(instance: usize, futureCount: usize, futures: usize, timeoutNs: u64): u32 {
  unsafe {
    return wgpuInstanceWaitAnyRaw(instance, futureCount, futures, timeoutNs);
  }
}

export function wgpuAdapterRelease(adapter: usize): void {
  if (adapter == (0 as usize)) return;
  unsafe {
    wgpuAdapterReleaseRaw(adapter);
  }
}

export function wgpuDeviceGetQueue(device: usize): usize {
  unsafe {
    return wgpuDeviceGetQueueRaw(device);
  }
}

export function wgpuDeviceCreateBuffer(device: usize, desc: usize): usize {
  unsafe {
    return wgpuDeviceCreateBufferRaw(device, desc);
  }
}

export function wgpuDeviceCreateShaderModule(device: usize, desc: usize): usize {
  unsafe {
    return wgpuDeviceCreateShaderModuleRaw(device, desc);
  }
}

export function wgpuDeviceCreateBindGroupLayout(device: usize, desc: usize): usize {
  unsafe {
    return wgpuDeviceCreateBindGroupLayoutRaw(device, desc);
  }
}

export function wgpuDeviceCreatePipelineLayout(device: usize, desc: usize): usize {
  unsafe {
    return wgpuDeviceCreatePipelineLayoutRaw(device, desc);
  }
}

export function wgpuDeviceCreateComputePipeline(device: usize, desc: usize): usize {
  unsafe {
    return wgpuDeviceCreateComputePipelineRaw(device, desc);
  }
}

export function wgpuDeviceCreateBindGroup(device: usize, desc: usize): usize {
  unsafe {
    return wgpuDeviceCreateBindGroupRaw(device, desc);
  }
}

export function wgpuDeviceCreateCommandEncoder(device: usize, desc: usize): usize {
  unsafe {
    return wgpuDeviceCreateCommandEncoderRaw(device, desc);
  }
}

export function wgpuDevicePoll(device: usize, wait: bool): bool {
  unsafe {
    let w = (1 as u32) if wait else (0 as u32);
    return wgpuDevicePollRaw(device, w, 0 as usize) != (0 as u32);
  }
}

export function wgpuDeviceRelease(device: usize): void {
  if (device == (0 as usize)) return;
  unsafe {
    wgpuDeviceReleaseRaw(device);
  }
}

export function wgpuQueueWriteBuffer(queue: usize, buffer: usize, offset: u64, data: usize, size: usize): void {
  unsafe {
    wgpuQueueWriteBufferRaw(queue, buffer, offset, data, size);
  }
}

export function wgpuQueueSubmit(queue: usize, count: usize, commands: usize): void {
  unsafe {
    wgpuQueueSubmitRaw(queue, count, commands);
  }
}

export function wgpuQueueRelease(queue: usize): void {
  if (queue == (0 as usize)) return;
  unsafe {
    wgpuQueueReleaseRaw(queue);
  }
}

export function wgpuCommandEncoderBeginComputePass(encoder: usize, desc: usize): usize {
  unsafe {
    return wgpuCommandEncoderBeginComputePassRaw(encoder, desc);
  }
}

export function wgpuComputePassEncoderSetPipeline(pass: usize, pipeline: usize): void {
  unsafe {
    wgpuComputePassEncoderSetPipelineRaw(pass, pipeline);
  }
}

export function wgpuComputePassEncoderSetBindGroup(pass: usize, groupIdx: u32, group: usize): void {
  unsafe {
    wgpuComputePassEncoderSetBindGroupRaw(pass, groupIdx, group, 0 as usize, 0 as usize);
  }
}

export function wgpuComputePassEncoderDispatchWorkgroups(pass: usize, x: u32, y: u32, z: u32): void {
  unsafe {
    wgpuComputePassEncoderDispatchWorkgroupsRaw(pass, x, y, z);
  }
}

export function wgpuComputePassEncoderEnd(pass: usize): void {
  unsafe {
    wgpuComputePassEncoderEndRaw(pass);
  }
}

export function wgpuCommandEncoderCopyBufferToBuffer(
  encoder: usize,
  src: usize,
  srcOffset: u64,
  dst: usize,
  dstOffset: u64,
  size: u64
): void {
  unsafe {
    wgpuCommandEncoderCopyBufferToBufferRaw(encoder, src, srcOffset, dst, dstOffset, size);
  }
}

export function wgpuCommandEncoderFinish(encoder: usize, desc: usize): usize {
  unsafe {
    return wgpuCommandEncoderFinishRaw(encoder, desc);
  }
}

export function wgpuBufferGetConstMappedRange(buffer: usize, offset: usize, size: usize): usize {
  unsafe {
    return wgpuBufferGetConstMappedRangeRaw(buffer, offset, size);
  }
}

export function wgpuBufferUnmap(buffer: usize): void {
  unsafe {
    wgpuBufferUnmapRaw(buffer);
  }
}

export function wgpuBufferDestroy(buffer: usize): void {
  if (buffer == (0 as usize)) return;
  unsafe {
    wgpuBufferDestroyRaw(buffer);
  }
}

export function wgpuBufferRelease(buffer: usize): void {
  if (buffer == (0 as usize)) return;
  unsafe {
    wgpuBufferReleaseRaw(buffer);
  }
}
