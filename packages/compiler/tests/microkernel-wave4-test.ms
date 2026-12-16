// SPDX-License-Identifier: AGPL-3.0-or-later
// Wave 4 Microkernel Integration Test Suite.
// Compiles & executes cleanly on dist/msx.wasm AND dist/arch_wasm.wasm.
// Verifies:
//   1. Fault-Fixup & Ring-3 Trap Frame (ex_table.ms, trap.ms, x86_64.ms SMAP/ExTable API)
//   2. TCP + DHCPv4 + DNSv4 (tcp.ms, dhcp_dns.ms)
//   3. Persistent SimpleFS + PCIe MSI-X + IOMMU DMA Isolation (simplefs.ms, iommu.ms)
//   4. O(log N) @Syscall binary-search dispatch (verify-di.ms diSyscallDispatch)

import { host_print, stdAlloc, stdArenaInit } from "../std/alloc/arena";
import {
  KERR_EXIST,
  KERR_FAULT,
  KERR_INVAL,
  KERR_NOENT,
  KERR_NOSYS,
  KERR_OK,
  KERR_PERM,
  MM_READ,
  MM_USER,
  MM_WRITE,
  PAGE_SIZE,
  alignUpPage,
  memZero,
} from "../std/sys/core/types";
import {
  ArchHal,
  halIrqEoi,
  halMmCreateRootVal,
} from "../std/sys/arch/hal";
import {
  WasmSimHalState,
  provideWasmSimHal,
  wasmSimAdvanceTimeNs,
  wasmSimSetCpuId,
} from "../std/sys/arch/wasm_sim";
import {
  X86HalState,
  x86HalFaultFixup,
  x86HalInitAt,
  x86HalSetExTable,
  x86HalSetSmap,
  x86SmapBegin,
  x86SmapEnd,
} from "../std/sys/arch/x86_64";
import {
  exTableAdd,
  exTableCount,
  exTableHandlePageFault,
  exTableInitAt,
  exTableLookup,
  exTableLookupErrCode,
  exTableRequiredBytes,
  ExTable,
} from "../std/sys/mm/ex_table";
import {
  CAP_ALL,
} from "../std/sys/cap/rights";
import {
  CAP_OBJ_NOTIFICATION,
  CapObjectTable,
  capObjAlloc,
  capObjTableInitAt,
  capObjTableRequiredBytes,
} from "../std/sys/cap/objects";
import {
  CSpace,
  CdtPool,
  cdtPoolInitAt,
  cdtPoolRequiredBytes,
  cspaceInitAt,
  cspaceMint,
  cspaceRequiredBytes,
} from "../std/sys/cap/cspace";
import {
  Notification,
  notifInit,
} from "../std/sys/micro/ipc";
import {
  microSchedCurrentTid,
  microSchedInitAt,
  microSchedRequiredBytes,
  microThreadSpawn,
} from "../std/sys/micro/sched";
import {
  MSYS_NOTIF_SIGNAL,
} from "../std/sys/micro/syscall";
import {
  FPU_DEFAULT_FCW,
  FPU_DEFAULT_MXCSR,
  FPU_STATE_BYTES,
  FpuContext,
  TRAP_KIND_SYSCALL,
  TRAP_KIND_TIMER,
  TrapFrame,
  fpuContextInitAt,
  fpuContextRequiredBytes,
  trapBuildUserFrame,
  trapContextSwitch,
  trapFrameGetIp,
  trapFrameGetRet,
  trapFrameInitAt,
  trapFrameRequiredBytes,
  trapHandleSyscall,
  trapHandleTimer,
  trapRestoreFpu,
  trapSaveFpu,
} from "../std/sys/micro/trap";
import {
  TCP_CLOSED,
  TCP_CLOSE_WAIT,
  TCP_ESTABLISHED,
  TCP_FIN_WAIT_1,
  TCP_FIN_WAIT_2,
  TCP_LAST_ACK,
  TCP_LISTEN,
  TCP_SYN_RCVD,
  TCP_SYN_SENT,
  TCP_TIME_WAIT,
  TcpConn,
  tcpClose,
  tcpConnInitAt,
  tcpConnRequiredBytes,
  tcpConnect,
  tcpInputSegment,
  tcpListen,
  tcpRecv,
  tcpRxAvailable,
  tcpSend,
  tcpTick,
  tcpTxPending,
} from "../std/net/tcp";
import {
  DHCP_ACK,
  DHCP_OFFER,
  DNS_RCODE_OK,
  DNS_TYPE_A,
  DhcpLease,
  DnsResult,
  dhcpBuildAck,
  dhcpBuildDiscover,
  dhcpBuildOffer,
  dhcpBuildRequest,
  dhcpParseAck,
  dhcpParseOffer,
  dnsBuildQueryA,
  dnsBuildResponseA,
  dnsParseResponseA,
} from "../std/net/dhcp_dns";
import {
  SFS_BLK_READ,
  SFS_BLK_SIZE,
  SFS_BLK_WRITE,
  SFS_TYPE_FILE,
  SfsBlkReq,
  SfsSuperblock,
  SimpleFs,
  sfsCreate,
  sfsFormat,
  sfsLookup,
  sfsMountAt,
  sfsRead,
  sfsRequiredBytes,
  sfsStat,
  sfsSync,
  sfsUnlink,
  sfsWrite,
} from "../std/fs/simplefs";
import {
  IOMMU_READ,
  IOMMU_WRITE,
  IommuDomain,
  iommuAttachDevice,
  iommuInitAt,
  iommuIsAttached,
  iommuMapIova,
  iommuRequiredBytes,
  iommuTranslate,
} from "../std/sys/drv/iommu";
import {
  msixConfigVector,
  msixInitAt,
  msixReadEntry,
  msixRequiredBytes,
  msixSetMask,
} from "../std/sys/drv/iommu";
import { memCopy } from "../std/sys/core/types";

function wave4Log(msg: ptr<u8>, len: i32): void {
  host_print(msg as usize, len);
  let nl: usize = stdAlloc(4);
  store<u8>(nl, 10 as u8);
  host_print(nl, 1);
}

function failStep(code: i32): i32 {
  let buf: usize = stdAlloc(16);
  store<u8>(buf + 0, 70 as u8);
  store<u8>(buf + 1, 65 as u8);
  store<u8>(buf + 2, 73 as u8);
  store<u8>(buf + 3, 76 as u8);
  store<u8>(buf + 4, 32 as u8);
  store<u8>(buf + 5, (48 + ((code / 100) % 10)) as u8);
  store<u8>(buf + 6, (48 + ((code / 10) % 10)) as u8);
  store<u8>(buf + 7, (48 + (code % 10)) as u8);
  store<u8>(buf + 8, 10 as u8);
  host_print(buf, 9);
  return code;
}

// --- 4) O(log N) @Syscall Binary-Search Dispatch (>= 10 non-monotonic handlers) ---
@Syscall(100) fn w4Sc100(a0: i64, a1: i64): i64 { return a0 * (100 as i64) + a1; }
@Syscall(3)   fn w4Sc3(a0: i64): i64 { return a0 + (3000 as i64); }
@Syscall(42)  fn w4Sc42(a0: i64, a1: i64, a2: i64): i64 { return a0 + a1 + a2 + (42 as i64); }
@Syscall(7)   fn w4Sc7(): i64 { return 777 as i64; }
@Syscall(15)  fn w4Sc15(a0: i64): i64 { return a0 ^ (0x55 as i64); }
@Syscall(2)   fn w4Sc2(a0: i64, a1: i64): i64 { return a0 - a1 + (200 as i64); }
@Syscall(99)  fn w4Sc99(a0: i64): i64 { return a0 + (990 as i64); }
@Syscall(11)  fn w4Sc11(a0: i64, a1: i64, a2: i64, a3: i64): i64 { return a0 + a1 * (2 as i64) + a2 * (3 as i64) + a3 * (4 as i64); }
@Syscall(25)  fn w4Sc25(a0: i64): i64 { return a0 * (25 as i64); }
@Syscall(1)   fn w4Sc1(a0: i64): i64 { return a0 + (111 as i64); }
@Syscall(60)  fn w4Sc60(a0: i64): i64 { return a0 + (600 as i64); }

function testSyscallBinarySearch(): i32 {
  if (diSyscallDispatch(1 as i64, 5 as i64, 0 as i64, 0 as i64, 0 as i64) != (116 as i64)) return failStep(401);
  if (diSyscallDispatch(2 as i64, 30 as i64, 10 as i64, 0 as i64, 0 as i64) != (220 as i64)) return failStep(402);
  if (diSyscallDispatch(3 as i64, 9 as i64, 0 as i64, 0 as i64, 0 as i64) != (3009 as i64)) return failStep(403);
  if (diSyscallDispatch(7 as i64, 0 as i64, 0 as i64, 0 as i64, 0 as i64) != (777 as i64)) return failStep(404);
  if (diSyscallDispatch(11 as i64, 1 as i64, 2 as i64, 3 as i64, 4 as i64) != (30 as i64)) return failStep(405);
  if (diSyscallDispatch(15 as i64, 0xF0 as i64, 0 as i64, 0 as i64, 0 as i64) != (0xA5 as i64)) return failStep(406);
  if (diSyscallDispatch(25 as i64, 4 as i64, 0 as i64, 0 as i64, 0 as i64) != (100 as i64)) return failStep(407);
  if (diSyscallDispatch(42 as i64, 10 as i64, 20 as i64, 30 as i64, 0 as i64) != (102 as i64)) return failStep(408);
  if (diSyscallDispatch(60 as i64, 7 as i64, 0 as i64, 0 as i64, 0 as i64) != (607 as i64)) return failStep(409);
  if (diSyscallDispatch(99 as i64, 1 as i64, 0 as i64, 0 as i64, 0 as i64) != (991 as i64)) return failStep(410);
  if (diSyscallDispatch(100 as i64, 3 as i64, 14 as i64, 0 as i64, 0 as i64) != (314 as i64)) return failStep(411);

  // Unmapped syscall numbers must return -38 (-ENOSYS)
  if (diSyscallDispatch(0 as i64, 0 as i64, 0 as i64, 0 as i64, 0 as i64) != (KERR_NOSYS as i64)) return failStep(412);
  if (diSyscallDispatch(14 as i64, 0 as i64, 0 as i64, 0 as i64, 0 as i64) != (KERR_NOSYS as i64)) return failStep(413);
  if (diSyscallDispatch(50 as i64, 0 as i64, 0 as i64, 0 as i64, 0 as i64) != (KERR_NOSYS as i64)) return failStep(414);
  if (diSyscallDispatch(101 as i64, 0 as i64, 0 as i64, 0 as i64, 0 as i64) != (KERR_NOSYS as i64)) return failStep(415);
  if (diSyscallDispatch(-1 as i64, 0 as i64, 0 as i64, 0 as i64, 0 as i64) != (KERR_NOSYS as i64)) return failStep(416);

  wave4Log("WAVE4-DI-SYSCALL OK" as ptr<u8>, 19);
  return 0;
}

// --- 1) Fault-Fixup & Ring-3 Trap Frame + X86 SMAP/ExTable API ---
function testFaultFixupAndTrap(): i32 {
  let exTblPtr: usize = stdAlloc(exTableRequiredBytes(8) as i32);
  if (exTableInitAt(exTblPtr, 8) != KERR_OK) return failStep(101);

  // Insert 5 unsorted fault->fixup entries
  if (exTableAdd(exTblPtr, 0x403000 as usize, 0x403100 as usize, KERR_FAULT) != KERR_OK) return failStep(102);
  if (exTableAdd(exTblPtr, 0x401000 as usize, 0x401100 as usize, KERR_FAULT) != KERR_OK) return failStep(103);
  if (exTableAdd(exTblPtr, 0x405000 as usize, 0x405100 as usize, KERR_PERM) != KERR_OK) return failStep(104);
  if (exTableAdd(exTblPtr, 0x402000 as usize, 0x402100 as usize, KERR_FAULT) != KERR_OK) return failStep(105);
  if (exTableAdd(exTblPtr, 0x404000 as usize, 0x404100 as usize, KERR_FAULT) != KERR_OK) return failStep(106);
  if (exTableAdd(exTblPtr, 0x402000 as usize, 0x402200 as usize, KERR_FAULT) != KERR_EXIST) return failStep(107);
  if (exTableCount(exTblPtr) != 5) return failStep(108);

  if (exTableLookup(exTblPtr, 0x401000 as usize) != (0x401100 as usize)) return failStep(109);
  if (exTableLookup(exTblPtr, 0x403000 as usize) != (0x403100 as usize)) return failStep(110);
  if (exTableLookup(exTblPtr, 0x405000 as usize) != (0x405100 as usize)) return failStep(111);
  if (exTableLookup(exTblPtr, 0x409999 as usize) != (0 as usize)) return failStep(112);
  if (exTableLookupErrCode(exTblPtr, 0x405000 as usize) != KERR_PERM) return failStep(113);

  // TrapFrame initialization & Ring-3 user frame setup
  let tfPtr: usize = stdAlloc(trapFrameRequiredBytes() as i32);
  if (trapFrameInitAt(tfPtr) != KERR_OK) return failStep(114);
  trapBuildUserFrame(tfPtr, 0x402000 as usize, 0x7FFF8000 as usize, 0x1234 as usize, 0x202 as usize);
  let tf: TrapFrame = changetype<TrapFrame>(tfPtr);
  if (tf.isUser != 1 || tf.sp != (0x7FFF8000 as usize) || tf.arg0 != (0x1234 as usize)) return failStep(115);

  // Page fault fixup patches TrapFrame.ip (offset 0)
  if (exTableHandlePageFault(exTblPtr, 0x402000 as usize, 0x7FFF0010 as usize, tfPtr) != KERR_OK) return failStep(116);
  if (trapFrameGetIp(tfPtr) != (0x402100 as usize)) return failStep(117);
  let exTbl: ExTable = changetype<ExTable>(exTblPtr);
  if (exTbl.fixupHits != (1 as i64) || exTbl.lastFaultAddr != (0x7FFF0010 as usize)) return failStep(118);
  if (exTableHandlePageFault(exTblPtr, 0x409999 as usize, 0x7FFF0010 as usize, tfPtr) != KERR_FAULT) return failStep(119);

  // X86Hal ExTable + SMAP API check (with non-zero kPml4 so it runs on WASM)
  let x64HalPtr: usize = stdAlloc(sizeof(ArchHal));
  let x64StateBuf: usize = stdAlloc(sizeof(X86HalState));
  let x64PtPool: usize = alignUpPage(stdAlloc(8 * 4096));
  let x64Root: usize = alignUpPage(stdAlloc(2 * 4096));
  memZero(x64HalPtr, sizeof(ArchHal));
  memZero(x64StateBuf, sizeof(X86HalState));
  memZero(x64Root, 4096);
  if (x86HalInitAt(x64HalPtr, x64StateBuf, x64PtPool, 7, x64Root) == 0) return failStep(120);
  x86HalSetExTable(x64HalPtr, exTblPtr);
  if (x86HalSetSmap(x64HalPtr, 1) != KERR_OK) return failStep(121);
  if (x86SmapBegin(x64HalPtr) != KERR_OK) return failStep(122);
  let x64St: X86HalState = changetype<X86HalState>(x64StateBuf);
  if (x64St.smapEnabled != 1 || x64St.smapWindowDepth != 1) return failStep(123);

  let outFixupPtr: usize = stdAlloc(8);
  store<usize>(outFixupPtr, 0 as usize);
  if (x86HalFaultFixup(x64HalPtr, 0x401000 as usize, 0x7FFF1234 as usize, outFixupPtr) != KERR_OK) return failStep(124);
  if (load<usize>(outFixupPtr) != (0x401100 as usize) || x64St.smapWindowDepth != 0) return failStep(125);
  if (x86HalFaultFixup(x64HalPtr, 0x408888 as usize, 0x7FFF1234 as usize, outFixupPtr) != KERR_FAULT) return failStep(126);
  if (load<usize>(outFixupPtr) != (0 as usize)) return failStep(127);

  if (x86SmapBegin(x64HalPtr) != KERR_OK || x86SmapEnd(x64HalPtr) != KERR_OK) return failStep(128);
  if (x64St.smapWindowDepth != 0) return failStep(129);

  // FPU/SIMD context save/restore
  let fpuPtr: usize = stdAlloc(fpuContextRequiredBytes() as i32);
  if (fpuContextInitAt(fpuPtr) != KERR_OK) return failStep(130);
  let fpu: FpuContext = changetype<FpuContext>(fpuPtr);
  if (fpu.valid != 0 || fpu.mxcsr != FPU_DEFAULT_MXCSR || fpu.fcw != FPU_DEFAULT_FCW) return failStep(131);

  let fpuSrc: usize = stdAlloc(FPU_STATE_BYTES);
  let fpuDst: usize = stdAlloc(FPU_STATE_BYTES);
  memZero(fpuDst, FPU_STATE_BYTES);
  for (let i: i32 = 0; i < FPU_STATE_BYTES; i++) {
    store<u8>(fpuSrc + (i as usize), ((i * 7 + 3) & 0xFF) as u8);
  }
  if (trapSaveFpu(fpuPtr, fpuSrc) != KERR_OK) return failStep(132);
  if (fpu.valid != 1) return failStep(133);
  if (trapRestoreFpu(fpuPtr, fpuDst) != KERR_OK) return failStep(134);
  for (let i: i32 = 0; i < FPU_STATE_BYTES; i++) {
    if (load<u8>(fpuDst + (i as usize)) != load<u8>(fpuSrc + (i as usize))) return failStep(135);
  }

  // WasmSimHal + MicroSched + CSpace + trapHandleSyscall / trapHandleTimer / trapContextSwitch
  let halPtr: usize = stdAlloc(sizeof(ArchHal));
  let simStateBuf: usize = stdAlloc(sizeof(WasmSimHalState));
  let conBuf: usize = stdAlloc(1024);
  memZero(halPtr, sizeof(ArchHal));
  memZero(simStateBuf, sizeof(WasmSimHalState));
  if (wasmSimHalInitAt(halPtr, simStateBuf, 2, conBuf, 1024) == 0) return failStep(136);
  let simSt: WasmSimHalState = changetype<WasmSimHalState>(simStateBuf);
  wasmSimSetCpuId(halPtr, 0);
  wasmSimAdvanceTimeNs(halPtr, 5000 as i64);

  let schedPtr: usize = stdAlloc(microSchedRequiredBytes(8));
  if (microSchedInitAt(schedPtr, halPtr, 8, 2) == 0) return failStep(137);

  let objTblPtr: usize = stdAlloc(sizeof(CapObjectTable));
  let objMem: usize = stdAlloc(capObjTableRequiredBytes(16));
  capObjTableInitAt(objTblPtr, objMem, 16);

  let cdtPtr: usize = stdAlloc(sizeof(CdtPool));
  let cdtMem: usize = stdAlloc(cdtPoolRequiredBytes(32));
  cdtPoolInitAt(cdtPtr, cdtMem, 32);

  let cs0: usize = stdAlloc(sizeof(CSpace));
  let cs1: usize = stdAlloc(sizeof(CSpace));
  cspaceInitAt(cs0, stdAlloc(cspaceRequiredBytes(16)), 16, objTblPtr, cdtPtr);
  cspaceInitAt(cs1, stdAlloc(cspaceRequiredBytes(16)), 16, objTblPtr, cdtPtr);

  let root0: usize = halMmCreateRootVal(halPtr);
  let root1: usize = halMmCreateRootVal(halPtr);
  if (root0 == 0 || root1 == 0 || root0 == root1) return failStep(138);

  let tid0: i32 = microThreadSpawn(schedPtr, 0, 10, root0, cs0);
  let tid1: i32 = microThreadSpawn(schedPtr, 0, 10, root1, cs1);
  if (tid0 < 0 || tid1 < 0) return failStep(139);

  // Notification object for trapHandleSyscall -> microSyscallDispatch
  let notifPtr: usize = stdAlloc(sizeof(Notification));
  notifInit(notifPtr);
  let notifObjId: i32 = capObjAlloc(objTblPtr, CAP_OBJ_NOTIFICATION, notifPtr, 0 as i64, 0 as i64);
  let notifCap: i32 = cspaceMint(cs0, CAP_OBJ_NOTIFICATION, notifObjId, CAP_ALL, 0 as i64);
  if (notifCap < 0) return failStep(140);

  // Timer tick picks tid0 and sends EOI for vector 32
  let tf0Ptr: usize = stdAlloc(trapFrameRequiredBytes() as i32);
  let tf1Ptr: usize = stdAlloc(trapFrameRequiredBytes() as i32);
  trapFrameInitAt(tf0Ptr);
  trapFrameInitAt(tf1Ptr);
  trapBuildUserFrame(tf1Ptr, 0x500000 as usize, 0x7FFE0000 as usize, 77 as usize, 0x202 as usize);
  changetype<TrapFrame>(tf1Ptr).savedTid = tid1;

  let picked: i32 = trapHandleTimer(schedPtr, halPtr, 0, 32, tf0Ptr);
  if (picked != tid0 || microSchedCurrentTid(schedPtr, 0) != tid0) return failStep(141);
  if (simSt.irqEoiCount != 1 || simSt.lastEoiVec != 32) return failStep(142);
  if (changetype<TrapFrame>(tf0Ptr).kind != TRAP_KIND_TIMER) return failStep(143);

  // Syscall trap dispatch through microSyscallDispatch
  let sysRc: i64 = trapHandleSyscall(
    schedPtr,
    objTblPtr,
    halPtr,
    tid0,
    tf0Ptr,
    MSYS_NOTIF_SIGNAL as i32,
    notifCap as usize,
    0xA5 as usize,
    0 as usize,
    0 as usize
  );
  if (sysRc != (KERR_OK as i64) || trapFrameGetRet(tf0Ptr) != (0 as i64)) return failStep(144);
  if (changetype<TrapFrame>(tf0Ptr).kind != TRAP_KIND_SYSCALL) return failStep(145);
  if (changetype<Notification>(notifPtr).signals != (0xA5 as i64)) return failStep(146);

  // Invalid syscall through trapHandleSyscall sets negative return in TrapFrame
  let badSys: i64 = trapHandleSyscall(
    schedPtr, objTblPtr, halPtr, tid0, tf0Ptr, 999, 0 as usize, 0 as usize, 0 as usize, 0 as usize
  );
  if (badSys != (KERR_NOSYS as i64) || trapFrameGetRet(tf0Ptr) != (KERR_NOSYS as i64)) return failStep(147);

  // Context switch from tid0 (root0) -> tid1 (root1)
  let swBefore: i64 = simSt.switchCount;
  if (trapContextSwitch(schedPtr, halPtr, 0, tf0Ptr, tf1Ptr) != KERR_OK) return failStep(148);
  if (simSt.activeRoot != root1 || simSt.switchCount <= swBefore) return failStep(149);
  if (trapFrameGetIp(tf0Ptr) != (0x500000 as usize) || changetype<TrapFrame>(tf0Ptr).savedTid != tid1) {
    return failStep(150);
  }

  wave4Log("WAVE4-FAULT-TRAP OK" as ptr<u8>, 19);
  return 0;
}

// --- 2) TCP + DHCPv4 + DNSv4 ---
function testTcpDhcpDns(): i32 {
  let cliIp: u32 = ((10 << 24) | (0 << 16) | (2 << 8) | 15) as u32;
  let srvIp: u32 = ((10 << 24) | (0 << 16) | (2 << 8) | 2) as u32;
  let cliPort: u16 = 41234 as u16;
  let srvPort: u16 = 8080 as u16;

  let connBytes: i32 = tcpConnRequiredBytes(1024, 1024) as i32;
  let cliConnPtr: usize = stdAlloc(connBytes);
  let srvConnPtr: usize = stdAlloc(connBytes);
  if (tcpConnInitAt(cliConnPtr, 1024, 1024, cliIp, cliPort) != KERR_OK) return failStep(201);
  if (tcpConnInitAt(srvConnPtr, 1024, 1024, srvIp, srvPort) != KERR_OK) return failStep(202);
  if (tcpListen(srvConnPtr) != KERR_OK) return failStep(203);

  let cliConn: TcpConn = changetype<TcpConn>(cliConnPtr);
  let srvConn: TcpConn = changetype<TcpConn>(srvConnPtr);
  if (srvConn.state != TCP_LISTEN) return failStep(204);

  let segA: usize = stdAlloc(1600);
  let segB: usize = stdAlloc(1600);

  // 3-way handshake
  let synLen: i32 = tcpConnect(cliConnPtr, srvIp, srvPort, segA, 1600);
  if (synLen != 20 || cliConn.state != TCP_SYN_SENT) return failStep(205);

  let synAckLen: i32 = tcpInputSegment(srvConnPtr, cliIp, srvIp, segA, synLen, segB, 1600);
  if (synAckLen != 20 || srvConn.state != TCP_SYN_RCVD) return failStep(206);

  let ackLen: i32 = tcpInputSegment(cliConnPtr, srvIp, cliIp, segB, synAckLen, segA, 1600);
  if (ackLen != 20 || cliConn.state != TCP_ESTABLISHED) return failStep(207);

  let hsDone: i32 = tcpInputSegment(srvConnPtr, cliIp, srvIp, segA, ackLen, segB, 1600);
  if (hsDone != 0 || srvConn.state != TCP_ESTABLISHED) return failStep(208);

  // Client -> Server tcpSend / tcpRecv
  let msg1: ptr<u8> = "WAVE4-TCP-CLIENT-HELLO" as ptr<u8>;
  let msg1Len: i32 = 22;
  let s1Len: i32 = tcpSend(cliConnPtr, msg1 as usize, msg1Len, segA, 1600);
  if (s1Len != 20 + msg1Len || tcpTxPending(cliConnPtr) != msg1Len) return failStep(209);

  // Checksum corruption rejection
  let corruptSeg: usize = stdAlloc(256);
  memCopy(corruptSeg, segA, s1Len);
  store<u8>(corruptSeg + 16, (load<u8>(corruptSeg + 16) ^ (0xFF as u8)) as u8);
  if (tcpInputSegment(srvConnPtr, cliIp, srvIp, corruptSeg, s1Len, segB, 1600) != KERR_INVAL) {
    return failStep(210);
  }

  // Deliver valid segment -> ACK back -> verify window & tcpRecv
  let rAck1: i32 = tcpInputSegment(srvConnPtr, cliIp, srvIp, segA, s1Len, segB, 1600);
  if (rAck1 != 20 || tcpRxAvailable(srvConnPtr) != msg1Len) return failStep(211);
  if (srvConn.rcvWnd != (1024 - msg1Len)) return failStep(212);
  if (tcpInputSegment(cliConnPtr, srvIp, cliIp, segB, rAck1, segA, 1600) != 0) return failStep(213);
  if (tcpTxPending(cliConnPtr) != 0) return failStep(214);

  let rxBuf: usize = stdAlloc(128);
  memZero(rxBuf, 128);
  if (tcpRecv(srvConnPtr, rxBuf, 128) != msg1Len) return failStep(215);
  if (srvConn.rcvWnd != 1024) return failStep(216);
  for (let i: i32 = 0; i < msg1Len; i++) {
    if (load<u8>(rxBuf + (i as usize)) != msg1[i]) return failStep(217);
  }

  // Server -> Client bidirectional send + tcpTick retransmission test
  let msg2: ptr<u8> = "TCP-SERVER-ACK!" as ptr<u8>;
  let msg2Len: i32 = 15;
  let s2Len: i32 = tcpSend(srvConnPtr, msg2 as usize, msg2Len, segB, 1600);
  if (s2Len != 20 + msg2Len) return failStep(218);

  // Simulate lost segment: tick server RTO until retransmit fires
  let retxLen: i32 = 0;
  for (let t: i32 = 0; t < 16; t++) {
    retxLen = tcpTick(srvConnPtr, segA, 1600);
    if (retxLen > 0) break;
  }
  if (retxLen != 20 + msg2Len) return failStep(219);

  let rAck2: i32 = tcpInputSegment(cliConnPtr, srvIp, cliIp, segA, retxLen, segB, 1600);
  if (rAck2 != 20) return failStep(220);
  if (tcpInputSegment(srvConnPtr, cliIp, srvIp, segB, rAck2, segA, 1600) != 0) return failStep(221);
  if (tcpTxPending(srvConnPtr) != 0) return failStep(222);

  memZero(rxBuf, 128);
  if (tcpRecv(cliConnPtr, rxBuf, 128) != msg2Len) return failStep(223);
  for (let i: i32 = 0; i < msg2Len; i++) {
    if (load<u8>(rxBuf + (i as usize)) != msg2[i]) return failStep(224);
  }

  // Orderly FIN close
  let fin1Len: i32 = tcpClose(cliConnPtr, segA, 1600);
  if (fin1Len != 20 || cliConn.state != TCP_FIN_WAIT_1) return failStep(225);
  let finAck1Len: i32 = tcpInputSegment(srvConnPtr, cliIp, srvIp, segA, fin1Len, segB, 1600);
  if (finAck1Len != 20 || srvConn.state != TCP_CLOSE_WAIT) return failStep(226);
  if (tcpInputSegment(cliConnPtr, srvIp, cliIp, segB, finAck1Len, segA, 1600) != 0) return failStep(227);
  if (cliConn.state != TCP_FIN_WAIT_2) return failStep(228);

  let fin2Len: i32 = tcpClose(srvConnPtr, segB, 1600);
  if (fin2Len != 20 || srvConn.state != TCP_LAST_ACK) return failStep(229);
  let finAck2Len: i32 = tcpInputSegment(cliConnPtr, srvIp, cliIp, segB, fin2Len, segA, 1600);
  if (finAck2Len != 20 || cliConn.state != TCP_TIME_WAIT) return failStep(230);
  if (tcpInputSegment(srvConnPtr, cliIp, srvIp, segA, finAck2Len, segB, 1600) != 0) return failStep(231);
  if (srvConn.state != TCP_CLOSED) return failStep(232);

  // DHCPv4 DISCOVER -> OFFER -> REQUEST -> ACK
  let macBuf: usize = stdAlloc(8);
  store<u8>(macBuf + 0, 0x52 as u8);
  store<u8>(macBuf + 1, 0x54 as u8);
  store<u8>(macBuf + 2, 0x00 as u8);
  store<u8>(macBuf + 3, 0x12 as u8);
  store<u8>(macBuf + 4, 0x34 as u8);
  store<u8>(macBuf + 5, 0x56 as u8);

  let dhcpPkt: usize = stdAlloc(512);
  let leasePtr: usize = stdAlloc(sizeof(DhcpLease));
  let lease: DhcpLease = changetype<DhcpLease>(leasePtr);
  let xid: u32 = 0xCAFEBABE as u32;
  let offeredIp: u32 = ((10 << 24) | (0 << 16) | (2 << 8) | 42) as u32;
  let maskIp: u32 = ((255 << 24) | (255 << 16) | (255 << 8) | 0) as u32;
  let gwIp: u32 = ((10 << 24) | (0 << 16) | (2 << 8) | 1) as u32;
  let dnsSrvIp: u32 = ((10 << 24) | (0 << 16) | (2 << 8) | 3) as u32;

  let discLen: i32 = dhcpBuildDiscover(dhcpPkt, 512, macBuf, xid);
  if (discLen < 245) return failStep(233);

  let offLen: i32 = dhcpBuildOffer(dhcpPkt, 512, macBuf, xid, offeredIp, srvIp, maskIp, gwIp, dnsSrvIp, 7200 as u32);
  if (offLen < 260) return failStep(234);
  if (dhcpParseOffer(dhcpPkt, offLen, xid, leasePtr) != KERR_OK) return failStep(235);
  if (
    lease.msgType != DHCP_OFFER ||
    lease.offeredIp != offeredIp ||
    lease.serverIp != srvIp ||
    lease.subnetMask != maskIp ||
    lease.routerIp != gwIp ||
    lease.dnsIp != dnsSrvIp ||
    lease.leaseSec != (7200 as u32)
  ) {
    return failStep(236);
  }

  let reqLen: i32 = dhcpBuildRequest(dhcpPkt, 512, macBuf, xid, lease.offeredIp, lease.serverIp);
  if (reqLen < 255) return failStep(237);

  let ackPktLen: i32 = dhcpBuildAck(dhcpPkt, 512, macBuf, xid, offeredIp, srvIp, maskIp, gwIp, dnsSrvIp, 7200 as u32);
  if (ackPktLen < 260) return failStep(238);
  if (dhcpParseAck(dhcpPkt, ackPktLen, xid, leasePtr) != KERR_OK) return failStep(239);
  if (lease.msgType != DHCP_ACK || lease.offeredIp != offeredIp || lease.dnsIp != dnsSrvIp) {
    return failStep(240);
  }

  // DNSv4 A-record query -> compressed (0xC0) response
  let dnsPkt: usize = stdAlloc(512);
  let dnsHost: ptr<u8> = "node.modelscript.org" as ptr<u8>;
  let dnsQid: u16 = 0x4242 as u16;
  let qLen: i32 = dnsBuildQueryA(dnsPkt, 512, dnsQid, dnsHost as usize, 20);
  if (qLen <= 20) return failStep(241);

  let expectedDnsIp: u32 = ((192 << 24) | (0 << 16) | (2 << 8) | 99) as u32;
  let rLen: i32 = dnsBuildResponseA(dnsPkt, 512, dnsQid, dnsHost as usize, 20, expectedDnsIp, 600 as u32);
  if (rLen <= qLen) return failStep(242);

  let dnsResPtr: usize = stdAlloc(sizeof(DnsResult));
  let dnsRes: DnsResult = changetype<DnsResult>(dnsResPtr);
  if (dnsParseResponseA(dnsPkt, rLen, dnsQid, dnsResPtr) != KERR_OK) return failStep(243);
  if (
    dnsRes.id != dnsQid ||
    dnsRes.rcode != DNS_RCODE_OK ||
    dnsRes.qtype != DNS_TYPE_A ||
    dnsRes.ipAddr != expectedDnsIp ||
    dnsRes.ttl != (600 as u32)
  ) {
    return failStep(244);
  }

  wave4Log("WAVE4-NET-TCP-DHCP-DNS OK" as ptr<u8>, 25);
  return 0;
}

// --- 3) Persistent SimpleFS + MSI-X/IOMMU ---
struct W4RamDisk {
  basePtr: usize;
  totalBlocks: u32;
}

function w4RamBlkOp(reqPtr: usize): i32 {
  if (reqPtr == 0) return KERR_INVAL;
  let req: SfsBlkReq = changetype<SfsBlkReq>(reqPtr);
  if (req.devCtx == 0 || req.bufPtr == 0 || req.count <= 0) return KERR_INVAL;
  let disk: W4RamDisk = changetype<W4RamDisk>(req.devCtx);
  if (req.lba + (req.count as u32) > disk.totalBlocks) return KERR_INVAL;
  let diskOff: usize = disk.basePtr + ((req.lba as usize) * (SFS_BLK_SIZE as usize));
  let bytes: i32 = req.count * SFS_BLK_SIZE;
  if (req.op == SFS_BLK_READ) {
    memCopy(req.bufPtr, diskOff, bytes);
    return KERR_OK;
  }
  if (req.op == SFS_BLK_WRITE) {
    memCopy(diskOff, req.bufPtr, bytes);
    return KERR_OK;
  }
  return KERR_INVAL;
}

function testSimpleFsAndIommu(): i32 {
  let totalBlocks: u32 = 64 as u32;
  let diskPtr: usize = stdAlloc(sizeof(W4RamDisk));
  let diskMem: usize = stdAlloc((totalBlocks as i32) * SFS_BLK_SIZE);
  memZero(diskMem, (totalBlocks as i32) * SFS_BLK_SIZE);
  let disk: W4RamDisk = changetype<W4RamDisk>(diskPtr);
  disk.basePtr = diskMem;
  disk.totalBlocks = totalBlocks;

  let blkFn: usize = fnAddr(w4RamBlkOp);
  if (sfsFormat(blkFn, diskPtr, totalBlocks) != KERR_OK) return failStep(301);

  let fsBytes: i32 = sfsRequiredBytes() as i32;
  let fsMem1: usize = stdAlloc(fsBytes);
  if (sfsMountAt(fsMem1, blkFn, diskPtr) != KERR_OK) return failStep(302);

  let ino1: i32 = sfsCreate(fsMem1, "/boot.cfg" as usize, 9, SFS_TYPE_FILE);
  let ino2: i32 = sfsCreate(fsMem1, "/kernel.bin" as usize, 11, SFS_TYPE_FILE);
  if (ino1 < 1 || ino2 < 1 || ino1 == ino2) return failStep(303);

  // Unaligned & overlapping write on file 1
  let buf1: usize = stdAlloc(256);
  for (let i: i32 = 0; i < 200; i++) store<u8>(buf1 + (i as usize), ((i + 17) & 0xFF) as u8);
  if (sfsWrite(fsMem1, ino1, 0 as u32, buf1, 200) != 200) return failStep(304);
  let patch1: usize = stdAlloc(64);
  for (let i: i32 = 0; i < 50; i++) store<u8>(patch1 + (i as usize), ((i ^ 0xA5) & 0xFF) as u8);
  if (sfsWrite(fsMem1, ino1, 150 as u32, patch1, 50) != 50) return failStep(305);

  // Multi-block write (6000 bytes -> 2 blocks) on file 2
  let bigLen: i32 = 6000;
  let bigBuf: usize = stdAlloc(bigLen);
  for (let i: i32 = 0; i < bigLen; i++) store<u8>(bigBuf + (i as usize), ((i * 13 + 7) & 0xFF) as u8);
  if (sfsWrite(fsMem1, ino2, 0 as u32, bigBuf, bigLen) != bigLen) return failStep(306);

  let outStatSize: usize = stdAlloc(4);
  let outStatType: usize = stdAlloc(4);
  if (sfsStat(fsMem1, ino2, outStatSize, outStatType) != KERR_OK) return failStep(307);
  if (load<u32>(outStatSize) != (bigLen as u32) || load<i32>(outStatType) != SFS_TYPE_FILE) return failStep(308);

  if (sfsSync(fsMem1) != KERR_OK) return failStep(309);

  // Remount into a brand-new fsMem2 arena to prove on-disk persistence
  let fsMem2: usize = stdAlloc(fsBytes);
  if (sfsMountAt(fsMem2, blkFn, diskPtr) != KERR_OK) return failStep(310);

  let rIno1: i32 = sfsLookup(fsMem2, "/boot.cfg" as usize, 9);
  let rIno2: i32 = sfsLookup(fsMem2, "/kernel.bin" as usize, 11);
  if (rIno1 != ino1 || rIno2 != ino2) return failStep(311);

  let read1: usize = stdAlloc(256);
  memZero(read1, 256);
  if (sfsRead(fsMem2, rIno1, 0 as u32, read1, 256) != 200) return failStep(312);
  for (let i: i32 = 0; i < 150; i++) {
    if (load<u8>(read1 + (i as usize)) != ((i + 17) & 0xFF) as u8) return failStep(313);
  }
  for (let i: i32 = 0; i < 50; i++) {
    if (load<u8>(read1 + ((150 + i) as usize)) != ((i ^ 0xA5) & 0xFF) as u8) return failStep(314);
  }

  // Unaligned read across block boundary on file 2
  let read2: usize = stdAlloc(2048);
  memZero(read2, 2048);
  if (sfsRead(fsMem2, rIno2, 4000 as u32, read2, 2048) != 2000) return failStep(315);
  for (let i: i32 = 0; i < 2000; i++) {
    if (load<u8>(read2 + (i as usize)) != (((4000 + i) * 13 + 7) & 0xFF) as u8) return failStep(316);
  }

  // Unlink & space reclamation check
  let sb2: SfsSuperblock = changetype<SfsSuperblock>(changetype<SimpleFs>(fsMem2).sbPtr);
  let freeBefore: u32 = sb2.freeBlocks;
  let inodesBefore: u32 = sb2.freeInodes;
  if (sfsUnlink(fsMem2, "/kernel.bin" as usize, 11) != KERR_OK) return failStep(317);
  if (sb2.freeBlocks != freeBefore + (2 as u32) || sb2.freeInodes != inodesBefore + (1 as u32)) {
    return failStep(318);
  }
  if (sfsLookup(fsMem2, "/kernel.bin" as usize, 11) != KERR_NOENT) return failStep(319);
  if (sfsSync(fsMem2) != KERR_OK) return failStep(320);

  let fsMem3: usize = stdAlloc(fsBytes);
  if (sfsMountAt(fsMem3, blkFn, diskPtr) != KERR_OK) return failStep(321);
  if (sfsLookup(fsMem3, "/kernel.bin" as usize, 11) != KERR_NOENT) return failStep(322);
  if (sfsLookup(fsMem3, "/boot.cfg" as usize, 9) != ino1) return failStep(323);

  // MSI-X table configuration + masking + readback (with simulated MMIO BAR)
  let msixMem: usize = stdAlloc(msixRequiredBytes(4) as i32);
  let msixBar: usize = stdAlloc(256);
  memZero(msixBar, 256);
  if (msixInitAt(msixMem, msixBar, 0x40 as u32, 4) != KERR_OK) return failStep(324);
  if (msixConfigVector(msixMem, 2, 0xFEE00000 as u64, 0x42 as u32, 1) != KERR_OK) return failStep(325);

  let outAddr: usize = stdAlloc(8);
  let outData: usize = stdAlloc(4);
  let outCtrl: usize = stdAlloc(4);
  if (msixReadEntry(msixMem, 2, outAddr, outData, outCtrl) != KERR_OK) return failStep(326);
  if (
    load<u64>(outAddr) != (0xFEE00000 as u64) ||
    load<u32>(outData) != (0x42 as u32) ||
    load<u32>(outCtrl) != (1 as u32)
  ) {
    return failStep(327);
  }
  if (msixSetMask(msixMem, 2, 0) != KERR_OK) return failStep(328);
  if (msixReadEntry(msixMem, 2, outAddr, outData, outCtrl) != KERR_OK) return failStep(329);
  if (load<u32>(outCtrl) != (0 as u32)) return failStep(330);

  // IOMMU DMA domain isolation + RO/RW enforcement + fault/perm rejection
  let iommuMem: usize = stdAlloc(iommuRequiredBytes(8, 16) as i32);
  if (iommuInitAt(iommuMem, 1 as u32, 8, 16) != KERR_OK) return failStep(331);
  let bdfGood: u32 = 0x0018 as u32;
  let bdfBad: u32 = 0x0020 as u32;
  if (iommuAttachDevice(iommuMem, bdfGood) != KERR_OK) return failStep(332);
  if (iommuIsAttached(iommuMem, bdfGood) != 1 || iommuIsAttached(iommuMem, bdfBad) != 0) return failStep(333);

  if (iommuMapIova(iommuMem, 0x100000 as u64, 0x200000 as u64, 8192 as usize, IOMMU_READ | IOMMU_WRITE) != KERR_OK) {
    return failStep(334);
  }
  if (iommuMapIova(iommuMem, 0x104000 as u64, 0x300000 as u64, 4096 as usize, IOMMU_READ) != KERR_OK) {
    return failStep(335);
  }

  let outPhys: usize = stdAlloc(8);
  if (iommuTranslate(iommuMem, bdfGood, 0x101234 as u64, IOMMU_READ | IOMMU_WRITE, outPhys) != KERR_OK) {
    return failStep(336);
  }
  if (load<u64>(outPhys) != (0x201234 as u64)) return failStep(337);

  if (iommuTranslate(iommuMem, bdfGood, 0x104100 as u64, IOMMU_READ, outPhys) != KERR_OK) {
    return failStep(338);
  }
  if (load<u64>(outPhys) != (0x300100 as u64)) return failStep(339);

  // Write to RO page -> KERR_PERM
  if (iommuTranslate(iommuMem, bdfGood, 0x104100 as u64, IOMMU_WRITE, outPhys) != KERR_PERM) return failStep(340);
  // Unattached BDF -> KERR_PERM
  if (iommuTranslate(iommuMem, bdfBad, 0x101234 as u64, IOMMU_READ, outPhys) != KERR_PERM) return failStep(341);
  // Unmapped IOVA -> KERR_FAULT
  if (iommuTranslate(iommuMem, bdfGood, 0x999000 as u64, IOMMU_READ, outPhys) != KERR_FAULT) return failStep(342);

  let dom: IommuDomain = changetype<IommuDomain>(iommuMem);
  if (dom.devCount != 1 || dom.mapCount != 2) return failStep(343);

  wave4Log("WAVE4-SIMPLEFS-MSIX-IOMMU OK" as ptr<u8>, 28);
  return 0;
}

export fn main(): i32 {
  stdArenaInit(128);

  let rc: i32 = testFaultFixupAndTrap();
  if (rc != 0) return rc;

  rc = testTcpDhcpDns();
  if (rc != 0) return rc;

  rc = testSimpleFsAndIommu();
  if (rc != 0) return rc;

  rc = testSyscallBinarySearch();
  if (rc != 0) return rc;

  wave4Log("MICROKERNEL-WAVE4-OK" as ptr<u8>, 20);
  return 0;
}
