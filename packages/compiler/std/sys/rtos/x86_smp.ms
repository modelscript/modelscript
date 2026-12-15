// SPDX-License-Identifier: AGPL-3.0-or-later
// x86-64 SMP primitives: Per-CPU IA32_GS_BASE, 64-bit TSS descriptor/RSP0, xAPIC MMIO, and SYSCALL MSRs.

export const IA32_GS_BASE: i32 = 0xC0000101 as i32;
export const IA32_KERNEL_GS_BASE: i32 = 0xC0000102 as i32;
export const LAPIC_BASE: usize = 0xFEE00000 as usize;

const IA32_EFER_MSR: i32 = 0xC0000080 as i32;
const IA32_STAR_MSR: i32 = 0xC0000081 as i32;
const IA32_LSTAR_MSR: i32 = 0xC0000082 as i32;
const IA32_FMASK_MSR: i32 = 0xC0000084 as i32;

export function perCpuInstallGs(cpuPtr: usize): void {
  wrmsr(IA32_GS_BASE, cpuPtr as i64);
}

export function perCpuGetGs(): usize {
  return rdmsr(IA32_GS_BASE) as usize;
}

export function gdtWriteTss64(
  gdtBase: usize,
  slotOffset: i32,
  tssBase: usize,
  tssLimit: i32
): void {
  let entry: usize = gdtBase + (slotOffset as usize);
  let base: i64 = tssBase as i64;
  let lim: i32 = tssLimit & 0xFFFFF;
  volatileStore<u8>(entry + 0, (lim & 0xFF) as u8);
  volatileStore<u8>(entry + 1, ((lim >> 8) & 0xFF) as u8);
  volatileStore<u8>(entry + 2, (base & (0xFF as i64)) as u8);
  volatileStore<u8>(entry + 3, ((base >> (8 as i64)) & (0xFF as i64)) as u8);
  volatileStore<u8>(entry + 4, ((base >> (16 as i64)) & (0xFF as i64)) as u8);
  volatileStore<u8>(entry + 5, 0x89 as u8); // Present, DPL=0, 64-bit TSS Available
  volatileStore<u8>(entry + 6, ((lim >> 16) & 0x0F) as u8);
  volatileStore<u8>(entry + 7, ((base >> (24 as i64)) & (0xFF as i64)) as u8);
  volatileStore<i32>(entry + 8, ((base >> (32 as i64)) & (0xFFFFFFFF as i64)) as i32);
  volatileStore<i32>(entry + 12, 0);
  ioBarrier();
}

export function tssSetRsp0(tssBase: usize, rsp0: usize): void {
  if (tssBase == 0) return;
  volatileStore<i64>(tssBase + 4, rsp0 as i64);
  ioBarrier();
}

@isr_safe
export function lapicRead(regOff: i32): i32 {
  return volatileLoad<i32>(LAPIC_BASE + (regOff as usize));
}

@isr_safe
export function lapicWrite(regOff: i32, val: i32): void {
  volatileStore<i32>(LAPIC_BASE + (regOff as usize), val);
  ioBarrier();
}

@isr_safe
export function lapicId(): i32 {
  return (lapicRead(0x20) >> 24) & 0xFF;
}

@isr_safe
export function lapicEoi(): void {
  lapicWrite(0xB0, 0);
}

export function x86InitSyscallMsrs(syscallEntryAddr: usize): void {
  let efer: i64 = rdmsr(IA32_EFER_MSR);
  wrmsr(IA32_EFER_MSR, efer | (1 as i64)); // Enable IA32_EFER.SCE
  let star: i64 = ((0x0013 as i64) << (48 as i64)) | ((0x0008 as i64) << (32 as i64));
  wrmsr(IA32_STAR_MSR, star);
  wrmsr(IA32_LSTAR_MSR, syscallEntryAddr as i64);
  wrmsr(IA32_FMASK_MSR, 0x200 as i64); // Clear IF on SYSCALL entry
}

export function gdtInstallFull64(gdtBuf: usize, gdtrBuf: usize, tssBuf: usize, rsp0: usize): void {
  for (let i: i32 = 0; i < 13; i++) {
    volatileStore<i64>(tssBuf + ((i * 8) as usize), 0 as i64);
  }
  volatileStore<u8>(tssBuf + 102, 104 as u8);
  volatileStore<u8>(tssBuf + 103, 0 as u8);
  tssSetRsp0(tssBuf, rsp0);

  // 0x00: Null
  volatileStore<i32>(gdtBuf + 0, 0);
  volatileStore<i32>(gdtBuf + 4, 0);
  // 0x08: Kernel Code64
  volatileStore<i32>(gdtBuf + 8, 0);
  volatileStore<i32>(gdtBuf + 12, 0x00209A00);
  // 0x10: Kernel Data64
  volatileStore<i32>(gdtBuf + 16, 0);
  volatileStore<i32>(gdtBuf + 20, 0x00009200);
  // 0x18: User Data64 (DPL=3)
  volatileStore<i32>(gdtBuf + 24, 0);
  volatileStore<i32>(gdtBuf + 28, 0x0000F200);
  // 0x20: User Code64 (DPL=3)
  volatileStore<i32>(gdtBuf + 32, 0);
  volatileStore<i32>(gdtBuf + 36, 0x0020FA00);
  // 0x28..0x37: TSS64
  gdtWriteTss64(gdtBuf, 0x28, tssBuf, 103);

  volatileStore<u8>(gdtrBuf + 0, 55 as u8);
  volatileStore<u8>(gdtrBuf + 1, 0 as u8);
  volatileStore<i64>(gdtrBuf + 2, gdtBuf as i64);
  ioBarrier();
  lgdt(gdtrBuf);
  ltr(0x28);
}

export function lapicEnable(): void {
  lapicWrite(0xF0, 0x1FF);
}

export function lapicTimerInit(vector: i32, initCount: i32, periodic: i32): void {
  lapicWrite(0x3E0, 3); // Divide by 16
  let lvt: i32 = (vector & 0xFF) | (periodic != 0 ? 0x20000 : 0);
  lapicWrite(0x320, lvt);
  lapicWrite(0x380, initCount);
}

export function lapicTimerStop(): void {
  lapicWrite(0x320, 0x10000);
  lapicWrite(0x380, 0);
}

export function smpBootAp(apApicId: i32, apEntryFn: usize, apStackTop: usize): void {
  // Mailbox at 0x8F00: CR3 (0x8F00), apStackTop (0x8F08), apEntryFn (0x8F10), GDT (0x8F20), GDTR (0x8F38)
  let mb: usize = 0x8F00 as usize;
  volatileStore<i64>(mb + 0, readCr3());
  volatileStore<i64>(mb + 8, apStackTop as i64);
  volatileStore<i64>(mb + 16, apEntryFn as i64);

  volatileStore<i32>(mb + 32, 0);
  volatileStore<i32>(mb + 36, 0);
  volatileStore<i32>(mb + 40, 0);
  volatileStore<i32>(mb + 44, 0x00209A00);
  volatileStore<i32>(mb + 48, 0);
  volatileStore<i32>(mb + 52, 0x00009200);

  volatileStore<u8>(mb + 56, 23 as u8);
  volatileStore<u8>(mb + 57, 0 as u8);
  volatileStore<i64>(mb + 58, 0x8F20 as i64);

  // 16-bit Real Mode -> 64-bit Long Mode trampoline at 0x8000 (SIPI vector 0x08)
  let c: usize = 0x8000 as usize;
  for (let zi: i32 = 0; zi < 160; zi++) {
    volatileStore<u8>(c + (zi as usize), 0x90 as u8);
  }
  let o: usize = 0;
  // cli; cld
  volatileStore<u8>(c + o, 0xFA as u8); o += 1;
  volatileStore<u8>(c + o, 0xFC as u8); o += 1;
  // xor ax, ax; mov ds, ax; mov es, ax; mov ss, ax
  volatileStore<u8>(c + o, 0x31 as u8); o += 1;
  volatileStore<u8>(c + o, 0xC0 as u8); o += 1;
  volatileStore<u8>(c + o, 0x8E as u8); o += 1;
  volatileStore<u8>(c + o, 0xD8 as u8); o += 1;
  volatileStore<u8>(c + o, 0x8E as u8); o += 1;
  volatileStore<u8>(c + o, 0xC0 as u8); o += 1;
  volatileStore<u8>(c + o, 0x8E as u8); o += 1;
  volatileStore<u8>(c + o, 0xD0 as u8); o += 1;
  // mov eax, cr4; or eax, 0x20; mov cr4, eax
  volatileStore<u8>(c + o, 0x0F as u8); o += 1;
  volatileStore<u8>(c + o, 0x20 as u8); o += 1;
  volatileStore<u8>(c + o, 0xE0 as u8); o += 1;
  volatileStore<u8>(c + o, 0x66 as u8); o += 1;
  volatileStore<u8>(c + o, 0x83 as u8); o += 1;
  volatileStore<u8>(c + o, 0xC8 as u8); o += 1;
  volatileStore<u8>(c + o, 0x20 as u8); o += 1;
  volatileStore<u8>(c + o, 0x0F as u8); o += 1;
  volatileStore<u8>(c + o, 0x22 as u8); o += 1;
  volatileStore<u8>(c + o, 0xE0 as u8); o += 1;
  // mov eax, [0x8F00]; mov cr3, eax
  volatileStore<u8>(c + o, 0x66 as u8); o += 1;
  volatileStore<u8>(c + o, 0xA1 as u8); o += 1;
  volatileStore<u8>(c + o, 0x00 as u8); o += 1;
  volatileStore<u8>(c + o, 0x8F as u8); o += 1;
  volatileStore<u8>(c + o, 0x0F as u8); o += 1;
  volatileStore<u8>(c + o, 0x22 as u8); o += 1;
  volatileStore<u8>(c + o, 0xD8 as u8); o += 1;
  // mov ecx, 0xC0000080; rdmsr; or eax, 0x100; wrmsr
  volatileStore<u8>(c + o, 0x66 as u8); o += 1;
  volatileStore<u8>(c + o, 0xB9 as u8); o += 1;
  volatileStore<u8>(c + o, 0x80 as u8); o += 1;
  volatileStore<u8>(c + o, 0x00 as u8); o += 1;
  volatileStore<u8>(c + o, 0x00 as u8); o += 1;
  volatileStore<u8>(c + o, 0xC0 as u8); o += 1;
  volatileStore<u8>(c + o, 0x0F as u8); o += 1;
  volatileStore<u8>(c + o, 0x32 as u8); o += 1;
  volatileStore<u8>(c + o, 0x66 as u8); o += 1;
  volatileStore<u8>(c + o, 0x0D as u8); o += 1;
  volatileStore<u8>(c + o, 0x00 as u8); o += 1;
  volatileStore<u8>(c + o, 0x01 as u8); o += 1;
  volatileStore<u8>(c + o, 0x00 as u8); o += 1;
  volatileStore<u8>(c + o, 0x00 as u8); o += 1;
  volatileStore<u8>(c + o, 0x0F as u8); o += 1;
  volatileStore<u8>(c + o, 0x30 as u8); o += 1;
  // o32 lgdt [0x8F38]
  volatileStore<u8>(c + o, 0x66 as u8); o += 1;
  volatileStore<u8>(c + o, 0x0F as u8); o += 1;
  volatileStore<u8>(c + o, 0x01 as u8); o += 1;
  volatileStore<u8>(c + o, 0x16 as u8); o += 1;
  volatileStore<u8>(c + o, 0x38 as u8); o += 1;
  volatileStore<u8>(c + o, 0x8F as u8); o += 1;
  // mov eax, cr0; or eax, 0x80000001; mov cr0, eax
  volatileStore<u8>(c + o, 0x0F as u8); o += 1;
  volatileStore<u8>(c + o, 0x20 as u8); o += 1;
  volatileStore<u8>(c + o, 0xC0 as u8); o += 1;
  volatileStore<u8>(c + o, 0x66 as u8); o += 1;
  volatileStore<u8>(c + o, 0x0D as u8); o += 1;
  volatileStore<u8>(c + o, 0x01 as u8); o += 1;
  volatileStore<u8>(c + o, 0x00 as u8); o += 1;
  volatileStore<u8>(c + o, 0x00 as u8); o += 1;
  volatileStore<u8>(c + o, 0x80 as u8); o += 1;
  volatileStore<u8>(c + o, 0x0F as u8); o += 1;
  volatileStore<u8>(c + o, 0x22 as u8); o += 1;
  volatileStore<u8>(c + o, 0xC0 as u8); o += 1;
  // o32 ljmp 0x0008:0x00008060
  volatileStore<u8>(c + o, 0x66 as u8); o += 1;
  volatileStore<u8>(c + o, 0xEA as u8); o += 1;
  volatileStore<u8>(c + o, 0x60 as u8); o += 1;
  volatileStore<u8>(c + o, 0x80 as u8); o += 1;
  volatileStore<u8>(c + o, 0x00 as u8); o += 1;
  volatileStore<u8>(c + o, 0x00 as u8); o += 1;
  volatileStore<u8>(c + o, 0x08 as u8); o += 1;
  volatileStore<u8>(c + o, 0x00 as u8); o += 1;

  // 64-bit Long Mode landing stub at 0x8060
  let p64: usize = 0x8060 as usize;
  let k: usize = 0;
  // mov ax, 0x10; mov ds/es/ss, ax; xor eax, eax; mov fs/gs, ax
  volatileStore<u8>(p64 + k, 0x66 as u8); k += 1;
  volatileStore<u8>(p64 + k, 0xB8 as u8); k += 1;
  volatileStore<u8>(p64 + k, 0x10 as u8); k += 1;
  volatileStore<u8>(p64 + k, 0x00 as u8); k += 1;
  volatileStore<u8>(p64 + k, 0x8E as u8); k += 1;
  volatileStore<u8>(p64 + k, 0xD8 as u8); k += 1;
  volatileStore<u8>(p64 + k, 0x8E as u8); k += 1;
  volatileStore<u8>(p64 + k, 0xC0 as u8); k += 1;
  volatileStore<u8>(p64 + k, 0x8E as u8); k += 1;
  volatileStore<u8>(p64 + k, 0xD0 as u8); k += 1;
  volatileStore<u8>(p64 + k, 0x31 as u8); k += 1;
  volatileStore<u8>(p64 + k, 0xC0 as u8); k += 1;
  volatileStore<u8>(p64 + k, 0x8E as u8); k += 1;
  volatileStore<u8>(p64 + k, 0xE0 as u8); k += 1;
  volatileStore<u8>(p64 + k, 0x8E as u8); k += 1;
  volatileStore<u8>(p64 + k, 0xE8 as u8); k += 1;
  // mov rsp, [0x8F08]
  volatileStore<u8>(p64 + k, 0x48 as u8); k += 1;
  volatileStore<u8>(p64 + k, 0x8B as u8); k += 1;
  volatileStore<u8>(p64 + k, 0x24 as u8); k += 1;
  volatileStore<u8>(p64 + k, 0x25 as u8); k += 1;
  volatileStore<i32>(p64 + k, 0x8F08); k += 4;
  // mov rax, [0x8F10]
  volatileStore<u8>(p64 + k, 0x48 as u8); k += 1;
  volatileStore<u8>(p64 + k, 0x8B as u8); k += 1;
  volatileStore<u8>(p64 + k, 0x04 as u8); k += 1;
  volatileStore<u8>(p64 + k, 0x25 as u8); k += 1;
  volatileStore<i32>(p64 + k, 0x8F10); k += 4;
  // call rax; cli; hlt; jmp -3
  volatileStore<u8>(p64 + k, 0xFF as u8); k += 1;
  volatileStore<u8>(p64 + k, 0xD0 as u8); k += 1;
  volatileStore<u8>(p64 + k, 0xFA as u8); k += 1;
  volatileStore<u8>(p64 + k, 0xF4 as u8); k += 1;
  volatileStore<u8>(p64 + k, 0xEB as u8); k += 1;
  volatileStore<u8>(p64 + k, 0xFD as u8); k += 1;
  ioBarrier();

  // Send INIT IPI + spin + SIPI (0x08 -> 0x8000) x2
  lapicWrite(0x280, 0);
  lapicWrite(0x310, (apApicId & 0xFF) << 24);
  lapicWrite(0x300, 0x00004500);
  for (let s0: i32 = 0; s0 < 100000; s0++) {
    ioBarrier();
  }
  lapicWrite(0x310, (apApicId & 0xFF) << 24);
  lapicWrite(0x300, 0x00004608);
  for (let s1: i32 = 0; s1 < 20000; s1++) {
    ioBarrier();
  }
  lapicWrite(0x310, (apApicId & 0xFF) << 24);
  lapicWrite(0x300, 0x00004608);
}
