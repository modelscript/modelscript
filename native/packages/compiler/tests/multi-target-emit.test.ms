// SPDX-License-Identifier: AGPL-3.0-or-later
// Multi-target direct MIR backend verification tests:
//   - AArch64 ELF64 (EM_AARCH64 = 183)
//   - RISC-V RV64IMAFD ELF64 & RV32IMAF ELF32 (EM_RISCV = 243)
//   - ARM Cortex-M4F Thumb-2 ELF32 (EM_ARM = 40)
//   - Windows x86-64 PE32+ (MZ + PE\0\0 + AMD64 = 0x8664)
//   - AMDGPU RDNA2/GFX1030 HSACO ELF64 (EM_AMDGPU = 224, EI_OSABI = 64)
//   - Intel Xe / Gen12.7+ container ("XEKN" + descriptors + SPIR-V + EU ISA + batch buffer)
import { arenaInit } from "@modelscript/std/mem/arena";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String } from "@modelscript/std/text/string";
import { emitAArch64Mir } from "../src/emit/aarch64-mir";
import { emitAmdgpuMir } from "../src/emit/amdgpu-mir";
import { emitIntelXeMir } from "../src/emit/intel-xe-mir";
import { emitPe64Mir } from "../src/emit/pe64";
import { emitRiscv32Mir, emitRiscvMir } from "../src/emit/riscv-mir";
import { emitThumbMir } from "../src/emit/thumb-mir";
import { MirFunc, MirModule } from "../src/ir/mir";
import { f64ToBits, MirBuilder } from "../src/ir/mir-builder";
import {
  AS_GLOBAL,
  AS_STORAGE_RW,
  CC_DEFAULT,
  CC_KERNEL,
  EFF_ALL,
  LINK_EXPORT,
  LINK_INTERNAL,
  MIR_CC_SLT,
  MIR_OP_ADD,
  MIR_OP_BUILTIN,
  MIR_OP_CALL,
  MIR_OP_CONST_FLOAT,
  MIR_OP_CONST_INT,
  MIR_OP_FMA,
  MIR_OP_ICMP,
  MIR_OP_INDEX_ADDR,
  MIR_OP_LOAD,
  MIR_OP_MUL,
  MIR_OP_STORE,
  MIR_OP_STR_ADDR,
  MIR_OP_SUBGROUP_OP,
  REG_SEQ,
  SG_REDUCE_ADD_F32,
  TY_MIR_BOOL,
  TY_MIR_F32,
  TY_MIR_I32,
  TY_MIR_VOID,
  UNIF_WORKGROUP,
} from "../src/ir/mir-types";
import { BUILTIN_LOCAL_ID_X, BUILTIN_WORKGROUP_BARRIER } from "../src/ir/types";

function rdU8(b: ByteBuffer, off: i32): i32 {
  if (off < 0 || (off as isize) >= b.len) return -1;
  unsafe { return b.data[off] as i32; }
}

function rdU16(b: ByteBuffer, off: i32): i32 {
  return rdU8(b, off) | (rdU8(b, off + 1) << 8);
}

function rdU32(b: ByteBuffer, off: i32): i32 {
  return rdU8(b, off) | (rdU8(b, off + 1) << 8) | (rdU8(b, off + 2) << 16) | (rdU8(b, off + 3) << 24);
}

function rdU64Lo(b: ByteBuffer, off: i32): i32 { return rdU32(b, off); }
function rdU64Hi(b: ByteBuffer, off: i32): i32 { return rdU32(b, off + 4); }

function checkElfMagic(b: ByteBuffer): bool {
  return b.len >= 64 &&
    rdU8(b, 0) == 0x7f &&
    rdU8(b, 1) == 69 && // 'E'
    rdU8(b, 2) == 76 && // 'L'
    rdU8(b, 3) == 70;   // 'F'
}

function containsU32(b: ByteBuffer, start: i32, end: i32, needle: i32): bool {
  let off = start;
  while (off + 4 <= end && off + 4 <= (b.len as i32)) {
    if (rdU32(b, off) == needle) return true;
    off += 4;
  }
  return false;
}

function containsU16(b: ByteBuffer, start: i32, end: i32, needle: i32): bool {
  let off = start;
  while (off + 2 <= end && off + 2 <= (b.len as i32)) {
    if (rdU16(b, off) == needle) return true;
    off += 2;
  }
  return false;
}

function containsU8(b: ByteBuffer, start: i32, end: i32, needle: i32): bool {
  let off = start;
  while (off < end && off < (b.len as i32)) {
    if (rdU8(b, off) == needle) return true;
    off += 1;
  }
  return false;
}

function bytesEqualAll(a: ByteBuffer, b: ByteBuffer): bool {
  if (a.len != b.len) return false;
  unsafe {
    for (let i: isize = 0; i < a.len; i += 1) {
      if (a.data[i] != b.data[i]) return false;
    }
  }
  return true;
}

function containsAscii(b: ByteBuffer, lit: u8*, litLen: i32): bool {
  let n = b.len as i32;
  unsafe {
    for (let i = 0; i + litLen <= n; i += 1) {
      let ok = true;
      for (let j = 0; j < litLen; j += 1) {
        if (b.data[i + j] != lit[j]) { ok = false; break; }
      }
      if (ok) return true;
    }
  }
  return false;
}

function buildMultiTargetModule(): MirModule {
  let mod = new MirModule();
  let ptrF32 = mod.internPtrType(TY_MIR_F32, AS_STORAGE_RW);
  mod.addGlobal("g_counter" as usize, 9, TY_MIR_I32, 1, 7 as i64, AS_GLOBAL, LINK_INTERNAL, 0);
  let msg: String = "hello-multi-target";
  mod.addStringWithOffset(msg.data as usize, msg.len as i32, 0);

  // fn 0: add_mul(a: i32, b: i32) -> i32
  let fn0 = new MirFunc(0, "add_mul" as usize, 7, TY_MIR_VOID, TY_MIR_I32, LINK_EXPORT, CC_DEFAULT, EFF_ALL);
  mod.addFunc(fn0);
  let b0 = new MirBuilder(mod, fn0);
  let r0 = b0.addRegion(REG_SEQ, -1, EFF_ALL, UNIF_WORKGROUP, 0);
  let bb0 = b0.addBlock(r0);
  b0.positionAtBlock(bb0);
  let p0 = b0.addFuncParam(TY_MIR_I32);
  let p1 = b0.addFuncParam(TY_MIR_I32);
  let sum = b0.appendInst2(MIR_OP_ADD, TY_MIR_I32, 0, 0, 0 as i64, 0, p0, p1);
  let prod = b0.appendInst2(MIR_OP_MUL, TY_MIR_I32, 0, 0, 0 as i64, 0, sum, p1);
  b0.setTermRet(bb0, prod);

  // fn 1: fma_f32(a: f32, b: f32, c: f32) -> f32
  let fn1 = new MirFunc(0, "fma_f32" as usize, 7, TY_MIR_VOID, TY_MIR_F32, LINK_EXPORT, CC_DEFAULT, EFF_ALL);
  mod.addFunc(fn1);
  let b1 = new MirBuilder(mod, fn1);
  let r1 = b1.addRegion(REG_SEQ, -1, EFF_ALL, UNIF_WORKGROUP, 0);
  let bb1 = b1.addBlock(r1);
  b1.positionAtBlock(bb1);
  let fp0 = b1.addFuncParam(TY_MIR_F32);
  let fp1 = b1.addFuncParam(TY_MIR_F32);
  let fp2 = b1.addFuncParam(TY_MIR_F32);
  let fmaV = b1.appendInst3(MIR_OP_FMA, TY_MIR_F32, 0, 0, 0 as i64, 0, fp0, fp1, fp2);
  b1.setTermRet(bb1, fmaV);

  // fn 2: main() -> i32 (calls add_mul, branches on icmp, reads string address)
  let fn2 = new MirFunc(0, "main" as usize, 4, TY_MIR_VOID, TY_MIR_I32, LINK_EXPORT, CC_DEFAULT, EFF_ALL);
  mod.addFunc(fn2);
  let b2 = new MirBuilder(mod, fn2);
  let r2 = b2.addRegion(REG_SEQ, -1, EFF_ALL, UNIF_WORKGROUP, 0);
  let mEntry = b2.addBlock(r2);
  let mThen = b2.addBlock(r2);
  let mElse = b2.addBlock(r2);
  b2.positionAtBlock(mEntry);
  let c3 = b2.appendInst0(MIR_OP_CONST_INT, TY_MIR_I32, 0, 0, 3 as i64, 0);
  let c5 = b2.appendInst0(MIR_OP_CONST_INT, TY_MIR_I32, 0, 0, 5 as i64, 0);
  let _saddr = b2.appendInst0(MIR_OP_STR_ADDR, TY_MIR_I32, 0, 0, 0 as i64, 0);
  let res = b2.appendInst2(MIR_OP_CALL, TY_MIR_I32, 0, 0, 0 as i64, 0, c3, c5);
  let cmp = b2.appendInst2(MIR_OP_ICMP, TY_MIR_BOOL, 0, MIR_CC_SLT, 0 as i64, 0, res, c5);
  b2.setTermBr(mEntry, cmp, mThen, 0, 0, mElse, 0, 0);
  b2.positionAtBlock(mThen);
  b2.setTermRet(mThen, c3);
  b2.positionAtBlock(mElse);
  b2.setTermRet(mElse, res);

  // fn 3: GPU kernel vec_axpy(out, a, x)
  let fn3 = new MirFunc(0, "vec_axpy" as usize, 8, TY_MIR_VOID, TY_MIR_VOID, LINK_EXPORT, CC_KERNEL, EFF_ALL);
  fn3.wgSizeX = 64;
  fn3.wgSizeY = 1;
  fn3.wgSizeZ = 1;
  mod.addFunc(fn3);
  let b3 = new MirBuilder(mod, fn3);
  let r3 = b3.addRegion(REG_SEQ, -1, EFF_ALL, UNIF_WORKGROUP, 0);
  let kb0 = b3.addBlock(r3);
  b3.positionAtBlock(kb0);
  let kOut = b3.addFuncParam(ptrF32);
  let kX = b3.addFuncParam(ptrF32);
  let tid = b3.appendInst0(MIR_OP_BUILTIN, TY_MIR_I32, 0, BUILTIN_LOCAL_ID_X, 0 as i64, 0);
  let xAddr = b3.appendInst2(MIR_OP_INDEX_ADDR, ptrF32, 0, 4, 0 as i64, 0, kX, tid);
  let xVal = b3.appendInst1(MIR_OP_LOAD, TY_MIR_F32, 0, 0, 0 as i64, 0, xAddr);
  let alpha = b3.appendInst0(MIR_OP_CONST_FLOAT, TY_MIR_F32, 0, 0, f64ToBits(2.0), 0);
  let beta = b3.appendInst0(MIR_OP_CONST_FLOAT, TY_MIR_F32, 0, 0, f64ToBits(1.0), 0);
  let yVal = b3.appendInst3(MIR_OP_FMA, TY_MIR_F32, 0, 0, 0 as i64, 0, alpha, xVal, beta);
  let redVal = b3.appendInst1(MIR_OP_SUBGROUP_OP, TY_MIR_F32, 0, SG_REDUCE_ADD_F32, 0 as i64, 0, yVal);
  let _bar = b3.appendInst0(MIR_OP_BUILTIN, TY_MIR_VOID, 0, BUILTIN_WORKGROUP_BARRIER, 0 as i64, 0);
  let oAddr = b3.appendInst2(MIR_OP_INDEX_ADDR, ptrF32, 0, 4, 0 as i64, 0, kOut, tid);
  b3.appendInst2(MIR_OP_STORE, TY_MIR_VOID, 0, 0, 0 as i64, 0, oAddr, redVal);
  b3.setTermRet(kb0, -1);

  return mod;
}

export function test_aarch64_elf64(): i32 {
  arenaInit(32);
  let mod = buildMultiTargetModule();
  let a = emitAArch64Mir(mod);
  let b = emitAArch64Mir(mod);
  if (!checkElfMagic(a)) return 1;
  if (rdU8(a, 4) != 2 || rdU8(a, 5) != 1) return 2; // ELFCLASS64, ELFDATA2LSB
  if (rdU16(a, 16) != 2) return 3;                   // ET_EXEC
  if (rdU16(a, 18) != 183) return 4;                 // EM_AARCH64
  if (rdU64Lo(a, 24) != 0x401000) return 5;          // e_entry
  if (rdU16(a, 56) != 3) return 6;                   // e_phnum
  if (rdU16(a, 60) != 8) return 7;                   // e_shnum
  if (!containsU32(a, 0x1000, a.len as i32, 0xd65f03c0 as i32)) return 8; // ret
  if (!containsU32(a, 0x1000, a.len as i32, 0xd4000001 as i32)) return 9; // svc #0
  if (!containsAscii(a, "add_mul" as u8*, 7)) return 10;
  if (!bytesEqualAll(a, b)) return 11;
  return 0;
}

export function test_riscv_elf64_and_elf32(): i32 {
  arenaInit(32);
  let mod = buildMultiTargetModule();
  let rv64 = emitRiscvMir(mod);
  let rv64b = emitRiscvMir(mod);
  if (!checkElfMagic(rv64)) return 1;
  if (rdU8(rv64, 4) != 2 || rdU8(rv64, 5) != 1) return 2;
  if (rdU16(rv64, 18) != 243) return 3;                // EM_RISCV
  if (rdU64Lo(rv64, 24) != 0x11000) return 4;          // e_entry
  if (rdU32(rv64, 48) != 4) return 5;                  // EF_RISCV_FLOAT_ABI_DOUBLE
  if (rdU16(rv64, 60) != 8) return 6;                  // e_shnum
  if (!containsU32(rv64, 0x1000, rv64.len as i32, 0x00000073)) return 7; // ecall
  if (!containsU32(rv64, 0x1000, rv64.len as i32, 0x00008067)) return 8; // ret (jalr x0, 0(ra))
  if (!containsAscii(rv64, "fma_f32" as u8*, 7)) return 9;
  if (!bytesEqualAll(rv64, rv64b)) return 10;

  let rv32 = emitRiscv32Mir(mod);
  if (!checkElfMagic(rv32)) return 11;
  if (rdU8(rv32, 4) != 1) return 12;                   // ELFCLASS32
  if (rdU16(rv32, 18) != 243) return 13;               // EM_RISCV
  if (rdU32(rv32, 24) != (0x80000000 as i32)) return 14;
  if (rdU32(rv32, 36) != 2) return 15;                 // EF_RISCV_FLOAT_ABI_SINGLE
  return 0;
}

export function test_thumb_cortex_m4_elf32(): i32 {
  arenaInit(32);
  let mod = buildMultiTargetModule();
  let a = emitThumbMir(mod);
  let b = emitThumbMir(mod);
  if (!checkElfMagic(a)) return 1;
  if (rdU8(a, 4) != 1 || rdU8(a, 5) != 1) return 2;   // ELFCLASS32, ELFDATA2LSB
  if (rdU16(a, 16) != 2) return 3;                     // ET_EXEC
  if (rdU16(a, 18) != 40) return 4;                    // EM_ARM
  let entry = rdU32(a, 24);
  if ((entry & 1) != 1) return 5;                      // Thumb entry bit
  if (rdU32(a, 36) != 0x05000400) return 6;            // EABI5 hard-float
  if (rdU32(a, 0x1000) != 0x20020000) return 7;        // Initial MSP
  if (rdU32(a, 0x1004) != entry) return 8;             // Reset_Handler vector
  if ((rdU32(a, 0x1008) & 1) != 1) return 9;           // Default_Handler Thumb bit
  if (!containsU16(a, 0x1000, a.len as i32, 0xbf30)) return 10; // wfi
  if (!containsU16(a, 0x1000, a.len as i32, 0xbdf0)) return 11; // pop {..., pc}
  if (!bytesEqualAll(a, b)) return 12;
  return 0;
}

export function test_pe64_windows_amd64(): i32 {
  arenaInit(32);
  let mod = buildMultiTargetModule();
  let a = emitPe64Mir(mod);
  let b = emitPe64Mir(mod);
  if (rdU8(a, 0) != 0x4d || rdU8(a, 1) != 0x5a) return 1; // "MZ"
  let peOff = rdU32(a, 0x3c);
  if (peOff != 0x80) return 2;
  if (rdU8(a, peOff) != 80 || rdU8(a, peOff + 1) != 69 || rdU8(a, peOff + 2) != 0 || rdU8(a, peOff + 3) != 0) return 3; // "PE\0\0"
  let coff = peOff + 4;
  if (rdU16(a, coff) != 0x8664) return 4;                 // IMAGE_FILE_MACHINE_AMD64
  if (rdU16(a, coff + 2) != 3) return 5;                  // 3 sections (.text, .rdata, .idata)
  if (rdU16(a, coff + 16) != 240) return 6;               // OptionalHeader size
  let opt = coff + 20;
  if (rdU16(a, opt) != 0x020b) return 7;                  // PE32+ magic
  if (rdU32(a, opt + 16) != 0x1000) return 8;             // AddressOfEntryPoint in .text
  if (rdU64Hi(a, opt + 24) != 1 || rdU64Lo(a, opt + 24) != 0x40000000) return 9; // ImageBase 0x140000000
  if (!containsAscii(a, ".text" as u8*, 5)) return 10;
  if (!containsAscii(a, ".rdata" as u8*, 6)) return 11;
  if (!containsAscii(a, ".idata" as u8*, 6)) return 12;
  if (!containsAscii(a, "kernel32.dll" as u8*, 12)) return 13;
  if (!containsAscii(a, "ExitProcess" as u8*, 11)) return 14;
  if (!containsU8(a, 0x200, a.len as i32, 0xc3)) return 15; // x86-64 ret
  if (!bytesEqualAll(a, b)) return 16;
  return 0;
}

export function test_amdgpu_hsaco_elf64(): i32 {
  arenaInit(32);
  let mod = buildMultiTargetModule();
  let a = emitAmdgpuMir(mod);
  let b = emitAmdgpuMir(mod);
  if (!checkElfMagic(a)) return 1;
  if (rdU8(a, 4) != 2 || rdU8(a, 5) != 1) return 2;
  if (rdU8(a, 7) != 64) return 3;                       // ELFOSABI_AMDGPU_HSA
  if (rdU16(a, 16) != 3) return 4;                      // ET_DYN (HSACO)
  if (rdU16(a, 18) != 224) return 5;                    // EM_AMDGPU
  if (rdU32(a, 48) != 0x36) return 6;                   // gfx1030
  if (rdU16(a, 60) != 7) return 7;                      // e_shnum
  if (!containsU32(a, 0x2000, a.len as i32, 0xbf810000 as i32)) return 8; // s_endpgm
  if (!containsU32(a, 0x2000, a.len as i32, 0xbf8a0000 as i32)) return 9; // s_barrier
  if (!containsU32(a, 0x2000, a.len as i32, 0xdc708000 as i32)) return 10; // global_store
  if (!containsAscii(a, "AMDGPU" as u8*, 6)) return 11;
  if (!containsAscii(a, "vec_axpy.kd" as u8*, 11)) return 12;
  if (!bytesEqualAll(a, b)) return 13;
  return 0;
}

export function test_intel_xe_container(): i32 {
  arenaInit(32);
  let mod = buildMultiTargetModule();
  let a = emitIntelXeMir(mod);
  let b = emitIntelXeMir(mod);
  if (a.len < 128) return 1;
  if (rdU32(a, 0) != 0x4e4b4558) return 2;              // "XEKN"
  if (rdU32(a, 4) != 2) return 3;                       // version 2
  if (rdU32(a, 8) != 1270) return 4;                    // Gen12.7 Xe-LPG
  let kCount = rdU32(a, 12);
  if (kCount != 1) return 5;                            // 1 CC_KERNEL function
  let spvOff = rdU32(a, 24);
  let isaOff = rdU32(a, 32);
  let isaSz = rdU32(a, 36);
  let batchOff = rdU32(a, 40);
  if (rdU32(a, spvOff) != 0x07230203) return 6;         // SPIR-V magic
  if (rdU32(a, spvOff + 4) != 0x00010300) return 7;     // SPIR-V 1.3
  if (isaSz < 16 || (isaSz & 15) != 0) return 8;        // 128-bit EU instruction alignment
  if (!containsU32(a, isaOff, isaOff + isaSz, 0x80000000 as i32)) return 9; // EOT bit in send
  if (!containsU32(a, batchOff, a.len as i32, 0x69040002)) return 10; // PIPELINE_SELECT Compute
  if (!containsU32(a, batchOff, a.len as i32, 0x05000000)) return 11; // MI_BATCH_BUFFER_END
  if (!containsAscii(a, "vec_axpy" as u8*, 8)) return 12;
  if (!bytesEqualAll(a, b)) return 13;
  return 0;
}
