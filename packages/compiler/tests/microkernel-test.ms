// SPDX-License-Identifier: AGPL-3.0-or-later
// Comprehensive Microkernel Verification Suite (Stream H).
// Exercises all 7 microkernel pillars on wasm_sim ArchHal + KernelConfig + DI boot:
//   1. Slab & ARC reclamation (10,000 cycles, drop callbacks, Result/Option)
//   2. PMM + VMO + AddressSpace W^X + UserMem fault safety & teardown
//   3. Capability Security (CSpace, CDT derivation, monotonic attenuation, syscall checks, IPC transfer, cascading revoke)
//   4. SMP MicroSched (2 CPUs) + nested irqSpinLockSave/Restore + Endpoint/Notification/IrqObject
//   5. Unified Async I/O (IoRing batched/fixed-buf/linked/cancel/timeout + @async CoroFrame IoReactor)
//   6. Declarative KernelConfig validation + Salsa ServiceRegistry memoization & selective invalidation
//   7. User-Space Servers End-to-End (blk_server <-> fs_server <-> net_server <-> client over Endpoint + Vmo + IoRing)

import { host_print, stdAlloc, stdArenaInit } from "../std/alloc/arena";
import { Option, Result, optNone, optSome, resErr, resOk } from "../std/core/result";
import {
  slabAlloc,
  slabFree,
  slabInitAt,
  slabLiveBytes,
  slabLiveCount,
  slabRequiredBytes,
} from "../std/alloc/slab";
import {
  __ms_arc_atomic_retain,
  arcAllocSlab,
  arcReleaseSlab,
  arcStrongCount,
  arcWeakCount,
} from "../std/alloc/arc-rt";
import {
  KERR_BADCAP,
  KERR_CANCELED,
  KERR_FAULT,
  KERR_INVAL,
  KERR_OK,
  KERR_PERM,
  KERR_REVOKED,
  KERR_TIMEDOUT,
  MM_EXEC,
  MM_READ,
  MM_USER,
  MM_WRITE,
  PAGE_SIZE,
  alignUpPage,
  memZero,
} from "../std/sys/core/types";
import {
  ArchHal,
  halIrqRestore,
  halMmSwitchRoot,
  halMmTranslate,
} from "../std/sys/arch/hal";
import {
  WasmSimHalState,
  provideWasmSimHal,
  wasmSimAdvanceTimeNs,
  wasmSimSetCpuId,
} from "../std/sys/arch/wasm_sim";
import {
  pmmFrameAllocContiguous,
  pmmFrameFree,
  pmmFrameIncRef,
  pmmFrameRefCount,
  pmmFreePageCount,
} from "../std/sys/mm/pmm";
import {
  AddressSpace,
  aspaceCreate,
  aspaceDestroy,
  aspaceMapVmo,
  vmoCreate,
  vmoDestroy,
  vmoPhysAt,
  vmoRead,
  vmoWrite,
} from "../std/sys/mm/vmo";
import { userCopyFrom, userCopyTo } from "../std/sys/mm/user_mem";
import {
  CAP_ALL,
  CAP_DERIVE,
  CAP_EXEC,
  CAP_IRQ_ACK,
  CAP_MAP,
  CAP_READ,
  CAP_RECV,
  CAP_REVOKE,
  CAP_SEND,
  CAP_WAIT,
  CAP_WRITE,
} from "../std/sys/cap/rights";
import {
  CAP_OBJ_ENDPOINT,
  CAP_OBJ_IORING,
  CAP_OBJ_IRQ,
  CAP_OBJ_NOTIFICATION,
  CAP_OBJ_VMO,
  capObjAlloc,
} from "../std/sys/cap/objects";
import {
  CSpace,
  CapSlot,
  cspaceDerive,
  cspaceInitAt,
  cspaceLookup,
  cspaceMint,
  cspaceRequiredBytes,
  cspaceRevoke,
} from "../std/sys/cap/cspace";
import {
  IrqSpinLock,
  irqSpinInit,
  irqSpinLockSave,
  irqSpinUnlockRestore,
} from "../std/sys/rtos/sync_smp";
import {
  TH_READY,
  microSchedCurrentTid,
  microSchedTick,
  microSchedThreadPtr,
  microThreadSpawn,
  MicroThread,
} from "../std/sys/micro/sched";
import {
  Endpoint,
  IpcMessage,
  IrqObject,
  Notification,
  ipcCall,
  ipcEndpointInit,
  ipcRecv,
  ipcSend,
  irqHandleTrap,
  irqObjectInit,
  notifInit,
  notifWait,
} from "../std/sys/micro/ipc";
import {
  MSYS_CAP_REVOKE,
  MSYS_IPC_CALL,
  MSYS_IPC_RECV,
  MSYS_IPC_REPLY,
  MSYS_IRQ_ACK,
  microSyscallDispatch,
} from "../std/sys/micro/syscall";
import {
  IORING_CQE_F_LINKED,
  IORING_OP_BLK_READ,
  IORING_OP_BLK_WRITE,
  IORING_OP_CANCEL,
  IORING_OP_NET_RX,
  IORING_OP_NET_TX,
  IORING_OP_NOP,
  IORING_OP_READ_BUF,
  IORING_OP_TIMEOUT,
  IOSQE_FIXED_BUF,
  IOSQE_IO_LINK,
  IoBatchItemCtx,
  IoCqe,
  IoSqe,
  ioRingInitAt,
  ioRingPendingCq,
  ioRingPopCqe,
  ioRingProcessBatch,
  ioRingPushSqe,
  ioRingRegisterBuf,
  ioRingRequiredBytes,
} from "../std/sys/io/io_uring";
import {
  CORO_PENDING,
  CORO_READY,
  CoroFrame,
  coroComplete,
  coroIsReady,
  coroResult,
  coroSetState,
  coroState,
  reactorCompletedCount,
  reactorInitAt,
  reactorReapTask,
  reactorRequiredBytes,
  reactorSpawnInit,
  reactorSubmitOp,
  reactorTaskResult,
  reactorTick,
} from "../std/sys/io/reactor";
import {
  KernelConfig,
  MEM_KIND_MMIO,
  MEM_KIND_RAM,
  kernelConfigAddRegion,
  kernelConfigAddService,
  kernelConfigDefaultBufferAt,
  kernelConfigRequiredBytes,
  validateKernelConfig,
} from "../std/sys/config/config";
import {
  ServiceEndpointEntry,
  registryActiveCount,
  registryCacheHits,
  registryInitAt,
  registryRecomputes,
  registryRegister,
  registryRequiredBytes,
  registryResolve,
  registryUnregister,
} from "../std/sys/config/registry";
import {
  MicroKernel,
  kernelGetLastBooted,
  provideMicroKernel,
} from "../std/sys/config/boot";
import {
  VirtioMmioDev,
  virtioMmioRingBytes,
} from "../std/sys/drv/virtio_mmio";
import {
  BLK_OP_INFO,
  blkServerHandleIpcOnce,
  blkServerInitAt,
  blkServerProcessIoRing,
  blkServerRegister,
  blkServerRequiredBytes,
  blkServerSetCaps,
} from "../std/sys/servers/blk_server";
import {
  FS_OP_CLOSE,
  FS_OP_FLUSH_BLK,
  FS_OP_LOAD_BLK,
  FS_OP_OPEN,
  FS_OP_READ,
  FS_OP_WRITE,
  FS_O_CREAT,
  FS_O_RDONLY,
  FS_O_RDWR,
  fsServerHandleIpcOnce,
  fsServerInitAt,
  fsServerPollPendingBlk,
  fsServerRequiredBytes,
} from "../std/sys/servers/fs_server";
import {
  NET_OP_RECV_UDP,
  NET_OP_SEND_UDP,
  netServerHandleIpcOnce,
  netServerInitAt,
  netServerProcessIoRing,
  netServerRequiredBytes,
  netServerSetCaps,
} from "../std/sys/servers/net_server";
import { netBuildUdpPacket, netParseUdpPayload } from "../std/net/netstack";

function klog(msg: ptr<u8>, len: i32): void {
  host_print(msg as usize, len);
  let nl: usize = stdAlloc(4);
  store<u8>(nl, 10 as u8);
  host_print(nl, 1);
}

fn failStep(code: i32): i32 {
  let buf: usize = stdAlloc(32);
  store<u8>(buf + 0, 70 as u8);  // 'F'
  store<u8>(buf + 1, 65 as u8);  // 'A'
  store<u8>(buf + 2, 73 as u8);  // 'I'
  store<u8>(buf + 3, 76 as u8);  // 'L'
  store<u8>(buf + 4, 32 as u8);  // ' '
  let d2: i32 = (code / 100) % 10;
  let d1: i32 = (code / 10) % 10;
  let d0: i32 = code % 10;
  store<u8>(buf + 5, (48 + d2) as u8);
  store<u8>(buf + 6, (48 + d1) as u8);
  store<u8>(buf + 7, (48 + d0) as u8);
  store<u8>(buf + 8, 10 as u8);
  host_print(buf, 9);
  return code;
}

@Provide
fn provideTestKernelConfig(): KernelConfig {
  let cfgBytes: i32 = kernelConfigRequiredBytes(4, 4);
  let cfgMem: usize = stdAlloc(cfgBytes);
  let cfgPtr: usize = kernelConfigDefaultBufferAt(cfgMem, 4, 4);
  let cfg: KernelConfig = changetype<KernelConfig>(cfgPtr);

  let ramBytes: usize = 512 * 1024;
  let ramBase: usize = alignUpPage(stdAlloc((ramBytes as i32) + 4096));
  kernelConfigAddRegion(cfgPtr, ramBase, ramBytes, MEM_KIND_RAM, MM_READ | MM_WRITE);
  kernelConfigAddRegion(cfgPtr, 0x10000000 as usize, 4096 as usize, MEM_KIND_MMIO, MM_READ | MM_WRITE);

  cfg.sched.smpCores = 2;
  cfg.sched.maxThreads = 32;
  cfg.caps.maxObjects = 128;
  cfg.caps.maxCdtNodes = 256;
  cfg.caps.defaultCSpaceSlots = 32;
  cfg.ioRing.defaultSqPow2 = 16;
  cfg.ioRing.defaultCqPow2 = 16;
  cfg.ioRing.maxRegBufs = 8;

  kernelConfigAddService(cfgPtr, "blk_svc" as usize, 7, 24, 0, 0 as usize, 0 as usize);
  kernelConfigAddService(cfgPtr, "fs_svc" as usize, 6, 22, 1, 0 as usize, 0 as usize);
  kernelConfigAddService(cfgPtr, "net_svc" as usize, 7, 20, -1, 0 as usize, 0 as usize);
  return cfg;
}

@Provide
fn provideTestBootKernel(cfg: KernelConfig, hal: ArchHal): MicroKernel {
  return provideMicroKernel(cfg, hal);
}

// --- Pillar 1 helpers ---
let gArcDropCount: i32 = 0;

function onArcDropTest(objPtr: usize): i32 {
  gArcDropCount = gArcDropCount + 1;
  if (objPtr != 0) {
    store<i32>(objPtr, 0x44524F50); // "DROP"
  }
  return 0;
}

function testPillar1SlabAndArc(): i32 {
  let slabPtr: usize = stdAlloc(slabRequiredBytes());
  let rawBacking: usize = stdAlloc(256 * 1024 + 16);
  let backing: usize = (((rawBacking as i64) + (15 as i64)) & (-16 as i64)) as usize;
  slabInitAt(slabPtr, backing, 256 * 1024);

  let sizes: ptr<i32> = [16, 32, 64, 128, 256, 512, 1024, 2048];
  let ptrs: usize = stdAlloc(8 * 8);

  // 1,250 * 8 = 10,000 slabAlloc / slabFree cycles across all 8 size classes
  for (let round: i32 = 0; round < 1250; round++) {
    for (let c: i32 = 0; c < 8; c++) {
      let p: usize = slabAlloc(slabPtr, sizes[c]);
      if (p == 0) return failStep(101);
      store<i32>(p, round ^ c);
      store<i64>(ptrs + ((c * 8) as usize), p as i64);
    }
    if (slabLiveCount(slabPtr) != 8) return failStep(102);
    for (let c: i32 = 0; c < 8; c++) {
      let pFree: usize = load<i64>(ptrs + ((c * 8) as usize)) as usize;
      if (!slabFree(slabPtr, pFree)) return failStep(103);
    }
  }

  if (slabLiveCount(slabPtr) != 0) return failStep(104);
  if (slabLiveBytes(slabPtr) != 0) return failStep(105);

  // ARC slab allocation + retain + release + drop callback + slab reclamation
  gArcDropCount = 0;
  for (let i: i32 = 0; i < 8; i++) {
    let obj: usize = arcAllocSlab(slabPtr, 32, fnAddr(onArcDropTest));
    if (obj == 0) return failStep(106);
    store<i32>(obj, 0xCAFE0000 + i);
    if (arcStrongCount(obj) != 1 || arcWeakCount(obj) != 1) return failStep(107);
    __ms_arc_atomic_retain(obj);
    if (arcStrongCount(obj) != 2) return failStep(108);
    if (arcReleaseSlab(slabPtr, obj)) return failStep(109);
    if (gArcDropCount != i) return failStep(110);
    if (!arcReleaseSlab(slabPtr, obj)) return failStep(111);
    if (gArcDropCount != i + 1) return failStep(112);
  }
  if (slabLiveCount(slabPtr) != 0) return failStep(113);
  if (slabLiveBytes(slabPtr) != 0) return failStep(114);

  // Result<T> & Option<T> combinators
  let rOk: Result<i32> = resOk<i32>(42);
  let rErr: Result<i32> = resErr<i32>(0, KERR_PERM);
  if (!rOk.isOk() || rOk.expect() != 42 || rOk.unwrapOrTrap() != 42) return failStep(115);
  if (!rErr.isErr() || rErr.unwrapErr() != KERR_PERM || rErr.unwrapOr(-7) != -7) return failStep(116);

  let oSome: Option<i32> = optSome<i32>(99);
  let oNone: Option<i32> = optNone<i32>(0);
  if (!oSome.isSome() || oSome.expect() != 99 || oSome.unwrapOrTrap() != 99) return failStep(117);
  if (!oNone.isNone() || oNone.unwrapOr(123) != 123) return failStep(118);

  klog("PILLAR 1 OK" as ptr<u8>, 11);
  return 0;
}

// --- Pillar 2: PMM + VMO + AddressSpace W^X + UserMem ---
function testPillar2MmAndUserMem(mk: MicroKernel): i32 {
  let pmmPtr: usize = mk.pmmPtr;
  let slabPtr: usize = mk.slabPtr;
  let halPtr: usize = mk.halPtr;
  let sim: WasmSimHalState = changetype<WasmSimHalState>(changetype<ArchHal>(halPtr).statePtr);

  let freeBefore: i32 = pmmFreePageCount(pmmPtr);
  let rootsBefore: i32 = sim.activeRootCount;

  // Contiguous PMM alloc + refcount init & free
  let contigPa: usize = pmmFrameAllocContiguous(pmmPtr, 4);
  if (contigPa == 0) return failStep(201);
  if (pmmFreePageCount(pmmPtr) != freeBefore - 4) return failStep(202);
  for (let i: i32 = 0; i < 4; i++) {
    let pg: usize = contigPa + ((i as usize) * PAGE_SIZE);
    if (pmmFrameRefCount(pmmPtr, pg) != 1) return failStep(203);
  }
  pmmFrameIncRef(pmmPtr, contigPa);
  if (pmmFrameRefCount(pmmPtr, contigPa) != 2) return failStep(204);
  pmmFrameFree(pmmPtr, contigPa);
  if (pmmFrameRefCount(pmmPtr, contigPa) != 1) return failStep(205);
  for (let i: i32 = 0; i < 4; i++) {
    pmmFrameFree(pmmPtr, contigPa + ((i as usize) * PAGE_SIZE));
  }
  if (pmmFreePageCount(pmmPtr) != freeBefore) return failStep(206);

  // VMO + AddressSpace W^X + userCopyFrom/To
  let rwVmo: usize = vmoCreate(slabPtr, pmmPtr, 8192 as usize, false, false);
  let roVmo: usize = vmoCreate(slabPtr, pmmPtr, 4096 as usize, false, false);
  if (rwVmo == 0 || roVmo == 0) return failStep(207);

  let asPtr: usize = aspaceCreate(slabPtr, pmmPtr, halPtr);
  if (asPtr == 0) return failStep(208);
  let aspace: AddressSpace = changetype<AddressSpace>(asPtr);

  // W^X violation must be rejected
  let wxRc: i32 = aspaceMapVmo(asPtr, 0x10000 as usize, rwVmo, MM_READ | MM_WRITE | MM_EXEC | MM_USER);
  if (wxRc != KERR_PERM && wxRc != KERR_INVAL) return failStep(209);

  let userRwVa: usize = 0x20000 as usize;
  let userRoVa: usize = 0x30000 as usize;
  if (aspaceMapVmo(asPtr, userRwVa, rwVmo, MM_READ | MM_WRITE | MM_USER) != KERR_OK) return failStep(210);
  if (aspaceMapVmo(asPtr, userRoVa, roVmo, MM_READ | MM_USER) != KERR_OK) return failStep(211);

  if (halMmTranslate(halPtr, aspace.rootPhys, userRwVa) != vmoPhysAt(rwVmo, 0)) return failStep(212);
  if (halMmSwitchRoot(halPtr, aspace.rootPhys) != KERR_OK) return failStep(213);

  let kSrc: usize = stdAlloc(128);
  let kDst: usize = stdAlloc(128);
  for (let i: i32 = 0; i < 64; i++) {
    store<u8>(kSrc + (i as usize), (0xA0 ^ i) as u8);
    store<u8>(kDst + (i as usize), 0 as u8);
  }

  // Reject kernel / unmapped addresses with KERR_FAULT
  if (userCopyTo(halPtr, 0x100 as usize, kSrc, 16) != KERR_FAULT) return failStep(214);
  if (userCopyFrom(halPtr, kDst, 0x90000000 as usize, 16) != KERR_FAULT) return failStep(215);
  if (userCopyFrom(halPtr, kDst, 0x50000 as usize, 16) != KERR_FAULT) return failStep(216);
  // Reject write to read-only user mapping
  if (userCopyTo(halPtr, userRoVa, kSrc, 16) != KERR_FAULT) return failStep(217);

  // Succeed on mapped MM_USER | MM_READ | MM_WRITE pages (crossing page boundary at +4080)
  if (userCopyTo(halPtr, userRwVa + (4080 as usize), kSrc, 64) != KERR_OK) return failStep(218);
  if (userCopyFrom(halPtr, kDst, userRwVa + (4080 as usize), 64) != KERR_OK) return failStep(219);
  for (let i: i32 = 0; i < 64; i++) {
    if (load<u8>(kDst + (i as usize)) != load<u8>(kSrc + (i as usize))) return failStep(220);
  }

  // Verify VMO direct read/write sees the same bytes
  let kCheck: usize = stdAlloc(64);
  if (vmoRead(rwVmo, 4080 as usize, kCheck, 64) != 64) return failStep(221);
  for (let i: i32 = 0; i < 64; i++) {
    if (load<u8>(kCheck + (i as usize)) != load<u8>(kSrc + (i as usize))) return failStep(222);
  }

  // Destroy address space and VMOs -> full frame + root reclamation
  aspaceDestroy(asPtr);
  vmoDestroy(slabPtr, pmmPtr, rwVmo);
  vmoDestroy(slabPtr, pmmPtr, roVmo);
  if (pmmFreePageCount(pmmPtr) != freeBefore) return failStep(223);
  if (sim.activeRootCount != rootsBefore) return failStep(224);

  klog("PILLAR 2 OK" as ptr<u8>, 11);
  return 0;
}

// --- Pillar 3: Capability Security (CSpace & CDT) ---
function testPillar3CapabilitySecurity(mk: MicroKernel): i32 {
  let schedPtr: usize = mk.schedPtr;
  let objTblPtr: usize = mk.objTablePtr;
  let cdtPoolPtr: usize = mk.cdtPoolPtr;
  let halPtr: usize = mk.halPtr;

  let csA: usize = stdAlloc(sizeof(CSpace));
  let csB: usize = stdAlloc(sizeof(CSpace));
  cspaceInitAt(csA, stdAlloc(cspaceRequiredBytes(16)), 16, objTblPtr, cdtPoolPtr);
  cspaceInitAt(csB, stdAlloc(cspaceRequiredBytes(16)), 16, objTblPtr, cdtPoolPtr);

  let epPtr: usize = stdAlloc(sizeof(Endpoint));
  ipcEndpointInit(epPtr);
  let epObjId: i32 = capObjAlloc(objTblPtr, CAP_OBJ_ENDPOINT, epPtr, 0 as i64, 0 as i64);
  if (epObjId < 0) return failStep(301);

  let vmoPtr: usize = vmoCreate(mk.slabPtr, mk.pmmPtr, 4096 as usize, false, false);
  if (vmoPtr == 0) return failStep(302);
  let vmoObjId: i32 = capObjAlloc(objTblPtr, CAP_OBJ_VMO, vmoPtr, 0 as i64, 0 as i64);
  if (vmoObjId < 0) return failStep(303);

  let tidA: i32 = microThreadSpawn(schedPtr, 0, 10, 0 as usize, csA);
  let tidB: i32 = microThreadSpawn(schedPtr, 0, 10, 0 as usize, csB);
  if (tidA < 0 || tidB < 0) return failStep(304);

  let epCapA: i32 = cspaceMint(csA, CAP_OBJ_ENDPOINT, epObjId, CAP_ALL, 0 as i64);
  let vmoCapA: i32 = cspaceMint(csA, CAP_OBJ_VMO, vmoObjId, CAP_ALL, 0 as i64);
  if (epCapA < 0 || vmoCapA < 0) return failStep(305);

  // Monotonic rights attenuation via cspaceDerive
  let roVmoCapA: i32 = cspaceDerive(csA, vmoCapA, csA, CAP_READ | CAP_MAP, 0 as i64);
  if (roVmoCapA < 0) return failStep(306);
  let slotOut: usize = stdAlloc(sizeof(CapSlot));
  if (cspaceLookup(csA, roVmoCapA, CAP_READ, slotOut) != KERR_OK) return failStep(307);
  if (cspaceLookup(csA, roVmoCapA, CAP_WRITE, slotOut) != KERR_PERM) return failStep(308);
  if (cspaceLookup(csA, roVmoCapA, CAP_DERIVE, slotOut) != KERR_PERM) return failStep(309);

  // Unauthorized syscall rejection
  let sendOnlyEp: i32 = cspaceDerive(csA, epCapA, csA, CAP_SEND, 0x1111 as i64);
  if (sendOnlyEp < 0) return failStep(310);

  let badRecv: i64 = microSyscallDispatch(schedPtr, objTblPtr, halPtr, tidA, MSYS_IPC_RECV, sendOnlyEp as i64, 0 as i64, 0 as i64, 0 as i64);
  if (badRecv != (KERR_PERM as i64)) return failStep(311);
  let badRevoke: i64 = microSyscallDispatch(schedPtr, objTblPtr, halPtr, tidA, MSYS_CAP_REVOKE, sendOnlyEp as i64, 0 as i64, 0 as i64, 0 as i64);
  if (badRevoke != (KERR_PERM as i64)) return failStep(312);
  let badHandle: i64 = microSyscallDispatch(schedPtr, objTblPtr, halPtr, tidA, MSYS_IPC_RECV, -1 as i64, 0 as i64, 0 as i64, 0 as i64);
  if (badHandle != (KERR_BADCAP as i64)) return failStep(313);

  // IPC capability transfer from tidA (csA) -> tidB (csB)
  let msgA: usize = stdAlloc(sizeof(IpcMessage));
  let msgB: usize = stdAlloc(sizeof(IpcMessage));
  memZero(msgA, sizeof(IpcMessage));
  memZero(msgB, sizeof(IpcMessage));
  let mA: IpcMessage = changetype<IpcMessage>(msgA);
  mA.w0 = 0x55AA as i64;
  mA.capCount = 1;
  mA.cap0 = vmoCapA;
  mA.rights0 = CAP_READ | CAP_WRITE;

  if (ipcRecv(schedPtr, epPtr, tidB, msgB) != 1) return failStep(314);
  if (ipcSend(schedPtr, epPtr, tidA, msgA, 0x777 as i64) != KERR_OK) return failStep(315);

  let mB: IpcMessage = changetype<IpcMessage>(msgB);
  if (mB.w0 != (0x55AA as i64) || mB.badge != (0x777 as i64) || mB.capCount != 1) return failStep(316);
  let transferredCapB: i32 = mB.cap0;
  if (transferredCapB < 0) return failStep(317);
  if (cspaceLookup(csB, transferredCapB, CAP_READ | CAP_WRITE, slotOut) != KERR_OK) return failStep(318);
  if (cspaceLookup(csB, transferredCapB, CAP_EXEC, slotOut) != KERR_PERM) return failStep(319);

  // Cascading CDT revocation across csA and csB
  let revCnt: i32 = cspaceRevoke(csA, vmoCapA);
  if (revCnt < 2) return failStep(320);
  if (cspaceLookup(csA, roVmoCapA, CAP_READ, slotOut) != KERR_REVOKED) return failStep(321);
  if (cspaceLookup(csB, transferredCapB, CAP_READ, slotOut) != KERR_REVOKED) return failStep(322);

  vmoDestroy(mk.slabPtr, mk.pmmPtr, vmoPtr);
  klog("PILLAR 3 OK" as ptr<u8>, 11);
  return 0;
}

// --- Pillar 4: SMP MicroSched + irqSpinLockSave/Restore + Endpoint/Notification/IrqObject ---
function testPillar4SmpSchedIpcIrq(mk: MicroKernel): i32 {
  let schedPtr: usize = mk.schedPtr;
  let objTblPtr: usize = mk.objTablePtr;
  let cdtPoolPtr: usize = mk.cdtPoolPtr;
  let halPtr: usize = mk.halPtr;
  let sim: WasmSimHalState = changetype<WasmSimHalState>(changetype<ArchHal>(halPtr).statePtr);

  // 1. Nested irqSpinLockSave / irqSpinUnlockRestore
  let lock1: usize = stdAlloc(sizeof(IrqSpinLock));
  let lock2: usize = stdAlloc(sizeof(IrqSpinLock));
  irqSpinInit(lock1);
  irqSpinInit(lock2);

  if (sim.irqNesting != 0) return failStep(400);
  if (sim.irqEnabled != 1 || sim.irqNesting != 0) return failStep(401);
  let f1: usize = irqSpinLockSave(lock1, halPtr);
  if (sim.irqEnabled != 0 || sim.irqNesting != 1) return failStep(402);
  let f2: usize = irqSpinLockSave(lock2, halPtr);
  if (sim.irqEnabled != 0 || sim.irqNesting != 2) return failStep(403);
  irqSpinUnlockRestore(lock2, halPtr, f2);
  if (sim.irqEnabled != 0 || sim.irqNesting != 1) return failStep(404);
  irqSpinUnlockRestore(lock1, halPtr, f1);
  if (sim.irqEnabled != 1 || sim.irqNesting != 0) return failStep(405);

  // 2. 2 simulated CPUs via wasmSimSetCpuId + priority scheduling
  let cs0: usize = stdAlloc(sizeof(CSpace));
  let cs1: usize = stdAlloc(sizeof(CSpace));
  cspaceInitAt(cs0, stdAlloc(cspaceRequiredBytes(16)), 16, objTblPtr, cdtPoolPtr);
  cspaceInitAt(cs1, stdAlloc(cspaceRequiredBytes(16)), 16, objTblPtr, cdtPoolPtr);

  let as0: usize = aspaceCreate(mk.slabPtr, mk.pmmPtr, halPtr);
  let msgVmo: usize = vmoCreate(mk.slabPtr, mk.pmmPtr, 4096 as usize, false, false);
  if (as0 == 0 || msgVmo == 0) return failStep(406);
  let uMsgVa: usize = vmoPhysAt(msgVmo, 0);
  if (aspaceMapVmo(as0, uMsgVa, msgVmo, MM_READ | MM_WRITE | MM_USER) != KERR_OK) return failStep(407);
  let as0Root: usize = changetype<AddressSpace>(as0).rootPhys;

  let tCpu0Low: i32 = microThreadSpawn(schedPtr, 0, 5, as0Root, cs0);
  let tCpu0High: i32 = microThreadSpawn(schedPtr, 0, 26, as0Root, cs0);
  let tCpu1Srv: i32 = microThreadSpawn(schedPtr, 1, 25, as0Root, cs1);
  if (tCpu0Low < 0 || tCpu0High < 0 || tCpu1Srv < 0) return failStep(408);

  wasmSimSetCpuId(halPtr, 0);
  if (microSchedTick(schedPtr, 0) != tCpu0High) return failStep(409);
  wasmSimSetCpuId(halPtr, 1);
  if (microSchedTick(schedPtr, 1) != tCpu1Srv) return failStep(410);
  if (microSchedCurrentTid(schedPtr, 0) != tCpu0High) return failStep(411);
  if (microSchedCurrentTid(schedPtr, 1) != tCpu1Srv) return failStep(412);

  // 3. Multi-word ipcCall / ipcRecv / ipcReply with badge via microSyscallDispatch
  let epPtr: usize = stdAlloc(sizeof(Endpoint));
  ipcEndpointInit(epPtr);
  let epObjId: i32 = capObjAlloc(objTblPtr, CAP_OBJ_ENDPOINT, epPtr, 0 as i64, 0 as i64);
  let epCapCli: i32 = cspaceMint(cs0, CAP_OBJ_ENDPOINT, epObjId, CAP_SEND, 0xCAFEBABE1234 as i64);
  let epCapSrv: i32 = cspaceMint(cs1, CAP_OBJ_ENDPOINT, epObjId, CAP_RECV, 0 as i64);
  if (epCapCli < 0 || epCapSrv < 0) return failStep(413);

  halMmSwitchRoot(halPtr, as0Root);
  let reqUserVa: usize = uMsgVa;
  let rxUserVa: usize = uMsgVa + (256 as usize);
  let repUserVa: usize = uMsgVa + (512 as usize);
  let repOutUserVa: usize = uMsgVa + (768 as usize);

  let kTmp: usize = stdAlloc(sizeof(IpcMessage));
  memZero(kTmp, sizeof(IpcMessage));
  let km: IpcMessage = changetype<IpcMessage>(kTmp);
  km.w0 = 101 as i64;
  km.w1 = 202 as i64;
  km.w2 = 303 as i64;
  km.w3 = 404 as i64;
  km.w4 = 505 as i64;
  km.w5 = 606 as i64;
  userCopyTo(halPtr, reqUserVa, kTmp, sizeof(IpcMessage));

  wasmSimSetCpuId(halPtr, 0);
  if (microSyscallDispatch(schedPtr, objTblPtr, halPtr, tCpu0High, MSYS_IPC_CALL, epCapCli as i64, reqUserVa as i64, repOutUserVa as i64, 0 as i64) != (1 as i64)) {
    return failStep(414);
  }
  wasmSimSetCpuId(halPtr, 1);
  if (microSyscallDispatch(schedPtr, objTblPtr, halPtr, tCpu1Srv, MSYS_IPC_RECV, epCapSrv as i64, rxUserVa as i64, 0 as i64, 0 as i64) != (KERR_OK as i64)) {
    return failStep(415);
  }

  userCopyFrom(halPtr, kTmp, rxUserVa, sizeof(IpcMessage));
  if (km.w0 != (101 as i64) || km.w5 != (606 as i64) || km.badge != (0xCAFEBABE1234 as i64)) {
    return failStep(416);
  }

  memZero(kTmp, sizeof(IpcMessage));
  km.w0 = 9001 as i64;
  km.w1 = 9002 as i64;
  userCopyTo(halPtr, repUserVa, kTmp, sizeof(IpcMessage));
  if (microSyscallDispatch(schedPtr, objTblPtr, halPtr, tCpu1Srv, MSYS_IPC_REPLY, epCapSrv as i64, tCpu0High as i64, repUserVa as i64, 0 as i64) != (KERR_OK as i64)) {
    return failStep(417);
  }
  userCopyFrom(halPtr, kTmp, repOutUserVa, sizeof(IpcMessage));
  if (km.w0 != (9001 as i64) || km.w1 != (9002 as i64)) return failStep(418);
  let cliTh: MicroThread = changetype<MicroThread>(microSchedThreadPtr(schedPtr, tCpu0High));
  if (cliTh.state != TH_READY) return failStep(419);

  // 4. IrqObject -> irqHandleTrap -> Notification wakeup -> MSYS_IRQ_ACK
  let notifPtr: usize = stdAlloc(sizeof(Notification));
  notifInit(notifPtr);
  let irqPtr: usize = stdAlloc(sizeof(IrqObject));
  irqObjectInit(irqPtr, 11, notifPtr, 0x08 as i64);

  let irqObjId: i32 = capObjAlloc(objTblPtr, CAP_OBJ_IRQ, irqPtr, 11 as i64, 0 as i64);
  let notifObjId: i32 = capObjAlloc(objTblPtr, CAP_OBJ_NOTIFICATION, notifPtr, 0 as i64, 0 as i64);
  let irqCap: i32 = cspaceMint(cs0, CAP_OBJ_IRQ, irqObjId, CAP_IRQ_ACK, 0 as i64);
  let notifCap: i32 = cspaceMint(cs0, CAP_OBJ_NOTIFICATION, notifObjId, CAP_WAIT | CAP_SEND, 0 as i64);
  if (irqCap < 0 || notifCap < 0) return failStep(420);

  let tWaiter: i32 = microThreadSpawn(schedPtr, 0, 27, as0Root, cs0);
  let outBitsPtr: ptr<i64> = stdAlloc(8) as ptr<i64>;
  outBitsPtr[0] = 0 as i64;
  if (notifWait(schedPtr, notifPtr, tWaiter, 0x08 as i64, outBitsPtr) != 1) return failStep(421);

  if (irqHandleTrap(schedPtr, irqPtr, halPtr) != KERR_OK) return failStep(422);
  if (sim.lastEoiVec != 11) return failStep(423);
  if ((sim.irqMaskBits & ((1 as i64) << (11 as i64))) == (0 as i64)) return failStep(424);
  if (outBitsPtr[0] != (0x08 as i64)) return failStep(425);
  let wTh: MicroThread = changetype<MicroThread>(microSchedThreadPtr(schedPtr, tWaiter));
  if (wTh.state != TH_READY) return failStep(426);

  if (microSyscallDispatch(schedPtr, objTblPtr, halPtr, tWaiter, MSYS_IRQ_ACK, irqCap as i64, 0 as i64, 0 as i64, 0 as i64) != (KERR_OK as i64)) {
    return failStep(427);
  }
  if ((sim.irqMaskBits & ((1 as i64) << (11 as i64))) != (0 as i64)) return failStep(428);

  wasmSimSetCpuId(halPtr, 0);
  aspaceDestroy(as0);
  vmoDestroy(mk.slabPtr, mk.pmmPtr, msgVmo);
  klog("PILLAR 4 OK" as ptr<u8>, 11);
  return 0;
}

// --- Pillar 5: IoRing + @async CoroFrame IoReactor ---
function testIoRingHandler(itemCtxPtr: usize): i32 {
  let item: IoBatchItemCtx = changetype<IoBatchItemCtx>(itemCtxPtr);
  let sqe: IoSqe = changetype<IoSqe>(item.sqePtr);
  if (sqe.opcode == IORING_OP_READ_BUF) {
    let dst: usize = sqe.addr as usize;
    if (dst == 0 || sqe.len <= 0) {
      item.handled = 1;
      item.res = KERR_FAULT as i64;
      return KERR_FAULT;
    }
    store<i32>(dst, 0x46495844); // "FIXD"
    item.handled = 1;
    item.res = sqe.len as i64;
    return KERR_OK;
  }
  item.handled = 1;
  item.res = KERR_INVAL as i64;
  return KERR_INVAL;
}

@async
fn asyncIoHelper(v: i32): i32 {
  coroSetState(0, 1);
  return v + 10;
}

function reactorTestPoll(framePtr: usize): i32 {
  let st: i32 = coroState(framePtr);
  if (st == 0) {
    coroSetState(framePtr, 1);
    return CORO_PENDING;
  }
  let res: i32 = coroResult(framePtr);
  return coroComplete(framePtr, res * 2);
}

function testPillar5IoRingAndReactor(mk: MicroKernel): i32 {
  let halPtr: usize = mk.halPtr;
  if (asyncIoHelper(32) != 42) return failStep(500);

  let ringMem: usize = stdAlloc(ioRingRequiredBytes(16, 16, 4));
  let ringPtr: usize = ioRingInitAt(ringMem, 16, 16, 4);
  if (ringPtr == 0) return failStep(501);

  let regBuf: usize = stdAlloc(128);
  memZero(regBuf, 128);
  if (ioRingRegisterBuf(ringPtr, 0, regBuf, 128) != KERR_OK) return failStep(502);

  let sqePtr: usize = stdAlloc(sizeof(IoSqe));
  let sqe: IoSqe = changetype<IoSqe>(sqePtr);

  // 1) NOP
  memZero(sqePtr, sizeof(IoSqe));
  sqe.opcode = IORING_OP_NOP;
  sqe.userData = 101 as i64;
  ioRingPushSqe(ringPtr, sqePtr);

  // 2) Fixed-buffer READ_BUF (addr == 0 resolved from regBuf[0])
  memZero(sqePtr, sizeof(IoSqe));
  sqe.opcode = IORING_OP_READ_BUF;
  sqe.flags = IOSQE_FIXED_BUF;
  sqe.bufIdx = 0;
  sqe.len = 32;
  sqe.userData = 102 as i64;
  ioRingPushSqe(ringPtr, sqePtr);

  // 3) Linked pair: invalid bufIdx=99 -> KERR_FAULT, short-circuits next linked NOP -> KERR_CANCELED
  memZero(sqePtr, sizeof(IoSqe));
  sqe.opcode = IORING_OP_READ_BUF;
  sqe.flags = IOSQE_IO_LINK | IOSQE_FIXED_BUF;
  sqe.bufIdx = 99;
  sqe.len = 16;
  sqe.userData = 103 as i64;
  ioRingPushSqe(ringPtr, sqePtr);

  memZero(sqePtr, sizeof(IoSqe));
  sqe.opcode = IORING_OP_NOP;
  sqe.userData = 104 as i64;
  ioRingPushSqe(ringPtr, sqePtr);

  // 4) Timers + Cancel
  memZero(sqePtr, sizeof(IoSqe));
  sqe.opcode = IORING_OP_TIMEOUT;
  sqe.offset = 50000 as i64;
  sqe.userData = 105 as i64;
  ioRingPushSqe(ringPtr, sqePtr);

  memZero(sqePtr, sizeof(IoSqe));
  sqe.opcode = IORING_OP_TIMEOUT;
  sqe.offset = 20000 as i64;
  sqe.userData = 106 as i64;
  ioRingPushSqe(ringPtr, sqePtr);

  memZero(sqePtr, sizeof(IoSqe));
  sqe.opcode = IORING_OP_CANCEL;
  sqe.addr = 106 as i64;
  sqe.userData = 107 as i64;
  ioRingPushSqe(ringPtr, sqePtr);

  let done1: i32 = ioRingProcessBatch(ringPtr, fnAddr(testIoRingHandler), 0 as usize, 1000 as i64);
  if (done1 != 5 || ioRingPendingCq(ringPtr) != 6) return failStep(503);
  if (load<i32>(regBuf) != 0x46495844) return failStep(504);

  let cqePtr: usize = stdAlloc(sizeof(IoCqe));
  let cqe: IoCqe = changetype<IoCqe>(cqePtr);
  let saw101: bool = false;
  let saw102: bool = false;
  let saw103: bool = false;
  let saw104: bool = false;
  let saw106: bool = false;
  let saw107: bool = false;

  while (ioRingPopCqe(ringPtr, cqePtr)) {
    if (cqe.userData == (101 as i64) && cqe.res == (KERR_OK as i64)) saw101 = true;
    if (cqe.userData == (102 as i64) && cqe.res == (32 as i64)) saw102 = true;
    if (cqe.userData == (103 as i64) && cqe.res == (KERR_FAULT as i64)) saw103 = true;
    if (cqe.userData == (104 as i64) && cqe.res == (KERR_CANCELED as i64) && cqe.flags == IORING_CQE_F_LINKED) saw104 = true;
    if (cqe.userData == (106 as i64) && cqe.res == (KERR_CANCELED as i64)) saw106 = true;
    if (cqe.userData == (107 as i64) && cqe.res == (KERR_OK as i64)) saw107 = true;
  }
  if (!saw101 || !saw102 || !saw103 || !saw104 || !saw106 || !saw107) return failStep(505);

  // Advance simulated timer past 50000ns to expire ud=105
  let nowNs: i64 = wasmSimAdvanceTimeNs(halPtr, 60000 as i64);
  let done2: i32 = ioRingProcessBatch(ringPtr, fnAddr(testIoRingHandler), 0 as usize, nowNs);
  if (done2 != 1) return failStep(506);
  if (!ioRingPopCqe(ringPtr, cqePtr)) return failStep(507);
  if (cqe.userData != (105 as i64) || cqe.res != (KERR_TIMEDOUT as i64)) return failStep(508);

  // 5) IoReactor + CoroFrame wakeup via reactorTick
  let rPtr: usize = stdAlloc(reactorRequiredBytes(8));
  reactorInitAt(rPtr, ringPtr, 8);
  let framePtr: usize = stdAlloc(sizeof(CoroFrame));
  let taskIdx: i32 = reactorSpawnInit(rPtr, framePtr, 0 as usize, fnAddr(reactorTestPoll), 5001 as i64);
  if (taskIdx < 0) return failStep(509);

  // First tick runs state 0 -> yields CORO_PENDING
  if (reactorTick(rPtr) != 0) return failStep(510);
  if (coroIsReady(framePtr)) return failStep(511);

  if (reactorSubmitOp(rPtr, taskIdx, IORING_OP_READ_BUF, 0, 0, 0, 0 as i64, regBuf as i64, 64) != KERR_OK) {
    return failStep(512);
  }
  if (ioRingProcessBatch(ringPtr, fnAddr(testIoRingHandler), 0 as usize, nowNs) != 1) return failStep(513);

  // Reactor tick drains CQE -> wakes CoroFrame -> transitions state 1 -> completes with 64*2 = 128
  if (reactorTick(rPtr) != 1) return failStep(514);
  if (!coroIsReady(framePtr) || coroResult(framePtr) != 128) return failStep(515);
  if (reactorCompletedCount(rPtr) != 1 || reactorTaskResult(rPtr, taskIdx) != (64 as i64)) return failStep(516);
  if (reactorReapTask(rPtr, taskIdx) != KERR_OK) return failStep(517);

  klog("PILLAR 5 OK" as ptr<u8>, 11);
  return 0;
}

// --- Pillar 6: Declarative KernelConfig validation + Salsa ServiceRegistry ---
function testPillar6ConfigAndRegistry(): i32 {
  // 1) Invalid non-pow2 IoRing
  let badCfg1: usize = kernelConfigDefaultBufferAt(stdAlloc(kernelConfigRequiredBytes(2, 1)), 2, 1);
  kernelConfigAddRegion(badCfg1, 0x100000 as usize, 0x20000 as usize, MEM_KIND_RAM, MM_READ | MM_WRITE);
  let c1: KernelConfig = changetype<KernelConfig>(badCfg1);
  c1.ioRing.defaultSqPow2 = 3; // non-pow2!
  if (validateKernelConfig(badCfg1) != KERR_INVAL) return failStep(601);

  // 2) Overlapping memory regions
  let badCfg2: usize = kernelConfigDefaultBufferAt(stdAlloc(kernelConfigRequiredBytes(2, 1)), 2, 1);
  kernelConfigAddRegion(badCfg2, 0x100000 as usize, 0x20000 as usize, MEM_KIND_RAM, MM_READ | MM_WRITE);
  kernelConfigAddRegion(badCfg2, 0x110000 as usize, 0x20000 as usize, MEM_KIND_RAM, MM_READ | MM_WRITE);
  if (validateKernelConfig(badCfg2) != KERR_INVAL) return failStep(602);

  // 3) W^X violation in region flags
  let badCfg3: usize = kernelConfigDefaultBufferAt(stdAlloc(kernelConfigRequiredBytes(2, 1)), 2, 1);
  kernelConfigAddRegion(badCfg3, 0x100000 as usize, 0x20000 as usize, MEM_KIND_RAM, MM_READ | MM_WRITE | MM_EXEC);
  if (validateKernelConfig(badCfg3) != KERR_INVAL) return failStep(603);

  // 4) Salsa ServiceRegistry cacheHits & selective recompute
  let regPtr: usize = stdAlloc(registryRequiredBytes(16));
  registryInitAt(regPtr, 16);

  if (registryRegister(regPtr, "alpha" as usize, 5, 10, 100) < 0) return failStep(604);
  if (registryRegister(regPtr, "beta" as usize, 4, 20, 200) < 0) return failStep(605);
  if (registryActiveCount(regPtr) != 2) return failStep(606);

  let eAlpha1: usize = registryResolve(regPtr, "alpha" as usize, 5);
  if (eAlpha1 == 0 || changetype<ServiceEndpointEntry>(eAlpha1).capHandle != 100) return failStep(607);
  if (registryRecomputes(regPtr) != 1 || registryCacheHits(regPtr) != 0) return failStep(608);

  for (let i: i32 = 0; i < 3; i++) {
    let eHit: usize = registryResolve(regPtr, "alpha" as usize, 5);
    if (eHit == 0 || changetype<ServiceEndpointEntry>(eHit).capHandle != 100) return failStep(609);
  }
  if (registryRecomputes(regPtr) != 1 || registryCacheHits(regPtr) != 3) return failStep(610);

  let eBeta1: usize = registryResolve(regPtr, "beta" as usize, 4);
  if (eBeta1 == 0 || changetype<ServiceEndpointEntry>(eBeta1).capHandle != 200) return failStep(611);
  if (registryRecomputes(regPtr) != 2 || registryCacheHits(regPtr) != 3) return failStep(612);

  // Update alpha -> selective recompute for alpha ONLY, beta stays cached!
  if (registryRegister(regPtr, "alpha" as usize, 5, 11, 101) < 0) return failStep(613);
  let eBetaHit: usize = registryResolve(regPtr, "beta" as usize, 4);
  if (eBetaHit == 0 || changetype<ServiceEndpointEntry>(eBetaHit).capHandle != 200) return failStep(614);
  if (registryRecomputes(regPtr) != 2 || registryCacheHits(regPtr) != 4) return failStep(615);

  let eAlpha2: usize = registryResolve(regPtr, "alpha" as usize, 5);
  if (eAlpha2 == 0 || changetype<ServiceEndpointEntry>(eAlpha2).capHandle != 101) return failStep(616);
  if (registryRecomputes(regPtr) != 3 || registryCacheHits(regPtr) != 4) return failStep(617);

  if (registryUnregister(regPtr, "alpha" as usize, 5) != KERR_OK) return failStep(618);
  if (registryResolve(regPtr, "alpha" as usize, 5) != 0) return failStep(619);
  if (registryActiveCount(regPtr) != 1) return failStep(620);

  klog("PILLAR 6 OK" as ptr<u8>, 11);
  return 0;
}

// --- Pillar 7: User-Space Servers End-to-End (blk_server <-> fs_server <-> net_server <-> client) ---
function testPillar7ServersEndToEnd(mk: MicroKernel): i32 {
  let schedPtr: usize = mk.schedPtr;
  let objTblPtr: usize = mk.objTablePtr;
  let cdtPoolPtr: usize = mk.cdtPoolPtr;
  let regPtr: usize = mk.registryPtr;
  let slabPtr: usize = mk.slabPtr;
  let pmmPtr: usize = mk.pmmPtr;
  let halPtr: usize = mk.halPtr;

  // Create isolated CSpaces for blk_server, fs_server, net_server, and client
  let csBlk: usize = stdAlloc(sizeof(CSpace));
  let csFs: usize = stdAlloc(sizeof(CSpace));
  let csNet: usize = stdAlloc(sizeof(CSpace));
  let csCli: usize = stdAlloc(sizeof(CSpace));
  cspaceInitAt(csBlk, stdAlloc(cspaceRequiredBytes(24)), 24, objTblPtr, cdtPoolPtr);
  cspaceInitAt(csFs, stdAlloc(cspaceRequiredBytes(24)), 24, objTblPtr, cdtPoolPtr);
  cspaceInitAt(csNet, stdAlloc(cspaceRequiredBytes(24)), 24, objTblPtr, cdtPoolPtr);
  cspaceInitAt(csCli, stdAlloc(cspaceRequiredBytes(24)), 24, objTblPtr, cdtPoolPtr);

  let tBlk: i32 = microThreadSpawn(schedPtr, 0, 24, 0 as usize, csBlk);
  let tFs: i32 = microThreadSpawn(schedPtr, 0, 22, 0 as usize, csFs);
  let tNet: i32 = microThreadSpawn(schedPtr, 1, 20, 0 as usize, csNet);
  let tCli: i32 = microThreadSpawn(schedPtr, 0, 18, 0 as usize, csCli);
  if (tBlk < 0 || tFs < 0 || tNet < 0 || tCli < 0) return failStep(701);

  // Endpoints
  let blkEpPtr: usize = stdAlloc(sizeof(Endpoint));
  let fsEpPtr: usize = stdAlloc(sizeof(Endpoint));
  let netEpPtr: usize = stdAlloc(sizeof(Endpoint));
  ipcEndpointInit(blkEpPtr);
  ipcEndpointInit(fsEpPtr);
  ipcEndpointInit(netEpPtr);
  let blkEpId: i32 = capObjAlloc(objTblPtr, CAP_OBJ_ENDPOINT, blkEpPtr, 0 as i64, 0 as i64);
  let fsEpId: i32 = capObjAlloc(objTblPtr, CAP_OBJ_ENDPOINT, fsEpPtr, 0 as i64, 0 as i64);
  let netEpId: i32 = capObjAlloc(objTblPtr, CAP_OBJ_ENDPOINT, netEpPtr, 0 as i64, 0 as i64);

  let blkEpCap: i32 = cspaceMint(csBlk, CAP_OBJ_ENDPOINT, blkEpId, CAP_ALL, 1 as i64);
  let fsEpCap: i32 = cspaceMint(csFs, CAP_OBJ_ENDPOINT, fsEpId, CAP_ALL, 2 as i64);
  let netEpCap: i32 = cspaceMint(csNet, CAP_OBJ_ENDPOINT, netEpId, CAP_ALL, 3 as i64);

  let fsBlkEpCap: i32 = cspaceDerive(csBlk, blkEpCap, csFs, CAP_SEND, 10 as i64);
  let cliFsEpCap: i32 = cspaceDerive(csFs, fsEpCap, csCli, CAP_SEND, 20 as i64);
  let cliNetEpCap: i32 = cspaceDerive(csNet, netEpCap, csCli, CAP_SEND, 30 as i64);
  if (fsBlkEpCap < 0 || cliFsEpCap < 0 || cliNetEpCap < 0) return failStep(702);

  // VMOs & IoRings
  let blkDmaVmo: usize = vmoCreate(slabPtr, pmmPtr, 32768 as usize, true, true);
  let fsBlkVmo: usize = vmoCreate(slabPtr, pmmPtr, 32768 as usize, false, false);
  let netPktVmo: usize = vmoCreate(slabPtr, pmmPtr, 32768 as usize, false, false);
  let cliDataVmo: usize = vmoCreate(slabPtr, pmmPtr, 4096 as usize, false, false);
  if (blkDmaVmo == 0 || fsBlkVmo == 0 || netPktVmo == 0 || cliDataVmo == 0) return failStep(703);

  let blkDmaId: i32 = capObjAlloc(objTblPtr, CAP_OBJ_VMO, blkDmaVmo, 0 as i64, 0 as i64);
  let fsBlkVmoId: i32 = capObjAlloc(objTblPtr, CAP_OBJ_VMO, fsBlkVmo, 0 as i64, 0 as i64);
  let netPktId: i32 = capObjAlloc(objTblPtr, CAP_OBJ_VMO, netPktVmo, 0 as i64, 0 as i64);
  let cliDataId: i32 = capObjAlloc(objTblPtr, CAP_OBJ_VMO, cliDataVmo, 0 as i64, 0 as i64);

  let blkDmaCap: i32 = cspaceMint(csBlk, CAP_OBJ_VMO, blkDmaId, CAP_READ | CAP_WRITE, 0 as i64);
  let fsBlkVmoCap: i32 = cspaceMint(csFs, CAP_OBJ_VMO, fsBlkVmoId, CAP_READ | CAP_WRITE | CAP_DERIVE, 0 as i64);
  let netPktCap: i32 = cspaceMint(csNet, CAP_OBJ_VMO, netPktId, CAP_READ | CAP_WRITE, 0 as i64);
  let cliDataCap: i32 = cspaceMint(csCli, CAP_OBJ_VMO, cliDataId, CAP_ALL, 0 as i64);
  let netCliDataCap: i32 = cspaceDerive(csCli, cliDataCap, csNet, CAP_READ | CAP_WRITE, 0 as i64);

  let blkRingPtr: usize = ioRingInitAt(stdAlloc(ioRingRequiredBytes(8, 8, 2)), 8, 8, 2);
  let netRingPtr: usize = ioRingInitAt(stdAlloc(ioRingRequiredBytes(8, 8, 2)), 8, 8, 2);
  let blkRingId: i32 = capObjAlloc(objTblPtr, CAP_OBJ_IORING, blkRingPtr, 0 as i64, 0 as i64);
  let netRingId: i32 = capObjAlloc(objTblPtr, CAP_OBJ_IORING, netRingPtr, 0 as i64, 0 as i64);
  let blkRingCap: i32 = cspaceMint(csBlk, CAP_OBJ_IORING, blkRingId, CAP_READ | CAP_WRITE, 0 as i64);
  let netRingCap: i32 = cspaceMint(csNet, CAP_OBJ_IORING, netRingId, CAP_READ | CAP_WRITE, 0 as i64);

  // Initialize blk_server with simulated VirtIO MMIO v2 device + 64KB disk backing
  let blkSrvPtr: usize = stdAlloc(blkServerRequiredBytes());
  let blkDevPtr: usize = stdAlloc(sizeof(VirtioMmioDev));
  let blkMmioBase: usize = stdAlloc(512);
  let blkVqMem: usize = stdAlloc(virtioMmioRingBytes(16));
  let blkDiskBytes: i32 = 65536;
  let blkDiskBacking: usize = stdAlloc(blkDiskBytes);
  memZero(blkDiskBacking, blkDiskBytes);

  if (blkServerInitAt(
    blkSrvPtr, csBlk, objTblPtr, halPtr, blkEpCap, blkDmaCap,
    blkRingPtr, blkDevPtr, blkMmioBase, blkVqMem, 16, blkDiskBacking, blkDiskBytes
  ) != KERR_OK) return failStep(704);
  if (blkServerSetCaps(blkSrvPtr, -1, -1, -1, blkRingCap) != KERR_OK) return failStep(705);
  if (blkServerRegister(blkSrvPtr, regPtr) < 0) return failStep(706);

  // Initialize fs_server attached to blk_server
  let fsSrvPtr: usize = stdAlloc(fsServerRequiredBytes());
  if (fsServerInitAt(fsSrvPtr, csFs, objTblPtr, regPtr, fsEpCap, fsBlkEpCap, fsBlkVmoCap) != KERR_OK) {
    return failStep(707);
  }

  // Initialize net_server with loopback enabled
  let netSrvPtr: usize = stdAlloc(netServerRequiredBytes());
  if (netServerInitAt(netSrvPtr, csNet, objTblPtr, regPtr, netEpCap, netPktCap, netRingPtr) != KERR_OK) {
    return failStep(708);
  }
  if (netServerSetCaps(netSrvPtr, netRingCap, -1) != KERR_OK) return failStep(709);

  // Verify ServiceRegistry resolved all 3 servers
  if (registryResolve(regPtr, "blk" as usize, 3) == 0) return failStep(710);
  if (registryResolve(regPtr, "fs" as usize, 2) == 0) return failStep(711);
  if (registryResolve(regPtr, "net" as usize, 3) == 0) return failStep(712);

  let reqPtr: usize = stdAlloc(sizeof(IpcMessage));
  let repPtr: usize = stdAlloc(sizeof(IpcMessage));
  let req: IpcMessage = changetype<IpcMessage>(reqPtr);
  let rep: IpcMessage = changetype<IpcMessage>(repPtr);

  // 1) Query blk_server BLK_OP_INFO
  memZero(reqPtr, sizeof(IpcMessage));
  memZero(repPtr, sizeof(IpcMessage));
  req.w0 = BLK_OP_INFO;
  let cliBlkEpCap: i32 = cspaceDerive(csBlk, blkEpCap, csCli, CAP_SEND, 0 as i64);
  if (ipcCall(schedPtr, blkEpPtr, tCli, reqPtr, repPtr, 0 as i64) != 1) return failStep(713);
  if (blkServerHandleIpcOnce(blkSrvPtr, schedPtr, tBlk) != KERR_OK) return failStep(714);
  if (rep.w0 != (KERR_OK as i64) || rep.w1 != ((blkDiskBytes / 512) as i64)) return failStep(715);
  let _unusedCliBlk: i32 = cliBlkEpCap;

  // 2) Client opens "hello.txt" via fs_server
  let fnameBuf: usize = stdAlloc(16);
  memZero(fnameBuf, 16);
  let fnSrc: ptr<u8> = "hello.txt" as ptr<u8>;
  for (let i: i32 = 0; i < 9; i++) store<u8>(fnameBuf + (i as usize), fnSrc[i]);
  vmoWrite(cliDataVmo, 0 as usize, fnameBuf, 9);

  memZero(reqPtr, sizeof(IpcMessage));
  memZero(repPtr, sizeof(IpcMessage));
  req.w0 = FS_OP_OPEN;
  req.w1 = FS_O_CREAT | FS_O_RDWR;
  req.w2 = 0 as i64;
  req.w3 = 9 as i64;
  req.capCount = 1;
  req.cap0 = cliDataCap;
  req.rights0 = CAP_READ;
  if (ipcCall(schedPtr, fsEpPtr, tCli, reqPtr, repPtr, 0 as i64) != 1) return failStep(716);
  if (fsServerHandleIpcOnce(fsSrvPtr, schedPtr, tFs) != KERR_OK) return failStep(717);
  if (rep.w0 != (KERR_OK as i64)) return failStep(718);
  let fd: i64 = rep.w1;

  // 3) Client writes payload into "hello.txt" via fs_server
  let payloadBuf: usize = stdAlloc(64);
  let paySrc: ptr<u8> = "MICROKERNEL-FS-NET-BLK-PAYLOAD!!" as ptr<u8>;
  let payLen: i32 = 32;
  for (let i: i32 = 0; i < payLen; i++) store<u8>(payloadBuf + (i as usize), paySrc[i]);
  vmoWrite(cliDataVmo, 0 as usize, payloadBuf, payLen);

  memZero(reqPtr, sizeof(IpcMessage));
  memZero(repPtr, sizeof(IpcMessage));
  req.w0 = FS_OP_WRITE;
  req.w1 = fd;
  req.w2 = 0 as i64;
  req.w3 = payLen as i64;
  req.w4 = 0 as i64;
  req.capCount = 1;
  req.cap0 = cliDataCap;
  req.rights0 = CAP_READ;
  if (ipcCall(schedPtr, fsEpPtr, tCli, reqPtr, repPtr, 0 as i64) != 1) return failStep(719);
  if (fsServerHandleIpcOnce(fsSrvPtr, schedPtr, tFs) != KERR_OK) return failStep(720);
  if (rep.w0 != (KERR_OK as i64) || rep.w1 != (payLen as i64)) return failStep(721);

  // Close fd
  memZero(reqPtr, sizeof(IpcMessage));
  req.w0 = FS_OP_CLOSE;
  req.w1 = fd;
  if (ipcCall(schedPtr, fsEpPtr, tCli, reqPtr, repPtr, 0 as i64) != 1) return failStep(722);
  if (fsServerHandleIpcOnce(fsSrvPtr, schedPtr, tFs) != KERR_OK) return failStep(723);

  // 4) Flush fs_server -> blk_server (VirtIO-Blk backing persistence)
  memZero(reqPtr, sizeof(IpcMessage));
  memZero(repPtr, sizeof(IpcMessage));
  req.w0 = FS_OP_FLUSH_BLK;
  req.w1 = 0 as i64;
  req.w2 = 0 as i64;
  req.w3 = 0 as i64;
  if (ipcCall(schedPtr, fsEpPtr, tCli, reqPtr, repPtr, 0 as i64) != 1) return failStep(724);
  if (fsServerHandleIpcOnce(fsSrvPtr, schedPtr, tFs) != 1) return failStep(725);
  if (blkServerHandleIpcOnce(blkSrvPtr, schedPtr, tBlk) != KERR_OK) return failStep(726);
  if (fsServerPollPendingBlk(fsSrvPtr, schedPtr, tFs) != KERR_OK) return failStep(727);
  if (rep.w0 != (KERR_OK as i64)) return failStep(728);

  // 5) Re-initialize a fresh FsServer and reload from blk_server via FS_OP_LOAD_BLK!
  let fsSrv2Ptr: usize = stdAlloc(fsServerRequiredBytes());
  if (fsServerInitAt(fsSrv2Ptr, csFs, objTblPtr, regPtr, fsEpCap, fsBlkEpCap, fsBlkVmoCap) != KERR_OK) {
    return failStep(729);
  }
  memZero(reqPtr, sizeof(IpcMessage));
  memZero(repPtr, sizeof(IpcMessage));
  req.w0 = FS_OP_LOAD_BLK;
  req.w1 = 1 as i64;
  req.w2 = 0 as i64;
  req.w3 = 32768 as i64;
  if (ipcCall(schedPtr, fsEpPtr, tCli, reqPtr, repPtr, 0 as i64) != 1) return failStep(730);
  if (fsServerHandleIpcOnce(fsSrv2Ptr, schedPtr, tFs) != 1) return failStep(731);
  if (blkServerHandleIpcOnce(blkSrvPtr, schedPtr, tBlk) != KERR_OK) return failStep(732);
  if (fsServerPollPendingBlk(fsSrv2Ptr, schedPtr, tFs) != KERR_OK) return failStep(733);
  if (rep.w0 != (KERR_OK as i64)) return failStep(734);

  // Open & read back "hello.txt" from the freshly loaded FsServer
  vmoWrite(cliDataVmo, 0 as usize, fnameBuf, 9);
  memZero(reqPtr, sizeof(IpcMessage));
  memZero(repPtr, sizeof(IpcMessage));
  req.w0 = FS_OP_OPEN;
  req.w1 = FS_O_RDONLY;
  req.w2 = 0 as i64;
  req.w3 = 9 as i64;
  req.capCount = 1;
  req.cap0 = cliDataCap;
  req.rights0 = CAP_READ;
  if (ipcCall(schedPtr, fsEpPtr, tCli, reqPtr, repPtr, 0 as i64) != 1) return failStep(735);
  if (fsServerHandleIpcOnce(fsSrv2Ptr, schedPtr, tFs) != KERR_OK) return failStep(736);
  if (rep.w0 != (KERR_OK as i64)) return failStep(737);
  let fd2: i64 = rep.w1;

  let zeroBuf: usize = stdAlloc(64);
  memZero(zeroBuf, 64);
  vmoWrite(cliDataVmo, 0 as usize, zeroBuf, 64);

  memZero(reqPtr, sizeof(IpcMessage));
  memZero(repPtr, sizeof(IpcMessage));
  req.w0 = FS_OP_READ;
  req.w1 = fd2;
  req.w2 = 0 as i64;
  req.w3 = payLen as i64;
  req.w4 = 0 as i64;
  req.capCount = 1;
  req.cap0 = cliDataCap;
  req.rights0 = CAP_WRITE;
  if (ipcCall(schedPtr, fsEpPtr, tCli, reqPtr, repPtr, 0 as i64) != 1) return failStep(738);
  if (fsServerHandleIpcOnce(fsSrv2Ptr, schedPtr, tFs) != KERR_OK) return failStep(739);
  if (rep.w0 != (KERR_OK as i64) || rep.w1 != (payLen as i64)) return failStep(740);

  let readBackBuf: usize = stdAlloc(64);
  vmoRead(cliDataVmo, 0 as usize, readBackBuf, payLen);
  for (let i: i32 = 0; i < payLen; i++) {
    if (load<u8>(readBackBuf + (i as usize)) != paySrc[i]) return failStep(741);
  }

  // 6) Send & receive that exact persisted file payload over UDP via net_server Endpoint
  memZero(reqPtr, sizeof(IpcMessage));
  memZero(repPtr, sizeof(IpcMessage));
  req.w0 = NET_OP_SEND_UDP;
  req.w1 = ((10 << 24) | (0 << 16) | (2 << 8) | 15) as i64;
  req.w2 = 0 as i64;
  req.w3 = payLen as i64;
  req.w4 = 8080 as i64;
  req.w5 = 40000 as i64;
  req.capCount = 1;
  req.cap0 = cliDataCap;
  req.rights0 = CAP_READ;
  if (ipcCall(schedPtr, netEpPtr, tCli, reqPtr, repPtr, 0 as i64) != 1) return failStep(742);
  if (netServerHandleIpcOnce(netSrvPtr, schedPtr, tNet) != KERR_OK) return failStep(743);
  if (rep.w0 != (KERR_OK as i64) || rep.w1 != (payLen as i64)) return failStep(744);

  memZero(reqPtr, sizeof(IpcMessage));
  memZero(repPtr, sizeof(IpcMessage));
  req.w0 = NET_OP_RECV_UDP;
  req.w1 = 8080 as i64;
  req.w2 = 512 as i64;
  req.w3 = 256 as i64;
  req.capCount = 1;
  req.cap0 = cliDataCap;
  req.rights0 = CAP_WRITE;
  if (ipcCall(schedPtr, netEpPtr, tCli, reqPtr, repPtr, 0 as i64) != 1) return failStep(745);
  if (netServerHandleIpcOnce(netSrvPtr, schedPtr, tNet) != KERR_OK) return failStep(746);
  if (rep.w0 != (KERR_OK as i64) || rep.w1 != (payLen as i64) || rep.w2 != (8080 as i64)) {
    return failStep(747);
  }

  let rxUdpBuf: usize = stdAlloc(64);
  vmoRead(cliDataVmo, 512 as usize, rxUdpBuf, payLen);
  for (let i: i32 = 0; i < payLen; i++) {
    if (load<u8>(rxUdpBuf + (i as usize)) != paySrc[i]) return failStep(748);
  }

  // 7) Also verify net_server + blk_server IoRing data-plane round-trips
  let frameBuf: usize = stdAlloc(256);
  let srcMac: usize = stdAlloc(8);
  let dstMac: usize = stdAlloc(8);
  store<u8>(srcMac + 0, 2 as u8); store<u8>(srcMac + 5, 1 as u8);
  store<u8>(dstMac + 0, 2 as u8); store<u8>(dstMac + 5, 2 as u8);
  let fLen: i32 = netBuildUdpPacket(
    frameBuf,
    srcMac,
    dstMac,
    (10 << 24) | 15,
    (10 << 24) | 15,
    5000,
    9090,
    payloadBuf,
    payLen
  );
  vmoWrite(cliDataVmo, 0 as usize, frameBuf, fLen);

  let netSqePtr: usize = stdAlloc(sizeof(IoSqe));
  let netSqe: IoSqe = changetype<IoSqe>(netSqePtr);
  memZero(netSqePtr, sizeof(IoSqe));
  netSqe.opcode = IORING_OP_NET_TX;
  netSqe.capHandle = netCliDataCap;
  netSqe.offset = 0 as i64;
  netSqe.len = fLen;
  netSqe.userData = 901 as i64;
  if (ioRingPushSqe(netRingPtr, netSqePtr) != KERR_OK) return failStep(749);

  memZero(netSqePtr, sizeof(IoSqe));
  netSqe.opcode = IORING_OP_NET_RX;
  netSqe.capHandle = netCliDataCap;
  netSqe.offset = 1024 as i64;
  netSqe.len = fLen;
  netSqe.userData = 902 as i64;
  if (ioRingPushSqe(netRingPtr, netSqePtr) != KERR_OK) return failStep(750);

  if (netServerProcessIoRing(netSrvPtr, 2000 as i64) != 2) return failStep(751);

  let cqePtr: usize = stdAlloc(sizeof(IoCqe));
  let cqe: IoCqe = changetype<IoCqe>(cqePtr);
  if (!ioRingPopCqe(netRingPtr, cqePtr) || cqe.userData != (901 as i64) || cqe.res != (fLen as i64)) {
    return failStep(752);
  }
  if (!ioRingPopCqe(netRingPtr, cqePtr) || cqe.userData != (902 as i64) || cqe.res != (fLen as i64)) {
    return failStep(753);
  }

  let rxFrameBuf: usize = stdAlloc(256);
  let rxPortPtr: ptr<i32> = stdAlloc(4) as ptr<i32>;
  let rxPayOut: usize = stdAlloc(256);
  vmoRead(cliDataVmo, 1024 as usize, rxFrameBuf, fLen);
  let parsedLen: i32 = netParseUdpPayload(rxFrameBuf, fLen, rxPortPtr as usize, rxPayOut);
  if (parsedLen != payLen || rxPortPtr[0] != 9090) return failStep(754);
  for (let i: i32 = 0; i < payLen; i++) {
    if (load<u8>(rxPayOut + (i as usize)) != paySrc[i]) return failStep(755);
  }

  // BlkServer IoRing direct sector write & read at sector 100
  let blkIoBuf: usize = stdAlloc(1024);
  let blkIoOut: usize = blkIoBuf + (512 as usize);
  for (let i: i32 = 0; i < 512; i++) {
    store<u8>(blkIoBuf + (i as usize), ((i * 7) & 0xFF) as u8);
    store<u8>(blkIoOut + (i as usize), 0 as u8);
  }
  let blkSqePtr: usize = stdAlloc(sizeof(IoSqe));
  let blkSqe: IoSqe = changetype<IoSqe>(blkSqePtr);
  memZero(blkSqePtr, sizeof(IoSqe));
  blkSqe.opcode = IORING_OP_BLK_WRITE;
  blkSqe.offset = 100 as i64;
  blkSqe.addr = blkIoBuf as i64;
  blkSqe.len = 512;
  blkSqe.userData = 801 as i64;
  ioRingPushSqe(blkRingPtr, blkSqePtr);

  memZero(blkSqePtr, sizeof(IoSqe));
  blkSqe.opcode = IORING_OP_BLK_READ;
  blkSqe.offset = 100 as i64;
  blkSqe.addr = blkIoOut as i64;
  blkSqe.len = 512;
  blkSqe.userData = 802 as i64;
  ioRingPushSqe(blkRingPtr, blkSqePtr);

  if (blkServerProcessIoRing(blkSrvPtr, 3000 as i64) < 2) return failStep(756);
  if (!ioRingPopCqe(blkRingPtr, cqePtr) || cqe.res != (512 as i64)) return failStep(757);
  if (!ioRingPopCqe(blkRingPtr, cqePtr) || cqe.res != (512 as i64)) return failStep(758);
  for (let i: i32 = 0; i < 512; i++) {
    if (load<u8>(blkIoOut + (i as usize)) != load<u8>(blkIoBuf + (i as usize))) return failStep(759);
  }

  vmoDestroy(slabPtr, pmmPtr, blkDmaVmo);
  vmoDestroy(slabPtr, pmmPtr, fsBlkVmo);
  vmoDestroy(slabPtr, pmmPtr, netPktVmo);
  vmoDestroy(slabPtr, pmmPtr, cliDataVmo);

  klog("PILLAR 7 OK" as ptr<u8>, 11);
  return 0;
}

export fn main(): i32 {
  stdArenaInit(128);
  diBootAll();

  let mkPtr: usize = kernelGetLastBooted();
  if (mkPtr == 0) return failStep(1);
  let mk: MicroKernel = changetype<MicroKernel>(mkPtr);
  if (mk.serviceCount != 3) return failStep(2);

  let rc: i32 = testPillar1SlabAndArc();
  if (rc != 0) return rc;

  rc = testPillar2MmAndUserMem(mk);
  if (rc != 0) return rc;

  rc = testPillar3CapabilitySecurity(mk);
  if (rc != 0) return rc;

  rc = testPillar4SmpSchedIpcIrq(mk);
  if (rc != 0) return rc;

  rc = testPillar5IoRingAndReactor(mk);
  if (rc != 0) return rc;

  rc = testPillar6ConfigAndRegistry();
  if (rc != 0) return rc;

  rc = testPillar7ServersEndToEnd(mk);
  if (rc != 0) return rc;

  klog("MICROKERNEL-TEST OK" as ptr<u8>, 19);
  return 0;
}
