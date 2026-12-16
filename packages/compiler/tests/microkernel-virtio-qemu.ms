// SPDX-License-Identifier: AGPL-3.0-or-later
// Bare-metal AArch64 Live QEMU (-M virt) VirtIO-Blk (SimpleFS) + VirtIO-Net MMIO v2 Verification.
// Loaded at 0x40200000 with -global virtio-mmio.force-legacy=false.
// Exercises:
//   - VirtIO-MMIO v2 discovery scan across 0x0a000000..0x0a003e00 (stride 0x200)
//   - VirtIO-Blk split virtqueue + 512-byte sector I/O (8 sectors per 4KB SimpleFS block)
//   - Persistent SimpleFS: sfsFormatAt -> sfsMountAt -> sfsCreate -> sfsWrite -> sfsSync
//   - Fresh second arena remount (fsMem2): sfsMountAt -> sfsLookup -> sfsRead byte-for-byte check
//   - VirtIO-Net MMIO v2 init, MAC config read, live QEMU SLIRP DHCPv4 DISCOVER -> OFFER -> REQUEST -> ACK handshake (lease 10.0.2.15)
//   - PL011 UART (0x09000000) output ending with VIRTIO-DHCP-LEASE OK and VIRTIO-QEMU-OK

import { stdAlloc, stdArenaInit } from "../std/alloc/arena";
import { KERR_INVAL, KERR_OK, memZero } from "../std/sys/core/types";
import {
  IORING_OP_BLK_READ,
  IORING_OP_BLK_WRITE,
  IORING_OP_NET_RX,
  IORING_OP_NET_TX,
  IoCqe,
  ioRingInitAt,
  ioRingPopCqe,
  ioRingRequiredBytes,
} from "../std/sys/io/io_uring";
import {
  VIRTIO_DEV_BLK,
  VIRTIO_DEV_NET,
  VIRTIO_MMIO_DEVICE_ID,
  VIRTIO_MMIO_MAGIC,
  VIRTIO_MMIO_MAGIC_VALUE,
  VIRTIO_MMIO_VERSION,
  VIRTIO_MMIO_VERSION_V2,
  VirtioMmioDev,
  virtioMmioHandleIrq,
  virtioMmioInit,
  virtioMmioRingBytes,
  virtioMmioSubmitBlk,
} from "../std/sys/drv/virtio_mmio";
import {
  VirtioNetMmioDev,
  virtioNetMmioGetMac,
  virtioNetMmioHandleIrq,
  virtioNetMmioInit,
  virtioNetMmioQueueBytes,
  virtioNetMmioSubmitRx,
  virtioNetMmioSubmitTx,
} from "../std/sys/drv/virtio_net_mmio";
import {
  SFS_BLK_READ,
  SFS_BLK_SIZE,
  SFS_BLK_WRITE,
  SFS_TYPE_FILE,
  SfsBlkReq,
  sfsCreate,
  sfsFormatAt,
  sfsFormatScratchBytes,
  sfsLookup,
  sfsMountAt,
  sfsRead,
  sfsRequiredBytes,
  sfsSync,
  sfsWrite,
} from "../std/fs/simplefs";
import { netBuildUdpPacket, netParseUdpPayload, getBe16 } from "../std/net/netstack";
import {
  DHCP_CLIENT_PORT,
  DHCP_SERVER_PORT,
  DhcpLease,
  dhcpBuildDiscover,
  dhcpBuildRequest,
  dhcpParseAck,
  dhcpParseOffer,
} from "../std/net/dhcp_dns";

const PL011_UART_BASE: usize = 0x09000000 as usize;
const VIRTIO_MMIO_BASE: usize = 0x0a000000 as usize;
const VIRTIO_MMIO_STRIDE: usize = 0x200 as usize;
const VIRTIO_MMIO_SLOTS: i32 = 32; // 0x0a000000 .. 0x0a003e00

const VIRTIO_QSIZE: i32 = 16;
const SECTOR_BYTES: i32 = 512;
const SECTORS_PER_BLK: i32 = 8;
const DISK_TOTAL_BLOCKS: u32 = 64 as u32; // 64 * 4KB = 256KB

struct VirtioBlkBridgeCtx {
  devPtr: usize;
  ioRingPtr: usize;
  cqePtr: usize;
  totalBlocks: u32;
  nextTag: i64;
}

function uartPutc(ch: u8): void {
  let spin: i32 = 0;
  while ((volatileLoad<i32>(PL011_UART_BASE + (0x18 as usize)) & 0x20) != 0 && spin < 100000) {
    spin += 1;
  }
  volatileStore<i32>(PL011_UART_BASE + (0x00 as usize), ch as i32);
  ioBarrier();
}

function uartWriteLine(ptr: usize, len: i32): void {
  for (let i: i32 = 0; i < len; i++) {
    uartPutc(load<u8>(ptr + (i as usize)));
  }
  uartPutc(13 as u8);
  uartPutc(10 as u8);
}

function failCode(code: i32, detail: i32): i32 {
  let buf: usize = stdAlloc(32);
  store<u8>(buf + 0, 86 as u8);  // 'V'
  store<u8>(buf + 1, 73 as u8);  // 'I'
  store<u8>(buf + 2, 82 as u8);  // 'R'
  store<u8>(buf + 3, 84 as u8);  // 'T'
  store<u8>(buf + 4, 45 as u8);  // '-'
  store<u8>(buf + 5, 70 as u8);  // 'F'
  store<u8>(buf + 6, 65 as u8);  // 'A'
  store<u8>(buf + 7, 73 as u8);  // 'I'
  store<u8>(buf + 8, 76 as u8);  // 'L'
  store<u8>(buf + 9, 58 as u8);  // ':'
  store<u8>(buf + 10, (48 + ((code / 10) % 10)) as u8);
  store<u8>(buf + 11, (48 + (code % 10)) as u8);
  store<u8>(buf + 12, 40 as u8); // '('
  let d: i32 = detail < 0 ? -detail : detail;
  store<u8>(buf + 13, (detail < 0 ? 45 : 43) as u8);
  store<u8>(buf + 14, (48 + ((d / 100) % 10)) as u8);
  store<u8>(buf + 15, (48 + ((d / 10) % 10)) as u8);
  store<u8>(buf + 16, (48 + (d % 10)) as u8);
  store<u8>(buf + 17, 41 as u8); // ')'
  uartWriteLine(buf, 18);
  return code;
}

function allocAligned64(bytes: i32): usize {
  let raw: usize = stdAlloc(bytes + 64);
  if (raw == 0) return 0 as usize;
  return (((raw as i64) + (63 as i64)) & (-64 as i64)) as usize;
}

function virtioBlkDoSector(ctx: VirtioBlkBridgeCtx, isWrite: i32, sector: i64, bufPtr: usize): i32 {
  ctx.nextTag = ctx.nextTag + (1 as i64);
  let tag: i64 = ctx.nextTag;
  let rc: i32 = virtioMmioSubmitBlk(ctx.devPtr, isWrite, sector, bufPtr, SECTOR_BYTES, tag);
  if (rc != KERR_OK) return rc;

  let expectedOp: i32 = isWrite != 0 ? IORING_OP_BLK_WRITE : IORING_OP_BLK_READ;
  let cqe: IoCqe = changetype<IoCqe>(ctx.cqePtr);
  let spin: i32 = 0;
  while (spin < 5000000) {
    ioBarrier();
    virtioMmioHandleIrq(ctx.devPtr, ctx.ioRingPtr);
    if (ioRingPopCqe(ctx.ioRingPtr, ctx.cqePtr)) {
      if (cqe.userData == tag && cqe.opcode == expectedOp && cqe.res == (SECTOR_BYTES as i64)) {
        return KERR_OK;
      }
      return -5;
    }
    spin += 1;
  }
  return -110;
}

// SfsBlkReq bridge invoked via callIndirect1(blkOpFn, reqPtr).
// Executes 8 x 512-byte VirtIO-Blk sector I/O operations per 4KB SimpleFS block.
function virtioSfsBlkOp(reqPtr: usize): i32 {
  if (reqPtr == 0) return KERR_INVAL;
  let req: SfsBlkReq = changetype<SfsBlkReq>(reqPtr);
  if (req.devCtx == 0 || req.bufPtr == 0 || req.count <= 0) return KERR_INVAL;

  let ctx: VirtioBlkBridgeCtx = changetype<VirtioBlkBridgeCtx>(req.devCtx);
  if (req.lba + (req.count as u32) > ctx.totalBlocks) return KERR_INVAL;

  let isWrite: i32 = -1;
  if (req.op == SFS_BLK_READ) isWrite = 0;
  else if (req.op == SFS_BLK_WRITE) isWrite = 1;
  else return KERR_INVAL;

  let b: i32 = 0;
  while (b < req.count) {
    let baseSector: i64 = ((req.lba as i64) + (b as i64)) * (SECTORS_PER_BLK as i64);
    let blkBuf: usize = req.bufPtr + ((b * SFS_BLK_SIZE) as usize);
    let s: i32 = 0;
    while (s < SECTORS_PER_BLK) {
      let secBuf: usize = blkBuf + ((s * SECTOR_BYTES) as usize);
      let rc: i32 = virtioBlkDoSector(ctx, isWrite, baseSector + (s as i64), secBuf);
      if (rc != KERR_OK) return rc;
      s += 1;
    }
    b += 1;
  }
  return KERR_OK;
}

struct DhcpExchangeCtx {
  netDevPtr: usize;
  ioRingPtr: usize;
  cqePtr: usize;
  rxBufs: usize;
  rxTagBase: i64;
  outPortPtr: usize;
  udpPayload: usize;
  xid: u32;
  rxSeen: i32;
}

function submitAndPollDhcp(
  ctx: DhcpExchangeCtx,
  txFrame: usize,
  txLen: i32,
  txTag: i64,
  expectAck: i32,
  leaseOutPtr: usize
): i32 {
  let rcTx: i32 = virtioNetMmioSubmitTx(ctx.netDevPtr, txFrame, txLen, txTag);
  if (rcTx != KERR_OK) return -1;

  let netCqe: IoCqe = changetype<IoCqe>(ctx.cqePtr);
  let txDone: i32 = 0;
  let rxDone: i32 = 0;
  let spin: i32 = 0;
  while (spin < 10000000 && (txDone == 0 || rxDone == 0)) {
    ioBarrier();
    virtioNetMmioHandleIrq(ctx.netDevPtr, ctx.ioRingPtr);
    while (ioRingPopCqe(ctx.ioRingPtr, ctx.cqePtr)) {
      if (netCqe.opcode == IORING_OP_NET_TX && netCqe.userData == txTag && netCqe.res == (txLen as i64)) {
        txDone = 1;
      } else if (netCqe.opcode == IORING_OP_NET_RX) {
        ctx.rxSeen = ctx.rxSeen + 1;
        let idx: i32 = (netCqe.userData - ctx.rxTagBase) as i32;
        if (idx >= 0 && idx < 4) {
          let rxFrame: usize = load<usize>(ctx.rxBufs + ((idx * 8) as usize));
          let rxLen: i32 = netCqe.res as i32;
          let uLen: i32 = netParseUdpPayload(rxFrame, rxLen, ctx.outPortPtr, ctx.udpPayload);
          if (uLen > 0 && load<i32>(ctx.outPortPtr) == DHCP_CLIENT_PORT) {
            let ihlBytes: i32 = ((load<u8>(rxFrame + (14 as usize)) as i32) & 0x0F) * 4;
            let srcPort: i32 = getBe16(rxFrame, 14 + ihlBytes);
            if (srcPort == DHCP_SERVER_PORT) {
              let rcParse: i32 = expectAck != 0
                ? dhcpParseAck(ctx.udpPayload, uLen, ctx.xid, leaseOutPtr)
                : dhcpParseOffer(ctx.udpPayload, uLen, ctx.xid, leaseOutPtr);
              if (rcParse == KERR_OK) {
                rxDone = 1;
              }
            }
          }
          virtioNetMmioSubmitRx(ctx.netDevPtr, rxFrame, 2048, netCqe.userData);
        }
      }
    }
    spin += 1;
  }
  if (txDone == 0) return -2;
  if (rxDone == 0) return -3;
  return KERR_OK;
}

export fn main(): i32 {
  stdArenaInit(16);

  // 1. Scan QEMU -M virt VirtIO-MMIO v2 bus (0x0a000000..0x0a003e00, stride 0x200)
  let blkMmioBase: usize = 0 as usize;
  let netMmioBase: usize = 0 as usize;

  let slotIdx: i32 = 0;
  while (slotIdx < VIRTIO_MMIO_SLOTS) {
    let base: usize = VIRTIO_MMIO_BASE + ((slotIdx as usize) * VIRTIO_MMIO_STRIDE);
    ioBarrier();
    let magic: i32 = volatileLoad<i32>(base + VIRTIO_MMIO_MAGIC_VALUE);
    if (magic == VIRTIO_MMIO_MAGIC) {
      let ver: i32 = volatileLoad<i32>(base + VIRTIO_MMIO_VERSION);
      if (ver == VIRTIO_MMIO_VERSION_V2) {
        let devId: i32 = volatileLoad<i32>(base + VIRTIO_MMIO_DEVICE_ID);
        if (devId == VIRTIO_DEV_BLK && blkMmioBase == (0 as usize)) {
          blkMmioBase = base;
        } else if (devId == VIRTIO_DEV_NET && netMmioBase == (0 as usize)) {
          netMmioBase = base;
        }
      }
    }
    slotIdx += 1;
  }

  if (blkMmioBase == (0 as usize)) return failCode(1, 0);
  if (netMmioBase == (0 as usize)) return failCode(2, 0);
  uartWriteLine("VIRTIO-PROBE OK" as usize, 15);

  // 2. Initialize VirtIO-Blk + IoRing + SimpleFS over live QEMU raw disk image
  let blkDevPtr: usize = allocAligned64(sizeof(VirtioMmioDev));
  memZero(blkDevPtr, sizeof(VirtioMmioDev));
  let blkRingBytes: i32 = virtioMmioRingBytes(VIRTIO_QSIZE);
  let blkRingMem: usize = allocAligned64(blkRingBytes);
  let rcBlkInit: i32 = virtioMmioInit(blkDevPtr, blkMmioBase, blkRingMem, VIRTIO_QSIZE, 0 as usize, 0);
  if (rcBlkInit != KERR_OK) {
    return failCode(3, rcBlkInit);
  }

  let ioRingMem: usize = allocAligned64(ioRingRequiredBytes(8, 16, 2));
  let ioRingPtr: usize = ioRingInitAt(ioRingMem, 8, 16, 2);
  if (ioRingPtr == (0 as usize)) return failCode(4, 0);
  let cqePtr: usize = allocAligned64(sizeof(IoCqe));

  let blkCtxPtr: usize = allocAligned64(sizeof(VirtioBlkBridgeCtx));
  let blkCtx: VirtioBlkBridgeCtx = changetype<VirtioBlkBridgeCtx>(blkCtxPtr);
  blkCtx.devPtr = blkDevPtr;
  blkCtx.ioRingPtr = ioRingPtr;
  blkCtx.cqePtr = cqePtr;
  blkCtx.totalBlocks = DISK_TOTAL_BLOCKS;
  blkCtx.nextTag = 100 as i64;

  let blkOpFn: usize = fnAddr(virtioSfsBlkOp);
  let fmtScratch: usize = allocAligned64(sfsFormatScratchBytes() as i32);
  let rcFmt: i32 = sfsFormatAt(fmtScratch, blkOpFn, blkCtxPtr, DISK_TOTAL_BLOCKS);
  if (rcFmt != KERR_OK) {
    return failCode(5, rcFmt);
  }

  let fsBytes: i32 = sfsRequiredBytes() as i32;
  let fsMem1: usize = allocAligned64(fsBytes);
  let rcMnt1: i32 = sfsMountAt(fsMem1, blkOpFn, blkCtxPtr);
  if (rcMnt1 != KERR_OK) {
    return failCode(6, rcMnt1);
  }

  let fileName: usize = "/persist.bin" as usize;
  let ino1: i32 = sfsCreate(fsMem1, fileName, 12, SFS_TYPE_FILE);
  if (ino1 < 1) return failCode(7, ino1);

  // Write 5000 bytes (spanning 2 x 4KB blocks = 16 sectors) and sync to QEMU disk
  let payloadLen: i32 = 5000;
  let writeBuf: usize = allocAligned64(payloadLen);
  for (let i: i32 = 0; i < payloadLen; i++) {
    store<u8>(writeBuf + (i as usize), (((i * 29) + 0x5A) & 0xFF) as u8);
  }
  let rcWr: i32 = sfsWrite(fsMem1, ino1, 0 as u32, writeBuf, payloadLen);
  if (rcWr != payloadLen) {
    return failCode(8, rcWr);
  }
  let rcSync: i32 = sfsSync(fsMem1);
  if (rcSync != KERR_OK) {
    return failCode(9, rcSync);
  }

  // Remount into a second fresh fsMem2 arena and verify byte-for-byte persistence
  let fsMem2: usize = allocAligned64(fsBytes);
  let rcMnt2: i32 = sfsMountAt(fsMem2, blkOpFn, blkCtxPtr);
  if (rcMnt2 != KERR_OK) {
    return failCode(10, rcMnt2);
  }
  let ino2: i32 = sfsLookup(fsMem2, fileName, 12);
  if (ino2 != ino1) return failCode(11, ino2);

  let readBuf: usize = allocAligned64(payloadLen);
  memZero(readBuf, payloadLen);
  let rcRd: i32 = sfsRead(fsMem2, ino2, 0 as u32, readBuf, payloadLen);
  if (rcRd != payloadLen) {
    return failCode(12, rcRd);
  }
  for (let i: i32 = 0; i < payloadLen; i++) {
    let expected: u8 = (((i * 29) + 0x5A) & 0xFF) as u8;
    if (load<u8>(readBuf + (i as usize)) != expected) {
      return failCode(13, i);
    }
  }
  uartWriteLine("VIRTIO-BLK-SFS OK" as usize, 17);

  // 3. Initialize VirtIO-Net, read MAC from MMIO config, build & transmit DHCPv4 DISCOVER
  let netDevPtr: usize = allocAligned64(sizeof(VirtioNetMmioDev));
  let netQueueBytes: i32 = virtioNetMmioQueueBytes(VIRTIO_QSIZE);
  let rxRingMem: usize = allocAligned64(netQueueBytes);
  let txRingMem: usize = allocAligned64(netQueueBytes);
  let rcNetInit: i32 = virtioNetMmioInit(netDevPtr, netMmioBase, rxRingMem, txRingMem, VIRTIO_QSIZE, 0 as usize, 0 as i64);
  if (rcNetInit != KERR_OK) {
    return failCode(14, rcNetInit);
  }

  let macBuf: usize = allocAligned64(8);
  if (virtioNetMmioGetMac(netDevPtr, macBuf) != KERR_OK) {
    return failCode(15, 0);
  }
  let macNonZero: i32 = 0;
  for (let i: i32 = 0; i < 6; i++) {
    if (load<u8>(macBuf + (i as usize)) != (0 as u8)) macNonZero = 1;
  }
  if (macNonZero == 0) return failCode(16, 0);

  // Post 4 RX buffers on Queue 0 cleanly
  let rxBufs: usize = allocAligned64(32);
  let rxTagBase: i64 = 0x9001 as i64;
  for (let r: i32 = 0; r < 4; r++) {
    let buf: usize = allocAligned64(2048);
    store<usize>(rxBufs + ((r * 8) as usize), buf);
    let rcRx: i32 = virtioNetMmioSubmitRx(netDevPtr, buf, 2048, rxTagBase + (r as i64));
    if (rcRx != KERR_OK) {
      return failCode(17, rcRx);
    }
  }

  let dhcpBuf: usize = allocAligned64(512);
  let xid: u32 = 0x51454D55 as u32;
  let dhcpLen: i32 = dhcpBuildDiscover(dhcpBuf, 512, macBuf, xid);
  if (dhcpLen < 250) return failCode(18, dhcpLen);

  let bcastMac: usize = allocAligned64(8);
  for (let i: i32 = 0; i < 6; i++) {
    store<u8>(bcastMac + (i as usize), 0xFF as u8);
  }
  let txFrame: usize = allocAligned64(1536);
  let txLen: i32 = netBuildUdpPacket(
    txFrame,
    macBuf,
    bcastMac,
    0,
    -1,
    DHCP_CLIENT_PORT,
    DHCP_SERVER_PORT,
    dhcpBuf,
    dhcpLen
  );
  if (txLen < 290) return failCode(19, txLen);

  let dhcpExPtr: usize = allocAligned64(sizeof(DhcpExchangeCtx));
  let dhcpEx: DhcpExchangeCtx = changetype<DhcpExchangeCtx>(dhcpExPtr);
  dhcpEx.netDevPtr = netDevPtr;
  dhcpEx.ioRingPtr = ioRingPtr;
  dhcpEx.cqePtr = cqePtr;
  dhcpEx.rxBufs = rxBufs;
  dhcpEx.rxTagBase = rxTagBase;
  dhcpEx.outPortPtr = allocAligned64(16);
  dhcpEx.udpPayload = allocAligned64(2048);
  dhcpEx.xid = xid;
  dhcpEx.rxSeen = 0;

  let offerLeasePtr: usize = allocAligned64(sizeof(DhcpLease));
  let ackLeasePtr: usize = allocAligned64(sizeof(DhcpLease));

  let rcOffer: i32 = submitAndPollDhcp(dhcpEx, txFrame, txLen, 0x7777 as i64, 0, offerLeasePtr);
  if (rcOffer == -1) return failCode(20, 0);
  if (rcOffer == -2) return failCode(21, 0);
  if (rcOffer != KERR_OK) return failCode(22, dhcpEx.rxSeen);

  let offerLease: DhcpLease = changetype<DhcpLease>(offerLeasePtr);
  if (offerLease.offeredIp == (0 as u32) || offerLease.serverIp == (0 as u32)) {
    return failCode(23, offerLease.offeredIp as i32);
  }

  // Build & transmit DHCPv4 REQUEST for the offered IP
  let reqBuf: usize = allocAligned64(512);
  let reqLen: i32 = dhcpBuildRequest(reqBuf, 512, macBuf, xid, offerLease.offeredIp, offerLease.serverIp);
  if (reqLen < 262) return failCode(24, reqLen);

  let txFrame2: usize = allocAligned64(1536);
  let txLen2: i32 = netBuildUdpPacket(
    txFrame2,
    macBuf,
    bcastMac,
    0,
    -1,
    DHCP_CLIENT_PORT,
    DHCP_SERVER_PORT,
    reqBuf,
    reqLen
  );
  if (txLen2 < 300) return failCode(25, txLen2);

  let rcAck: i32 = submitAndPollDhcp(dhcpEx, txFrame2, txLen2, 0x7778 as i64, 1, ackLeasePtr);
  if (rcAck == -1) return failCode(26, 0);
  if (rcAck == -2) return failCode(27, 0);
  if (rcAck != KERR_OK) return failCode(28, dhcpEx.rxSeen);

  let ackLease: DhcpLease = changetype<DhcpLease>(ackLeasePtr);
  if (ackLease.offeredIp != offerLease.offeredIp) {
    return failCode(29, ackLease.offeredIp as i32);
  }
  // Verify QEMU SLIRP default guest lease 10.0.2.15 (0x0A00020F)
  if (ackLease.offeredIp != (0x0A00020F as u32)) {
    return failCode(30, ackLease.offeredIp as i32);
  }

  uartWriteLine("VIRTIO-NET-DHCP OK" as usize, 18);
  uartWriteLine("VIRTIO-DHCP-LEASE OK" as usize, 20);
  uartWriteLine("VIRTIO-QEMU-OK" as usize, 14);
  return 0;
}
