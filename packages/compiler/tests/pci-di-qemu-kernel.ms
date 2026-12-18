// SPDX-License-Identifier: AGPL-3.0-or-later
// Stage 310 Dual-Target (WASM ECAM Simulation + Bare-Metal QEMU Real PCI Hardware) Verification.
// Probes PCI Bus (Intel HDA, VirtIO-GPU PCI, VirtIO-Input PCI), auto-binds into Desktop DI,
// exercises HDA BAR0 MMIO reset/codec enumeration + BDL stream start/stop, and verifies DI resolution.

import { host_print, stdAlloc, stdArenaInit } from "../std/alloc/arena";
import { KERR_OK } from "../std/platform/sys/core/types";
import { serialInit, serialWrite } from "../std/platform/sys/rtos/x86_mmio";
import { diFinalize, diGetCached, diResolve } from "../std/platform/runtime/di";
import { HdaDev, hdaRequiredBytes, hdaSimSetup } from "../std/platform/sys/drv/hda";
import {
  AudioBackend,
  audioBackendStop,
  audioBackendSubmit,
} from "../std/platform/sys/drv/backends";
import {
  PCI_DEV_VIRTIO_GPU,
  PCI_DEV_VIRTIO_INPUT,
  PciDiscoveryReport,
  pciDiProbeAndRegister,
  pciDiSimPopulateEcam,
} from "../std/platform/sys/drv/pci_di_bus";
import { DI_TYPE_AUDIO_BACKEND, desktopDiCreate } from "../std/platform/sys/servers/desktop_di";

function emitLog(isBareMetal: i32, msg: ptr<u8>, len: i32): void {
  if (isBareMetal != 0) {
    serialWrite(msg as usize, len);
  } else {
    host_print(msg as usize, len);
  }
}

function failCode(isBareMetal: i32, code: i32): i32 {
  let buf: usize = stdAlloc(32);
  store<u8>(buf + 0, 70u8);
  store<u8>(buf + 1, 65u8);
  store<u8>(buf + 2, 73u8);
  store<u8>(buf + 3, 76u8);
  store<u8>(buf + 4, 32u8);
  store<u8>(buf + 5, (48 + ((code / 100) % 10)) as u8);
  store<u8>(buf + 6, (48 + ((code / 10) % 10)) as u8);
  store<u8>(buf + 7, (48 + (code % 10)) as u8);
  store<u8>(buf + 8, 10u8);
  emitLog(isBareMetal, buf as ptr<u8>, 9);
  return code;
}

function alignUp128(addr: usize): usize {
  let a: usize = addr + (127usize);
  return a & (~(127usize));
}

function runPciDiBoot(ecamBase: usize, isBareMetal: i32): i32 {
  emitLog(isBareMetal, "PCI-BOOT0\n" as ptr<u8>, 10);
  let diPtr: usize = desktopDiCreate();
  if (diPtr == 0) return failCode(isBareMetal, 101);
  emitLog(isBareMetal, "PCI-BOOT1\n" as ptr<u8>, 10);

  let repPtr: usize = stdAlloc(sizeof(PciDiscoveryReport));
  let hdaDevPtr: usize = stdAlloc(sizeof(HdaDev));
  let hdaDmaPtr: usize = stdAlloc(hdaRequiredBytes(4) + 256);
  let hdaBackendPtr: usize = stdAlloc(sizeof(AudioBackend));

  if (pciDiProbeAndRegister(diPtr, ecamBase, repPtr, hdaDevPtr, hdaDmaPtr, hdaBackendPtr) != KERR_OK) {
    return failCode(isBareMetal, 102);
  }
  emitLog(isBareMetal, "PCI-BOOT2\n" as ptr<u8>, 10);

  let rep: PciDiscoveryReport = (repPtr as PciDiscoveryReport);
  if (rep.hdaFound != 1) return failCode(isBareMetal, 103);
  if (rep.hdaBar0 == (0usize)) return failCode(isBareMetal, 104);
  if (rep.hdaCodecMask == 0) return failCode(isBareMetal, 105);

  let hdaDev: HdaDev = (hdaDevPtr as HdaDev);
  let pcmRaw: usize = stdAlloc(4096 + 256);
  let pcmBuf: usize = alignUp128(pcmRaw);
  store<i32>(pcmBuf, 0x2468ACE0 as i32);

  if (audioBackendSubmit(hdaBackendPtr, pcmBuf, 2048, 0, 1) != KERR_OK) {
    return failCode(isBareMetal, 106);
  }
  if (hdaDev.running != 1) return failCode(isBareMetal, 107);
  if (audioBackendStop(hdaBackendPtr) != KERR_OK) return failCode(isBareMetal, 108);
  if (hdaDev.running != 0) return failCode(isBareMetal, 109);
  emitLog(isBareMetal, "PCI-QEMU-HDA-MMIO OK\n" as ptr<u8>, 21);

  if (rep.virtioGpuFound != 1 || rep.virtioInputFound != 1) {
    return failCode(isBareMetal, 110);
  }
  emitLog(isBareMetal, "PCI-QEMU-VIRTIO-PCI OK\n" as ptr<u8>, 23);

  if (rep.virtioGpuModernMask == 0 || rep.virtioInputModernMask == 0) {
    return failCode(isBareMetal, 112);
  }
  emitLog(isBareMetal, "PCI-QEMU-VIRTIO-MODERN OK\n" as ptr<u8>, 26);

  diFinalize(diPtr);
  let provId: i32 = diResolve(diPtr, DI_TYPE_AUDIO_BACKEND, "hda" as usize, 3);
  if (provId < 0 || diGetCached(diPtr, provId) != hdaBackendPtr) {
    return failCode(isBareMetal, 111);
  }
  emitLog(isBareMetal, "PCI-QEMU-DI-RESOLVE OK\n" as ptr<u8>, 23);
  emitLog(isBareMetal, "PCI-QEMU-ALL OK\n" as ptr<u8>, 16);
  return 0;
}

export function kernelMain(): i32 {
  serialInit();
  stdArenaInit(128);
  return runPciDiBoot(0usize, 1);
}

export function main(): i32 {
  stdArenaInit(128);
  let probe: usize = stdAlloc(8);
  if (probe >= (0x00200000 as usize)) {
    serialInit();
    return runPciDiBoot(0usize, 1);
  }
  // WASM path: allocate 1 MB simulated Bus 0 PCIe ECAM (32 devs * 32 KB stride per dev in pciEcamAddr)
  let simEcam: usize = stdAlloc(1048576);
  let simHdaMmio: usize = alignUp128(stdAlloc(1024 + 128));
  hdaSimSetup(simHdaMmio);
  pciDiSimPopulateEcam(simEcam, simHdaMmio);
  return runPciDiBoot(simEcam, 0);
}
