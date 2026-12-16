// SPDX-License-Identifier: AGPL-3.0-or-later
// Unified BlockDevice Abstraction (VirtIO-Blk / NVMe / AHCI) & MBR/GPT Partition Parser.
import { virtioBlkReadSector, virtioBlkWriteSector } from "./virtio_blk";
import { nvmeReadSector, nvmeWriteSector } from "./nvme";
import { ahciReadSector, ahciWriteSector } from "./ahci";
import { xhciReadSector, xhciWriteSector } from "./xhci";

export const BLK_KIND_VIRTIO: i32 = 1;
export const BLK_KIND_NVME: i32 = 2;
export const BLK_KIND_AHCI: i32 = 3;
export const BLK_KIND_XHCI: i32 = 4;

export struct BlockDev {
  kind: i32;
  devPtr: usize;
  lbaOffset: i64;
  sectorCount: i64;
}

export function blockInit(
  bPtr: usize,
  kind: i32,
  devPtr: usize,
  lbaOffset: i64,
  sectorCount: i64
): void {
  if (bPtr == 0) return;
  let b: BlockDev = changetype<BlockDev>(bPtr);
  b.kind = kind;
  b.devPtr = devPtr;
  b.lbaOffset = lbaOffset;
  b.sectorCount = sectorCount;
}

export function blockReadSector(bPtr: usize, lba: i64, outBuf: usize): i32 {
  if (bPtr == 0 || outBuf == 0 || lba < (0 as i64)) return -1;
  let b: BlockDev = changetype<BlockDev>(bPtr);
  if (b.devPtr == 0) return -1;
  if (b.sectorCount > (0 as i64) && lba >= b.sectorCount) return -1;
  let physLba: i64 = b.lbaOffset + lba;
  if (b.kind == BLK_KIND_VIRTIO) {
    return virtioBlkReadSector(b.devPtr, physLba, outBuf);
  }
  if (b.kind == BLK_KIND_NVME) {
    return nvmeReadSector(b.devPtr, physLba, outBuf);
  }
  if (b.kind == BLK_KIND_AHCI) {
    return ahciReadSector(b.devPtr, physLba, outBuf);
  }
  if (b.kind == BLK_KIND_XHCI) {
    return xhciReadSector(b.devPtr, physLba, outBuf);
  }
  return -1;
}

export function blockWriteSector(bPtr: usize, lba: i64, inBuf: usize): i32 {
  if (bPtr == 0 || inBuf == 0 || lba < (0 as i64)) return -1;
  let b: BlockDev = changetype<BlockDev>(bPtr);
  if (b.devPtr == 0) return -1;
  if (b.sectorCount > (0 as i64) && lba >= b.sectorCount) return -1;
  let physLba: i64 = b.lbaOffset + lba;
  if (b.kind == BLK_KIND_VIRTIO) {
    return virtioBlkWriteSector(b.devPtr, physLba, inBuf);
  }
  if (b.kind == BLK_KIND_NVME) {
    return nvmeWriteSector(b.devPtr, physLba, inBuf);
  }
  if (b.kind == BLK_KIND_AHCI) {
    return ahciWriteSector(b.devPtr, physLba, inBuf);
  }
  if (b.kind == BLK_KIND_XHCI) {
    return xhciWriteSector(b.devPtr, physLba, inBuf);
  }
  return -1;
}

function readLe32AsI64(p: usize): i64 {
  let b0: i64 = load<u8>(p + 0) as i64;
  let b1: i64 = load<u8>(p + 1) as i64;
  let b2: i64 = load<u8>(p + 2) as i64;
  let b3: i64 = load<u8>(p + 3) as i64;
  return b0 | (b1 << 8) | (b2 << 16) | (b3 << 24);
}

function readLe32(p: usize): i32 {
  return (load<u8>(p + 0) as i32)
    | ((load<u8>(p + 1) as i32) << 8)
    | ((load<u8>(p + 2) as i32) << 16)
    | ((load<u8>(p + 3) as i32) << 24);
}

function readLe64(p: usize): i64 {
  let lo: i64 = readLe32AsI64(p);
  let hi: i64 = readLe32AsI64(p + 4);
  return lo | (hi << 32);
}

// Parse MBR partition entry `partIdx` (0..3) from 512-byte sector 0 buffer `sec0`.
// Writes starting LBA and sector count (both i64) to `outStartLba` and `outCount`.
// Returns 0 on success, negative on invalid signature or empty/invalid entry.
export function mbrFindPartition(
  sec0: usize,
  partIdx: i32,
  outStartLba: usize,
  outCount: usize
): i32 {
  if (sec0 == 0 || partIdx < 0 || partIdx >= 4) return -1;
  if (load<u8>(sec0 + 510) != (0x55 as u8) || load<u8>(sec0 + 511) != (0xAA as u8)) {
    return -1;
  }
  let ent: usize = sec0 + ((446 + partIdx * 16) as usize);
  let pType: i32 = load<u8>(ent + 4) as i32;
  if (pType == 0) return -2;
  let startLba: i64 = readLe32AsI64(ent + 8);
  let count: i64 = readLe32AsI64(ent + 12);
  if (count <= (0 as i64)) return -2;
  if (outStartLba != 0) store<i64>(outStartLba, startLba);
  if (outCount != 0) store<i64>(outCount, count);
  return 0;
}

// Parse GPT partition entry `partIdx` via `BlockDev` `bPtr` using 512-byte scratch `secBuf`.
// Verifies "EFI PART" signature at LBA 1 and reads the partition entry table at LBA 2+.
// Writes starting LBA and sector count (both i64) to `outStartLba` and `outCount`.
// Returns 0 on success, negative on error or unused partition slot.
export function gptFindPartition(
  bPtr: usize,
  secBuf: usize,
  partIdx: i32,
  outStartLba: usize,
  outCount: usize
): i32 {
  if (bPtr == 0 || secBuf == 0 || partIdx < 0) return -1;
  if (blockReadSector(bPtr, 1 as i64, secBuf) != 0) return -1;

  // Check "EFI PART" signature (0x45 0x46 0x49 0x20 0x50 0x41 0x52 0x54)
  if (
    load<u8>(secBuf + 0) != (0x45 as u8) ||
    load<u8>(secBuf + 1) != (0x46 as u8) ||
    load<u8>(secBuf + 2) != (0x49 as u8) ||
    load<u8>(secBuf + 3) != (0x20 as u8) ||
    load<u8>(secBuf + 4) != (0x50 as u8) ||
    load<u8>(secBuf + 5) != (0x41 as u8) ||
    load<u8>(secBuf + 6) != (0x52 as u8) ||
    load<u8>(secBuf + 7) != (0x54 as u8)
  ) {
    return -2;
  }

  let partEntryLba: i64 = readLe64(secBuf + 72);
  let numPartEntries: i32 = readLe32(secBuf + 80);
  let partEntrySize: i32 = readLe32(secBuf + 84);
  if (partEntryLba < (2 as i64) || partEntrySize < 128 || partEntrySize > 512 || partIdx >= numPartEntries) {
    return -3;
  }

  let byteOff: i64 = (partIdx as i64) * (partEntrySize as i64);
  let entryLba: i64 = partEntryLba + (byteOff / (512 as i64));
  let inSecOff: i32 = (byteOff % (512 as i64)) as i32;
  if (blockReadSector(bPtr, entryLba, secBuf) != 0) return -4;

  let ent: usize = secBuf + (inSecOff as usize);
  let guidLo: i64 = readLe64(ent + 0);
  let guidHi: i64 = readLe64(ent + 8);
  if (guidLo == (0 as i64) && guidHi == (0 as i64)) {
    return -5;
  }

  let firstLba: i64 = readLe64(ent + 32);
  let lastLba: i64 = readLe64(ent + 40);
  if (lastLba < firstLba) return -6;
  let count: i64 = lastLba - firstLba + (1 as i64);

  if (outStartLba != 0) store<i64>(outStartLba, firstLba);
  if (outCount != 0) store<i64>(outCount, count);
  return 0;
}
