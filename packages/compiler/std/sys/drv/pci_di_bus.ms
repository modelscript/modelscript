// SPDX-License-Identifier: AGPL-3.0-or-later
// PCI Bus Auto-Discovery -> Boot-Time DI Auto-Binder.
// Scans PCI/PCIe config space (legacy 0xCF8/0xCFC on x86-64 or MMIO ECAM), enables BAR0 + Bus Master,
// initializes physical/VirtIO drivers, binds uniform Backends, and registers singletons into Desktop DI.

import { stdAlloc } from "../../alloc/arena";
import { KERR_INVAL, KERR_OK, memZero } from "../core/types";
import { PciDev, pciEnableAndMapBar, pciEnableMsi, pciFindByClass, pciFindDevice, pciWrite32 } from "./pci";
import { HdaDev, hdaInitAt } from "./hda";
import { VirtioPciTransport, virtioPciProbeModern } from "./virtio_pci";
import { AudioBackend, audioBackendBindHda } from "./backends";
import {
  DI_DESTROY_AUDIO_HDA,
  DI_TYPE_AUDIO_HDA,
  desktopDiRegisterSingleton,
} from "../servers/desktop_di";

export const PCI_VENDOR_VIRTIO: i32 = 0x1AF4;
export const PCI_DEV_VIRTIO_GPU: i32 = 0x1050;
export const PCI_DEV_VIRTIO_INPUT: i32 = 0x1052;
export const PCI_DEV_VIRTIO_SND: i32 = 0x1059;

export const PCI_CLASS_MULTIMEDIA: i32 = 0x04;
export const PCI_SUBCLASS_HDA: i32 = 0x03;

export struct PciDiscoveryReport {
  hdaFound: i32;
  hdaCodecMask: i32;
  hdaBar0: usize;
  virtioGpuFound: i32;
  virtioInputFound: i32;
  virtioSndFound: i32;
  totalMatched: i32;
  virtioGpuBar0: usize;
  virtioInputBar0: usize;
  virtioSndBar0: usize;
  hdaProvId: i32;
  hdaMsiEnabled: i32;
  virtioGpuModernMask: i32;
  virtioInputModernMask: i32;
}

function writeSimVirtioModernCaps(ecamBase: usize, dev: i32): void {
  // Status bit 4 (Cap List = 0x10) at reg 0x06 -> dword 0x04 = 0x00100000
  pciWrite32(ecamBase, 0, dev, 0, 0x04, 0x00100006);
  // Cap pointer = 0x40
  pciWrite32(ecamBase, 0, dev, 0, 0x34, 0x00000040);

  // Cap 1 @ 0x40: COMMON_CFG (type 1, bar 0, off 0x0000, len 0x100)
  pciWrite32(ecamBase, 0, dev, 0, 0x40, 0x01105409);
  pciWrite32(ecamBase, 0, dev, 0, 0x44, 0x00000000);
  pciWrite32(ecamBase, 0, dev, 0, 0x48, 0x00000000);
  pciWrite32(ecamBase, 0, dev, 0, 0x4C, 0x00000100);

  // Cap 2 @ 0x54: NOTIFY_CFG (type 2, bar 0, off 0x1000, len 0x100, mul=4)
  pciWrite32(ecamBase, 0, dev, 0, 0x54, 0x02146809);
  pciWrite32(ecamBase, 0, dev, 0, 0x58, 0x00000000);
  pciWrite32(ecamBase, 0, dev, 0, 0x5C, 0x00001000);
  pciWrite32(ecamBase, 0, dev, 0, 0x60, 0x00000100);
  pciWrite32(ecamBase, 0, dev, 0, 0x64, 0x00000004);

  // Cap 3 @ 0x68: ISR_CFG (type 3, bar 0, off 0x2000, len 0x100)
  pciWrite32(ecamBase, 0, dev, 0, 0x68, 0x03107C09);
  pciWrite32(ecamBase, 0, dev, 0, 0x6C, 0x00000000);
  pciWrite32(ecamBase, 0, dev, 0, 0x70, 0x00002000);
  pciWrite32(ecamBase, 0, dev, 0, 0x74, 0x00000100);

  // Cap 4 @ 0x7C: DEVICE_CFG (type 4, bar 0, off 0x3000, len 0x100, next=0)
  pciWrite32(ecamBase, 0, dev, 0, 0x7C, 0x04100009);
  pciWrite32(ecamBase, 0, dev, 0, 0x80, 0x00000000);
  pciWrite32(ecamBase, 0, dev, 0, 0x84, 0x00003000);
  pciWrite32(ecamBase, 0, dev, 0, 0x88, 0x00000100);
}

// Populates an in-memory simulated PCIe ECAM config space (Bus 0 slots 1..3)
// so WASM/ELF64 tests exercise the exact same pciDiProbeAndRegister code path.
export fn pciDiSimPopulateEcam(ecamBase: usize, hdaMmioAddr: usize): void {
  if (ecamBase == 0) return;
  for (let d: i32 = 0; d < 32; d++) {
    pciWrite32(ecamBase, 0, d, 0, 0x00, -1);
  }
  // Dev 1: Intel HDA (0x8086:0x2668, class 0x04030000) with MSI cap 0x05 @ 0x40
  pciWrite32(ecamBase, 0, 1, 0, 0x00, 0x26688086);
  pciWrite32(ecamBase, 0, 1, 0, 0x04, 0x00100006);
  pciWrite32(ecamBase, 0, 1, 0, 0x08, 0x04030000);
  pciWrite32(ecamBase, 0, 1, 0, 0x0C, 0x00000000);
  pciWrite32(ecamBase, 0, 1, 0, 0x10, (hdaMmioAddr as i64) as i32);
  pciWrite32(ecamBase, 0, 1, 0, 0x34, 0x00000040);
  pciWrite32(ecamBase, 0, 1, 0, 0x40, 0x00800005);

  // Dev 2: VirtIO-GPU PCI (0x1AF4:0x1050) + Modern Caps
  pciWrite32(ecamBase, 0, 2, 0, 0x00, (PCI_DEV_VIRTIO_GPU << 16) | PCI_VENDOR_VIRTIO);
  pciWrite32(ecamBase, 0, 2, 0, 0x08, 0x03800000);
  pciWrite32(ecamBase, 0, 2, 0, 0x0C, 0x00000000);
  pciWrite32(ecamBase, 0, 2, 0, 0x10, 0xFE010000 as i32);
  writeSimVirtioModernCaps(ecamBase, 2);

  // Dev 3: VirtIO-Input PCI (0x1AF4:0x1052) + Modern Caps
  pciWrite32(ecamBase, 0, 3, 0, 0x00, (PCI_DEV_VIRTIO_INPUT << 16) | PCI_VENDOR_VIRTIO);
  pciWrite32(ecamBase, 0, 3, 0, 0x08, 0x09800000);
  pciWrite32(ecamBase, 0, 3, 0, 0x0C, 0x00000000);
  pciWrite32(ecamBase, 0, 3, 0, 0x10, 0xFE020000 as i32);
  writeSimVirtioModernCaps(ecamBase, 3);
}

function alignUp128(addr: usize): usize {
  let a: usize = addr + (127 as usize);
  return a & (~(127 as usize));
}

// Scans PCI config space (`ecamBase == 0` uses x86 legacy I/O ports 0xCF8/0xCFC),
// probes multimedia/presentation PCI devices, initializes & binds Intel HDA if present,
// and registers discovered providers into the boot-time DI container (`diPtr`).
export fn pciDiProbeAndRegister(
  diPtr: usize,
  ecamBase: usize,
  reportPtr: usize,
  hdaDevPtr: usize,
  hdaDmaPtr: usize,
  hdaBackendPtr: usize
): i32 {
  if (reportPtr == 0) return KERR_INVAL;
  memZero(reportPtr, sizeof(PciDiscoveryReport));
  let rep: PciDiscoveryReport = changetype<PciDiscoveryReport>(reportPtr);
  rep.hdaProvId = -1;

  let pdPtr: usize = stdAlloc(sizeof(PciDev));
  let trPtr: usize = stdAlloc(sizeof(VirtioPciTransport));
  let tr: VirtioPciTransport = changetype<VirtioPciTransport>(trPtr);

  // 1) Intel High Definition Audio controller (Class 0x04, Subclass 0x03)
  if (pciFindByClass(ecamBase, PCI_CLASS_MULTIMEDIA, PCI_SUBCLASS_HDA, -1, pdPtr) != 0) {
    let bar0: usize = pciEnableAndMapBar(0 as usize, pdPtr, 0, 0 as usize);
    if (bar0 != 0) {
      rep.hdaFound = 1;
      rep.hdaBar0 = bar0;
      rep.hdaMsiEnabled = pciEnableMsi(pdPtr, 0x40, 0);
      rep.totalMatched = rep.totalMatched + 1;

      if (hdaDevPtr != 0 && hdaDmaPtr != 0) {
        let alignedDma: usize = alignUp128(hdaDmaPtr);
        if (hdaInitAt(hdaDevPtr, bar0, alignedDma, 4, 48000, 2) == KERR_OK) {
          let hd: HdaDev = changetype<HdaDev>(hdaDevPtr);
          rep.hdaCodecMask = hd.codecMask;
          if (hdaBackendPtr != 0 && audioBackendBindHda(hdaBackendPtr, hdaDevPtr) == KERR_OK) {
            if (diPtr != 0) {
              rep.hdaProvId = desktopDiRegisterSingleton(
                diPtr,
                DI_TYPE_AUDIO_HDA,
                "hda" as usize,
                3,
                1,
                1,
                DI_DESTROY_AUDIO_HDA,
                hdaBackendPtr
              );
            }
          }
        }
      }
    }
  }

  // 2) VirtIO-GPU PCI (0x1AF4:0x1050) + Modern Transport Caps
  if (pciFindDevice(ecamBase, PCI_VENDOR_VIRTIO, PCI_DEV_VIRTIO_GPU, pdPtr) != 0) {
    let gpuBar: usize = pciEnableAndMapBar(0 as usize, pdPtr, 0, 0 as usize);
    rep.virtioGpuFound = 1;
    rep.virtioGpuBar0 = gpuBar;
    if (virtioPciProbeModern(pdPtr, trPtr) == KERR_OK) {
      rep.virtioGpuModernMask = tr.capsFoundMask;
    }
    rep.totalMatched = rep.totalMatched + 1;
  }

  // 3) VirtIO-Input PCI (0x1AF4:0x1052) + Modern Transport Caps
  if (pciFindDevice(ecamBase, PCI_VENDOR_VIRTIO, PCI_DEV_VIRTIO_INPUT, pdPtr) != 0) {
    let inBar: usize = pciEnableAndMapBar(0 as usize, pdPtr, 0, 0 as usize);
    rep.virtioInputFound = 1;
    rep.virtioInputBar0 = inBar;
    if (virtioPciProbeModern(pdPtr, trPtr) == KERR_OK) {
      rep.virtioInputModernMask = tr.capsFoundMask;
    }
    rep.totalMatched = rep.totalMatched + 1;
  }

  // 4) VirtIO-Sound PCI (0x1AF4:0x1059)
  if (pciFindDevice(ecamBase, PCI_VENDOR_VIRTIO, PCI_DEV_VIRTIO_SND, pdPtr) != 0) {
    let sndBar: usize = pciEnableAndMapBar(0 as usize, pdPtr, 0, 0 as usize);
    rep.virtioSndFound = 1;
    rep.virtioSndBar0 = sndBar;
    rep.totalMatched = rep.totalMatched + 1;
  }

  return KERR_OK;
}
