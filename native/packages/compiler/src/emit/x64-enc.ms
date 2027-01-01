// SPDX-License-Identifier: AGPL-3.0-or-later
// System V AMD64 (x86-64) machine-code encoder backed by `ByteBuffer`.
// Stage-0 compatible (zero generics, zero closures, explicit imports).
// Supports GPR ALU, moves, SIB/RIP-relative addressing, branches, calls,
// SSE2 scalar float ops, conversions, bitcasts, labels, rel32 fixups, and
// ELF64 relocation recording (R_X86_64_64, R_X86_64_PC32, R_X86_64_PLT32).
import { alloc } from "@modelscript/std/mem/arena";
import { copyBytes } from "@modelscript/std/mem/bytes";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";

// ─── GPR Encodings (0..15) ───────────────────────────────────────────────────
export const X64_RAX: i32 = 0;
export const X64_RCX: i32 = 1;
export const X64_RDX: i32 = 2;
export const X64_RBX: i32 = 3;
export const X64_RSP: i32 = 4;
export const X64_RBP: i32 = 5;
export const X64_RSI: i32 = 6;
export const X64_RDI: i32 = 7;
export const X64_R8: i32 = 8;
export const X64_R9: i32 = 9;
export const X64_R10: i32 = 10;
export const X64_R11: i32 = 11;
export const X64_R12: i32 = 12;
export const X64_R13: i32 = 13;
export const X64_R14: i32 = 14;
export const X64_R15: i32 = 15;

// ─── XMM Encodings (0..15) ───────────────────────────────────────────────────
export const X64_XMM0: i32 = 0;
export const X64_XMM1: i32 = 1;
export const X64_XMM2: i32 = 2;
export const X64_XMM3: i32 = 3;
export const X64_XMM4: i32 = 4;
export const X64_XMM5: i32 = 5;
export const X64_XMM6: i32 = 6;
export const X64_XMM7: i32 = 7;
export const X64_XMM8: i32 = 8;
export const X64_XMM9: i32 = 9;
export const X64_XMM10: i32 = 10;
export const X64_XMM11: i32 = 11;
export const X64_XMM12: i32 = 12;
export const X64_XMM13: i32 = 13;
export const X64_XMM14: i32 = 14;
export const X64_XMM15: i32 = 15;

// ─── Condition Codes (low 4 bits of 0F 8x / 0F 9x / 0F 4x) ───────────────────
export const X64_CC_O: i32 = 0;
export const X64_CC_NO: i32 = 1;
export const X64_CC_B: i32 = 2;   // unsigned <
export const X64_CC_AE: i32 = 3;  // unsigned >=
export const X64_CC_E: i32 = 4;   // ==
export const X64_CC_NE: i32 = 5;  // !=
export const X64_CC_BE: i32 = 6;  // unsigned <=
export const X64_CC_A: i32 = 7;   // unsigned >
export const X64_CC_S: i32 = 8;   // sign (negative)
export const X64_CC_NS: i32 = 9;  // non-negative
export const X64_CC_P: i32 = 10;  // parity / unordered
export const X64_CC_NP: i32 = 11; // no parity / ordered
export const X64_CC_L: i32 = 12;  // signed <
export const X64_CC_GE: i32 = 13; // signed >=
export const X64_CC_LE: i32 = 14; // signed <=
export const X64_CC_G: i32 = 15;  // signed >

// ─── ELF64 x86-64 Relocation Types ───────────────────────────────────────────
export const R_X86_64_NONE: i32 = 0;
export const R_X86_64_64: i32 = 1;
export const R_X86_64_PC32: i32 = 2;
export const R_X86_64_PLT32: i32 = 4;

// ─── ALU op group indices (/reg in ModRM for 0x81/0x83, base opcode = grp*8) ─
const ALU_ADD: i32 = 0;
const ALU_OR: i32 = 1;
const ALU_AND: i32 = 4;
const ALU_SUB: i32 = 5;
const ALU_XOR: i32 = 6;
const ALU_CMP: i32 = 7;

// ─── Shift op group indices (/reg in ModRM for 0xC1/0xD3) ────────────────────
const SH_ROL: i32 = 0;
const SH_ROR: i32 = 1;
const SH_SHL: i32 = 4;
const SH_SHR: i32 = 5;
const SH_SAR: i32 = 7;

function encGrowI32(oldPtr: i32*, oldCnt: i32, newCap: i32): i32* {
  unsafe { let np = alloc((newCap as usize) * 4) as i32*;
  if (oldCnt > 0 && (oldPtr as usize) != 0) {
    copyBytes(np as usize, oldPtr as usize, (oldCnt as usize) * 4);
  }
  return np; }
}

function encGrowI64(oldPtr: i64*, oldCnt: i32, newCap: i32): i64* {
  unsafe { let np = alloc((newCap as usize) * 8) as i64*;
  if (oldCnt > 0 && (oldPtr as usize) != 0) {
    copyBytes(np as usize, oldPtr as usize, (oldCnt as usize) * 8);
  }
  return np; }
}

function encGrowU8(oldPtr: u8*, oldCnt: i32, newCap: i32): u8* {
  unsafe { let np = alloc(newCap as usize) as u8*;
  if (oldCnt > 0 && (oldPtr as usize) != 0) {
    copyBytes(np as usize, oldPtr as usize, oldCnt as usize);
  }
  return np; }
}

export function fitsImm8(v: i64): bool {
  return v >= (-128 as i64) && v <= (127 as i64);
}

export function fitsImm32(v: i64): bool {
  return v >= (-2147483648 as i64) && v <= (2147483647 as i64);
}

export function fitsU32(v: i64): bool {
  return v >= (0 as i64) && v <= (4294967295 as i64);
}

export class X64Encoder {
  code: ByteBuffer;

  // Labels
  lblOffset: i32*;
  lblBound: u8*;
  lblCount: i32;
  lblCap: i32;

  // Internal rel32 fixups (patch [fixOff] = lblOffset[fixLbl] - (fixOff + 4) + fixAddend)
  fixOff: i32*;
  fixLbl: i32*;
  fixAddend: i32*;
  fixCount: i32;
  fixCap: i32;

  // Jump-table rel32 fixups (patch [jtblFixOff] = lblOffset[tgtLbl] - lblOffset[baseLbl])
  jtblFixOff: i32*;
  jtblFixBaseLbl: i32*;
  jtblFixTgtLbl: i32*;
  jtblFixCount: i32;
  jtblFixCap: i32;

  // External ELF64 relocations
  relOff: i32*;
  relSym: i32*;
  relType: i32*;
  relAddend: i64*;
  relCount: i32;
  relCap: i32;

  constructor(initialCap: isize) {
    this.code = new ByteBuffer(initialCap);
    this.lblCap = 64;
    this.lblCount = 0;
    unsafe { this.lblOffset = alloc(64 * 4) as i32*;
    this.lblBound = alloc(64) as u8*; }

    this.fixCap = 64;
    this.fixCount = 0;
    unsafe { this.fixOff = alloc(64 * 4) as i32*;
    this.fixLbl = alloc(64 * 4) as i32*;
    this.fixAddend = alloc(64 * 4) as i32*; }

    this.jtblFixCap = 32;
    this.jtblFixCount = 0;
    unsafe { this.jtblFixOff = alloc(32 * 4) as i32*;
    this.jtblFixBaseLbl = alloc(32 * 4) as i32*;
    this.jtblFixTgtLbl = alloc(32 * 4) as i32*; }

    this.relCap = 64;
    this.relCount = 0;
    unsafe { this.relOff = alloc(64 * 4) as i32*;
    this.relSym = alloc(64 * 4) as i32*;
    this.relType = alloc(64 * 4) as i32*;
    this.relAddend = alloc(64 * 8) as i64*; }
  }

  pos(): i32 {
    return this.code.len as i32;
  }

  // ─── Raw byte emission ─────────────────────────────────────────────────────
  b1(v: i32): void {
    this.code.writeByte(v & 0xff);
  }

  b2(a: i32, b: i32): void {
    this.code.writeByte(a & 0xff);
    this.code.writeByte(b & 0xff);
  }

  b3(a: i32, b: i32, c: i32): void {
    this.code.writeByte(a & 0xff);
    this.code.writeByte(b & 0xff);
    this.code.writeByte(c & 0xff);
  }

  i32le(v: i32): void {
    this.code.writeU32(v);
  }

  i64le(v: i64): void {
    this.code.writeU32((v & (0xffffffff as i64)) as i32);
    this.code.writeU32(((v >> (32 as i64)) & (0xffffffff as i64)) as i32);
  }

  patchI32(off: i32, v: i32): void {
    let p = this.code.data;
    unsafe { p[off] = (v & 0xff) as u8;
    p[off + 1] = ((v >> 8) & 0xff) as u8;
    p[off + 2] = ((v >> 16) & 0xff) as u8;
    p[off + 3] = ((v >> 24) & 0xff) as u8; }
  }

  align(pow2: i32, fillByte: i32): void {
    let mask = pow2 - 1;
    while ((this.pos() & mask) != 0) {
      this.b1(fillByte);
    }
  }

  // Canonical Intel/AMD multi-byte NOP padding up to `pow2` alignment.
  alignNop(pow2: i32): void {
    if (pow2 <= 1) return;
    let mask = pow2 - 1;
    let rem = this.pos() & mask;
    if (rem == 0) return;
    let pad = pow2 - rem;
    while (pad > 0) {
      if (pad >= 9) {
        this.b3(0x66, 0x0f, 0x1f);
        this.b3(0x84, 0x00, 0x00);
        this.b3(0x00, 0x00, 0x00);
        pad -= 9;
      } else if (pad == 8) {
        this.b3(0x0f, 0x1f, 0x84);
        this.b3(0x00, 0x00, 0x00);
        this.b2(0x00, 0x00);
        pad = 0;
      } else if (pad == 7) {
        this.b3(0x0f, 0x1f, 0x80);
        this.i32le(0);
        pad = 0;
      } else if (pad == 6) {
        this.b3(0x66, 0x0f, 0x1f);
        this.b3(0x44, 0x00, 0x00);
        pad = 0;
      } else if (pad == 5) {
        this.b3(0x0f, 0x1f, 0x44);
        this.b2(0x00, 0x00);
        pad = 0;
      } else if (pad == 4) {
        this.b3(0x0f, 0x1f, 0x40);
        this.b1(0x00);
        pad = 0;
      } else if (pad == 3) {
        this.b3(0x0f, 0x1f, 0x00);
        pad = 0;
      } else if (pad == 2) {
        this.b2(0x66, 0x90);
        pad = 0;
      } else {
        this.b1(0x90);
        pad = 0;
      }
    }
  }

  // ─── Labels, fixups & relocations ──────────────────────────────────────────
  newLabel(): i32 {
    let id = this.lblCount;
    if (id + 1 > this.lblCap) {
      let nc = this.lblCap * 2;
      this.lblOffset = encGrowI32(this.lblOffset, this.lblCount, nc);
      this.lblBound = encGrowU8(this.lblBound, this.lblCount, nc);
      this.lblCap = nc;
    }
    unsafe { this.lblOffset[id] = 0;
    this.lblBound[id] = 0u8; }
    this.lblCount = id + 1;
    return id;
  }

  bindLabel(lbl: i32): void {
    if (lbl < 0 || lbl >= this.lblCount) return;
    unsafe { this.lblOffset[lbl] = this.pos();
    this.lblBound[lbl] = 1u8; }
  }

  addFixup(off: i32, lbl: i32, addend: i32): void {
    let i = this.fixCount;
    if (i + 1 > this.fixCap) {
      let nc = this.fixCap * 2;
      this.fixOff = encGrowI32(this.fixOff, this.fixCount, nc);
      this.fixLbl = encGrowI32(this.fixLbl, this.fixCount, nc);
      this.fixAddend = encGrowI32(this.fixAddend, this.fixCount, nc);
      this.fixCap = nc;
    }
    unsafe { this.fixOff[i] = off;
    this.fixLbl[i] = lbl;
    this.fixAddend[i] = addend; }
    this.fixCount = i + 1;
  }

  addReloc(off: i32, symIdx: i32, relType: i32, addend: i64): void {
    let i = this.relCount;
    if (i + 1 > this.relCap) {
      let nc = this.relCap * 2;
      this.relOff = encGrowI32(this.relOff, this.relCount, nc);
      this.relSym = encGrowI32(this.relSym, this.relCount, nc);
      this.relType = encGrowI32(this.relType, this.relCount, nc);
      this.relAddend = encGrowI64(this.relAddend, this.relCount, nc);
      this.relCap = nc;
    }
    unsafe { this.relOff[i] = off;
    this.relSym[i] = symIdx;
    this.relType[i] = relType;
    this.relAddend[i] = addend; }
    this.relCount = i + 1;
  }

  addJtblFixup(off: i32, baseLbl: i32, tgtLbl: i32): void {
    let i = this.jtblFixCount;
    if (i + 1 > this.jtblFixCap) {
      let nc = this.jtblFixCap * 2;
      this.jtblFixOff = encGrowI32(this.jtblFixOff, this.jtblFixCount, nc);
      this.jtblFixBaseLbl = encGrowI32(this.jtblFixBaseLbl, this.jtblFixCount, nc);
      this.jtblFixTgtLbl = encGrowI32(this.jtblFixTgtLbl, this.jtblFixCount, nc);
      this.jtblFixCap = nc;
    }
    unsafe { this.jtblFixOff[i] = off;
    this.jtblFixBaseLbl[i] = baseLbl;
    this.jtblFixTgtLbl[i] = tgtLbl; }
    this.jtblFixCount = i + 1;
  }

  emitJtblRel32(baseLbl: i32, tgtLbl: i32): void {
    let off = this.pos();
    this.i32le(0);
    this.addJtblFixup(off, baseLbl, tgtLbl);
  }

  // Returns 0 on success, -1 if any referenced label is unbound.
  resolveFixups(): i32 {
    for (let i = 0; i < this.fixCount; i += 1) {
      unsafe { let lbl = this.fixLbl[i];
      if (lbl < 0 || lbl >= this.lblCount || this.lblBound[lbl] == 0u8) return -1;
      let off = this.fixOff[i];
      let target = this.lblOffset[lbl];
      let rel = target - (off + 4) + this.fixAddend[i];
      this.patchI32(off, rel); }
    }
    for (let i = 0; i < this.jtblFixCount; i += 1) {
      unsafe { let bLbl = this.jtblFixBaseLbl[i];
      let tLbl = this.jtblFixTgtLbl[i];
      if (bLbl < 0 || bLbl >= this.lblCount || this.lblBound[bLbl] == 0u8) return -1;
      if (tLbl < 0 || tLbl >= this.lblCount || this.lblBound[tLbl] == 0u8) return -1;
      let off = this.jtblFixOff[i];
      let rel = this.lblOffset[tLbl] - this.lblOffset[bLbl];
      this.patchI32(off, rel); }
    }
    return 0;
  }

  // ─── REX / ModRM / SIB helpers ─────────────────────────────────────────────
  rex(w: bool, r: i32, x: i32, b: i32, force: bool): void {
    let v = 0x40;
    if (w) v = v | 8;
    if ((r & 8) != 0) v = v | 4;
    if ((x & 8) != 0) v = v | 2;
    if ((b & 8) != 0) v = v | 1;
    if (force || v != 0x40) this.b1(v);
  }

  modrm(mod: i32, reg: i32, rm: i32): void {
    this.b1(((mod & 3) << 6) | ((reg & 7) << 3) | (rm & 7));
  }

  sib(scaleLog2: i32, idx: i32, base: i32): void {
    this.b1(((scaleLog2 & 3) << 6) | ((idx & 7) << 3) | (base & 7));
  }

  emitMem(reg: i32, base: i32, disp: i32): void {
    let bLow = base & 7;
    if (disp == 0 && bLow != 5) {
      this.modrm(0, reg, bLow);
      if (bLow == 4) this.sib(0, 4, 4);
    } else if (disp >= -128 && disp <= 127) {
      this.modrm(1, reg, bLow);
      if (bLow == 4) this.sib(0, 4, 4);
      this.b1(disp);
    } else {
      this.modrm(2, reg, bLow);
      if (bLow == 4) this.sib(0, 4, 4);
      this.i32le(disp);
    }
  }

  emitMemSIB(reg: i32, base: i32, idx: i32, scaleLog2: i32, disp: i32): void {
    let bLow = base & 7;
    if (disp == 0 && bLow != 5) {
      this.modrm(0, reg, 4);
      this.sib(scaleLog2, idx, base);
    } else if (disp >= -128 && disp <= 127) {
      this.modrm(1, reg, 4);
      this.sib(scaleLog2, idx, base);
      this.b1(disp);
    } else {
      this.modrm(2, reg, 4);
      this.sib(scaleLog2, idx, base);
      this.i32le(disp);
    }
  }

  // Emits mod=00, rm=101, disp32=0 and records R_X86_64_PC32 with addend = symAddend - 4.
  emitRipSymDisp(reg: i32, symIdx: i32, symAddend: i64): void {
    this.modrm(0, reg, 5);
    let off = this.pos();
    this.i32le(0);
    this.addReloc(off, symIdx, R_X86_64_PC32, symAddend - (4 as i64));
  }

  // Emits mod=00, rm=101, disp32=0 with an internal label fixup.
  emitRipLblDisp(reg: i32, lbl: i32, addend: i32): void {
    this.modrm(0, reg, 5);
    let off = this.pos();
    this.i32le(0);
    this.addFixup(off, lbl, addend);
  }

  // ─── GPR Moves ─────────────────────────────────────────────────────────────
  movRR64(dst: i32, src: i32): void {
    if (dst == src) return;
    this.rex(true, src, 0, dst, false);
    this.b1(0x89);
    this.modrm(3, src, dst);
  }

  movRR32(dst: i32, src: i32): void {
    this.rex(false, src, 0, dst, false);
    this.b1(0x89);
    this.modrm(3, src, dst);
  }

  movRI32(dst: i32, imm: i32): void {
    this.rex(false, 0, 0, dst, false);
    this.b1(0xb8 + (dst & 7));
    this.i32le(imm);
  }

  // Loads a 64-bit immediate into dst without modifying RFLAGS.
  movRI64(dst: i32, imm: i64): void {
    if (fitsU32(imm)) {
      this.movRI32(dst, imm as i32);
    } else if (fitsImm32(imm)) {
      this.rex(true, 0, 0, dst, false);
      this.b1(0xc7);
      this.modrm(3, 0, dst);
      this.i32le(imm as i32);
    } else {
      this.rex(true, 0, 0, dst, false);
      this.b1(0xb8 + (dst & 7));
      this.i64le(imm);
    }
  }

  movRM64(dst: i32, base: i32, disp: i32): void {
    this.rex(true, dst, 0, base, false);
    this.b1(0x8b);
    this.emitMem(dst, base, disp);
  }

  movLoadFs64(dst: i32, disp: i32): void {
    this.b1(0x64); // FS segment override
    this.rex(true, dst, 0, 0, false);
    this.b1(0x8b);
    this.b1(((dst & 7) << 3) | 4); // SIB follows
    this.b1(0x25); // no index, disp32
    this.i32le(disp);
  }

  movLoadFs32(dst: i32, disp: i32): void {
    this.b1(0x64); // FS segment override
    this.rex(false, dst, 0, 0, false);
    this.b1(0x8b);
    this.b1(((dst & 7) << 3) | 4); // SIB follows
    this.b1(0x25); // no index, disp32
    this.i32le(disp);
  }

  cmpMemZero32(base: i32, disp: i32): void {
    this.rex(false, 0, 0, base, false);
    this.b1(0x83);
    this.emitMem(7, base, disp); // /7 = CMP
    this.b1(0x00);
  }

  movRM32(dst: i32, base: i32, disp: i32): void {
    this.rex(false, dst, 0, base, false);
    this.b1(0x8b);
    this.emitMem(dst, base, disp);
  }

  movMR64(base: i32, disp: i32, src: i32): void {
    this.rex(true, src, 0, base, false);
    this.b1(0x89);
    this.emitMem(src, base, disp);
  }

  movMR32(base: i32, disp: i32, src: i32): void {
    this.rex(false, src, 0, base, false);
    this.b1(0x89);
    this.emitMem(src, base, disp);
  }

  movMR16(base: i32, disp: i32, src: i32): void {
    this.b1(0x66);
    this.rex(false, src, 0, base, false);
    this.b1(0x89);
    this.emitMem(src, base, disp);
  }

  movMR8(base: i32, disp: i32, src: i32): void {
    this.rex(false, src, 0, base, src >= 4);
    this.b1(0x88);
    this.emitMem(src, base, disp);
  }

  movRM64SIB(dst: i32, base: i32, idx: i32, scaleLog2: i32, disp: i32): void {
    this.rex(true, dst, idx, base, false);
    this.b1(0x8b);
    this.emitMemSIB(dst, base, idx, scaleLog2, disp);
  }

  movRM32SIB(dst: i32, base: i32, idx: i32, scaleLog2: i32, disp: i32): void {
    this.rex(false, dst, idx, base, false);
    this.b1(0x8b);
    this.emitMemSIB(dst, base, idx, scaleLog2, disp);
  }

  movMR64SIB(base: i32, idx: i32, scaleLog2: i32, disp: i32, src: i32): void {
    this.rex(true, src, idx, base, false);
    this.b1(0x89);
    this.emitMemSIB(src, base, idx, scaleLog2, disp);
  }

  movMR32SIB(base: i32, idx: i32, scaleLog2: i32, disp: i32, src: i32): void {
    this.rex(false, src, idx, base, false);
    this.b1(0x89);
    this.emitMemSIB(src, base, idx, scaleLog2, disp);
  }

  movMR16SIB(base: i32, idx: i32, scaleLog2: i32, disp: i32, src: i32): void {
    this.b1(0x66);
    this.rex(false, src, idx, base, false);
    this.b1(0x89);
    this.emitMemSIB(src, base, idx, scaleLog2, disp);
  }

  movMR8SIB(base: i32, idx: i32, scaleLog2: i32, disp: i32, src: i32): void {
    this.rex(false, src, idx, base, src >= 4);
    this.b1(0x88);
    this.emitMemSIB(src, base, idx, scaleLog2, disp);
  }

  movsxRM8_64(dst: i32, base: i32, disp: i32): void {
    this.rex(true, dst, 0, base, false);
    this.b2(0x0f, 0xbe);
    this.emitMem(dst, base, disp);
  }

  movsxRM16_64(dst: i32, base: i32, disp: i32): void {
    this.rex(true, dst, 0, base, false);
    this.b2(0x0f, 0xbf);
    this.emitMem(dst, base, disp);
  }

  movsxdRM32_64(dst: i32, base: i32, disp: i32): void {
    this.rex(true, dst, 0, base, false);
    this.b1(0x63);
    this.emitMem(dst, base, disp);
  }

  movzxRM8_32(dst: i32, base: i32, disp: i32): void {
    this.rex(false, dst, 0, base, false);
    this.b2(0x0f, 0xb6);
    this.emitMem(dst, base, disp);
  }

  movzxRM16_32(dst: i32, base: i32, disp: i32): void {
    this.rex(false, dst, 0, base, false);
    this.b2(0x0f, 0xb7);
    this.emitMem(dst, base, disp);
  }

  movsxRM8_64SIB(dst: i32, base: i32, idx: i32, scaleLog2: i32, disp: i32): void {
    this.rex(true, dst, idx, base, false);
    this.b2(0x0f, 0xbe);
    this.emitMemSIB(dst, base, idx, scaleLog2, disp);
  }

  movsxRM16_64SIB(dst: i32, base: i32, idx: i32, scaleLog2: i32, disp: i32): void {
    this.rex(true, dst, idx, base, false);
    this.b2(0x0f, 0xbf);
    this.emitMemSIB(dst, base, idx, scaleLog2, disp);
  }

  movsxdRM32_64SIB(dst: i32, base: i32, idx: i32, scaleLog2: i32, disp: i32): void {
    this.rex(true, dst, idx, base, false);
    this.b1(0x63);
    this.emitMemSIB(dst, base, idx, scaleLog2, disp);
  }

  movzxRM8_32SIB(dst: i32, base: i32, idx: i32, scaleLog2: i32, disp: i32): void {
    this.rex(false, dst, idx, base, false);
    this.b2(0x0f, 0xb6);
    this.emitMemSIB(dst, base, idx, scaleLog2, disp);
  }

  movzxRM16_32SIB(dst: i32, base: i32, idx: i32, scaleLog2: i32, disp: i32): void {
    this.rex(false, dst, idx, base, false);
    this.b2(0x0f, 0xb7);
    this.emitMemSIB(dst, base, idx, scaleLog2, disp);
  }

  movsxRR8_64(dst: i32, src: i32): void {
    this.rex(true, dst, 0, src, src >= 4);
    this.b2(0x0f, 0xbe);
    this.modrm(3, dst, src);
  }

  movsxRR16_64(dst: i32, src: i32): void {
    this.rex(true, dst, 0, src, false);
    this.b2(0x0f, 0xbf);
    this.modrm(3, dst, src);
  }

  movsxdRR32_64(dst: i32, src: i32): void {
    this.rex(true, dst, 0, src, false);
    this.b1(0x63);
    this.modrm(3, dst, src);
  }

  movzxRR8_32(dst: i32, src: i32): void {
    this.rex(false, dst, 0, src, src >= 4);
    this.b2(0x0f, 0xb6);
    this.modrm(3, dst, src);
  }

  movzxRR16_32(dst: i32, src: i32): void {
    this.rex(false, dst, 0, src, false);
    this.b2(0x0f, 0xb7);
    this.modrm(3, dst, src);
  }

  // ─── LEA & RIP-relative memory ops ─────────────────────────────────────────
  leaRM(dst: i32, base: i32, disp: i32): void {
    this.rex(true, dst, 0, base, false);
    this.b1(0x8d);
    this.emitMem(dst, base, disp);
  }

  // 32-bit LEA: computes (base + disp) mod 2^32 and zero-extends into 64-bit dst.
  leaRM32(dst: i32, base: i32, disp: i32): void {
    this.rex(false, dst, 0, base, false);
    this.b1(0x8d);
    this.emitMem(dst, base, disp);
  }

  leaRMSIB(dst: i32, base: i32, idx: i32, scaleLog2: i32, disp: i32): void {
    this.rex(true, dst, idx, base, false);
    this.b1(0x8d);
    this.emitMemSIB(dst, base, idx, scaleLog2, disp);
  }

  // 32-bit SIB LEA: computes (base + idx*(1<<scaleLog2) + disp) mod 2^32, zero-extended to 64-bit dst.
  leaRMSIB32(dst: i32, base: i32, idx: i32, scaleLog2: i32, disp: i32): void {
    this.rex(false, dst, idx, base, false);
    this.b1(0x8d);
    this.emitMemSIB(dst, base, idx, scaleLog2, disp);
  }

  movsxdR32SIB(dst: i32, base: i32, idx: i32, scaleLog2: i32, disp: i32): void {
    this.rex(true, dst, idx, base, false);
    this.b1(0x63);
    this.emitMemSIB(dst, base, idx, scaleLog2, disp);
  }

  // Store 32-bit immediate to memory [base + disp]
  movMI32(base: i32, disp: i32, imm: i32): void {
    this.rex(false, 0, 0, base, false);
    this.b1(0xc7);
    this.emitMem(0, base, disp);
    this.i32le(imm);
  }

  // Store 64-bit sign-extended imm32 to memory [base + disp]
  movMI64(base: i32, disp: i32, imm: i32): void {
    this.rex(true, 0, 0, base, false);
    this.b1(0xc7);
    this.emitMem(0, base, disp);
    this.i32le(imm);
  }

  leaRipSym(dst: i32, symIdx: i32, symAddend: i64): void {
    this.rex(true, dst, 0, 0, false);
    this.b1(0x8d);
    this.emitRipSymDisp(dst, symIdx, symAddend);
  }

  leaRipLbl(dst: i32, lbl: i32, addend: i32): void {
    this.rex(true, dst, 0, 0, false);
    this.b1(0x8d);
    this.emitRipLblDisp(dst, lbl, addend);
  }

  movLoadRipSym64(dst: i32, symIdx: i32, symAddend: i64): void {
    this.rex(true, dst, 0, 0, false);
    this.b1(0x8b);
    this.emitRipSymDisp(dst, symIdx, symAddend);
  }

  movLoadRipSym32(dst: i32, symIdx: i32, symAddend: i64): void {
    this.rex(false, dst, 0, 0, false);
    this.b1(0x8b);
    this.emitRipSymDisp(dst, symIdx, symAddend);
  }

  movStoreRipSym64(symIdx: i32, symAddend: i64, src: i32): void {
    this.rex(true, src, 0, 0, false);
    this.b1(0x89);
    this.emitRipSymDisp(src, symIdx, symAddend);
  }

  movStoreRipSym32(symIdx: i32, symAddend: i64, src: i32): void {
    this.rex(false, src, 0, 0, false);
    this.b1(0x89);
    this.emitRipSymDisp(src, symIdx, symAddend);
  }

  movStoreRipSym16(symIdx: i32, symAddend: i64, src: i32): void {
    this.b1(0x66);
    this.rex(false, src, 0, 0, false);
    this.b1(0x89);
    this.emitRipSymDisp(src, symIdx, symAddend);
  }

  movStoreRipSym8(symIdx: i32, symAddend: i64, src: i32): void {
    this.rex(false, src, 0, 0, src >= 4);
    this.b1(0x88);
    this.emitRipSymDisp(src, symIdx, symAddend);
  }

  // ─── GPR ALU ───────────────────────────────────────────────────────────────
  private aluRR(grp: i32, w64: bool, dst: i32, src: i32): void {
    this.rex(w64, src, 0, dst, false);
    this.b1(grp * 8 + 1);
    this.modrm(3, src, dst);
  }

  private aluRI(grp: i32, w64: bool, dst: i32, imm: i32): void {
    this.rex(w64, 0, 0, dst, false);
    if (imm >= -128 && imm <= 127) {
      this.b1(0x83);
      this.modrm(3, grp, dst);
      this.b1(imm);
    } else {
      this.b1(0x81);
      this.modrm(3, grp, dst);
      this.i32le(imm);
    }
  }

  addRR64(dst: i32, src: i32): void { this.aluRR(ALU_ADD, true, dst, src); }
  addRR32(dst: i32, src: i32): void { this.aluRR(ALU_ADD, false, dst, src); }
  addRI64(dst: i32, imm: i32): void { this.aluRI(ALU_ADD, true, dst, imm); }
  addRI32(dst: i32, imm: i32): void { this.aluRI(ALU_ADD, false, dst, imm); }

  subRR64(dst: i32, src: i32): void { this.aluRR(ALU_SUB, true, dst, src); }
  subRR32(dst: i32, src: i32): void { this.aluRR(ALU_SUB, false, dst, src); }
  subRI64(dst: i32, imm: i32): void { this.aluRI(ALU_SUB, true, dst, imm); }
  subRI32(dst: i32, imm: i32): void { this.aluRI(ALU_SUB, false, dst, imm); }

  andRR64(dst: i32, src: i32): void { this.aluRR(ALU_AND, true, dst, src); }
  andRR32(dst: i32, src: i32): void { this.aluRR(ALU_AND, false, dst, src); }
  andRI64(dst: i32, imm: i32): void { this.aluRI(ALU_AND, true, dst, imm); }
  andRI32(dst: i32, imm: i32): void { this.aluRI(ALU_AND, false, dst, imm); }

  orRR64(dst: i32, src: i32): void { this.aluRR(ALU_OR, true, dst, src); }
  orRR32(dst: i32, src: i32): void { this.aluRR(ALU_OR, false, dst, src); }
  orRI64(dst: i32, imm: i32): void { this.aluRI(ALU_OR, true, dst, imm); }
  orRI32(dst: i32, imm: i32): void { this.aluRI(ALU_OR, false, dst, imm); }

  xorRR64(dst: i32, src: i32): void { this.aluRR(ALU_XOR, true, dst, src); }
  xorRR32(dst: i32, src: i32): void { this.aluRR(ALU_XOR, false, dst, src); }
  xorRI64(dst: i32, imm: i32): void { this.aluRI(ALU_XOR, true, dst, imm); }
  xorRI32(dst: i32, imm: i32): void { this.aluRI(ALU_XOR, false, dst, imm); }

  private aluMR(grp: i32, w64: bool, base: i32, disp: i32, src: i32): void {
    this.rex(w64, src, 0, base, false);
    this.b1(grp * 8 + 1);
    this.emitMem(src, base, disp);
  }

  addMR64(base: i32, disp: i32, src: i32): void { this.aluMR(ALU_ADD, true, base, disp, src); }
  addMR32(base: i32, disp: i32, src: i32): void { this.aluMR(ALU_ADD, false, base, disp, src); }
  subMR64(base: i32, disp: i32, src: i32): void { this.aluMR(ALU_SUB, true, base, disp, src); }
  subMR32(base: i32, disp: i32, src: i32): void { this.aluMR(ALU_SUB, false, base, disp, src); }
  andMR64(base: i32, disp: i32, src: i32): void { this.aluMR(ALU_AND, true, base, disp, src); }
  andMR32(base: i32, disp: i32, src: i32): void { this.aluMR(ALU_AND, false, base, disp, src); }
  orMR64(base: i32, disp: i32, src: i32): void { this.aluMR(ALU_OR, true, base, disp, src); }
  orMR32(base: i32, disp: i32, src: i32): void { this.aluMR(ALU_OR, false, base, disp, src); }
  xorMR64(base: i32, disp: i32, src: i32): void { this.aluMR(ALU_XOR, true, base, disp, src); }
  xorMR32(base: i32, disp: i32, src: i32): void { this.aluMR(ALU_XOR, false, base, disp, src); }

  private aluMI(grp: i32, w64: bool, base: i32, disp: i32, imm: i32): void {
    this.rex(w64, 0, 0, base, false);
    if (imm >= -128 && imm <= 127) {
      this.b1(0x83);
      this.emitMem(grp, base, disp);
      this.b1(imm);
    } else {
      this.b1(0x81);
      this.emitMem(grp, base, disp);
      this.i32le(imm);
    }
  }

  addMI64(base: i32, disp: i32, imm: i32): void { this.aluMI(ALU_ADD, true, base, disp, imm); }
  addMI32(base: i32, disp: i32, imm: i32): void { this.aluMI(ALU_ADD, false, base, disp, imm); }
  subMI64(base: i32, disp: i32, imm: i32): void { this.aluMI(ALU_SUB, true, base, disp, imm); }
  subMI32(base: i32, disp: i32, imm: i32): void { this.aluMI(ALU_SUB, false, base, disp, imm); }
  andMI64(base: i32, disp: i32, imm: i32): void { this.aluMI(ALU_AND, true, base, disp, imm); }
  andMI32(base: i32, disp: i32, imm: i32): void { this.aluMI(ALU_AND, false, base, disp, imm); }
  orMI64(base: i32, disp: i32, imm: i32): void { this.aluMI(ALU_OR, true, base, disp, imm); }
  orMI32(base: i32, disp: i32, imm: i32): void { this.aluMI(ALU_OR, false, base, disp, imm); }
  xorMI64(base: i32, disp: i32, imm: i32): void { this.aluMI(ALU_XOR, true, base, disp, imm); }
  xorMI32(base: i32, disp: i32, imm: i32): void { this.aluMI(ALU_XOR, false, base, disp, imm); }

  private aluRM(grp: i32, w64: bool, dst: i32, base: i32, disp: i32): void {
    this.rex(w64, dst, 0, base, false);
    this.b1(grp * 8 + 3);
    this.emitMem(dst, base, disp);
  }

  addRM64(dst: i32, base: i32, disp: i32): void { this.aluRM(ALU_ADD, true, dst, base, disp); }
  addRM32(dst: i32, base: i32, disp: i32): void { this.aluRM(ALU_ADD, false, dst, base, disp); }
  subRM64(dst: i32, base: i32, disp: i32): void { this.aluRM(ALU_SUB, true, dst, base, disp); }
  subRM32(dst: i32, base: i32, disp: i32): void { this.aluRM(ALU_SUB, false, dst, base, disp); }
  andRM64(dst: i32, base: i32, disp: i32): void { this.aluRM(ALU_AND, true, dst, base, disp); }
  andRM32(dst: i32, base: i32, disp: i32): void { this.aluRM(ALU_AND, false, dst, base, disp); }
  orRM64(dst: i32, base: i32, disp: i32): void { this.aluRM(ALU_OR, true, dst, base, disp); }
  orRM32(dst: i32, base: i32, disp: i32): void { this.aluRM(ALU_OR, false, dst, base, disp); }
  xorRM64(dst: i32, base: i32, disp: i32): void { this.aluRM(ALU_XOR, true, dst, base, disp); }
  xorRM32(dst: i32, base: i32, disp: i32): void { this.aluRM(ALU_XOR, false, dst, base, disp); }
  cmpRM64(dst: i32, base: i32, disp: i32): void { this.aluRM(ALU_CMP, true, dst, base, disp); }
  cmpRM32(dst: i32, base: i32, disp: i32): void { this.aluRM(ALU_CMP, false, dst, base, disp); }

  private aluRMSIB(grp: i32, w64: bool, dst: i32, base: i32, idx: i32, scaleLog2: i32, disp: i32): void {
    this.rex(w64, dst, idx, base, false);
    this.b1(grp * 8 + 3);
    this.emitMemSIB(dst, base, idx, scaleLog2, disp);
  }

  addRM64SIB(dst: i32, base: i32, idx: i32, scaleLog2: i32, disp: i32): void { this.aluRMSIB(ALU_ADD, true, dst, base, idx, scaleLog2, disp); }
  addRM32SIB(dst: i32, base: i32, idx: i32, scaleLog2: i32, disp: i32): void { this.aluRMSIB(ALU_ADD, false, dst, base, idx, scaleLog2, disp); }
  subRM64SIB(dst: i32, base: i32, idx: i32, scaleLog2: i32, disp: i32): void { this.aluRMSIB(ALU_SUB, true, dst, base, idx, scaleLog2, disp); }
  subRM32SIB(dst: i32, base: i32, idx: i32, scaleLog2: i32, disp: i32): void { this.aluRMSIB(ALU_SUB, false, dst, base, idx, scaleLog2, disp); }
  andRM64SIB(dst: i32, base: i32, idx: i32, scaleLog2: i32, disp: i32): void { this.aluRMSIB(ALU_AND, true, dst, base, idx, scaleLog2, disp); }
  andRM32SIB(dst: i32, base: i32, idx: i32, scaleLog2: i32, disp: i32): void { this.aluRMSIB(ALU_AND, false, dst, base, idx, scaleLog2, disp); }
  orRM64SIB(dst: i32, base: i32, idx: i32, scaleLog2: i32, disp: i32): void { this.aluRMSIB(ALU_OR, true, dst, base, idx, scaleLog2, disp); }
  orRM32SIB(dst: i32, base: i32, idx: i32, scaleLog2: i32, disp: i32): void { this.aluRMSIB(ALU_OR, false, dst, base, idx, scaleLog2, disp); }
  xorRM64SIB(dst: i32, base: i32, idx: i32, scaleLog2: i32, disp: i32): void { this.aluRMSIB(ALU_XOR, true, dst, base, idx, scaleLog2, disp); }
  xorRM32SIB(dst: i32, base: i32, idx: i32, scaleLog2: i32, disp: i32): void { this.aluRMSIB(ALU_XOR, false, dst, base, idx, scaleLog2, disp); }
  cmpRM64SIB(dst: i32, base: i32, idx: i32, scaleLog2: i32, disp: i32): void { this.aluRMSIB(ALU_CMP, true, dst, base, idx, scaleLog2, disp); }
  cmpRM32SIB(dst: i32, base: i32, idx: i32, scaleLog2: i32, disp: i32): void { this.aluRMSIB(ALU_CMP, false, dst, base, idx, scaleLog2, disp); }

  cmpRR64(a: i32, b: i32): void { this.aluRR(ALU_CMP, true, a, b); }
  cmpRR32(a: i32, b: i32): void { this.aluRR(ALU_CMP, false, a, b); }
  cmpRI64(a: i32, imm: i32): void { this.aluRI(ALU_CMP, true, a, imm); }
  cmpRI32(a: i32, imm: i32): void { this.aluRI(ALU_CMP, false, a, imm); }

  imulRR64(dst: i32, src: i32): void {
    this.rex(true, dst, 0, src, false);
    this.b2(0x0f, 0xaf);
    this.modrm(3, dst, src);
  }

  imulRR32(dst: i32, src: i32): void {
    this.rex(false, dst, 0, src, false);
    this.b2(0x0f, 0xaf);
    this.modrm(3, dst, src);
  }

  imulRRI64(dst: i32, src: i32, imm: i32): void {
    this.rex(true, dst, 0, src, false);
    if (imm >= -128 && imm <= 127) {
      this.b1(0x6b);
      this.modrm(3, dst, src);
      this.b1(imm);
    } else {
      this.b1(0x69);
      this.modrm(3, dst, src);
      this.i32le(imm);
    }
  }

  imulRRI32(dst: i32, src: i32, imm: i32): void {
    this.rex(false, dst, 0, src, false);
    if (imm >= -128 && imm <= 127) {
      this.b1(0x6b);
      this.modrm(3, dst, src);
      this.b1(imm);
    } else {
      this.b1(0x69);
      this.modrm(3, dst, src);
      this.i32le(imm);
    }
  }

  mulR64(src: i32): void {
    this.rex(true, 0, 0, src, false);
    this.b1(0xf7);
    this.modrm(3, 4, src);
  }

  mulR32(src: i32): void {
    this.rex(false, 0, 0, src, false);
    this.b1(0xf7);
    this.modrm(3, 4, src);
  }

  imul1R64(src: i32): void {
    this.rex(true, 0, 0, src, false);
    this.b1(0xf7);
    this.modrm(3, 5, src);
  }

  imul1R32(src: i32): void {
    this.rex(false, 0, 0, src, false);
    this.b1(0xf7);
    this.modrm(3, 5, src);
  }

  idivR64(src: i32): void {
    this.rex(true, 0, 0, src, false);
    this.b1(0xf7);
    this.modrm(3, 7, src);
  }

  idivR32(src: i32): void {
    this.rex(false, 0, 0, src, false);
    this.b1(0xf7);
    this.modrm(3, 7, src);
  }

  divR64(src: i32): void {
    this.rex(true, 0, 0, src, false);
    this.b1(0xf7);
    this.modrm(3, 6, src);
  }

  divR32(src: i32): void {
    this.rex(false, 0, 0, src, false);
    this.b1(0xf7);
    this.modrm(3, 6, src);
  }

  cqo(): void { this.b2(0x48, 0x99); }
  cdq(): void { this.b1(0x99); }

  private shiftRCL(grp: i32, w64: bool, dst: i32): void {
    this.rex(w64, 0, 0, dst, false);
    this.b1(0xd3);
    this.modrm(3, grp, dst);
  }

  private shiftRI(grp: i32, w64: bool, dst: i32, imm: i32): void {
    this.rex(w64, 0, 0, dst, false);
    let cnt = imm & (63 if w64 else 31);
    if (cnt == 1) {
      this.b1(0xd1);
      this.modrm(3, grp, dst);
    } else {
      this.b1(0xc1);
      this.modrm(3, grp, dst);
      this.b1(cnt);
    }
  }

  private shiftMI(grp: i32, w64: bool, base: i32, disp: i32, imm: i32): void {
    this.rex(w64, 0, 0, base, false);
    let cnt = imm & (63 if w64 else 31);
    if (cnt == 1) {
      this.b1(0xd1);
      this.emitMem(grp, base, disp);
    } else {
      this.b1(0xc1);
      this.emitMem(grp, base, disp);
      this.b1(cnt);
    }
  }

  rolMI64(base: i32, disp: i32, imm: i32): void { this.shiftMI(0, true, base, disp, imm); }
  rolMI32(base: i32, disp: i32, imm: i32): void { this.shiftMI(0, false, base, disp, imm); }
  rorMI64(base: i32, disp: i32, imm: i32): void { this.shiftMI(1, true, base, disp, imm); }
  rorMI32(base: i32, disp: i32, imm: i32): void { this.shiftMI(1, false, base, disp, imm); }

  rolRCL64(dst: i32): void { this.shiftRCL(SH_ROL, true, dst); }
  rolRCL32(dst: i32): void { this.shiftRCL(SH_ROL, false, dst); }
  rorRCL64(dst: i32): void { this.shiftRCL(SH_ROR, true, dst); }
  rorRCL32(dst: i32): void { this.shiftRCL(SH_ROR, false, dst); }
  shlRCL64(dst: i32): void { this.shiftRCL(SH_SHL, true, dst); }
  shlRCL32(dst: i32): void { this.shiftRCL(SH_SHL, false, dst); }
  shrRCL64(dst: i32): void { this.shiftRCL(SH_SHR, true, dst); }
  shrRCL32(dst: i32): void { this.shiftRCL(SH_SHR, false, dst); }
  sarRCL64(dst: i32): void { this.shiftRCL(SH_SAR, true, dst); }
  sarRCL32(dst: i32): void { this.shiftRCL(SH_SAR, false, dst); }

  rolRI64(dst: i32, imm: i32): void { this.shiftRI(SH_ROL, true, dst, imm); }
  rolRI32(dst: i32, imm: i32): void { this.shiftRI(SH_ROL, false, dst, imm); }
  rorRI64(dst: i32, imm: i32): void { this.shiftRI(SH_ROR, true, dst, imm); }
  rorRI32(dst: i32, imm: i32): void { this.shiftRI(SH_ROR, false, dst, imm); }
  shlRI64(dst: i32, imm: i32): void { this.shiftRI(SH_SHL, true, dst, imm); }
  shlRI32(dst: i32, imm: i32): void { this.shiftRI(SH_SHL, false, dst, imm); }
  shrRI64(dst: i32, imm: i32): void { this.shiftRI(SH_SHR, true, dst, imm); }
  shrRI32(dst: i32, imm: i32): void { this.shiftRI(SH_SHR, false, dst, imm); }
  sarRI64(dst: i32, imm: i32): void { this.shiftRI(SH_SAR, true, dst, imm); }
  sarRI32(dst: i32, imm: i32): void { this.shiftRI(SH_SAR, false, dst, imm); }

  // Bit-manipulation instructions (SSE4.2 / BMI1 / baseline BSF/BSR)
  popcntRR64(dst: i32, src: i32): void {
    this.b1(0xf3);
    this.rex(true, dst, 0, src, false);
    this.b2(0x0f, 0xb8);
    this.modrm(3, dst, src);
  }
  popcntRR32(dst: i32, src: i32): void {
    this.b1(0xf3);
    this.rex(false, dst, 0, src, false);
    this.b2(0x0f, 0xb8);
    this.modrm(3, dst, src);
  }
  popcntRM64SIB(dst: i32, base: i32, idx: i32, scaleLog2: i32, disp: i32): void {
    this.b1(0xf3);
    this.rex(true, dst, idx, base, false);
    this.b2(0x0f, 0xb8);
    this.emitMemSIB(dst, base, idx, scaleLog2, disp);
  }
  popcntRM32SIB(dst: i32, base: i32, idx: i32, scaleLog2: i32, disp: i32): void {
    this.b1(0xf3);
    this.rex(false, dst, idx, base, false);
    this.b2(0x0f, 0xb8);
    this.emitMemSIB(dst, base, idx, scaleLog2, disp);
  }
  bsfRR64(dst: i32, src: i32): void {
    this.rex(true, dst, 0, src, false);
    this.b2(0x0f, 0xbc);
    this.modrm(3, dst, src);
  }
  bsfRR32(dst: i32, src: i32): void {
    this.rex(false, dst, 0, src, false);
    this.b2(0x0f, 0xbc);
    this.modrm(3, dst, src);
  }
  bsrRR64(dst: i32, src: i32): void {
    this.rex(true, dst, 0, src, false);
    this.b2(0x0f, 0xbd);
    this.modrm(3, dst, src);
  }
  bsrRR32(dst: i32, src: i32): void {
    this.rex(false, dst, 0, src, false);
    this.b2(0x0f, 0xbd);
    this.modrm(3, dst, src);
  }
  tzcntRR64(dst: i32, src: i32): void {
    this.b1(0xf3);
    this.rex(true, dst, 0, src, false);
    this.b2(0x0f, 0xbc);
    this.modrm(3, dst, src);
  }
  tzcntRR32(dst: i32, src: i32): void {
    this.b1(0xf3);
    this.rex(false, dst, 0, src, false);
    this.b2(0x0f, 0xbc);
    this.modrm(3, dst, src);
  }
  lzcntRR64(dst: i32, src: i32): void {
    this.b1(0xf3);
    this.rex(true, dst, 0, src, false);
    this.b2(0x0f, 0xbd);
    this.modrm(3, dst, src);
  }
  lzcntRR32(dst: i32, src: i32): void {
    this.b1(0xf3);
    this.rex(false, dst, 0, src, false);
    this.b2(0x0f, 0xbd);
    this.modrm(3, dst, src);
  }

  negR64(dst: i32): void {
    this.rex(true, 0, 0, dst, false);
    this.b1(0xf7);
    this.modrm(3, 3, dst);
  }

  negR32(dst: i32): void {
    this.rex(false, 0, 0, dst, false);
    this.b1(0xf7);
    this.modrm(3, 3, dst);
  }

  notR64(dst: i32): void {
    this.rex(true, 0, 0, dst, false);
    this.b1(0xf7);
    this.modrm(3, 2, dst);
  }

  notR32(dst: i32): void {
    this.rex(false, 0, 0, dst, false);
    this.b1(0xf7);
    this.modrm(3, 2, dst);
  }

  testRR64(a: i32, b: i32): void {
    this.rex(true, b, 0, a, false);
    this.b1(0x85);
    this.modrm(3, b, a);
  }

  testRR32(a: i32, b: i32): void {
    this.rex(false, b, 0, a, false);
    this.b1(0x85);
    this.modrm(3, b, a);
  }

  testRI32(a: i32, imm: i32): void {
    this.rex(false, 0, 0, a, false);
    this.b1(0xf7);
    this.modrm(3, 0, a);
    this.i32le(imm);
  }

  setccR(cc: i32, dst: i32): void {
    this.rex(false, 0, 0, dst, dst >= 4);
    this.b2(0x0f, 0x90 + (cc & 15));
    this.modrm(3, 0, dst);
  }

  cmovccRR64(cc: i32, dst: i32, src: i32): void {
    this.rex(true, dst, 0, src, false);
    this.b2(0x0f, 0x40 + (cc & 15));
    this.modrm(3, dst, src);
  }

  cmovccRR32(cc: i32, dst: i32, src: i32): void {
    this.rex(false, dst, 0, src, false);
    this.b2(0x0f, 0x40 + (cc & 15));
    this.modrm(3, dst, src);
  }

  // ─── Control flow & stack ──────────────────────────────────────────────────
  jmpLabel(lbl: i32): void {
    this.b1(0xe9);
    let off = this.pos();
    this.i32le(0);
    this.addFixup(off, lbl, 0);
  }

  jccLabel(cc: i32, lbl: i32): void {
    this.b2(0x0f, 0x80 + (cc & 15));
    let off = this.pos();
    this.i32le(0);
    this.addFixup(off, lbl, 0);
  }

  callLabel(lbl: i32): void {
    this.b1(0xe8);
    let off = this.pos();
    this.i32le(0);
    this.addFixup(off, lbl, 0);
  }

  callSym(symIdx: i32): void {
    this.b1(0xe8);
    let off = this.pos();
    this.i32le(0);
    this.addReloc(off, symIdx, R_X86_64_PLT32, -4 as i64);
  }

  callR64(reg: i32): void {
    this.rex(false, 0, 0, reg, false);
    this.b1(0xff);
    this.modrm(3, 2, reg);
  }

  jmpR64(reg: i32): void {
    this.rex(false, 0, 0, reg, false);
    this.b1(0xff);
    this.modrm(3, 4, reg);
  }

  pushR(reg: i32): void {
    this.rex(false, 0, 0, reg, false);
    this.b1(0x50 + (reg & 7));
  }

  popR(reg: i32): void {
    this.rex(false, 0, 0, reg, false);
    this.b1(0x58 + (reg & 7));
  }

  ret(): void { this.b1(0xc3); }
  nop(): void { this.b1(0x90); }
  pause(): void { this.b2(0xf3, 0x90); }
  ud2(): void { this.b2(0x0f, 0x0b); }
  syscall(): void { this.b2(0x0f, 0x05); }
  mfence(): void { this.b3(0x0f, 0xae, 0xf0); }
  lfence(): void { this.b3(0x0f, 0xae, 0xe8); }
  sfence(): void { this.b3(0x0f, 0xae, 0xf8); }
  cpuid(): void { this.b2(0x0f, 0xa2); }
  rdtsc(): void { this.b2(0x0f, 0x31); }
  cld(): void { this.b1(0xfc); }
  std(): void { this.b1(0xfd); }
  repMovsb(): void { this.b2(0xf3, 0xa4); }
  repStosb(): void { this.b2(0xf3, 0xaa); }

  // ─── Atomics (LOCK prefix) ─────────────────────────────────────────────────
  lockXaddMR32(base: i32, idx: i32, src: i32): void {
    this.b1(0xf0);
    this.rex(false, src, idx, base, false);
    this.b2(0x0f, 0xc1);
    this.emitMemSIB(src, base, idx, 0, 0);
  }

  lockXaddMR64(base: i32, idx: i32, src: i32): void {
    this.b1(0xf0);
    this.rex(true, src, idx, base, false);
    this.b2(0x0f, 0xc1);
    this.emitMemSIB(src, base, idx, 0, 0);
  }

  xchgMR32(base: i32, idx: i32, src: i32): void {
    this.rex(false, src, idx, base, false);
    this.b1(0x87);
    this.emitMemSIB(src, base, idx, 0, 0);
  }

  xchgMR64(base: i32, idx: i32, src: i32): void {
    this.rex(true, src, idx, base, false);
    this.b1(0x87);
    this.emitMemSIB(src, base, idx, 0, 0);
  }

  // Compares [base + idx] against EAX/RAX; if equal writes src.
  lockCmpxchgMR32(base: i32, idx: i32, src: i32): void {
    this.b1(0xf0);
    this.rex(false, src, idx, base, false);
    this.b2(0x0f, 0xb1);
    this.emitMemSIB(src, base, idx, 0, 0);
  }

  lockCmpxchgMR64(base: i32, idx: i32, src: i32): void {
    this.b1(0xf0);
    this.rex(true, src, idx, base, false);
    this.b2(0x0f, 0xb1);
    this.emitMemSIB(src, base, idx, 0, 0);
  }

  // ─── SSE2 Scalar Float Ops ─────────────────────────────────────────────────
  private sseRR(pfx: i32, op2: i32, dst: i32, src: i32): void {
    if (pfx != 0) this.b1(pfx);
    this.rex(false, dst, 0, src, false);
    this.b2(0x0f, op2);
    this.modrm(3, dst, src);
  }

  private sseRM(pfx: i32, op2: i32, dst: i32, base: i32, disp: i32): void {
    if (pfx != 0) this.b1(pfx);
    this.rex(false, dst, 0, base, false);
    this.b2(0x0f, op2);
    this.emitMem(dst, base, disp);
  }

  private sseMR(pfx: i32, op2: i32, base: i32, disp: i32, src: i32): void {
    if (pfx != 0) this.b1(pfx);
    this.rex(false, src, 0, base, false);
    this.b2(0x0f, op2);
    this.emitMem(src, base, disp);
  }

  private sseRMSIB(pfx: i32, op2: i32, dst: i32, base: i32, idx: i32, scaleLog2: i32, disp: i32): void {
    if (pfx != 0) this.b1(pfx);
    this.rex(false, dst, idx, base, false);
    this.b2(0x0f, op2);
    this.emitMemSIB(dst, base, idx, scaleLog2, disp);
  }

  private sseMRSIB(pfx: i32, op2: i32, base: i32, idx: i32, scaleLog2: i32, disp: i32, src: i32): void {
    if (pfx != 0) this.b1(pfx);
    this.rex(false, src, idx, base, false);
    this.b2(0x0f, op2);
    this.emitMemSIB(src, base, idx, scaleLog2, disp);
  }

  movsdXX(dst: i32, src: i32): void { if (dst != src) this.sseRR(0xf2, 0x10, dst, src); }
  movssXX(dst: i32, src: i32): void { if (dst != src) this.sseRR(0xf3, 0x10, dst, src); }

  movsdXM(dst: i32, base: i32, disp: i32): void { this.sseRM(0xf2, 0x10, dst, base, disp); }
  movsdMX(base: i32, disp: i32, src: i32): void { this.sseMR(0xf2, 0x11, base, disp, src); }
  movssXM(dst: i32, base: i32, disp: i32): void { this.sseRM(0xf3, 0x10, dst, base, disp); }
  movssMX(base: i32, disp: i32, src: i32): void { this.sseMR(0xf3, 0x11, base, disp, src); }

  movsdXMSIB(dst: i32, base: i32, idx: i32, scaleLog2: i32, disp: i32): void { this.sseRMSIB(0xf2, 0x10, dst, base, idx, scaleLog2, disp); }
  movsdMXSIB(base: i32, idx: i32, scaleLog2: i32, disp: i32, src: i32): void { this.sseMRSIB(0xf2, 0x11, base, idx, scaleLog2, disp, src); }
  movssXMSIB(dst: i32, base: i32, idx: i32, scaleLog2: i32, disp: i32): void { this.sseRMSIB(0xf3, 0x10, dst, base, idx, scaleLog2, disp); }
  movssMXSIB(base: i32, idx: i32, scaleLog2: i32, disp: i32, src: i32): void { this.sseMRSIB(0xf3, 0x11, base, idx, scaleLog2, disp, src); }

  movsdLoadRipSym(dst: i32, symIdx: i32, symAddend: i64): void {
    this.b1(0xf2);
    this.rex(false, dst, 0, 0, false);
    this.b2(0x0f, 0x10);
    this.emitRipSymDisp(dst, symIdx, symAddend);
  }

  movsdStoreRipSym(symIdx: i32, symAddend: i64, src: i32): void {
    this.b1(0xf2);
    this.rex(false, src, 0, 0, false);
    this.b2(0x0f, 0x11);
    this.emitRipSymDisp(src, symIdx, symAddend);
  }

  movssLoadRipSym(dst: i32, symIdx: i32, symAddend: i64): void {
    this.b1(0xf3);
    this.rex(false, dst, 0, 0, false);
    this.b2(0x0f, 0x10);
    this.emitRipSymDisp(dst, symIdx, symAddend);
  }

  movssStoreRipSym(symIdx: i32, symAddend: i64, src: i32): void {
    this.b1(0xf3);
    this.rex(false, src, 0, 0, false);
    this.b2(0x0f, 0x11);
    this.emitRipSymDisp(src, symIdx, symAddend);
  }

  addsdXX(dst: i32, src: i32): void { this.sseRR(0xf2, 0x58, dst, src); }
  subsdXX(dst: i32, src: i32): void { this.sseRR(0xf2, 0x5c, dst, src); }
  mulsdXX(dst: i32, src: i32): void { this.sseRR(0xf2, 0x59, dst, src); }
  divsdXX(dst: i32, src: i32): void { this.sseRR(0xf2, 0x5e, dst, src); }
  sqrtsdXX(dst: i32, src: i32): void { this.sseRR(0xf2, 0x51, dst, src); }
  minsdXX(dst: i32, src: i32): void { this.sseRR(0xf2, 0x5d, dst, src); }
  maxsdXX(dst: i32, src: i32): void { this.sseRR(0xf2, 0x5f, dst, src); }
  ucomisdXX(a: i32, b: i32): void { this.sseRR(0x66, 0x2e, a, b); }

  addssXX(dst: i32, src: i32): void { this.sseRR(0xf3, 0x58, dst, src); }
  subssXX(dst: i32, src: i32): void { this.sseRR(0xf3, 0x5c, dst, src); }
  mulssXX(dst: i32, src: i32): void { this.sseRR(0xf3, 0x59, dst, src); }
  divssXX(dst: i32, src: i32): void { this.sseRR(0xf3, 0x5e, dst, src); }
  sqrtssXX(dst: i32, src: i32): void { this.sseRR(0xf3, 0x51, dst, src); }
  minssXX(dst: i32, src: i32): void { this.sseRR(0xf3, 0x5d, dst, src); }
  maxssXX(dst: i32, src: i32): void { this.sseRR(0xf3, 0x5f, dst, src); }
  ucomissXX(a: i32, b: i32): void { this.sseRR(0, 0x2e, a, b); }

  xorpdXX(dst: i32, src: i32): void { this.sseRR(0x66, 0x57, dst, src); }
  andpdXX(dst: i32, src: i32): void { this.sseRR(0x66, 0x54, dst, src); }
  orpdXX(dst: i32, src: i32): void { this.sseRR(0x66, 0x56, dst, src); }
  xorpsXX(dst: i32, src: i32): void { this.sseRR(0, 0x57, dst, src); }
  andpsXX(dst: i32, src: i32): void { this.sseRR(0, 0x54, dst, src); }
  orpsXX(dst: i32, src: i32): void { this.sseRR(0, 0x56, dst, src); }

  cvtsd2ssXX(dst: i32, src: i32): void { this.sseRR(0xf2, 0x5a, dst, src); }
  cvtss2sdXX(dst: i32, src: i32): void { this.sseRR(0xf3, 0x5a, dst, src); }

  // SSE4.1 ROUNDSD / ROUNDSS (mode: 0=nearest, 1=floor, 2=ceil, 3=trunc)
  roundsdXXI(dst: i32, src: i32, mode: i32): void {
    this.b1(0x66);
    this.rex(false, dst, 0, src, false);
    this.b3(0x0f, 0x3a, 0x0b);
    this.modrm(3, dst, src);
    this.b1(mode & 3);
  }

  roundssXXI(dst: i32, src: i32, mode: i32): void {
    this.b1(0x66);
    this.rex(false, dst, 0, src, false);
    this.b3(0x0f, 0x3a, 0x0a);
    this.modrm(3, dst, src);
    this.b1(mode & 3);
  }

  // GPR <-> XMM moves (movq / movd)
  movqXR(dstXmm: i32, srcGpr: i32): void {
    this.b1(0x66);
    this.rex(true, dstXmm, 0, srcGpr, false);
    this.b2(0x0f, 0x6e);
    this.modrm(3, dstXmm, srcGpr);
  }

  movqRX(dstGpr: i32, srcXmm: i32): void {
    this.b1(0x66);
    this.rex(true, srcXmm, 0, dstGpr, false);
    this.b2(0x0f, 0x7e);
    this.modrm(3, srcXmm, dstGpr);
  }

  movdXR(dstXmm: i32, srcGpr: i32): void {
    this.b1(0x66);
    this.rex(false, dstXmm, 0, srcGpr, false);
    this.b2(0x0f, 0x6e);
    this.modrm(3, dstXmm, srcGpr);
  }

  movdRX(dstGpr: i32, srcXmm: i32): void {
    this.b1(0x66);
    this.rex(false, srcXmm, 0, dstGpr, false);
    this.b2(0x0f, 0x7e);
    this.modrm(3, srcXmm, dstGpr);
  }

  // Integer <-> float conversions
  cvtsi2sdXR64(dstXmm: i32, srcGpr: i32): void {
    this.b1(0xf2);
    this.rex(true, dstXmm, 0, srcGpr, false);
    this.b2(0x0f, 0x2a);
    this.modrm(3, dstXmm, srcGpr);
  }

  cvtsi2sdXR32(dstXmm: i32, srcGpr: i32): void {
    this.b1(0xf2);
    this.rex(false, dstXmm, 0, srcGpr, false);
    this.b2(0x0f, 0x2a);
    this.modrm(3, dstXmm, srcGpr);
  }

  cvttsd2siRX64(dstGpr: i32, srcXmm: i32): void {
    this.b1(0xf2);
    this.rex(true, dstGpr, 0, srcXmm, false);
    this.b2(0x0f, 0x2c);
    this.modrm(3, dstGpr, srcXmm);
  }

  cvttsd2siRX32(dstGpr: i32, srcXmm: i32): void {
    this.b1(0xf2);
    this.rex(false, dstGpr, 0, srcXmm, false);
    this.b2(0x0f, 0x2c);
    this.modrm(3, dstGpr, srcXmm);
  }

  cvtsi2ssXR64(dstXmm: i32, srcGpr: i32): void {
    this.b1(0xf3);
    this.rex(true, dstXmm, 0, srcGpr, false);
    this.b2(0x0f, 0x2a);
    this.modrm(3, dstXmm, srcGpr);
  }

  cvtsi2ssXR32(dstXmm: i32, srcGpr: i32): void {
    this.b1(0xf3);
    this.rex(false, dstXmm, 0, srcGpr, false);
    this.b2(0x0f, 0x2a);
    this.modrm(3, dstXmm, srcGpr);
  }

  cvttss2siRX64(dstGpr: i32, srcXmm: i32): void {
    this.b1(0xf3);
    this.rex(true, dstGpr, 0, srcXmm, false);
    this.b2(0x0f, 0x2c);
    this.modrm(3, dstGpr, srcXmm);
  }

  cvttss2siRX32(dstGpr: i32, srcXmm: i32): void {
    this.b1(0xf3);
    this.rex(false, dstGpr, 0, srcXmm, false);
    this.b2(0x0f, 0x2c);
    this.modrm(3, dstGpr, srcXmm);
  }

  // ─── 128-bit SSE2 / SSE3 / SSSE3 / SSE4.1 Packed Vector Ops ────────────────
  private sseRRI(pfx: i32, op2: i32, dst: i32, src: i32, imm: i32): void {
    if (pfx != 0) this.b1(pfx);
    this.rex(false, dst, 0, src, false);
    this.b2(0x0f, op2);
    this.modrm(3, dst, src);
    this.b1(imm & 0xff);
  }

  private sse38RR(pfx: i32, op3: i32, dst: i32, src: i32): void {
    if (pfx != 0) this.b1(pfx);
    this.rex(false, dst, 0, src, false);
    this.b3(0x0f, 0x38, op3);
    this.modrm(3, dst, src);
  }

  private sse3aRRI(pfx: i32, op3: i32, dst: i32, src: i32, imm: i32): void {
    if (pfx != 0) this.b1(pfx);
    this.rex(false, dst, 0, src, false);
    this.b3(0x0f, 0x3a, op3);
    this.modrm(3, dst, src);
    this.b1(imm & 0xff);
  }

  // Unaligned 128-bit loads / stores / moves
  movdquXX(dst: i32, src: i32): void { if (dst != src) this.sseRR(0xf3, 0x6f, dst, src); }
  movdquXM(dst: i32, base: i32, disp: i32): void { this.sseRM(0xf3, 0x6f, dst, base, disp); }
  movdquMX(base: i32, disp: i32, src: i32): void { this.sseMR(0xf3, 0x7f, base, disp, src); }
  movdquXMSIB(dst: i32, base: i32, idx: i32, scaleLog2: i32, disp: i32): void { this.sseRMSIB(0xf3, 0x6f, dst, base, idx, scaleLog2, disp); }
  movdquMXSIB(base: i32, idx: i32, scaleLog2: i32, disp: i32, src: i32): void { this.sseMRSIB(0xf3, 0x7f, base, idx, scaleLog2, disp, src); }

  movupsXX(dst: i32, src: i32): void { if (dst != src) this.sseRR(0, 0x10, dst, src); }
  movupsXM(dst: i32, base: i32, disp: i32): void { this.sseRM(0, 0x10, dst, base, disp); }
  movupsMX(base: i32, disp: i32, src: i32): void { this.sseMR(0, 0x11, base, disp, src); }
  movupsXMSIB(dst: i32, base: i32, idx: i32, scaleLog2: i32, disp: i32): void { this.sseRMSIB(0, 0x10, dst, base, idx, scaleLog2, disp); }
  movupsMXSIB(base: i32, idx: i32, scaleLog2: i32, disp: i32, src: i32): void { this.sseMRSIB(0, 0x11, base, idx, scaleLog2, disp, src); }

  movupdXX(dst: i32, src: i32): void { if (dst != src) this.sseRR(0x66, 0x10, dst, src); }
  movupdXM(dst: i32, base: i32, disp: i32): void { this.sseRM(0x66, 0x10, dst, base, disp); }
  movupdMX(base: i32, disp: i32, src: i32): void { this.sseMR(0x66, 0x11, base, disp, src); }
  movupdXMSIB(dst: i32, base: i32, idx: i32, scaleLog2: i32, disp: i32): void { this.sseRMSIB(0x66, 0x10, dst, base, idx, scaleLog2, disp); }
  movupdMXSIB(base: i32, idx: i32, scaleLog2: i32, disp: i32, src: i32): void { this.sseMRSIB(0x66, 0x11, base, idx, scaleLog2, disp, src); }

  // Packed f32x4 (SSE / SSE3 / SSE4.1)
  addpsXX(dst: i32, src: i32): void { this.sseRR(0, 0x58, dst, src); }
  subpsXX(dst: i32, src: i32): void { this.sseRR(0, 0x5c, dst, src); }
  mulpsXX(dst: i32, src: i32): void { this.sseRR(0, 0x59, dst, src); }
  divpsXX(dst: i32, src: i32): void { this.sseRR(0, 0x5e, dst, src); }
  minpsXX(dst: i32, src: i32): void { this.sseRR(0, 0x5d, dst, src); }
  maxpsXX(dst: i32, src: i32): void { this.sseRR(0, 0x5f, dst, src); }
  sqrtpsXX(dst: i32, src: i32): void { this.sseRR(0, 0x51, dst, src); }
  andnpsXX(dst: i32, src: i32): void { this.sseRR(0, 0x55, dst, src); }
  cmppsXXI(dst: i32, src: i32, pred: i32): void { this.sseRRI(0, 0xc2, dst, src, pred); }
  shufpsXXI(dst: i32, src: i32, imm: i32): void { this.sseRRI(0, 0xc6, dst, src, imm); }
  haddpsXX(dst: i32, src: i32): void { this.sseRR(0xf2, 0x7c, dst, src); }
  dppsXXI(dst: i32, src: i32, imm: i32): void { this.sse3aRRI(0x66, 0x40, dst, src, imm); }
  roundpsXXI(dst: i32, src: i32, mode: i32): void { this.sse3aRRI(0x66, 0x08, dst, src, mode & 3); }

  // Packed f64x2 (SSE2 / SSE3 / SSE4.1)
  addpdXX(dst: i32, src: i32): void { this.sseRR(0x66, 0x58, dst, src); }
  subpdXX(dst: i32, src: i32): void { this.sseRR(0x66, 0x5c, dst, src); }
  mulpdXX(dst: i32, src: i32): void { this.sseRR(0x66, 0x59, dst, src); }
  divpdXX(dst: i32, src: i32): void { this.sseRR(0x66, 0x5e, dst, src); }
  minpdXX(dst: i32, src: i32): void { this.sseRR(0x66, 0x5d, dst, src); }
  maxpdXX(dst: i32, src: i32): void { this.sseRR(0x66, 0x5f, dst, src); }
  sqrtpdXX(dst: i32, src: i32): void { this.sseRR(0x66, 0x51, dst, src); }
  andnpdXX(dst: i32, src: i32): void { this.sseRR(0x66, 0x55, dst, src); }
  cmppdXXI(dst: i32, src: i32, pred: i32): void { this.sseRRI(0x66, 0xc2, dst, src, pred); }
  shufpdXXI(dst: i32, src: i32, imm: i32): void { this.sseRRI(0x66, 0xc6, dst, src, imm); }
  haddpdXX(dst: i32, src: i32): void { this.sseRR(0x66, 0x7c, dst, src); }
  roundpdXXI(dst: i32, src: i32, mode: i32): void { this.sse3aRRI(0x66, 0x09, dst, src, mode & 3); }

  // Packed i32x4 / v128 bitwise (SSE2 / SSSE3 / SSE4.1)
  padddXX(dst: i32, src: i32): void { this.sseRR(0x66, 0xfe, dst, src); }
  psubdXX(dst: i32, src: i32): void { this.sseRR(0x66, 0xfa, dst, src); }
  pmulldXX(dst: i32, src: i32): void { this.sse38RR(0x66, 0x40, dst, src); }
  pminsdXX(dst: i32, src: i32): void { this.sse38RR(0x66, 0x39, dst, src); }
  pmaxsdXX(dst: i32, src: i32): void { this.sse38RR(0x66, 0x3d, dst, src); }
  pabsdXX(dst: i32, src: i32): void { this.sse38RR(0x66, 0x1e, dst, src); }
  pandXX(dst: i32, src: i32): void { this.sseRR(0x66, 0xdb, dst, src); }
  pandnXX(dst: i32, src: i32): void { this.sseRR(0x66, 0xdf, dst, src); }
  porXX(dst: i32, src: i32): void { this.sseRR(0x66, 0xeb, dst, src); }
  pxorXX(dst: i32, src: i32): void { this.sseRR(0x66, 0xef, dst, src); }
  pcmpeqdXX(dst: i32, src: i32): void { this.sseRR(0x66, 0x76, dst, src); }
  pcmpgtdXX(dst: i32, src: i32): void { this.sseRR(0x66, 0x66, dst, src); }
  pshufdXXI(dst: i32, src: i32, imm: i32): void { this.sseRRI(0x66, 0x70, dst, src, imm); }

  // Lane unpack / move helpers
  movhlpsXX(dst: i32, src: i32): void { this.sseRR(0, 0x12, dst, src); }
  movlhpsXX(dst: i32, src: i32): void { this.sseRR(0, 0x16, dst, src); }
  unpcklpsXX(dst: i32, src: i32): void { this.sseRR(0, 0x14, dst, src); }
  unpckhpsXX(dst: i32, src: i32): void { this.sseRR(0, 0x15, dst, src); }
  unpcklpdXX(dst: i32, src: i32): void { this.sseRR(0x66, 0x14, dst, src); }
  unpckhpdXX(dst: i32, src: i32): void { this.sseRR(0x66, 0x15, dst, src); }

  // SSE4.1 integer lane extract / insert
  pextrdRXI(dstGpr: i32, srcXmm: i32, lane: i32): void {
    this.b1(0x66);
    this.rex(false, srcXmm, 0, dstGpr, false);
    this.b3(0x0f, 0x3a, 0x16);
    this.modrm(3, srcXmm, dstGpr);
    this.b1(lane & 3);
  }

  pinsrdXRI(dstXmm: i32, srcGpr: i32, lane: i32): void {
    this.b1(0x66);
    this.rex(false, dstXmm, 0, srcGpr, false);
    this.b3(0x0f, 0x3a, 0x22);
    this.modrm(3, dstXmm, srcGpr);
    this.b1(lane & 3);
  }

  pextrqRXI(dstGpr: i32, srcXmm: i32, lane: i32): void {
    this.b1(0x66);
    this.rex(true, srcXmm, 0, dstGpr, false);
    this.b3(0x0f, 0x3a, 0x16);
    this.modrm(3, srcXmm, dstGpr);
    this.b1(lane & 1);
  }

  pinsrqXRI(dstXmm: i32, srcGpr: i32, lane: i32): void {
    this.b1(0x66);
    this.rex(true, dstXmm, 0, srcGpr, false);
    this.b3(0x0f, 0x3a, 0x22);
    this.modrm(3, dstXmm, srcGpr);
    this.b1(lane & 1);
  }

  // Additional SSE2 / SSE4.1 128-bit integer ops (i8x16, i16x8, i64x2, u32x4)
  paddbXX(dst: i32, src: i32): void { this.sseRR(0x66, 0xfc, dst, src); }
  psubbXX(dst: i32, src: i32): void { this.sseRR(0x66, 0xf8, dst, src); }
  pminsbXX(dst: i32, src: i32): void { this.sse38RR(0x66, 0x38, dst, src); }
  pmaxsbXX(dst: i32, src: i32): void { this.sse38RR(0x66, 0x3c, dst, src); }
  pcmpeqbXX(dst: i32, src: i32): void { this.sseRR(0x66, 0x74, dst, src); }
  pcmpgtbXX(dst: i32, src: i32): void { this.sseRR(0x66, 0x64, dst, src); }

  paddwXX(dst: i32, src: i32): void { this.sseRR(0x66, 0xfd, dst, src); }
  psubwXX(dst: i32, src: i32): void { this.sseRR(0x66, 0xf9, dst, src); }
  pmullwXX(dst: i32, src: i32): void { this.sseRR(0x66, 0xd5, dst, src); }
  pminswXX(dst: i32, src: i32): void { this.sseRR(0x66, 0xea, dst, src); }
  pmaxswXX(dst: i32, src: i32): void { this.sseRR(0x66, 0xee, dst, src); }
  pcmpeqwXX(dst: i32, src: i32): void { this.sseRR(0x66, 0x75, dst, src); }
  pcmpgtwXX(dst: i32, src: i32): void { this.sseRR(0x66, 0x65, dst, src); }

  paddqXX(dst: i32, src: i32): void { this.sseRR(0x66, 0xd4, dst, src); }
  psubqXX(dst: i32, src: i32): void { this.sseRR(0x66, 0xfb, dst, src); }
  pmuludqXX(dst: i32, src: i32): void { this.sseRR(0x66, 0xf4, dst, src); }
  pcmpeqqXX(dst: i32, src: i32): void { this.sse38RR(0x66, 0x29, dst, src); }
  pcmpgtqXX(dst: i32, src: i32): void { this.sse38RR(0x66, 0x37, dst, src); }

  pminudXX(dst: i32, src: i32): void { this.sse38RR(0x66, 0x3b, dst, src); }
  pmaxudXX(dst: i32, src: i32): void { this.sse38RR(0x66, 0x3f, dst, src); }

  punpcklbwXX(dst: i32, src: i32): void { this.sseRR(0x66, 0x60, dst, src); }
  punpcklwdXX(dst: i32, src: i32): void { this.sseRR(0x66, 0x61, dst, src); }
  punpcklqdqXX(dst: i32, src: i32): void { this.sseRR(0x66, 0x6c, dst, src); }

  private sseShiftImm(op2: i32, ext: i32, dst: i32, imm: i32): void {
    this.b1(0x66);
    this.rex(false, 0, 0, dst, false);
    this.b2(0x0f, op2);
    this.modrm(3, ext, dst);
    this.b1(imm & 0xff);
  }
  psrlwXXI(dst: i32, imm: i32): void { this.sseShiftImm(0x71, 2, dst, imm); }
  psllwXXI(dst: i32, imm: i32): void { this.sseShiftImm(0x71, 6, dst, imm); }
  psrlqXXI(dst: i32, imm: i32): void { this.sseShiftImm(0x73, 2, dst, imm); }
  psllqXXI(dst: i32, imm: i32): void { this.sseShiftImm(0x73, 6, dst, imm); }
  psrldqXXI(dst: i32, bytes: i32): void { this.sseShiftImm(0x73, 3, dst, bytes); }

  pextrbRXI(dstGpr: i32, srcXmm: i32, lane: i32): void {
    this.b1(0x66);
    this.rex(false, srcXmm, 0, dstGpr, false);
    this.b3(0x0f, 0x3a, 0x14);
    this.modrm(3, srcXmm, dstGpr);
    this.b1(lane & 15);
  }

  pextrwRXI(dstGpr: i32, srcXmm: i32, lane: i32): void {
    this.b1(0x66);
    this.rex(false, srcXmm, 0, dstGpr, false);
    this.b3(0x0f, 0x3a, 0x15);
    this.modrm(3, srcXmm, dstGpr);
    this.b1(lane & 7);
  }

  pinsrbXRI(dstXmm: i32, srcGpr: i32, lane: i32): void {
    this.b1(0x66);
    this.rex(false, dstXmm, 0, srcGpr, false);
    this.b3(0x0f, 0x3a, 0x20);
    this.modrm(3, dstXmm, srcGpr);
    this.b1(lane & 15);
  }

  pinsrwXRI(dstXmm: i32, srcGpr: i32, lane: i32): void {
    this.b1(0x66);
    this.rex(false, dstXmm, 0, srcGpr, false);
    this.b2(0x0f, 0xc4);
    this.modrm(3, dstXmm, srcGpr);
    this.b1(lane & 7);
  }

  // ─── AVX / AVX2 / FMA 256-Bit VEX Encodings ──────────────────────────────
  // pp: 0=none, 1=0x66, 2=0xf3, 3=0xf2
  // mmmm: 1=0x0f, 2=0x0f38, 3=0x0f3a
  private vex3(r: i32, x: i32, b: i32, mmmm: i32, w: i32, vvvv: i32, l: i32, pp: i32): void {
    let rInv = 0 if ((r & 8) != 0) else 1;
    let xInv = 0 if ((x & 8) != 0) else 1;
    let bInv = 0 if ((b & 8) != 0) else 1;
    let byte1 = (rInv << 7) | (xInv << 6) | (bInv << 5) | (mmmm & 0x1f);
    let vInv = (vvvv ^ 0xf) & 0xf;
    let byte2 = ((w & 1) << 7) | (vInv << 3) | ((l & 1) << 2) | (pp & 3);
    this.b3(0xc4, byte1, byte2);
  }

  private vex3RR(pp: i32, mmmm: i32, w: i32, l: i32, vvvv: i32, reg: i32, rm: i32, op: i32): void {
    this.vex3(reg, 0, rm, mmmm, w, vvvv, l, pp);
    this.b1(op);
    this.modrm(3, reg, rm);
  }

  private vex3RRI(pp: i32, mmmm: i32, w: i32, l: i32, vvvv: i32, reg: i32, rm: i32, op: i32, imm: i32): void {
    this.vex3RR(pp, mmmm, w, l, vvvv, reg, rm, op);
    this.b1(imm & 0xff);
  }

  private vex3RM(pp: i32, mmmm: i32, w: i32, l: i32, vvvv: i32, reg: i32, base: i32, disp: i32, op: i32): void {
    this.vex3(reg, 0, base, mmmm, w, vvvv, l, pp);
    this.b1(op);
    this.emitMem(reg, base, disp);
  }

  private vex3RMSIB(pp: i32, mmmm: i32, w: i32, l: i32, vvvv: i32, reg: i32, base: i32, idx: i32, scaleLog2: i32, disp: i32, op: i32): void {
    this.vex3(reg, idx, base, mmmm, w, vvvv, l, pp);
    this.b1(op);
    this.emitMemSIB(reg, base, idx, scaleLog2, disp);
  }

  vzeroupper(): void {
    this.b3(0xc5, 0xf8, 0x77);
  }

  // 256-bit unaligned loads / stores / moves
  vmovdquYY(dst: i32, src: i32): void { if (dst != src) this.vex3RR(2, 1, 0, 1, 0, dst, src, 0x6f); }
  vmovdquYM(dst: i32, base: i32, disp: i32): void { this.vex3RM(2, 1, 0, 1, 0, dst, base, disp, 0x6f); }
  vmovdquMY(base: i32, disp: i32, src: i32): void { this.vex3RM(2, 1, 0, 1, 0, src, base, disp, 0x7f); }
  vmovdquYMSIB(dst: i32, base: i32, idx: i32, scaleLog2: i32, disp: i32): void { this.vex3RMSIB(2, 1, 0, 1, 0, dst, base, idx, scaleLog2, disp, 0x6f); }
  vmovdquMYSIB(base: i32, idx: i32, scaleLog2: i32, disp: i32, src: i32): void { this.vex3RMSIB(2, 1, 0, 1, 0, src, base, idx, scaleLog2, disp, 0x7f); }

  // 128-bit VEX unaligned loads / stores / moves (avoids AVX-SSE transition stalls)
  vmovdquXX(dst: i32, src: i32): void { if (dst != src) this.vex3RR(2, 1, 0, 0, 0, dst, src, 0x6f); }
  vmovdquXM(dst: i32, base: i32, disp: i32): void { this.vex3RM(2, 1, 0, 0, 0, dst, base, disp, 0x6f); }
  vmovdquMX(base: i32, disp: i32, src: i32): void { this.vex3RM(2, 1, 0, 0, 0, src, base, disp, 0x7f); }
  vmovdquXMSIB(dst: i32, base: i32, idx: i32, scaleLog2: i32, disp: i32): void { this.vex3RMSIB(2, 1, 0, 0, 0, dst, base, idx, scaleLog2, disp, 0x6f); }
  vmovdquMXSIB(base: i32, idx: i32, scaleLog2: i32, disp: i32, src: i32): void { this.vex3RMSIB(2, 1, 0, 0, 0, src, base, idx, scaleLog2, disp, 0x7f); }

  vmovupsYY(dst: i32, src: i32): void { if (dst != src) this.vex3RR(0, 1, 0, 1, 0, dst, src, 0x10); }
  vmovupsYM(dst: i32, base: i32, disp: i32): void { this.vex3RM(0, 1, 0, 1, 0, dst, base, disp, 0x10); }
  vmovupsMY(base: i32, disp: i32, src: i32): void { this.vex3RM(0, 1, 0, 1, 0, src, base, disp, 0x11); }
  vmovupsYMSIB(dst: i32, base: i32, idx: i32, scaleLog2: i32, disp: i32): void { this.vex3RMSIB(0, 1, 0, 1, 0, dst, base, idx, scaleLog2, disp, 0x10); }
  vmovupsMYSIB(base: i32, idx: i32, scaleLog2: i32, disp: i32, src: i32): void { this.vex3RMSIB(0, 1, 0, 1, 0, src, base, idx, scaleLog2, disp, 0x11); }

  // 256-bit packed f32x8 (AVX / FMA)
  vaddpsYYY(dst: i32, a: i32, b: i32): void { this.vex3RR(0, 1, 0, 1, a, dst, b, 0x58); }
  vsubpsYYY(dst: i32, a: i32, b: i32): void { this.vex3RR(0, 1, 0, 1, a, dst, b, 0x5c); }
  vmulpsYYY(dst: i32, a: i32, b: i32): void { this.vex3RR(0, 1, 0, 1, a, dst, b, 0x59); }
  vdivpsYYY(dst: i32, a: i32, b: i32): void { this.vex3RR(0, 1, 0, 1, a, dst, b, 0x5e); }
  vminpsYYY(dst: i32, a: i32, b: i32): void { this.vex3RR(0, 1, 0, 1, a, dst, b, 0x5d); }
  vmaxpsYYY(dst: i32, a: i32, b: i32): void { this.vex3RR(0, 1, 0, 1, a, dst, b, 0x5f); }
  vaddpsYYMSIB(dst: i32, a: i32, base: i32, idx: i32, scaleLog2: i32, disp: i32): void { this.vex3RMSIB(0, 1, 0, 1, a, dst, base, idx, scaleLog2, disp, 0x58); }
  vsubpsYYMSIB(dst: i32, a: i32, base: i32, idx: i32, scaleLog2: i32, disp: i32): void { this.vex3RMSIB(0, 1, 0, 1, a, dst, base, idx, scaleLog2, disp, 0x5c); }
  vmulpsYYMSIB(dst: i32, a: i32, base: i32, idx: i32, scaleLog2: i32, disp: i32): void { this.vex3RMSIB(0, 1, 0, 1, a, dst, base, idx, scaleLog2, disp, 0x59); }
  vdivpsYYMSIB(dst: i32, a: i32, base: i32, idx: i32, scaleLog2: i32, disp: i32): void { this.vex3RMSIB(0, 1, 0, 1, a, dst, base, idx, scaleLog2, disp, 0x5e); }
  vminpsYYMSIB(dst: i32, a: i32, base: i32, idx: i32, scaleLog2: i32, disp: i32): void { this.vex3RMSIB(0, 1, 0, 1, a, dst, base, idx, scaleLog2, disp, 0x5d); }
  vmaxpsYYMSIB(dst: i32, a: i32, base: i32, idx: i32, scaleLog2: i32, disp: i32): void { this.vex3RMSIB(0, 1, 0, 1, a, dst, base, idx, scaleLog2, disp, 0x5f); }
  vandpsYYY(dst: i32, a: i32, b: i32): void { this.vex3RR(0, 1, 0, 1, a, dst, b, 0x54); }
  vorpsYYY(dst: i32, a: i32, b: i32): void { this.vex3RR(0, 1, 0, 1, a, dst, b, 0x56); }
  vxorpsYYY(dst: i32, a: i32, b: i32): void { this.vex3RR(0, 1, 0, 1, a, dst, b, 0x57); }
  vcmppsYYYI(dst: i32, a: i32, b: i32, pred: i32): void { this.vex3RRI(0, 1, 0, 1, a, dst, b, 0xc2, pred); }
  vblendvpsYYYY(dst: i32, a: i32, b: i32, mask: i32): void { this.vex3RRI(1, 3, 0, 1, a, dst, b, 0x4a, (mask & 0xf) << 4); }
  vfmadd231psYYY(dst: i32, a: i32, b: i32): void { this.vex3RR(1, 2, 0, 1, a, dst, b, 0xb8); }
  vfmadd132psYYY(dst: i32, a: i32, b: i32): void { this.vex3RR(1, 2, 0, 1, a, dst, b, 0x98); }
  vfmadd213psYYY(dst: i32, a: i32, b: i32): void { this.vex3RR(1, 2, 0, 1, a, dst, b, 0xa8); }
  vfmadd231psYYMSIB(dst: i32, a: i32, base: i32, idx: i32, scaleLog2: i32, disp: i32): void { this.vex3RMSIB(1, 2, 0, 1, a, dst, base, idx, scaleLog2, disp, 0xb8); }

  // 256-bit packed f64x4 (AVX / FMA)
  vaddpdYYY(dst: i32, a: i32, b: i32): void { this.vex3RR(1, 1, 0, 1, a, dst, b, 0x58); }
  vsubpdYYY(dst: i32, a: i32, b: i32): void { this.vex3RR(1, 1, 0, 1, a, dst, b, 0x5c); }
  vmulpdYYY(dst: i32, a: i32, b: i32): void { this.vex3RR(1, 1, 0, 1, a, dst, b, 0x59); }
  vdivpdYYY(dst: i32, a: i32, b: i32): void { this.vex3RR(1, 1, 0, 1, a, dst, b, 0x5e); }
  vminpdYYY(dst: i32, a: i32, b: i32): void { this.vex3RR(1, 1, 0, 1, a, dst, b, 0x5d); }
  vmaxpdYYY(dst: i32, a: i32, b: i32): void { this.vex3RR(1, 1, 0, 1, a, dst, b, 0x5f); }
  vaddpdYYMSIB(dst: i32, a: i32, base: i32, idx: i32, scaleLog2: i32, disp: i32): void { this.vex3RMSIB(1, 1, 0, 1, a, dst, base, idx, scaleLog2, disp, 0x58); }
  vsubpdYYMSIB(dst: i32, a: i32, base: i32, idx: i32, scaleLog2: i32, disp: i32): void { this.vex3RMSIB(1, 1, 0, 1, a, dst, base, idx, scaleLog2, disp, 0x5c); }
  vmulpdYYMSIB(dst: i32, a: i32, base: i32, idx: i32, scaleLog2: i32, disp: i32): void { this.vex3RMSIB(1, 1, 0, 1, a, dst, base, idx, scaleLog2, disp, 0x59); }
  vdivpdYYMSIB(dst: i32, a: i32, base: i32, idx: i32, scaleLog2: i32, disp: i32): void { this.vex3RMSIB(1, 1, 0, 1, a, dst, base, idx, scaleLog2, disp, 0x5e); }
  vminpdYYMSIB(dst: i32, a: i32, base: i32, idx: i32, scaleLog2: i32, disp: i32): void { this.vex3RMSIB(1, 1, 0, 1, a, dst, base, idx, scaleLog2, disp, 0x5d); }
  vmaxpdYYMSIB(dst: i32, a: i32, base: i32, idx: i32, scaleLog2: i32, disp: i32): void { this.vex3RMSIB(1, 1, 0, 1, a, dst, base, idx, scaleLog2, disp, 0x5f); }
  vcmppdYYYI(dst: i32, a: i32, b: i32, pred: i32): void { this.vex3RRI(1, 1, 0, 1, a, dst, b, 0xc2, pred); }
  vblendvpdYYYY(dst: i32, a: i32, b: i32, mask: i32): void { this.vex3RRI(1, 3, 0, 1, a, dst, b, 0x4b, (mask & 0xf) << 4); }
  vfmadd231pdYYY(dst: i32, a: i32, b: i32): void { this.vex3RR(1, 2, 1, 1, a, dst, b, 0xb8); }
  vfmadd132pdYYY(dst: i32, a: i32, b: i32): void { this.vex3RR(1, 2, 1, 1, a, dst, b, 0x98); }
  vfmadd213pdYYY(dst: i32, a: i32, b: i32): void { this.vex3RR(1, 2, 1, 1, a, dst, b, 0xa8); }
  vfmadd231pdYYMSIB(dst: i32, a: i32, base: i32, idx: i32, scaleLog2: i32, disp: i32): void { this.vex3RMSIB(1, 2, 1, 1, a, dst, base, idx, scaleLog2, disp, 0xb8); }

  // 256-bit packed i32x8 (AVX2)
  vpadddYYY(dst: i32, a: i32, b: i32): void { this.vex3RR(1, 1, 0, 1, a, dst, b, 0xfe); }
  vpadddYYMSIB(dst: i32, a: i32, base: i32, idx: i32, scaleLog2: i32, disp: i32): void { this.vex3RMSIB(1, 1, 0, 1, a, dst, base, idx, scaleLog2, disp, 0xfe); }
  vpsubdYYMSIB(dst: i32, a: i32, base: i32, idx: i32, scaleLog2: i32, disp: i32): void { this.vex3RMSIB(1, 1, 0, 1, a, dst, base, idx, scaleLog2, disp, 0xfa); }
  vpandYYMSIB(dst: i32, a: i32, base: i32, idx: i32, scaleLog2: i32, disp: i32): void { this.vex3RMSIB(1, 1, 0, 1, a, dst, base, idx, scaleLog2, disp, 0xdb); }
  vporYYMSIB(dst: i32, a: i32, base: i32, idx: i32, scaleLog2: i32, disp: i32): void { this.vex3RMSIB(1, 1, 0, 1, a, dst, base, idx, scaleLog2, disp, 0xeb); }
  vpxorYYMSIB(dst: i32, a: i32, base: i32, idx: i32, scaleLog2: i32, disp: i32): void { this.vex3RMSIB(1, 1, 0, 1, a, dst, base, idx, scaleLog2, disp, 0xef); }
  vpsubdYYY(dst: i32, a: i32, b: i32): void { this.vex3RR(1, 1, 0, 1, a, dst, b, 0xfa); }
  vpmulldYYY(dst: i32, a: i32, b: i32): void { this.vex3RR(1, 2, 0, 1, a, dst, b, 0x40); }
  vpminsdYYY(dst: i32, a: i32, b: i32): void { this.vex3RR(1, 2, 0, 1, a, dst, b, 0x39); }
  vpmaxsdYYY(dst: i32, a: i32, b: i32): void { this.vex3RR(1, 2, 0, 1, a, dst, b, 0x3d); }
  vpandYYY(dst: i32, a: i32, b: i32): void { this.vex3RR(1, 1, 0, 1, a, dst, b, 0xdb); }
  vpandnYYY(dst: i32, a: i32, b: i32): void { this.vex3RR(1, 1, 0, 1, a, dst, b, 0xdf); }
  vporYYY(dst: i32, a: i32, b: i32): void { this.vex3RR(1, 1, 0, 1, a, dst, b, 0xeb); }
  vpxorYYY(dst: i32, a: i32, b: i32): void { this.vex3RR(1, 1, 0, 1, a, dst, b, 0xef); }
  vpcmpeqdYYY(dst: i32, a: i32, b: i32): void { this.vex3RR(1, 1, 0, 1, a, dst, b, 0x76); }
  vpcmpgtdYYY(dst: i32, a: i32, b: i32): void { this.vex3RR(1, 1, 0, 1, a, dst, b, 0x66); }
  vpcmpeqbXXX(dst: i32, a: i32, b: i32): void { this.vex3RR(1, 1, 0, 0, a, dst, b, 0x74); }
  vpcmpgtbXXX(dst: i32, a: i32, b: i32): void { this.vex3RR(1, 1, 0, 0, a, dst, b, 0x64); }
  vpcmpeqwXXX(dst: i32, a: i32, b: i32): void { this.vex3RR(1, 1, 0, 0, a, dst, b, 0x75); }
  vpcmpgtwXXX(dst: i32, a: i32, b: i32): void { this.vex3RR(1, 1, 0, 0, a, dst, b, 0x65); }
  vpcmpeqdXXX(dst: i32, a: i32, b: i32): void { this.vex3RR(1, 1, 0, 0, a, dst, b, 0x76); }
  vpcmpgtdXXX(dst: i32, a: i32, b: i32): void { this.vex3RR(1, 1, 0, 0, a, dst, b, 0x66); }
  vpxorXXX(dst: i32, a: i32, b: i32): void { this.vex3RR(1, 1, 0, 0, a, dst, b, 0xef); }
  vpandXXX(dst: i32, a: i32, b: i32): void { this.vex3RR(1, 1, 0, 0, a, dst, b, 0xdb); }
  vporXXX(dst: i32, a: i32, b: i32): void { this.vex3RR(1, 1, 0, 0, a, dst, b, 0xeb); }
  vpcmpeqqXXX(dst: i32, a: i32, b: i32): void { this.vex3RR(1, 2, 0, 0, a, dst, b, 0x29); }
  vpcmpgtqXXX(dst: i32, a: i32, b: i32): void { this.vex3RR(1, 2, 0, 0, a, dst, b, 0x37); }

  // 256-bit packed i64x4 & widening (AVX2)
  vpaddqYYY(dst: i32, a: i32, b: i32): void { this.vex3RR(1, 1, 0, 1, a, dst, b, 0xd4); }
  vpsubqYYY(dst: i32, a: i32, b: i32): void { this.vex3RR(1, 1, 0, 1, a, dst, b, 0xfb); }
  vpcmpeqqYYY(dst: i32, a: i32, b: i32): void { this.vex3RR(1, 2, 0, 1, a, dst, b, 0x29); }
  vpcmpgtqYYY(dst: i32, a: i32, b: i32): void { this.vex3RR(1, 2, 0, 1, a, dst, b, 0x37); }
  vpmovsxdqYX(dstYmm: i32, srcXmm: i32): void { this.vex3RR(1, 2, 0, 1, 0, dstYmm, srcXmm, 0x25); }
  vpmovsxdqYMSIB(dstYmm: i32, base: i32, idx: i32, scaleLog2: i32, disp: i32): void { this.vex3RMSIB(1, 2, 0, 1, 0, dstYmm, base, idx, scaleLog2, disp, 0x25); }
  vpmovzxdqYX(dstYmm: i32, srcXmm: i32): void { this.vex3RR(1, 2, 0, 1, 0, dstYmm, srcXmm, 0x35); }

  // Broadcast & lane extract (AVX2)
  vbroadcastssYX(dstYmm: i32, srcXmm: i32): void { this.vex3RR(1, 2, 0, 1, 0, dstYmm, srcXmm, 0x18); }
  vbroadcastsdYX(dstYmm: i32, srcXmm: i32): void { this.vex3RR(1, 2, 0, 1, 0, dstYmm, srcXmm, 0x19); }
  vpbroadcastdYX(dstYmm: i32, srcXmm: i32): void { this.vex3RR(1, 2, 0, 1, 0, dstYmm, srcXmm, 0x58); }
  vpbroadcastqYX(dstYmm: i32, srcXmm: i32): void { this.vex3RR(1, 2, 0, 1, 0, dstYmm, srcXmm, 0x59); }
  vextractf128XYI(dstXmm: i32, srcYmm: i32, imm: i32): void { this.vex3RRI(1, 3, 0, 1, 0, srcYmm, dstXmm, 0x19, imm & 1); }
  vextracti128XYI(dstXmm: i32, srcYmm: i32, imm: i32): void { this.vex3RRI(1, 3, 0, 1, 0, srcYmm, dstXmm, 0x39, imm & 1); }
}
