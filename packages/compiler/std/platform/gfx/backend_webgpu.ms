// SPDX-License-Identifier: AGPL-3.0-or-later
// WebGPU host bindings for ModelScript RHI (forwards serialized GFX1 command buffers).
import { gfxVulkanSerializeCmdBuf } from "./backend_vulkan";
import { stdAlloc } from "../../alloc/arena";

@external("wgpu", "wgpu_init")
export declare function wgpu_init(width: i32, height: i32): i32;

@external("wgpu", "wgpu_submit_cmdbuf")
export declare function wgpu_submit_cmdbuf(
  ptr: usize,
  len: i32,
  vertWgslPtr: usize,
  vertWgslLen: i32,
  fragWgslPtr: usize,
  fragWgslLen: i32
): i32;

@external("wgpu", "wgpu_present")
export declare function wgpu_present(): i32;

export function gfxWebGpuInit(width: i32, height: i32): i32 {
  return wgpu_init(width, height);
}

@unsafe
export function gfxWebGpuSubmit(
  devPtr: usize,
  encPtr: usize,
  vertWgslPtr: usize,
  vertWgslLen: i32,
  fragWgslPtr: usize,
  fragWgslLen: i32
): i32 {
  let lenBox: usize = stdAlloc(4);
  let bufPtr: usize = gfxVulkanSerializeCmdBuf(devPtr, encPtr, lenBox);
  if (bufPtr == 0) return -1;
  let byteLen: i32 = load<i32>(lenBox);
  return wgpu_submit_cmdbuf(bufPtr, byteLen, vertWgslPtr, vertWgslLen, fragWgslPtr, fragWgslLen);
}

export function gfxWebGpuPresent(): i32 {
  return wgpu_present();
}
