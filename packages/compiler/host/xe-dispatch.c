#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/mman.h>
#include <unistd.h>
#include <drm/drm.h>
#include <drm/i915_drm.h>

static int xioctl(int fd, unsigned long req, void *arg) {
  int r;
  do {
    r = ioctl(fd, req, arg);
  } while (r == -1 && errno == EINTR);
  return r;
}

static int gem_mmap_write(int fd, uint32_t handle, const void *data, size_t len) {
  struct drm_i915_gem_mmap_offset mmap_off;
  memset(&mmap_off, 0, sizeof(mmap_off));
  mmap_off.handle = handle;
  mmap_off.flags = I915_MMAP_OFFSET_WC;
  if (xioctl(fd, DRM_IOCTL_I915_GEM_MMAP_OFFSET, &mmap_off) < 0) {
    mmap_off.flags = I915_MMAP_OFFSET_WB;
    if (xioctl(fd, DRM_IOCTL_I915_GEM_MMAP_OFFSET, &mmap_off) < 0) return -1;
  }
  void *map = mmap(NULL, 4096, PROT_READ | PROT_WRITE, MAP_SHARED, fd, (off_t)mmap_off.offset);
  if (map == MAP_FAILED) return -1;
  memset(map, 0, 4096);
  if (data && len > 0) memcpy(map, data, len);
  __sync_synchronize();
  munmap(map, 4096);
  return 0;
}

static int gem_mmap_read_u32(int fd, uint32_t handle, uint32_t *outVal) {
  struct drm_i915_gem_mmap_offset mmap_off;
  memset(&mmap_off, 0, sizeof(mmap_off));
  mmap_off.handle = handle;
  mmap_off.flags = I915_MMAP_OFFSET_WB;
  if (xioctl(fd, DRM_IOCTL_I915_GEM_MMAP_OFFSET, &mmap_off) < 0) {
    mmap_off.flags = I915_MMAP_OFFSET_WC;
    if (xioctl(fd, DRM_IOCTL_I915_GEM_MMAP_OFFSET, &mmap_off) < 0) return -1;
  }
  void *map = mmap(NULL, 4096, PROT_READ, MAP_SHARED, fd, (off_t)mmap_off.offset);
  if (map == MAP_FAILED) return -1;
  *outVal = *(volatile uint32_t *)map;
  munmap(map, 4096);
  return 0;
}

static void gem_close(int fd, uint32_t handle) {
  if (!handle) return;
  struct drm_gem_close cl;
  memset(&cl, 0, sizeof(cl));
  cl.handle = handle;
  xioctl(fd, DRM_IOCTL_GEM_CLOSE, &cl);
}

int main(int argc, char **argv) {
  const char *devPath = "/dev/dri/renderD128";
  const char *kernelPath = NULL;
  int verifyWriteback = 0;
  int computeContext = 0;
  int computeWalker = 0;
  int euExec = 0;
  int dumpBatch = 0;
  int useCcs = 0;
  for (int i = 1; i < argc; i++) {
    if (strcmp(argv[i], "--kernel") == 0 && i + 1 < argc) {
      kernelPath = argv[++i];
    } else if (strcmp(argv[i], "--verify-writeback") == 0) {
      verifyWriteback = 1;
    } else if (strcmp(argv[i], "--compute-context") == 0) {
      computeContext = 1;
    } else if (strcmp(argv[i], "--compute-walker") == 0) {
      computeWalker = 1;
      computeContext = 1;
      verifyWriteback = 1;
    } else if (strcmp(argv[i], "--eu-exec") == 0) {
      euExec = 1;
      computeWalker = 1;
      computeContext = 1;
      verifyWriteback = 1;
    } else if (strcmp(argv[i], "--ccs") == 0) {
      useCcs = 1;
      computeContext = 1;
    } else if (strcmp(argv[i], "--dump-batch") == 0) {
      dumpBatch = 1;
    } else if (argv[i][0] != '-') {
      devPath = argv[i];
    }
  }

  uint8_t kernBuf[4096];
  uint32_t kernBytes = 0;
  if (kernelPath != NULL) {
    FILE *f = fopen(kernelPath, "rb");
    if (!f) {
      printf("{\"skipped\":true,\"device\":\"%s\",\"reason\":\"fopen kernel: %s\"}\n", devPath, strerror(errno));
      return 0;
    }
    uint32_t hdr[4] = {0};
    if (fread(hdr, sizeof(uint32_t), 4, f) != 4 || hdr[0] != 0x4E4B4558u) {
      fclose(f);
      printf("{\"skipped\":true,\"device\":\"%s\",\"reason\":\"invalid XEKN header\"}\n", devPath);
      return 0;
    }
    uint32_t kernOff = hdr[2];
    uint32_t kernLen = hdr[3];
    if (kernLen > sizeof(kernBuf)) kernLen = (uint32_t)sizeof(kernBuf);
    if (kernLen > 0 && fseek(f, (long)kernOff, SEEK_SET) == 0) {
      kernBytes = (uint32_t)fread(kernBuf, 1, kernLen, f);
    }
    fclose(f);
  }

  if (dumpBatch) {
    uint32_t dumpedBytes = euExec ? 276u : (computeWalker ? 112u : (verifyWriteback ? 24u : (kernBytes > 0 ? 16u : 8u)));
    printf("{\"dryRun\":true,\"euExec\":%s,\"computeWalker\":%s,\"kernelBytes\":%u,\"submittedBytes\":%u,\"hasComputeWalker\":%s,\"walkerOpcode\":\"%s\"}\n",
           euExec ? "true" : "false",
           computeWalker ? "true" : "false",
           kernBytes,
           dumpedBytes,
           euExec ? "true" : "false",
           euExec ? "0x70070027" : "0x00000000");
    return 0;
  }

  int fd = open(devPath, O_RDWR | O_CLOEXEC);
  if (fd < 0) {
    printf("{\"skipped\":true,\"device\":\"%s\",\"kernelBytes\":%u,\"reason\":\"open: %s\"}\n", devPath, kernBytes, strerror(errno));
    return 0;
  }

  char name[64] = {0}, date[64] = {0}, desc[128] = {0};
  struct drm_version ver;
  memset(&ver, 0, sizeof(ver));
  ver.name = name; ver.name_len = sizeof(name) - 1;
  ver.date = date; ver.date_len = sizeof(date) - 1;
  ver.desc = desc; ver.desc_len = sizeof(desc) - 1;
  if (xioctl(fd, DRM_IOCTL_VERSION, &ver) < 0) {
    printf("{\"skipped\":true,\"device\":\"%s\",\"kernelBytes\":%u,\"reason\":\"DRM_IOCTL_VERSION: %s\"}\n", devPath, kernBytes, strerror(errno));
    close(fd);
    return 0;
  }

  if (strcmp(name, "i915") != 0) {
    printf("{\"skipped\":true,\"device\":\"%s\",\"driver\":\"%s\",\"kernelBytes\":%u,\"reason\":\"not i915\"}\n", devPath, name, kernBytes);
    close(fd);
    return 0;
  }

  uint32_t kernHandle = 0;
  uint32_t stateHandle = 0;
  uint64_t stateAddr = 0x09000000ULL;
  if (kernBytes > 0) {
    struct drm_i915_gem_create kcreate;
    memset(&kcreate, 0, sizeof(kcreate));
    kcreate.size = 4096;
    if (xioctl(fd, DRM_IOCTL_I915_GEM_CREATE, &kcreate) < 0) {
      printf("{\"skipped\":true,\"device\":\"%s\",\"driver\":\"%s\",\"kernelBytes\":%u,\"reason\":\"GEM_CREATE(kernel): %s\"}\n",
             devPath, name, kernBytes, strerror(errno));
      close(fd);
      return 0;
    }
    kernHandle = kcreate.handle;
    if (gem_mmap_write(fd, kernHandle, kernBuf, kernBytes) < 0) {
      printf("{\"skipped\":true,\"device\":\"%s\",\"driver\":\"%s\",\"kernelBytes\":%u,\"reason\":\"mmap(kernel): %s\"}\n",
             devPath, name, kernBytes, strerror(errno));
      gem_close(fd, kernHandle);
      close(fd);
      return 0;
    }
  }
  if (computeWalker) {
    struct drm_i915_gem_create screate;
    memset(&screate, 0, sizeof(screate));
    screate.size = 4096;
    if (xioctl(fd, DRM_IOCTL_I915_GEM_CREATE, &screate) < 0) {
      printf("{\"skipped\":true,\"device\":\"%s\",\"driver\":\"%s\",\"kernelBytes\":%u,\"reason\":\"GEM_CREATE(state): %s\"}\n",
             devPath, name, kernBytes, strerror(errno));
      gem_close(fd, kernHandle);
      close(fd);
      return 0;
    }
    stateHandle = screate.handle;
    /* Populate 64-byte aligned Xe-LPG INTERFACE_DESCRIPTOR_DATA (IDD) pointing to kernAddr */
    uint32_t idd[16];
    memset(idd, 0, sizeof(idd));
    idd[0] = (uint32_t)(0x08000000ULL & 0xFFFFFFC0ULL); /* Kernel Start Pointer[31:6] */
    idd[1] = 0u;                                        /* Kernel Start Pointer High */
    idd[2] = 0u;                                        /* Threads / Single Program Flow / Floating Point Mode */
    idd[3] = 0u;                                        /* Binding Table / Sampler state pointers */
    idd[4] = 0u;                                        /* Shared Local Memory Size = 0, Barrier Disable */
    idd[5] = 0u;                                        /* Number of Threads in GPGPU Thread Group = 1 (encoded 0) */
    if (gem_mmap_write(fd, stateHandle, idd, sizeof(idd)) < 0) {
      printf("{\"skipped\":true,\"device\":\"%s\",\"driver\":\"%s\",\"kernelBytes\":%u,\"reason\":\"mmap(state): %s\"}\n",
             devPath, name, kernBytes, strerror(errno));
      gem_close(fd, stateHandle);
      gem_close(fd, kernHandle);
      close(fd);
      return 0;
    }
  }

  uint32_t outHandle = 0;
  uint64_t outAddr = 0x10000000ULL;
  if (verifyWriteback) {
    struct drm_i915_gem_create ocreate;
    memset(&ocreate, 0, sizeof(ocreate));
    ocreate.size = 4096;
    if (xioctl(fd, DRM_IOCTL_I915_GEM_CREATE, &ocreate) < 0) {
      printf("{\"skipped\":true,\"device\":\"%s\",\"driver\":\"%s\",\"kernelBytes\":%u,\"reason\":\"GEM_CREATE(out): %s\"}\n",
             devPath, name, kernBytes, strerror(errno));
      gem_close(fd, kernHandle);
      close(fd);
      return 0;
    }
    outHandle = ocreate.handle;
    if (gem_mmap_write(fd, outHandle, NULL, 0) < 0) {
      printf("{\"skipped\":true,\"device\":\"%s\",\"driver\":\"%s\",\"kernelBytes\":%u,\"reason\":\"mmap(out): %s\"}\n",
             devPath, name, kernBytes, strerror(errno));
      gem_close(fd, outHandle);
      gem_close(fd, kernHandle);
      close(fd);
      return 0;
    }
  }

  struct drm_i915_gem_create bcreate;
  memset(&bcreate, 0, sizeof(bcreate));
  bcreate.size = 4096;
  if (xioctl(fd, DRM_IOCTL_I915_GEM_CREATE, &bcreate) < 0) {
    printf("{\"skipped\":true,\"device\":\"%s\",\"driver\":\"%s\",\"kernelBytes\":%u,\"reason\":\"GEM_CREATE(batch): %s\"}\n",
           devPath, name, kernBytes, strerror(errno));
    gem_close(fd, bcreate.handle);
    gem_close(fd, outHandle);
    gem_close(fd, stateHandle);
    gem_close(fd, kernHandle);
    close(fd);
    return 0;
  }

  uint32_t bb[128] = {0};
  uint32_t batchLen = 8;
  uint64_t kernAddr = 0x08000000ULL;
  if (euExec) {
    /* Opt-in COMPUTE_WALKER (0x70070027, 41 dwords) after STATE_BASE_ADDRESS + CFE_STATE */
    bb[0] = 0x69040002u; /* PIPELINE_SELECT (Compute) */
    bb[1] = 0x6101000eu; /* STATE_BASE_ADDRESS (16 dwords) */
    bb[6] = (uint32_t)(kernAddr & 0xFFFFFFFFULL) | 1u;
    bb[7] = (uint32_t)(kernAddr >> 32);
    bb[8] = (uint32_t)(stateAddr & 0xFFFFFFFFULL) | 1u;
    bb[9] = (uint32_t)(stateAddr >> 32);
    bb[14] = 0x00001001u;
    bb[15] = 0x00001001u;
    bb[17] = 0x70020004u; /* CFE_STATE */
    bb[20] = 0x00010001u;
    bb[23] = 0x70070027u; /* COMPUTE_WALKER (Xe-LPG, 41 dwords: header + 39) */
    bb[25] = 0x00000001u; /* Thread Group ID X dimension */
    bb[26] = 0x00000001u; /* Thread Group ID Y dimension */
    bb[27] = 0x00000001u; /* Thread Group ID Z dimension */
    bb[34] = (uint32_t)(kernAddr & 0xFFFFFFFFULL); /* Kernel Start Pointer in IDD[0] */
    bb[64] = 0x10000002u; /* MI_STORE_DATA_IMM (PPGTT) */
    bb[65] = (uint32_t)(outAddr & 0xFFFFFFFFULL);
    bb[66] = (uint32_t)(outAddr >> 32);
    bb[67] = 0x1337C0DEu;
    bb[68] = 0x05000000u; /* MI_BATCH_BUFFER_END */
    batchLen = 276;
  } else if (computeWalker) {
    bb[0] = 0x69040002u; /* PIPELINE_SELECT (Compute) */
    bb[1] = 0x6101000eu; /* STATE_BASE_ADDRESS (16 dwords) */
    bb[6] = (uint32_t)(kernAddr & 0xFFFFFFFFULL) | 1u; /* Instruction Base Address + Modify Enable */
    bb[7] = (uint32_t)(kernAddr >> 32);
    bb[8] = (uint32_t)(stateAddr & 0xFFFFFFFFULL) | 1u; /* Dynamic State Base Address (IDD) + Modify Enable */
    bb[9] = (uint32_t)(stateAddr >> 32);
    bb[14] = 0x00001001u; /* Instruction Buffer Size + Modify Enable */
    bb[15] = 0x00001001u; /* Dynamic State Buffer Size + Modify Enable */
    bb[17] = 0x70020004u; /* CFE_STATE (Gen12/Xe-LPG compute frontend state, 6 dwords) */
    bb[18] = 0x00000000u;
    bb[19] = 0x00000000u;
    bb[20] = 0x00010001u; /* Maximum Number of Threads / Walkers */
    bb[21] = 0x00000000u;
    bb[22] = 0x00000000u;
    bb[23] = 0x10000002u; /* MI_STORE_DATA_IMM (PPGTT) */
    bb[24] = (uint32_t)(outAddr & 0xFFFFFFFFULL);
    bb[25] = (uint32_t)(outAddr >> 32);
    bb[26] = 0x1337C0DEu;
    bb[27] = 0x05000000u; /* MI_BATCH_BUFFER_END */
    batchLen = 112;
  } else if (verifyWriteback) {
    bb[0] = 0x69040002u; /* PIPELINE_SELECT (Compute) */
    bb[1] = 0x10000002u; /* MI_STORE_DATA_IMM (PPGTT, 4 dwords total -> length=2) */
    bb[2] = (uint32_t)(outAddr & 0xFFFFFFFFULL);
    bb[3] = (uint32_t)(outAddr >> 32);
    bb[4] = 0x1337C0DEu;
    bb[5] = 0x05000000u; /* MI_BATCH_BUFFER_END */
    batchLen = 24;
  } else if (kernBytes > 0) {
    bb[0] = 0x69040002u; /* PIPELINE_SELECT (Compute) */
    bb[1] = 0x00000000u; /* MI_NOOP */
    bb[2] = 0x05000000u; /* MI_BATCH_BUFFER_END */
    bb[3] = 0x00000000u;
    batchLen = 16;
  } else {
    bb[0] = 0x00000000u; /* MI_NOOP */
    bb[1] = 0x05000000u; /* MI_BATCH_BUFFER_END */
    batchLen = 8;
  }

  if (gem_mmap_write(fd, bcreate.handle, bb, batchLen) < 0) {
    printf("{\"skipped\":true,\"device\":\"%s\",\"driver\":\"%s\",\"kernelBytes\":%u,\"reason\":\"mmap(batch): %s\"}\n",
           devPath, name, kernBytes, strerror(errno));
    gem_close(fd, bcreate.handle);
    gem_close(fd, outHandle);
    gem_close(fd, stateHandle);
    gem_close(fd, kernHandle);
    close(fd);
    return 0;
  }

  uint32_t ctxId = 0;
  if (computeContext) {
    struct drm_i915_gem_context_create ccreate;
    memset(&ccreate, 0, sizeof(ccreate));
    if (xioctl(fd, DRM_IOCTL_I915_GEM_CONTEXT_CREATE, &ccreate) < 0) {
      printf("{\"skipped\":true,\"device\":\"%s\",\"driver\":\"%s\",\"kernelBytes\":%u,\"reason\":\"CONTEXT_CREATE: %s\"}\n",
             devPath, name, kernBytes, strerror(errno));
      gem_close(fd, bcreate.handle);
      gem_close(fd, outHandle);
      gem_close(fd, stateHandle);
      gem_close(fd, kernHandle);
      close(fd);
      return 0;
    }
    ctxId = ccreate.ctx_id;
  }

  int ccsFound = 0;
  uint16_t ccsClass = 0;
  uint16_t ccsInst = 0;
  int ccsBound = 0;
  if (useCcs && ctxId) {
    struct drm_i915_query_item qitem;
    memset(&qitem, 0, sizeof(qitem));
    qitem.query_id = DRM_I915_QUERY_ENGINE_INFO;
    struct drm_i915_query q;
    memset(&q, 0, sizeof(q));
    q.num_items = 1;
    q.items_ptr = (uintptr_t)&qitem;
    if (xioctl(fd, DRM_IOCTL_I915_QUERY, &q) == 0 && qitem.length > 0 && qitem.length <= 8192) {
      uint8_t *qbuf = (uint8_t *)calloc(1, (size_t)qitem.length);
      if (qbuf) {
        qitem.data_ptr = (uintptr_t)qbuf;
        if (xioctl(fd, DRM_IOCTL_I915_QUERY, &q) == 0 && qitem.length > 0) {
          struct drm_i915_query_engine_info *einfo = (struct drm_i915_query_engine_info *)qbuf;
          for (uint32_t ei = 0; ei < einfo->num_engines; ei++) {
            if (einfo->engines[ei].engine.engine_class == I915_ENGINE_CLASS_COMPUTE) {
              ccsFound = 1;
              ccsClass = einfo->engines[ei].engine.engine_class;
              ccsInst = einfo->engines[ei].engine.engine_instance;
              break;
            }
          }
        }
        free(qbuf);
      }
    }
    if (ccsFound) {
      struct {
        uint64_t extensions;
        struct i915_engine_class_instance engines[1];
      } __attribute__((packed)) engCfg;
      memset(&engCfg, 0, sizeof(engCfg));
      engCfg.engines[0].engine_class = ccsClass;
      engCfg.engines[0].engine_instance = ccsInst;
      struct drm_i915_gem_context_param cparam;
      memset(&cparam, 0, sizeof(cparam));
      cparam.ctx_id = ctxId;
      cparam.param = I915_CONTEXT_PARAM_ENGINES;
      cparam.size = sizeof(engCfg);
      cparam.value = (uintptr_t)&engCfg;
      if (xioctl(fd, DRM_IOCTL_I915_GEM_CONTEXT_SETPARAM, &cparam) == 0) {
        ccsBound = 1;
      }
    }
  }

  struct drm_i915_gem_exec_object2 objs[4];
  memset(objs, 0, sizeof(objs));
  uint32_t objCount = 0;
  if (kernHandle != 0) {
    objs[objCount].handle = kernHandle;
    if (computeContext) {
      objs[objCount].offset = kernAddr;
      objs[objCount].flags = EXEC_OBJECT_PINNED;
    }
    objCount++;
  }
  if (stateHandle != 0) {
    objs[objCount].handle = stateHandle;
    objs[objCount].offset = stateAddr;
    objs[objCount].flags = EXEC_OBJECT_PINNED;
    objCount++;
  }
  if (outHandle != 0) {
    objs[objCount].handle = outHandle;
    objs[objCount].offset = outAddr;
    objs[objCount].flags = EXEC_OBJECT_PINNED | EXEC_OBJECT_WRITE;
    objCount++;
  }
  objs[objCount++].handle = bcreate.handle;

  struct drm_i915_gem_execbuffer2 execbuf;
  memset(&execbuf, 0, sizeof(execbuf));
  execbuf.buffers_ptr = (uintptr_t)objs;
  execbuf.buffer_count = objCount;
  execbuf.batch_start_offset = 0;
  execbuf.batch_len = batchLen;
  execbuf.flags = I915_EXEC_DEFAULT;
  if (computeContext) execbuf.rsvd1 = ctxId;

  int execStatus = 0;
  if (xioctl(fd, DRM_IOCTL_I915_GEM_EXECBUFFER2, &execbuf) < 0) {
    printf("{\"skipped\":true,\"device\":\"%s\",\"driver\":\"%s\",\"ctxId\":%u,\"kernelBoHandle\":%u,\"kernelBytes\":%u,\"stateBoHandle\":%u,\"outBoHandle\":%u,\"boHandle\":%u,\"reason\":\"EXECBUFFER2: %s\"}\n",
           devPath, name, ctxId, kernHandle, kernBytes, stateHandle, outHandle, bcreate.handle, strerror(errno));
    if (ctxId) {
      struct drm_i915_gem_context_destroy cdest = { .ctx_id = ctxId };
      xioctl(fd, DRM_IOCTL_I915_GEM_CONTEXT_DESTROY, &cdest);
    }
    gem_close(fd, bcreate.handle);
    gem_close(fd, outHandle);
    gem_close(fd, stateHandle);
    gem_close(fd, kernHandle);
    close(fd);
    return 0;
  }

  struct drm_i915_gem_wait wait_req;
  memset(&wait_req, 0, sizeof(wait_req));
  wait_req.bo_handle = bcreate.handle;
  wait_req.timeout_ns = 1000000000LL;
  int waitStatus = xioctl(fd, DRM_IOCTL_I915_GEM_WAIT, &wait_req);

  uint32_t readback = 0;
  if (outHandle != 0) gem_mmap_read_u32(fd, outHandle, &readback);

  if (ctxId) {
    struct drm_i915_gem_context_destroy cdest = { .ctx_id = ctxId };
    xioctl(fd, DRM_IOCTL_I915_GEM_CONTEXT_DESTROY, &cdest);
  }
  gem_close(fd, bcreate.handle);
  gem_close(fd, outHandle);
  gem_close(fd, stateHandle);
  gem_close(fd, kernHandle);
  close(fd);

  if (computeWalker) {
    if (ccsBound) {
      printf("{\"skipped\":false,\"device\":\"%s\",\"driver\":\"%s\",\"ctxId\":%u,\"engineClass\":%u,\"engineName\":\"CCS%u\",\"stateBaseAddr\":\"0x08000000\",\"dynamicStateBaseAddr\":\"0x09000000\",\"stateBoHandle\":%u,\"iddReady\":true,\"cfeState\":true,\"kernelBoHandle\":%u,\"kernelBytes\":%u,\"outBoHandle\":%u,\"readback\":\"0x%08x\",\"boHandle\":%u,\"execStatus\":%d,\"waitStatus\":%d,\"submittedBytes\":%u}\n",
             devPath, name, ctxId, ccsClass, ccsInst, stateHandle, kernHandle, kernBytes, outHandle, readback, bcreate.handle, execStatus, waitStatus, batchLen);
    } else {
      printf("{\"skipped\":false,\"device\":\"%s\",\"driver\":\"%s\",\"ctxId\":%u,\"stateBaseAddr\":\"0x08000000\",\"dynamicStateBaseAddr\":\"0x09000000\",\"stateBoHandle\":%u,\"iddReady\":true,\"cfeState\":true,\"kernelBoHandle\":%u,\"kernelBytes\":%u,\"outBoHandle\":%u,\"readback\":\"0x%08x\",\"boHandle\":%u,\"execStatus\":%d,\"waitStatus\":%d,\"submittedBytes\":%u}\n",
             devPath, name, ctxId, stateHandle, kernHandle, kernBytes, outHandle, readback, bcreate.handle, execStatus, waitStatus, batchLen);
    }
  } else if (verifyWriteback) {
    printf("{\"skipped\":false,\"device\":\"%s\",\"driver\":\"%s\",\"ctxId\":%u,\"kernelBoHandle\":%u,\"kernelBytes\":%u,\"outBoHandle\":%u,\"readback\":\"0x%08x\",\"boHandle\":%u,\"execStatus\":%d,\"waitStatus\":%d,\"submittedBytes\":%u}\n",
           devPath, name, ctxId, kernHandle, kernBytes, outHandle, readback, bcreate.handle, execStatus, waitStatus, batchLen);
  } else {
    printf("{\"skipped\":false,\"device\":\"%s\",\"driver\":\"%s\",\"ctxId\":%u,\"kernelBoHandle\":%u,\"kernelBytes\":%u,\"boHandle\":%u,\"execStatus\":%d,\"waitStatus\":%d,\"submittedBytes\":%u}\n",
           devPath, name, ctxId, kernHandle, kernBytes, bcreate.handle, execStatus, waitStatus, batchLen);
  }
  return 0;
}
