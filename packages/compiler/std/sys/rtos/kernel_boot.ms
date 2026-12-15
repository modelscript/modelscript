// SPDX-License-Identifier: AGPL-3.0-or-later
// Reusable x86-64 Bare-Metal Kernel Bootstrapping (GDT, TSS, IDT, LAPIC, ACPI, PMM, Syscall MSRs).
import { stdAlloc, stdArenaInit } from "../../alloc/arena";
import { pmmAllocPage, pmmInit, vmmMapPage4k } from "../mp/vmm";
import { serialInit } from "./x86_mmio";
import { idtLoad, idtSetGate } from "./x86_idt";
import {
  gdtInstallFull64,
  IA32_KERNEL_GS_BASE,
  LAPIC_BASE,
  lapicEnable,
  perCpuInstallGs,
  x86InitSyscallMsrs,
} from "./x86_smp";
import { AcpiInfo, acpiParseMadt, acpiParseMcfg, McfgInfo, picMaskAll } from "./acpi_ioapic";

export struct KernelBootState {
  kPml4: usize;
  idt: usize;
  lapicBase: usize;
  ioapicBase: usize;
  ecamBase: usize;
  cpu0PerCpu: usize;
  syscallStackTop: usize;
}

export function kernelBootX64(
  pmmBase: usize,
  pmmPages: i32,
  syscallEntryAddr: usize,
  dropIsrAddr: usize,
  exitIsrAddr: usize
): usize {
  stdArenaInit(32);
  serialInit();
  picMaskAll();

  let bsPtr: usize = stdAlloc(sizeof(KernelBootState));
  let bs: KernelBootState = changetype<KernelBootState>(bsPtr);

  let kPml4: usize = readCr3() as usize;
  bs.kPml4 = kPml4;
  pmmInit(pmmBase, pmmPages);
  vmmMapPage4k(kPml4, LAPIC_BASE, LAPIC_BASE, 0x13 as i64);

  let tssRsp0Page: usize = pmmAllocPage();
  let gdtBuf: usize = stdAlloc(64);
  let gdtrBuf: usize = stdAlloc(16);
  let tssBuf: usize = stdAlloc(128);
  gdtInstallFull64(gdtBuf, gdtrBuf, tssBuf, tssRsp0Page + 4096);

  let idt: usize = pmmAllocPage();
  let idtr: usize = stdAlloc(16);
  if (dropIsrAddr != 0) idtSetGate(idt, 0x21, dropIsrAddr, 0x8E as u8);
  if (exitIsrAddr != 0) idtSetGate(idt, 0x22, exitIsrAddr, 0x8E as u8);
  idtLoad(idtr, idt, 4095);
  bs.idt = idt;

  lapicEnable();
  bs.lapicBase = LAPIC_BASE;

  let acpiBuf: usize = stdAlloc(sizeof(AcpiInfo));
  if (acpiParseMadt(acpiBuf) == 1) {
    let acpi: AcpiInfo = changetype<AcpiInfo>(acpiBuf);
    bs.ioapicBase = acpi.ioapicBase;
    if (acpi.ioapicBase != 0) {
      vmmMapPage4k(kPml4, acpi.ioapicBase, acpi.ioapicBase, 0x13 as i64);
    }
  }

  let mcfgBuf: usize = stdAlloc(sizeof(McfgInfo));
  if (acpiParseMcfg(mcfgBuf) == 1) {
    let mcfg: McfgInfo = changetype<McfgInfo>(mcfgBuf);
    bs.ecamBase = mcfg.ecamBase;
    if (mcfg.ecamBase != 0) {
      for (let off: usize = 0; off < (0x100000 as usize); off += (4096 as usize)) {
        vmmMapPage4k(kPml4, mcfg.ecamBase + off, mcfg.ecamBase + off, 0x1B as i64);
      }
    }
  }

  let kSyscallStack: usize = pmmAllocPage();
  bs.syscallStackTop = kSyscallStack + 4096;
  let cpu0PerCpu: usize = stdAlloc(64);
  store<i64>(cpu0PerCpu + 0, bs.syscallStackTop as i64);
  store<i64>(cpu0PerCpu + 8, 0 as i64);
  bs.cpu0PerCpu = cpu0PerCpu;
  perCpuInstallGs(0);
  wrmsr(IA32_KERNEL_GS_BASE, cpu0PerCpu as i64);
  if (syscallEntryAddr != 0) {
    x86InitSyscallMsrs(syscallEntryAddr);
  }

  return bsPtr;
}
