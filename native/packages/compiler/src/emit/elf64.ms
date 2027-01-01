// SPDX-License-Identifier: AGPL-3.0-or-later
// ELF64 binary writer for Linux x86-64:
//   - Standalone static executable (`ET_EXEC`, `EM_X86_64`, PT_LOAD RX + RW + PT_GNU_STACK)
//   - Relocatable object file (`ET_REL`, `EM_X86_64`, .text, .rodata, .data, .bss,
//     .symtab, .strtab, .rela.text, .rela.data, .note.GNU-stack, .shstrtab)
// Stage-0 compatible (zero generics, zero closures, explicit imports).
import { alloc } from "@modelscript/std/mem/arena";
import { copyBytes } from "@modelscript/std/mem/bytes";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";

// ─── ELF64 Constants ─────────────────────────────────────────────────────────
export const ELF64_BASE_VADDR: i64 = 0x400000 as i64;
export const ELF64_PAGE_SIZE: i64 = 0x1000 as i64;

const ET_REL: i32 = 1;
const ET_EXEC: i32 = 2;
const EM_X86_64: i32 = 62;
const EV_CURRENT: i32 = 1;

const PT_LOAD: i32 = 1;
const PT_GNU_STACK: i32 = 0x6474e551;
const PF_X: i32 = 1;
const PF_W: i32 = 2;
const PF_R: i32 = 4;

const SHT_NULL: i32 = 0;
const SHT_PROGBITS: i32 = 1;
const SHT_SYMTAB: i32 = 2;
const SHT_STRTAB: i32 = 3;
const SHT_RELA: i32 = 4;
const SHT_NOBITS: i32 = 8;

const SHF_WRITE: i64 = 1 as i64;
const SHF_ALLOC: i64 = 2 as i64;
const SHF_EXECINSTR: i64 = 4 as i64;

// Section indices for ET_REL object file
export const ELF_SEC_NULL: i32 = 0;
export const ELF_SEC_TEXT: i32 = 1;
export const ELF_SEC_RODATA: i32 = 2;
export const ELF_SEC_DATA: i32 = 3;
export const ELF_SEC_BSS: i32 = 4;
export const ELF_SEC_SYMTAB: i32 = 5;
export const ELF_SEC_STRTAB: i32 = 6;
export const ELF_SEC_RELA_TEXT: i32 = 7;
export const ELF_SEC_RELA_DATA: i32 = 8;
export const ELF_SEC_GNU_STACK: i32 = 9;
export const ELF_SEC_SHSTRTAB: i32 = 10;
export const ELF_SEC_STACKMAP: i32 = 11;
const ELF_SEC_COUNT: i32 = 11;

export const STACKMAP_ENTRY_SIZE: i32 = 24;

export const STB_LOCAL: i32 = 0;
export const STB_GLOBAL: i32 = 1;
export const STB_WEAK: i32 = 2;

export const STV_DEFAULT: i32 = 0;
export const STV_HIDDEN: i32 = 2;

export const STT_NOTYPE: i32 = 0;
export const STT_OBJECT: i32 = 1;
export const STT_FUNC: i32 = 2;
export const STT_SECTION: i32 = 3;

export const SHN_UNDEF: i32 = 0;
export const SHN_ABS: i32 = 0xfff1;

function writeU16(b: ByteBuffer, v: i32): void {
  b.writeByte(v & 0xff);
  b.writeByte((v >> 8) & 0xff);
}

function writeU32(b: ByteBuffer, v: i32): void {
  b.writeU32(v);
}

function writeU64(b: ByteBuffer, v: i64): void {
  b.writeU32((v & (0xffffffff as i64)) as i32);
  b.writeU32(((v >> (32 as i64)) & (0xffffffff as i64)) as i32);
}

function padTo(b: ByteBuffer, align: isize): void {
  if (align <= 1) return;
  let mask = align - 1;
  while ((b.len & mask) != 0) {
    b.writeByte(0);
  }
}

export function alignUpI64(v: i64, a: i64): i64 {
  let rem = v & (a - (1 as i64));
  if (rem == (0 as i64)) return v;
  return v + (a - rem);
}

function writeElfIdent(b: ByteBuffer): void {
  b.writeByte(0x7f);
  b.writeByte(69); // 'E'
  b.writeByte(76); // 'L'
  b.writeByte(70); // 'F'
  b.writeByte(2);  // ELFCLASS64
  b.writeByte(1);  // ELFDATA2LSB
  b.writeByte(1);  // EV_CURRENT
  b.writeByte(0);  // ELFOSABI_SYSV
  for (let i = 0; i < 8; i += 1) b.writeByte(0);
}

function writePhdr(
  b: ByteBuffer,
  pType: i32,
  pFlags: i32,
  pOffset: i64,
  pVaddr: i64,
  pPaddr: i64,
  pFilesz: i64,
  pMemsz: i64,
  pAlign: i64
): void {
  writeU32(b, pType);
  writeU32(b, pFlags);
  writeU64(b, pOffset);
  writeU64(b, pVaddr);
  writeU64(b, pPaddr);
  writeU64(b, pFilesz);
  writeU64(b, pMemsz);
  writeU64(b, pAlign);
}

function writeShdr(
  b: ByteBuffer,
  shName: i32,
  shType: i32,
  shFlags: i64,
  shAddr: i64,
  shOffset: i64,
  shSize: i64,
  shLink: i32,
  shInfo: i32,
  shAddralign: i64,
  shEntsize: i64
): void {
  writeU32(b, shName);
  writeU32(b, shType);
  writeU64(b, shFlags);
  writeU64(b, shAddr);
  writeU64(b, shOffset);
  writeU64(b, shSize);
  writeU32(b, shLink);
  writeU32(b, shInfo);
  writeU64(b, shAddralign);
  writeU64(b, shEntsize);
}

function writeSym64(
  b: ByteBuffer,
  stName: i32,
  stBind: i32,
  stType: i32,
  stOther: i32,
  stShndx: i32,
  stValue: i64,
  stSize: i64
): void {
  writeU32(b, stName);
  b.writeByte(((stBind & 0x0f) << 4) | (stType & 0x0f));
  b.writeByte(stOther & 0xff);
  writeU16(b, stShndx);
  writeU64(b, stValue);
  writeU64(b, stSize);
}

function writeRela64(b: ByteBuffer, rOff: i64, symIdx: i32, rType: i32, rAddend: i64): void {
  writeU64(b, rOff);
  let info = ((symIdx as i64) << (32 as i64)) | ((rType as i64) & (0xffffffff as i64));
  writeU64(b, info);
  writeU64(b, rAddend);
}

function growI32E(oldPtr: i32*, oldCnt: i32, newCap: i32): i32* {
  unsafe { let np = alloc((newCap as usize) * 4) as i32*;
  if (oldCnt > 0 && (oldPtr as usize) != 0) copyBytes(np as usize, oldPtr as usize, (oldCnt as usize) * 4);
  return np; }
}

function growI64E(oldPtr: i64*, oldCnt: i32, newCap: i32): i64* {
  unsafe { let np = alloc((newCap as usize) * 8) as i64*;
  if (oldCnt > 0 && (oldPtr as usize) != 0) copyBytes(np as usize, oldPtr as usize, (oldCnt as usize) * 8);
  return np; }
}

function growU8E(oldPtr: u8*, oldCnt: i32, newCap: i32): u8* {
  unsafe { let np = alloc(newCap as usize) as u8*;
  if (oldCnt > 0 && (oldPtr as usize) != 0) copyBytes(np as usize, oldPtr as usize, oldCnt as usize);
  return np; }
}

// ─── Standalone ET_EXEC Layout ───────────────────────────────────────────────
// Layout:
//   File 0x0000: ELF64 header (64B) + 3 Phdrs (3 * 56 = 168B)
//   File 0x1000: .text (RX) followed by 16-byte-aligned .rodata (RX)
//   File dataOff (page-aligned): .data (RW, filesz = dataLen), then .bss (RW, memsz = dataLen + bssSize)
export class Elf64ExeLayout {
  textOff: i64;
  textVaddr: i64;
  rodataOff: i64;
  rodataVaddr: i64;
  rxFileSize: i64;
  dataOff: i64;
  dataVaddr: i64;
  bssVaddr: i64;
  rwFileSize: i64;
  rwMemSize: i64;

  constructor(textLen: i64, rodataLen: i64, dataLen: i64, bssSize: i64) {
    this.textOff = ELF64_PAGE_SIZE;
    this.textVaddr = ELF64_BASE_VADDR + this.textOff;
    this.rodataOff = alignUpI64(this.textOff + textLen, 16 as i64);
    this.rodataVaddr = ELF64_BASE_VADDR + this.rodataOff;
    this.rxFileSize = this.rodataOff + rodataLen;

    this.dataOff = alignUpI64(this.rxFileSize, ELF64_PAGE_SIZE);
    this.dataVaddr = ELF64_BASE_VADDR + this.dataOff;
    let bssStart = alignUpI64(dataLen, 16 as i64);
    this.bssVaddr = this.dataVaddr + bssStart;
    this.rwFileSize = dataLen;
    this.rwMemSize = bssStart + bssSize;
  }
}

export function buildElf64Exe(
  text: ByteBuffer,
  rodata: ByteBuffer,
  data: ByteBuffer,
  bssSize: i64,
  entryOffInText: i64
): ByteBuffer {
  let layout = new Elf64ExeLayout(text.len as i64, rodata.len as i64, data.len as i64, bssSize);
  let totalCap = (layout.dataOff + layout.rwFileSize + (64 as i64)) as isize;
  let out = new ByteBuffer(totalCap);

  // ELF64 Header (64 bytes)
  writeElfIdent(out);
  writeU16(out, ET_EXEC);
  writeU16(out, EM_X86_64);
  writeU32(out, EV_CURRENT);
  writeU64(out, layout.textVaddr + entryOffInText); // e_entry
  writeU64(out, 64 as i64);                         // e_phoff
  writeU64(out, 0 as i64);                          // e_shoff
  writeU32(out, 0);                                 // e_flags
  writeU16(out, 64);                                // e_ehsize
  writeU16(out, 56);                                // e_phentsize
  writeU16(out, 3);                                 // e_phnum
  writeU16(out, 64);                                // e_shentsize
  writeU16(out, 0);                                 // e_shnum
  writeU16(out, 0);                                 // e_shstrndx

  // Phdr 0: PT_LOAD RX (headers + .text + .rodata)
  writePhdr(
    out,
    PT_LOAD,
    PF_R | PF_X,
    0 as i64,
    ELF64_BASE_VADDR,
    ELF64_BASE_VADDR,
    layout.rxFileSize,
    layout.rxFileSize,
    ELF64_PAGE_SIZE
  );

  // Phdr 1: PT_LOAD RW (.data + .bss)
  writePhdr(
    out,
    PT_LOAD,
    PF_R | PF_W,
    layout.dataOff,
    layout.dataVaddr,
    layout.dataVaddr,
    layout.rwFileSize,
    layout.rwMemSize,
    ELF64_PAGE_SIZE
  );

  // Phdr 2: PT_GNU_STACK (non-executable stack)
  writePhdr(out, PT_GNU_STACK, PF_R | PF_W, 0 as i64, 0 as i64, 0 as i64, 0 as i64, 0 as i64, 16 as i64);

  // Pad to .text offset (0x1000)
  while ((out.len as i64) < layout.textOff) out.writeByte(0);
  if (text.len > 0) out.writeBytes(text.data, text.len);

  // Pad to .rodata offset
  while ((out.len as i64) < layout.rodataOff) out.writeByte(0);
  if (rodata.len > 0) out.writeBytes(rodata.data, rodata.len);

  // Pad to .data offset
  while ((out.len as i64) < layout.dataOff) out.writeByte(0);
  if (data.len > 0) out.writeBytes(data.data, data.len);

  return out;
}

// ─── Native GC StackMap Builder (24 bytes per safepoint entry) ───────────────
// Entry layout (little-endian):
//   [0..7]   u64 pcOffset (offset from .text base of safepoint return address)
//   [8..11]  u32 frameSize
//   [12..15] u32 calleeSavedRegMask
//   [16..23] u64 stackSlotBitmap (bit i = 1 if frame slot i holds live MIR_TY_GCREF)
export class StackMapBuilder {
  buf: ByteBuffer;
  count: i32;

  constructor() {
    this.buf = new ByteBuffer(256);
    this.count = 0;
  }

  addEntry(pcOffset: i64, frameSize: i32, calleeSavedRegMask: i32, stackSlotBitmap: u64): void {
    writeU64(this.buf, pcOffset);
    writeU32(this.buf, frameSize);
    writeU32(this.buf, calleeSavedRegMask);
    writeU64(this.buf, stackSlotBitmap as i64);
    this.count += 1;
  }

  toBytes(): ByteBuffer {
    return this.buf;
  }
}

export function buildElf64ExeWithStackMap(
  text: ByteBuffer,
  rodata: ByteBuffer,
  data: ByteBuffer,
  bssSize: i64,
  entryOffInText: i64,
  stackmap: ByteBuffer,
  stackmapCount: i32
): ByteBuffer {
  if (stackmap.len <= 0) {
    return buildElf64Exe(text, rodata, data, bssSize, entryOffInText);
  }
  let layout = new Elf64ExeLayout(text.len as i64, rodata.len as i64, data.len as i64, bssSize);
  let smLen = stackmap.len as i64;
  let smOff = alignUpI64(layout.dataOff + layout.rwFileSize, ELF64_PAGE_SIZE);
  let smVaddr = alignUpI64(layout.dataVaddr + layout.rwMemSize, ELF64_PAGE_SIZE);

  // Build .shstrtab
  let shstr = new ByteBuffer(128);
  shstr.writeByte(0);
  let snText = shstr.len as i32; shstr.writeString(".text" as u8*); shstr.writeByte(0);
  let snRodata = shstr.len as i32; shstr.writeString(".rodata" as u8*); shstr.writeByte(0);
  let snStackmap = shstr.len as i32; shstr.writeString(".ms_stackmap" as u8*); shstr.writeByte(0);
  let snData = shstr.len as i32; shstr.writeString(".data" as u8*); shstr.writeByte(0);
  let snBss = shstr.len as i32; shstr.writeString(".bss" as u8*); shstr.writeByte(0);
  let snSym = shstr.len as i32; shstr.writeString(".symtab" as u8*); shstr.writeByte(0);
  let snStr = shstr.len as i32; shstr.writeString(".strtab" as u8*); shstr.writeByte(0);
  let snShstr = shstr.len as i32; shstr.writeString(".shstrtab" as u8*); shstr.writeByte(0);

  // Build .strtab & .symtab (STN_UNDEF, __ms_stackmap_start, __ms_stackmap_count)
  let strtab = new ByteBuffer(128);
  strtab.writeByte(0);
  let nmStart = strtab.len as i32; strtab.writeString("__ms_stackmap_start" as u8*); strtab.writeByte(0);
  let nmCount = strtab.len as i32; strtab.writeString("__ms_stackmap_count" as u8*); strtab.writeByte(0);

  let symtab = new ByteBuffer(128);
  writeSym64(symtab, 0, 0, 0, 0, SHN_UNDEF, 0 as i64, 0 as i64);
  writeSym64(symtab, nmStart, STB_GLOBAL, STT_OBJECT, 0, 3, smVaddr, smLen);
  writeSym64(symtab, nmCount, STB_GLOBAL, STT_OBJECT, 0, SHN_ABS, stackmapCount as i64, 0 as i64);

  let totalCap = (smOff + smLen + (symtab.len as i64) + (strtab.len as i64) + (shstr.len as i64) + (1024 as i64)) as isize;
  let out = new ByteBuffer(totalCap);

  // Reserve ELF64 header (64 bytes)
  for (let i = 0; i < 64; i += 1) out.writeByte(0);

  // Phdr 0: PT_LOAD RX (headers + .text + .rodata)
  writePhdr(out, PT_LOAD, PF_R | PF_X, 0 as i64, ELF64_BASE_VADDR, ELF64_BASE_VADDR, layout.rxFileSize, layout.rxFileSize, ELF64_PAGE_SIZE);
  // Phdr 1: PT_LOAD RW (.data + .bss)
  writePhdr(out, PT_LOAD, PF_R | PF_W, layout.dataOff, layout.dataVaddr, layout.dataVaddr, layout.rwFileSize, layout.rwMemSize, ELF64_PAGE_SIZE);
  // Phdr 2: PT_LOAD R (.ms_stackmap, page-aligned past .bss)
  writePhdr(out, PT_LOAD, PF_R, smOff, smVaddr, smVaddr, smLen, smLen, ELF64_PAGE_SIZE);
  // Phdr 3: PT_GNU_STACK
  writePhdr(out, PT_GNU_STACK, PF_R | PF_W, 0 as i64, 0 as i64, 0 as i64, 0 as i64, 0 as i64, 16 as i64);

  while ((out.len as i64) < layout.textOff) out.writeByte(0);
  if (text.len > 0) out.writeBytes(text.data, text.len);
  while ((out.len as i64) < layout.rodataOff) out.writeByte(0);
  if (rodata.len > 0) out.writeBytes(rodata.data, rodata.len);
  while ((out.len as i64) < layout.dataOff) out.writeByte(0);
  if (data.len > 0) out.writeBytes(data.data, data.len);
  while ((out.len as i64) < smOff) out.writeByte(0);
  out.writeBytes(stackmap.data, stackmap.len);

  padTo(out, 8);
  let symOff = out.len as i64;
  out.writeBytes(symtab.data, symtab.len);
  let strOff = out.len as i64;
  out.writeBytes(strtab.data, strtab.len);
  let shstrOff = out.len as i64;
  out.writeBytes(shstr.data, shstr.len);
  padTo(out, 8);
  let shoff = out.len as i64;

  // 9 section headers: NULL, .text, .rodata, .ms_stackmap, .data, .bss, .symtab, .strtab, .shstrtab
  writeShdr(out, 0, SHT_NULL, 0 as i64, 0 as i64, 0 as i64, 0 as i64, 0, 0, 0 as i64, 0 as i64);
  writeShdr(out, snText, SHT_PROGBITS, SHF_ALLOC | SHF_EXECINSTR, layout.textVaddr, layout.textOff, text.len as i64, 0, 0, 16 as i64, 0 as i64);
  writeShdr(out, snRodata, SHT_PROGBITS, SHF_ALLOC, layout.rodataVaddr, layout.rodataOff, rodata.len as i64, 0, 0, 16 as i64, 0 as i64);
  writeShdr(out, snStackmap, SHT_PROGBITS, SHF_ALLOC, smVaddr, smOff, smLen, 0, 0, 8 as i64, STACKMAP_ENTRY_SIZE as i64);
  writeShdr(out, snData, SHT_PROGBITS, SHF_ALLOC | SHF_WRITE, layout.dataVaddr, layout.dataOff, data.len as i64, 0, 0, 16 as i64, 0 as i64);
  writeShdr(out, snBss, SHT_NOBITS, SHF_ALLOC | SHF_WRITE, layout.bssVaddr, alignUpI64(layout.dataOff + (data.len as i64), 16 as i64), bssSize, 0, 0, 16 as i64, 0 as i64);
  writeShdr(out, snSym, SHT_SYMTAB, 0 as i64, 0 as i64, symOff, symtab.len as i64, 7, 1, 8 as i64, 24 as i64);
  writeShdr(out, snStr, SHT_STRTAB, 0 as i64, 0 as i64, strOff, strtab.len as i64, 0, 0, 1 as i64, 0 as i64);
  writeShdr(out, snShstr, SHT_STRTAB, 0 as i64, 0 as i64, shstrOff, shstr.len as i64, 0, 0, 1 as i64, 0 as i64);

  // Patch ELF64 Header at offset 0
  let hdr = new ByteBuffer(64);
  writeElfIdent(hdr);
  writeU16(hdr, ET_EXEC);
  writeU16(hdr, EM_X86_64);
  writeU32(hdr, EV_CURRENT);
  writeU64(hdr, layout.textVaddr + entryOffInText);
  writeU64(hdr, 64 as i64);
  writeU64(hdr, shoff);
  writeU32(hdr, 0);
  writeU16(hdr, 64);
  writeU16(hdr, 56);
  writeU16(hdr, 4);  // e_phnum (RX, RW, R .ms_stackmap, GNU_STACK)
  writeU16(hdr, 64);
  writeU16(hdr, 9);  // e_shnum
  writeU16(hdr, 8);  // e_shstrndx
  copyBytes(out.data as usize, hdr.data as usize, 64);
  return out;
}

// ─── Relocatable ET_REL Object Builder ───────────────────────────────────────
// Automatically places STB_LOCAL symbols before STB_GLOBAL symbols and remaps
// relocation symbol indices to match ELF64 requirements.
export class Elf64ObjBuilder {
  strtab: ByteBuffer;

  symName: i32*;
  symBind: u8*;
  symType: u8*;
  symOther: u8*;
  symShndx: i32*;
  symValue: i64*;
  symSize: i64*;
  symCount: i32;
  symCap: i32;

  // Custom sections (appended after standard sections)
  csecNamePtr: usize*;
  csecNameLen: i32*;
  csecFlags: i64*;
  csecAlign: i64*;
  csecDataPtr: usize*;
  csecDataLen: i32*;
  csecCount: i32;
  csecCap: i32;

  // .rela.text
  rtOff: i64*;
  rtSym: i32*;
  rtType: i32*;
  rtAddend: i64*;
  rtCount: i32;
  rtCap: i32;

  // .rela.data
  rdOff: i64*;
  rdSym: i32*;
  rdType: i32*;
  rdAddend: i64*;
  rdCount: i32;
  rdCap: i32;

  constructor() {
    this.strtab = new ByteBuffer(1024);
    this.strtab.writeByte(0); // index 0 = empty string

    this.symCap = 64;
    this.symCount = 0;
    unsafe { this.symName = alloc(64 * 4) as i32*;
    this.symBind = alloc(64) as u8*;
    this.symType = alloc(64) as u8*;
    this.symOther = alloc(64) as u8*;
    this.symShndx = alloc(64 * 4) as i32*;
    this.symValue = alloc(64 * 8) as i64*;
    this.symSize = alloc(64 * 8) as i64*; }

    this.csecCap = 8;
    this.csecCount = 0;
    unsafe { this.csecNamePtr = alloc(8 * sizeof(usize)) as usize*;
    this.csecNameLen = alloc(8 * 4) as i32*;
    this.csecFlags = alloc(8 * 8) as i64*;
    this.csecAlign = alloc(8 * 8) as i64*;
    this.csecDataPtr = alloc(8 * sizeof(usize)) as usize*;
    this.csecDataLen = alloc(8 * 4) as i32*; }

    this.rtCap = 64;
    this.rtCount = 0;
    unsafe { this.rtOff = alloc(64 * 8) as i64*;
    this.rtSym = alloc(64 * 4) as i32*;
    this.rtType = alloc(64 * 4) as i32*;
    this.rtAddend = alloc(64 * 8) as i64*; }

    this.rdCap = 32;
    this.rdCount = 0;
    unsafe { this.rdOff = alloc(32 * 8) as i64*;
    this.rdSym = alloc(32 * 4) as i32*;
    this.rdType = alloc(32 * 4) as i32*;
    this.rdAddend = alloc(32 * 8) as i64*; }
  }

  addStr(ptr: usize, len: i32): i32 {
    if (len <= 0 || ptr == 0) return 0;
    let off = this.strtab.len as i32;
    unsafe { this.strtab.writeBytes(ptr as u8*, len as isize); }
    this.strtab.writeByte(0);
    return off;
  }

  addCStr(s: u8*): i32 {
    if ((s as usize) == 0) return 0;
    let off = this.strtab.len as i32;
    this.strtab.writeString(s);
    this.strtab.writeByte(0);
    return off;
  }

  addSym(nameOff: i32, bind: i32, ty: i32, shndx: i32, value: i64, size: i64): i32 {
    let id = this.symCount;
    if (id + 1 > this.symCap) {
      let nc = this.symCap * 2;
      this.symName = growI32E(this.symName, this.symCount, nc);
      this.symBind = growU8E(this.symBind, this.symCount, nc);
      this.symType = growU8E(this.symType, this.symCount, nc);
      this.symOther = growU8E(this.symOther, this.symCount, nc);
      this.symShndx = growI32E(this.symShndx, this.symCount, nc);
      this.symValue = growI64E(this.symValue, this.symCount, nc);
      this.symSize = growI64E(this.symSize, this.symCount, nc);
      this.symCap = nc;
    }
    unsafe { this.symName[id] = nameOff;
    this.symBind[id] = bind as u8;
    this.symType[id] = ty as u8;
    this.symOther[id] = 0u8;
    this.symShndx[id] = shndx;
    this.symValue[id] = value;
    this.symSize[id] = size; }
    this.symCount = id + 1;
    return id;
  }

  setSymOther(id: i32, other: i32): void {
    if (id < 0 || id >= this.symCount) return;
    unsafe { this.symOther[id] = other as u8; }
  }

  addCustomSection(namePtr: usize, nameLen: i32, flags: i64, align: i64, dataPtr: usize, dataLen: i32, hasStackMap: bool): i32 {
    let id = this.csecCount;
    if (id + 1 > this.csecCap) {
      let nc = this.csecCap * 2;
      unsafe {
      let np = alloc((nc as usize) * sizeof(usize)) as usize*;
      let nl = alloc((nc as usize) * 4) as i32*;
      let fl = alloc((nc as usize) * 8) as i64*;
      let al = alloc((nc as usize) * 8) as i64*;
      let dp = alloc((nc as usize) * sizeof(usize)) as usize*;
      let dl = alloc((nc as usize) * 4) as i32*;
        if (this.csecCount > 0) {
          copyBytes(np as usize, this.csecNamePtr as usize, (this.csecCount as usize) * sizeof(usize));
          copyBytes(nl as usize, this.csecNameLen as usize, (this.csecCount as usize) * 4);
          copyBytes(fl as usize, this.csecFlags as usize, (this.csecCount as usize) * 8);
          copyBytes(al as usize, this.csecAlign as usize, (this.csecCount as usize) * 8);
          copyBytes(dp as usize, this.csecDataPtr as usize, (this.csecCount as usize) * sizeof(usize));
          copyBytes(dl as usize, this.csecDataLen as usize, (this.csecCount as usize) * 4);
        }
      this.csecNamePtr = np;
      this.csecNameLen = nl;
      this.csecFlags = fl;
      this.csecAlign = al;
      this.csecDataPtr = dp;
      this.csecDataLen = dl;
      }
      this.csecCap = nc;
    }
    unsafe {
      this.csecNamePtr[id] = namePtr;
      this.csecNameLen[id] = nameLen;
      this.csecFlags[id] = flags;
      this.csecAlign[id] = align if align > 0 as i64 else 1 as i64;
      this.csecDataPtr[id] = dataPtr;
      this.csecDataLen[id] = dataLen;
    }
    this.csecCount = id + 1;
    let baseSec = (ELF_SEC_COUNT + 1) if hasStackMap else ELF_SEC_COUNT;
    return baseSec + id;
  }

  setSymDef(symId: i32, shndx: i32, value: i64, size: i64): void {
    if (symId < 0 || symId >= this.symCount) return;
    unsafe { this.symShndx[symId] = shndx;
    this.symValue[symId] = value;
    this.symSize[symId] = size; }
  }

  addTextReloc(off: i64, symId: i32, relType: i32, addend: i64): void {
    let i = this.rtCount;
    if (i + 1 > this.rtCap) {
      let nc = this.rtCap * 2;
      this.rtOff = growI64E(this.rtOff, this.rtCount, nc);
      this.rtSym = growI32E(this.rtSym, this.rtCount, nc);
      this.rtType = growI32E(this.rtType, this.rtCount, nc);
      this.rtAddend = growI64E(this.rtAddend, this.rtCount, nc);
      this.rtCap = nc;
    }
    unsafe { this.rtOff[i] = off;
    this.rtSym[i] = symId;
    this.rtType[i] = relType;
    this.rtAddend[i] = addend; }
    this.rtCount = i + 1;
  }

  addDataReloc(off: i64, symId: i32, relType: i32, addend: i64): void {
    let i = this.rdCount;
    if (i + 1 > this.rdCap) {
      let nc = this.rdCap * 2;
      this.rdOff = growI64E(this.rdOff, this.rdCount, nc);
      this.rdSym = growI32E(this.rdSym, this.rdCount, nc);
      this.rdType = growI32E(this.rdType, this.rdCount, nc);
      this.rdAddend = growI64E(this.rdAddend, this.rdCount, nc);
      this.rdCap = nc;
    }
    unsafe { this.rdOff[i] = off;
    this.rdSym[i] = symId;
    this.rdType[i] = relType;
    this.rdAddend[i] = addend; }
    this.rdCount = i + 1;
  }

  build(text: ByteBuffer, rodata: ByteBuffer, data: ByteBuffer, bssSize: i64): ByteBuffer {
    return this.buildCore(text, rodata, data, bssSize, 0 as u8*, 0, 0);
  }

  buildWithStackMap(
    text: ByteBuffer,
    rodata: ByteBuffer,
    data: ByteBuffer,
    bssSize: i64,
    stackmap: ByteBuffer,
    stackmapCount: i32
  ): ByteBuffer {
    if (stackmap.len <= 0) {
      return this.buildCore(text, rodata, data, bssSize, 0 as u8*, 0, 0);
    }
    return this.buildCore(text, rodata, data, bssSize, stackmap.data, stackmap.len as i32, stackmapCount);
  }

  private buildCore(
    text: ByteBuffer,
    rodata: ByteBuffer,
    data: ByteBuffer,
    bssSize: i64,
    smData: u8*,
    smLen: i32,
    smCount: i32
  ): ByteBuffer {
    let hasStackMap = smLen > 0;
    if (hasStackMap) {
      let nmSmStart = this.addCStr("__ms_stackmap_start" as u8*);
      let nmSmCount = this.addCStr("__ms_stackmap_count" as u8*);
      this.addSym(nmSmStart, STB_GLOBAL, STT_OBJECT, ELF_SEC_STACKMAP, 0 as i64, smLen as i64);
      this.addSym(nmSmCount, STB_GLOBAL, STT_OBJECT, SHN_ABS, smCount as i64, 0 as i64);
    }
    // 1. Build .shstrtab
    let shstr = new ByteBuffer(256);
    shstr.writeByte(0); // 0 = ""
    let shNameText = shstr.len as i32; shstr.writeString(".text" as u8*); shstr.writeByte(0);
    let shNameRodata = shstr.len as i32; shstr.writeString(".rodata" as u8*); shstr.writeByte(0);
    let shNameData = shstr.len as i32; shstr.writeString(".data" as u8*); shstr.writeByte(0);
    let shNameBss = shstr.len as i32; shstr.writeString(".bss" as u8*); shstr.writeByte(0);
    let shNameSymtab = shstr.len as i32; shstr.writeString(".symtab" as u8*); shstr.writeByte(0);
    let shNameStrtab = shstr.len as i32; shstr.writeString(".strtab" as u8*); shstr.writeByte(0);
    let shNameRelaText = shstr.len as i32; shstr.writeString(".rela.text" as u8*); shstr.writeByte(0);
    let shNameRelaData = shstr.len as i32; shstr.writeString(".rela.data" as u8*); shstr.writeByte(0);
    let shNameGnuStack = shstr.len as i32; shstr.writeString(".note.GNU-stack" as u8*); shstr.writeByte(0);
    let shNameShstrtab = shstr.len as i32; shstr.writeString(".shstrtab" as u8*); shstr.writeByte(0);
    let shNameStackmap = 0;
    if (hasStackMap) {
      shNameStackmap = shstr.len as i32; shstr.writeString(".ms_stackmap" as u8*); shstr.writeByte(0);
    }
    unsafe { let csecNameOffs = alloc(((this.csecCount + 1) as usize) * 4) as i32*;
    for (let ci = 0; ci < this.csecCount; ci += 1) {
        csecNameOffs[ci] = shstr.len as i32;
        shstr.writeBytes(this.csecNamePtr[ci] as u8*, this.csecNameLen[ci] as isize);
        shstr.writeByte(0);
    }

    // 2. Build sorted .symtab (STN_UNDEF, locals, globals) and remap table
    let remap = alloc(((this.symCount + 1) as usize) * 4) as i32*;
    for (let i = 0; i <= this.symCount; i += 1) remap[i] = 0;

    let symtabBuf = new ByteBuffer(((this.symCount + 1) * 24) as isize);
    writeSym64(symtabBuf, 0, 0, 0, 0, SHN_UNDEF, 0 as i64, 0 as i64); // STN_UNDEF = 0
    let outIdx = 1;
    for (let i = 0; i < this.symCount; i += 1) {
      if ((this.symBind[i] as i32) == STB_LOCAL) {
        remap[i] = outIdx;
        writeSym64(
          symtabBuf,
          this.symName[i],
          STB_LOCAL,
          this.symType[i] as i32,
          this.symOther[i] as i32,
          this.symShndx[i],
          this.symValue[i],
          this.symSize[i]
        );
        outIdx += 1;
      }
    }
    let firstGlobalIdx = outIdx;
    for (let i = 0; i < this.symCount; i += 1) {
      if ((this.symBind[i] as i32) != STB_LOCAL) {
        remap[i] = outIdx;
        writeSym64(
          symtabBuf,
          this.symName[i],
          this.symBind[i] as i32,
          this.symType[i] as i32,
          this.symOther[i] as i32,
          this.symShndx[i],
          this.symValue[i],
          this.symSize[i]
        );
        outIdx += 1;
      }
    }

    // 3. Build .rela.text and .rela.data with remapped symbol indices
    let relaTextBuf = new ByteBuffer((this.rtCount * 24 + 24) as isize);
    for (let i = 0; i < this.rtCount; i += 1) {
      writeRela64(relaTextBuf, this.rtOff[i], remap[this.rtSym[i]], this.rtType[i], this.rtAddend[i]);
    }
    let relaDataBuf = new ByteBuffer((this.rdCount * 24 + 24) as isize);
    for (let i = 0; i < this.rdCount; i += 1) {
      writeRela64(relaDataBuf, this.rdOff[i], remap[this.rdSym[i]], this.rdType[i], this.rdAddend[i]);
    }

    // 4. Assemble file sections
    let out = new ByteBuffer(text.len + rodata.len + data.len + symtabBuf.len + this.strtab.len + relaTextBuf.len + relaDataBuf.len + shstr.len + 1024);

    // Reserve ELF64 header (64 bytes)
    for (let i = 0; i < 64; i += 1) out.writeByte(0);

    // .text (align 16)
    padTo(out, 16);
    let textOff = out.len as i64;
    if (text.len > 0) out.writeBytes(text.data, text.len);

    // .rodata (align 16)
    padTo(out, 16);
    let rodataOff = out.len as i64;
    if (rodata.len > 0) out.writeBytes(rodata.data, rodata.len);

    // .data (align 16)
    padTo(out, 16);
    let dataOff = out.len as i64;
    if (data.len > 0) out.writeBytes(data.data, data.len);

    // .bss (NOBITS, align 16)
    let bssOff = out.len as i64;

    // .symtab (align 8)
    padTo(out, 8);
    let symtabOff = out.len as i64;
    out.writeBytes(symtabBuf.data, symtabBuf.len);

    // .strtab
    let strtabOff = out.len as i64;
    out.writeBytes(this.strtab.data, this.strtab.len);

    // .rela.text (align 8)
    padTo(out, 8);
    let relaTextOff = out.len as i64;
    if (relaTextBuf.len > 0) out.writeBytes(relaTextBuf.data, relaTextBuf.len);

    // .rela.data (align 8)
    padTo(out, 8);
    let relaDataOff = out.len as i64;
    if (relaDataBuf.len > 0) out.writeBytes(relaDataBuf.data, relaDataBuf.len);

    // .note.GNU-stack (size 0)
    let gnuStackOff = out.len as i64;

    // .shstrtab
    let shstrOff = out.len as i64;
    out.writeBytes(shstr.data, shstr.len);

    // .ms_stackmap (align 8, optional)
    let stackmapOff = 0 as i64;
    if (hasStackMap) {
      padTo(out, 8);
      stackmapOff = out.len as i64;
      out.writeBytes(smData, smLen as isize);
    }

    // Custom sections
    let csecOffs = alloc(((this.csecCount + 1) as usize) * 8) as i64*;
    for (let ci = 0; ci < this.csecCount; ci += 1) {
      let al = this.csecAlign[ci] as i32;
      if (al > 1) padTo(out, al);
      csecOffs[ci] = out.len as i64;
      let dl = this.csecDataLen[ci];
      if (dl > 0 && this.csecDataPtr[ci] != 0) {
        out.writeBytes(this.csecDataPtr[ci] as u8*, dl as isize);
      }
    }

    // Section headers (align 8)
    padTo(out, 8);
    let shoff = out.len as i64;

    // [0] NULL
    writeShdr(out, 0, SHT_NULL, 0 as i64, 0 as i64, 0 as i64, 0 as i64, 0, 0, 0 as i64, 0 as i64);
    // [1] .text
    writeShdr(out, shNameText, SHT_PROGBITS, SHF_ALLOC | SHF_EXECINSTR, 0 as i64, textOff, text.len as i64, 0, 0, 16 as i64, 0 as i64);
    // [2] .rodata
    writeShdr(out, shNameRodata, SHT_PROGBITS, SHF_ALLOC, 0 as i64, rodataOff, rodata.len as i64, 0, 0, 16 as i64, 0 as i64);
    // [3] .data
    writeShdr(out, shNameData, SHT_PROGBITS, SHF_ALLOC | SHF_WRITE, 0 as i64, dataOff, data.len as i64, 0, 0, 16 as i64, 0 as i64);
    // [4] .bss
    writeShdr(out, shNameBss, SHT_NOBITS, SHF_ALLOC | SHF_WRITE, 0 as i64, bssOff, bssSize, 0, 0, 16 as i64, 0 as i64);
    // [5] .symtab
    writeShdr(out, shNameSymtab, SHT_SYMTAB, 0 as i64, 0 as i64, symtabOff, symtabBuf.len as i64, ELF_SEC_STRTAB, firstGlobalIdx, 8 as i64, 24 as i64);
    // [6] .strtab
    writeShdr(out, shNameStrtab, SHT_STRTAB, 0 as i64, 0 as i64, strtabOff, this.strtab.len as i64, 0, 0, 1 as i64, 0 as i64);
    // [7] .rela.text
    writeShdr(out, shNameRelaText, SHT_RELA, 0 as i64, 0 as i64, relaTextOff, relaTextBuf.len as i64, ELF_SEC_SYMTAB, ELF_SEC_TEXT, 8 as i64, 24 as i64);
    // [8] .rela.data
    writeShdr(out, shNameRelaData, SHT_RELA, 0 as i64, 0 as i64, relaDataOff, relaDataBuf.len as i64, ELF_SEC_SYMTAB, ELF_SEC_DATA, 8 as i64, 24 as i64);
    // [9] .note.GNU-stack
    writeShdr(out, shNameGnuStack, SHT_PROGBITS, 0 as i64, 0 as i64, gnuStackOff, 0 as i64, 0, 0, 1 as i64, 0 as i64);
    // [10] .shstrtab
    writeShdr(out, shNameShstrtab, SHT_STRTAB, 0 as i64, 0 as i64, shstrOff, shstr.len as i64, 0, 0, 1 as i64, 0 as i64);
    if (hasStackMap) {
      // [11] .ms_stackmap
      writeShdr(out, shNameStackmap, SHT_PROGBITS, SHF_ALLOC, 0 as i64, stackmapOff, smLen as i64, 0, 0, 8 as i64, STACKMAP_ENTRY_SIZE as i64);
    }
    for (let ci = 0; ci < this.csecCount; ci += 1) {
      writeShdr(out, csecNameOffs[ci], SHT_PROGBITS, this.csecFlags[ci], 0 as i64, csecOffs[ci], this.csecDataLen[ci] as i64, 0, 0, this.csecAlign[ci], 0 as i64);
    }

    // 5. Patch ELF64 header at offset 0
    let secCount = ((ELF_SEC_COUNT + 1) if hasStackMap else ELF_SEC_COUNT) + this.csecCount;
    let hdr = new ByteBuffer(64);
    writeElfIdent(hdr);
    writeU16(hdr, ET_REL);
    writeU16(hdr, EM_X86_64);
    writeU32(hdr, EV_CURRENT);
    writeU64(hdr, 0 as i64);            // e_entry
    writeU64(hdr, 0 as i64);            // e_phoff
    writeU64(hdr, shoff);               // e_shoff
    writeU32(hdr, 0);                   // e_flags
    writeU16(hdr, 64);                  // e_ehsize
    writeU16(hdr, 0);                   // e_phentsize
    writeU16(hdr, 0);                   // e_phnum
    writeU16(hdr, 64);                  // e_shentsize
    writeU16(hdr, secCount);            // e_shnum
    writeU16(hdr, ELF_SEC_SHSTRTAB);    // e_shstrndx
    copyBytes(out.data as usize, hdr.data as usize, 64);

    return out; }
  }
}
