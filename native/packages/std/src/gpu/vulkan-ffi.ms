// SPDX-License-Identifier: AGPL-3.0-or-later
// Vulkan 1.2/1.4 C-ABI FFI bindings (`libvulkan.so.1`) for ModelScript native GPU dispatch.
// Uses explicit `dlopen`/`dlsym` probing plus typed Vulkan compute pipeline declarations.
// All raw pointer operations, casts, FFI calls, and memory loads/stores are strictly `unsafe`.
// Zero generics.

export const VULKAN_LIB_PATH: u8* = "/usr/lib/x86_64-linux-gnu/libvulkan.so.1" as u8*;
export const VK_RTLD_LAZY: i32 = 1;
export const VK_RTLD_NOW: i32 = 2;

// Core Vulkan constants used by compute shader dispatch pipelines.
export const VK_SUCCESS: i32 = 0;
export const VK_NOT_READY: i32 = 1;
export const VK_TIMEOUT: i32 = 2;
export const VK_INCOMPLETE: i32 = 5;

export const VK_API_VERSION_1_2: u32 = ((1 as u32) << (22 as u32)) | ((2 as u32) << (12 as u32));
export const VK_API_VERSION_1_3: u32 = ((1 as u32) << (22 as u32)) | ((3 as u32) << (12 as u32));

export const VK_STRUCTURE_TYPE_APPLICATION_INFO: i32 = 0;
export const VK_STRUCTURE_TYPE_INSTANCE_CREATE_INFO: i32 = 1;
export const VK_STRUCTURE_TYPE_DEVICE_QUEUE_CREATE_INFO: i32 = 2;
export const VK_STRUCTURE_TYPE_DEVICE_CREATE_INFO: i32 = 3;
export const VK_STRUCTURE_TYPE_SUBMIT_INFO: i32 = 4;
export const VK_STRUCTURE_TYPE_MEMORY_ALLOCATE_INFO: i32 = 5;
export const VK_STRUCTURE_TYPE_BUFFER_CREATE_INFO: i32 = 12;
export const VK_STRUCTURE_TYPE_SHADER_MODULE_CREATE_INFO: i32 = 16;
export const VK_STRUCTURE_TYPE_COMPUTE_PIPELINE_CREATE_INFO: i32 = 29;
export const VK_STRUCTURE_TYPE_PIPELINE_LAYOUT_CREATE_INFO: i32 = 30;
export const VK_STRUCTURE_TYPE_DESCRIPTOR_SET_LAYOUT_CREATE_INFO: i32 = 32;
export const VK_STRUCTURE_TYPE_DESCRIPTOR_POOL_CREATE_INFO: i32 = 33;
export const VK_STRUCTURE_TYPE_DESCRIPTOR_SET_ALLOCATE_INFO: i32 = 34;
export const VK_STRUCTURE_TYPE_WRITE_DESCRIPTOR_SET: i32 = 35;
export const VK_STRUCTURE_TYPE_COMMAND_POOL_CREATE_INFO: i32 = 39;
export const VK_STRUCTURE_TYPE_COMMAND_BUFFER_ALLOCATE_INFO: i32 = 40;
export const VK_STRUCTURE_TYPE_COMMAND_BUFFER_BEGIN_INFO: i32 = 42;

export const VK_QUEUE_COMPUTE_BIT: u32 = 2 as u32;
export const VK_BUFFER_USAGE_TRANSFER_SRC_BIT: u32 = 0x00000001 as u32;
export const VK_BUFFER_USAGE_TRANSFER_DST_BIT: u32 = 0x00000002 as u32;
export const VK_BUFFER_USAGE_UNIFORM_BUFFER_BIT: u32 = 0x00000010 as u32;
export const VK_BUFFER_USAGE_STORAGE_BUFFER_BIT: u32 = 0x00000020 as u32;

export const VK_MEMORY_PROPERTY_DEVICE_LOCAL_BIT: u32 = 0x00000001 as u32;
export const VK_MEMORY_PROPERTY_HOST_VISIBLE_BIT: u32 = 0x00000002 as u32;
export const VK_MEMORY_PROPERTY_HOST_COHERENT_BIT: u32 = 0x00000004 as u32;

export const VK_SHARING_MODE_EXCLUSIVE: i32 = 0;
export const VK_DESCRIPTOR_TYPE_UNIFORM_BUFFER: i32 = 6;
export const VK_DESCRIPTOR_TYPE_STORAGE_BUFFER: i32 = 7;
export const VK_SHADER_STAGE_COMPUTE_BIT: u32 = 0x00000020 as u32;
export const VK_PIPELINE_BIND_POINT_COMPUTE: i32 = 1;
export const VK_COMMAND_BUFFER_LEVEL_PRIMARY: i32 = 0;
export const VK_COMMAND_BUFFER_USAGE_ONE_TIME_SUBMIT_BIT: u32 = 0x00000001 as u32;
export const VK_PHYSICAL_DEVICE_TYPE_INTEGRATED_GPU: i32 = 1;
export const VK_PHYSICAL_DEVICE_TYPE_DISCRETE_GPU: i32 = 2;
export const VK_PHYSICAL_DEVICE_TYPE_CPU: i32 = 4;

// Dynamic loader imports (`libdl`).
@external("dl", "dlopen")
@alloc(NoRetain)
declare function vkDlopenRaw(path: usize, flags: i32): usize;

@external("dl", "dlsym")
@alloc(NoRetain)
declare function vkDlsymRaw(handle: usize, symbol: usize): usize;

@external("dl", "dlclose")
@alloc(NoRetain)
declare function vkDlcloseRaw(handle: usize): i32;

// Vulkan 1.2/1.4 compute pipeline C-ABI imports (`libvulkan.so.1`).
@external("vulkan", "vkCreateInstance")
@alloc(NoRetain)
declare function vkCreateInstanceRaw(createInfo: usize, allocator: usize, instanceOut: usize): i32;

@external("vulkan", "vkDestroyInstance")
@alloc(NoRetain)
declare function vkDestroyInstanceRaw(instance: usize, allocator: usize): void;

@external("vulkan", "vkEnumeratePhysicalDevices")
@alloc(NoRetain)
declare function vkEnumeratePhysicalDevicesRaw(instance: usize, countPtr: usize, devsPtr: usize): i32;

@external("vulkan", "vkGetPhysicalDeviceProperties")
@alloc(NoRetain)
declare function vkGetPhysicalDevicePropertiesRaw(physDev: usize, propsPtr: usize): void;

@external("vulkan", "vkGetPhysicalDeviceMemoryProperties")
@alloc(NoRetain)
declare function vkGetPhysicalDeviceMemoryPropertiesRaw(physDev: usize, memPropsPtr: usize): void;

@external("vulkan", "vkGetPhysicalDeviceQueueFamilyProperties")
@alloc(NoRetain)
declare function vkGetPhysicalDeviceQueueFamilyPropertiesRaw(physDev: usize, countPtr: usize, propsPtr: usize): void;

@external("vulkan", "vkCreateDevice")
@alloc(NoRetain)
declare function vkCreateDeviceRaw(physDev: usize, createInfo: usize, allocator: usize, devOut: usize): i32;

@external("vulkan", "vkDestroyDevice")
@alloc(NoRetain)
declare function vkDestroyDeviceRaw(device: usize, allocator: usize): void;

@external("vulkan", "vkGetDeviceQueue")
@alloc(NoRetain)
declare function vkGetDeviceQueueRaw(device: usize, queueFamily: u32, queueIdx: u32, queueOut: usize): void;

@external("vulkan", "vkCreateBuffer")
@alloc(NoRetain)
declare function vkCreateBufferRaw(device: usize, createInfo: usize, allocator: usize, bufOut: usize): i32;

@external("vulkan", "vkDestroyBuffer")
@alloc(NoRetain)
declare function vkDestroyBufferRaw(device: usize, buffer: u64, allocator: usize): void;

@external("vulkan", "vkGetBufferMemoryRequirements")
@alloc(NoRetain)
declare function vkGetBufferMemoryRequirementsRaw(device: usize, buffer: u64, reqOut: usize): void;

@external("vulkan", "vkAllocateMemory")
@alloc(NoRetain)
declare function vkAllocateMemoryRaw(device: usize, allocInfo: usize, allocator: usize, memOut: usize): i32;

@external("vulkan", "vkFreeMemory")
@alloc(NoRetain)
declare function vkFreeMemoryRaw(device: usize, memory: u64, allocator: usize): void;

@external("vulkan", "vkBindBufferMemory")
@alloc(NoRetain)
declare function vkBindBufferMemoryRaw(device: usize, buffer: u64, memory: u64, offset: u64): i32;

@external("vulkan", "vkMapMemory")
@alloc(NoRetain)
declare function vkMapMemoryRaw(device: usize, memory: u64, offset: u64, size: u64, flags: u32, dataOut: usize): i32;

@external("vulkan", "vkUnmapMemory")
@alloc(NoRetain)
declare function vkUnmapMemoryRaw(device: usize, memory: u64): void;

@external("vulkan", "vkCreateShaderModule")
@alloc(NoRetain)
declare function vkCreateShaderModuleRaw(device: usize, createInfo: usize, allocator: usize, modOut: usize): i32;

@external("vulkan", "vkDestroyShaderModule")
@alloc(NoRetain)
declare function vkDestroyShaderModuleRaw(device: usize, shaderMod: u64, allocator: usize): void;

@external("vulkan", "vkCreateDescriptorSetLayout")
@alloc(NoRetain)
declare function vkCreateDescriptorSetLayoutRaw(device: usize, createInfo: usize, allocator: usize, out: usize): i32;

@external("vulkan", "vkDestroyDescriptorSetLayout")
@alloc(NoRetain)
declare function vkDestroyDescriptorSetLayoutRaw(device: usize, layout: u64, allocator: usize): void;

@external("vulkan", "vkCreatePipelineLayout")
@alloc(NoRetain)
declare function vkCreatePipelineLayoutRaw(device: usize, createInfo: usize, allocator: usize, out: usize): i32;

@external("vulkan", "vkDestroyPipelineLayout")
@alloc(NoRetain)
declare function vkDestroyPipelineLayoutRaw(device: usize, layout: u64, allocator: usize): void;

@external("vulkan", "vkCreateComputePipelines")
@alloc(NoRetain)
declare function vkCreateComputePipelinesRaw(device: usize, cache: u64, count: u32, createInfos: usize, allocator: usize, out: usize): i32;

@external("vulkan", "vkDestroyPipeline")
@alloc(NoRetain)
declare function vkDestroyPipelineRaw(device: usize, pipeline: u64, allocator: usize): void;

@external("vulkan", "vkCreateDescriptorPool")
@alloc(NoRetain)
declare function vkCreateDescriptorPoolRaw(device: usize, createInfo: usize, allocator: usize, out: usize): i32;

@external("vulkan", "vkDestroyDescriptorPool")
@alloc(NoRetain)
declare function vkDestroyDescriptorPoolRaw(device: usize, pool: u64, allocator: usize): void;

@external("vulkan", "vkAllocateDescriptorSets")
@alloc(NoRetain)
declare function vkAllocateDescriptorSetsRaw(device: usize, allocInfo: usize, out: usize): i32;

@external("vulkan", "vkUpdateDescriptorSets")
@alloc(NoRetain)
declare function vkUpdateDescriptorSetsRaw(device: usize, writeCount: u32, writes: usize, copyCount: u32, copies: usize): void;

@external("vulkan", "vkCreateCommandPool")
@alloc(NoRetain)
declare function vkCreateCommandPoolRaw(device: usize, createInfo: usize, allocator: usize, out: usize): i32;

@external("vulkan", "vkDestroyCommandPool")
@alloc(NoRetain)
declare function vkDestroyCommandPoolRaw(device: usize, pool: u64, allocator: usize): void;

@external("vulkan", "vkAllocateCommandBuffers")
@alloc(NoRetain)
declare function vkAllocateCommandBuffersRaw(device: usize, allocInfo: usize, out: usize): i32;

@external("vulkan", "vkBeginCommandBuffer")
@alloc(NoRetain)
declare function vkBeginCommandBufferRaw(cmdBuf: usize, beginInfo: usize): i32;

@external("vulkan", "vkEndCommandBuffer")
@alloc(NoRetain)
declare function vkEndCommandBufferRaw(cmdBuf: usize): i32;

@external("vulkan", "vkCmdBindPipeline")
@alloc(NoRetain)
declare function vkCmdBindPipelineRaw(cmdBuf: usize, bindPoint: i32, pipeline: u64): void;

@external("vulkan", "vkCmdBindDescriptorSets")
@alloc(NoRetain)
declare function vkCmdBindDescriptorSetsRaw(
  cmdBuf: usize,
  bindPoint: i32,
  layout: u64,
  firstSet: u32,
  setCount: u32,
  sets: usize,
  dynOffsetCount: u32,
  dynOffsets: usize
): void;

@external("vulkan", "vkCmdDispatch")
@alloc(NoRetain)
declare function vkCmdDispatchRaw(cmdBuf: usize, groupX: u32, groupY: u32, groupZ: u32): void;

@external("vulkan", "vkQueueSubmit")
@alloc(NoRetain)
declare function vkQueueSubmitRaw(queue: usize, submitCount: u32, submits: usize, fence: u64): i32;

@external("vulkan", "vkQueueWaitIdle")
@alloc(NoRetain)
declare function vkQueueWaitIdleRaw(queue: usize): i32;

export class VulkanBufferHandle {
  buffer: u64;
  memory: u64;
  sizeBytes: u64;
  isUniform: bool;

  constructor(buffer: u64, memory: u64, sizeBytes: u64, isUniform: bool) {
    this.buffer = buffer;
    this.memory = memory;
    this.sizeBytes = sizeBytes;
    this.isUniform = isUniform;
  }
}

export class VulkanContext {
  dlHandle: usize;
  instance: usize;
  physDev: usize;
  device: usize;
  queue: usize;
  queueFamily: u32;
  cmdPool: u64;
  deviceType: i32;
  supportsF64: bool;
  supportsI64: bool;

  constructor() {
    this.dlHandle = 0 as usize;
    this.instance = 0 as usize;
    this.physDev = 0 as usize;
    this.device = 0 as usize;
    this.queue = 0 as usize;
    this.queueFamily = 0 as u32;
    this.cmdPool = 0 as u64;
    this.deviceType = 0;
    this.supportsF64 = false;
    this.supportsI64 = false;
  }

  isValid(): bool {
    return this.device != (0 as usize);
  }
}

export function vulkanDlopen(): usize {
  unsafe {
    return vkDlopenRaw(VULKAN_LIB_PATH as usize, VK_RTLD_LAZY);
  }
}

export function vulkanFindSymbol(handle: usize, symbolName: u8*): usize {
  if (handle == (0 as usize)) return 0 as usize;
  unsafe {
    return vkDlsymRaw(handle, symbolName as usize);
  }
}

export function vulkanClose(handle: usize): void {
  if (handle == (0 as usize)) return;
  unsafe {
    let _rc = vkDlcloseRaw(handle);
  }
}

export function vulkanIsAvailable(): bool {
  let h = vulkanDlopen();
  if (h == (0 as usize)) return false;
  let sym = vulkanFindSymbol(h, "vkCreateInstance" as u8*);
  vulkanClose(h);
  return sym != (0 as usize);
}

// Parse `VkPhysicalDeviceMemoryProperties` (typeCount at offset 0; VkMemoryType[32] at offset 4,
// stride 8 bytes: propertyFlags: u32, heapIndex: u32) to locate a compatible memory type index.
export function vulkanFindMemoryType(memPropsPtr: usize, typeBits: u32, requiredFlags: u32): i32 {
  if (memPropsPtr == (0 as usize)) return -1;
  unsafe {
    let count = (memPropsPtr as u32*)[0];
    let limit = count if count <= (32 as u32) else (32 as u32);
    for (let i: u32 = 0 as u32; i < limit; i = i + (1 as u32)) {
      let bit = (1 as u32) << i;
      if ((typeBits & bit) == (0 as u32)) continue;
      let flagsPtr = (memPropsPtr + (4 as usize) + (i as usize) * (8 as usize)) as u32*;
      let flags = flagsPtr[0];
      if ((flags & requiredFlags) == requiredFlags) {
        return i as i32;
      }
    }
  }
  return -1;
}

export function vulkanCreateInstance(createInfo: usize, instanceOut: usize): i32 {
  unsafe {
    return vkCreateInstanceRaw(createInfo, 0 as usize, instanceOut);
  }
}

export function vulkanDestroyInstance(instance: usize): void {
  if (instance == (0 as usize)) return;
  unsafe {
    vkDestroyInstanceRaw(instance, 0 as usize);
  }
}

export function vulkanEnumeratePhysicalDevices(instance: usize, countPtr: usize, devsPtr: usize): i32 {
  unsafe {
    return vkEnumeratePhysicalDevicesRaw(instance, countPtr, devsPtr);
  }
}

export function vulkanGetPhysicalDeviceProperties(physDev: usize, propsPtr: usize): void {
  unsafe {
    vkGetPhysicalDevicePropertiesRaw(physDev, propsPtr);
  }
}

export function vulkanGetPhysicalDeviceMemoryProperties(physDev: usize, memPropsPtr: usize): void {
  unsafe {
    vkGetPhysicalDeviceMemoryPropertiesRaw(physDev, memPropsPtr);
  }
}

export function vulkanGetPhysicalDeviceQueueFamilyProperties(physDev: usize, countPtr: usize, propsPtr: usize): void {
  unsafe {
    vkGetPhysicalDeviceQueueFamilyPropertiesRaw(physDev, countPtr, propsPtr);
  }
}

export function vulkanCreateDevice(physDev: usize, createInfo: usize, devOut: usize): i32 {
  unsafe {
    return vkCreateDeviceRaw(physDev, createInfo, 0 as usize, devOut);
  }
}

export function vulkanDestroyDevice(device: usize): void {
  if (device == (0 as usize)) return;
  unsafe {
    vkDestroyDeviceRaw(device, 0 as usize);
  }
}

export function vulkanGetDeviceQueue(device: usize, queueFamily: u32, queueIdx: u32, queueOut: usize): void {
  unsafe {
    vkGetDeviceQueueRaw(device, queueFamily, queueIdx, queueOut);
  }
}

export function vulkanCreateBuffer(device: usize, createInfo: usize, bufOut: usize): i32 {
  unsafe {
    return vkCreateBufferRaw(device, createInfo, 0 as usize, bufOut);
  }
}

export function vulkanDestroyBuffer(device: usize, buffer: u64): void {
  if (device == (0 as usize) || buffer == (0 as u64)) return;
  unsafe {
    vkDestroyBufferRaw(device, buffer, 0 as usize);
  }
}

export function vulkanGetBufferMemoryRequirements(device: usize, buffer: u64, reqOut: usize): void {
  unsafe {
    vkGetBufferMemoryRequirementsRaw(device, buffer, reqOut);
  }
}

export function vulkanAllocateMemory(device: usize, allocInfo: usize, memOut: usize): i32 {
  unsafe {
    return vkAllocateMemoryRaw(device, allocInfo, 0 as usize, memOut);
  }
}

export function vulkanFreeMemory(device: usize, memory: u64): void {
  if (device == (0 as usize) || memory == (0 as u64)) return;
  unsafe {
    vkFreeMemoryRaw(device, memory, 0 as usize);
  }
}

export function vulkanBindBufferMemory(device: usize, buffer: u64, memory: u64, offset: u64): i32 {
  unsafe {
    return vkBindBufferMemoryRaw(device, buffer, memory, offset);
  }
}

export function vulkanMapMemory(device: usize, memory: u64, offset: u64, size: u64, dataOut: usize): i32 {
  unsafe {
    return vkMapMemoryRaw(device, memory, offset, size, 0 as u32, dataOut);
  }
}

export function vulkanUnmapMemory(device: usize, memory: u64): void {
  unsafe {
    vkUnmapMemoryRaw(device, memory);
  }
}

export function vulkanCreateShaderModule(device: usize, createInfo: usize, modOut: usize): i32 {
  unsafe {
    return vkCreateShaderModuleRaw(device, createInfo, 0 as usize, modOut);
  }
}

export function vulkanDestroyShaderModule(device: usize, shaderMod: u64): void {
  if (device == (0 as usize) || shaderMod == (0 as u64)) return;
  unsafe {
    vkDestroyShaderModuleRaw(device, shaderMod, 0 as usize);
  }
}

export function vulkanCreateDescriptorSetLayout(device: usize, createInfo: usize, out: usize): i32 {
  unsafe {
    return vkCreateDescriptorSetLayoutRaw(device, createInfo, 0 as usize, out);
  }
}

export function vulkanDestroyDescriptorSetLayout(device: usize, layout: u64): void {
  if (device == (0 as usize) || layout == (0 as u64)) return;
  unsafe {
    vkDestroyDescriptorSetLayoutRaw(device, layout, 0 as usize);
  }
}

export function vulkanCreatePipelineLayout(device: usize, createInfo: usize, out: usize): i32 {
  unsafe {
    return vkCreatePipelineLayoutRaw(device, createInfo, 0 as usize, out);
  }
}

export function vulkanDestroyPipelineLayout(device: usize, layout: u64): void {
  if (device == (0 as usize) || layout == (0 as u64)) return;
  unsafe {
    vkDestroyPipelineLayoutRaw(device, layout, 0 as usize);
  }
}

export function vulkanCreateComputePipelines(device: usize, count: u32, createInfos: usize, out: usize): i32 {
  unsafe {
    return vkCreateComputePipelinesRaw(device, 0 as u64, count, createInfos, 0 as usize, out);
  }
}

export function vulkanDestroyPipeline(device: usize, pipeline: u64): void {
  if (device == (0 as usize) || pipeline == (0 as u64)) return;
  unsafe {
    vkDestroyPipelineRaw(device, pipeline, 0 as usize);
  }
}

export function vulkanCreateDescriptorPool(device: usize, createInfo: usize, out: usize): i32 {
  unsafe {
    return vkCreateDescriptorPoolRaw(device, createInfo, 0 as usize, out);
  }
}

export function vulkanDestroyDescriptorPool(device: usize, pool: u64): void {
  if (device == (0 as usize) || pool == (0 as u64)) return;
  unsafe {
    vkDestroyDescriptorPoolRaw(device, pool, 0 as usize);
  }
}

export function vulkanAllocateDescriptorSets(device: usize, allocInfo: usize, out: usize): i32 {
  unsafe {
    return vkAllocateDescriptorSetsRaw(device, allocInfo, out);
  }
}

export function vulkanUpdateDescriptorSets(device: usize, writeCount: u32, writes: usize): void {
  unsafe {
    vkUpdateDescriptorSetsRaw(device, writeCount, writes, 0 as u32, 0 as usize);
  }
}

export function vulkanCreateCommandPool(device: usize, createInfo: usize, out: usize): i32 {
  unsafe {
    return vkCreateCommandPoolRaw(device, createInfo, 0 as usize, out);
  }
}

export function vulkanDestroyCommandPool(device: usize, pool: u64): void {
  if (device == (0 as usize) || pool == (0 as u64)) return;
  unsafe {
    vkDestroyCommandPoolRaw(device, pool, 0 as usize);
  }
}

export function vulkanAllocateCommandBuffers(device: usize, allocInfo: usize, out: usize): i32 {
  unsafe {
    return vkAllocateCommandBuffersRaw(device, allocInfo, out);
  }
}

export function vulkanBeginCommandBuffer(cmdBuf: usize, beginInfo: usize): i32 {
  unsafe {
    return vkBeginCommandBufferRaw(cmdBuf, beginInfo);
  }
}

export function vulkanEndCommandBuffer(cmdBuf: usize): i32 {
  unsafe {
    return vkEndCommandBufferRaw(cmdBuf);
  }
}

export function vulkanCmdBindPipeline(cmdBuf: usize, pipeline: u64): void {
  unsafe {
    vkCmdBindPipelineRaw(cmdBuf, VK_PIPELINE_BIND_POINT_COMPUTE, pipeline);
  }
}

export function vulkanCmdBindDescriptorSets(cmdBuf: usize, layout: u64, setCount: u32, sets: usize): void {
  unsafe {
    vkCmdBindDescriptorSetsRaw(
      cmdBuf,
      VK_PIPELINE_BIND_POINT_COMPUTE,
      layout,
      0 as u32,
      setCount,
      sets,
      0 as u32,
      0 as usize
    );
  }
}

export function vulkanCmdDispatch(cmdBuf: usize, groupX: u32, groupY: u32, groupZ: u32): void {
  unsafe {
    vkCmdDispatchRaw(cmdBuf, groupX, groupY, groupZ);
  }
}

export function vulkanQueueSubmit(queue: usize, submitCount: u32, submits: usize): i32 {
  unsafe {
    return vkQueueSubmitRaw(queue, submitCount, submits, 0 as u64);
  }
}

export function vulkanQueueWaitIdle(queue: usize): i32 {
  unsafe {
    return vkQueueWaitIdleRaw(queue);
  }
}
