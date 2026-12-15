// SPDX-License-Identifier: AGPL-3.0-or-later
// Legacy PCI VirtIO-Net driver (10-byte virtio_net_hdr, RX/TX split virtqueues).

import { VirtqRing, virtioPciReadBar0, virtqInit, virtqPushDesc } from "./virtio";

export struct VirtioNetDev {
  ioBase: i32;
  rxRing: usize;
  txRing: usize;
  rxQueueMem: usize;
  txQueueMem: usize;
  rxBuf: usize;
  txBuf: usize;
  rxLastUsed: i32;
  txLastUsed: i32;
  mac0: u8;
  mac1: u8;
  mac2: u8;
  mac3: u8;
  mac4: u8;
  mac5: u8;
}

function virtioNetQueueSetup(
  ioBase: i32,
  qIdx: i32,
  ringPtr: usize,
  qMem4k: usize
): i32 {
  outw(ioBase + 14, qIdx);
  let qsz: i32 = inw(ioBase + 12) & 0xFFFF;
  if (qsz <= 0) return -1;

  let desc: usize = qMem4k;
  let avail: usize = qMem4k + ((qsz * 16) as usize);
  let availEnd: i32 = qsz * 16 + 6 + qsz * 2;
  let usedOff: i32 = (availEnd + 4095) & ~4095;
  let used: usize = qMem4k + (usedOff as usize);

  let usedBytes: i32 = 6 + qsz * 8;
  let clearBytes: i32 = usedOff + (usedBytes > 4096 ? usedBytes : 4096);
  for (let zi: i32 = 0; zi < clearBytes; zi += 8) {
    volatileStore<i64>(qMem4k + (zi as usize), 0 as i64);
  }

  virtqInit(ringPtr, desc, avail, used, qsz);
  outl(ioBase + 8, (qMem4k >> (12 as usize)) as i32);
  ioBarrier();
  return 0;
}

export function virtioNetInit(
  devPtr: usize,
  slot: i32,
  rxRing: usize,
  txRing: usize,
  rxQMem4k: usize,
  txQMem4k: usize,
  rxBuf: usize,
  txBuf: usize
): i32 {
  if (devPtr == 0) return -1;
  let ioBase: i32 = virtioPciReadBar0(slot);
  if (ioBase == 0) return -1;

  // Reset device, set ACKNOWLEDGE | DRIVER, negotiate 0 features (10-byte legacy header).
  outb(ioBase + 18, 0 as u8);
  ioBarrier();
  outb(ioBase + 18, 1 as u8);
  outb(ioBase + 18, 3 as u8);
  outl(ioBase + 4, 0);

  let d: VirtioNetDev = changetype<VirtioNetDev>(devPtr);
  d.ioBase = ioBase;
  d.rxRing = rxRing;
  d.txRing = txRing;
  d.rxQueueMem = rxQMem4k;
  d.txQueueMem = txQMem4k;
  d.rxBuf = rxBuf;
  d.txBuf = txBuf;
  d.rxLastUsed = 0;
  d.txLastUsed = 0;

  d.mac0 = inb(ioBase + 20);
  d.mac1 = inb(ioBase + 21);
  d.mac2 = inb(ioBase + 22);
  d.mac3 = inb(ioBase + 23);
  d.mac4 = inb(ioBase + 24);
  d.mac5 = inb(ioBase + 25);

  if (virtioNetQueueSetup(ioBase, 0, rxRing, rxQMem4k) < 0) {
    outb(ioBase + 18, 128 as u8);
    return -2;
  }
  if (virtioNetQueueSetup(ioBase, 1, txRing, txQMem4k) < 0) {
    outb(ioBase + 18, 128 as u8);
    return -3;
  }

  // Post initial RX descriptor, then mark DRIVER_OK and notify RX queue 0.
  virtqPushDesc(rxRing, rxBuf as i64, 1524, 2);
  outb(ioBase + 18, 7 as u8);
  ioBarrier();
  outw(ioBase + 16, 0);
  ioBarrier();
  return 0;
}

export function virtioNetSendFrame(
  devPtr: usize,
  framePtr: usize,
  frameLen: i32
): i32 {
  if (devPtr == 0 || frameLen < 0) return -1;
  let d: VirtioNetDev = changetype<VirtioNetDev>(devPtr);

  for (let i: i32 = 0; i < 10; i++) {
    volatileStore<u8>(d.txBuf + (i as usize), 0 as u8);
  }
  for (let i: i32 = 0; i < frameLen; i++) {
    volatileStore<u8>(
      d.txBuf + ((10 + i) as usize),
      load<u8>(framePtr + (i as usize))
    );
  }
  ioBarrier();

  virtqPushDesc(d.txRing, d.txBuf as i64, 10 + frameLen, 0);
  outw(d.ioBase + 16, 1);
  ioBarrier();

  let tr: VirtqRing = changetype<VirtqRing>(d.txRing);
  let usedPtr: usize = tr.usedPtr;
  for (let spin: i32 = 0; spin < 10000000; spin++) {
    let uIdx: i32 =
      (volatileLoad<u8>(usedPtr + 2) as i32) |
      ((volatileLoad<u8>(usedPtr + 3) as i32) << 8);
    if (uIdx != d.txLastUsed) {
      d.txLastUsed = (d.txLastUsed + 1) & 0xFFFF;
      return frameLen;
    }
    ioBarrier();
  }
  return -2;
}

export function virtioNetPollRecv(
  devPtr: usize,
  outFrame: usize,
  maxLen: i32
): i32 {
  if (devPtr == 0) return 0;
  let d: VirtioNetDev = changetype<VirtioNetDev>(devPtr);
  let r: VirtqRing = changetype<VirtqRing>(d.rxRing);
  let usedPtr: usize = r.usedPtr;

  ioBarrier();
  let uIdx: i32 =
    (volatileLoad<u8>(usedPtr + 2) as i32) |
    ((volatileLoad<u8>(usedPtr + 3) as i32) << 8);
  if (uIdx == d.rxLastUsed) return 0;

  let qsz: i32 = r.queueSize > 0 ? r.queueSize : 1;
  let usedElem: usize = usedPtr + ((4 + (d.rxLastUsed % qsz) * 8) as usize);
  let totalLen: i32 = volatileLoad<i32>(usedElem + 4);

  let payloadLen: i32 = totalLen - 10;
  if (payloadLen < 0) payloadLen = 0;
  if (payloadLen > maxLen) payloadLen = maxLen;

  for (let i: i32 = 0; i < payloadLen; i++) {
    store<u8>(
      outFrame + (i as usize),
      volatileLoad<u8>(d.rxBuf + ((10 + i) as usize))
    );
  }

  d.rxLastUsed = (d.rxLastUsed + 1) & 0xFFFF;
  virtqPushDesc(d.rxRing, d.rxBuf as i64, 1524, 2);
  outw(d.ioBase + 16, 0);
  ioBarrier();
  return payloadLen;
}
