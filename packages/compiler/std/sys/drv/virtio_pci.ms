// SPDX-License-Identifier: AGPL-3.0-or-later
// VirtIO-PCI Modern Transport Capability Parser & Initialization.
// Parses PCI Capability 0x09 (Common/Notify/ISR/Device config BAR offsets) for real virtio-*-pci devices.

import { KERR_INVAL, KERR_NOENT, KERR_OK, memZero } from "../core/types";
import { PciDev, pciEnableAndMapBar, pciRead16, pciRead32, pciRead8 } from "./pci";

export const PCI_CAP_ID_VENDOR: i32 = 0x09;

export const VIRTIO_PCI_CAP_COMMON_CFG: i32 = 1;
export const VIRTIO_PCI_CAP_NOTIFY_CFG: i32 = 2;
export const VIRTIO_PCI_CAP_ISR_CFG: i32 = 3;
export const VIRTIO_PCI_CAP_DEVICE_CFG: i32 = 4;
export const VIRTIO_PCI_CAP_PCI_CFG: i32 = 5;

// Common config register offsets
export const VIRTIO_PCI_COMMON_DFSELECT: usize = 0x00 as usize;
export const VIRTIO_PCI_COMMON_DF: usize = 0x04 as usize;
export const VIRTIO_PCI_COMMON_GFSELECT: usize = 0x08 as usize;
export const VIRTIO_PCI_COMMON_GF: usize = 0x0C as usize;
export const VIRTIO_PCI_COMMON_MSIX: usize = 0x10 as usize;
export const VIRTIO_PCI_COMMON_NUMQ: usize = 0x12 as usize;
export const VIRTIO_PCI_COMMON_STATUS: usize = 0x14 as usize;

export struct VirtioPciTransport {
  commonCfgPtr: usize;
  notifyBasePtr: usize;
  isrCfgPtr: usize;
  deviceCfgPtr: usize;
  notifyOffMultiplier: i32;
  commonBar: i32;
  capsFoundMask: i32;
  msiEnabled: i32;
}

@no_alloc
export fn virtioPciProbeModern(pdPtr: usize, outTransPtr: usize): i32 {
  if (pdPtr == 0 || outTransPtr == 0) return KERR_INVAL;
  memZero(outTransPtr, sizeof(VirtioPciTransport));
  let tr: VirtioPciTransport = changetype<VirtioPciTransport>(outTransPtr);
  tr.commonBar = -1;

  let pd: PciDev = changetype<PciDev>(pdPtr);
  let ecamBase: usize = pd.ecamBase;
  let bus: i32 = pd.bus;
  let dev: i32 = pd.dev;
  let func: i32 = pd.func;

  let status: i32 = pciRead16(ecamBase, bus, dev, func, 0x06);
  if ((status & 0x10) == 0) return KERR_NOENT;

  let capPtr: i32 = pciRead8(ecamBase, bus, dev, func, 0x34) & 0xFC;
  let guard: i32 = 0;
  let mask32: i64 = (0xFFFFFFFF as i64);

  while (capPtr != 0 && guard < 48) {
    let capId: i32 = pciRead8(ecamBase, bus, dev, func, capPtr);
    let capNext: i32 = pciRead8(ecamBase, bus, dev, func, capPtr + 1) & 0xFC;

    if (capId == PCI_CAP_ID_VENDOR) {
      let cfgType: i32 = pciRead8(ecamBase, bus, dev, func, capPtr + 3);
      let barIdx: i32 = pciRead8(ecamBase, bus, dev, func, capPtr + 4);
      let off32: i64 = (pciRead32(ecamBase, bus, dev, func, capPtr + 8) as i64) & mask32;

      if (barIdx >= 0 && barIdx <= 5 && cfgType >= 1 && cfgType <= 4) {
        let barBase: usize = pciEnableAndMapBar(0 as usize, pdPtr, barIdx, 0 as usize);
        if (barBase != 0) {
          let mmioAddr: usize = ((barBase as i64) + off32) as usize;
          if (cfgType == VIRTIO_PCI_CAP_COMMON_CFG) {
            tr.commonCfgPtr = mmioAddr;
            tr.commonBar = barIdx;
          } else if (cfgType == VIRTIO_PCI_CAP_NOTIFY_CFG) {
            tr.notifyBasePtr = mmioAddr;
            tr.notifyOffMultiplier = pciRead32(ecamBase, bus, dev, func, capPtr + 16);
          } else if (cfgType == VIRTIO_PCI_CAP_ISR_CFG) {
            tr.isrCfgPtr = mmioAddr;
          } else if (cfgType == VIRTIO_PCI_CAP_DEVICE_CFG) {
            tr.deviceCfgPtr = mmioAddr;
          }
          tr.capsFoundMask = tr.capsFoundMask | (1 << cfgType);
        }
      }
    }
    capPtr = capNext;
    guard += 1;
  }

  return tr.capsFoundMask != 0 ? KERR_OK : KERR_NOENT;
}

@no_alloc
export fn virtioPciModernResetAndAck(transPtr: usize): i32 {
  if (transPtr == 0) return KERR_INVAL;
  let tr: VirtioPciTransport = changetype<VirtioPciTransport>(transPtr);
  if (tr.commonCfgPtr == 0) return KERR_NOENT;

  let stAddr: usize = tr.commonCfgPtr + VIRTIO_PCI_COMMON_STATUS;
  volatileStore<u8>(stAddr, 0 as u8);
  ioBarrier();
  for (let i: i32 = 0; i < 1024; i++) {
    if ((volatileLoad<u8>(stAddr) as i32) == 0) break;
  }

  // ACKNOWLEDGE (1) | DRIVER (2) | FEATURES_OK (8) | DRIVER_OK (4)
  volatileStore<u8>(stAddr, 1 as u8);
  ioBarrier();
  volatileStore<u8>(stAddr, 3 as u8);
  ioBarrier();
  volatileStore<u8>(stAddr, 11 as u8);
  ioBarrier();
  volatileStore<u8>(stAddr, 15 as u8);
  ioBarrier();
  return KERR_OK;
}
