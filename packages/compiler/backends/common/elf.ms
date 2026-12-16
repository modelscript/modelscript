// SPDX-License-Identifier: AGPL-3.0-or-later
// Shared ELF64 & ELF32 container header emitters (AArch64, RISC-V 32, x86-64, AMDGPU).
import { Buf, bufByte, bufLen, bufNew, bufU16, bufU32, bufU64 } from "../../src/buf";
import { AstNode, NK_FN } from "../../stage0/ast";

export fn emitElf64SingleLoad(
  codeBuf: usize,
  eType: i32,
  eMachine: i32,
  osAbi: i32,
  abiVer: i32,
  eFlags: i32,
  entryLo: i32,
  vaddrLo: i32,
  codeFileOff: i32,
  memSize: i32,
  pFlags: i32
): usize {
  let codeLen: i32 = bufLen(codeBuf);
  let elf: usize = bufNew(65536);

  bufByte(elf, 0x7f); bufByte(elf, 0x45); bufByte(elf, 0x4c); bufByte(elf, 0x46);
  bufByte(elf, 2); bufByte(elf, 1); bufByte(elf, 1); bufByte(elf, osAbi);
  bufByte(elf, abiVer);
  for (let i: i32 = 0; i < 7; i++) bufByte(elf, 0);
  bufU16(elf, eType);
  bufU16(elf, eMachine);
  bufU32(elf, 1);
  bufU64(elf, entryLo, 0);
  bufU64(elf, 64, 0); // e_phoff
  bufU64(elf, 0, 0);  // e_shoff
  bufU32(elf, eFlags);
  bufU16(elf, 64); bufU16(elf, 56); bufU16(elf, 1);
  bufU16(elf, 64); bufU16(elf, 0); bufU16(elf, 0);

  // Program Header: PT_LOAD
  bufU32(elf, 1);
  bufU32(elf, pFlags);
  bufU64(elf, codeFileOff, 0);
  bufU64(elf, vaddrLo, 0);
  bufU64(elf, vaddrLo, 0);
  bufU64(elf, codeLen, 0);
  bufU64(elf, memSize, 0);
  bufU64(elf, 0x1000, 0);

  while (bufLen(elf) < codeFileOff) bufByte(elf, 0);
  let cData: ptr<u8> = changetype<Buf>(codeBuf).data;
  for (let i: i32 = 0; i < codeLen; i++) bufByte(elf, cData[i] as i32);
  return elf;
}

function elfEmitPhdr64(
  elf: usize,
  pType: i32,
  pFlags: i32,
  pOffset: i32,
  pVaddr: i32,
  pFilesz: i32,
  pMemsz: i32,
  pAlign: i32
): void {
  bufU32(elf, pType);
  bufU32(elf, pFlags);
  bufU64(elf, pOffset, 0);
  bufU64(elf, pVaddr, 0);
  bufU64(elf, pVaddr, 0);
  bufU64(elf, pFilesz, 0);
  bufU64(elf, pMemsz, 0);
  bufU64(elf, pAlign, 0);
}

// Dynamic x86-64 ELF64 linking libc.so.6 (dlopen @ 0x400400, dlsym @ 0x400408).
export fn emitElf64Dynamic(
  codeBuf: usize,
  entryLo: i32,
  codeFileOff: i32,
  memSize: i32
): usize {
  let codeLen: i32 = bufLen(codeBuf);
  let elf: usize = bufNew(65536);

  // ELF64 Header (64 bytes), e_phnum = 4 (PT_PHDR, PT_INTERP, PT_LOAD, PT_DYNAMIC)
  bufByte(elf, 0x7f); bufByte(elf, 0x45); bufByte(elf, 0x4c); bufByte(elf, 0x46);
  bufByte(elf, 2); bufByte(elf, 1); bufByte(elf, 1); bufByte(elf, 0);
  for (let i: i32 = 0; i < 8; i++) bufByte(elf, 0);
  bufU16(elf, 2);       // ET_EXEC
  bufU16(elf, 0x3e);    // EM_X86_64
  bufU32(elf, 1);       // EV_CURRENT
  bufU64(elf, entryLo, 0);
  bufU64(elf, 64, 0);   // e_phoff
  bufU64(elf, 0, 0);    // e_shoff
  bufU32(elf, 0);       // e_flags
  bufU16(elf, 64); bufU16(elf, 56); bufU16(elf, 4);
  bufU16(elf, 64); bufU16(elf, 0); bufU16(elf, 0);

  let base: i32 = 0x400000;
  let dynSize: i32 = 11 * 16; // 176 bytes
  elfEmitPhdr64(elf, 6, 4, 64, base + 64, 4 * 56, 4 * 56, 8);                     // PT_PHDR
  elfEmitPhdr64(elf, 3, 4, 0x200, base + 0x200, 28, 28, 1);                       // PT_INTERP
  elfEmitPhdr64(elf, 1, 7, 0, base, codeFileOff + codeLen, codeFileOff + memSize, 0x1000); // PT_LOAD (RWX)
  elfEmitPhdr64(elf, 2, 6, 0x300, base + 0x300, dynSize, dynSize, 8);             // PT_DYNAMIC

  // 0x200: .interp ("/lib64/ld-linux-x86-64.so.2\0" = 28 bytes)
  while (bufLen(elf) < 0x200) bufByte(elf, 0);
  bufLitStrZ(elf, "/lib64/ld-linux-x86-64.so.2" as ptr<u8>, 27);

  // 0x220: .dynstr ("\0libc.so.6\0dlopen\0dlsym\0" = 24 bytes)
  while (bufLen(elf) < 0x220) bufByte(elf, 0);
  bufByte(elf, 0);
  bufLitStrZ(elf, "libc.so.6" as ptr<u8>, 9); // off 1
  bufLitStrZ(elf, "dlopen" as ptr<u8>, 6);    // off 11
  bufLitStrZ(elf, "dlsym" as ptr<u8>, 5);     // off 18

  // 0x240: .dynsym (3 x 24B: null, dlopen, dlsym)
  while (bufLen(elf) < 0x240) bufByte(elf, 0);
  for (let z: i32 = 0; z < 24; z++) bufByte(elf, 0);
  // sym 1: dlopen (st_name=11, STB_GLOBAL|STT_FUNC=0x12)
  bufU32(elf, 11); bufByte(elf, 0x12); bufByte(elf, 0); bufU16(elf, 0);
  bufU64(elf, 0, 0); bufU64(elf, 0, 0);
  // sym 2: dlsym (st_name=18, STB_GLOBAL|STT_FUNC=0x12)
  bufU32(elf, 18); bufByte(elf, 0x12); bufByte(elf, 0); bufU16(elf, 0);
  bufU64(elf, 0, 0); bufU64(elf, 0, 0);

  // 0x290: .hash (nbucket=1, nchain=3, bucket=[0], chain=[0,0,0])
  while (bufLen(elf) < 0x290) bufByte(elf, 0);
  bufU32(elf, 1); bufU32(elf, 3);
  bufU32(elf, 0);
  bufU32(elf, 0); bufU32(elf, 0); bufU32(elf, 0);

  // 0x2b0: .rela.dyn (2 x R_X86_64_GLOB_DAT=6 -> GOT 0x400400, 0x400408)
  while (bufLen(elf) < 0x2b0) bufByte(elf, 0);
  bufU64(elf, base + 0x400, 0); bufU64(elf, 6, 1); bufU64(elf, 0, 0);
  bufU64(elf, base + 0x408, 0); bufU64(elf, 6, 2); bufU64(elf, 0, 0);

  // 0x300: .dynamic
  while (bufLen(elf) < 0x300) bufByte(elf, 0);
  bufU64(elf, 1, 0);  bufU64(elf, 1, 0);            // DT_NEEDED ("libc.so.6")
  bufU64(elf, 4, 0);  bufU64(elf, base + 0x290, 0); // DT_HASH
  bufU64(elf, 5, 0);  bufU64(elf, base + 0x220, 0); // DT_STRTAB
  bufU64(elf, 6, 0);  bufU64(elf, base + 0x240, 0); // DT_SYMTAB
  bufU64(elf, 7, 0);  bufU64(elf, base + 0x2b0, 0); // DT_RELA
  bufU64(elf, 8, 0);  bufU64(elf, 48, 0);           // DT_RELASZ
  bufU64(elf, 9, 0);  bufU64(elf, 24, 0);           // DT_RELAENT
  bufU64(elf, 10, 0); bufU64(elf, 24, 0);           // DT_STRSZ
  bufU64(elf, 11, 0); bufU64(elf, 24, 0);           // DT_SYMENT
  bufU64(elf, 30, 0); bufU64(elf, 8, 0);            // DT_FLAGS (DF_BIND_NOW)
  bufU64(elf, 0, 0);  bufU64(elf, 0, 0);            // DT_NULL

  // 0x400: GOT slots (filled by ld-linux) + pad to codeFileOff
  while (bufLen(elf) < codeFileOff) bufByte(elf, 0);
  let cData: ptr<u8> = changetype<Buf>(codeBuf).data;
  for (let i: i32 = 0; i < codeLen; i++) bufByte(elf, cData[i] as i32);
  return elf;
}

@unsafe
function elfPatchU32(b: usize, off: i32, val: i32): void {
  let d: usize = changetype<Buf>(b).data as usize;
  store<u8>(d + (off as usize), (val & 255) as u8);
  store<u8>(d + ((off + 1) as usize), ((val >> 8) & 255) as u8);
  store<u8>(d + ((off + 2) as usize), ((val >> 16) & 255) as u8);
  store<u8>(d + ((off + 3) as usize), ((val >> 24) & 255) as u8);
}

function bufSleb128(b: usize, v: i32): void {
  let more: i32 = 1;
  while (more != 0) {
    let byte: i32 = v & 0x7F;
    v = v >> 7;
    if ((v == 0 && (byte & 0x40) == 0) || (v == -1 && (byte & 0x40) != 0)) {
      more = 0;
    } else {
      byte = byte | 0x80;
    }
    bufByte(b, byte);
  }
}

function bufLitStrZ(b: usize, s: ptr<u8>, len: i32): i32 {
  let off: i32 = bufLen(b);
  for (let i: i32 = 0; i < len; i++) bufByte(b, s[i] as i32);
  bufByte(b, 0);
  return off;
}

@unsafe
function bufMemStrZ(b: usize, p: usize, len: i32): i32 {
  let off: i32 = bufLen(b);
  for (let i: i32 = 0; i < len; i++) bufByte(b, load<u8>(p + (i as usize)) as i32);
  bufByte(b, 0);
  return off;
}

@unsafe
export fn emitElf32WithDebug(
  codeBuf: usize,
  eType: i32,
  eMachine: i32,
  entry: i32,
  vaddr: i32,
  codeFileOff: i32,
  memSize: i32,
  pFlags: i32,
  progPtr: usize,
  fnOffsets: usize,
  isThumb: i32,
  srcPathPtr: usize,
  srcPathLen: i32
): usize {
  let codeLen: i32 = bufLen(codeBuf);
  let elf: usize = bufNew(65536);

  // ELF32 Header (52 bytes)
  bufByte(elf, 0x7f); bufByte(elf, 0x45); bufByte(elf, 0x4c); bufByte(elf, 0x46);
  bufByte(elf, 1); bufByte(elf, 1); bufByte(elf, 1); bufByte(elf, 0);
  for (let i: i32 = 0; i < 8; i++) bufByte(elf, 0);
  bufU16(elf, eType);
  bufU16(elf, eMachine);
  bufU32(elf, 1);
  bufU32(elf, entry);
  bufU32(elf, 52);  // e_phoff
  let shoffPatch: i32 = bufLen(elf);
  bufU32(elf, 0);   // e_shoff (patched)
  bufU32(elf, isThumb != 0 ? 0x05000400 : 0); // e_flags (EF_ARM_ABI_FLOAT_HARD | EABI5 for Thumb)
  bufU16(elf, 52); bufU16(elf, 32); bufU16(elf, 1);
  bufU16(elf, 40); bufU16(elf, 6); bufU16(elf, 5); // 6 sections, shstrndx = 5

  // PT_LOAD
  bufU32(elf, 1);
  bufU32(elf, codeFileOff);
  bufU32(elf, vaddr);
  bufU32(elf, vaddr);
  bufU32(elf, codeLen);
  bufU32(elf, memSize);
  bufU32(elf, pFlags);
  bufU32(elf, 0x1000);

  while (bufLen(elf) < codeFileOff) bufByte(elf, 0);
  let cData: ptr<u8> = changetype<Buf>(codeBuf).data;
  for (let i: i32 = 0; i < codeLen; i++) bufByte(elf, cData[i] as i32);

  // Build .strtab and .symtab
  let strtab: usize = bufNew(4096);
  bufByte(strtab, 0);
  let symtab: usize = bufNew(4096);
  for (let z: i32 = 0; z < 16; z++) bufByte(symtab, 0); // STN_UNDEF

  // Build DWARF v3 .debug_line
  let dbgLine: usize = bufNew(4096);
  let unitLenPatch: i32 = bufLen(dbgLine);
  bufU32(dbgLine, 0); // unit_length
  bufU16(dbgLine, 3); // DWARF v3
  let hdrLenPatch: i32 = bufLen(dbgLine);
  bufU32(dbgLine, 0); // header_length
  let hdrStart: i32 = bufLen(dbgLine);
  bufByte(dbgLine, isThumb != 0 ? 2 : 4); // minimum_instruction_length
  bufByte(dbgLine, 1);  // default_is_stmt
  bufByte(dbgLine, 0xFB); // line_base = -5
  bufByte(dbgLine, 14); // line_range
  bufByte(dbgLine, 13); // opcode_base
  bufByte(dbgLine, 0); bufByte(dbgLine, 1); bufByte(dbgLine, 1); bufByte(dbgLine, 1);
  bufByte(dbgLine, 1); bufByte(dbgLine, 0); bufByte(dbgLine, 0); bufByte(dbgLine, 0);
  bufByte(dbgLine, 1); bufByte(dbgLine, 0); bufByte(dbgLine, 0); bufByte(dbgLine, 1);
  bufByte(dbgLine, 0); // include_directories (empty)
  // file_names[1]
  if (srcPathPtr != 0 && srcPathLen > 0) {
    bufMemStrZ(dbgLine, srcPathPtr, srcPathLen);
  } else {
    bufLitStrZ(dbgLine, "main.ms" as ptr<u8>, 7);
  }
  bufByte(dbgLine, 0); bufByte(dbgLine, 0); bufByte(dbgLine, 0); // dir=0, mtime=0, size=0
  bufByte(dbgLine, 0); // end of file_names
  let progStart: i32 = bufLen(dbgLine);
  elfPatchU32(dbgLine, hdrLenPatch, progStart - hdrStart);

  let curLine: i32 = 1;
  if (progPtr != 0 && fnOffsets != 0) {
    let cur: usize = changetype<AstNode>(progPtr).firstChild;
    while (cur != 0) {
      let d: AstNode = changetype<AstNode>(cur);
      if (d.kind == NK_FN && (d.op & 2) == 0 && d.resolvedIdx >= 0) {
        let fnOff: i32 = load<i32>(fnOffsets + ((d.resolvedIdx * 4) as usize));
        let stName: i32 = bufMemStrZ(strtab, d.namePtr, d.nameLen);
        let stVal: i32 = vaddr + fnOff + (isThumb != 0 ? 1 : 0);
        // Elf32_Sym (16 bytes)
        bufU32(symtab, stName);
        bufU32(symtab, stVal);
        bufU32(symtab, 4);     // st_size (nominal non-zero)
        bufByte(symtab, 0x12); // STB_GLOBAL (1) << 4 | STT_FUNC (2)
        bufByte(symtab, 0);    // st_other
        bufU16(symtab, 1);     // st_shndx = .text (1)

        // DWARF line entry for function start
        let fnLine: i32 = d.line > 0 ? d.line : 1;
        bufByte(dbgLine, 0); bufByte(dbgLine, 5); bufByte(dbgLine, 2); // DW_LNE_set_address
        bufU32(dbgLine, vaddr + fnOff);
        bufByte(dbgLine, 3); // DW_LNS_advance_line
        bufSleb128(dbgLine, fnLine - curLine);
        curLine = fnLine;
        bufByte(dbgLine, 1); // DW_LNS_copy
      }
      cur = d.next;
    }
  }
  bufByte(dbgLine, 0); bufByte(dbgLine, 1); bufByte(dbgLine, 1); // DW_LNE_end_sequence
  elfPatchU32(dbgLine, unitLenPatch, bufLen(dbgLine) - 4);

  // .shstrtab
  let shstr: usize = bufNew(256);
  bufByte(shstr, 0);
  let shTextName: i32 = bufLitStrZ(shstr, ".text" as ptr<u8>, 5);
  let shSymName: i32 = bufLitStrZ(shstr, ".symtab" as ptr<u8>, 7);
  let shStrName: i32 = bufLitStrZ(shstr, ".strtab" as ptr<u8>, 7);
  let shDbgName: i32 = bufLitStrZ(shstr, ".debug_line" as ptr<u8>, 11);
  let shShStrName: i32 = bufLitStrZ(shstr, ".shstrtab" as ptr<u8>, 9);

  while ((bufLen(elf) & 3) != 0) bufByte(elf, 0);
  let symOff: i32 = bufLen(elf);
  let symLen: i32 = bufLen(symtab);
  let symData: ptr<u8> = changetype<Buf>(symtab).data;
  for (let i: i32 = 0; i < symLen; i++) bufByte(elf, symData[i] as i32);

  let strOff: i32 = bufLen(elf);
  let strLen: i32 = bufLen(strtab);
  let strData: ptr<u8> = changetype<Buf>(strtab).data;
  for (let i: i32 = 0; i < strLen; i++) bufByte(elf, strData[i] as i32);

  let dbgOff: i32 = bufLen(elf);
  let dbgLen: i32 = bufLen(dbgLine);
  let dbgData: ptr<u8> = changetype<Buf>(dbgLine).data;
  for (let i: i32 = 0; i < dbgLen; i++) bufByte(elf, dbgData[i] as i32);

  let shstrOff: i32 = bufLen(elf);
  let shstrLen: i32 = bufLen(shstr);
  let shstrData: ptr<u8> = changetype<Buf>(shstr).data;
  for (let i: i32 = 0; i < shstrLen; i++) bufByte(elf, shstrData[i] as i32);

  while ((bufLen(elf) & 3) != 0) bufByte(elf, 0);
  let shoff: i32 = bufLen(elf);
  elfPatchU32(elf, shoffPatch, shoff);

  // [0] NULL section header (40 bytes)
  for (let z: i32 = 0; z < 40; z++) bufByte(elf, 0);
  // [1] .text
  bufU32(elf, shTextName); bufU32(elf, 1); bufU32(elf, 6); bufU32(elf, vaddr);
  bufU32(elf, codeFileOff); bufU32(elf, codeLen); bufU32(elf, 0); bufU32(elf, 0); bufU32(elf, 4); bufU32(elf, 0);
  // [2] .symtab
  bufU32(elf, shSymName); bufU32(elf, 2); bufU32(elf, 0); bufU32(elf, 0);
  bufU32(elf, symOff); bufU32(elf, symLen); bufU32(elf, 3); bufU32(elf, 1); bufU32(elf, 4); bufU32(elf, 16);
  // [3] .strtab
  bufU32(elf, shStrName); bufU32(elf, 3); bufU32(elf, 0); bufU32(elf, 0);
  bufU32(elf, strOff); bufU32(elf, strLen); bufU32(elf, 0); bufU32(elf, 0); bufU32(elf, 1); bufU32(elf, 0);
  // [4] .debug_line
  bufU32(elf, shDbgName); bufU32(elf, 1); bufU32(elf, 0); bufU32(elf, 0);
  bufU32(elf, dbgOff); bufU32(elf, dbgLen); bufU32(elf, 0); bufU32(elf, 0); bufU32(elf, 1); bufU32(elf, 0);
  // [5] .shstrtab
  bufU32(elf, shShStrName); bufU32(elf, 3); bufU32(elf, 0); bufU32(elf, 0);
  bufU32(elf, shstrOff); bufU32(elf, shstrLen); bufU32(elf, 0); bufU32(elf, 0); bufU32(elf, 1); bufU32(elf, 0);

  return elf;
}

export fn emitElf32SingleLoad(
  codeBuf: usize,
  eType: i32,
  eMachine: i32,
  entry: i32,
  vaddr: i32,
  codeFileOff: i32,
  memSize: i32,
  pFlags: i32
): usize {
  let codeLen: i32 = bufLen(codeBuf);
  let elf: usize = bufNew(65536);

  bufByte(elf, 0x7f); bufByte(elf, 0x45); bufByte(elf, 0x4c); bufByte(elf, 0x46);
  bufByte(elf, 1); bufByte(elf, 1); bufByte(elf, 1); bufByte(elf, 0);
  for (let i: i32 = 0; i < 8; i++) bufByte(elf, 0);
  bufU16(elf, eType);
  bufU16(elf, eMachine);
  bufU32(elf, 1);
  bufU32(elf, entry);
  bufU32(elf, 52);
  bufU32(elf, 0);
  bufU32(elf, 0);
  bufU16(elf, 52); bufU16(elf, 32); bufU16(elf, 1);
  bufU16(elf, 40); bufU16(elf, 0); bufU16(elf, 0);

  bufU32(elf, 1);
  bufU32(elf, codeFileOff);
  bufU32(elf, vaddr);
  bufU32(elf, vaddr);
  bufU32(elf, codeLen);
  bufU32(elf, memSize);
  bufU32(elf, pFlags);
  bufU32(elf, 0x1000);

  while (bufLen(elf) < codeFileOff) bufByte(elf, 0);
  let cData: ptr<u8> = changetype<Buf>(codeBuf).data;
  for (let i: i32 = 0; i < codeLen; i++) bufByte(elf, cData[i] as i32);
  return elf;
}
