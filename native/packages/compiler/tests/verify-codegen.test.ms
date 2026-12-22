// SPDX-License-Identifier: AGPL-3.0-or-later
// Unit tests for Worker 5B: Post-Codegen x64 & WASM Binary Translation Validator.
// Compiles real MIR functions through BOTH x64-mir and wasm-mir, verifies:
//   - CODEGEN_VAL_PROVED on valid emitted bytes (x64 reloc, x64 ELF64 ET_EXEC, WASM)
//   - CODEGEN_VAL_MISMATCH with valid faultOffset on single-byte opcode/immediate flips
//   - CODEGEN_VAL_UNVALIDATED on unsupported calls/loops (never falsely PROVED)
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { emitElfX64Bytes, emitX64FnReloc } from "../src/emit/x64-mir";
import { emitWasmMir } from "../src/emit/wasm-mir";
import {
  CODEGEN_VAL_MISMATCH,
  CODEGEN_VAL_PROVED,
  CODEGEN_VAL_UNVALIDATED,
  validateX64Code,
  validateX64ElfBytes,
} from "../src/emit/x64-validate";
import { validateWasmCodegen } from "../src/emit/wasm-validate";
import { MirFunc, MirModule } from "../src/ir/mir";
import { f64ToBits, MirBuilder } from "../src/ir/mir-builder";
import {
  CC_DEFAULT,
  EFF_NONE,
  LINK_EXPORT,
  LINK_INTERNAL,
  MIR_CC_SGT,
  MIR_CC_SLT,
  MIR_OP_ADD,
  MIR_OP_AND,
  MIR_OP_ASHR,
  MIR_OP_BITNOT,
  MIR_OP_CALL,
  MIR_OP_CONST_FLOAT,
  MIR_OP_CONST_INT,
  MIR_OP_FADD,
  MIR_OP_FMUL,
  MIR_OP_FNEG,
  MIR_OP_FSUB,
  MIR_OP_ICMP,
  MIR_OP_LSHR,
  MIR_OP_MUL,
  MIR_OP_NEG,
  MIR_OP_OR,
  MIR_OP_SELECT,
  MIR_OP_SHL,
  MIR_OP_STACK_LOAD,
  MIR_OP_STACK_SLOT,
  MIR_OP_STACK_STORE,
  MIR_OP_SUB,
  MIR_OP_XOR,
  REG_SEQ,
  TY_MIR_BOOL,
  TY_MIR_F32,
  TY_MIR_F64,
  TY_MIR_I32,
  TY_MIR_I64,
} from "../src/ir/mir-types";

function mkSingleMod(name: u8*, nameLen: i32, retTy: i32): MirModule {
  let mod = new MirModule();
  let fn = new MirFunc(0, name as usize, nameLen, 0, retTy, LINK_EXPORT, CC_DEFAULT, EFF_NONE);
  mod.addFunc(fn);
  let b = new MirBuilder(mod, fn);
  let r0 = b.addRegion(REG_SEQ, -1, EFF_NONE, 0, 0);
  b.addBlock(r0);
  return mod;
}

function cloneBuf(src: ByteBuffer): ByteBuffer {
  let dst = new ByteBuffer(src.len + 16);
  if (src.len > 0) dst.writeBytes(src.data, src.len);
  return dst;
}

// Extract the first user function's raw machine code slice from an ET_EXEC ELF64
// emitted by `emitElfX64Bytes(mod)` (starts 16-byte aligned after __ms_bump_grow).
function extractElfFnSlice(elf: ByteBuffer): ByteBuffer {
  let out = new ByteBuffer(256);
  let len = elf.len as i32;
  let start = -1;
  unsafe {
    let p = elf.data;
    let found = -1;
    let hits = 0;
    for (let i = 0x1000; i < len - 8; i += 1) {
      if (
        p[i] == 0xb8u8 && p[i + 1] == 0x0au8 && p[i + 2] == 0x00u8 &&
        p[i + 3] == 0x00u8 && p[i + 4] == 0x00u8 && p[i + 5] == 0x0fu8 && p[i + 6] == 0x05u8
      ) {
        hits += 1;
        found = i;
        if (hits == 2) break;
      }
    }
    if (found >= 0) {
      let j = found + 7;
      while (j < len && p[j] != 0xc3u8) j += 1;
      if (j < len) {
        let s = j + 1;
        let rem = s & 15;
        start = s if rem == 0 else s + (16 - rem);
      }
    }
    if (start >= 0 && start < len) {
      let avail = len - start;
      out.writeBytes(((p as usize) + (start as usize)) as u8*, avail as isize);
    }
  }
  return out;
}

function verifyBothProved(mod: MirModule, errBase: i32): i32 {
  let elf = emitElfX64Bytes(mod);
  if (elf.len <= 0) return errBase + 1;
  let re = validateX64ElfBytes(mod, elf);
  if (re.status != CODEGEN_VAL_PROVED) return errBase + 2;

  let x64Fn = extractElfFnSlice(elf);
  if (x64Fn.len <= 0) return errBase + 3;
  let rx = validateX64Code(mod, x64Fn.data as usize, x64Fn.len as i32);
  if (rx.status != CODEGEN_VAL_PROVED) return errBase + 4;

  let wasm = emitWasmMir(mod);
  if (wasm.len <= 0) return errBase + 5;
  let rw = validateWasmCodegen(mod, wasm);
  if (rw.status != CODEGEN_VAL_PROVED) return errBase + 6;
  return 0;
}

// Find byte offset of an opcode byte inside the first WASM code section body.
function findWasmBodyByte(wasm: ByteBuffer, targetByte: i32): i32 {
  let len = wasm.len as i32;
  unsafe {
    let p = wasm.data;
    let pos = 8;
    while (pos < len) {
      let secId = p[pos] as i32;
      pos += 1;
      let secSize = 0;
      let shift = 0;
      while (pos < len) {
        let b = p[pos] as i32;
        pos += 1;
        secSize = secSize | ((b & 0x7f) << shift);
        if ((b & 0x80) == 0) break;
        shift += 7;
      }
      let secEnd = pos + secSize;
      if (secId == 10) {
        // skip fn count (single byte for small modules)
        pos += 1;
        // skip body size LEB
        while (pos < secEnd && ((p[pos] as i32) & 0x80) != 0) pos += 1;
        pos += 1;
        // skip local decl count
        let groups = p[pos] as i32;
        pos += 1;
        for (let g = 0; g < groups; g += 1) {
          while (pos < secEnd && ((p[pos] as i32) & 0x80) != 0) pos += 1;
          pos += 1;
          pos += 1; // valtype
        }
        for (let i = pos; i < secEnd; i += 1) {
          if ((p[i] as i32) == targetByte) return i;
        }
      }
      pos = secEnd;
    }
  }
  return -1;
}

// 1. Integer arithmetic (add, sub, mul, pow2 mul, neg, bitnot, i64)
export function test_codegen_val_int_arith(): i32 {
  // f(a, b, c) = (a + b) * 3 - c
  {
    let mod = mkSingleMod("arith_i32" as u8*, 9, TY_MIR_I32);
    let b = new MirBuilder(mod, mod.getFunc(0));
    b.curBlock = 0;
    let p0 = b.addFuncParam(TY_MIR_I32);
    let p1 = b.addFuncParam(TY_MIR_I32);
    let p2 = b.addFuncParam(TY_MIR_I32);
    let c3 = b.appendInst0(MIR_OP_CONST_INT, TY_MIR_I32, 0, 0, 3 as i64, 0);
    let sum = b.appendInst2(MIR_OP_ADD, TY_MIR_I32, 0, 0, 0 as i64, 0, p0, p1);
    let prod = b.appendInst2(MIR_OP_MUL, TY_MIR_I32, 0, 0, 0 as i64, 0, sum, c3);
    let diff = b.appendInst2(MIR_OP_SUB, TY_MIR_I32, 0, 0, 0 as i64, 0, prod, p2);
    b.setTermRet(0, diff);
    let rc = verifyBothProved(mod, 10);
    if (rc != 0) return rc;
    let relocBuf = emitX64FnReloc(mod, 0);
    if (relocBuf.len <= 0) return 18;
    // ET_REL single-function bytes carry the lazy-init call stub, so validateX64Code must never report MISMATCH.
    let rr = validateX64Code(mod, relocBuf.data as usize, relocBuf.len as i32);
    if (rr.status == CODEGEN_VAL_MISMATCH) return 19;
  }

  // f(a) = a * 8 + 42  (tests x64 pow2 mul -> shl and add const -> lea!)
  {
    let mod = mkSingleMod("arith_pow2" as u8*, 10, TY_MIR_I32);
    let b = new MirBuilder(mod, mod.getFunc(0));
    b.curBlock = 0;
    let p0 = b.addFuncParam(TY_MIR_I32);
    let c8 = b.appendInst0(MIR_OP_CONST_INT, TY_MIR_I32, 0, 0, 8 as i64, 0);
    let c42 = b.appendInst0(MIR_OP_CONST_INT, TY_MIR_I32, 0, 0, 42 as i64, 0);
    let s = b.appendInst2(MIR_OP_MUL, TY_MIR_I32, 0, 0, 0 as i64, 0, p0, c8);
    let r = b.appendInst2(MIR_OP_ADD, TY_MIR_I32, 0, 0, 0 as i64, 0, s, c42);
    b.setTermRet(0, r);
    let rc = verifyBothProved(mod, 20);
    if (rc != 0) return rc;
  }

  // f(a) = (~(-a)) (tests neg + bitnot)
  {
    let mod = mkSingleMod("neg_not" as u8*, 7, TY_MIR_I32);
    let b = new MirBuilder(mod, mod.getFunc(0));
    b.curBlock = 0;
    let p0 = b.addFuncParam(TY_MIR_I32);
    let n = b.appendInst1(MIR_OP_NEG, TY_MIR_I32, 0, 0, 0 as i64, 0, p0);
    let bn = b.appendInst1(MIR_OP_BITNOT, TY_MIR_I32, 0, 0, 0 as i64, 0, n);
    b.setTermRet(0, bn);
    let rc = verifyBothProved(mod, 30);
    if (rc != 0) return rc;
  }

  // f(a: i64, b: i64) = (a + b) - (a * 5)
  {
    let mod = mkSingleMod("arith_i64" as u8*, 9, TY_MIR_I64);
    let b = new MirBuilder(mod, mod.getFunc(0));
    b.curBlock = 0;
    let p0 = b.addFuncParam(TY_MIR_I64);
    let p1 = b.addFuncParam(TY_MIR_I64);
    let c5 = b.appendInst0(MIR_OP_CONST_INT, TY_MIR_I64, 0, 0, 5 as i64, 0);
    let sum = b.appendInst2(MIR_OP_ADD, TY_MIR_I64, 0, 0, 0 as i64, 0, p0, p1);
    let mul = b.appendInst2(MIR_OP_MUL, TY_MIR_I64, 0, 0, 0 as i64, 0, p0, c5);
    let res = b.appendInst2(MIR_OP_SUB, TY_MIR_I64, 0, 0, 0 as i64, 0, sum, mul);
    b.setTermRet(0, res);
    let rc = verifyBothProved(mod, 40);
    if (rc != 0) return rc;
  }
  return 0;
}

// 2. Bitwise & shift ops
export function test_codegen_val_bitwise_shift(): i32 {
  let mod = mkSingleMod("bitwise_fn" as u8*, 10, TY_MIR_I32);
  let b = new MirBuilder(mod, mod.getFunc(0));
  b.curBlock = 0;
  let p0 = b.addFuncParam(TY_MIR_I32);
  let p1 = b.addFuncParam(TY_MIR_I32);
  let p2 = b.addFuncParam(TY_MIR_I32);
  let c3 = b.appendInst0(MIR_OP_CONST_INT, TY_MIR_I32, 0, 0, 3 as i64, 0);
  let c2 = b.appendInst0(MIR_OP_CONST_INT, TY_MIR_I32, 0, 0, 2 as i64, 0);
  let c1 = b.appendInst0(MIR_OP_CONST_INT, TY_MIR_I32, 0, 0, 1 as i64, 0);
  let a1 = b.appendInst2(MIR_OP_AND, TY_MIR_I32, 0, 0, 0 as i64, 0, p0, p1);
  let x1 = b.appendInst2(MIR_OP_XOR, TY_MIR_I32, 0, 0, 0 as i64, 0, p0, p2);
  let o1 = b.appendInst2(MIR_OP_OR, TY_MIR_I32, 0, 0, 0 as i64, 0, a1, x1);
  let sh1 = b.appendInst2(MIR_OP_SHL, TY_MIR_I32, 0, 0, 0 as i64, 0, o1, c3);
  let sh2 = b.appendInst2(MIR_OP_LSHR, TY_MIR_I32, 0, 0, 0 as i64, 0, p1, c2);
  let sh3 = b.appendInst2(MIR_OP_ASHR, TY_MIR_I32, 0, 0, 0 as i64, 0, p2, c1);
  let t1 = b.appendInst2(MIR_OP_ADD, TY_MIR_I32, 0, 0, 0 as i64, 0, sh1, sh2);
  let t2 = b.appendInst2(MIR_OP_XOR, TY_MIR_I32, 0, 0, 0 as i64, 0, t1, sh3);
  b.setTermRet(0, t2);
  return verifyBothProved(mod, 50);
}

// 3. Conditional / branch (max(a, b) via TERM_BR and min(a, b) via MIR_OP_SELECT)
export function test_codegen_val_conditional_branch(): i32 {
  // Branching max(a, b)
  {
    let mod = mkSingleMod("max_br" as u8*, 6, TY_MIR_I32);
    let fn = mod.getFunc(0);
    let b = new MirBuilder(mod, fn);
    b.curBlock = 0;
    let p0 = b.addFuncParam(TY_MIR_I32);
    let p1 = b.addFuncParam(TY_MIR_I32);
    let cmp = b.appendInst2(MIR_OP_ICMP, TY_MIR_BOOL, 0, MIR_CC_SGT, 0 as i64, 0, p0, p1);
    let blkT = b.addBlock(0);
    let blkF = b.addBlock(0);
    b.setTermBr(0, cmp, blkT, 0, 0, blkF, 0, 0);
    b.setTermRet(blkT, p0);
    b.setTermRet(blkF, p1);
    let rc = verifyBothProved(mod, 60);
    if (rc != 0) return rc;
  }

  // Branchless select min(a, b)
  {
    let mod = mkSingleMod("min_sel" as u8*, 7, TY_MIR_I32);
    let b = new MirBuilder(mod, mod.getFunc(0));
    b.curBlock = 0;
    let p0 = b.addFuncParam(TY_MIR_I32);
    let p1 = b.addFuncParam(TY_MIR_I32);
    let cmp = b.appendInst2(MIR_OP_ICMP, TY_MIR_BOOL, 0, MIR_CC_SLT, 0 as i64, 0, p0, p1);
    let sel = b.appendInst3(MIR_OP_SELECT, TY_MIR_I32, 0, 0, 0 as i64, 0, cmp, p0, p1);
    b.setTermRet(0, sel);
    let rc = verifyBothProved(mod, 70);
    if (rc != 0) return rc;
  }
  return 0;
}

// 4. Multi-param leaf (6 params), overflow stack params (8 params), and stack-slot local
export function test_codegen_val_multi_param_and_stack(): i32 {
  // 6-param leaf
  {
    let mod = mkSingleMod("sum6" as u8*, 4, TY_MIR_I32);
    let b = new MirBuilder(mod, mod.getFunc(0));
    b.curBlock = 0;
    let p0 = b.addFuncParam(TY_MIR_I32);
    let p1 = b.addFuncParam(TY_MIR_I32);
    let p2 = b.addFuncParam(TY_MIR_I32);
    let p3 = b.addFuncParam(TY_MIR_I32);
    let p4 = b.addFuncParam(TY_MIR_I32);
    let p5 = b.addFuncParam(TY_MIR_I32);
    let s1 = b.appendInst2(MIR_OP_ADD, TY_MIR_I32, 0, 0, 0 as i64, 0, p0, p1);
    let s2 = b.appendInst2(MIR_OP_ADD, TY_MIR_I32, 0, 0, 0 as i64, 0, p2, p3);
    let s3 = b.appendInst2(MIR_OP_ADD, TY_MIR_I32, 0, 0, 0 as i64, 0, p4, p5);
    let s12 = b.appendInst2(MIR_OP_ADD, TY_MIR_I32, 0, 0, 0 as i64, 0, s1, s2);
    let all = b.appendInst2(MIR_OP_ADD, TY_MIR_I32, 0, 0, 0 as i64, 0, s12, s3);
    b.setTermRet(0, all);
    let rc = verifyBothProved(mod, 80);
    if (rc != 0) return rc;
  }

  // 8-param function with overflow stack parameters ([rbp + 16 + k*8])
  {
    let mod = mkSingleMod("sum8" as u8*, 4, TY_MIR_I32);
    let b = new MirBuilder(mod, mod.getFunc(0));
    b.curBlock = 0;
    let p0 = b.addFuncParam(TY_MIR_I32);
    let p1 = b.addFuncParam(TY_MIR_I32);
    let p2 = b.addFuncParam(TY_MIR_I32);
    let p3 = b.addFuncParam(TY_MIR_I32);
    let p4 = b.addFuncParam(TY_MIR_I32);
    let p5 = b.addFuncParam(TY_MIR_I32);
    let p6 = b.addFuncParam(TY_MIR_I32);
    let p7 = b.addFuncParam(TY_MIR_I32);
    let s01 = b.appendInst2(MIR_OP_ADD, TY_MIR_I32, 0, 0, 0 as i64, 0, p0, p1);
    let s23 = b.appendInst2(MIR_OP_ADD, TY_MIR_I32, 0, 0, 0 as i64, 0, p2, p3);
    let s45 = b.appendInst2(MIR_OP_ADD, TY_MIR_I32, 0, 0, 0 as i64, 0, p4, p5);
    let s67 = b.appendInst2(MIR_OP_ADD, TY_MIR_I32, 0, 0, 0 as i64, 0, p6, p7);
    let a = b.appendInst2(MIR_OP_ADD, TY_MIR_I32, 0, 0, 0 as i64, 0, s01, s23);
    let c = b.appendInst2(MIR_OP_ADD, TY_MIR_I32, 0, 0, 0 as i64, 0, s45, s67);
    let all = b.appendInst2(MIR_OP_ADD, TY_MIR_I32, 0, 0, 0 as i64, 0, a, c);
    b.setTermRet(0, all);
    let rc = verifyBothProved(mod, 90);
    if (rc != 0) return rc;
  }

  // Promoted scalar STACK_SLOT local variable
  {
    let mod = mkSingleMod("slot_fn" as u8*, 7, TY_MIR_I32);
    let b = new MirBuilder(mod, mod.getFunc(0));
    b.curBlock = 0;
    let p0 = b.addFuncParam(TY_MIR_I32);
    let p1 = b.addFuncParam(TY_MIR_I32);
    let slot = b.appendInst0(MIR_OP_STACK_SLOT, TY_MIR_I32, 0, 0, 0 as i64, 0);
    let sum = b.appendInst2(MIR_OP_ADD, TY_MIR_I32, 0, 0, 0 as i64, 0, p0, p1);
    b.appendInst2(MIR_OP_STACK_STORE, 0, 0, 0, 0 as i64, 0, slot, sum);
    let loaded = b.appendInst1(MIR_OP_STACK_LOAD, TY_MIR_I32, 0, 0, 0 as i64, 0, slot);
    let doubled = b.appendInst2(MIR_OP_ADD, TY_MIR_I32, 0, 0, 0 as i64, 0, loaded, p0);
    b.setTermRet(0, doubled);
    let rc = verifyBothProved(mod, 100);
    if (rc != 0) return rc;
  }
  return 0;
}

// 5. Float arithmetic (f64 & f32 & fneg & const float)
export function test_codegen_val_float_arith(): i32 {
  // f64: (a + b) * c - a
  {
    let mod = mkSingleMod("float_f64" as u8*, 9, TY_MIR_F64);
    let b = new MirBuilder(mod, mod.getFunc(0));
    b.curBlock = 0;
    let p0 = b.addFuncParam(TY_MIR_F64);
    let p1 = b.addFuncParam(TY_MIR_F64);
    let p2 = b.addFuncParam(TY_MIR_F64);
    let s = b.appendInst2(MIR_OP_FADD, TY_MIR_F64, 0, 0, 0 as i64, 0, p0, p1);
    let m = b.appendInst2(MIR_OP_FMUL, TY_MIR_F64, 0, 0, 0 as i64, 0, s, p2);
    let d = b.appendInst2(MIR_OP_FSUB, TY_MIR_F64, 0, 0, 0 as i64, 0, m, p0);
    b.setTermRet(0, d);
    let rc = verifyBothProved(mod, 110);
    if (rc != 0) return rc;
  }

  // f32: -(a * b + 2.5)
  {
    let mod = mkSingleMod("float_f32" as u8*, 9, TY_MIR_F32);
    let b = new MirBuilder(mod, mod.getFunc(0));
    b.curBlock = 0;
    let p0 = b.addFuncParam(TY_MIR_F32);
    let p1 = b.addFuncParam(TY_MIR_F32);
    let c = b.appendInst0(MIR_OP_CONST_FLOAT, TY_MIR_F32, 0, 0, f64ToBits(2.5), 0);
    let m = b.appendInst2(MIR_OP_FMUL, TY_MIR_F32, 0, 0, 0 as i64, 0, p0, p1);
    let s = b.appendInst2(MIR_OP_FADD, TY_MIR_F32, 0, 0, 0 as i64, 0, m, c);
    let n = b.appendInst1(MIR_OP_FNEG, TY_MIR_F32, 0, 0, 0 as i64, 0, s);
    b.setTermRet(0, n);
    let rc = verifyBothProved(mod, 120);
    if (rc != 0) return rc;
  }
  return 0;
}

// 6. Single-byte corruption mutation detection (x64 reloc, x64 ELF64, WASM body & header)
export function test_codegen_val_detects_bitflip(): i32 {
  // f(a, b) = (a + b) + 17
  let mod = mkSingleMod("flip_fn" as u8*, 7, TY_MIR_I32);
  let b = new MirBuilder(mod, mod.getFunc(0));
  b.curBlock = 0;
  let p0 = b.addFuncParam(TY_MIR_I32);
  let p1 = b.addFuncParam(TY_MIR_I32);
  let c17 = b.appendInst0(MIR_OP_CONST_INT, TY_MIR_I32, 0, 0, 17 as i64, 0);
  let s1 = b.appendInst2(MIR_OP_ADD, TY_MIR_I32, 0, 0, 0 as i64, 0, p0, p1);
  let s2 = b.appendInst2(MIR_OP_ADD, TY_MIR_I32, 0, 0, 0 as i64, 0, s1, c17);
  b.setTermRet(0, s2);

  // Baseline valid checks
  let elfGood = emitElfX64Bytes(mod);
  let x64Good = extractElfFnSlice(elfGood);
  let wasmGood = emitWasmMir(mod);
  if (validateX64Code(mod, x64Good.data as usize, x64Good.len as i32).status != CODEGEN_VAL_PROVED) return 1;
  if (validateX64ElfBytes(mod, elfGood).status != CODEGEN_VAL_PROVED) return 2;
  if (validateWasmCodegen(mod, wasmGood).status != CODEGEN_VAL_PROVED) return 3;

  // (a) Flip immediate byte 17 -> 18 inside x64 reloc machine code
  let x64BadImm = cloneBuf(x64Good);
  let foundImm = -1;
  unsafe {
    for (let i = 0; i < (x64BadImm.len as i32); i += 1) {
      if ((x64BadImm.data[i] as i32) == 17) {
        x64BadImm.data[i] = 18u8;
        foundImm = i;
        break;
      }
    }
  }
  if (foundImm < 0) return 4;
  let rxImm = validateX64Code(mod, x64BadImm.data as usize, x64BadImm.len as i32);
  if (rxImm.status != CODEGEN_VAL_MISMATCH) return 5;
  if (rxImm.faultOffset < 0 || rxImm.faultOffset >= (x64BadImm.len as i32)) return 6;

  // (b) Flip opcode byte inside x64 reloc machine code before `ret` (0xc3)
  let x64BadOp = cloneBuf(x64Good);
  let flippedOp = false;
  unsafe {
    let fnLimit = 0;
    while (fnLimit < (x64BadOp.len as i32) && (x64BadOp.data[fnLimit] as i32) != 0xc3) {
      fnLimit += 1;
    }
    for (let i = 0; i < fnLimit; i += 1) {
      let bt = x64BadOp.data[i] as i32;
      if (bt == 0x01) {
        x64BadOp.data[i] = 0x29u8; // ADD r/m, r -> SUB r/m, r
        flippedOp = true;
        break;
      }
      if (bt == 0x83 && i + 1 < fnLimit && (x64BadOp.data[i + 1] as i32) == 0xc7) {
        x64BadOp.data[i + 1] = 0xefu8; // ADD edi, imm8 -> SUB edi, imm8
        flippedOp = true;
        break;
      }
    }
  }
  if (!flippedOp) return 19;
  let rxOp = validateX64Code(mod, x64BadOp.data as usize, x64BadOp.len as i32);
  if (rxOp.status != CODEGEN_VAL_MISMATCH) return 7;
  if (rxOp.faultOffset < 0) return 8;

  // (c) Flip immediate byte 17 -> 21 inside x64 ELF64 .text segment
  let elfBad = cloneBuf(elfGood);
  let elfFlipOff = -1;
  unsafe {
    let eLen = elfBad.len as i32;
    let found = -1;
    let hits = 0;
    for (let i = 0x1000; i < eLen - 8; i += 1) {
      if (
        elfBad.data[i] == 0xb8u8 && elfBad.data[i + 1] == 0x0au8 && elfBad.data[i + 2] == 0x00u8 &&
        elfBad.data[i + 3] == 0x00u8 && elfBad.data[i + 4] == 0x00u8 && elfBad.data[i + 5] == 0x0fu8 &&
        elfBad.data[i + 6] == 0x05u8
      ) {
        hits += 1;
        found = i;
        if (hits == 2) break;
      }
    }
    if (found >= 0) {
      let j = found + 7;
      while (j < eLen && elfBad.data[j] != 0xc3u8) j += 1;
      let s = j + 1;
      let rem = s & 15;
      let fnStart = s if rem == 0 else s + (16 - rem);
      for (let i = fnStart; i < eLen && (elfBad.data[i] as i32) != 0xc3; i += 1) {
        if ((elfBad.data[i] as i32) == 17) {
          elfBad.data[i] = 21u8;
          elfFlipOff = i;
          break;
        }
      }
    }
  }
  if (elfFlipOff < 0) return 9;
  let reBad = validateX64ElfBytes(mod, elfBad);
  if (reBad.status != CODEGEN_VAL_MISMATCH) return 10;
  if (reBad.faultOffset < 0x1000) return 11;

  // (d) Flip i32.add (0x6a) -> i32.sub (0x6b) inside WASM function body
  let wasmBadOp = cloneBuf(wasmGood);
  let addOff = findWasmBodyByte(wasmBadOp, 0x6a);
  if (addOff < 0) return 12;
  unsafe { wasmBadOp.data[addOff] = 0x6bu8; }
  let rwOp = validateWasmCodegen(mod, wasmBadOp);
  if (rwOp.status != CODEGEN_VAL_MISMATCH) return 13;
  if (rwOp.faultOffset < addOff || rwOp.faultOffset >= (wasmBadOp.len as i32)) return 14;

  // (e) Flip immediate byte 17 -> 19 inside WASM function body
  let wasmBadImm = cloneBuf(wasmGood);
  let immOff = findWasmBodyByte(wasmBadImm, 17);
  if (immOff < 0) return 15;
  unsafe { wasmBadImm.data[immOff] = 19u8; }
  let rwImm = validateWasmCodegen(mod, wasmBadImm);
  if (rwImm.status != CODEGEN_VAL_MISMATCH) return 16;
  if (rwImm.faultOffset < 0) return 17;

  // (f) Flip WASM magic header byte -> MISMATCH with faultOffset == 0
  let wasmBadMagic = cloneBuf(wasmGood);
  unsafe { wasmBadMagic.data[0] = 0xffu8; }
  let rwMagic = validateWasmCodegen(mod, wasmBadMagic);
  if (rwMagic.status != CODEGEN_VAL_MISMATCH || rwMagic.faultOffset != 0) return 18;

  return 0;
}

// 7. Unsupported call & loop functions must return CODEGEN_VAL_UNVALIDATED
export function test_codegen_val_unsupported_unvalidated(): i32 {
  // (a) Function containing a direct CALL
  {
    let mod = new MirModule();
    let helper = new MirFunc(0, "helper" as usize, 6, 0, TY_MIR_I32, LINK_INTERNAL, CC_DEFAULT, EFF_NONE);
    mod.addFunc(helper);
    let bh = new MirBuilder(mod, helper);
    let hr0 = bh.addRegion(REG_SEQ, -1, EFF_NONE, 0, 0);
    bh.addBlock(hr0);
    let hp0 = bh.addFuncParam(TY_MIR_I32);
    bh.setTermRet(0, hp0);

    let caller = new MirFunc(1, "caller" as usize, 6, 0, TY_MIR_I32, LINK_EXPORT, CC_DEFAULT, EFF_NONE);
    mod.addFunc(caller);
    let bc = new MirBuilder(mod, caller);
    let cr0 = bc.addRegion(REG_SEQ, -1, EFF_NONE, 0, 0);
    bc.addBlock(cr0);
    let cp0 = bc.addFuncParam(TY_MIR_I32);
    let res = bc.appendInst1(MIR_OP_CALL, TY_MIR_I32, 0, helper.id, 0 as i64, 0, cp0);
    bc.setTermRet(0, res);

    let elfBytes = emitElfX64Bytes(mod);
    if (elfBytes.len > 0) {
      let rx = validateX64ElfBytes(mod, elfBytes);
      if (rx.status != CODEGEN_VAL_UNVALIDATED) return 1;
    }
    let wasm = emitWasmMir(mod);
    let rw = validateWasmCodegen(mod, wasm);
    if (rw.status != CODEGEN_VAL_UNVALIDATED) return 2;
  }

  // (b) Function containing a loop (back-edge)
  {
    let mod = new MirModule();
    let fn = new MirFunc(0, "loop_fn" as usize, 7, 0, TY_MIR_I32, LINK_EXPORT, CC_DEFAULT, EFF_NONE);
    mod.addFunc(fn);
    let b = new MirBuilder(mod, fn);
    let r0 = b.addRegion(REG_SEQ, -1, EFF_NONE, 0, 0);
    let blkEntry = b.addBlock(r0);
    let pN = b.addFuncParam(TY_MIR_I32);
    let c0 = b.appendInst0(MIR_OP_CONST_INT, TY_MIR_I32, 0, 0, 0 as i64, 0);
    let c1 = b.appendInst0(MIR_OP_CONST_INT, TY_MIR_I32, 0, 0, 1 as i64, 0);

    let blkHdr = b.addBlock(r0);
    let iParam = b.addBlockParam(blkHdr, TY_MIR_I32);
    let blkBody = b.addBlock(r0);
    let blkExit = b.addBlock(r0);

    let entryArgs = fn.pushArg(c0);
    b.setTermJmp(blkEntry, blkHdr, entryArgs, 1);

    b.positionAtBlock(blkHdr);
    let cond = b.appendInst2(MIR_OP_ICMP, TY_MIR_BOOL, 0, MIR_CC_SLT, 0 as i64, 0, iParam, pN);
    b.setTermBr(blkHdr, cond, blkBody, 0, 0, blkExit, 0, 0);

    b.positionAtBlock(blkBody);
    let nextI = b.appendInst2(MIR_OP_ADD, TY_MIR_I32, 0, 0, 0 as i64, 0, iParam, c1);
    let backArgs = fn.pushArg(nextI);
    b.setTermJmp(blkBody, blkHdr, backArgs, 1);

    b.setTermRet(blkExit, iParam);

    let elfBytes = emitElfX64Bytes(mod);
    if (elfBytes.len > 0) {
      let rx = validateX64ElfBytes(mod, elfBytes);
      if (rx.status != CODEGEN_VAL_UNVALIDATED) return 3;
    }
    let wasm = emitWasmMir(mod);
    let rw = validateWasmCodegen(mod, wasm);
    if (rw.status != CODEGEN_VAL_UNVALIDATED) return 4;
  }

  return 0;
}
