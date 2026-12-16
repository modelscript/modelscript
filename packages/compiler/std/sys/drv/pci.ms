// SPDX-License-Identifier: AGPL-3.0-or-later
// PCIe ECAM + legacy PCI config space, BAR mapping, MSI setup, and typed MMIO helpers.
import { vmmMapMmioRange } from "../mp/vmm";

export struct PciDev {
  ecamBase: usize;
  bus: i32;
  dev: i32;
  func: i32;
  vendorId: i32;
  deviceId: i32;
  classCode: i32;
}

export function mmioRead8(addr: usize): i32 {
  ioBarrier();
  return volatileLoad<u8>(addr) as i32;
}

export function mmioRead16(addr: usize): i32 {
  ioBarrier();
  return (volatileLoad<u8>(addr) as i32) | ((volatileLoad<u8>(addr + 1) as i32) << 8);
}

export function mmioRead32(addr: usize): i32 {
  ioBarrier();
  return volatileLoad<i32>(addr);
}

export function mmioRead64(addr: usize): i64 {
  ioBarrier();
  return volatileLoad<i64>(addr);
}

export function mmioWrite8(addr: usize, val: i32): void {
  volatileStore<u8>(addr, val as u8);
  ioBarrier();
}

export function mmioWrite16(addr: usize, val: i32): void {
  volatileStore<u8>(addr, (val & 0xFF) as u8);
  volatileStore<u8>(addr + 1, ((val >> 8) & 0xFF) as u8);
  ioBarrier();
}

export function mmioWrite32(addr: usize, val: i32): void {
  volatileStore<i32>(addr, val);
  ioBarrier();
}

export function mmioWrite64(addr: usize, val: i64): void {
  volatileStore<i64>(addr, val);
  ioBarrier();
}

function pciEcamAddr(ecamBase: usize, bus: i32, dev: i32, func: i32, reg: i32): usize {
  return (
    ecamBase +
    (((bus as usize) << 20) |
      ((dev as usize) << 15) |
      ((func as usize) << 12) |
      ((reg & 0xFFC) as usize))
  );
}

export function pciRead32(ecamBase: usize, bus: i32, dev: i32, func: i32, reg: i32): i32 {
  if (ecamBase != 0) {
    return mmioRead32(pciEcamAddr(ecamBase, bus, dev, func, reg));
  }
  let addr: i32 =
    (1 << 31) |
    ((bus & 0xFF) << 16) |
    ((dev & 0x1F) << 11) |
    ((func & 0x07) << 8) |
    (reg & 0xFC);
  outl(0xCF8, addr);
  ioBarrier();
  return inl(0xCFC);
}

export function pciWrite32(ecamBase: usize, bus: i32, dev: i32, func: i32, reg: i32, val: i32): void {
  if (ecamBase != 0) {
    mmioWrite32(pciEcamAddr(ecamBase, bus, dev, func, reg), val);
    return;
  }
  let addr: i32 =
    (1 << 31) |
    ((bus & 0xFF) << 16) |
    ((dev & 0x1F) << 11) |
    ((func & 0x07) << 8) |
    (reg & 0xFC);
  outl(0xCF8, addr);
  ioBarrier();
  outl(0xCFC, val);
}

export function pciRead16(ecamBase: usize, bus: i32, dev: i32, func: i32, reg: i32): i32 {
  let d: i32 = pciRead32(ecamBase, bus, dev, func, reg & ~3);
  return (d >> ((reg & 2) * 8)) & 0xFFFF;
}

export function pciRead8(ecamBase: usize, bus: i32, dev: i32, func: i32, reg: i32): i32 {
  let d: i32 = pciRead32(ecamBase, bus, dev, func, reg & ~3);
  return (d >> ((reg & 3) * 8)) & 0xFF;
}

export function pciWrite16(ecamBase: usize, bus: i32, dev: i32, func: i32, reg: i32, val: i32): void {
  let aligned: i32 = reg & ~3;
  let shift: i32 = (reg & 2) * 8;
  let old: i32 = pciRead32(ecamBase, bus, dev, func, aligned);
  let mask: i32 = 0xFFFF << shift;
  pciWrite32(ecamBase, bus, dev, func, aligned, (old & ~mask) | ((val & 0xFFFF) << shift));
}

export function pciFindDevice(
  ecamBase: usize,
  vendorId: i32,
  deviceId: i32,
  outDevPtr: usize
): i32 {
  if (outDevPtr == 0) return 0;
  let maxBus: i32 = ecamBase != 0 ? 8 : 1;
  for (let bus: i32 = 0; bus < maxBus; bus++) {
    for (let dev: i32 = 0; dev < 32; dev++) {
      let id0: i32 = pciRead32(ecamBase, bus, dev, 0, 0);
      if ((id0 & 0xFFFF) == 0xFFFF) continue;
      let hdr: i32 = pciRead8(ecamBase, bus, dev, 0, 0x0E);
      let fnLimit: i32 = (hdr & 0x80) != 0 ? 8 : 1;
      for (let func: i32 = 0; func < fnLimit; func++) {
        let id: i32 = pciRead32(ecamBase, bus, dev, func, 0);
        let vid: i32 = id & 0xFFFF;
        if (vid == 0xFFFF) continue;
        let did: i32 = (id >> 16) & 0xFFFF;
        if (vid == vendorId && (deviceId < 0 || did == deviceId)) {
          let pd: PciDev = changetype<PciDev>(outDevPtr);
          pd.ecamBase = ecamBase;
          pd.bus = bus;
          pd.dev = dev;
          pd.func = func;
          pd.vendorId = vid;
          pd.deviceId = did;
          pd.classCode = pciRead32(ecamBase, bus, dev, func, 0x08);
          return 1;
        }
      }
    }
  }
  return 0;
}

export function pciFindByClass(
  ecamBase: usize,
  baseClass: i32,
  subClass: i32,
  progIf: i32,
  outDevPtr: usize
): i32 {
  if (outDevPtr == 0) return 0;
  let maxBus: i32 = ecamBase != 0 ? 8 : 1;
  for (let bus: i32 = 0; bus < maxBus; bus++) {
    for (let dev: i32 = 0; dev < 32; dev++) {
      let id0: i32 = pciRead32(ecamBase, bus, dev, 0, 0);
      if ((id0 & 0xFFFF) == 0xFFFF) continue;
      let hdr: i32 = pciRead8(ecamBase, bus, dev, 0, 0x0E);
      let fnLimit: i32 = (hdr & 0x80) != 0 ? 8 : 1;
      for (let func: i32 = 0; func < fnLimit; func++) {
        let id: i32 = pciRead32(ecamBase, bus, dev, func, 0);
        let vid: i32 = id & 0xFFFF;
        if (vid == 0xFFFF) continue;
        let cc: i32 = pciRead32(ecamBase, bus, dev, func, 0x08);
        let bc: i32 = (cc >> 24) & 0xFF;
        let sc: i32 = (cc >> 16) & 0xFF;
        let pi: i32 = (cc >> 8) & 0xFF;
        if (bc == baseClass && (subClass < 0 || sc == subClass) && (progIf < 0 || pi == progIf)) {
          let pd: PciDev = changetype<PciDev>(outDevPtr);
          pd.ecamBase = ecamBase;
          pd.bus = bus;
          pd.dev = dev;
          pd.func = func;
          pd.vendorId = vid;
          pd.deviceId = (id >> 16) & 0xFFFF;
          pd.classCode = cc;
          return 1;
        }
      }
    }
  }
  return 0;
}

export function pciEnableAndMapBar(
  pml4: usize,
  devPtr: usize,
  barIdx: i32,
  outSizePtr: usize
): usize {
  if (devPtr == 0 || barIdx < 0 || barIdx > 5) return 0;
  let pd: PciDev = changetype<PciDev>(devPtr);
  let reg: i32 = 0x10 + barIdx * 4;
  let lo: i32 = pciRead32(pd.ecamBase, pd.bus, pd.dev, pd.func, reg);
  if ((lo & 1) != 0) {
    // I/O space BAR: enable I/O + Bus Master
    let cmdIo: i32 = pciRead16(pd.ecamBase, pd.bus, pd.dev, pd.func, 0x04);
    pciWrite16(pd.ecamBase, pd.bus, pd.dev, pd.func, 0x04, cmdIo | 0x05);
    return ((lo & ~3) as i64 & (0xFFFFFFFF as i64)) as usize;
  }

  let mask32: i64 = ((1 as i64) << 32) - (1 as i64);
  let is64: bool = (lo & 0x06) == 0x04;
  let hi: i32 = is64 ? pciRead32(pd.ecamBase, pd.bus, pd.dev, pd.func, reg + 4) : 0;
  let baseAddr: i64 =
    (((hi as i64) & mask32) << 32) |
    (((lo & ~0x0F) as i64) & mask32);
  if (baseAddr == (0 as i64)) return 0;

  // Probe BAR size
  pciWrite32(pd.ecamBase, pd.bus, pd.dev, pd.func, reg, -1);
  let szLo: i32 = pciRead32(pd.ecamBase, pd.bus, pd.dev, pd.func, reg);
  pciWrite32(pd.ecamBase, pd.bus, pd.dev, pd.func, reg, lo);
  let maskLo: i64 = ((szLo & ~0x0F) as i64) & mask32;
  let barSize: usize = maskLo != (0 as i64) ? (((~maskLo + (1 as i64)) & mask32) as usize) : (4096 as usize);
  if (barSize < 4096) barSize = 4096;
  if (outSizePtr != 0) store<i64>(outSizePtr, barSize as i64);

  // Enable Memory Space (bit 1) + Bus Master (bit 2)
  let cmd: i32 = pciRead16(pd.ecamBase, pd.bus, pd.dev, pd.func, 0x04);
  pciWrite16(pd.ecamBase, pd.bus, pd.dev, pd.func, 0x04, cmd | 0x06);

  let phys: usize = baseAddr as usize;
  if (pml4 != 0) {
    vmmMapMmioRange(pml4, phys, barSize);
  }
  return phys;
}

export function pciEnableMsi(devPtr: usize, vector: i32, lapicId: i32): i32 {
  if (devPtr == 0) return 0;
  let pd: PciDev = changetype<PciDev>(devPtr);
  let status: i32 = pciRead16(pd.ecamBase, pd.bus, pd.dev, pd.func, 0x06);
  if ((status & 0x10) == 0) return 0;

  let capPtr: i32 = pciRead8(pd.ecamBase, pd.bus, pd.dev, pd.func, 0x34) & 0xFC;
  let guard: i32 = 0;
  while (capPtr != 0 && guard < 48) {
    let capId: i32 = pciRead8(pd.ecamBase, pd.bus, pd.dev, pd.func, capPtr);
    if (capId == 0x05) {
      let msgCtrl: i32 = pciRead16(pd.ecamBase, pd.bus, pd.dev, pd.func, capPtr + 2);
      let is64: bool = (msgCtrl & 0x80) != 0;
      let msiAddr: i32 = 0xFEE00000 | ((lapicId & 0xFF) << 12);
      pciWrite32(pd.ecamBase, pd.bus, pd.dev, pd.func, capPtr + 4, msiAddr);
      if (is64) {
        pciWrite32(pd.ecamBase, pd.bus, pd.dev, pd.func, capPtr + 8, 0);
        pciWrite16(pd.ecamBase, pd.bus, pd.dev, pd.func, capPtr + 12, vector & 0xFF);
      } else {
        pciWrite16(pd.ecamBase, pd.bus, pd.dev, pd.func, capPtr + 8, vector & 0xFF);
      }
      // Enable MSI (bit 0) and clear multiple-message enable bits
      pciWrite16(pd.ecamBase, pd.bus, pd.dev, pd.func, capPtr + 2, (msgCtrl & ~0x70) | 0x01);
      return 1;
    }
    capPtr = pciRead8(pd.ecamBase, pd.bus, pd.dev, pd.func, capPtr + 1) & 0xFC;
    guard += 1;
  }
  return 0;
}
