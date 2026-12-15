// SPDX-License-Identifier: AGPL-3.0-or-later
// VirtIO Split Virtqueue Descriptor Ring driver primitives.

export struct VirtqDesc {
  addr: i64;
  len: i32;
  flags: i32;
}

export struct VirtqRing {
  descPtr: usize;
  availPtr: usize;
  usedPtr: usize;
  queueSize: i32;
  nextIdx: i32;
}

export function virtqInit(
  ringPtr: usize,
  descPtr: usize,
  availPtr: usize,
  usedPtr: usize,
  queueSize: i32
): void {
  let r: VirtqRing = changetype<VirtqRing>(ringPtr);
  r.descPtr = descPtr;
  r.availPtr = availPtr;
  r.usedPtr = usedPtr;
  r.queueSize = queueSize > 0 ? queueSize : 1;
  r.nextIdx = 0;

  if (availPtr != 0) {
    volatileStore<i32>(availPtr, 0);
  }
  if (usedPtr != 0) {
    volatileStore<i32>(usedPtr, 0);
  }
  ioBarrier();
}

export function virtqPushDesc(ringPtr: usize, bufAddr: i64, len: i32, flags: i32): i32 {
  let r: VirtqRing = changetype<VirtqRing>(ringPtr);
  let qsz: i32 = r.queueSize > 0 ? r.queueSize : 1;
  let idx: i32 = r.nextIdx;
  let slot: i32 = idx % qsz;

  let dPtr: usize = r.descPtr + ((slot * 16) as usize);
  volatileStore<i64>(dPtr + 0, bufAddr);
  volatileStore<i32>(dPtr + 8, len);
  volatileStore<i32>(dPtr + 12, flags);

  // Update available ring entry (flags: u16, idx: u16, ring[qsz]: u16)
  let availSlot: usize = r.availPtr + ((4 + slot * 2) as usize);
  volatileStore<u8>(availSlot + 0, (slot & 0xFF) as u8);
  volatileStore<u8>(availSlot + 1, ((slot >> 8) & 0xFF) as u8);
  ioBarrier();

  let newIdx: i32 = idx + 1;
  volatileStore<u8>(r.availPtr + 2, (newIdx & 0xFF) as u8);
  volatileStore<u8>(r.availPtr + 3, ((newIdx >> 8) & 0xFF) as u8);
  r.nextIdx = newIdx;
  ioBarrier();
  return slot;
}

function virtqWriteDesc(
  descPtr: usize,
  slot: i32,
  addr: i64,
  len: i32,
  flags: i32,
  next: i32
): void {
  let dPtr: usize = descPtr + ((slot * 16) as usize);
  volatileStore<i64>(dPtr + 0, addr);
  volatileStore<i32>(dPtr + 8, len);
  volatileStore<u8>(dPtr + 12, (flags & 0xFF) as u8);
  volatileStore<u8>(dPtr + 13, ((flags >> 8) & 0xFF) as u8);
  volatileStore<u8>(dPtr + 14, (next & 0xFF) as u8);
  volatileStore<u8>(dPtr + 15, ((next >> 8) & 0xFF) as u8);
}

export function virtqPushChain3(
  ringPtr: usize,
  addr0: i64,
  len0: i32,
  flags0: i32,
  addr1: i64,
  len1: i32,
  flags1: i32,
  addr2: i64,
  len2: i32,
  flags2: i32
): i32 {
  let r: VirtqRing = changetype<VirtqRing>(ringPtr);
  let qsz: i32 = r.queueSize > 0 ? r.queueSize : 1;
  let idx: i32 = r.nextIdx;
  let s0: i32 = idx % qsz;
  let s1: i32 = (idx + 1) % qsz;
  let s2: i32 = (idx + 2) % qsz;

  virtqWriteDesc(r.descPtr, s0, addr0, len0, flags0 | 1, s1);
  virtqWriteDesc(r.descPtr, s1, addr1, len1, flags1 | 1, s2);
  virtqWriteDesc(r.descPtr, s2, addr2, len2, flags2 & ~1, 0);

  let availIdx: i32 = (volatileLoad<u8>(r.availPtr + 2) as i32) | ((volatileLoad<u8>(r.availPtr + 3) as i32) << 8);
  let availRingSlot: i32 = availIdx % qsz;
  let availSlot: usize = r.availPtr + ((4 + availRingSlot * 2) as usize);
  volatileStore<u8>(availSlot + 0, (s0 & 0xFF) as u8);
  volatileStore<u8>(availSlot + 1, ((s0 >> 8) & 0xFF) as u8);
  ioBarrier();

  let newAvailIdx: i32 = (availIdx + 1) & 0xFFFF;
  volatileStore<u8>(r.availPtr + 2, (newAvailIdx & 0xFF) as u8);
  volatileStore<u8>(r.availPtr + 3, ((newAvailIdx >> 8) & 0xFF) as u8);
  r.nextIdx = idx + 3;
  ioBarrier();
  return s0;
}

export function virtqNotify(notifyAddr: usize, queueIdx: i32): void {
  ioBarrier();
  if (notifyAddr < (65536 as usize)) {
    outb(notifyAddr as i32, (queueIdx & 0xFF) as u8);
  } else {
    volatileStore<i32>(notifyAddr, queueIdx);
  }
  ioBarrier();
}

export function pciConfigRead32(bus: i32, slot: i32, func: i32, off: i32): i32 {
  let addr: i32 = (1 << 31) | ((bus & 0xFF) << 16) | ((slot & 0x1F) << 11) | ((func & 0x07) << 8) | (off & 0xFC);
  outl(0xCF8, addr);
  return inl(0xCFC);
}

export function pciConfigWrite32(bus: i32, slot: i32, func: i32, off: i32, val: i32): void {
  let addr: i32 = (1 << 31) | ((bus & 0xFF) << 16) | ((slot & 0x1F) << 11) | ((func & 0x07) << 8) | (off & 0xFC);
  outl(0xCF8, addr);
  outl(0xCFC, val);
}

export function virtioPciFindSlot(): i32 {
  for (let slot: i32 = 0; slot < 32; slot++) {
    let vendorDevice: i32 = pciConfigRead32(0, slot, 0, 0);
    if ((vendorDevice & 0xFFFF) == 0x1AF4) {
      return slot;
    }
  }
  return -1;
}

export function virtioPciFindDevice(deviceId: i32): i32 {
  for (let slot: i32 = 0; slot < 32; slot++) {
    let vd: i32 = pciConfigRead32(0, slot, 0, 0);
    if ((vd & 0xFFFF) == 0x1AF4 && ((vd >> 16) & 0xFFFF) == deviceId) {
      return slot;
    }
  }
  return -1;
}

export function virtioPciReadBar0(slot: i32): i32 {
  let cmd: i32 = pciConfigRead32(0, slot, 0, 0x04);
  pciConfigWrite32(0, slot, 0, 0x04, cmd | 0x05);
  let bar0: i32 = pciConfigRead32(0, slot, 0, 0x10);
  return bar0 & ~3;
}

export function virtioLegacyRngRead(
  ioBase: i32,
  ringPtr: usize,
  queueMem4k: usize,
  outBuf: usize,
  outLen: i32
): i32 {
  outb(ioBase + 18, 0 as u8);
  ioBarrier();
  outb(ioBase + 18, 1 as u8);
  outb(ioBase + 18, 3 as u8);
  outw(ioBase + 14, 0);
  let qSize: i32 = inw(ioBase + 12);
  if (qSize <= 0) return -1;

  let availEnd: i32 = 16 * qSize + 6 + 2 * qSize;
  let usedOff: i32 = (availEnd + 4095) & ~4095;
  let totalBytes: i32 = usedOff + 6 + 8 * qSize;
  for (let zi: i32 = 0; zi < totalBytes; zi += 8) {
    volatileStore<i64>(queueMem4k + (zi as usize), 0 as i64);
  }

  let descPtr: usize = queueMem4k;
  let availPtr: usize = queueMem4k + ((16 * qSize) as usize);
  let usedPtr: usize = queueMem4k + (usedOff as usize);

  virtqInit(ringPtr, descPtr, availPtr, usedPtr, qSize);
  outl(ioBase + 8, (queueMem4k >> (12 as usize)) as i32);
  outb(ioBase + 18, 7 as u8);
  ioBarrier();

  virtqPushDesc(ringPtr, outBuf as i64, outLen, 2);
  outw(ioBase + 16, 0);
  ioBarrier();

  for (let spin: i32 = 0; spin < 10000000; spin++) {
    let usedIdx: i32 = (volatileLoad<u8>(usedPtr + 2) as i32) | ((volatileLoad<u8>(usedPtr + 3) as i32) << 8);
    if (usedIdx != 0) {
      return volatileLoad<i32>(usedPtr + 8);
    }
    ioBarrier();
  }
  return -2;
}
