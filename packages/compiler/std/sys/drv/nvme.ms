// SPDX-License-Identifier: AGPL-3.0-or-later
// Bare-metal NVMe PCIe Block Driver (Admin + I/O queues, 512B/4KB LBA DMA Read).
import { mmioRead32, mmioRead64, mmioWrite32, mmioWrite64, pciEnableAndMapBar, pciFindByClass } from "./pci";

export struct NvmeDev {
  bar0: usize;
  dstrdBytes: i32;
  adminSq: usize;
  adminCq: usize;
  ioSq: usize;
  ioCq: usize;
  aSqTail: i32;
  aCqHead: i32;
  aCqPhase: i32;
  ioSqTail: i32;
  ioCqHead: i32;
  ioCqPhase: i32;
  cid: i32;
}

function nvmeSubmitAndPoll(
  bar0: usize,
  dstrdBytes: i32,
  qId: i32,
  sq: usize,
  cq: usize,
  sqTail: i32,
  cqHead: i32,
  cqPhase: i32,
  op: i32,
  nsid: i32,
  prp1: usize,
  cdw10: i32,
  cdw11: i32,
  cdw12: i32,
  cid: i32
): i32 {
  let sqe: usize = sq + ((sqTail * 64) as usize);
  for (let i: i32 = 0; i < 64; i += 4) store<i32>(sqe + (i as usize), 0);
  store<i32>(sqe + 0, (op & 0xFF) | ((cid & 0xFFFF) << 16));
  store<i32>(sqe + 4, nsid);
  store<i64>(sqe + 24, prp1 as i64);
  store<i32>(sqe + 40, cdw10);
  store<i32>(sqe + 44, cdw11);
  store<i32>(sqe + 48, cdw12);
  ioBarrier();

  let nextTail: i32 = (sqTail + 1) & 15;
  let sqDb: usize = bar0 + ((0x1000 + (qId * 2) * dstrdBytes) as usize);
  mmioWrite32(sqDb, nextTail);

  let cqe: usize = cq + ((cqHead * 16) as usize);
  for (let spin: i32 = 0; spin < 200000; spin++) {
    ioBarrier();
    let st: i32 = volatileLoad<i32>(cqe + 12);
    let ph: i32 = (st >> 16) & 1;
    if (ph == cqPhase) {
      let sctSc: i32 = (st >> 17) & 0x7FF;
      let nextHead: i32 = (cqHead + 1) & 15;
      let cqDb: usize = bar0 + ((0x1000 + (qId * 2 + 1) * dstrdBytes) as usize);
      mmioWrite32(cqDb, nextHead);
      return sctSc == 0 ? 0 : -sctSc;
    }
  }
  return -1;
}

// Initialize NVMe controller from PCIe ECAM.
// `qMem20k` must be 4KB-aligned with >= 20480 bytes (5 x 4KB pages: ASQ, ACQ, IOSQ, IOCQ, scratch).
export function nvmeInit(
  devPtr: usize,
  pml4: usize,
  ecamBase: usize,
  pciDevBuf: usize,
  qMem20k: usize
): i32 {
  if (devPtr == 0 || pciDevBuf == 0 || qMem20k == 0) return -1;
  if (pciFindByClass(ecamBase, 0x01, 0x08, 0x02, pciDevBuf) != 1) return -2;
  let bar0: usize = pciEnableAndMapBar(pml4, pciDevBuf, 0, 0);
  if (bar0 == 0) return -3;

  let cap: i64 = mmioRead64(bar0 + 0x00);
  let dstrd: i32 = ((cap >> 32) as i32) & 0x0F;
  let dstrdBytes: i32 = 4 << dstrd;

  // Disable controller (CC.EN = 0) and wait for CSTS.RDY == 0
  let cc: i32 = mmioRead32(bar0 + 0x14);
  if ((cc & 1) != 0) {
    mmioWrite32(bar0 + 0x14, cc & ~1);
    for (let s: i32 = 0; s < 1000000; s++) {
      if ((mmioRead32(bar0 + 0x1C) & 1) == 0) break;
    }
  }

  for (let zi: i32 = 0; zi < 16384; zi += 8) {
    volatileStore<i64>(qMem20k + (zi as usize), 0 as i64);
  }
  let adminSq: usize = qMem20k;
  let adminCq: usize = qMem20k + (4096 as usize);
  let ioSq: usize = qMem20k + (8192 as usize);
  let ioCq: usize = qMem20k + (12288 as usize);

  mmioWrite32(bar0 + 0x24, 0x000F000F); // AQA: 16-entry ASQ & ACQ
  mmioWrite64(bar0 + 0x28, adminSq as i64);
  mmioWrite64(bar0 + 0x30, adminCq as i64);
  // CC: IOCQES=4 (16B), IOSQES=6 (64B), EN=1
  mmioWrite32(bar0 + 0x14, 0x00460001);
  let ready: bool = false;
  for (let s: i32 = 0; s < 200000; s++) {
    if ((mmioRead32(bar0 + 0x1C) & 1) != 0) { ready = true; break; }
  }
  if (!ready) return -4;

  let d: NvmeDev = changetype<NvmeDev>(devPtr);
  d.bar0 = bar0;
  d.dstrdBytes = dstrdBytes;
  d.adminSq = adminSq; d.adminCq = adminCq;
  d.ioSq = ioSq; d.ioCq = ioCq;
  d.aSqTail = 0; d.aCqHead = 0; d.aCqPhase = 1;
  d.ioSqTail = 0; d.ioCqHead = 0; d.ioCqPhase = 1;
  d.cid = 1;

  // Admin Create I/O CQ (opcode 5): qid=1, qsize=15, PC=1 (cdw11 = (1 << 16) | 1 -> qid=1, PC=1)
  let r1: i32 = nvmeSubmitAndPoll(bar0, dstrdBytes, 0, adminSq, adminCq, d.aSqTail, d.aCqHead, d.aCqPhase, 5, 0, ioCq, (15 << 16) | 1, 1, 0, d.cid);
  d.cid += 1;
  d.aSqTail = (d.aSqTail + 1) & 15;
  d.aCqHead = (d.aCqHead + 1) & 15;
  if (d.aCqHead == 0) d.aCqPhase ^= 1;
  if (r1 != 0) return -5;

  // Admin Create I/O SQ (opcode 1): qid=1, qsize=15, cqid=1, PC=1
  let r2: i32 = nvmeSubmitAndPoll(bar0, dstrdBytes, 0, adminSq, adminCq, d.aSqTail, d.aCqHead, d.aCqPhase, 1, 0, ioSq, (15 << 16) | 1, (1 << 16) | 1, 0, d.cid);
  d.cid += 1;
  d.aSqTail = (d.aSqTail + 1) & 15;
  d.aCqHead = (d.aCqHead + 1) & 15;
  if (d.aCqHead == 0) d.aCqPhase ^= 1;
  if (r2 != 0) return -6;

  return 0;
}

// Read 1 sector (LBA `lba`) into `outBuf` (must be physical address in identity-mapped RAM).
export function nvmeReadSector(devPtr: usize, lba: i64, outBuf: usize): i32 {
  if (devPtr == 0 || outBuf == 0) return -1;
  let d: NvmeDev = changetype<NvmeDev>(devPtr);
  let rc: i32 = nvmeSubmitAndPoll(
    d.bar0, d.dstrdBytes, 1,
    d.ioSq, d.ioCq, d.ioSqTail, d.ioCqHead, d.ioCqPhase,
    2, 1, outBuf,
    (lba & (0xFFFFFFFF as i64)) as i32,
    ((lba >> 32) & (0xFFFFFFFF as i64)) as i32,
    0, // NLB = 0 -> 1 sector
    d.cid
  );
  d.cid += 1;
  d.ioSqTail = (d.ioSqTail + 1) & 15;
  d.ioCqHead = (d.ioCqHead + 1) & 15;
  if (d.ioCqHead == 0) d.ioCqPhase ^= 1;
  return rc;
}

// Write 1 sector (LBA `lba`) from `inBuf` (must be physical address in identity-mapped RAM).
export function nvmeWriteSector(devPtr: usize, lba: i64, inBuf: usize): i32 {
  if (devPtr == 0 || inBuf == 0) return -1;
  let d: NvmeDev = changetype<NvmeDev>(devPtr);
  let rc: i32 = nvmeSubmitAndPoll(
    d.bar0, d.dstrdBytes, 1,
    d.ioSq, d.ioCq, d.ioSqTail, d.ioCqHead, d.ioCqPhase,
    1, 1, inBuf,
    (lba & (0xFFFFFFFF as i64)) as i32,
    ((lba >> 32) & (0xFFFFFFFF as i64)) as i32,
    0, // NLB = 0 -> 1 sector
    d.cid
  );
  d.cid += 1;
  d.ioSqTail = (d.ioSqTail + 1) & 15;
  d.ioCqHead = (d.ioCqHead + 1) & 15;
  if (d.ioCqHead == 0) d.ioCqPhase ^= 1;
  return rc;
}
