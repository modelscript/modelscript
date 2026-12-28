// SPDX-License-Identifier: AGPL-3.0-or-later
// Direct Canonical SoA Structured SSA MIR -> Windows x86-64 PE32+ Executable (`pe64`).
// Emits DOS MZ stub + `PE\0\0` + COFF AMD64 (`0x8664`) + PE32+ Optional Header (`0x020B`) +
// `.text` (RX, Win64 ABI x86-64 machine code reusing `X64Encoder`), `.rdata` (R, strings + globals init),
// and `.idata` (RW, Import Directory importing `kernel32.dll!ExitProcess` + IAT).
// Stage-0 compatible (zero generics, zero closures, strict unsafe).
import { alloc } from "@modelscript/std/mem/arena";
import { bytesSliceEqual, copyBytes } from "@modelscript/std/mem/bytes";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { MirFunc, MirModule } from "../ir/mir";
import {
  BUILTIN_CLZ32,
  BUILTIN_CLZ64,
  BUILTIN_CTZ32,
  BUILTIN_CTZ64,
  BUILTIN_F32_ABS,
  BUILTIN_F32_CEIL,
  BUILTIN_F32_FLOOR,
  BUILTIN_F32_MAX,
  BUILTIN_F32_MIN,
  BUILTIN_F32_NEAREST,
  BUILTIN_F32_SQRT,
  BUILTIN_F32_TRUNC,
  BUILTIN_F64_ABS,
  BUILTIN_F64_CEIL,
  BUILTIN_F64_FLOOR,
  BUILTIN_F64_MAX,
  BUILTIN_F64_MIN,
  BUILTIN_F64_NEAREST,
  BUILTIN_F64_SQRT,
  BUILTIN_F64_TRUNC,
  BUILTIN_POPCNT32,
  BUILTIN_POPCNT64,
  BUILTIN_ROTL32,
  BUILTIN_ROTL64,
  BUILTIN_ROTR32,
  BUILTIN_ROTR64,
  BUILTIN_TRAP,
} from "../ir/types";
import {
  CAST_BITCAST,
  CAST_FPEXT,
  CAST_FPTOSI,
  CAST_FPTRUNC,
  CAST_SEXT,
  CAST_SITOFP,
  CAST_TRUNC,
  CAST_ZEXT,
  LINK_IMPORT,
  MIR_CC_EQ,
  MIR_CC_NE,
  MIR_CC_SGE,
  MIR_CC_SGT,
  MIR_CC_SLE,
  MIR_CC_SLT,
  MIR_CC_UGE,
  MIR_CC_UGT,
  MIR_CC_ULE,
  MIR_CC_ULT,
  MIR_OP_ADD,
  MIR_OP_AND,
  MIR_OP_ASHR,
  MIR_OP_ATOMIC_LOAD,
  MIR_OP_ATOMIC_STORE,
  MIR_OP_BITNOT,
  MIR_OP_BUILTIN,
  MIR_OP_CALL,
  MIR_OP_CALL_INDIRECT,
  MIR_OP_CAST,
  MIR_OP_CONST_BOOL,
  MIR_OP_CONST_FLOAT,
  MIR_OP_CONST_INT,
  MIR_OP_CONST_NULL,
  MIR_OP_COPY,
  MIR_OP_FADD,
  MIR_OP_FCMP,
  MIR_OP_FDIV,
  MIR_OP_FENCE,
  MIR_OP_FIELD_ADDR,
  MIR_OP_FMA,
  MIR_OP_FMUL,
  MIR_OP_FN_ADDR,
  MIR_OP_FNEG,
  MIR_OP_FSUB,
  MIR_OP_GLOBAL_ADDR,
  MIR_OP_GLOBAL_LOAD,
  MIR_OP_GLOBAL_STORE,
  MIR_OP_ICMP,
  MIR_OP_INDEX_ADDR,
  MIR_OP_LNOT,
  MIR_OP_LOAD,
  MIR_OP_LSHR,
  MIR_OP_MUL,
  MIR_OP_NEG,
  MIR_OP_NOP,
  MIR_OP_OR,
  MIR_OP_SDIV,
  MIR_OP_SELECT,
  MIR_OP_SELECT_CT,
  MIR_OP_SHL,
  MIR_OP_SREM,
  MIR_OP_STACK_LOAD,
  MIR_OP_STACK_SLOT,
  MIR_OP_STACK_STORE,
  MIR_OP_STORE,
  MIR_OP_STR_ADDR,
  MIR_OP_SUB,
  MIR_OP_UDIV,
  MIR_OP_UREM,
  MIR_OP_XOR,
  MIR_TY_F32,
  MIR_TY_F64,
  MIR_TY_GCREF,
  MIR_TY_INT,
  MIR_TY_PTR,
  MIR_TY_VOID,
  TERM_BR,
  TERM_JMP,
  TERM_RET,
  TERM_SWITCH,
  TERM_UNREACHABLE,
} from "../ir/mir-types";
import { isNativeGcMode } from "../passes/mir-opt/gc-lower";
import { x64HasPopcnt } from "./config";
import { StackMapBuilder } from "./elf64";
import {
  X64_CC_A,
  X64_CC_AE,
  X64_CC_B,
  X64_CC_BE,
  X64_CC_E,
  X64_CC_G,
  X64_CC_GE,
  X64_CC_L,
  X64_CC_LE,
  X64_CC_NE,
  X64_R10,
  X64_R11,
  X64_R15,
  X64_R8,
  X64_R9,
  X64_RAX,
  X64_RBP,
  X64_RCX,
  X64_RDX,
  X64_RSP,
  X64_XMM0,
  X64_XMM1,
  X64_XMM2,
  X64_XMM3,
  X64Encoder,
} from "./x64-enc";

const PE_IMAGE_BASE: i64 = 0x140000000 as i64;
const PE_FILE_ALIGN: i32 = 0x200;
const PE_SEC_ALIGN: i32 = 0x1000;
const PE_MACHINE_AMD64: i32 = 0x8664;
const PE_OPT_MAGIC_PE32P: i32 = 0x020b;

function peW16(b: ByteBuffer, v: i32): void { b.writeByte(v & 0xff); b.writeByte((v >> 8) & 0xff); }
function peW32(b: ByteBuffer, v: i32): void { b.writeU32(v); }
function peW64(b: ByteBuffer, v: i64): void {
  b.writeU32((v & (0xffffffff as i64)) as i32);
  b.writeU32(((v >> (32 as i64)) & (0xffffffff as i64)) as i32);
}

function peAlignUp(v: i32, a: i32): i32 {
  let rem = v & (a - 1);
  if (rem == 0) return v;
  return v + (a - rem);
}

function pePadTo(b: ByteBuffer, target: i32): void {
  while ((b.len as i32) < target) b.writeByte(0);
}

function peWriteName8(b: ByteBuffer, s: u8*): void {
  let i = 0;
  unsafe {
    while (i < 8 && s[i] != 0u8) { b.writeByte(s[i] as i32); i += 1; }
  }
  while (i < 8) { b.writeByte(0); i += 1; }
}

function peWriteSecHdr(b: ByteBuffer, name: u8*, virtSize: i32, rva: i32, rawSize: i32, rawOff: i32, chars: i32): void {
  peWriteName8(b, name);
  peW32(b, virtSize);
  peW32(b, rva);
  peW32(b, rawSize);
  peW32(b, rawOff);
  peW32(b, 0); // PointerToRelocations
  peW32(b, 0); // PointerToLinenumbers
  peW16(b, 0); // NumberOfRelocations
  peW16(b, 0); // NumberOfLinenumbers
  peW32(b, chars);
}

function peCcFromMir(cc: i32): i32 {
  if (cc == MIR_CC_EQ) return X64_CC_E;
  if (cc == MIR_CC_NE) return X64_CC_NE;
  if (cc == MIR_CC_SLT) return X64_CC_L;
  if (cc == MIR_CC_SLE) return X64_CC_LE;
  if (cc == MIR_CC_SGT) return X64_CC_G;
  if (cc == MIR_CC_SGE) return X64_CC_GE;
  if (cc == MIR_CC_ULT) return X64_CC_B;
  if (cc == MIR_CC_ULE) return X64_CC_BE;
  if (cc == MIR_CC_UGT) return X64_CC_A;
  return X64_CC_AE;
}

function peTyIsFloat(mod: MirModule, ty: i32): bool {
  if (ty < 0 || ty >= mod.tyCount) return false;
  unsafe { let k = mod.tyKind[ty]; return k == MIR_TY_F32 || k == MIR_TY_F64; }
}

function peTyIsF64(mod: MirModule, ty: i32): bool {
  if (ty < 0 || ty >= mod.tyCount) return false;
  unsafe { return mod.tyKind[ty] == MIR_TY_F64; }
}

function peTyBits(mod: MirModule, ty: i32): i32 {
  if (ty < 0 || ty >= mod.tyCount) return 64;
  unsafe {
    let k = mod.tyKind[ty];
    if (k == MIR_TY_F64 || k == MIR_TY_PTR) return 64;
    if (k == MIR_TY_F32) return 32;
    if (k == MIR_TY_INT) { let b = mod.tyBits[ty]; return b if b > 0 else 32; }
    return 64;
  }
}

function peNameEq(ptr: usize, len: i32, lit: u8*, litLen: i32): bool {
  if (len != litLen || ptr == 0) return false;
  return bytesSliceEqual(ptr, len as usize, lit as usize, litLen as usize);
}

// Slot offset relative to RBP (reserves [rbp-8] for saved r15)
function peSlot(valId: i32): i32 { return -((valId + 2) * 8); }
function peWinGprArg(idx: i32): i32 {
  if (idx == 0) return X64_RCX;
  if (idx == 1) return X64_RDX;
  if (idx == 2) return X64_R8;
  return X64_R9;
}

function peEmitEdgeArgs(enc: X64Encoder, fn: MirFunc, argStart: i32, argCnt: i32, targetBlk: i32): void {
  if (argCnt <= 0 || targetBlk < 0 || targetBlk >= fn.blkCount) return;
  unsafe {
    let pStart = fn.blkParamStart[targetBlk];
    let pCnt = fn.blkParamCount[targetBlk];
    let n = argCnt if argCnt < pCnt else pCnt;
    let stageBase = (fn.valCount + 16) * 8;
    for (let i = 0; i < n; i += 1) {
      enc.movRM64(X64_RAX, X64_RBP, peSlot(fn.argPool[argStart + i]));
      enc.movMR64(X64_RBP, -(stageBase + i * 8), X64_RAX);
    }
    for (let i = 0; i < n; i += 1) {
      enc.movRM64(X64_RAX, X64_RBP, -(stageBase + i * 8));
      enc.movMR64(X64_RBP, peSlot(fn.argPool[pStart + i]), X64_RAX);
    }
  }
}

function peEmitFunc(
  enc: X64Encoder,
  mod: MirModule,
  fn: MirFunc,
  fnLabels: i32*,
  strOffsets: i32*,
  memLbl: i32,
  stackmap: StackMapBuilder?
): void {
  unsafe {
    let nSlots = fn.valCount + 32;
    // Win64 ABI: 32-byte shadow space at bottom of frame, 16-byte aligned RSP before calls
    let frameSize = peAlignUp(nSlots * 8 + 32, 16);

    enc.pushR(X64_RBP);
    enc.movRR64(X64_RBP, X64_RSP);
    enc.movMR64(X64_RBP, -8, X64_R15);
    enc.subRI64(X64_RSP, frameSize);
    enc.leaRipLbl(X64_R15, memLbl, 0);

    // Win64 ABI: rcx, rdx, r8, r9 / xmm0..xmm3 (positional across first 4 params)
    for (let p = 0; p < fn.paramCount && p < 4; p += 1) {
      let pv = fn.paramValStart + p;
      if (peTyIsFloat(mod, fn.valTy[pv])) {
        enc.movqRX(X64_RAX, p);
        enc.movMR64(X64_RBP, peSlot(pv), X64_RAX);
      } else {
        enc.movMR64(X64_RBP, peSlot(pv), peWinGprArg(p));
      }
    }

    let blkLabels = alloc(((fn.blkCount + 1) as usize) * 4) as i32*;
    for (let bi = 0; bi < fn.blkCount; bi += 1) blkLabels[bi] = enc.newLabel();
    let localOff = 0;

    for (let bi = 0; bi < fn.blkCount; bi += 1) {
      enc.bindLabel(blkLabels[bi]);
      let ii = fn.blkFirstInst[bi];
      while (ii >= 0) {
        let op = fn.instOp[ii] as i32;
        let dst = fn.instDstVal[ii];
        let ty = fn.instTy[ii];
        let a0s = fn.instArgStart[ii];
        let ac = fn.instArgCount[ii] as i32;
        let extra = fn.instExtra[ii];
        let imm = fn.instImm64[ii];
        let a0 = fn.argPool[a0s] if ac >= 1 else -1;
        let a1 = fn.argPool[a0s + 1] if ac >= 2 else -1;
        let a2 = fn.argPool[a0s + 2] if ac >= 3 else -1;

        if (op == MIR_OP_NOP) {
        } else if (op == MIR_OP_CONST_INT || op == MIR_OP_CONST_BOOL || op == MIR_OP_CONST_NULL || op == MIR_OP_CONST_FLOAT || op == MIR_OP_FN_ADDR) {
          let v = imm if op != MIR_OP_CONST_NULL else (0 as i64);
          if (op == MIR_OP_FN_ADDR) v = extra as i64;
          enc.movRI64(X64_RAX, v);
          if (dst >= 0) enc.movMR64(X64_RBP, peSlot(dst), X64_RAX);
        } else if (op == MIR_OP_STR_ADDR) {
          let so = strOffsets[extra] if extra >= 0 && extra < mod.strCount else 0;
          enc.movRI64(X64_RAX, so as i64);
          if (dst >= 0) enc.movMR64(X64_RBP, peSlot(dst), X64_RAX);
        } else if (op == MIR_OP_COPY) {
          if (a0 >= 0 && dst >= 0) {
            enc.movRM64(X64_RAX, X64_RBP, peSlot(a0));
            enc.movMR64(X64_RBP, peSlot(dst), X64_RAX);
          }
        } else if (op == MIR_OP_SELECT || op == MIR_OP_SELECT_CT) {
          if (ac >= 3 && dst >= 0) {
            enc.movRM64(X64_RAX, X64_RBP, peSlot(a2));
            enc.movRM64(X64_R10, X64_RBP, peSlot(a1));
            enc.movRM64(X64_R11, X64_RBP, peSlot(a0));
            enc.testRR64(X64_R11, X64_R11);
            enc.cmovccRR64(X64_CC_NE, X64_RAX, X64_R10);
            enc.movMR64(X64_RBP, peSlot(dst), X64_RAX);
          }
        } else if (op >= MIR_OP_ADD && op <= MIR_OP_LSHR) {
          if (ac >= 2 && dst >= 0) {
            enc.movRM64(X64_RAX, X64_RBP, peSlot(a0));
            enc.movRM64(X64_RCX, X64_RBP, peSlot(a1));
            if (op == MIR_OP_ADD) enc.addRR64(X64_RAX, X64_RCX);
            else if (op == MIR_OP_SUB) enc.subRR64(X64_RAX, X64_RCX);
            else if (op == MIR_OP_MUL) enc.imulRR64(X64_RAX, X64_RCX);
            else if (op == MIR_OP_SDIV) { enc.cqo(); enc.idivR64(X64_RCX); }
            else if (op == MIR_OP_UDIV) { enc.xorRR32(X64_RDX, X64_RDX); enc.divR64(X64_RCX); }
            else if (op == MIR_OP_SREM) { enc.cqo(); enc.idivR64(X64_RCX); enc.movRR64(X64_RAX, X64_RDX); }
            else if (op == MIR_OP_UREM) { enc.xorRR32(X64_RDX, X64_RDX); enc.divR64(X64_RCX); enc.movRR64(X64_RAX, X64_RDX); }
            else if (op == MIR_OP_AND) enc.andRR64(X64_RAX, X64_RCX);
            else if (op == MIR_OP_OR) enc.orRR64(X64_RAX, X64_RCX);
            else if (op == MIR_OP_XOR) enc.xorRR64(X64_RAX, X64_RCX);
            else if (op == MIR_OP_SHL) enc.shlRCL64(X64_RAX);
            else if (op == MIR_OP_LSHR) enc.shrRCL64(X64_RAX);
            else if (op == MIR_OP_ASHR) enc.sarRCL64(X64_RAX);
            enc.movMR64(X64_RBP, peSlot(dst), X64_RAX);
          }
        } else if (op == MIR_OP_NEG || op == MIR_OP_BITNOT || op == MIR_OP_LNOT) {
          if (a0 >= 0 && dst >= 0) {
            enc.movRM64(X64_RAX, X64_RBP, peSlot(a0));
            if (op == MIR_OP_NEG) enc.negR64(X64_RAX);
            else if (op == MIR_OP_BITNOT) enc.notR64(X64_RAX);
            else { enc.testRR64(X64_RAX, X64_RAX); enc.setccR(X64_CC_E, X64_RAX); enc.movzxRR8_32(X64_RAX, X64_RAX); }
            enc.movMR64(X64_RBP, peSlot(dst), X64_RAX);
          }
        } else if (op >= MIR_OP_FADD && op <= MIR_OP_FDIV) {
          if (ac >= 2 && dst >= 0) {
            let is64 = peTyIsF64(mod, ty);
            enc.movsdXM(X64_XMM0, X64_RBP, peSlot(a0));
            enc.movsdXM(X64_XMM1, X64_RBP, peSlot(a1));
            if (is64) {
              if (op == MIR_OP_FADD) enc.addsdXX(X64_XMM0, X64_XMM1);
              else if (op == MIR_OP_FSUB) enc.subsdXX(X64_XMM0, X64_XMM1);
              else if (op == MIR_OP_FMUL) enc.mulsdXX(X64_XMM0, X64_XMM1);
              else enc.divsdXX(X64_XMM0, X64_XMM1);
            } else {
              if (op == MIR_OP_FADD) enc.addssXX(X64_XMM0, X64_XMM1);
              else if (op == MIR_OP_FSUB) enc.subssXX(X64_XMM0, X64_XMM1);
              else if (op == MIR_OP_FMUL) enc.mulssXX(X64_XMM0, X64_XMM1);
              else enc.divssXX(X64_XMM0, X64_XMM1);
            }
            enc.movsdMX(X64_RBP, peSlot(dst), X64_XMM0);
          }
        } else if (op == MIR_OP_FMA) {
          if (ac >= 3 && dst >= 0) {
            let is64 = peTyIsF64(mod, ty);
            enc.movsdXM(X64_XMM0, X64_RBP, peSlot(a0));
            enc.movsdXM(X64_XMM1, X64_RBP, peSlot(a1));
            enc.movsdXM(X64_XMM2, X64_RBP, peSlot(a2));
            if (is64) { enc.mulsdXX(X64_XMM0, X64_XMM1); enc.addsdXX(X64_XMM0, X64_XMM2); }
            else { enc.mulssXX(X64_XMM0, X64_XMM1); enc.addssXX(X64_XMM0, X64_XMM2); }
            enc.movsdMX(X64_RBP, peSlot(dst), X64_XMM0);
          }
        } else if (op == MIR_OP_FNEG) {
          if (a0 >= 0 && dst >= 0) {
            enc.movRM64(X64_RAX, X64_RBP, peSlot(a0));
            let signBit = (0x8000000000000000 as i64) if peTyIsF64(mod, ty) else (0x80000000 as i64);
            enc.movRI64(X64_R10, signBit);
            enc.xorRR64(X64_RAX, X64_R10);
            enc.movMR64(X64_RBP, peSlot(dst), X64_RAX);
          }
        } else if (op == MIR_OP_ICMP) {
          if (ac >= 2 && dst >= 0) {
            enc.movRM64(X64_RAX, X64_RBP, peSlot(a0));
            enc.movRM64(X64_R10, X64_RBP, peSlot(a1));
            enc.cmpRR64(X64_RAX, X64_R10);
            enc.setccR(peCcFromMir(extra), X64_RAX);
            enc.movzxRR8_32(X64_RAX, X64_RAX);
            enc.movMR64(X64_RBP, peSlot(dst), X64_RAX);
          }
        } else if (op == MIR_OP_FCMP) {
          if (ac >= 2 && dst >= 0) {
            enc.movsdXM(X64_XMM0, X64_RBP, peSlot(a0));
            enc.movsdXM(X64_XMM1, X64_RBP, peSlot(a1));
            if (peTyIsF64(mod, fn.valTy[a0])) enc.ucomisdXX(X64_XMM0, X64_XMM1);
            else enc.ucomissXX(X64_XMM0, X64_XMM1);
            let fcc = X64_CC_E if extra == MIR_CC_EQ else (X64_CC_NE if extra == MIR_CC_NE else (X64_CC_B if (extra == MIR_CC_SLT || extra == MIR_CC_ULT) else (X64_CC_BE if (extra == MIR_CC_SLE || extra == MIR_CC_ULE) else (X64_CC_A if (extra == MIR_CC_SGT || extra == MIR_CC_UGT) else X64_CC_AE))));
            enc.setccR(fcc, X64_RAX);
            enc.movzxRR8_32(X64_RAX, X64_RAX);
            enc.movMR64(X64_RBP, peSlot(dst), X64_RAX);
          }
        } else if (op == MIR_OP_CAST) {
          if (a0 >= 0 && dst >= 0) {
            if (extra == CAST_SITOFP) {
              enc.movRM64(X64_RAX, X64_RBP, peSlot(a0));
              enc.cvtsi2sdXR64(X64_XMM0, X64_RAX);
              if (!peTyIsF64(mod, ty)) enc.cvtsd2ssXX(X64_XMM0, X64_XMM0);
              enc.movsdMX(X64_RBP, peSlot(dst), X64_XMM0);
            } else if (extra == CAST_FPTOSI) {
              enc.movsdXM(X64_XMM0, X64_RBP, peSlot(a0));
              if (!peTyIsF64(mod, fn.valTy[a0])) enc.cvtss2sdXX(X64_XMM0, X64_XMM0);
              enc.cvttsd2siRX64(X64_RAX, X64_XMM0);
              enc.movMR64(X64_RBP, peSlot(dst), X64_RAX);
            } else if (extra == CAST_FPEXT) {
              enc.movssXM(X64_XMM0, X64_RBP, peSlot(a0));
              enc.cvtss2sdXX(X64_XMM0, X64_XMM0);
              enc.movsdMX(X64_RBP, peSlot(dst), X64_XMM0);
            } else if (extra == CAST_FPTRUNC) {
              enc.movsdXM(X64_XMM0, X64_RBP, peSlot(a0));
              enc.cvtsd2ssXX(X64_XMM0, X64_XMM0);
              enc.movsdMX(X64_RBP, peSlot(dst), X64_XMM0);
            } else if (extra == CAST_SEXT) {
              enc.movRM64(X64_RAX, X64_RBP, peSlot(a0));
              let b = peTyBits(mod, fn.valTy[a0]);
              if (b <= 8) enc.movsxRR8_64(X64_RAX, X64_RAX);
              else if (b <= 16) enc.movsxRR16_64(X64_RAX, X64_RAX);
              else if (b <= 32) enc.movsxdRR32_64(X64_RAX, X64_RAX);
              enc.movMR64(X64_RBP, peSlot(dst), X64_RAX);
            } else if (extra == CAST_ZEXT || extra == CAST_TRUNC) {
              enc.movRM64(X64_RAX, X64_RBP, peSlot(a0));
              let b = peTyBits(mod, ty if extra == CAST_TRUNC else fn.valTy[a0]);
              if (b <= 8) enc.movzxRR8_32(X64_RAX, X64_RAX);
              else if (b <= 16) enc.movzxRR16_32(X64_RAX, X64_RAX);
              else if (b <= 32) enc.movRR32(X64_RAX, X64_RAX);
              enc.movMR64(X64_RBP, peSlot(dst), X64_RAX);
            } else {
              // CAST_BITCAST etc.
              let _keepBc = CAST_BITCAST;
              if (_keepBc >= 0) {
                enc.movRM64(X64_RAX, X64_RBP, peSlot(a0));
                enc.movMR64(X64_RBP, peSlot(dst), X64_RAX);
              }
            }
          }
        } else if (op == MIR_OP_STACK_SLOT) {
          let sz = peAlignUp(extra if extra > 0 else 8, 8);
          localOff += sz;
          if (dst >= 0) { enc.movRI64(X64_RAX, localOff as i64); enc.movMR64(X64_RBP, peSlot(dst), X64_RAX); }
        } else if (op == MIR_OP_STACK_LOAD || op == MIR_OP_LOAD || op == MIR_OP_ATOMIC_LOAD || op == MIR_OP_GLOBAL_LOAD) {
          if (dst >= 0) {
            if (op == MIR_OP_GLOBAL_LOAD) enc.movRI64(X64_R10, (extra * 8) as i64);
            else if (a0 >= 0) enc.movRM64(X64_R10, X64_RBP, peSlot(a0));
            else enc.xorRR32(X64_R10, X64_R10);
            enc.addRR64(X64_R10, X64_R15);
            let b = peTyBits(mod, ty);
            if (b <= 8) enc.movzxRM8_32(X64_RAX, X64_R10, 0);
            else if (b <= 16) enc.movzxRM16_32(X64_RAX, X64_R10, 0);
            else if (b <= 32) enc.movRM32(X64_RAX, X64_R10, 0);
            else enc.movRM64(X64_RAX, X64_R10, 0);
            enc.movMR64(X64_RBP, peSlot(dst), X64_RAX);
          }
        } else if (op == MIR_OP_STACK_STORE || op == MIR_OP_STORE || op == MIR_OP_ATOMIC_STORE || op == MIR_OP_GLOBAL_STORE) {
          if (op == MIR_OP_GLOBAL_STORE && a0 >= 0) {
            enc.movRI64(X64_R10, (extra * 8) as i64);
            enc.addRR64(X64_R10, X64_R15);
            enc.movRM64(X64_RAX, X64_RBP, peSlot(a0));
            enc.movMR64(X64_R10, 0, X64_RAX);
          } else if (ac >= 2) {
            enc.movRM64(X64_R10, X64_RBP, peSlot(a0));
            enc.addRR64(X64_R10, X64_R15);
            enc.movRM64(X64_RAX, X64_RBP, peSlot(a1));
            let b = peTyBits(mod, fn.valTy[a1]);
            if (b <= 8) enc.movMR8(X64_R10, 0, X64_RAX);
            else if (b <= 16) enc.movMR16(X64_R10, 0, X64_RAX);
            else if (b <= 32) enc.movMR32(X64_R10, 0, X64_RAX);
            else enc.movMR64(X64_R10, 0, X64_RAX);
          }
        } else if (op == MIR_OP_FIELD_ADDR || op == MIR_OP_INDEX_ADDR) {
          if (a0 >= 0 && dst >= 0) {
            enc.movRM64(X64_RAX, X64_RBP, peSlot(a0));
            if (op == MIR_OP_FIELD_ADDR) {
              let off = mod.fieldOffset[extra] if extra >= 0 && extra < mod.fieldCount else extra;
              enc.addRI64(X64_RAX, off);
            } else if (a1 >= 0) {
              enc.movRM64(X64_R10, X64_RBP, peSlot(a1));
              enc.imulRRI64(X64_R10, X64_R10, extra if extra > 0 else 8);
              enc.addRR64(X64_RAX, X64_R10);
            }
            enc.movMR64(X64_RBP, peSlot(dst), X64_RAX);
          }
        } else if (op == MIR_OP_GLOBAL_ADDR) {
          if (dst >= 0) { enc.movRI64(X64_RAX, (extra * 8) as i64); enc.movMR64(X64_RBP, peSlot(dst), X64_RAX); }
        } else if (op == MIR_OP_FENCE) {
          enc.mfence();
        } else if (op == MIR_OP_CALL || op == MIR_OP_CALL_INDIRECT) {
          let startIdx = 1 if op == MIR_OP_CALL_INDIRECT else 0;
          let pos = 0;
          for (let ai = startIdx; ai < ac && pos < 4; ai += 1) {
            let av = fn.argPool[a0s + ai];
            if (peTyIsFloat(mod, fn.valTy[av])) enc.movsdXM(pos, X64_RBP, peSlot(av));
            else enc.movRM64(peWinGprArg(pos), X64_RBP, peSlot(av));
            pos += 1;
          }
          if (op == MIR_OP_CALL && extra >= 0 && extra < mod.fnCount) enc.callLabel(fnLabels[extra]);
          else if (op == MIR_OP_CALL_INDIRECT && a0 >= 0) { enc.movRM64(X64_R10, X64_RBP, peSlot(a0)); enc.callR64(X64_R10); }
          if (stackmap != null) {
            let sm = stackmap;
            let slotBitmap: u64 = 0 as u64;
            for (let v = 0; v < fn.valCount && v < 63; v += 1) {
              let vTy = fn.valTy[v];
              if (vTy >= 0 && vTy < mod.tyCount && mod.tyKind[vTy] == MIR_TY_GCREF) {
                let slotIdx = v + 1;
                if (slotIdx < 64) {
                  slotBitmap = slotBitmap | ((1 as u64) << (slotIdx as u64));
                }
              }
            }
            sm.addEntry(enc.pos() as i64, frameSize, 1 << 15, slotBitmap);
          }
          if (dst >= 0) {
            if (peTyIsFloat(mod, ty)) enc.movsdMX(X64_RBP, peSlot(dst), X64_XMM0);
            else enc.movMR64(X64_RBP, peSlot(dst), X64_RAX);
          }
        } else if (op == MIR_OP_BUILTIN) {
          if (extra == BUILTIN_TRAP) enc.ud2();
          else if (extra == BUILTIN_F64_SQRT || extra == BUILTIN_F32_SQRT) {
            if (a0 >= 0 && dst >= 0) {
              enc.movsdXM(X64_XMM0, X64_RBP, peSlot(a0));
              if (extra == BUILTIN_F64_SQRT) enc.sqrtsdXX(X64_XMM0, X64_XMM0);
              else enc.sqrtssXX(X64_XMM0, X64_XMM0);
              enc.movsdMX(X64_RBP, peSlot(dst), X64_XMM0);
            }
          } else if (extra == BUILTIN_F64_ABS || extra == BUILTIN_F32_ABS) {
            if (a0 >= 0 && dst >= 0) {
              enc.movRM64(X64_RAX, X64_RBP, peSlot(a0));
              enc.movRI64(X64_R10, (0x7fffffffffffffff as i64) if extra == BUILTIN_F64_ABS else (0x7fffffff as i64));
              enc.andRR64(X64_RAX, X64_R10);
              enc.movMR64(X64_RBP, peSlot(dst), X64_RAX);
            }
          } else if (extra == BUILTIN_F64_MIN || extra == BUILTIN_F32_MIN || extra == BUILTIN_F64_MAX || extra == BUILTIN_F32_MAX) {
            if (ac >= 2 && dst >= 0) {
              enc.movsdXM(X64_XMM0, X64_RBP, peSlot(a0));
              enc.movsdXM(X64_XMM1, X64_RBP, peSlot(a1));
              if (extra == BUILTIN_F64_MIN) enc.minsdXX(X64_XMM0, X64_XMM1);
              else if (extra == BUILTIN_F32_MIN) enc.minssXX(X64_XMM0, X64_XMM1);
              else if (extra == BUILTIN_F64_MAX) enc.maxsdXX(X64_XMM0, X64_XMM1);
              else enc.maxssXX(X64_XMM0, X64_XMM1);
              enc.movsdMX(X64_RBP, peSlot(dst), X64_XMM0);
            }
          } else if (extra == BUILTIN_F64_FLOOR || extra == BUILTIN_F32_FLOOR || extra == BUILTIN_F64_CEIL || extra == BUILTIN_F32_CEIL || extra == BUILTIN_F64_TRUNC || extra == BUILTIN_F32_TRUNC || extra == BUILTIN_F64_NEAREST || extra == BUILTIN_F32_NEAREST) {
            let is64 = extra == BUILTIN_F64_FLOOR || extra == BUILTIN_F64_CEIL || extra == BUILTIN_F64_TRUNC || extra == BUILTIN_F64_NEAREST;
            let mode = 1 if (extra == BUILTIN_F64_FLOOR || extra == BUILTIN_F32_FLOOR) else (2 if (extra == BUILTIN_F64_CEIL || extra == BUILTIN_F32_CEIL) else (3 if (extra == BUILTIN_F64_TRUNC || extra == BUILTIN_F32_TRUNC) else 0));
            if (a0 >= 0 && dst >= 0) {
              enc.movsdXM(X64_XMM0, X64_RBP, peSlot(a0));
              if (is64) enc.roundsdXXI(X64_XMM0, X64_XMM0, mode);
              else enc.roundssXXI(X64_XMM0, X64_XMM0, mode);
              enc.movsdMX(X64_RBP, peSlot(dst), X64_XMM0);
            }
          } else if (extra == BUILTIN_POPCNT32 || extra == BUILTIN_POPCNT64) {
            if (a0 >= 0 && dst >= 0) {
              let is64 = extra == BUILTIN_POPCNT64;
              enc.movRM64(X64_RCX, X64_RBP, peSlot(a0));
              if (x64HasPopcnt()) {
                enc.xorRR32(X64_RAX, X64_RAX);
                if (is64) enc.popcntRR64(X64_RAX, X64_RCX);
                else enc.popcntRR32(X64_RAX, X64_RCX);
                enc.movMR64(X64_RBP, peSlot(dst), X64_RAX);
              } else if (is64) {
                enc.movRR64(X64_R10, X64_RCX);
                enc.movRR64(X64_R11, X64_R10);
                enc.shrRI64(X64_R11, 1);
                enc.movRI64(X64_RAX, 0x5555555555555555 as i64);
                enc.andRR64(X64_R11, X64_RAX);
                enc.subRR64(X64_R10, X64_R11);
                enc.movRI64(X64_RAX, 0x3333333333333333 as i64);
                enc.movRR64(X64_R11, X64_R10);
                enc.andRR64(X64_R10, X64_RAX);
                enc.shrRI64(X64_R11, 2);
                enc.andRR64(X64_R11, X64_RAX);
                enc.addRR64(X64_R10, X64_R11);
                enc.movRR64(X64_R11, X64_R10);
                enc.shrRI64(X64_R11, 4);
                enc.addRR64(X64_R10, X64_R11);
                enc.movRI64(X64_RAX, 0x0f0f0f0f0f0f0f0f as i64);
                enc.andRR64(X64_R10, X64_RAX);
                enc.movRI64(X64_RAX, 0x0101010101010101 as i64);
                enc.imulRR64(X64_R10, X64_RAX);
                enc.shrRI64(X64_R10, 56);
                enc.movMR64(X64_RBP, peSlot(dst), X64_R10);
              } else {
                enc.movRR32(X64_R10, X64_RCX);
                enc.movRR32(X64_R11, X64_R10);
                enc.shrRI32(X64_R11, 1);
                enc.andRI32(X64_R11, 0x55555555);
                enc.subRR32(X64_R10, X64_R11);
                enc.movRR32(X64_R11, X64_R10);
                enc.andRI32(X64_R10, 0x33333333);
                enc.shrRI32(X64_R11, 2);
                enc.andRI32(X64_R11, 0x33333333);
                enc.addRR32(X64_R10, X64_R11);
                enc.movRR32(X64_R11, X64_R10);
                enc.shrRI32(X64_R11, 4);
                enc.addRR32(X64_R10, X64_R11);
                enc.andRI32(X64_R10, 0x0f0f0f0f);
                enc.imulRRI32(X64_R10, X64_R10, 0x01010101);
                enc.shrRI32(X64_R10, 24);
                enc.movMR64(X64_RBP, peSlot(dst), X64_R10);
              }
            }
          } else if (extra == BUILTIN_CTZ32 || extra == BUILTIN_CTZ64) {
            if (a0 >= 0 && dst >= 0) {
              let is64 = extra == BUILTIN_CTZ64;
              enc.movRM64(X64_RCX, X64_RBP, peSlot(a0));
              enc.movRI32(X64_R10, 64 if is64 else 32);
              if (is64) {
                enc.bsfRR64(X64_RAX, X64_RCX);
                enc.testRR64(X64_RCX, X64_RCX);
                enc.cmovccRR64(X64_CC_E, X64_RAX, X64_R10);
              } else {
                enc.bsfRR32(X64_RAX, X64_RCX);
                enc.testRR32(X64_RCX, X64_RCX);
                enc.cmovccRR32(X64_CC_E, X64_RAX, X64_R10);
              }
              enc.movMR64(X64_RBP, peSlot(dst), X64_RAX);
            }
          } else if (extra == BUILTIN_CLZ32 || extra == BUILTIN_CLZ64) {
            if (a0 >= 0 && dst >= 0) {
              let is64 = extra == BUILTIN_CLZ64;
              enc.movRM64(X64_RCX, X64_RBP, peSlot(a0));
              enc.movRI32(X64_R10, 64 if is64 else 32);
              if (is64) {
                enc.bsrRR64(X64_RAX, X64_RCX);
                enc.xorRI64(X64_RAX, 63);
                enc.testRR64(X64_RCX, X64_RCX);
                enc.cmovccRR64(X64_CC_E, X64_RAX, X64_R10);
              } else {
                enc.bsrRR32(X64_RAX, X64_RCX);
                enc.xorRI32(X64_RAX, 31);
                enc.testRR32(X64_RCX, X64_RCX);
                enc.cmovccRR32(X64_CC_E, X64_RAX, X64_R10);
              }
              enc.movMR64(X64_RBP, peSlot(dst), X64_RAX);
            }
          } else if (extra == BUILTIN_ROTL32 || extra == BUILTIN_ROTL64 || extra == BUILTIN_ROTR32 || extra == BUILTIN_ROTR64) {
            if (ac >= 2 && dst >= 0) {
              enc.movRM64(X64_RAX, X64_RBP, peSlot(a0));
              enc.movRM64(X64_RCX, X64_RBP, peSlot(a1));
              if (extra == BUILTIN_ROTL64) enc.rolRCL64(X64_RAX);
              else if (extra == BUILTIN_ROTL32) enc.rolRCL32(X64_RAX);
              else if (extra == BUILTIN_ROTR64) enc.rorRCL64(X64_RAX);
              else enc.rorRCL32(X64_RAX);
              enc.movMR64(X64_RBP, peSlot(dst), X64_RAX);
            }
          }
        }

        ii = fn.instNext[ii];
      }

      let term = fn.blkTermOp[bi];
      if (term == TERM_JMP) {
        let s0 = fn.blkSucc0[bi];
        peEmitEdgeArgs(enc, fn, fn.blkArg0Start[bi], fn.blkArg0Count[bi], s0);
        if (s0 >= 0 && s0 < fn.blkCount) enc.jmpLabel(blkLabels[s0]);
      } else if (term == TERM_BR) {
        let cv = fn.blkCondVal[bi];
        let s0 = fn.blkSucc0[bi];
        let s1 = fn.blkSucc1[bi];
        let lThen = enc.newLabel();
        let lElse = enc.newLabel();
        if (cv >= 0) enc.movRM64(X64_RAX, X64_RBP, peSlot(cv));
        else enc.xorRR32(X64_RAX, X64_RAX);
        enc.testRR64(X64_RAX, X64_RAX);
        enc.jccLabel(X64_CC_NE, lThen);
        enc.jmpLabel(lElse);
        enc.bindLabel(lThen);
        peEmitEdgeArgs(enc, fn, fn.blkArg0Start[bi], fn.blkArg0Count[bi], s0);
        if (s0 >= 0 && s0 < fn.blkCount) enc.jmpLabel(blkLabels[s0]);
        enc.bindLabel(lElse);
        peEmitEdgeArgs(enc, fn, fn.blkArg1Start[bi], fn.blkArg1Count[bi], s1);
        if (s1 >= 0 && s1 < fn.blkCount) enc.jmpLabel(blkLabels[s1]);
      } else if (term == TERM_SWITCH) {
        let cv = fn.blkCondVal[bi];
        let defBlk = fn.blkSucc0[bi];
        let swStart = fn.blkSwitchStart[bi];
        let swCnt = fn.blkSwitchCount[bi];
        if (cv >= 0) enc.movRM64(X64_RAX, X64_RBP, peSlot(cv));
        else enc.xorRR32(X64_RAX, X64_RAX);
        for (let si = 0; si < swCnt; si += 1) {
          enc.movRI64(X64_R10, fn.switchVals[swStart + si]);
          enc.cmpRR64(X64_RAX, X64_R10);
          let tb = fn.switchTargets[swStart + si];
          if (tb >= 0 && tb < fn.blkCount) enc.jccLabel(X64_CC_E, blkLabels[tb]);
        }
        if (defBlk >= 0 && defBlk < fn.blkCount) enc.jmpLabel(blkLabels[defBlk]);
      } else if (term == TERM_RET) {
        let rv = fn.blkRetVal[bi];
        if (rv >= 0 && fn.retTy != MIR_TY_VOID) {
          if (peTyIsFloat(mod, fn.retTy)) enc.movsdXM(X64_XMM0, X64_RBP, peSlot(rv));
          else enc.movRM64(X64_RAX, X64_RBP, peSlot(rv));
        }
        enc.movRM64(X64_R15, X64_RBP, -8);
        enc.movRR64(X64_RSP, X64_RBP);
        enc.popR(X64_RBP);
        enc.ret();
      } else if (term == TERM_UNREACHABLE) {
        enc.ud2();
      }
    }
  }
}

function peEmitCore(mod: MirModule, extStackmap: ByteBuffer?, extStackmapCount: i32): ByteBuffer {
  let enc = new X64Encoder(8192);
  let rdata = new ByteBuffer(512);
  let smBuilder: StackMapBuilder? = (new StackMapBuilder()) if (extStackmap == null && isNativeGcMode()) else null;

  unsafe {
    let strOffsets = alloc(((mod.strCount + 1) as usize) * 4) as i32*;
    for (let si = 0; si < mod.strCount; si += 1) {
      strOffsets[si] = rdata.len as i32;
      let sp = mod.strPtr[si];
      let sl = mod.strLen[si];
      if (sp != 0 && sl > 0) rdata.writeBytes(sp as u8*, sl as isize);
      rdata.writeByte(0);
    }
    while ((rdata.len & 7) != 0) rdata.writeByte(0);
    for (let gi = 0; gi < mod.globalCount; gi += 1) peW64(rdata, mod.globalInitBits[gi]);
    if (rdata.len == 0) peW64(rdata, 0 as i64);

    let fnLabelsArr = alloc(((mod.fnCount + 1) as usize) * 4) as i32*;
    let entryFn = -1;
    for (let fi = 0; fi < mod.fnCount; fi += 1) {
      fnLabelsArr[fi] = enc.newLabel();
      let fn = mod.getFunc(fi);
      if (fn.linkage != LINK_IMPORT) {
        if (entryFn < 0) entryFn = fi;
        if (peNameEq(fn.namePtr, fn.nameLen, "main" as u8*, 4)) entryFn = fi;
      }
    }

    // Entry stub: mainCRTStartup (Win64 ABI: 32B shadow + 8B align = 40B)
    let memLbl = enc.newLabel();
    enc.subRI64(X64_RSP, 40);
    enc.leaRipLbl(X64_R15, memLbl, 0);
    if (entryFn >= 0) enc.callLabel(fnLabelsArr[entryFn]);
    else enc.xorRR32(X64_RAX, X64_RAX);
    enc.movRR32(X64_RCX, X64_RAX); // uExitCode
    let iatCallDispOff = enc.pos() + 2;
    enc.b2(0xff, 0x15); // call qword ptr [rip + disp32] -> IAT[ExitProcess]
    enc.i32le(0);
    enc.addRI64(X64_RSP, 40);
    enc.ret();

    for (let fi = 0; fi < mod.fnCount; fi += 1) {
      let fn = mod.getFunc(fi);
      if (fn.linkage == LINK_IMPORT) continue;
      enc.bindLabel(fnLabelsArr[fi]);
      peEmitFunc(enc, mod, fn, fnLabelsArr, strOffsets, memLbl, smBuilder);
    }

    enc.alignNop(16);
    enc.bindLabel(memLbl);
    for (let i = 0; i < 4; i += 1) enc.i32le(0);
    enc.resolveFixups();

    let smData: u8* = 0 as u8*;
    let smLen: i32 = 0;
    let smCount: i32 = 0;
    if (extStackmap != null) {
      let esm = extStackmap;
      if (esm.len > 0) {
        smData = esm.data;
        smLen = esm.len as i32;
        smCount = extStackmapCount;
      }
    } else if (smBuilder != null) {
      let sb = smBuilder;
      if (sb.count > 0 && sb.buf.len > 0) {
        smData = sb.buf.data;
        smLen = sb.buf.len as i32;
        smCount = sb.count;
      }
    }
    let hasStackMap = smLen > 0;
    let numSecs = 4 if hasStackMap else 3;

    let text = enc.code;
    let hdrRawSize = peAlignUp(0x80 + 4 + 20 + 240 + numSecs * 40, PE_FILE_ALIGN);
    let textRawSize = peAlignUp(text.len as i32, PE_FILE_ALIGN);
    let rdataRawSize = peAlignUp(rdata.len as i32, PE_FILE_ALIGN);

    let textRva = 0x1000;
    let rdataRva = textRva + peAlignUp(text.len as i32, PE_SEC_ALIGN);
    let idataRva = rdataRva + peAlignUp(rdata.len as i32, PE_SEC_ALIGN);

    // Build .idata (IDT + NULL + ILT + IAT + Hint/Name "ExitProcess" + "kernel32.dll")
    let idata = new ByteBuffer(256);
    let iltRva = idataRva + 40;
    let iatRva = idataRva + 56;
    let hnRva = idataRva + 72;
    let dllRva = idataRva + 88;
    // IMAGE_IMPORT_DESCRIPTOR[0] (20B)
    peW32(idata, iltRva); // OriginalFirstThunk
    peW32(idata, 0);      // TimeDateStamp
    peW32(idata, 0);      // ForwarderChain
    peW32(idata, dllRva); // Name
    peW32(idata, iatRva); // FirstThunk
    // IMAGE_IMPORT_DESCRIPTOR[1] (null terminator, 20B)
    for (let i = 0; i < 5; i += 1) peW32(idata, 0);
    // ILT (16B: thunk + null)
    peW64(idata, hnRva as i64);
    peW64(idata, 0 as i64);
    // IAT (16B: thunk + null)
    peW64(idata, hnRva as i64);
    peW64(idata, 0 as i64);
    // Hint/Name (offset 72: 2B hint + "ExitProcess\0" + pad to 16B)
    peW16(idata, 0);
    idata.writeString("ExitProcess" as u8*);
    idata.writeByte(0);
    while ((idata.len as i32) < 88) idata.writeByte(0);
    // DLL name (offset 88)
    idata.writeString("kernel32.dll" as u8*);
    idata.writeByte(0);

    let idataRawSize = peAlignUp(idata.len as i32, PE_FILE_ALIGN);
    let smRva = idataRva + peAlignUp(idata.len as i32, PE_SEC_ALIGN);
    let smRawSize = peAlignUp(smLen, PE_FILE_ALIGN) if hasStackMap else 0;
    let sizeOfImage = (smRva + peAlignUp(smLen, PE_SEC_ALIGN)) if hasStackMap else smRva;

    // Patch call [rip + disp32] to target IAT[0] (iatRva)
    let callNextRva = textRva + iatCallDispOff + 4;
    enc.patchI32(iatCallDispOff, iatRva - callNextRva);

    let textOff = hdrRawSize;
    let rdataOff = textOff + textRawSize;
    let idataOff = rdataOff + rdataRawSize;
    let smOff = idataOff + idataRawSize;
    let symTableOff = (smOff + smRawSize) if hasStackMap else 0;
    let numSymbols = 2 if hasStackMap else 0;

    // Optional COFF string table & symbols for .ms_stackmap, __ms_stackmap_start, __ms_stackmap_count
    let coffStr = new ByteBuffer(128);
    let coffSym = new ByteBuffer(64);
    if (hasStackMap) {
      peW32(coffStr, 0); // patched with total byte length below
      // Offset 4: ".ms_stackmap"
      coffStr.writeString(".ms_stackmap" as u8*);
      coffStr.writeByte(0);
      let smStartNameOff = coffStr.len as i32;
      coffStr.writeString("__ms_stackmap_start" as u8*);
      coffStr.writeByte(0);
      let smCountNameOff = coffStr.len as i32;
      coffStr.writeString("__ms_stackmap_count" as u8*);
      coffStr.writeByte(0);
      let strLenTotal = coffStr.len as i32;
      coffStr.data[0] = (strLenTotal & 0xff) as u8;
      coffStr.data[1] = ((strLenTotal >> 8) & 0xff) as u8;
      coffStr.data[2] = ((strLenTotal >> 16) & 0xff) as u8;
      coffStr.data[3] = ((strLenTotal >> 24) & 0xff) as u8;

      // Sym 0: __ms_stackmap_start (Section 4 = .ms_stackmap, value = 0, IMAGE_SYM_CLASS_EXTERNAL = 2)
      peW32(coffSym, 0);
      peW32(coffSym, smStartNameOff);
      peW32(coffSym, 0);
      peW16(coffSym, 4);
      peW16(coffSym, 0);
      coffSym.writeByte(2);
      coffSym.writeByte(0);

      // Sym 1: __ms_stackmap_count (Section -1 = IMAGE_SYM_ABSOLUTE, value = smCount)
      peW32(coffSym, 0);
      peW32(coffSym, smCountNameOff);
      peW32(coffSym, smCount);
      peW16(coffSym, 0xffff);
      peW16(coffSym, 0);
      coffSym.writeByte(2);
      coffSym.writeByte(0);
    }

    let totalOutCap = (smOff + smRawSize + (coffSym.len as i32) + (coffStr.len as i32)) if hasStackMap else (idataOff + idataRawSize);
    let out = new ByteBuffer(totalOutCap);

    // 1. DOS Header (64B) + stub (64B) -> PE signature at 0x80
    peW16(out, 0x5a4d); // "MZ"
    for (let i = 0; i < 29; i += 1) peW16(out, 0);
    peW32(out, 0x80);   // e_lfanew = 0x80
    pePadTo(out, 0x80);

    // 2. PE Signature ("PE\0\0")
    out.writeByte(80); out.writeByte(69); out.writeByte(0); out.writeByte(0);

    // 3. COFF File Header (20B)
    peW16(out, PE_MACHINE_AMD64);
    peW16(out, numSecs);    // NumberOfSections: 3 or 4 (+ .ms_stackmap)
    peW32(out, 0);          // TimeDateStamp (0 for determinism)
    peW32(out, symTableOff);// PointerToSymbolTable
    peW32(out, numSymbols); // NumberOfSymbols
    peW16(out, 240);        // SizeOfOptionalHeader (PE32+)
    peW16(out, 0x0022);     // EXECUTABLE_IMAGE | LARGE_ADDRESS_AWARE

    // 4. PE32+ Optional Header (240B)
    peW16(out, PE_OPT_MAGIC_PE32P);
    out.writeByte(14); out.writeByte(0); // Linker version
    peW32(out, textRawSize);             // SizeOfCode
    peW32(out, rdataRawSize + idataRawSize + smRawSize); // SizeOfInitializedData
    peW32(out, 0);                       // SizeOfUninitializedData
    peW32(out, textRva);                 // AddressOfEntryPoint
    peW32(out, textRva);                 // BaseOfCode
    peW64(out, PE_IMAGE_BASE);           // ImageBase
    peW32(out, PE_SEC_ALIGN);            // SectionAlignment
    peW32(out, PE_FILE_ALIGN);           // FileAlignment
    peW16(out, 6); peW16(out, 0);        // OS version
    peW16(out, 0); peW16(out, 0);        // Image version
    peW16(out, 6); peW16(out, 0);        // Subsystem version
    peW32(out, 0);                       // Win32VersionValue
    peW32(out, sizeOfImage);             // SizeOfImage
    peW32(out, hdrRawSize);              // SizeOfHeaders
    peW32(out, 0);                       // CheckSum
    peW16(out, 3);                       // Subsystem = WINDOWS_CUI
    peW16(out, 0x8160);                  // DllCharacteristics (DYNAMIC_BASE | NX_COMPAT | HIGH_ENTROPY_VA | TERMINAL_SERVER_AWARE)
    peW64(out, 0x100000 as i64);         // SizeOfStackReserve
    peW64(out, 0x1000 as i64);           // SizeOfStackCommit
    peW64(out, 0x100000 as i64);         // SizeOfHeapReserve
    peW64(out, 0x1000 as i64);           // SizeOfHeapCommit
    peW32(out, 0);                       // LoaderFlags
    peW32(out, 16);                      // NumberOfRvaAndSizes

    // 16 Data Directories
    for (let di = 0; di < 16; di += 1) {
      if (di == 1) { peW32(out, idataRva); peW32(out, 40); }      // Import Table
      else if (di == 12) { peW32(out, iatRva); peW32(out, 16); }  // IAT
      else { peW32(out, 0); peW32(out, 0); }
    }

    // 5. Section Headers
    peWriteSecHdr(out, ".text" as u8*, text.len as i32, textRva, textRawSize, textOff, 0x60000020);
    peWriteSecHdr(out, ".rdata" as u8*, rdata.len as i32, rdataRva, rdataRawSize, rdataOff, 0x40000040);
    peWriteSecHdr(out, ".idata" as u8*, idata.len as i32, idataRva, idataRawSize, idataOff, 0xc0000040 as i32);
    if (hasStackMap) {
      // COFF long section name "/4" references ".ms_stackmap" at string table offset 4.
      peWriteSecHdr(out, "/4" as u8*, smLen, smRva, smRawSize, smOff, 0x40000040);
    }

    // 6. Section payloads
    pePadTo(out, textOff);
    out.writeBytes(text.data, text.len);
    pePadTo(out, rdataOff);
    out.writeBytes(rdata.data, rdata.len);
    pePadTo(out, idataOff);
    out.writeBytes(idata.data, idata.len);
    pePadTo(out, idataOff + idataRawSize);
    if (hasStackMap) {
      pePadTo(out, smOff);
      out.writeBytes(smData, smLen as isize);
      pePadTo(out, smOff + smRawSize);
      out.writeBytes(coffSym.data, coffSym.len);
      out.writeBytes(coffStr.data, coffStr.len);
    }

    return out;
  }
}

export function emitPe64Mir(mod: MirModule): ByteBuffer {
  return peEmitCore(mod, null, 0);
}

export function emitPe64MirWithStackMap(mod: MirModule, stackmap: ByteBuffer, stackmapCount: i32): ByteBuffer {
  return peEmitCore(mod, stackmap, stackmapCount);
}
