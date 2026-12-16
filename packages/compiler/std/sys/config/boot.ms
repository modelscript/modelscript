// SPDX-License-Identifier: AGPL-3.0-or-later
// Architecture-Neutral Microkernel Boot Orchestrator & DI-Compatible Subsystem Wiring.
// Validates declarative KernelConfig, partitions caller-supplied work memory with zero stdAlloc,
// initializes PMM, Slab, CapObjectTable, CdtPool, MicroSched, & ServiceRegistry, and spawns each
// declared ServiceSpec in its own thread with an isolated CSpace holding ONLY its grants + Endpoint.
import { stdAlloc } from "../../alloc/arena";
import {
  SlabAllocator,
  slabAlloc,
  slabFree,
  slabInitAt,
  slabRequiredBytes,
  slabSetHal,
} from "../../alloc/slab";
import { ArchHal, halMmCreateRootVal } from "../arch/hal";
import {
  CAP_OBJ_ENDPOINT,
  CAP_OBJ_IRQ,
  CAP_OBJ_NOTIFICATION,
  CapObjectTable,
  capObjAlloc,
  capObjTableInitAt,
  capObjTableRequiredBytes,
} from "../cap/objects";
import {
  CSpace,
  CdtPool,
  cdtPoolInitAt,
  cdtPoolRequiredBytes,
  cspaceInitAt,
  cspaceMint,
  cspaceRequiredBytes,
} from "../cap/cspace";
import { CAP_ALL } from "../cap/rights";
import {
  KERR_INVAL,
  KERR_NOMEM,
  KERR_OK,
  PAGE_SIZE,
  memZero,
} from "../core/types";
import {
  Endpoint,
  IrqObject,
  Notification,
  ipcEndpointInit,
  irqObjectInit,
  notifInit,
} from "../micro/ipc";
import {
  MicroSched,
  microSchedInitAt,
  microSchedRequiredBytes,
  microThreadSpawn,
} from "../micro/sched";
import { PmmState, pmmStateInitAt, pmmStateRequiredBytes } from "../mm/pmm";
import {
  CFG_MIN_RAM_BYTES,
  KernelConfig,
  MEM_KIND_RAM,
  MemRegionSpec,
  ServiceCapGrant,
  ServiceSpec,
  validateKernelConfig,
} from "./config";
import {
  ServiceRegistry,
  registryInitAt,
  registryRegister,
  registryRequiredBytes,
} from "./registry";

const BOOT_SLAB_BACKING_BYTES: i32 = 16384;
const BOOT_REG_EXTRA_SLOTS: i32 = 32;
const BOOT_MIN_REG_SLOTS: i32 = 64;

export struct MicroKernel {
  halPtr: usize;
  cfgPtr: usize;
  pmmPtr: usize;
  slabPtr: usize;
  objTablePtr: usize;
  cdtPoolPtr: usize;
  schedPtr: usize;
  registryPtr: usize;
  kernelCSpacePtr: usize;
  serviceThreadIdsPtr: usize;
  serviceCSpacesPtr: usize;
  serviceCount: i32;
}

export struct KernelBootstrap {
  cfg: KernelConfig;
  hal: ArchHal;
  kernel: MicroKernel;
  workMemPtr: usize;
  workMemBytes: i32;
  status: i32;
}

let gLastMicroKernelPtr: usize = 0;

function align8I32(n: i32): i32 {
  let a: i32 = (n + 7) & ~7;
  return a < 8 ? 8 : a;
}

function align16I32(n: i32): i32 {
  let a: i32 = (n + 15) & ~15;
  return a < 16 ? 16 : a;
}

function alignUp16Usize(p: usize): usize {
  let mask: i64 = 15 as i64;
  let down: i64 = -16 as i64;
  return (((p as i64) + mask) & down) as usize;
}

function findPrimaryRamRegion(cfg: KernelConfig): usize {
  let bestPtr: usize = 0;
  let bestSize: usize = 0;
  for (let i: i32 = 0; i < cfg.regionCount; i++) {
    let rPtr: usize = cfg.regionsPtr + ((i * sizeof(MemRegionSpec)) as usize);
    let r: MemRegionSpec = changetype<MemRegionSpec>(rPtr);
    if (r.kind == MEM_KIND_RAM && r.sizeBytes >= CFG_MIN_RAM_BYTES) {
      if (r.sizeBytes > bestSize) {
        bestSize = r.sizeBytes;
        bestPtr = rPtr;
      }
    }
  }
  return bestPtr;
}

function computeRamPageCount(ramPtr: usize): i32 {
  if (ramPtr == 0) return 0;
  let r: MemRegionSpec = changetype<MemRegionSpec>(ramPtr);
  let pages: usize = r.sizeBytes / PAGE_SIZE;
  if (pages > (262144 as usize)) return 262144;
  return pages as i32;
}

export fn kernelBootRequiredBytes(cfgPtr: usize): i32 {
  if (validateKernelConfig(cfgPtr) != KERR_OK) return 0;
  let cfg: KernelConfig = changetype<KernelConfig>(cfgPtr);
  let ramPtr: usize = findPrimaryRamRegion(cfg);
  let ramPages: i32 = computeRamPageCount(ramPtr);
  let svcCount: i32 = cfg.serviceCount > 0 ? cfg.serviceCount : 0;
  let regCap: i32 = svcCount + BOOT_REG_EXTRA_SLOTS;
  if (regCap < BOOT_MIN_REG_SLOTS) regCap = BOOT_MIN_REG_SLOTS;

  let total: i32 = 16; // initial alignment slack
  total += align8I32(sizeof(MicroKernel));
  total += align8I32(pmmStateRequiredBytes(ramPages));
  total += align16I32(slabRequiredBytes());
  total += align16I32(BOOT_SLAB_BACKING_BYTES);
  total += align8I32(sizeof(CapObjectTable));
  total += align8I32(capObjTableRequiredBytes(cfg.caps.maxObjects));
  total += align8I32(sizeof(CdtPool));
  total += align8I32(cdtPoolRequiredBytes(cfg.caps.maxCdtNodes));
  total += align8I32(sizeof(CSpace));
  total += align8I32(cspaceRequiredBytes(cfg.caps.defaultCSpaceSlots));
  total += align8I32(microSchedRequiredBytes(cfg.sched.maxThreads));
  total += align8I32(registryRequiredBytes(regCap));
  total += align8I32((svcCount > 0 ? svcCount : 1) * 4);
  total += align8I32((svcCount > 0 ? svcCount : 1) * 8);

  let perSvcCsBytes: i32 =
    align8I32(sizeof(CSpace)) +
    align8I32(cspaceRequiredBytes(cfg.caps.defaultCSpaceSlots));
  total += svcCount * perSvcCsBytes;
  return total;
}

@unsafe
function allocServiceGrantObject(
  slabPtr: usize,
  halPtr: usize,
  gr: ServiceCapGrant,
  svcIdx: i32
): usize {
  if (gr.objKind == CAP_OBJ_ENDPOINT) {
    let epPtr: usize = slabAlloc(slabPtr, sizeof(Endpoint));
    if (epPtr != 0) ipcEndpointInit(epPtr);
    return epPtr;
  }
  if (gr.objKind == CAP_OBJ_NOTIFICATION) {
    let nPtr: usize = slabAlloc(slabPtr, sizeof(Notification));
    if (nPtr != 0) notifInit(nPtr);
    return nPtr;
  }
  if (gr.objKind == CAP_OBJ_IRQ) {
    let irqPtr: usize = slabAlloc(slabPtr, sizeof(IrqObject));
    if (irqPtr != 0) {
      irqObjectInit(irqPtr, gr.irqVec, 0 as usize, ((svcIdx + 1) as i64));
    }
    return irqPtr;
  }
  return gr.baseAddr;
}

@unsafe
export fn kernelBootFromConfig(
  cfgPtr: usize,
  halPtr: usize,
  workMemPtr: usize,
  workMemBytes: i32
): i32 {
  if (validateKernelConfig(cfgPtr) != KERR_OK) return KERR_INVAL;
  if (halPtr == 0 || workMemPtr == 0 || workMemBytes <= 0) return KERR_INVAL;

  let needed: i32 = kernelBootRequiredBytes(cfgPtr);
  if (needed <= 0 || workMemBytes < needed) return KERR_NOMEM;

  let cfg: KernelConfig = changetype<KernelConfig>(cfgPtr);
  let ramPtr: usize = findPrimaryRamRegion(cfg);
  if (ramPtr == 0) return KERR_INVAL;
  let ram: MemRegionSpec = changetype<MemRegionSpec>(ramPtr);
  let ramPages: i32 = computeRamPageCount(ramPtr);

  let cur: usize = alignUp16Usize(workMemPtr);
  let limit: usize = workMemPtr + (workMemBytes as usize);

  // 1. MicroKernel header
  let mkSize: i32 = align8I32(sizeof(MicroKernel));
  let mkPtr: usize = cur;
  cur += mkSize as usize;
  memZero(mkPtr, mkSize);

  // 2. Physical Memory Manager (PMM)
  let pmmBytes: i32 = align8I32(pmmStateRequiredBytes(ramPages));
  let pmmPtr: usize = cur;
  cur += pmmBytes as usize;
  pmmStateInitAt(pmmPtr, ram.basePhys, ramPages, halPtr);

  // 3. Slab Allocator + 16-byte aligned backing
  let slabHdrBytes: i32 = align16I32(slabRequiredBytes());
  let slabPtr: usize = cur;
  cur += slabHdrBytes as usize;
  let slabBackingPtr: usize = cur;
  cur += align16I32(BOOT_SLAB_BACKING_BYTES) as usize;
  slabInitAt(slabPtr, slabBackingPtr, BOOT_SLAB_BACKING_BYTES);
  slabSetHal(slabPtr, halPtr);

  // 4. Capability Object Table
  let objTblHdrBytes: i32 = align8I32(sizeof(CapObjectTable));
  let objTablePtr: usize = cur;
  cur += objTblHdrBytes as usize;
  let objTblMemBytes: i32 = align8I32(capObjTableRequiredBytes(cfg.caps.maxObjects));
  let objTblMemPtr: usize = cur;
  cur += objTblMemBytes as usize;
  capObjTableInitAt(objTablePtr, objTblMemPtr, cfg.caps.maxObjects);

  // 5. Capability Derivation Tree (CDT) Pool
  let cdtHdrBytes: i32 = align8I32(sizeof(CdtPool));
  let cdtPoolPtr: usize = cur;
  cur += cdtHdrBytes as usize;
  let cdtMemBytes: i32 = align8I32(cdtPoolRequiredBytes(cfg.caps.maxCdtNodes));
  let cdtMemPtr: usize = cur;
  cur += cdtMemBytes as usize;
  cdtPoolInitAt(cdtPoolPtr, cdtMemPtr, cfg.caps.maxCdtNodes);

  // 6. Root Kernel CSpace
  let csHdrBytes: i32 = align8I32(sizeof(CSpace));
  let csMemBytes: i32 = align8I32(cspaceRequiredBytes(cfg.caps.defaultCSpaceSlots));
  let kernelCSpacePtr: usize = cur;
  cur += csHdrBytes as usize;
  let kernelCSpaceMemPtr: usize = cur;
  cur += csMemBytes as usize;
  cspaceInitAt(
    kernelCSpacePtr,
    kernelCSpaceMemPtr,
    cfg.caps.defaultCSpaceSlots,
    objTablePtr,
    cdtPoolPtr
  );

  // 7. Microkernel SMP Scheduler
  let schedBytes: i32 = align8I32(microSchedRequiredBytes(cfg.sched.maxThreads));
  let schedPtr: usize = cur;
  cur += schedBytes as usize;
  microSchedInitAt(schedPtr, halPtr, cfg.sched.maxThreads, cfg.sched.smpCores);

  // 8. Incremental Salsa Service Registry
  let svcCount: i32 = cfg.serviceCount;
  let regCap: i32 = svcCount + BOOT_REG_EXTRA_SLOTS;
  if (regCap < BOOT_MIN_REG_SLOTS) regCap = BOOT_MIN_REG_SLOTS;
  let regBytes: i32 = align8I32(registryRequiredBytes(regCap));
  let regPtr: usize = cur;
  cur += regBytes as usize;
  registryInitAt(regPtr, regCap);

  // 9. Per-service thread ID & CSpace arrays
  let tidArrBytes: i32 = align8I32((svcCount > 0 ? svcCount : 1) * 4);
  let serviceThreadIdsPtr: usize = cur;
  cur += tidArrBytes as usize;
  memZero(serviceThreadIdsPtr, tidArrBytes);

  let csArrBytes: i32 = align8I32((svcCount > 0 ? svcCount : 1) * 8);
  let serviceCSpacesPtr: usize = cur;
  cur += csArrBytes as usize;
  memZero(serviceCSpacesPtr, csArrBytes);

  // 10. Spawn each declarative ServiceSpec with isolated CSpace (grants + endpoint only)
  for (let i: i32 = 0; i < svcCount; i++) {
    let svc: ServiceSpec = changetype<ServiceSpec>(
      cfg.servicesPtr + ((i * sizeof(ServiceSpec)) as usize)
    );

    if (cur + ((csHdrBytes + csMemBytes) as usize) > limit) {
      return KERR_NOMEM;
    }
    let svcCsPtr: usize = cur;
    cur += csHdrBytes as usize;
    let svcCsMemPtr: usize = cur;
    cur += csMemBytes as usize;
    cspaceInitAt(
      svcCsPtr,
      svcCsMemPtr,
      cfg.caps.defaultCSpaceSlots,
      objTablePtr,
      cdtPoolPtr
    );

    // Mint ONLY the service's declared ServiceCapGrant capabilities
    for (let g: i32 = 0; g < svc.grantCount; g++) {
      let gr: ServiceCapGrant = changetype<ServiceCapGrant>(
        svc.grantsPtr + ((g * sizeof(ServiceCapGrant)) as usize)
      );
      let gObjPtr: usize = allocServiceGrantObject(slabPtr, halPtr, gr, i);
      if (
        (gr.objKind == CAP_OBJ_ENDPOINT ||
          gr.objKind == CAP_OBJ_NOTIFICATION ||
          gr.objKind == CAP_OBJ_IRQ) &&
        gObjPtr == 0
      ) {
        return KERR_NOMEM;
      }
      let gObjId: i32 = capObjAlloc(
        objTablePtr,
        gr.objKind,
        gObjPtr,
        gr.baseAddr as i64,
        gr.sizeBytes as i64
      );
      if (gObjId < 0) return gObjId;
      let gCap: i32 = cspaceMint(
        svcCsPtr,
        gr.objKind,
        gObjId,
        gr.rights,
        (i + 1) as i64
      );
      if (gCap < 0) return gCap;
    }

    // Mint the service's own Endpoint capability
    let epPtr: usize = slabAlloc(slabPtr, sizeof(Endpoint));
    if (epPtr == 0) return KERR_NOMEM;
    ipcEndpointInit(epPtr);
    let epObjId: i32 = capObjAlloc(
      objTablePtr,
      CAP_OBJ_ENDPOINT,
      epPtr,
      (i + 1) as i64,
      0 as i64
    );
    if (epObjId < 0) {
      slabFree(slabPtr, epPtr);
      return epObjId;
    }
    let epCap: i32 = cspaceMint(
      svcCsPtr,
      CAP_OBJ_ENDPOINT,
      epObjId,
      CAP_ALL,
      (i + 1) as i64
    );
    if (epCap < 0) return epCap;

    let cpuId: i32 = svc.cpuAffinity >= 0 ? svc.cpuAffinity : (i % cfg.sched.smpCores);
    let aspaceRootPhys: usize = halMmCreateRootVal(halPtr);
    let tid: i32 = microThreadSpawn(
      schedPtr,
      cpuId,
      svc.priority,
      aspaceRootPhys,
      svcCsPtr
    );
    if (tid < 0) return tid;

    store<i32>(serviceThreadIdsPtr + ((i * 4) as usize), tid);
    store<i64>(serviceCSpacesPtr + ((i * 8) as usize), svcCsPtr as i64);

    let regRc: i32 = registryRegister(regPtr, svc.namePtr, svc.nameLen, epObjId, epCap);
    if (regRc < 0) return regRc;
  }

  let mk: MicroKernel = changetype<MicroKernel>(mkPtr);
  mk.halPtr = halPtr;
  mk.cfgPtr = cfgPtr;
  mk.pmmPtr = pmmPtr;
  mk.slabPtr = slabPtr;
  mk.objTablePtr = objTablePtr;
  mk.cdtPoolPtr = cdtPoolPtr;
  mk.schedPtr = schedPtr;
  mk.registryPtr = regPtr;
  mk.kernelCSpacePtr = kernelCSpacePtr;
  mk.serviceThreadIdsPtr = serviceThreadIdsPtr;
  mk.serviceCSpacesPtr = serviceCSpacesPtr;
  mk.serviceCount = svcCount;

  gLastMicroKernelPtr = mkPtr;
  return KERR_OK;
}

export fn kernelGetLastBooted(): usize {
  return gLastMicroKernelPtr;
}

@unsafe
export fn kernelServiceThreadId(mkPtr: usize, idx: i32): i32 {
  if (mkPtr == 0 || idx < 0) return -1;
  let mk: MicroKernel = changetype<MicroKernel>(mkPtr);
  if (idx >= mk.serviceCount || mk.serviceThreadIdsPtr == 0) return -1;
  return load<i32>(mk.serviceThreadIdsPtr + ((idx * 4) as usize));
}

@unsafe
export fn kernelServiceCSpace(mkPtr: usize, idx: i32): usize {
  if (mkPtr == 0 || idx < 0) return 0;
  let mk: MicroKernel = changetype<MicroKernel>(mkPtr);
  if (idx >= mk.serviceCount || mk.serviceCSpacesPtr == 0) return 0;
  return load<i64>(mk.serviceCSpacesPtr + ((idx * 8) as usize)) as usize;
}

// @Provide / @Module DI-compatible wrappers (compatible with passes/verify-di.ms)
export fn initMicroKernelBean(mkPtr: usize): void {
  if (mkPtr != 0) {
    gLastMicroKernelPtr = mkPtr;
  }
}

@unsafe
export fn provideMicroKernelAt(
  cfg: KernelConfig,
  hal: ArchHal,
  workMemPtr: usize,
  workMemBytes: i32
): MicroKernel {
  let cfgPtr: usize = cfg as usize;
  let halPtr: usize = hal as usize;
  let rc: i32 = kernelBootFromConfig(cfgPtr, halPtr, workMemPtr, workMemBytes);
  if (rc != KERR_OK) return changetype<MicroKernel>(0 as usize);
  let mkPtr: usize = alignUp16Usize(workMemPtr);
  return changetype<MicroKernel>(mkPtr);
}

@unsafe
export fn provideMicroKernel(cfg: KernelConfig, hal: ArchHal): MicroKernel {
  let cfgPtr: usize = cfg as usize;
  let halPtr: usize = hal as usize;
  let need: i32 = kernelBootRequiredBytes(cfgPtr);
  if (need <= 0 || halPtr == 0) return changetype<MicroKernel>(0 as usize);
  let workMemPtr: usize = stdAlloc(need + 16);
  return provideMicroKernelAt(cfg, hal, workMemPtr, need + 16);
}

@unsafe
export fn provideKernelBootstrap(cfg: KernelConfig, hal: ArchHal): KernelBootstrap {
  let cfgPtr: usize = cfg as usize;
  let halPtr: usize = hal as usize;
  let bsPtr: usize = stdAlloc(sizeof(KernelBootstrap));
  let bs: KernelBootstrap = changetype<KernelBootstrap>(bsPtr);
  bs.cfg = cfg;
  bs.hal = hal;
  let need: i32 = kernelBootRequiredBytes(cfgPtr);
  if (need <= 0 || halPtr == 0) {
    bs.workMemPtr = 0;
    bs.workMemBytes = 0;
    bs.kernel = changetype<MicroKernel>(0 as usize);
    bs.status = KERR_INVAL;
    return bs;
  }
  let workMemPtr: usize = stdAlloc(need + 16);
  let rc: i32 = kernelBootFromConfig(cfgPtr, halPtr, workMemPtr, need + 16);
  bs.workMemPtr = workMemPtr;
  bs.workMemBytes = need + 16;
  bs.status = rc;
  bs.kernel = rc == KERR_OK
    ? changetype<MicroKernel>(alignUp16Usize(workMemPtr))
    : changetype<MicroKernel>(0 as usize);
  return bs;
}

@unsafe
export fn provideServiceRegistry(): ServiceRegistry {
  let regPtr: usize = registryInitAt(stdAlloc(registryRequiredBytes(BOOT_MIN_REG_SLOTS)), BOOT_MIN_REG_SLOTS);
  return changetype<ServiceRegistry>(regPtr);
}
