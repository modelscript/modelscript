// SPDX-License-Identifier: AGPL-3.0-or-later
// Bootable x86-64 Multiboot1 ELF32-wrapped 64-bit Long Mode kernel target.
// Loadable directly via `qemu-system-x86_64 -kernel <out.elf> -nographic -no-reboot`.
import {
  alloc,
  arenaInit,
  host_arg_count,
  host_arg_get,
  host_write_file,
} from "../../stage0/arena";
import { Buf, bufLen } from "../../src/buf";
import { emitElf32SingleLoad } from "../common/elf";
import {
  addFixup,
  createX64State,
  emitX64Functions,
  Fixup,
  newXBuf,
  patchX64CallsAndStrings,
  prepareX64Program,
  xByte,
  xLen,
  xPatch32,
  XState,
  xU16,
  xU32,
  xU64,
} from "./codegen";

export fn main(): i32 {
  arenaInit(32);
  let argc: i32 = host_arg_count();
  if (argc < 1) return 1;

  let inPath: usize = alloc(512);
  let inLen: i32 = host_arg_get(0, inPath, 512);
  if (inLen <= 0) return 1;

  let outPath: usize = alloc(512);
  // Default: "kernel.elf" (10 bytes)
  store<u8>(outPath + 0, 107); store<u8>(outPath + 1, 101); store<u8>(outPath + 2, 114);
  store<u8>(outPath + 3, 110); store<u8>(outPath + 4, 101); store<u8>(outPath + 5, 108);
  store<u8>(outPath + 6, 46);  store<u8>(outPath + 7, 101); store<u8>(outPath + 8, 108);
  store<u8>(outPath + 9, 102);
  let outLen: i32 = 10;
  if (argc >= 3) {
    let flag: usize = alloc(16);
    let fl: i32 = host_arg_get(1, flag, 16);
    if (fl == 2 && load<u8>(flag) == 45 && load<u8>(flag + 1) == 111) {
      outLen = host_arg_get(2, outPath, 512);
    }
  }

  let progPtr: usize = prepareX64Program(inPath, inLen);
  let b: usize = newXBuf(65536);

  let loadVaddr: i32 = 0x00100000;

  // Offset 0x00: Multiboot1 header (magic = 0x1BADB002, flags = 0x3, checksum)
  xU32(b, 0x1BADB002);
  xU32(b, 0x00000003);
  xU32(b, -(0x1BADB002 + 0x00000003));
  xU32(b, 0);

  // Offset 0x10: 32-bit Protected Mode -> 64-bit Long Mode trampoline
  let entryOff: i32 = xLen(b);
  xByte(b, 0xfa); // cli
  xByte(b, 0xfc); // cld

  // Zero 6x4KB pages at 0x00080000..0x00085FFF (PML4, PDPT, PD0..PD3)
  xByte(b, 0x31); xByte(b, 0xc0);                   // xor eax, eax
  xByte(b, 0xbf); xU32(b, 0x00080000);              // mov edi, 0x00080000
  xByte(b, 0xb9); xU32(b, 6144);                    // mov ecx, 6144 (24KB / 4)
  xByte(b, 0xf3); xByte(b, 0xab);                   // rep stosd

  // PML4[0] = 0x00081003; PDPT[0..3] -> PD0..PD3 (4GB identity map incl. PCI MMIO hole)
  xByte(b, 0xc7); xByte(b, 0x05); xU32(b, 0x00080000); xU32(b, 0x00081003);
  xByte(b, 0xc7); xByte(b, 0x05); xU32(b, 0x00081000); xU32(b, 0x00082003);
  xByte(b, 0xc7); xByte(b, 0x05); xU32(b, 0x00081008); xU32(b, 0x00083003);
  xByte(b, 0xc7); xByte(b, 0x05); xU32(b, 0x00081010); xU32(b, 0x00084003);
  xByte(b, 0xc7); xByte(b, 0x05); xU32(b, 0x00081018); xU32(b, 0x00085003);

  // Identity-map full 4GB with 2048 x 2MB pages across PD0..PD3 (0x00082000..0x00085FFF)
  xByte(b, 0xbf); xU32(b, 0x00082000);              // mov edi, 0x00082000
  xByte(b, 0xb8); xU32(b, 0x00000083);              // mov eax, 0x83 (P | RW | PS)
  xByte(b, 0xb9); xU32(b, 2048);                    // mov ecx, 2048
  // loop (13 bytes):
  xByte(b, 0x89); xByte(b, 0x07);                   // mov [edi], eax
  xByte(b, 0x05); xU32(b, 0x00200000);              // add eax, 2MB
  xByte(b, 0x83); xByte(b, 0xc7); xByte(b, 0x08);   // add edi, 8
  xByte(b, 0x49);                                   // dec ecx
  xByte(b, 0x75); xByte(b, 0xf3);                   // jnz -13

  // Load CR3 = 0x00080000
  xByte(b, 0xb8); xU32(b, 0x00080000);
  xByte(b, 0x0f); xByte(b, 0x22); xByte(b, 0xd8);   // mov cr3, eax

  // Enable PAE (bit 5) + SSE OSFXSR (bit 9) + OSXMMEXCPT (bit 10) in CR4
  xByte(b, 0x0f); xByte(b, 0x20); xByte(b, 0xe0);   // mov eax, cr4
  xByte(b, 0x0d); xU32(b, 0x00000620);              // or eax, 0x620
  xByte(b, 0x0f); xByte(b, 0x22); xByte(b, 0xe0);   // mov cr4, eax

  // Enable IA32_EFER.LME (MSR 0xC0000080, bit 8)
  xByte(b, 0xb9); xU32(b, 0xC0000080 as i32);       // mov ecx, 0xC0000080
  xByte(b, 0x0f); xByte(b, 0x32);                   // rdmsr
  xByte(b, 0x0d); xU32(b, 0x00000100);              // or eax, 0x100
  xByte(b, 0x0f); xByte(b, 0x30);                   // wrmsr

  // Enable Paging + Protected Mode + SSE MP, clearing EM (CR0.PG | CR0.MP | CR0.PE, ~CR0.EM)
  xByte(b, 0x0f); xByte(b, 0x20); xByte(b, 0xc0);   // mov eax, cr0
  xByte(b, 0x83); xByte(b, 0xe0); xByte(b, 0xfb);   // and eax, ~0x4 (clear EM)
  xByte(b, 0x0d); xU32(b, 0x80000003 as i32);       // or eax, 0x80000003 (PG | MP | PE)
  xByte(b, 0x0f); xByte(b, 0x22); xByte(b, 0xc0);   // mov cr0, eax

  // lgdt [gdtDescAddr]
  xByte(b, 0x0f); xByte(b, 0x01); xByte(b, 0x15);
  let lgdtPatch: i32 = xLen(b);
  xU32(b, 0);

  // Far jump 0x08:longModeEntry
  xByte(b, 0xea);
  let farJmpPatch: i32 = xLen(b);
  xU32(b, 0);
  xU16(b, 0x0008);

  // 8-byte aligned 64-bit GDT (Null, Code64 0x08, Data64 0x10)
  while ((xLen(b) & 7) != 0) xByte(b, 0);
  let gdtBaseOff: i32 = xLen(b);
  xU32(b, 0); xU32(b, 0);                  // Null
  xU32(b, 0x00000000); xU32(b, 0x00209A00); // 64-bit Kernel Code
  xU32(b, 0x00000000); xU32(b, 0x00009200); // 64-bit Kernel Data
  let gdtDescOff: i32 = xLen(b);
  xU16(b, 23);
  xU32(b, loadVaddr + gdtBaseOff);

  // 64-bit Long Mode Entry
  while ((xLen(b) & 15) != 0) xByte(b, 0x90);
  let lmEntryOff: i32 = xLen(b);
  xPatch32(b, lgdtPatch, loadVaddr + gdtDescOff);
  xPatch32(b, farJmpPatch, loadVaddr + lmEntryOff);

  xByte(b, 0x66); xByte(b, 0xb8); xU16(b, 0x0010);  // mov ax, 0x10
  xByte(b, 0x8e); xByte(b, 0xd8);                   // mov ds, ax
  xByte(b, 0x8e); xByte(b, 0xc0);                   // mov es, ax
  xByte(b, 0x8e); xByte(b, 0xd0);                   // mov ss, ax
  xByte(b, 0xbc); xU32(b, 0x00200000);              // mov esp, 0x00200000 (stack below 2MB, zero-extends to rsp)

  // Initialize bump allocator at 0x00200000 (well above kernel, page tables 0x180000, and stack)
  xByte(b, 0xb8); xU32(b, 0x00200000);              // mov eax, 0x00200000
  xByte(b, 0x48); xByte(b, 0x89); xByte(b, 0x05);
  let startBumpPatch: i32 = xLen(b); xU32(b, 0);

  // Call main()
  xByte(b, 0xe8);
  let startCallPatch: i32 = xLen(b); xU32(b, 0);

  // QEMU PIIX4 ACPI shutdown (port 0x604 <- 0x2000) then cli; hlt; jmp -3
  xByte(b, 0x66); xByte(b, 0xba); xU16(b, 0x0604);  // mov dx, 0x604
  xByte(b, 0x66); xByte(b, 0xb8); xU16(b, 0x2000);  // mov ax, 0x2000
  xByte(b, 0x66); xByte(b, 0xef);                   // out dx, ax
  xByte(b, 0xfa);                                   // cli
  xByte(b, 0xf4);                                   // hlt
  xByte(b, 0xeb); xByte(b, 0xfd);                   // jmp -3

  let stPtr: usize = createX64State(progPtr, b);
  let st: XState = changetype<XState>(stPtr);
  st.targetMode = 3;
  st.bumpFixups = addFixup(st.bumpFixups, startBumpPatch, 0);

  let mainWasmIdx: i32 = emitX64Functions(progPtr, st);
  patchX64CallsAndStrings(b, st, startCallPatch, mainWasmIdx);

  while ((xLen(b) & 7) != 0) xByte(b, 0);
  let bumpOff: i32 = xLen(b); xU64(b, 0, 0);

  let bf: usize = st.bumpFixups;
  while (bf != 0) {
    let fx: Fixup = changetype<Fixup>(bf);
    xPatch32(b, fx.patchOffset, bumpOff - (fx.patchOffset + 4));
    bf = fx.next;
  }

  let codeLen: i32 = xLen(b);
  let fileOff: i32 = 0x1000;
  let elf: usize = emitElf32SingleLoad(
    b,
    2,                       // ET_EXEC
    3,                       // EM_386 (Multiboot1 QEMU loader)
    loadVaddr + entryOff,    // e_entry
    loadVaddr,               // p_vaddr = p_paddr
    fileOff,
    codeLen + 0x00600000,    // 6MB BSS/stack/heap reserve
    7                        // PF_R | PF_W | PF_X
  );
  host_write_file(outPath, outLen, changetype<Buf>(elf).data as usize, bufLen(elf));
  return 0;
}
