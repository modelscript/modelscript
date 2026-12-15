// SPDX-License-Identifier: AGPL-3.0-or-later
// Bare-metal x86-64 ACPI MADT parser, 8259 PIC masking, and I/O APIC IRQ routing.

export struct AcpiInfo {
  lapicBase: usize;
  ioapicBase: usize;
  cpuCount: i32;
}

export struct McfgInfo {
  ecamBase: usize;
  segGroup: i32;
  startBus: i32;
  endBus: i32;
  _pad: i32;
}

export function picMaskAll(): void {
  outb(0x21, 0xFF as u8);
  outb(0xA1, 0xFF as u8);
  ioBarrier();
}

function acpiMatchRsdpSig(addr: usize): bool {
  return (
    load<u8>(addr + 0) == (82 as u8) &&
    load<u8>(addr + 1) == (83 as u8) &&
    load<u8>(addr + 2) == (68 as u8) &&
    load<u8>(addr + 3) == (32 as u8) &&
    load<u8>(addr + 4) == (80 as u8) &&
    load<u8>(addr + 5) == (84 as u8) &&
    load<u8>(addr + 6) == (82 as u8) &&
    load<u8>(addr + 7) == (32 as u8)
  );
}

function acpiMatchApicSig(addr: usize): bool {
  return (
    load<u8>(addr + 0) == (65 as u8) &&
    load<u8>(addr + 1) == (80 as u8) &&
    load<u8>(addr + 2) == (73 as u8) &&
    load<u8>(addr + 3) == (67 as u8)
  );
}

function acpiFindRsdp(): usize {
  let addr: usize = 0xE0000 as usize;
  let endAddr: usize = 0xFFFF0 as usize;
  while (addr <= endAddr) {
    if (acpiMatchRsdpSig(addr)) {
      return addr;
    }
    addr += 16 as usize;
  }

  let ebdaSeg: i32 =
    (load<u8>(0x40E as usize) as i32) | ((load<u8>(0x40F as usize) as i32) << 8);
  let ebdaBase: usize = (ebdaSeg as usize) << (4 as usize);
  if (ebdaBase >= (0x80000 as usize) && ebdaBase < (0xA0000 as usize)) {
    let ebdaEnd: usize = ebdaBase + (1024 as usize);
    let p: usize = ebdaBase;
    while (p < ebdaEnd) {
      if (acpiMatchRsdpSig(p)) {
        return p;
      }
      p += 16 as usize;
    }
  }
  return 0;
}

export function acpiParseMadt(infoPtr: usize): i32 {
  if (infoPtr == 0) return 0;
  let info: AcpiInfo = changetype<AcpiInfo>(infoPtr);
  info.lapicBase = 0;
  info.ioapicBase = 0;
  info.cpuCount = 0;

  let rsdp: usize = acpiFindRsdp();
  if (rsdp == 0) return 0;

  let rsdt: usize = (((load<i32>(rsdp + 16) as i64) & (0xFFFFFFFF as i64)) as usize);
  if (rsdt == 0) return 0;

  let hdrLen: i32 = load<i32>(rsdt + 4);
  if (hdrLen < 36) return 0;

  let madt: usize = 0;
  let off: i32 = 36;
  while (off + 4 <= hdrLen) {
    let sdt: usize =
      (((load<i32>(rsdt + (off as usize)) as i64) & (0xFFFFFFFF as i64)) as usize);
    if (sdt != 0 && acpiMatchApicSig(sdt)) {
      madt = sdt;
      break;
    }
    off += 4;
  }

  if (madt == 0) return 0;

  let madtLen: i32 = load<i32>(madt + 4);
  if (madtLen < 44) return 0;

  info.lapicBase = (((load<i32>(madt + 36) as i64) & (0xFFFFFFFF as i64)) as usize);

  let recOff: i32 = 44;
  while (recOff + 2 <= madtLen) {
    let recPtr: usize = madt + (recOff as usize);
    let recType: i32 = load<u8>(recPtr) as i32;
    let recLen: i32 = load<u8>(recPtr + 1) as i32;
    if (recLen < 2 || recOff + recLen > madtLen) break;

    if (recType == 0 && recLen >= 8) {
      let flags: i32 = load<i32>(recPtr + 4);
      if ((flags & 1) != 0) {
        info.cpuCount += 1;
      }
    } else if (recType == 1 && recLen >= 12) {
      if (info.ioapicBase == 0) {
        info.ioapicBase =
          (((load<i32>(recPtr + 4) as i64) & (0xFFFFFFFF as i64)) as usize);
      }
    }
    recOff += recLen;
  }

  return info.ioapicBase != 0 ? 1 : 0;
}

export function acpiParseMcfg(mcfgInfoPtr: usize): i32 {
  if (mcfgInfoPtr == 0) return 0;
  let mi: McfgInfo = changetype<McfgInfo>(mcfgInfoPtr);
  mi.ecamBase = 0;
  mi.segGroup = 0;
  mi.startBus = 0;
  mi.endBus = 0;

  let rsdp: usize = acpiFindRsdp();
  if (rsdp == 0) return 0;
  let rsdt: usize = (((load<i32>(rsdp + 16) as i64) & (0xFFFFFFFF as i64)) as usize);
  if (rsdt == 0) return 0;
  let hdrLen: i32 = load<i32>(rsdt + 4);
  if (hdrLen < 36) return 0;

  let mcfg: usize = 0;
  let off: i32 = 36;
  while (off + 4 <= hdrLen) {
    let sdt: usize = (((load<i32>(rsdt + (off as usize)) as i64) & (0xFFFFFFFF as i64)) as usize);
    if (
      sdt != 0 &&
      load<u8>(sdt + 0) == (77 as u8) && // 'M'
      load<u8>(sdt + 1) == (67 as u8) && // 'C'
      load<u8>(sdt + 2) == (70 as u8) && // 'F'
      load<u8>(sdt + 3) == (71 as u8)    // 'G'
    ) {
      mcfg = sdt;
      break;
    }
    off += 4;
  }
  if (mcfg == 0) return 0;
  let mcfgLen: i32 = load<i32>(mcfg + 4);
  if (mcfgLen < 60) return 0; // 36 SDT + 8 reserved + 16 first allocation entry

  let entry: usize = mcfg + 44;
  mi.ecamBase = load<i64>(entry + 0) as usize;
  mi.segGroup = (load<u8>(entry + 8) as i32) | ((load<u8>(entry + 9) as i32) << 8);
  mi.startBus = load<u8>(entry + 10) as i32;
  mi.endBus = load<u8>(entry + 11) as i32;
  return mi.ecamBase != 0 ? 1 : 0;
}

export function ioapicRead(ioapicBase: usize, reg: i32): i32 {
  volatileStore<i32>(ioapicBase, reg);
  ioBarrier();
  return volatileLoad<i32>(ioapicBase + (0x10 as usize));
}

export function ioapicWrite(ioapicBase: usize, reg: i32, val: i32): void {
  volatileStore<i32>(ioapicBase, reg);
  ioBarrier();
  volatileStore<i32>(ioapicBase + (0x10 as usize), val);
  ioBarrier();
}

export function ioapicRouteIrq(
  ioapicBase: usize,
  irq: i32,
  vector: i32,
  destApicId: i32
): void {
  let regLow: i32 = 0x10 + irq * 2;
  ioapicWrite(ioapicBase, regLow + 1, (destApicId & 0xFF) << 24);
  ioapicWrite(ioapicBase, regLow, vector & 0xFF);
}
