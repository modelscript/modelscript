// SPDX-License-Identifier: AGPL-3.0-or-later
// Bare-metal x86-64 preemptive iretq context switch, IA32_GS_BASE TLS, ELF64 validation, and live QEMU PCI/VirtIO probing.
import { alloc, arenaInit } from "../stage0/arena";
import { serialInit, serialWrite } from "../std/platform/sys/rtos/x86_mmio";
import { idtLoad, idtSetGate } from "../std/platform/sys/rtos/x86_idt";
import { buildInitialTrapFrame, elf64EntryPoint, elf64Validate } from "../std/platform/sys/mp/elf_loader";
import { perCpuGetGs, perCpuInstallGs } from "../std/platform/sys/rtos/x86_smp";
import { pciConfigRead32, virtioPciFindSlot } from "../std/platform/sys/drv/virtio";

let gCurTask: i32 = 0;
let gFramesPtr: usize = 0;
let gTaskAHits: i32 = 0;
let gTaskBHits: i32 = 0;

function taskA(): void {
  while (true) {
    gTaskAHits += 1;
    intTrigger(0x20);
  }
}

function taskB(): void {
  while (true) {
    gTaskBHits += 1;
    intTrigger(0x20);
  }
}

@interrupt
function preemptIsr(frame: usize): usize {
  store<i64>(gFramesPtr + ((gCurTask * 8) as usize), frame as i64);
  if (gCurTask == 0) {
    gCurTask = 1;
  } else if (gCurTask == 1) {
    gCurTask = 2;
  } else {
    if (gTaskAHits >= 2 && gTaskBHits >= 2) {
      gCurTask = 0;
    } else {
      gCurTask = 1;
    }
  }
  return load<i64>(gFramesPtr + ((gCurTask * 8) as usize)) as usize;
}

export function main(): i32 {
  arenaInit(32);

  // 1. Set up 3-context TrapFrame slots (0=main, 1=taskA, 2=taskB)
  gFramesPtr = alloc(24);
  gCurTask = 0;
  let stackA: usize = alloc(4096);
  let stackB: usize = alloc(4096);
  let tfA: usize = buildInitialTrapFrame(stackA + 4096, fnAddr(taskA), stackA + 4096, 0);
  let tfB: usize = buildInitialTrapFrame(stackB + 4096, fnAddr(taskB), stackB + 4096, 0);
  store<i64>(gFramesPtr + 0, 0i64);
  store<i64>(gFramesPtr + 8, tfA as i64);
  store<i64>(gFramesPtr + 16, tfB as i64);

  // 2. Install preemptIsr at IDT vector 0x20 and trigger real iretq preemption cycle
  let idt: usize = alloc(4096);
  let idtr: usize = alloc(16);
  idtSetGate(idt, 0x20, fnAddr(preemptIsr), 0x8E as u8);
  idtLoad(idtr, idt, 4095);

  intTrigger(0x20);
  if (gTaskAHits != 2 || gTaskBHits != 2) return 1;

  // 3. Verify IA32_GS_BASE PerCpu TLS round-trip
  let cpuTls: usize = alloc(64);
  store<i64>(cpuTls, 0xCAFEBABE as i64);
  perCpuInstallGs(cpuTls);
  if (perCpuGetGs() != cpuTls) return 2;

  // 4. Verify ELF64 header validation & entry point decoding
  let elfHdr: usize = alloc(64);
  for (let i: i32 = 0; i < 64; i++) {
    store<u8>(elfHdr + (i as usize), 0u8);
  }
  store<u8>(elfHdr + 0, 0x7F as u8);
  store<u8>(elfHdr + 1, 0x45 as u8); // 'E'
  store<u8>(elfHdr + 2, 0x4C as u8); // 'L'
  store<u8>(elfHdr + 3, 0x46 as u8); // 'F'
  store<u8>(elfHdr + 4, 2u8);    // EI_CLASS = ELFCLASS64
  store<u8>(elfHdr + 18, 62u8);  // e_machine = EM_X86_64
  store<i64>(elfHdr + 24, 0x400000 as i64);
  if (elf64Validate(elfHdr, 64) != 1) return 3;
  if (elf64EntryPoint(elfHdr) != (0x400000 as i64)) return 4;

  // 5. Probe live QEMU PCI bus 0 (Intel host bridge + VirtIO PCI device)
  if ((pciConfigRead32(0, 0, 0, 0) & 0xFFFF) != 0x8086) return 5;
  if (virtioPciFindSlot() < 0) return 6;

  // 6. Emit COM1 serial verification banner
  serialInit();
  serialWrite("MSX-X64-PREEMPT-SMP-PCI OK\n" as usize, 27);
  return 0;
}
