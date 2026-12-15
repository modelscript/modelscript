// SPDX-License-Identifier: AGPL-3.0-or-later
// Self-contained Vulkan compute runner (dlopen libvulkan.so.1; zero external dev headers).
// Executes ModelScript-emitted SPIR-V binaries directly on Intel Arrow Lake-P / Vulkan compute GPUs
// and reads back the StorageBuffer i32 return value from DescriptorSet 0, Binding 0.
#include <dlfcn.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

typedef uint32_t VkFlags;
typedef uint32_t VkBool32;
typedef uint64_t VkDeviceSize;
typedef int32_t VkResult;

typedef struct VkInstance_T *VkInstance;
typedef struct VkPhysicalDevice_T *VkPhysicalDevice;
typedef struct VkDevice_T *VkDevice;
typedef struct VkQueue_T *VkQueue;
typedef struct VkCommandBuffer_T *VkCommandBuffer;

typedef uint64_t VkBuffer;
typedef uint64_t VkDeviceMemory;
typedef uint64_t VkShaderModule;
typedef uint64_t VkDescriptorSetLayout;
typedef uint64_t VkPipelineLayout;
typedef uint64_t VkPipeline;
typedef uint64_t VkPipelineCache;
typedef uint64_t VkDescriptorPool;
typedef uint64_t VkDescriptorSet;
typedef uint64_t VkCommandPool;
typedef uint64_t VkFence;

typedef void (*PFN_vkVoidFunction)(void);

typedef struct {
  uint32_t sType;
  const void *pNext;
  const char *pApplicationName;
  uint32_t applicationVersion;
  const char *pEngineName;
  uint32_t engineVersion;
  uint32_t apiVersion;
} VkApplicationInfo;

typedef struct {
  uint32_t sType;
  const void *pNext;
  VkFlags flags;
  const VkApplicationInfo *pApplicationInfo;
  uint32_t enabledLayerCount;
  const char *const *ppEnabledLayerNames;
  uint32_t enabledExtensionCount;
  const char *const *ppEnabledExtensionNames;
} VkInstanceCreateInfo;

typedef struct {
  uint32_t sType;
  const void *pNext;
  VkFlags flags;
  uint32_t queueFamilyIndex;
  uint32_t queueCount;
  const float *pQueuePriorities;
} VkDeviceQueueCreateInfo;

typedef struct {
  uint32_t sType;
  const void *pNext;
  VkFlags flags;
  uint32_t queueCreateInfoCount;
  const VkDeviceQueueCreateInfo *pQueueCreateInfos;
  uint32_t enabledLayerCount;
  const char *const *ppEnabledLayerNames;
  uint32_t enabledExtensionCount;
  const char *const *ppEnabledExtensionNames;
  const void *pEnabledFeatures;
} VkDeviceCreateInfo;

typedef struct {
  uint32_t queueFlags;
  uint32_t queueCount;
  uint32_t timestampValidBits;
  uint32_t minImageTransferGranularity[3];
} VkQueueFamilyProperties;

typedef struct {
  uint32_t apiVersion;
  uint32_t driverVersion;
  uint32_t vendorID;
  uint32_t deviceID;
  uint32_t deviceType;
  char deviceName[256];
  uint8_t rest[2048];
} VkPhysicalDeviceProperties;

typedef struct {
  uint32_t memoryTypeCount;
  struct {
    uint32_t propertyFlags;
    uint32_t heapIndex;
  } memoryTypes[32];
  uint32_t memoryHeapCount;
  struct {
    uint64_t size;
    uint32_t flags;
  } memoryHeaps[16];
} VkPhysicalDeviceMemoryProperties;

typedef struct {
  uint32_t sType;
  const void *pNext;
  VkFlags flags;
  VkDeviceSize size;
  VkFlags usage;
  uint32_t sharingMode;
  uint32_t queueFamilyIndexCount;
  const uint32_t *pQueueFamilyIndices;
} VkBufferCreateInfo;

typedef struct {
  VkDeviceSize size;
  VkDeviceSize alignment;
  uint32_t memoryTypeBits;
} VkMemoryRequirements;

typedef struct {
  uint32_t sType;
  const void *pNext;
  VkDeviceSize allocationSize;
  uint32_t memoryTypeIndex;
} VkMemoryAllocateInfo;

typedef struct {
  uint32_t sType;
  const void *pNext;
  VkFlags flags;
  size_t codeSize;
  const uint32_t *pCode;
} VkShaderModuleCreateInfo;

typedef struct {
  uint32_t binding;
  uint32_t descriptorType;
  uint32_t descriptorCount;
  VkFlags stageFlags;
  const void *pImmutableSamplers;
} VkDescriptorSetLayoutBinding;

typedef struct {
  uint32_t sType;
  const void *pNext;
  VkFlags flags;
  uint32_t bindingCount;
  const VkDescriptorSetLayoutBinding *pBindings;
} VkDescriptorSetLayoutCreateInfo;

typedef struct {
  uint32_t sType;
  const void *pNext;
  VkFlags flags;
  uint32_t setLayoutCount;
  const VkDescriptorSetLayout *pSetLayouts;
  uint32_t pushConstantRangeCount;
  const void *pPushConstantRanges;
} VkPipelineLayoutCreateInfo;

typedef struct {
  uint32_t sType;
  const void *pNext;
  VkFlags flags;
  uint32_t stage;
  VkShaderModule module;
  const char *pName;
  const void *pSpecializationInfo;
} VkPipelineShaderStageCreateInfo;

typedef struct {
  uint32_t sType;
  const void *pNext;
  VkFlags flags;
  VkPipelineShaderStageCreateInfo stage;
  VkPipelineLayout layout;
  VkPipeline basePipelineHandle;
  int32_t basePipelineIndex;
} VkComputePipelineCreateInfo;

typedef struct {
  uint32_t type;
  uint32_t descriptorCount;
} VkDescriptorPoolSize;

typedef struct {
  uint32_t sType;
  const void *pNext;
  VkFlags flags;
  uint32_t maxSets;
  uint32_t poolSizeCount;
  const VkDescriptorPoolSize *pPoolSizes;
} VkDescriptorPoolCreateInfo;

typedef struct {
  uint32_t sType;
  const void *pNext;
  VkDescriptorPool descriptorPool;
  uint32_t descriptorSetCount;
  const VkDescriptorSetLayout *pSetLayouts;
} VkDescriptorSetAllocateInfo;

typedef struct {
  VkBuffer buffer;
  VkDeviceSize offset;
  VkDeviceSize range;
} VkDescriptorBufferInfo;

typedef struct {
  uint32_t sType;
  const void *pNext;
  VkDescriptorSet dstSet;
  uint32_t dstBinding;
  uint32_t dstArrayElement;
  uint32_t descriptorCount;
  uint32_t descriptorType;
  const void *pImageInfo;
  const VkDescriptorBufferInfo *pBufferInfo;
  const void *pTexelBufferView;
} VkWriteDescriptorSet;

typedef struct {
  uint32_t sType;
  const void *pNext;
  VkFlags flags;
  uint32_t queueFamilyIndex;
} VkCommandPoolCreateInfo;

typedef struct {
  uint32_t sType;
  const void *pNext;
  VkCommandPool commandPool;
  uint32_t level;
  uint32_t commandBufferCount;
} VkCommandBufferAllocateInfo;

typedef struct {
  uint32_t sType;
  const void *pNext;
  VkFlags flags;
  const void *pInheritanceInfo;
} VkCommandBufferBeginInfo;

typedef struct {
  uint32_t sType;
  const void *pNext;
  uint32_t waitSemaphoreCount;
  const void *pWaitSemaphores;
  const void *pWaitDstStageMask;
  uint32_t commandBufferCount;
  const VkCommandBuffer *pCommandBuffers;
  uint32_t signalSemaphoreCount;
  const void *pSignalSemaphores;
} VkSubmitInfo;

static void print_skip(const char *reason) {
  printf("{\"skipped\":true,\"reason\":\"%s\"}\n", reason);
}

int main(int argc, char **argv) {
  if (argc < 2) {
    print_skip("usage: vk-compute <file.spv>");
    return 0;
  }
  FILE *f = fopen(argv[1], "rb");
  if (!f) {
    print_skip("cannot open spv");
    return 0;
  }
  fseek(f, 0, SEEK_END);
  long spvSizeLong = ftell(f);
  fseek(f, 0, SEEK_SET);
  if (spvSizeLong <= 0 || (spvSizeLong & 3) != 0) {
    fclose(f);
    print_skip("invalid spv size");
    return 0;
  }
  size_t spvSize = (size_t)spvSizeLong;
  uint32_t *spvCode = (uint32_t *)malloc(spvSize);
  if (!spvCode || fread(spvCode, 1, spvSize, f) != spvSize) {
    fclose(f);
    free(spvCode);
    print_skip("failed reading spv");
    return 0;
  }
  fclose(f);

  void *lib = dlopen("libvulkan.so.1", RTLD_NOW);
  if (!lib) {
    free(spvCode);
    print_skip("libvulkan.so.1 not available");
    return 0;
  }

  typedef PFN_vkVoidFunction (*PFN_vkGetInstanceProcAddr)(VkInstance, const char *);
  PFN_vkGetInstanceProcAddr vkGetInstanceProcAddr =
      (PFN_vkGetInstanceProcAddr)dlsym(lib, "vkGetInstanceProcAddr");
  if (!vkGetInstanceProcAddr) {
    free(spvCode);
    dlclose(lib);
    print_skip("vkGetInstanceProcAddr missing");
    return 0;
  }

  typedef VkResult (*PFN_vkCreateInstance)(const VkInstanceCreateInfo *, const void *, VkInstance *);
  PFN_vkCreateInstance vkCreateInstance =
      (PFN_vkCreateInstance)vkGetInstanceProcAddr(NULL, "vkCreateInstance");
  if (!vkCreateInstance) {
    free(spvCode);
    dlclose(lib);
    print_skip("vkCreateInstance missing");
    return 0;
  }

  VkApplicationInfo appInfo = {0};
  appInfo.sType = 0;
  appInfo.pApplicationName = "msx-vk-compute";
  appInfo.apiVersion = (1u << 22);

  VkInstanceCreateInfo instInfo = {0};
  instInfo.sType = 1;
  instInfo.pApplicationInfo = &appInfo;

  VkInstance instance = NULL;
  if (vkCreateInstance(&instInfo, NULL, &instance) != 0 || !instance) {
    free(spvCode);
    dlclose(lib);
    print_skip("vkCreateInstance failed");
    return 0;
  }

#define GET_INST(fn) PFN_##fn fn = (PFN_##fn)vkGetInstanceProcAddr(instance, #fn)
  typedef void (*PFN_vkDestroyInstance)(VkInstance, const void *);
  typedef VkResult (*PFN_vkEnumeratePhysicalDevices)(VkInstance, uint32_t *, VkPhysicalDevice *);
  typedef void (*PFN_vkGetPhysicalDeviceProperties)(VkPhysicalDevice, VkPhysicalDeviceProperties *);
  typedef void (*PFN_vkGetPhysicalDeviceQueueFamilyProperties)(VkPhysicalDevice, uint32_t *, VkQueueFamilyProperties *);
  typedef void (*PFN_vkGetPhysicalDeviceMemoryProperties)(VkPhysicalDevice, VkPhysicalDeviceMemoryProperties *);
  typedef VkResult (*PFN_vkCreateDevice)(VkPhysicalDevice, const VkDeviceCreateInfo *, const void *, VkDevice *);
  typedef PFN_vkVoidFunction (*PFN_vkGetDeviceProcAddr)(VkDevice, const char *);

  GET_INST(vkDestroyInstance);
  GET_INST(vkEnumeratePhysicalDevices);
  GET_INST(vkGetPhysicalDeviceProperties);
  GET_INST(vkGetPhysicalDeviceQueueFamilyProperties);
  GET_INST(vkGetPhysicalDeviceMemoryProperties);
  GET_INST(vkCreateDevice);
  GET_INST(vkGetDeviceProcAddr);

  uint32_t devCount = 0;
  vkEnumeratePhysicalDevices(instance, &devCount, NULL);
  if (devCount == 0) {
    vkDestroyInstance(instance, NULL);
    free(spvCode);
    dlclose(lib);
    print_skip("no Vulkan physical devices");
    return 0;
  }
  if (devCount > 16) devCount = 16;
  VkPhysicalDevice devs[16];
  vkEnumeratePhysicalDevices(instance, &devCount, devs);

  VkPhysicalDevice chosen = NULL;
  VkPhysicalDeviceProperties chosenProps;
  uint32_t chosenQF = 0;
  for (uint32_t i = 0; i < devCount; i++) {
    VkPhysicalDeviceProperties props;
    memset(&props, 0, sizeof(props));
    vkGetPhysicalDeviceProperties(devs[i], &props);

    uint32_t qfCount = 0;
    vkGetPhysicalDeviceQueueFamilyProperties(devs[i], &qfCount, NULL);
    if (qfCount == 0 || qfCount > 32) continue;
    VkQueueFamilyProperties qfs[32];
    vkGetPhysicalDeviceQueueFamilyProperties(devs[i], &qfCount, qfs);
    int compIdx = -1;
    for (uint32_t q = 0; q < qfCount; q++) {
      if (qfs[q].queueFlags & 0x00000002u) {
        compIdx = (int)q;
        break;
      }
    }
    if (compIdx < 0) continue;
    if (!chosen || props.vendorID == 0x8086u) {
      chosen = devs[i];
      chosenProps = props;
      chosenQF = (uint32_t)compIdx;
      if (props.vendorID == 0x8086u) break;
    }
  }

  if (!chosen) {
    vkDestroyInstance(instance, NULL);
    free(spvCode);
    dlclose(lib);
    print_skip("no Vulkan compute queue family");
    return 0;
  }

  float qPrio = 1.0f;
  VkDeviceQueueCreateInfo qInfo = {0};
  qInfo.sType = 2;
  qInfo.queueFamilyIndex = chosenQF;
  qInfo.queueCount = 1;
  qInfo.pQueuePriorities = &qPrio;

  VkDeviceCreateInfo devInfo = {0};
  devInfo.sType = 3;
  devInfo.queueCreateInfoCount = 1;
  devInfo.pQueueCreateInfos = &qInfo;

  VkDevice device = NULL;
  if (vkCreateDevice(chosen, &devInfo, NULL, &device) != 0 || !device) {
    vkDestroyInstance(instance, NULL);
    free(spvCode);
    dlclose(lib);
    print_skip("vkCreateDevice failed");
    return 0;
  }

#define GET_DEV(fn) PFN_##fn fn = (PFN_##fn)vkGetDeviceProcAddr(device, #fn)
  typedef void (*PFN_vkDestroyDevice)(VkDevice, const void *);
  typedef void (*PFN_vkGetDeviceQueue)(VkDevice, uint32_t, uint32_t, VkQueue *);
  typedef VkResult (*PFN_vkCreateBuffer)(VkDevice, const VkBufferCreateInfo *, const void *, VkBuffer *);
  typedef void (*PFN_vkDestroyBuffer)(VkDevice, VkBuffer, const void *);
  typedef void (*PFN_vkGetBufferMemoryRequirements)(VkDevice, VkBuffer, VkMemoryRequirements *);
  typedef VkResult (*PFN_vkAllocateMemory)(VkDevice, const VkMemoryAllocateInfo *, const void *, VkDeviceMemory *);
  typedef void (*PFN_vkFreeMemory)(VkDevice, VkDeviceMemory, const void *);
  typedef VkResult (*PFN_vkBindBufferMemory)(VkDevice, VkBuffer, VkDeviceMemory, VkDeviceSize);
  typedef VkResult (*PFN_vkMapMemory)(VkDevice, VkDeviceMemory, VkDeviceSize, VkDeviceSize, VkFlags, void **);
  typedef void (*PFN_vkUnmapMemory)(VkDevice, VkDeviceMemory);
  typedef VkResult (*PFN_vkCreateShaderModule)(VkDevice, const VkShaderModuleCreateInfo *, const void *, VkShaderModule *);
  typedef void (*PFN_vkDestroyShaderModule)(VkDevice, VkShaderModule, const void *);
  typedef VkResult (*PFN_vkCreateDescriptorSetLayout)(VkDevice, const VkDescriptorSetLayoutCreateInfo *, const void *, VkDescriptorSetLayout *);
  typedef void (*PFN_vkDestroyDescriptorSetLayout)(VkDevice, VkDescriptorSetLayout, const void *);
  typedef VkResult (*PFN_vkCreatePipelineLayout)(VkDevice, const VkPipelineLayoutCreateInfo *, const void *, VkPipelineLayout *);
  typedef void (*PFN_vkDestroyPipelineLayout)(VkDevice, VkPipelineLayout, const void *);
  typedef VkResult (*PFN_vkCreateComputePipelines)(VkDevice, VkPipelineCache, uint32_t, const VkComputePipelineCreateInfo *, const void *, VkPipeline *);
  typedef void (*PFN_vkDestroyPipeline)(VkDevice, VkPipeline, const void *);
  typedef VkResult (*PFN_vkCreateDescriptorPool)(VkDevice, const VkDescriptorPoolCreateInfo *, const void *, VkDescriptorPool *);
  typedef void (*PFN_vkDestroyDescriptorPool)(VkDevice, VkDescriptorPool, const void *);
  typedef VkResult (*PFN_vkAllocateDescriptorSets)(VkDevice, const VkDescriptorSetAllocateInfo *, VkDescriptorSet *);
  typedef void (*PFN_vkUpdateDescriptorSets)(VkDevice, uint32_t, const VkWriteDescriptorSet *, uint32_t, const void *);
  typedef VkResult (*PFN_vkCreateCommandPool)(VkDevice, const VkCommandPoolCreateInfo *, const void *, VkCommandPool *);
  typedef void (*PFN_vkDestroyCommandPool)(VkDevice, VkCommandPool, const void *);
  typedef VkResult (*PFN_vkAllocateCommandBuffers)(VkDevice, const VkCommandBufferAllocateInfo *, VkCommandBuffer *);
  typedef VkResult (*PFN_vkBeginCommandBuffer)(VkCommandBuffer, const VkCommandBufferBeginInfo *);
  typedef VkResult (*PFN_vkEndCommandBuffer)(VkCommandBuffer);
  typedef void (*PFN_vkCmdBindPipeline)(VkCommandBuffer, uint32_t, VkPipeline);
  typedef void (*PFN_vkCmdBindDescriptorSets)(VkCommandBuffer, uint32_t, VkPipelineLayout, uint32_t, uint32_t, const VkDescriptorSet *, uint32_t, const uint32_t *);
  typedef void (*PFN_vkCmdDispatch)(VkCommandBuffer, uint32_t, uint32_t, uint32_t);
  typedef VkResult (*PFN_vkQueueSubmit)(VkQueue, uint32_t, const VkSubmitInfo *, VkFence);
  typedef VkResult (*PFN_vkQueueWaitIdle)(VkQueue);

  GET_DEV(vkDestroyDevice);
  GET_DEV(vkGetDeviceQueue);
  GET_DEV(vkCreateBuffer);
  GET_DEV(vkDestroyBuffer);
  GET_DEV(vkGetBufferMemoryRequirements);
  GET_DEV(vkAllocateMemory);
  GET_DEV(vkFreeMemory);
  GET_DEV(vkBindBufferMemory);
  GET_DEV(vkMapMemory);
  GET_DEV(vkUnmapMemory);
  GET_DEV(vkCreateShaderModule);
  GET_DEV(vkDestroyShaderModule);
  GET_DEV(vkCreateDescriptorSetLayout);
  GET_DEV(vkDestroyDescriptorSetLayout);
  GET_DEV(vkCreatePipelineLayout);
  GET_DEV(vkDestroyPipelineLayout);
  GET_DEV(vkCreateComputePipelines);
  GET_DEV(vkDestroyPipeline);
  GET_DEV(vkCreateDescriptorPool);
  GET_DEV(vkDestroyDescriptorPool);
  GET_DEV(vkAllocateDescriptorSets);
  GET_DEV(vkUpdateDescriptorSets);
  GET_DEV(vkCreateCommandPool);
  GET_DEV(vkDestroyCommandPool);
  GET_DEV(vkAllocateCommandBuffers);
  GET_DEV(vkBeginCommandBuffer);
  GET_DEV(vkEndCommandBuffer);
  GET_DEV(vkCmdBindPipeline);
  GET_DEV(vkCmdBindDescriptorSets);
  GET_DEV(vkCmdDispatch);
  GET_DEV(vkQueueSubmit);
  GET_DEV(vkQueueWaitIdle);

  VkQueue queue = NULL;
  vkGetDeviceQueue(device, chosenQF, 0, &queue);

  VkBufferCreateInfo bufInfo = {0};
  bufInfo.sType = 12;
  bufInfo.size = 64;
  bufInfo.usage = 0x00000020u; /* STORAGE_BUFFER */
  bufInfo.sharingMode = 0;

  VkBuffer buf = 0;
  if (vkCreateBuffer(device, &bufInfo, NULL, &buf) != 0) {
    vkDestroyDevice(device, NULL);
    vkDestroyInstance(instance, NULL);
    free(spvCode);
    dlclose(lib);
    print_skip("vkCreateBuffer failed");
    return 0;
  }

  VkMemoryRequirements memReq = {0};
  vkGetBufferMemoryRequirements(device, buf, &memReq);

  VkPhysicalDeviceMemoryProperties memProps;
  memset(&memProps, 0, sizeof(memProps));
  vkGetPhysicalDeviceMemoryProperties(chosen, &memProps);
  int memIdx = -1;
  uint32_t wantFlags = 0x00000002u | 0x00000004u; /* HOST_VISIBLE | HOST_COHERENT */
  for (uint32_t m = 0; m < memProps.memoryTypeCount; m++) {
    if ((memReq.memoryTypeBits & (1u << m)) &&
        (memProps.memoryTypes[m].propertyFlags & wantFlags) == wantFlags) {
      memIdx = (int)m;
      break;
    }
  }
  if (memIdx < 0) {
    vkDestroyBuffer(device, buf, NULL);
    vkDestroyDevice(device, NULL);
    vkDestroyInstance(instance, NULL);
    free(spvCode);
    dlclose(lib);
    print_skip("no host-visible coherent memory type");
    return 0;
  }

  VkMemoryAllocateInfo allocInfo = {0};
  allocInfo.sType = 5;
  allocInfo.allocationSize = memReq.size;
  allocInfo.memoryTypeIndex = (uint32_t)memIdx;

  VkDeviceMemory mem = 0;
  if (vkAllocateMemory(device, &allocInfo, NULL, &mem) != 0) {
    vkDestroyBuffer(device, buf, NULL);
    vkDestroyDevice(device, NULL);
    vkDestroyInstance(instance, NULL);
    free(spvCode);
    dlclose(lib);
    print_skip("vkAllocateMemory failed");
    return 0;
  }
  vkBindBufferMemory(device, buf, mem, 0);

  void *mapped = NULL;
  vkMapMemory(device, mem, 0, 64, 0, &mapped);
  if (mapped) *(volatile int32_t *)mapped = -999999;
  vkUnmapMemory(device, mem);

  VkShaderModuleCreateInfo smInfo = {0};
  smInfo.sType = 16;
  smInfo.codeSize = spvSize;
  smInfo.pCode = spvCode;
  VkShaderModule sm = 0;
  if (vkCreateShaderModule(device, &smInfo, NULL, &sm) != 0) {
    vkFreeMemory(device, mem, NULL);
    vkDestroyBuffer(device, buf, NULL);
    vkDestroyDevice(device, NULL);
    vkDestroyInstance(instance, NULL);
    free(spvCode);
    dlclose(lib);
    print_skip("vkCreateShaderModule failed");
    return 0;
  }

  VkDescriptorSetLayoutBinding dslBind = {0};
  dslBind.binding = 0;
  dslBind.descriptorType = 7; /* STORAGE_BUFFER */
  dslBind.descriptorCount = 1;
  dslBind.stageFlags = 0x00000020u; /* COMPUTE */

  VkDescriptorSetLayoutCreateInfo dslInfo = {0};
  dslInfo.sType = 32;
  dslInfo.bindingCount = 1;
  dslInfo.pBindings = &dslBind;
  VkDescriptorSetLayout dsl = 0;
  vkCreateDescriptorSetLayout(device, &dslInfo, NULL, &dsl);

  VkPipelineLayoutCreateInfo plInfo = {0};
  plInfo.sType = 30;
  plInfo.setLayoutCount = 1;
  plInfo.pSetLayouts = &dsl;
  VkPipelineLayout pl = 0;
  vkCreatePipelineLayout(device, &plInfo, NULL, &pl);

  VkComputePipelineCreateInfo cpInfo = {0};
  cpInfo.sType = 29;
  cpInfo.stage.sType = 18;
  cpInfo.stage.stage = 0x00000020u;
  cpInfo.stage.module = sm;
  cpInfo.stage.pName = "main";
  cpInfo.layout = pl;
  VkPipeline pipe = 0;
  if (vkCreateComputePipelines(device, 0, 1, &cpInfo, NULL, &pipe) != 0) {
    vkDestroyPipelineLayout(device, pl, NULL);
    vkDestroyDescriptorSetLayout(device, dsl, NULL);
    vkDestroyShaderModule(device, sm, NULL);
    vkFreeMemory(device, mem, NULL);
    vkDestroyBuffer(device, buf, NULL);
    vkDestroyDevice(device, NULL);
    vkDestroyInstance(instance, NULL);
    free(spvCode);
    dlclose(lib);
    print_skip("vkCreateComputePipelines failed");
    return 0;
  }

  VkDescriptorPoolSize dpSize = {7, 1};
  VkDescriptorPoolCreateInfo dpInfo = {0};
  dpInfo.sType = 33;
  dpInfo.maxSets = 1;
  dpInfo.poolSizeCount = 1;
  dpInfo.pPoolSizes = &dpSize;
  VkDescriptorPool dpool = 0;
  vkCreateDescriptorPool(device, &dpInfo, NULL, &dpool);

  VkDescriptorSetAllocateInfo dsAlloc = {0};
  dsAlloc.sType = 34;
  dsAlloc.descriptorPool = dpool;
  dsAlloc.descriptorSetCount = 1;
  dsAlloc.pSetLayouts = &dsl;
  VkDescriptorSet dset = 0;
  vkAllocateDescriptorSets(device, &dsAlloc, &dset);

  VkDescriptorBufferInfo dbInfo = {buf, 0, 64};
  VkWriteDescriptorSet wds = {0};
  wds.sType = 35;
  wds.dstSet = dset;
  wds.dstBinding = 0;
  wds.descriptorCount = 1;
  wds.descriptorType = 7;
  wds.pBufferInfo = &dbInfo;
  vkUpdateDescriptorSets(device, 1, &wds, 0, NULL);

  VkCommandPoolCreateInfo cmdPoolInfo = {0};
  cmdPoolInfo.sType = 39;
  cmdPoolInfo.queueFamilyIndex = chosenQF;
  VkCommandPool cmdPool = 0;
  vkCreateCommandPool(device, &cmdPoolInfo, NULL, &cmdPool);

  VkCommandBufferAllocateInfo cmdAlloc = {0};
  cmdAlloc.sType = 40;
  cmdAlloc.commandPool = cmdPool;
  cmdAlloc.level = 0;
  cmdAlloc.commandBufferCount = 1;
  VkCommandBuffer cmd = NULL;
  vkAllocateCommandBuffers(device, &cmdAlloc, &cmd);

  VkCommandBufferBeginInfo beginInfo = {0};
  beginInfo.sType = 42;
  beginInfo.flags = 1; /* ONE_TIME_SUBMIT */
  vkBeginCommandBuffer(cmd, &beginInfo);
  vkCmdBindPipeline(cmd, 1, pipe);
  vkCmdBindDescriptorSets(cmd, 1, pl, 0, 1, &dset, 0, NULL);
  vkCmdDispatch(cmd, 1, 1, 1);
  vkEndCommandBuffer(cmd);

  VkSubmitInfo sub = {0};
  sub.sType = 4;
  sub.commandBufferCount = 1;
  sub.pCommandBuffers = &cmd;
  vkQueueSubmit(queue, 1, &sub, 0);
  vkQueueWaitIdle(queue);

  int32_t outVal = 0;
  mapped = NULL;
  vkMapMemory(device, mem, 0, 64, 0, &mapped);
  if (mapped) outVal = *(volatile int32_t *)mapped;
  vkUnmapMemory(device, mem);

  printf("{\"skipped\":false,\"deviceName\":\"%s\",\"vendorId\":\"0x%04x\",\"deviceId\":\"0x%04x\",\"result\":%d}\n",
         chosenProps.deviceName, chosenProps.vendorID, chosenProps.deviceID, outVal);

  vkDestroyCommandPool(device, cmdPool, NULL);
  vkDestroyDescriptorPool(device, dpool, NULL);
  vkDestroyPipeline(device, pipe, NULL);
  vkDestroyPipelineLayout(device, pl, NULL);
  vkDestroyDescriptorSetLayout(device, dsl, NULL);
  vkDestroyShaderModule(device, sm, NULL);
  vkFreeMemory(device, mem, NULL);
  vkDestroyBuffer(device, buf, NULL);
  vkDestroyDevice(device, NULL);
  vkDestroyInstance(instance, NULL);
  free(spvCode);
  dlclose(lib);
  return 0;
}
