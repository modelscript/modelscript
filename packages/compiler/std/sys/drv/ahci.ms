// SPDX-License-Identifier: AGPL-3.0-or-later
// AHCI (SATA) Driver over PCIe MMIO (Class 01:06:01 / QEMU q35 ICH9 AHCI 0x8086:0x2922, BAR5 ABAR).
import { PciDev, pciFindDevice, pciFindByClass, pciEnableAndMapBar, mmioRead32, mmioWrite32 } from "./pci";

@mmio
export struct AhciHbaRegs {
  cap: i32;
  ghc: i32;
  isReg: i32;
  pi: i32;
  vs: i32;
}

@mmio
export struct AhciPortRegs {
  clb: i32;
  clbu: i32;
  fb: i32;
  fbu: i32;
  isReg: i32;
  ie: i32;
  cmd: i32;
  rsv0: i32;
  tfd: i32;
  sig: i32;
  ssts: i32;
  sctl: i32;
  serr: i32;
  sact: i32;
  ci: i32;
}

export struct AhciCtrl {
  abar: usize;
  cap: i32;
  pi: i32;
  activePort: i32;
  clb: usize;
  fb: usize;
  ctba: usize;
}

// Unified AHCI device handle (layout-compatible with AhciCtrl across all pointer widths).
export struct AhciDev {
  abar: usize;
  cap: i32;
  pi: i32;
  portNum: i32;
  cmdList: usize;
  fisBase: usize;
  cmdTable: usize;
  portBase: usize;
}

function zeroBytes(ptr: usize, count: i32): void {
  for (let i: i32 = 0; i < count; i++) {
    store<u8>(ptr + (i as usize), 0 as u8);
  }
}

function portStopCmd(portBase: usize): void {
  let cmd: i32 = mmioRead32(portBase + 0x18);
  cmd = cmd & (~0x01); // Clear ST
  cmd = cmd & (~0x10); // Clear FRE
  mmioWrite32(portBase + 0x18, cmd);
  for (let i: i32 = 0; i < 100000; i++) {
    let cur: i32 = mmioRead32(portBase + 0x18);
    if ((cur & 0x8000) == 0 && (cur & 0x4000) == 0) break;
  }
}

function portStartCmd(portBase: usize): void {
  for (let i: i32 = 0; i < 100000; i++) {
    if ((mmioRead32(portBase + 0x18) & 0x8000) == 0) break;
  }
  let cmd: i32 = mmioRead32(portBase + 0x18);
  cmd = cmd | 0x10; // FRE
  cmd = cmd | 0x01; // ST
  mmioWrite32(portBase + 0x18, cmd);
}

// Probe and initialize QEMU q35 ICH9 AHCI controller (0x8086:0x2922).
// `devScratch` must be >= 64 bytes (for PciDev).
// `clbPage`, `fbPage`, `ctbaPage` are 4KiB identity-mapped buffers (or 0 to probe ABAR only).
// Returns 0 on success, negative on error.
export function ahciInit(
  pml4: usize,
  ecamBase: usize,
  outCtrlPtr: usize,
  devScratch: usize,
  clbPage: usize,
  fbPage: usize,
  ctbaPage: usize
): i32 {
  if (outCtrlPtr == 0 || devScratch == 0) return -1;
  let ctrl: AhciCtrl = changetype<AhciCtrl>(outCtrlPtr);
  if (
    pciFindByClass(ecamBase, 0x01, 0x06, 0x01, devScratch) == 0 &&
    pciFindDevice(ecamBase, 0x8086, 0x2922, devScratch) == 0
  ) {
    return -2;
  }
  let abar: usize = pciEnableAndMapBar(pml4, devScratch, 5, 0 as usize);
  if (abar == 0) return -3;

  let hba: AhciHbaRegs = changetype<AhciHbaRegs>(abar);
  let ghc: i32 = hba.ghc;
  hba.ghc = ghc | (-2147483648 as i32); // Set GHC.AE (bit 31)

  ctrl.abar = abar;
  ctrl.cap = hba.cap;
  ctrl.pi = hba.pi;
  ctrl.activePort = -1;
  ctrl.clb = clbPage;
  ctrl.fb = fbPage;
  ctrl.ctba = ctbaPage;

  for (let p: i32 = 0; p < 32; p++) {
    if ((ctrl.pi & (1 << p)) != 0) {
      let portBase: usize = abar + ((0x100 + p * 0x80) as usize);
      let ssts: i32 = mmioRead32(portBase + 0x28);
      if ((ssts & 0x0F) == 3) {
        ctrl.activePort = p;
        if (clbPage != 0 && fbPage != 0 && ctbaPage != 0) {
          portStopCmd(portBase);
          zeroBytes(clbPage, 1024);
          zeroBytes(fbPage, 256);
          zeroBytes(ctbaPage, 256);
          mmioWrite32(portBase + 0x00, (clbPage as i64) as i32);
          mmioWrite32(portBase + 0x04, ((clbPage as i64) >> 32) as i32);
          mmioWrite32(portBase + 0x08, (fbPage as i64) as i32);
          mmioWrite32(portBase + 0x0C, ((fbPage as i64) >> 32) as i32);
          mmioWrite32(portBase + 0x10, -1); // Clear PxIS
          mmioWrite32(portBase + 0x30, -1); // Clear PxSERR
          // Command header slot 0 points to ctbaPage
          store<i32>(clbPage + 8, (ctbaPage as i64) as i32);
          store<i32>(clbPage + 12, ((ctbaPage as i64) >> 32) as i32);
          portStartCmd(portBase);
        }
        break;
      }
    }
  }
  return 0;
}

// Probe and initialize AHCI/SATA controller by PCI class (01:06:01, BAR5 ABAR).
// `devPtr` points to an `AhciDev` struct (>= 48 bytes).
// `pciDevBuf` must be >= 64 bytes (for PciDev).
// `mem12k` must be 4KiB-aligned with >= 12288 bytes (3 x 4KiB pages: cmdList, fisBase, cmdTable).
// Returns 0 on success, negative on error.
export function ahciInitDev(
  devPtr: usize,
  pml4: usize,
  ecamBase: usize,
  pciDevBuf: usize,
  mem12k: usize
): i32 {
  if (devPtr == 0 || pciDevBuf == 0 || mem12k == 0) return -1;
  if (pciFindByClass(ecamBase, 0x01, 0x06, 0x01, pciDevBuf) == 0) {
    return -2;
  }
  let abar: usize = pciEnableAndMapBar(pml4, pciDevBuf, 5, 0 as usize);
  if (abar == 0) return -3;

  let hba: AhciHbaRegs = changetype<AhciHbaRegs>(abar);
  let ghc: i32 = hba.ghc;
  hba.ghc = ghc | (-2147483648 as i32); // Set GHC.AE (bit 31)
  let pi: i32 = hba.pi;

  let cmdList: usize = mem12k;
  let fisBase: usize = mem12k + (4096 as usize);
  let cmdTable: usize = mem12k + (8192 as usize);

  let dev: AhciDev = changetype<AhciDev>(devPtr);
  dev.abar = abar;
  dev.cap = hba.cap;
  dev.pi = pi;
  dev.portNum = -1;
  dev.cmdList = cmdList;
  dev.fisBase = fisBase;
  dev.cmdTable = cmdTable;
  dev.portBase = 0 as usize;

  for (let p: i32 = 0; p < 32; p++) {
    if ((pi & (1 << p)) != 0) {
      let portBase: usize = abar + ((0x100 + p * 0x80) as usize);
      let ssts: i32 = mmioRead32(portBase + 0x28);
      if ((ssts & 0x0F) == 3) {
        dev.portNum = p;
        dev.portBase = portBase;
        portStopCmd(portBase);
        zeroBytes(cmdList, 1024);
        zeroBytes(fisBase, 256);
        zeroBytes(cmdTable, 256);
        mmioWrite32(portBase + 0x00, (cmdList as i64) as i32);
        mmioWrite32(portBase + 0x04, ((cmdList as i64) >> 32) as i32);
        mmioWrite32(portBase + 0x08, (fisBase as i64) as i32);
        mmioWrite32(portBase + 0x0C, ((fisBase as i64) >> 32) as i32);
        mmioWrite32(portBase + 0x10, -1); // Clear PxIS
        mmioWrite32(portBase + 0x30, -1); // Clear PxSERR
        // Command header slot 0 points to cmdTable
        store<i32>(cmdList + 8, (cmdTable as i64) as i32);
        store<i32>(cmdList + 12, ((cmdTable as i64) >> 32) as i32);
        ioBarrier();
        portStartCmd(portBase);
        break;
      }
    }
  }
  if (dev.portNum < 0) return -4;
  return 0;
}

function ahciRwSector(devPtr: usize, lba: i64, buf512: usize, isWrite: bool): i32 {
  if (devPtr == 0 || buf512 == 0) return -1;
  let dev: AhciDev = changetype<AhciDev>(devPtr);
  if (dev.abar == 0 || dev.portNum < 0 || dev.cmdList == 0 || dev.cmdTable == 0) return -2;

  let portBase: usize = dev.abar + ((0x100 + dev.portNum * 0x80) as usize);
  // Wait until port is not busy (BSY=0x80, DRQ=0x08)
  for (let i: i32 = 0; i < 100000; i++) {
    if ((mmioRead32(portBase + 0x20) & 0x88) == 0) break;
  }

  // Command Header 0: CFL=5 DWORDs (0x05), W=0x40 (if write), PRDTL=1 (1 << 16)
  let hdrFlags: i32 = 5 | (1 << 16) | (isWrite ? 0x40 : 0);
  store<i32>(dev.cmdList + 0, hdrFlags);
  store<i32>(dev.cmdList + 4, 0);
  store<i32>(dev.cmdList + 8, (dev.cmdTable as i64) as i32);
  store<i32>(dev.cmdList + 12, ((dev.cmdTable as i64) >> 32) as i32);

  // Command Table: CFIS at +0, PRDT[0] at +0x80
  zeroBytes(dev.cmdTable, 256);
  store<u8>(dev.cmdTable + 0, 0x27 as u8); // FIS_TYPE_REG_H2D
  store<u8>(dev.cmdTable + 1, 0x80 as u8); // C bit = 1 (Command)
  store<u8>(dev.cmdTable + 2, (isWrite ? 0x35 : 0x25) as u8); // WRITE/READ DMA EXT
  store<u8>(dev.cmdTable + 4, (lba & 255) as u8);
  store<u8>(dev.cmdTable + 5, ((lba >> 8) & 255) as u8);
  store<u8>(dev.cmdTable + 6, ((lba >> 16) & 255) as u8);
  store<u8>(dev.cmdTable + 7, 0x40 as u8); // LBA mode
  store<u8>(dev.cmdTable + 8, ((lba >> 24) & 255) as u8);
  store<u8>(dev.cmdTable + 9, ((lba >> 32) & 255) as u8);
  store<u8>(dev.cmdTable + 10, ((lba >> 40) & 255) as u8);
  store<u8>(dev.cmdTable + 12, 1 as u8);   // sector count = 1

  // PRDT[0] at cmdTable + 0x80
  store<i32>(dev.cmdTable + 0x80, (buf512 as i64) as i32);
  store<i32>(dev.cmdTable + 0x84, ((buf512 as i64) >> 32) as i32);
  store<i32>(dev.cmdTable + 0x88, 0);
  store<i32>(dev.cmdTable + 0x8C, 511); // 512 bytes (DBC = byteCount - 1)
  ioBarrier();

  mmioWrite32(portBase + 0x10, -1); // Clear PxIS
  mmioWrite32(portBase + 0x38, 1);  // Issue slot 0 (PxCI)

  for (let i: i32 = 0; i < 1000000; i++) {
    let ci: i32 = mmioRead32(portBase + 0x38);
    if ((ci & 1) == 0) {
      ioBarrier();
      let isReg: i32 = mmioRead32(portBase + 0x10);
      if ((isReg & 0x40000000) != 0) return -3; // TFES error
      return 0;
    }
  }
  return -4;
}

// Read 1 512-byte sector via AHCI READ DMA EXT (0x25) on active port.
export function ahciReadSector(devPtr: usize, lba: i64, outBuf: usize): i32 {
  return ahciRwSector(devPtr, lba, outBuf, false);
}

// Write 1 512-byte sector via AHCI WRITE DMA EXT (0x35) on active port.
export function ahciWriteSector(devPtr: usize, lba: i64, inBuf: usize): i32 {
  return ahciRwSector(devPtr, lba, inBuf, true);
}
