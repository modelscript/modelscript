// SPDX-License-Identifier: AGPL-3.0-or-later
// Wave 3 Microkernel Verification Suite (Stream K / Stage 303).
// Verifies:
//   1. WASM emitter fixes: unary `~` on i64/u64, NK_RECORD_LIT with i64 fields, const i64
//   2. klog.ms + kpanic.ms: multi-CPU/timestamp ring logging, wraparound, flush to HAL, non-halting panic
//   3. virtio_net_mmio.ms: Ethernet/IPv4/UDP frame TX/RX loopback + IRQ -> IoRing CQEs + netParseUdpPayload
//   4. micro_posix.ms: KernelConfig boot + blk/fs/net servers + MicroPosixCtx file & UDP syscalls

import { host_print, stdAlloc, stdArenaInit } from "../std/alloc/arena";
import {
  KERR_OK,
  MM_READ,
  MM_WRITE,
  alignUpPage,
  memZero,
} from "../std/sys/core/types";
import {
  KLOG_DEBUG,
  KLOG_ERROR,
  KLOG_FATAL,
  KLOG_INFO,
  KLOG_WARN,
  KLogEntry,
  klogCount,
  klogEntryMsgPtr,
  klogFlushToHal,
  klogInitAt,
  klogReadEntry,
  klogRequiredBytes,
  klogTotalWritten,
  klogWrite,
} from "../std/sys/core/klog";
import {
  kpanicCode,
  kpanicInitAt,
  kpanicRequiredBytes,
  kpanicTrigger,
  kpanicTriggered,
} from "../std/sys/core/kpanic";
import { ArchHal, HalCallArgs } from "../std/sys/arch/hal";
import {
  WasmSimHalState,
  provideWasmSimHal,
  wasmSimAdvanceTimeNs,
  wasmSimSetCpuId,
} from "../std/sys/arch/wasm_sim";
import {
  CAP_ALL,
  CAP_READ,
  CAP_SEND,
  CAP_WRITE,
} from "../std/sys/cap/rights";
import {
  CAP_OBJ_ENDPOINT,
  CAP_OBJ_IORING,
  CAP_OBJ_VMO,
  capObjAlloc,
} from "../std/sys/cap/objects";
import {
  CSpace,
  cspaceDerive,
  cspaceInitAt,
  cspaceMint,
  cspaceRequiredBytes,
} from "../std/sys/cap/cspace";
import { Endpoint, ipcEndpointInit } from "../std/sys/micro/ipc";
import { microThreadSpawn } from "../std/sys/micro/sched";
import {
  IORING_OP_NET_RX,
  IORING_OP_NET_TX,
  IoCqe,
  ioRingInitAt,
  ioRingPopCqe,
  ioRingRequiredBytes,
} from "../std/sys/io/io_uring";
import { vmoCreate } from "../std/sys/mm/vmo";
import {
  KernelConfig,
  MEM_KIND_RAM,
  kernelConfigAddRegion,
  kernelConfigAddService,
  kernelConfigDefaultBufferAt,
  kernelConfigRequiredBytes,
  validateKernelConfig,
} from "../std/sys/config/config";
import {
  MicroKernel,
  kernelBootFromConfig,
  kernelBootRequiredBytes,
  kernelGetLastBooted,
} from "../std/sys/config/boot";
import { registryResolve } from "../std/sys/config/registry";
import { VirtioMmioDev, virtioMmioRingBytes } from "../std/sys/drv/virtio_mmio";
import {
  VirtioNetMmioDev,
  virtioNetMmioGetMac,
  virtioNetMmioHandleIrq,
  virtioNetMmioInit,
  virtioNetMmioQueueBytes,
  virtioNetMmioSimLoopback,
  virtioNetMmioSimSetup,
  virtioNetMmioSubmitRx,
  virtioNetMmioSubmitTx,
} from "../std/sys/drv/virtio_net_mmio";
import { netBuildUdpPacket, netParseUdpPayload } from "../std/net/netstack";
import {
  blkServerHandleIpcOnce,
  blkServerInitAt,
  blkServerRegister,
  blkServerRequiredBytes,
  blkServerSetCaps,
} from "../std/sys/servers/blk_server";
import {
  FS_O_CREAT,
  FS_O_RDONLY,
  FS_O_RDWR,
  fsServerHandleIpcOnce,
  fsServerInitAt,
  fsServerPollPendingBlk,
  fsServerRequiredBytes,
} from "../std/sys/servers/fs_server";
import {
  netServerHandleIpcOnce,
  netServerInitAt,
  netServerRequiredBytes,
  netServerSetCaps,
} from "../std/sys/servers/net_server";
import {
  microPosixAttachPump,
  microPosixClose,
  microPosixInitAt,
  microPosixOpen,
  microPosixRead,
  microPosixRequiredBytes,
  microPosixRecvUdp,
  microPosixSendUdp,
  microPosixSetNetAddr,
  microPosixStat,
  microPosixWrite,
} from "../std/sys/posix/micro_posix";

const WAVE3_CONST_I64: i64 = 512 as i64;
const WAVE3_CONST_MASK: i64 = 0x123456789 as i64;

function waveLog(msg: ptr<u8>, len: i32): void {
  host_print(msg as usize, len);
  let nl: usize = stdAlloc(4);
  store<u8>(nl, 10 as u8);
  host_print(nl, 1);
}

function failStep(code: i32): i32 {
  let buf: usize = stdAlloc(32);
  store<u8>(buf + 0, 70 as u8);
  store<u8>(buf + 1, 65 as u8);
  store<u8>(buf + 2, 73 as u8);
  store<u8>(buf + 3, 76 as u8);
  store<u8>(buf + 4, 32 as u8);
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

function bytesContain(hayPtr: usize, hayLen: i32, needlePtr: usize, needleLen: i32): bool {
  if (hayPtr == 0 || needlePtr == 0 || needleLen <= 0 || hayLen < needleLen) return false;
  for (let i: i32 = 0; i <= hayLen - needleLen; i++) {
    let ok: bool = true;
    for (let j: i32 = 0; j < needleLen; j++) {
      if (load<u8>(hayPtr + ((i + j) as usize)) != load<u8>(needlePtr + (j as usize))) {
        ok = false;
        break;
      }
    }
    if (ok) return true;
  }
  return false;
}

// --- 1) WASM Emitter Fixes ---
function testWave3EmitterFixes(): i32 {
  // 1a) Unary ~ on i64 and u64
  let invI64: i64 = ~(0xFF as i64);
  let expI64: i64 = (-1 as i64) ^ (0xFF as i64);
  if (invI64 != expI64) return failStep(101);
  if (((invI64 >> (32 as i64)) & (0xFFFFFFFF as i64)) != (0xFFFFFFFF as i64)) return failStep(102);

  let invU64: u64 = ~(0xFF as u64);
  let expU64: u64 = ((-1 as i64) as u64) ^ (0xFF as u64);
  if (invU64 != expU64) return failStep(103);

  // 1b) NK_RECORD_LIT with i64 fields
  let pkt: HalCallArgs = HalCallArgs {
    a0: 0x123456789 as i64,
    a1: 0x1020304050607080 as i64,
    a2: -42 as i64,
    a3: 0 as i64,
    ret: 99 as i64,
  };
  if (pkt.a0 != (0x123456789 as i64)) return failStep(104);
  if (pkt.a1 != (0x1020304050607080 as i64)) return failStep(105);
  if (pkt.a2 != (-42 as i64)) return failStep(106);
  if (pkt.a3 != (0 as i64)) return failStep(107);
  if (pkt.ret != (99 as i64)) return failStep(108);

  // 1c) Module const i64
  if (WAVE3_CONST_I64 != (512 as i64)) return failStep(109);
  if ((WAVE3_CONST_MASK + WAVE3_CONST_I64) != ((0x123456789 as i64) + (512 as i64))) {
    return failStep(110);
  }

  waveLog("WAVE3-EMITTER OK" as ptr<u8>, 16);
  return 0;
}

// --- 2) klog.ms + kpanic.ms ---
function testWave3KlogAndKpanic(halPtr: usize): i32 {
  let logBytes: i32 = klogRequiredBytes(8);
  let logMem: usize = stdAlloc(logBytes);
  let logPtr: usize = klogInitAt(logMem, 8, halPtr);
  if (logPtr == 0) return failStep(201);

  wasmSimSetCpuId(halPtr, 0);
  wasmSimAdvanceTimeNs(halPtr, 1000 as i64);
  if (klogWrite(logPtr, KLOG_DEBUG, "boot cpu0" as usize, 9) != 0) return failStep(202);

  wasmSimSetCpuId(halPtr, 1);
  wasmSimAdvanceTimeNs(halPtr, 2500 as i64);
  if (klogWrite(logPtr, KLOG_INFO, "sched cpu1" as usize, 10) != 1) return failStep(203);

  wasmSimSetCpuId(halPtr, 2);
  wasmSimAdvanceTimeNs(halPtr, 5000 as i64);
  if (klogWrite(logPtr, KLOG_WARN, "warn cpu2" as usize, 9) != 2) return failStep(204);

  wasmSimSetCpuId(halPtr, 3);
  wasmSimAdvanceTimeNs(halPtr, 10000 as i64);
  if (klogWrite(logPtr, KLOG_ERROR, "err cpu3" as usize, 8) != 3) return failStep(205);

  // Write 10 more entries to force ring wraparound (cap = 8, total = 14)
  for (let i: i32 = 0; i < 10; i++) {
    wasmSimSetCpuId(halPtr, i & 3);
    wasmSimAdvanceTimeNs(halPtr, 500 as i64);
    let seq: i32 = klogWrite(logPtr, KLOG_INFO, "ring wrap msg" as usize, 13);
    if (seq != 4 + i) return failStep(206);
  }

  if (klogTotalWritten(logPtr) != 14) return failStep(207);
  if (klogCount(logPtr) != 8) return failStep(208);

  let entPtr: usize = stdAlloc(sizeof(KLogEntry));
  let ent: KLogEntry = changetype<KLogEntry>(entPtr);

  if (!klogReadEntry(logPtr, 0, entPtr)) return failStep(209);
  if (ent.seq != 6 || ent.cpuId != 2) return failStep(210);

  if (!klogReadEntry(logPtr, 7, entPtr)) return failStep(211);
  if (ent.seq != 13 || ent.cpuId != 1 || ent.timestampNs <= (18500 as i64)) return failStep(212);

  // Flush ring buffer into wasm_sim console
  let st: WasmSimHalState = changetype<WasmSimHalState>(changetype<ArchHal>(halPtr).statePtr);
  let beforeBytes: i32 = st.consoleTotalBytes;
  let flushed: i32 = klogFlushToHal(logPtr, halPtr);
  if (flushed != 8) return failStep(213);
  if (st.consoleTotalBytes <= beforeBytes) return failStep(214);
  if (!bytesContain(st.consoleBuf, st.consoleLen, "[INFO] seq=" as usize, 11)) return failStep(215);

  // Non-halting kpanicTrigger (haltOnPanic = 0)
  let panicPtr: usize = stdAlloc(kpanicRequiredBytes());
  if (kpanicInitAt(panicPtr, halPtr, logPtr, 0) == 0) return failStep(216);
  if (kpanicTriggered(panicPtr)) return failStep(217);

  let rc: i32 = kpanicTrigger(panicPtr, 77, "kernel test panic" as usize, 17);
  if (rc != 77) return failStep(218);
  if (!kpanicTriggered(panicPtr) || kpanicCode(panicPtr) != 77) return failStep(219);
  if (klogTotalWritten(logPtr) != 15) return failStep(220);

  if (!klogReadEntry(logPtr, 7, entPtr)) return failStep(221);
  if (ent.level != KLOG_FATAL || ent.msgLen != 17) return failStep(222);
  if (!bytesContain(klogEntryMsgPtr(entPtr), ent.msgLen, "kernel test panic" as usize, 17)) {
    return failStep(223);
  }
  if (!bytesContain(st.consoleBuf, st.consoleLen, "PANIC: kernel test panic" as usize, 24)) {
    return failStep(224);
  }

  waveLog("WAVE3-KLOG-KPANIC OK" as ptr<u8>, 20);
  return 0;
}

// --- 3) virtio_net_mmio.ms ---
function testWave3VirtioNetMmio(): i32 {
  let mmioBase: usize = stdAlloc(512);
  let devPtr: usize = stdAlloc(sizeof(VirtioNetMmioDev));
  let qSize: i32 = 16;
  let qBytes: i32 = virtioNetMmioQueueBytes(qSize);
  let rxRingMem: usize = stdAlloc(qBytes);
  let txRingMem: usize = stdAlloc(qBytes);
  let notifPtr: usize = stdAlloc(8);
  memZero(notifPtr, 8);

  virtioNetMmioSimSetup(mmioBase, qSize);
  if (virtioNetMmioInit(devPtr, mmioBase, rxRingMem, txRingMem, qSize, notifPtr, 3 as i64) != KERR_OK) {
    return failStep(301);
  }

  let devMac: usize = stdAlloc(8);
  if (virtioNetMmioGetMac(devPtr, devMac) != KERR_OK) return failStep(302);
  if (load<u8>(devMac + 0) != (0x02 as u8) || load<u8>(devMac + 5) != (0x01 as u8)) {
    return failStep(303);
  }

  let dstMac: usize = stdAlloc(8);
  store<u8>(dstMac + 0, 0x02 as u8);
  store<u8>(dstMac + 5, 0x02 as u8);

  let txPayload: ptr<u8> = "VIRTIO-NET-MMIO-UDP!" as ptr<u8>;
  let txPayLen: i32 = 20;
  let txFrameBuf: usize = stdAlloc(256);
  let srcIp: i32 = (10 << 24) | (0 << 16) | (2 << 8) | 15;
  let dstIp: i32 = (10 << 24) | (0 << 16) | (2 << 8) | 2;
  let frameLen: i32 = netBuildUdpPacket(
    txFrameBuf,
    devMac,
    dstMac,
    srcIp,
    dstIp,
    4000,
    9000,
    txPayload as usize,
    txPayLen
  );
  if (frameLen != 42 + txPayLen) return failStep(304);

  let rxFrameBuf: usize = stdAlloc(256);
  memZero(rxFrameBuf, 256);

  if (virtioNetMmioSubmitRx(devPtr, rxFrameBuf, 256, 2001 as i64) != KERR_OK) return failStep(305);
  if (virtioNetMmioSubmitTx(devPtr, txFrameBuf, frameLen, 1001 as i64) != KERR_OK) return failStep(306);

  if (virtioNetMmioSimLoopback(devPtr) != 1) return failStep(307);
  if ((load<i32>(notifPtr) & (1 << 3)) == 0) return failStep(308);

  let ioRingPtr: usize = ioRingInitAt(stdAlloc(ioRingRequiredBytes(8, 8, 2)), 8, 8, 2);
  if (ioRingPtr == 0) return failStep(309);

  let completed: i32 = virtioNetMmioHandleIrq(devPtr, ioRingPtr);
  if (completed != 2) return failStep(310);

  let cqePtr: usize = stdAlloc(sizeof(IoCqe));
  let cqe: IoCqe = changetype<IoCqe>(cqePtr);

  if (!ioRingPopCqe(ioRingPtr, cqePtr)) return failStep(311);
  if (cqe.opcode != IORING_OP_NET_TX || cqe.userData != (1001 as i64) || cqe.res != (frameLen as i64)) {
    return failStep(312);
  }

  if (!ioRingPopCqe(ioRingPtr, cqePtr)) return failStep(313);
  if (cqe.opcode != IORING_OP_NET_RX || cqe.userData != (2001 as i64) || cqe.res != (frameLen as i64)) {
    return failStep(314);
  }

  let outPortPtr: ptr<i32> = stdAlloc(4) as ptr<i32>;
  let outPayBuf: usize = stdAlloc(128);
  let parsedLen: i32 = netParseUdpPayload(rxFrameBuf, frameLen, outPortPtr as usize, outPayBuf);
  if (parsedLen != txPayLen || outPortPtr[0] != 9000) return failStep(315);
  for (let i: i32 = 0; i < txPayLen; i++) {
    if (load<u8>(outPayBuf + (i as usize)) != txPayload[i]) return failStep(316);
  }

  waveLog("WAVE3-VIRTIO-NET-MMIO OK" as ptr<u8>, 24);
  return 0;
}

// --- 4) micro_posix.ms ---
struct Wave3PumpCtx {
  schedPtr: usize;
  blkSrvPtr: usize;
  fsSrvPtr: usize;
  netSrvPtr: usize;
  blkEpPtr: usize;
  fsEpPtr: usize;
  netEpPtr: usize;
  tBlk: i32;
  tFs: i32;
  tNet: i32;
}

function wave3ServerPump(ctxPtr: usize): i32 {
  if (ctxPtr == 0) return 0;
  let p: Wave3PumpCtx = changetype<Wave3PumpCtx>(ctxPtr);
  if (changetype<Endpoint>(p.fsEpPtr).sendHeadTid >= 0) {
    fsServerHandleIpcOnce(p.fsSrvPtr, p.schedPtr, p.tFs);
  }
  fsServerPollPendingBlk(p.fsSrvPtr, p.schedPtr, p.tFs);
  if (changetype<Endpoint>(p.blkEpPtr).sendHeadTid >= 0) {
    blkServerHandleIpcOnce(p.blkSrvPtr, p.schedPtr, p.tBlk);
  }
  if (changetype<Endpoint>(p.netEpPtr).sendHeadTid >= 0) {
    netServerHandleIpcOnce(p.netSrvPtr, p.schedPtr, p.tNet);
  }
  return 0;
}

function testWave3MicroPosix(halPtr: usize): i32 {
  // Declarative KernelConfig + kernelBootFromConfig
  let cfgMem: usize = stdAlloc(kernelConfigRequiredBytes(4, 4));
  let cfgPtr: usize = kernelConfigDefaultBufferAt(cfgMem, 4, 4);
  let cfg: KernelConfig = changetype<KernelConfig>(cfgPtr);

  let ramBytes: usize = 256 * 1024;
  let ramBase: usize = alignUpPage(stdAlloc((ramBytes as i32) + 4096));
  if (kernelConfigAddRegion(cfgPtr, ramBase, ramBytes, MEM_KIND_RAM, MM_READ | MM_WRITE) < 0) {
    return failStep(401);
  }
  cfg.sched.smpCores = 1;
  cfg.sched.maxThreads = 16;
  cfg.caps.maxObjects = 64;
  cfg.caps.maxCdtNodes = 128;
  cfg.caps.defaultCSpaceSlots = 32;

  if (kernelConfigAddService(cfgPtr, "blk_svc" as usize, 7, 24, 0, 0 as usize, 0 as usize) < 0) return failStep(402);
  if (kernelConfigAddService(cfgPtr, "fs_svc" as usize, 6, 22, 0, 0 as usize, 0 as usize) < 0) return failStep(403);
  if (kernelConfigAddService(cfgPtr, "net_svc" as usize, 7, 20, 0, 0 as usize, 0 as usize) < 0) return failStep(404);
  if (validateKernelConfig(cfgPtr) != KERR_OK) return failStep(405);

  let bootNeed: i32 = kernelBootRequiredBytes(cfgPtr);
  if (bootNeed <= 0) return failStep(406);
  let workMem: usize = stdAlloc(bootNeed + 64);
  if (kernelBootFromConfig(cfgPtr, halPtr, workMem, bootNeed + 64) != KERR_OK) return failStep(407);

  let mkPtr: usize = kernelGetLastBooted();
  if (mkPtr == 0) return failStep(408);
  let mk: MicroKernel = changetype<MicroKernel>(mkPtr);
  if (mk.serviceCount != 3) return failStep(409);

  let schedPtr: usize = mk.schedPtr;
  let objTblPtr: usize = mk.objTablePtr;
  let cdtPoolPtr: usize = mk.cdtPoolPtr;
  let regPtr: usize = mk.registryPtr;
  let slabPtr: usize = mk.slabPtr;
  let pmmPtr: usize = mk.pmmPtr;

  // Isolated CSpaces for blk_server, fs_server, net_server, and POSIX client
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
  let tNet: i32 = microThreadSpawn(schedPtr, 0, 20, 0 as usize, csNet);
  let tCli: i32 = microThreadSpawn(schedPtr, 0, 18, 0 as usize, csCli);
  if (tBlk < 0 || tFs < 0 || tNet < 0 || tCli < 0) return failStep(410);

  // Endpoints & client capability derivations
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
  if (fsBlkEpCap < 0 || cliFsEpCap < 0 || cliNetEpCap < 0) return failStep(411);

  // VMOs + IoRings
  let blkDmaVmo: usize = vmoCreate(slabPtr, pmmPtr, 32768 as usize, true, true);
  let fsBlkVmo: usize = vmoCreate(slabPtr, pmmPtr, 32768 as usize, false, false);
  let netPktVmo: usize = vmoCreate(slabPtr, pmmPtr, 32768 as usize, false, false);
  let cliSharedVmo: usize = vmoCreate(slabPtr, pmmPtr, 4096 as usize, false, false);
  if (blkDmaVmo == 0 || fsBlkVmo == 0 || netPktVmo == 0 || cliSharedVmo == 0) return failStep(412);

  let blkDmaId: i32 = capObjAlloc(objTblPtr, CAP_OBJ_VMO, blkDmaVmo, 0 as i64, 0 as i64);
  let fsBlkId: i32 = capObjAlloc(objTblPtr, CAP_OBJ_VMO, fsBlkVmo, 0 as i64, 0 as i64);
  let netPktId: i32 = capObjAlloc(objTblPtr, CAP_OBJ_VMO, netPktVmo, 0 as i64, 0 as i64);
  let cliVmoId: i32 = capObjAlloc(objTblPtr, CAP_OBJ_VMO, cliSharedVmo, 0 as i64, 0 as i64);

  let blkDmaCap: i32 = cspaceMint(csBlk, CAP_OBJ_VMO, blkDmaId, CAP_READ | CAP_WRITE, 0 as i64);
  let fsBlkVmoCap: i32 = cspaceMint(csFs, CAP_OBJ_VMO, fsBlkId, CAP_READ | CAP_WRITE, 0 as i64);
  let netPktCap: i32 = cspaceMint(csNet, CAP_OBJ_VMO, netPktId, CAP_READ | CAP_WRITE, 0 as i64);
  let cliVmoCap: i32 = cspaceMint(csCli, CAP_OBJ_VMO, cliVmoId, CAP_ALL, 0 as i64);

  let blkRingPtr: usize = ioRingInitAt(stdAlloc(ioRingRequiredBytes(8, 8, 2)), 8, 8, 2);
  let netRingPtr: usize = ioRingInitAt(stdAlloc(ioRingRequiredBytes(8, 8, 2)), 8, 8, 2);
  let blkRingId: i32 = capObjAlloc(objTblPtr, CAP_OBJ_IORING, blkRingPtr, 0 as i64, 0 as i64);
  let netRingId: i32 = capObjAlloc(objTblPtr, CAP_OBJ_IORING, netRingPtr, 0 as i64, 0 as i64);
  let blkRingCap: i32 = cspaceMint(csBlk, CAP_OBJ_IORING, blkRingId, CAP_READ | CAP_WRITE, 0 as i64);
  let netRingCap: i32 = cspaceMint(csNet, CAP_OBJ_IORING, netRingId, CAP_READ | CAP_WRITE, 0 as i64);

  // Initialize and register blk_server, fs_server, net_server
  let blkSrvPtr: usize = stdAlloc(blkServerRequiredBytes());
  let blkDevPtr: usize = stdAlloc(sizeof(VirtioMmioDev));
  let blkMmioBase: usize = stdAlloc(512);
  let blkVqMem: usize = stdAlloc(virtioMmioRingBytes(16));
  let blkDiskBacking: usize = stdAlloc(65536);
  memZero(blkDiskBacking, 65536);
  if (blkServerInitAt(
    blkSrvPtr, csBlk, objTblPtr, halPtr, blkEpCap, blkDmaCap,
    blkRingPtr, blkDevPtr, blkMmioBase, blkVqMem, 16, blkDiskBacking, 65536
  ) != KERR_OK) return failStep(413);
  if (blkServerSetCaps(blkSrvPtr, -1, -1, -1, blkRingCap) != KERR_OK) return failStep(414);
  if (blkServerRegister(blkSrvPtr, regPtr) < 0) return failStep(415);

  let fsSrvPtr: usize = stdAlloc(fsServerRequiredBytes());
  if (fsServerInitAt(fsSrvPtr, csFs, objTblPtr, regPtr, fsEpCap, fsBlkEpCap, fsBlkVmoCap) != KERR_OK) {
    return failStep(416);
  }

  let netSrvPtr: usize = stdAlloc(netServerRequiredBytes());
  if (netServerInitAt(netSrvPtr, csNet, objTblPtr, regPtr, netEpCap, netPktCap, netRingPtr) != KERR_OK) {
    return failStep(417);
  }
  if (netServerSetCaps(netSrvPtr, netRingCap, -1) != KERR_OK) return failStep(418);

  if (registryResolve(regPtr, "blk" as usize, 3) == 0) return failStep(419);
  if (registryResolve(regPtr, "fs" as usize, 2) == 0) return failStep(420);
  if (registryResolve(regPtr, "net" as usize, 3) == 0) return failStep(421);

  // Initialize MicroPosixCtx + attach deterministic server pump
  let posixCtxPtr: usize = stdAlloc(microPosixRequiredBytes());
  if (microPosixInitAt(
    posixCtxPtr, schedPtr, objTblPtr, regPtr, tCli, csCli, cliVmoCap, cliSharedVmo
  ) != KERR_OK) return failStep(422);

  let pumpCtxPtr: usize = stdAlloc(sizeof(Wave3PumpCtx));
  let pumpCtx: Wave3PumpCtx = changetype<Wave3PumpCtx>(pumpCtxPtr);
  pumpCtx.schedPtr = schedPtr;
  pumpCtx.blkSrvPtr = blkSrvPtr;
  pumpCtx.fsSrvPtr = fsSrvPtr;
  pumpCtx.netSrvPtr = netSrvPtr;
  pumpCtx.blkEpPtr = blkEpPtr;
  pumpCtx.fsEpPtr = fsEpPtr;
  pumpCtx.netEpPtr = netEpPtr;
  pumpCtx.tBlk = tBlk;
  pumpCtx.tFs = tFs;
  pumpCtx.tNet = tNet;
  microPosixAttachPump(posixCtxPtr, fnAddr(wave3ServerPump), pumpCtxPtr);

  // POSIX File I/O roundtrip purely through MicroPosixCtx
  let fd: i32 = microPosixOpen(posixCtxPtr, "/wave3.txt" as usize, 10, (FS_O_CREAT | FS_O_RDWR) as i32);
  if (fd < 0) return failStep(423);

  let filePayload: ptr<u8> = "POSIX-WAVE3-DATA!" as ptr<u8>;
  let filePayLen: i32 = 17;
  if (microPosixWrite(posixCtxPtr, fd, filePayload as usize, filePayLen) != filePayLen) {
    return failStep(424);
  }
  if (microPosixClose(posixCtxPtr, fd) != KERR_OK) return failStep(425);

  let fd2: i32 = microPosixOpen(posixCtxPtr, "/wave3.txt" as usize, 10, FS_O_RDONLY as i32);
  if (fd2 < 0) return failStep(426);

  let readBuf: usize = stdAlloc(64);
  memZero(readBuf, 64);
  if (microPosixRead(posixCtxPtr, fd2, readBuf, 64) != filePayLen) return failStep(427);
  for (let i: i32 = 0; i < filePayLen; i++) {
    if (load<u8>(readBuf + (i as usize)) != filePayload[i]) return failStep(428);
  }
  if (microPosixClose(posixCtxPtr, fd2) != KERR_OK) return failStep(429);

  let statSizePtr: ptr<i32> = stdAlloc(4) as ptr<i32>;
  if (microPosixStat(posixCtxPtr, "/wave3.txt" as usize, 10, statSizePtr as usize) != KERR_OK) {
    return failStep(430);
  }
  if (statSizePtr[0] != filePayLen) return failStep(431);

  // POSIX UDP roundtrip purely through MicroPosixCtx
  let localIp: i32 = (10 << 24) | (0 << 16) | (2 << 8) | 15;
  let macBuf: usize = stdAlloc(8);
  store<u8>(macBuf + 0, 0x02 as u8);
  store<u8>(macBuf + 5, 0x01 as u8);
  if (microPosixSetNetAddr(posixCtxPtr, localIp, macBuf) != KERR_OK) return failStep(432);

  let udpPayload: ptr<u8> = "UDP-VIA-POSIX!" as ptr<u8>;
  let udpPayLen: i32 = 14;
  if (microPosixSendUdp(posixCtxPtr, localIp, 40001, 8080, udpPayload as usize, udpPayLen) != udpPayLen) {
    return failStep(433);
  }

  let outSrcPortPtr: ptr<i32> = stdAlloc(4) as ptr<i32>;
  let udpOutBuf: usize = stdAlloc(64);
  memZero(udpOutBuf, 64);
  let rxLen: i32 = microPosixRecvUdp(posixCtxPtr, outSrcPortPtr as usize, udpOutBuf, 64);
  if (rxLen != udpPayLen || outSrcPortPtr[0] != 40001) return failStep(434);
  for (let i: i32 = 0; i < udpPayLen; i++) {
    if (load<u8>(udpOutBuf + (i as usize)) != udpPayload[i]) return failStep(435);
  }

  waveLog("WAVE3-MICRO-POSIX OK" as ptr<u8>, 20);
  return 0;
}

export fn main(): i32 {
  stdArenaInit(128);

  let rc: i32 = testWave3EmitterFixes();
  if (rc != 0) return rc;

  let hal: ArchHal = provideWasmSimHal();
  let halPtr: usize = hal as usize;

  rc = testWave3KlogAndKpanic(halPtr);
  if (rc != 0) return rc;

  rc = testWave3VirtioNetMmio();
  if (rc != 0) return rc;

  rc = testWave3MicroPosix(halPtr);
  if (rc != 0) return rc;

  waveLog("MICROKERNEL-WAVE3 OK" as ptr<u8>, 20);
  return 0;
}
