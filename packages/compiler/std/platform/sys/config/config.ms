// SPDX-License-Identifier: AGPL-3.0-or-later
// Strongly Typed Declarative Kernel Configuration & Validation.
// Zero magic scattered constants; validates memory layout (W^X, non-overlap, RAM >= 64KB),
// SMP/scheduler bounds, capability policy bounds, I/O ring power-of-two bounds, and service grants.
import { align8I32 } from "../../../core/num";
import {
  KERR_INVAL,
  KERR_NOSPC,
  KERR_OK,
  isPowerOfTwoI32,
  memZero,
  mmFlagsValidWx,
} from "../core/types";

export const KERNEL_CONFIG_MAGIC: i32 = 0x4D534B43; // "MSKC"
export const KERNEL_CONFIG_VERSION: i32 = 1;

// Physical Memory Region Kinds
export const MEM_KIND_RAM: i32 = 1;
export const MEM_KIND_MMIO: i32 = 2;
export const MEM_KIND_RESERVED: i32 = 3;

// Capability Object Kinds (aligned with std/platform/sys/cap/objects.ms without coupling)
export const CAP_KIND_NONE: i32 = 0;
export const CAP_KIND_ENDPOINT: i32 = 1;
export const CAP_KIND_NOTIFICATION: i32 = 2;
export const CAP_KIND_VMO: i32 = 3;
export const CAP_KIND_FRAME: i32 = 3;
export const CAP_KIND_ASPACE: i32 = 4;
export const CAP_KIND_THREAD: i32 = 5;
export const CAP_KIND_IRQ: i32 = 6;
export const CAP_KIND_MMIO: i32 = 7;
export const CAP_KIND_IORING: i32 = 8;
export const CAP_KIND_UNTYPED: i32 = 9;

// Capability Rights Bitmask (aligned with std/platform/sys/cap/rights.ms)
export const CAP_RIGHT_READ: i32 = 1;
export const CAP_RIGHT_WRITE: i32 = 2;
export const CAP_RIGHT_EXEC: i32 = 4;
export const CAP_RIGHT_SEND: i32 = 8;
export const CAP_RIGHT_RECV: i32 = 16;
export const CAP_RIGHT_MAP: i32 = 32;
export const CAP_RIGHT_GRANT: i32 = 64;
export const CAP_RIGHT_DERIVE: i32 = 128;
export const CAP_RIGHT_REVOKE: i32 = 256;
export const CAP_RIGHT_IRQ_ACK: i32 = 512;
export const CAP_RIGHT_WAIT: i32 = 1024;
export const CAP_RIGHT_ALL: i32 = 0x7FF;

// Validation & Default Policy Constants
export const CFG_MIN_RAM_BYTES: usize = 65536usize;
export const CFG_MIN_SMP_CORES: i32 = 1;
export const CFG_MAX_SMP_CORES: i32 = 8;
export const CFG_MIN_THREADS: i32 = 4;
export const CFG_MAX_THREADS: i32 = 256;
export const CFG_MIN_PRIOS: i32 = 1;
export const CFG_MAX_PRIOS: i32 = 64;
export const CFG_MIN_QUANTUM_US: i32 = 100;
export const CFG_MAX_QUANTUM_US: i32 = 1000000;
export const CFG_MIN_CSPACE_SLOTS: i32 = 16;
export const CFG_MIN_CAP_OBJECTS: i32 = 32;
export const CFG_MIN_CDT_NODES: i32 = 32;
export const CFG_MIN_IORING_POW2: i32 = 2;
export const CFG_MAX_IORING_POW2: i32 = 4096;
export const CFG_MIN_REG_BUFS: i32 = 0;

export const CFG_MAX_REGIONS: i32 = 64;
export const CFG_MAX_SERVICES: i32 = 64;
export const CFG_MAX_GRANTS: i32 = 64;
export const CPU_AFFINITY_ANY: i32 = -1;

export const CFG_DEFAULT_THREADS: i32 = 64;
export const CFG_DEFAULT_PRIOS: i32 = 32;
export const CFG_DEFAULT_QUANTUM_US: i32 = 10000;
export const CFG_DEFAULT_SMP_CORES: i32 = 1;
export const CFG_DEFAULT_MAX_OBJECTS: i32 = 128;
export const CFG_DEFAULT_MAX_CDT_NODES: i32 = 256;
export const CFG_DEFAULT_CSPACE_SLOTS: i32 = 32;
export const CFG_DEFAULT_SQ_POW2: i32 = 16;
export const CFG_DEFAULT_CQ_POW2: i32 = 16;
export const CFG_DEFAULT_MAX_REG_BUFS: i32 = 16;

export struct MemRegionSpec {
  basePhys: usize;
  sizeBytes: usize;
  kind: i32;
  mmFlags: i32;
}

export struct SchedPolicySpec {
  maxThreads: i32;
  maxPrios: i32;
  quantumUs: i32;
  smpCores: i32;
}

export struct CapPolicySpec {
  maxObjects: i32;
  maxCdtNodes: i32;
  defaultCSpaceSlots: i32;
}

export struct IoRingPolicySpec {
  defaultSqPow2: i32;
  defaultCqPow2: i32;
  maxRegBufs: i32;
}

export struct ServiceCapGrant {
  objKind: i32;
  baseAddr: usize;
  sizeBytes: usize;
  irqVec: i32;
  rights: i32;
}

export struct ServiceSpec {
  namePtr: usize;
  nameLen: i32;
  priority: i32;
  cpuAffinity: i32;
  grantCount: i32;
  grantsPtr: usize;
  entryPtr: usize;
}

export struct KernelConfig {
  magic: i32;
  version: i32;
  regionCount: i32;
  regionsPtr: usize;
  sched: SchedPolicySpec;
  caps: CapPolicySpec;
  ioRing: IoRingPolicySpec;
  serviceCount: i32;
  servicesPtr: usize;
}

export function kernelConfigStructBytes(): i32 {
  return align8I32(sizeof(KernelConfig)) +
    align8I32(sizeof(SchedPolicySpec)) +
    align8I32(sizeof(CapPolicySpec)) +
    align8I32(sizeof(IoRingPolicySpec));
}

export function kernelConfigRequiredBytes(maxRegions: i32, maxServices: i32): i32 {
  let rCap: i32 = maxRegions if maxRegions > 0 else 1;
  let sCap: i32 = maxServices if maxServices > 0 else 1;
  return kernelConfigStructBytes() +
    align8I32(rCap * sizeof(MemRegionSpec)) +
    align8I32(sCap * sizeof(ServiceSpec));
}

export function schedPolicyDefaultAt(memPtr: usize): usize {
  if (memPtr == 0) return 0;
  let s: SchedPolicySpec = (memPtr as SchedPolicySpec);
  s.maxThreads = CFG_DEFAULT_THREADS;
  s.maxPrios = CFG_DEFAULT_PRIOS;
  s.quantumUs = CFG_DEFAULT_QUANTUM_US;
  s.smpCores = CFG_DEFAULT_SMP_CORES;
  return memPtr;
}

export function capPolicyDefaultAt(memPtr: usize): usize {
  if (memPtr == 0) return 0;
  let c: CapPolicySpec = (memPtr as CapPolicySpec);
  c.maxObjects = CFG_DEFAULT_MAX_OBJECTS;
  c.maxCdtNodes = CFG_DEFAULT_MAX_CDT_NODES;
  c.defaultCSpaceSlots = CFG_DEFAULT_CSPACE_SLOTS;
  return memPtr;
}

export function ioRingPolicyDefaultAt(memPtr: usize): usize {
  if (memPtr == 0) return 0;
  let io: IoRingPolicySpec = (memPtr as IoRingPolicySpec);
  io.defaultSqPow2 = CFG_DEFAULT_SQ_POW2;
  io.defaultCqPow2 = CFG_DEFAULT_CQ_POW2;
  io.maxRegBufs = CFG_DEFAULT_MAX_REG_BUFS;
  return memPtr;
}

export function kernelConfigDefaultAt(cfgPtr: usize, regionsPtr: usize, servicesPtr: usize): usize {
  if (cfgPtr == 0) return 0;
  memZero(cfgPtr, kernelConfigStructBytes());
  let offSched: i32 = align8I32(sizeof(KernelConfig));
  let offCaps: i32 = offSched + align8I32(sizeof(SchedPolicySpec));
  let offIo: i32 = offCaps + align8I32(sizeof(CapPolicySpec));

  let schedPtr: usize = cfgPtr + (offSched as usize);
  let capsPtr: usize = cfgPtr + (offCaps as usize);
  let ioPtr: usize = cfgPtr + (offIo as usize);

  schedPolicyDefaultAt(schedPtr);
  capPolicyDefaultAt(capsPtr);
  ioRingPolicyDefaultAt(ioPtr);

  let cfg: KernelConfig = (cfgPtr as KernelConfig);
  cfg.magic = KERNEL_CONFIG_MAGIC;
  cfg.version = KERNEL_CONFIG_VERSION;
  cfg.regionCount = 0;
  cfg.regionsPtr = regionsPtr;
  cfg.sched = (schedPtr as SchedPolicySpec);
  cfg.caps = (capsPtr as CapPolicySpec);
  cfg.ioRing = (ioPtr as IoRingPolicySpec);
  cfg.serviceCount = 0;
  cfg.servicesPtr = servicesPtr;
  return cfgPtr;
}

export function kernelConfigDefaultBufferAt(memPtr: usize, maxRegions: i32, maxServices: i32): usize {
  if (memPtr == 0 || maxRegions <= 0) return 0;
  let hdrBytes: i32 = kernelConfigStructBytes();
  let regionsPtr: usize = memPtr + (hdrBytes as usize);
  let regBytes: i32 = align8I32(maxRegions * sizeof(MemRegionSpec));
  let servicesPtr: usize = (regionsPtr + (regBytes as usize)) if maxServices > 0 else 0;
  memZero(regionsPtr, regBytes);
  if (servicesPtr != 0) {
    memZero(servicesPtr, align8I32(maxServices * sizeof(ServiceSpec)));
  }
  return kernelConfigDefaultAt(memPtr, regionsPtr, servicesPtr);
}

export function kernelConfigAddRegion(
  cfgPtr: usize,
  basePhys: usize,
  sizeBytes: usize,
  kind: i32,
  mmFlags: i32
): i32 {
  if (cfgPtr == 0) return KERR_INVAL;
  let cfg: KernelConfig = (cfgPtr as KernelConfig);
  if (cfg.regionsPtr == 0) return KERR_INVAL;
  if (cfg.regionCount < 0 || cfg.regionCount >= CFG_MAX_REGIONS) return KERR_NOSPC;
  let idx: i32 = cfg.regionCount;
  let rPtr: usize = cfg.regionsPtr + ((idx * sizeof(MemRegionSpec)) as usize);
  let r: MemRegionSpec = (rPtr as MemRegionSpec);
  r.basePhys = basePhys;
  r.sizeBytes = sizeBytes;
  r.kind = kind;
  r.mmFlags = mmFlags;
  cfg.regionCount = idx + 1;
  return idx;
}

export function kernelConfigGetRegion(cfgPtr: usize, idx: i32): usize {
  if (cfgPtr == 0 || idx < 0) return 0;
  let cfg: KernelConfig = (cfgPtr as KernelConfig);
  if (cfg.regionsPtr == 0 || idx >= cfg.regionCount) return 0;
  return cfg.regionsPtr + ((idx * sizeof(MemRegionSpec)) as usize);
}

export function kernelConfigAddService(
  cfgPtr: usize,
  namePtr: usize,
  nameLen: i32,
  priority: i32,
  cpuAffinity: i32,
  grantsPtr: usize,
  entryPtr: usize
): i32 {
  if (cfgPtr == 0) return KERR_INVAL;
  let cfg: KernelConfig = (cfgPtr as KernelConfig);
  if (cfg.servicesPtr == 0) return KERR_INVAL;
  if (cfg.serviceCount < 0 || cfg.serviceCount >= CFG_MAX_SERVICES) return KERR_NOSPC;
  let idx: i32 = cfg.serviceCount;
  let sPtr: usize = cfg.servicesPtr + ((idx * sizeof(ServiceSpec)) as usize);
  let svc: ServiceSpec = (sPtr as ServiceSpec);
  svc.namePtr = namePtr;
  svc.nameLen = nameLen;
  svc.priority = priority;
  svc.cpuAffinity = cpuAffinity;
  svc.grantCount = 0;
  svc.grantsPtr = grantsPtr;
  svc.entryPtr = entryPtr;
  cfg.serviceCount = idx + 1;
  return idx;
}

export function kernelConfigGetService(cfgPtr: usize, idx: i32): usize {
  if (cfgPtr == 0 || idx < 0) return 0;
  let cfg: KernelConfig = (cfgPtr as KernelConfig);
  if (cfg.servicesPtr == 0 || idx >= cfg.serviceCount) return 0;
  return cfg.servicesPtr + ((idx * sizeof(ServiceSpec)) as usize);
}

export function serviceAddGrant(
  svcPtr: usize,
  objKind: i32,
  baseAddr: usize,
  sizeBytes: usize,
  irqVec: i32,
  rights: i32
): i32 {
  if (svcPtr == 0) return KERR_INVAL;
  let svc: ServiceSpec = (svcPtr as ServiceSpec);
  if (svc.grantsPtr == 0) return KERR_INVAL;
  if (svc.grantCount < 0 || svc.grantCount >= CFG_MAX_GRANTS) return KERR_NOSPC;
  let idx: i32 = svc.grantCount;
  let gPtr: usize = svc.grantsPtr + ((idx * sizeof(ServiceCapGrant)) as usize);
  let gr: ServiceCapGrant = (gPtr as ServiceCapGrant);
  gr.objKind = objKind;
  gr.baseAddr = baseAddr;
  gr.sizeBytes = sizeBytes;
  gr.irqVec = irqVec;
  gr.rights = rights;
  svc.grantCount = idx + 1;
  return idx;
}

export function validateKernelConfig(cfgPtr: usize): i32 {
  if (cfgPtr == 0) return KERR_INVAL;
  let cfg: KernelConfig = (cfgPtr as KernelConfig);
  if (cfg.magic != KERNEL_CONFIG_MAGIC || cfg.version != KERNEL_CONFIG_VERSION) {
    return KERR_INVAL;
  }

  // Validate memory regions
  if (cfg.regionCount <= 0 || cfg.regionCount > CFG_MAX_REGIONS || cfg.regionsPtr == 0) {
    return KERR_INVAL;
  }
  let ram64kCount: i32 = 0;
  for (let i: i32 = 0; i < cfg.regionCount; i++) {
    let ri: MemRegionSpec = ((cfg.regionsPtr + ((i * sizeof(MemRegionSpec)) as usize)) as MemRegionSpec);
    if (ri.sizeBytes == (0usize)) return KERR_INVAL;
    let endI: usize = ri.basePhys + ri.sizeBytes;
    if (endI <= ri.basePhys) return KERR_INVAL;
    if (ri.kind != MEM_KIND_RAM && ri.kind != MEM_KIND_MMIO && ri.kind != MEM_KIND_RESERVED) {
      return KERR_INVAL;
    }
    if (!mmFlagsValidWx(ri.mmFlags)) return KERR_INVAL;
    if (ri.kind == MEM_KIND_RAM && ri.sizeBytes >= CFG_MIN_RAM_BYTES) {
      ram64kCount += 1;
    }
    for (let j: i32 = i + 1; j < cfg.regionCount; j++) {
      let rj: MemRegionSpec = ((cfg.regionsPtr + ((j * sizeof(MemRegionSpec)) as usize)) as MemRegionSpec);
      let endJ: usize = rj.basePhys + rj.sizeBytes;
      if (endJ <= rj.basePhys) return KERR_INVAL;
      if (ri.basePhys < endJ && rj.basePhys < endI) {
        return KERR_INVAL;
      }
    }
  }
  if (ram64kCount <= 0) return KERR_INVAL;

  // Validate scheduler policy
  if ((cfg.sched as usize) == 0) return KERR_INVAL;
  let sched: SchedPolicySpec = cfg.sched;
  if (sched.smpCores < CFG_MIN_SMP_CORES || sched.smpCores > CFG_MAX_SMP_CORES) {
    return KERR_INVAL;
  }
  if (sched.maxThreads < CFG_MIN_THREADS || sched.maxThreads > CFG_MAX_THREADS) {
    return KERR_INVAL;
  }
  if (sched.maxPrios < CFG_MIN_PRIOS || sched.maxPrios > CFG_MAX_PRIOS) {
    return KERR_INVAL;
  }
  if (sched.quantumUs < CFG_MIN_QUANTUM_US || sched.quantumUs > CFG_MAX_QUANTUM_US) {
    return KERR_INVAL;
  }

  // Validate capability policy
  if ((cfg.caps as usize) == 0) return KERR_INVAL;
  let caps: CapPolicySpec = cfg.caps;
  if (caps.defaultCSpaceSlots < CFG_MIN_CSPACE_SLOTS) return KERR_INVAL;
  if (caps.maxObjects < CFG_MIN_CAP_OBJECTS) return KERR_INVAL;
  if (caps.maxCdtNodes < CFG_MIN_CDT_NODES) return KERR_INVAL;

  // Validate I/O ring policy
  if ((cfg.ioRing as usize) == 0) return KERR_INVAL;
  let ioRing: IoRingPolicySpec = cfg.ioRing;
  if (!isPowerOfTwoI32(ioRing.defaultSqPow2) || ioRing.defaultSqPow2 < CFG_MIN_IORING_POW2 || ioRing.defaultSqPow2 > CFG_MAX_IORING_POW2) {
    return KERR_INVAL;
  }
  if (!isPowerOfTwoI32(ioRing.defaultCqPow2) || ioRing.defaultCqPow2 < CFG_MIN_IORING_POW2 || ioRing.defaultCqPow2 > CFG_MAX_IORING_POW2) {
    return KERR_INVAL;
  }
  if (ioRing.maxRegBufs < CFG_MIN_REG_BUFS) return KERR_INVAL;

  // Validate declarative service specifications & capability grants
  if (cfg.serviceCount < 0 || cfg.serviceCount > CFG_MAX_SERVICES) return KERR_INVAL;
  if (cfg.serviceCount > 0 && cfg.servicesPtr == 0) return KERR_INVAL;
  for (let i: i32 = 0; i < cfg.serviceCount; i++) {
    let svc: ServiceSpec = ((cfg.servicesPtr + ((i * sizeof(ServiceSpec)) as usize)) as ServiceSpec);
    if (svc.namePtr == 0 || svc.nameLen <= 0) return KERR_INVAL;
    if (svc.priority < 0 || svc.priority >= sched.maxPrios) return KERR_INVAL;
    if (svc.cpuAffinity != CPU_AFFINITY_ANY && (svc.cpuAffinity < 0 || svc.cpuAffinity >= sched.smpCores)) {
      return KERR_INVAL;
    }
    if (svc.grantCount < 0 || svc.grantCount > CFG_MAX_GRANTS) return KERR_INVAL;
    if (svc.grantCount > 0 && svc.grantsPtr == 0) return KERR_INVAL;
    for (let g: i32 = 0; g < svc.grantCount; g++) {
      let gr: ServiceCapGrant = ((svc.grantsPtr + ((g * sizeof(ServiceCapGrant)) as usize)) as ServiceCapGrant);
      if (gr.objKind <= CAP_KIND_NONE) return KERR_INVAL;
      if (gr.rights == 0) return KERR_INVAL;
      if ((gr.objKind == CAP_KIND_FRAME || gr.objKind == CAP_KIND_UNTYPED) && gr.sizeBytes == (0usize)) {
        return KERR_INVAL;
      }
    }
  }

  return KERR_OK;
}
