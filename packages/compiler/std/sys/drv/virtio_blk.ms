// SPDX-License-Identifier: AGPL-3.0-or-later
// VirtIO-Blk Legacy PCI Block Device Driver (512-byte sector read/write via split virtqueue).
import { virtioPciReadBar0, virtqInit, virtqPushChain3, VirtqRing } from "./virtio";

export struct VirtioBlkDev {
  ioBase: i32;
  queueSize: i32;
  ringPtr: usize;
  queueMem: usize;
  reqHdr: usize;
  statusBuf: usize;
  lastUsed: i32;
}

export function virtioBlkInit(
  devPtr: usize,
  slot: i32,
  ringPtr: usize,
  queueMem4k: usize,
  scratchPtr: usize
): i32 {
  if (devPtr == 0 || ringPtr == 0 || queueMem4k == 0 || scratchPtr == 0) {
    return -1;
  }
  let ioBase: i32 = virtioPciReadBar0(slot);
  if (ioBase <= 0) {
    return -1;
  }

  outb(ioBase + 18, 0 as u8);
  ioBarrier();
  outb(ioBase + 18, 3 as u8);
  outl(ioBase + 4, 0);
  outw(ioBase + 14, 0);

  let qsz: i32 = inw(ioBase + 12) & 0xFFFF;
  if (qsz <= 0) {
    return -2;
  }

  let descPtr: usize = queueMem4k;
  let availPtr: usize = queueMem4k + ((qsz * 16) as usize);
  let usedPtr: usize = (availPtr + (6 as usize) + ((qsz * 2) as usize) + (4095 as usize)) & ((~(4095 as i64)) as usize);
  let zeroEnd: usize = usedPtr + (4096 as usize);
  let p: usize = queueMem4k;
  while (p < zeroEnd) {
    volatileStore<i64>(p, 0 as i64);
    p += 8 as usize;
  }

  virtqInit(ringPtr, descPtr, availPtr, usedPtr, qsz);
  outl(ioBase + 8, (queueMem4k >> (12 as usize)) as i32);
  outb(ioBase + 18, 7 as u8);
  ioBarrier();

  let d: VirtioBlkDev = changetype<VirtioBlkDev>(devPtr);
  d.ioBase = ioBase;
  d.queueSize = qsz;
  d.ringPtr = ringPtr;
  d.queueMem = queueMem4k;
  d.reqHdr = scratchPtr;
  d.statusBuf = scratchPtr + (16 as usize);
  d.lastUsed = 0;
  return 0;
}

function blkDoSector(devPtr: usize, isWrite: i32, lba: i64, buf512: usize): i32 {
  if (devPtr == 0 || buf512 == 0) {
    return -1;
  }
  let d: VirtioBlkDev = changetype<VirtioBlkDev>(devPtr);
  let hdr: usize = d.reqHdr;
  volatileStore<i32>(hdr + 0, isWrite != 0 ? 1 : 0);
  volatileStore<i32>(hdr + 4, 0);
  volatileStore<i64>(hdr + 8, lba);
  volatileStore<u8>(d.statusBuf, 0xFF as u8);

  let flags1: i32 = isWrite != 0 ? 1 : 3;
  virtqPushChain3(
    d.ringPtr,
    d.reqHdr as i64,
    16,
    1,
    buf512 as i64,
    512,
    flags1,
    d.statusBuf as i64,
    1,
    2
  );
  ioBarrier();
  outw(d.ioBase + 16, 0);
  ioBarrier();

  let r: VirtqRing = changetype<VirtqRing>(d.ringPtr);
  let usedPtr: usize = r.usedPtr;
  let done: i32 = 0;
  for (let spin: i32 = 0; spin < 5000000; spin++) {
    let usedIdx: i32 = (volatileLoad<u8>(usedPtr + 2) as i32) | ((volatileLoad<u8>(usedPtr + 3) as i32) << 8);
    if (usedIdx != d.lastUsed) {
      done = 1;
      break;
    }
    ioBarrier();
  }
  if (done == 0) {
    return -1;
  }
  d.lastUsed = (d.lastUsed + 1) & 0xFFFF;
  ioBarrier();
  if (volatileLoad<u8>(d.statusBuf) == (0 as u8)) {
    return 0;
  }
  return -1;
}

export function virtioBlkReadSector(devPtr: usize, lba: i64, buf512: usize): i32 {
  return blkDoSector(devPtr, 0, lba, buf512);
}

export function virtioBlkWriteSector(devPtr: usize, lba: i64, buf512: usize): i32 {
  return blkDoSector(devPtr, 1, lba, buf512);
}
