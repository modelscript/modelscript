// SPDX-License-Identifier: AGPL-3.0-or-later
// Direct Canonical SoA Structured SSA MIR -> AMDGPU RDNA2/GFX1030 HSACO ELF64 (EM_AMDGPU = 224).
// Emits ELF64 (`EI_OSABI = 64` ELFOSABI_AMDGPU_HSA, `ET_DYN`, `e_flags = gfx1030`), `.text` with
// RDNA2/GCN ISA (`s_load_dwordx2`, `v_add_*`, `v_fma_f32`, `global_load/store`, `ds_read/write`,
// `ds_swizzle_b32`, `ds_bpermute_b32`, `s_barrier`, `s_endpgm`), `.rodata` with 64-byte
// `.amdhsa_kernel` descriptors (`amdhsa::kernel_descriptor_t`), `.note` AMDGPU note, and `.symtab`.
// Stage-0 compatible (zero generics, zero closures, strict unsafe).
import { alloc } from "@modelscript/std/mem/arena";
import { copyBytes } from "@modelscript/std/mem/bytes";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { MirFunc, MirModule } from "../ir/mir";
import {
  BUILTIN_FENCE,
  BUILTIN_LOCAL_ID_X,
  BUILTIN_LOCAL_ID_Y,
  BUILTIN_LOCAL_ID_Z,
  BUILTIN_SUBGROUP_BALLOT,
  BUILTIN_SUBGROUP_REDUCE_ADD_F32,
  BUILTIN_SUBGROUP_SHUFFLE_F32,
  BUILTIN_THREAD_ID_X,
  BUILTIN_THREAD_ID_Y,
  BUILTIN_THREAD_ID_Z,
  BUILTIN_WORKGROUP_BARRIER,
  BUILTIN_WORKGROUP_ID_X,
  BUILTIN_WORKGROUP_LOAD_F32,
  BUILTIN_WORKGROUP_STORE_F32,
} from "../ir/types";
import {
  CC_KERNEL,
  LINK_IMPORT,
  MIR_OP_ADD,
  MIR_OP_AND,
  MIR_OP_ASHR,
  MIR_OP_BARRIER,
  MIR_OP_BITNOT,
  MIR_OP_BUILTIN,
  MIR_OP_CONST_BOOL,
  MIR_OP_CONST_FLOAT,
  MIR_OP_CONST_INT,
  MIR_OP_CONST_NULL,
  MIR_OP_COPY,
  MIR_OP_FADD,
  MIR_OP_FCMP,
  MIR_OP_FDIV,
  MIR_OP_FENCE,
  MIR_OP_FMA,
  MIR_OP_FMUL,
  MIR_OP_FNEG,
  MIR_OP_FSUB,
  MIR_OP_ICMP,
  MIR_OP_INDEX_ADDR,
  MIR_OP_LOAD,
  MIR_OP_LSHR,
  MIR_OP_MUL,
  MIR_OP_NEG,
  MIR_OP_NOP,
  MIR_OP_OR,
  MIR_OP_SELECT,
  MIR_OP_SELECT_CT,
  MIR_OP_SHL,
  MIR_OP_STORE,
  MIR_OP_SUB,
  MIR_OP_SUBGROUP_OP,
  MIR_OP_XOR,
  MIR_TY_F64,
  SG_BALLOT,
  SG_REDUCE_ADD_F32,
  SG_SHUFFLE_F32,
  TERM_BR,
  TERM_JMP,
  TERM_RET,
} from "../ir/mir-types";

const EM_AMDGPU: i32 = 224;
const ELFOSABI_AMDGPU_HSA: i32 = 64;
const EF_AMDGPU_MACH_GFX1030: i32 = 0x00000036;

function amdW16(b: ByteBuffer, v: i32): void { b.writeByte(v & 0xff); b.writeByte((v >> 8) & 0xff); }
function amdW32(b: ByteBuffer, v: i32): void { b.writeU32(v); }
function amdW64(b: ByteBuffer, v: i64): void {
  b.writeU32((v & (0xffffffff as i64)) as i32);
  b.writeU32(((v >> (32 as i64)) & (0xffffffff as i64)) as i32);
}

function amdPatch32(b: ByteBuffer, off: i32, v: i32): void {
  unsafe {
    let p = ((b.data as usize) + (off as usize)) as u8*;
    p[0] = (v & 0xff) as u8;
    p[1] = ((v >> 8) & 0xff) as u8;
    p[2] = ((v >> 16) & 0xff) as u8;
    p[3] = ((v >> 24) & 0xff) as u8;
  }
}

function amdPad(b: ByteBuffer, align: isize): void {
  let mask = align - 1;
  while ((b.len & mask) != 0) b.writeByte(0);
}

function amdVReg(valId: i32): i32 {
  if (valId < 0) return 4;
  return 4 + (valId % 56);
}

// ─── RDNA2 / GCN ISA Encoders ────────────────────────────────────────────────
function amdSLoadDwordx2(b: ByteBuffer, sdst: i32, sbase: i32, offset: i32): void {
  // SMEM s_load_dwordx2 (op=0x01)
  amdW32(b, (0xf4040000 as i32) | ((sdst & 0x7f) << 6) | ((sbase >> 1) & 0x1f));
  amdW32(b, offset & 0x1fffff);
}

function amdSWaitcntAll(b: ByteBuffer): void { amdW32(b, 0xbf8c0000 as i32); }
function amdSWaitcntVm0(b: ByteBuffer): void { amdW32(b, 0xbf8c0f70 as i32); }
function amdSWaitcntLgkm0(b: ByteBuffer): void { amdW32(b, 0xbf8cc07f as i32); }
function amdSBarrier(b: ByteBuffer): void { amdW32(b, 0xbf8a0000 as i32); }
function amdSEndpgm(b: ByteBuffer): void { amdW32(b, 0xbf810000 as i32); }

function amdVMovImm(b: ByteBuffer, vdst: i32, imm: i32): void {
  if (imm >= 0 && imm <= 64) {
    amdW32(b, 0x7e000200 | ((vdst & 255) << 17) | (128 + imm));
  } else {
    amdW32(b, 0x7e0002ff | ((vdst & 255) << 17));
    amdW32(b, imm);
  }
}

function amdVMovReg(b: ByteBuffer, vdst: i32, vsrc: i32): void {
  if (vdst != vsrc) amdW32(b, 0x7e000300 | ((vdst & 255) << 17) | (vsrc & 255));
}

function amdVOp2(b: ByteBuffer, op: i32, vdst: i32, vsrc0: i32, vsrc1: i32): void {
  amdW32(b, ((op & 0x3f) << 25) | ((vdst & 255) << 17) | ((vsrc1 & 255) << 9) | (256 + (vsrc0 & 255)));
}

function amdVMulLoU32(b: ByteBuffer, vdst: i32, vsrc0: i32, vsrc1: i32): void {
  amdW32(b, (0xd5690000 as i32) | (vdst & 255));
  amdW32(b, ((256 + (vsrc1 & 255)) << 9) | (256 + (vsrc0 & 255)));
}

function amdVFmaF32(b: ByteBuffer, vdst: i32, s0: i32, s1: i32, s2: i32): void {
  // VOP3 v_fma_f32 (op=0x14b in RDNA2)
  amdW32(b, (0xd54b0000 as i32) | (vdst & 255));
  amdW32(b, ((256 + (s2 & 255)) << 18) | ((256 + (s1 & 255)) << 9) | (256 + (s0 & 255)));
}

function amdVFmaF64(b: ByteBuffer, vdst: i32, s0: i32, s1: i32, s2: i32): void {
  // VOP3 v_fma_f64 (op=0x164 in RDNA2)
  amdW32(b, (0xd5640000 as i32) | (vdst & 255));
  amdW32(b, ((256 + (s2 & 255)) << 18) | ((256 + (s1 & 255)) << 9) | (256 + (s0 & 255)));
}

function amdVAddF32Dpp(b: ByteBuffer, vdst: i32, vsrc0: i32, vsrc1: i32, dppCtrl: i32): void {
  amdW32(b, 0x060000fa | ((vdst & 255) << 17) | ((vsrc1 & 255) << 9));
  amdW32(b, (0xff000000 as i32) | ((dppCtrl & 0x1ff) << 8) | (vsrc0 & 255));
}

function amdGlobalLoad(b: ByteBuffer, vdst: i32, vaddr: i32): void {
  amdW32(b, 0xdc508000 as i32);
  amdW32(b, ((vdst & 255) << 24) | (vaddr & 255));
  amdSWaitcntVm0(b);
}

function amdGlobalStore(b: ByteBuffer, vaddr: i32, vdata: i32): void {
  amdW32(b, 0xdc708000 as i32);
  amdW32(b, ((vdata & 255) << 8) | (vaddr & 255));
  amdSWaitcntVm0(b);
}

function amdDsRead(b: ByteBuffer, vdst: i32, vaddr: i32): void {
  amdW32(b, 0xd86c0000 as i32);
  amdW32(b, ((vdst & 255) << 24) | (vaddr & 255));
  amdSWaitcntLgkm0(b);
}

function amdDsWrite(b: ByteBuffer, vaddr: i32, vdata: i32): void {
  amdW32(b, 0xd81a0000 as i32);
  amdW32(b, ((vdata & 255) << 8) | (vaddr & 255));
  amdSWaitcntLgkm0(b);
}

function amdDsSwizzle(b: ByteBuffer, vdst: i32, vsrc: i32, off: i32): void {
  amdW32(b, (0xd8d40000 as i32) | (off & 0xffff));
  amdW32(b, ((vdst & 255) << 24) | (vsrc & 255));
  amdSWaitcntLgkm0(b);
}

function amdDsBpermute(b: ByteBuffer, vdst: i32, vaddr: i32, vdata: i32): void {
  amdW32(b, 0xdacc0000 as i32);
  amdW32(b, ((vdst & 255) << 24) | ((vdata & 255) << 8) | (vaddr & 255));
  amdSWaitcntLgkm0(b);
}

function amdSubgroupReduceAdd(b: ByteBuffer, dst: i32, tmp: i32): void {
  amdVAddF32Dpp(b, dst, dst, dst, 0x0b1); // XOR 1
  amdVAddF32Dpp(b, dst, dst, dst, 0x04e); // XOR 2
  amdVAddF32Dpp(b, dst, dst, dst, 0x164); // XOR 4
  amdVAddF32Dpp(b, dst, dst, dst, 0x168); // XOR 8
  amdDsSwizzle(b, tmp, dst, 0x401f);       // XOR 16
  amdVOp2(b, 0x03, dst, dst, tmp);
}

function amdIsF64(mod: MirModule, ty: i32): bool {
  if (ty < 0 || ty >= mod.tyCount) return false;
  unsafe { return mod.tyKind[ty] == MIR_TY_F64; }
}

function amdEmitKernel(code: ByteBuffer, mod: MirModule, fn: MirFunc): i32 {
  let kernStart = code.len as i32;
  unsafe {
    // Load kernarg pointers from s[4:5] (HSA ABI kernarg_segment_ptr)
    for (let p = 0; p < fn.paramCount && p < 4; p += 1) {
      let sDst = 6 + p * 2;
      amdSLoadDwordx2(code, sDst, 4, p * 8);
    }
    amdSWaitcntLgkm0(code);
    for (let p = 0; p < fn.paramCount && p < 4; p += 1) {
      let vd = amdVReg(fn.paramValStart + p);
      // v_mov_b32 vd, s(6+p*2)
      amdW32(code, 0x7e000200 | ((vd & 255) << 17) | ((6 + p * 2) & 255));
    }

    let blkOffs = alloc(((fn.blkCount + 1) as usize) * 4) as i32*;
    for (let bi = 0; bi < fn.blkCount; bi += 1) blkOffs[bi] = -1;
    let fixOffs = alloc(64 * 4) as i32*;
    let fixBlks = alloc(64 * 4) as i32*;
    let fixOpc = alloc(64 * 4) as i32*;
    let fixCount = 0;

    for (let bi = 0; bi < fn.blkCount; bi += 1) {
      blkOffs[bi] = code.len as i32;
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
        let vd = amdVReg(dst);
        let v0 = amdVReg(a0);
        let v1 = amdVReg(a1);
        let v2 = amdVReg(a2);

        if (op == MIR_OP_NOP) {
        } else if (op == MIR_OP_CONST_INT || op == MIR_OP_CONST_BOOL || op == MIR_OP_CONST_NULL || op == MIR_OP_CONST_FLOAT) {
          amdVMovImm(code, vd, (imm as i32) if op != MIR_OP_CONST_NULL else 0);
        } else if (op == MIR_OP_COPY) {
          amdVMovReg(code, vd, v0);
        } else if (op == MIR_OP_ADD) {
          amdVOp2(code, 0x25, vd, v0, v1); // v_add_nc_u32
        } else if (op == MIR_OP_SUB) {
          amdVOp2(code, 0x26, vd, v0, v1); // v_sub_nc_u32
        } else if (op == MIR_OP_MUL) {
          amdVMulLoU32(code, vd, v0, v1);
        } else if (op == MIR_OP_AND) {
          amdVOp2(code, 0x1b, vd, v0, v1);
        } else if (op == MIR_OP_OR) {
          amdVOp2(code, 0x1c, vd, v0, v1);
        } else if (op == MIR_OP_XOR) {
          amdVOp2(code, 0x1d, vd, v0, v1);
        } else if (op == MIR_OP_SHL) {
          amdVOp2(code, 0x1a, vd, v1, v0); // v_lshlrev_b32
        } else if (op == MIR_OP_LSHR) {
          amdVOp2(code, 0x18, vd, v1, v0); // v_lshrrev_b32
        } else if (op == MIR_OP_ASHR) {
          amdVOp2(code, 0x19, vd, v1, v0); // v_ashrrev_i32
        } else if (op == MIR_OP_NEG) {
          amdVMovImm(code, 62, 0); amdVOp2(code, 0x26, vd, 62, v0);
        } else if (op == MIR_OP_BITNOT) {
          amdW32(code, 0x7e003700 | ((vd & 255) << 17) | (v0 & 255)); // v_not_b32
        } else if (op == MIR_OP_FADD) {
          amdVOp2(code, 0x03, vd, v0, v1); // v_add_f32
        } else if (op == MIR_OP_FSUB) {
          amdVOp2(code, 0x04, vd, v0, v1); // v_sub_f32
        } else if (op == MIR_OP_FMUL) {
          amdVOp2(code, 0x08, vd, v0, v1); // v_mul_f32
        } else if (op == MIR_OP_FDIV) {
          // v_rcp_f32 tmp, v1; v_mul_f32 vd, v0, tmp
          amdW32(code, 0x7e005500 | (62 << 17) | (v1 & 255));
          amdVOp2(code, 0x08, vd, v0, 62);
        } else if (op == MIR_OP_FMA) {
          if (amdIsF64(mod, ty)) amdVFmaF64(code, vd, v0, v1, v2);
          else amdVFmaF32(code, vd, v0, v1, v2);
        } else if (op == MIR_OP_FNEG) {
          amdVMovImm(code, 62, 0x80000000 as i32);
          amdVOp2(code, 0x1d, vd, v0, 62);
        } else if (op == MIR_OP_ICMP || op == MIR_OP_FCMP) {
          amdW32(code, 0xd4c5006a as i32);
          amdW32(code, 0x00010100 | ((v1 & 255) << 9) | (v0 & 255));
          amdW32(code, 0x7e00026a | ((vd & 255) << 17));
        } else if (op == MIR_OP_SELECT || op == MIR_OP_SELECT_CT) {
          amdW32(code, 0x01000000 | ((vd & 255) << 17) | ((v1 & 255) << 9) | (256 + (v2 & 255))); // v_cndmask_b32
        } else if (op == MIR_OP_INDEX_ADDR) {
          amdVMovImm(code, 62, extra if extra > 0 else 4);
          amdVMulLoU32(code, 62, v1, 62);
          amdVOp2(code, 0x25, vd, v0, 62);
        } else if (op == MIR_OP_LOAD) {
          amdGlobalLoad(code, vd, v0);
        } else if (op == MIR_OP_STORE) {
          amdGlobalStore(code, v0, v1);
        } else if (op == MIR_OP_BARRIER) {
          amdSBarrier(code);
        } else if (op == MIR_OP_FENCE) {
          amdSWaitcntAll(code);
        } else if (op == MIR_OP_SUBGROUP_OP) {
          if (extra == SG_REDUCE_ADD_F32) { amdVMovReg(code, vd, v0); amdSubgroupReduceAdd(code, vd, 62); }
          else if (extra == SG_SHUFFLE_F32) {
            amdW32(code, 0x34000000 | (62 << 17) | ((v1 & 255) << 9) | 130);
            amdDsBpermute(code, vd, 62, v0);
          } else if (extra == SG_BALLOT) {
            amdW32(code, 0xd4c5006a as i32);
            amdW32(code, 0x00010100 | (v0 & 255));
            amdW32(code, 0x7e00026a | ((vd & 255) << 17));
          }
        } else if (op == MIR_OP_BUILTIN) {
          if (extra == BUILTIN_LOCAL_ID_X || extra == BUILTIN_THREAD_ID_X) amdVMovReg(code, vd, 0);
          else if (extra == BUILTIN_LOCAL_ID_Y || extra == BUILTIN_THREAD_ID_Y) amdVMovReg(code, vd, 1);
          else if (extra == BUILTIN_LOCAL_ID_Z || extra == BUILTIN_THREAD_ID_Z) amdVMovReg(code, vd, 2);
          else if (extra == BUILTIN_WORKGROUP_ID_X) amdW32(code, 0x7e000200 | ((vd & 255) << 17) | 2); // s2
          else if (extra == BUILTIN_WORKGROUP_BARRIER) { amdSBarrier(code); amdVMovImm(code, vd, 0); }
          else if (extra == BUILTIN_FENCE) { amdSWaitcntAll(code); amdVMovImm(code, vd, 0); }
          else if (extra == BUILTIN_WORKGROUP_LOAD_F32) {
            amdW32(code, 0x34000000 | (62 << 17) | ((v0 & 255) << 9) | 130);
            amdDsRead(code, vd, 62);
          } else if (extra == BUILTIN_WORKGROUP_STORE_F32) {
            amdW32(code, 0x34000000 | (62 << 17) | ((v0 & 255) << 9) | 130);
            amdDsWrite(code, 62, v1);
          } else if (extra == BUILTIN_SUBGROUP_REDUCE_ADD_F32) {
            amdVMovReg(code, vd, v0); amdSubgroupReduceAdd(code, vd, 62);
          } else if (extra == BUILTIN_SUBGROUP_SHUFFLE_F32) {
            amdW32(code, 0x34000000 | (62 << 17) | ((v1 & 255) << 9) | 130);
            amdDsBpermute(code, vd, 62, v0);
          } else if (extra == BUILTIN_SUBGROUP_BALLOT) {
            amdW32(code, 0xd4c5006a as i32);
            amdW32(code, 0x00010100 | (v0 & 255));
            amdW32(code, 0x7e00026a | ((vd & 255) << 17));
          }
        }
        ii = fn.instNext[ii];
      }

      let term = fn.blkTermOp[bi];
      if (term == TERM_JMP && fixCount < 64) {
        fixOffs[fixCount] = code.len as i32;
        fixBlks[fixCount] = fn.blkSucc0[bi];
        fixOpc[fixCount] = 0xbf820000 as i32; // s_branch
        fixCount += 1;
        amdW32(code, 0xbf820000 as i32);
      } else if (term == TERM_BR && fixCount < 63) {
        fixOffs[fixCount] = code.len as i32;
        fixBlks[fixCount] = fn.blkSucc1[bi];
        fixOpc[fixCount] = 0xbf840000 as i32; // s_cbranch_scc0
        fixCount += 1;
        amdW32(code, 0xbf840000 as i32);
        fixOffs[fixCount] = code.len as i32;
        fixBlks[fixCount] = fn.blkSucc0[bi];
        fixOpc[fixCount] = 0xbf820000 as i32; // s_branch
        fixCount += 1;
        amdW32(code, 0xbf820000 as i32);
      } else if (term == TERM_RET) {
        amdSEndpgm(code);
      }
    }
    amdSEndpgm(code);

    for (let fi = 0; fi < fixCount; fi += 1) {
      let tb = fixBlks[fi];
      if (tb >= 0 && tb < fn.blkCount && blkOffs[tb] >= 0) {
        let off = fixOffs[fi];
        let relWords = ((blkOffs[tb] - (off + 4)) >> 2) & 0xffff;
        amdPatch32(code, off, fixOpc[fi] | relWords);
      }
    }
  }
  return kernStart;
}

// 64-byte amdhsa::kernel_descriptor_t (Code Object V3/V4)
function amdWriteKernelDesc(ro: ByteBuffer, entryOffsetFromKd: i64, kernargSize: i32, ldsSize: i32): void {
  amdW32(ro, ldsSize);                // group_segment_fixed_size
  amdW32(ro, 0);                      // private_segment_fixed_size
  amdW32(ro, kernargSize);            // kernarg_size
  amdW32(ro, 0);                      // reserved0
  amdW64(ro, entryOffsetFromKd);      // kernel_code_entry_byte_offset
  for (let i = 0; i < 5; i += 1) amdW32(ro, 0); // reserved1 (20B)
  amdW32(ro, 0);                      // compute_pgm_rsrc3
  amdW32(ro, 0x0000000f);             // compute_pgm_rsrc1 (vgprs/sgprs allocated)
  amdW32(ro, 0x00000080);             // compute_pgm_rsrc2 (user_sgpr_count=2, enable_sgpr_workgroup_id_x=1)
  amdW16(ro, 0x0008);                 // kernel_code_properties (enable_sgpr_kernarg_segment_ptr=1)
  amdW16(ro, 0);                      // kernarg_preload
  amdW32(ro, 0);                      // reserved2
}

export function emitAmdgpuMir(mod: MirModule): ByteBuffer {
  let code = new ByteBuffer(4096);
  let rodata = new ByteBuffer(512);
  let note = new ByteBuffer(128);

  unsafe {
    // Select CC_KERNEL functions, or fall back to all non-import functions
    let hasKernel = false;
    for (let i = 0; i < mod.fnCount; i += 1) {
      let fn = mod.getFunc(i);
      if (fn.linkage != LINK_IMPORT && fn.cc == CC_KERNEL) { hasKernel = true; break; }
    }

    let kIds = alloc(((mod.fnCount + 1) as usize) * 4) as i32*;
    let kCount = 0;
    for (let i = 0; i < mod.fnCount; i += 1) {
      let fn = mod.getFunc(i);
      if (fn.linkage == LINK_IMPORT) continue;
      if (!hasKernel || fn.cc == CC_KERNEL) { kIds[kCount] = i; kCount += 1; }
    }

    let kOffs = alloc(((kCount + 1) as usize) * 4) as i32*;
    let kSizes = alloc(((kCount + 1) as usize) * 4) as i32*;
    for (let ki = 0; ki < kCount; ki += 1) {
      amdPad(code, 256); // AMDGPU requires 256-byte kernel entry alignment
      let fn = mod.getFunc(kIds[ki]);
      kOffs[ki] = amdEmitKernel(code, mod, fn);
      kSizes[ki] = (code.len as i32) - kOffs[ki];
    }
    if (kCount == 0) amdSEndpgm(code);

    // .rodata kernel descriptors (64B each, placed at 0x1000 while .text is at 0x2000)
    let rodataVa = 0x1000 as i64;
    let textVa = 0x2000 as i64;
    for (let ki = 0; ki < kCount; ki += 1) {
      let fn = mod.getFunc(kIds[ki]);
      let kdVa = rodataVa + (rodata.len as i64);
      let entryVa = textVa + (kOffs[ki] as i64);
      amdWriteKernelDesc(rodata, entryVa - kdVa, fn.paramCount * 8, 4096);
    }

    // .note: NT_AMDGPU_METADATA (type=32, name="AMDGPU\0")
    amdW32(note, 7);  // namesz
    amdW32(note, 12); // descsz
    amdW32(note, 32); // NT_AMDGPU_METADATA
    note.writeString("AMDGPU" as u8*); note.writeByte(0); note.writeByte(0); // 8B aligned
    note.writeString("amdhsa.v4.0" as u8*); note.writeByte(0);

    // .shstrtab
    let shstr = new ByteBuffer(128);
    shstr.writeByte(0);
    let snText = shstr.len as i32; shstr.writeString(".text" as u8*); shstr.writeByte(0);
    let snRodata = shstr.len as i32; shstr.writeString(".rodata" as u8*); shstr.writeByte(0);
    let snNote = shstr.len as i32; shstr.writeString(".note" as u8*); shstr.writeByte(0);
    let snSym = shstr.len as i32; shstr.writeString(".symtab" as u8*); shstr.writeByte(0);
    let snStr = shstr.len as i32; shstr.writeString(".strtab" as u8*); shstr.writeByte(0);
    let snShstr = shstr.len as i32; shstr.writeString(".shstrtab" as u8*); shstr.writeByte(0);

    // .strtab & .symtab
    let strtab = new ByteBuffer(256);
    strtab.writeByte(0);
    let symtab = new ByteBuffer(256);
    amdW32(symtab, 0); symtab.writeByte(0); symtab.writeByte(0); amdW16(symtab, 0); amdW64(symtab, 0 as i64); amdW64(symtab, 0 as i64);
    for (let ki = 0; ki < kCount; ki += 1) {
      let fn = mod.getFunc(kIds[ki]);
      let nm = strtab.len as i32;
      if (fn.namePtr != 0 && fn.nameLen > 0) strtab.writeBytes(fn.namePtr as u8*, fn.nameLen as isize);
      strtab.writeByte(0);
      amdW32(symtab, nm); symtab.writeByte(0x12); symtab.writeByte(0); amdW16(symtab, 1);
      amdW64(symtab, textVa + (kOffs[ki] as i64)); amdW64(symtab, kSizes[ki] as i64);
      let kdNm = strtab.len as i32;
      if (fn.namePtr != 0 && fn.nameLen > 0) strtab.writeBytes(fn.namePtr as u8*, fn.nameLen as isize);
      strtab.writeString(".kd" as u8*); strtab.writeByte(0);
      amdW32(symtab, kdNm); symtab.writeByte(0x11); symtab.writeByte(0); amdW16(symtab, 2);
      amdW64(symtab, rodataVa + ((ki * 64) as i64)); amdW64(symtab, 64 as i64);
    }

    let roOff = 0x1000 as i64;
    let textOff = 0x2000 as i64;
    let out = new ByteBuffer(0x2000 + code.len + note.len + symtab.len + strtab.len + shstr.len + 1024);
    for (let i = 0; i < 64; i += 1) out.writeByte(0);

    // 3 Phdrs: PT_LOAD R (.rodata), PT_LOAD RX (.text), PT_NOTE (.note)
    let noteOff = (textOff + (code.len as i64) + 15) & (-16 as i64);
    amdW32(out, 1); amdW32(out, 4); amdW64(out, roOff); amdW64(out, rodataVa); amdW64(out, rodataVa); amdW64(out, rodata.len as i64); amdW64(out, rodata.len as i64); amdW64(out, 0x1000 as i64);
    amdW32(out, 1); amdW32(out, 5); amdW64(out, textOff); amdW64(out, textVa); amdW64(out, textVa); amdW64(out, code.len as i64); amdW64(out, code.len as i64); amdW64(out, 0x1000 as i64);
    amdW32(out, 4); amdW32(out, 4); amdW64(out, noteOff); amdW64(out, 0 as i64); amdW64(out, 0 as i64); amdW64(out, note.len as i64); amdW64(out, note.len as i64); amdW64(out, 4 as i64);

    while ((out.len as i64) < roOff) out.writeByte(0);
    if (rodata.len > 0) out.writeBytes(rodata.data, rodata.len);
    while ((out.len as i64) < textOff) out.writeByte(0);
    out.writeBytes(code.data, code.len);
    while ((out.len as i64) < noteOff) out.writeByte(0);
    out.writeBytes(note.data, note.len);

    amdPad(out, 8); let symOff = out.len as i64; out.writeBytes(symtab.data, symtab.len);
    let strOff = out.len as i64; out.writeBytes(strtab.data, strtab.len);
    let shstrOff = out.len as i64; out.writeBytes(shstr.data, shstr.len);
    amdPad(out, 8); let shoff = out.len as i64;

    // 7 Section headers: NULL, .text, .rodata, .note, .symtab, .strtab, .shstrtab
    for (let i = 0; i < 16; i += 1) amdW32(out, 0);
    amdW32(out, snText); amdW32(out, 1); amdW64(out, 6 as i64); amdW64(out, textVa); amdW64(out, textOff); amdW64(out, code.len as i64); amdW32(out, 0); amdW32(out, 0); amdW64(out, 256 as i64); amdW64(out, 0 as i64);
    amdW32(out, snRodata); amdW32(out, 1); amdW64(out, 2 as i64); amdW64(out, rodataVa); amdW64(out, roOff); amdW64(out, rodata.len as i64); amdW32(out, 0); amdW32(out, 0); amdW64(out, 64 as i64); amdW64(out, 0 as i64);
    amdW32(out, snNote); amdW32(out, 7); amdW64(out, 0 as i64); amdW64(out, 0 as i64); amdW64(out, noteOff); amdW64(out, note.len as i64); amdW32(out, 0); amdW32(out, 0); amdW64(out, 4 as i64); amdW64(out, 0 as i64);
    amdW32(out, snSym); amdW32(out, 2); amdW64(out, 0 as i64); amdW64(out, 0 as i64); amdW64(out, symOff); amdW64(out, symtab.len as i64); amdW32(out, 5); amdW32(out, 1); amdW64(out, 8 as i64); amdW64(out, 24 as i64);
    amdW32(out, snStr); amdW32(out, 3); amdW64(out, 0 as i64); amdW64(out, 0 as i64); amdW64(out, strOff); amdW64(out, strtab.len as i64); amdW32(out, 0); amdW32(out, 0); amdW64(out, 1 as i64); amdW64(out, 0 as i64);
    amdW32(out, snShstr); amdW32(out, 3); amdW64(out, 0 as i64); amdW64(out, 0 as i64); amdW64(out, shstrOff); amdW64(out, shstr.len as i64); amdW32(out, 0); amdW32(out, 0); amdW64(out, 1 as i64); amdW64(out, 0 as i64);

    let hdr = new ByteBuffer(64);
    hdr.writeByte(0x7f); hdr.writeByte(69); hdr.writeByte(76); hdr.writeByte(70);
    hdr.writeByte(2); hdr.writeByte(1); hdr.writeByte(1); hdr.writeByte(ELFOSABI_AMDGPU_HSA);
    for (let i = 0; i < 8; i += 1) hdr.writeByte(0);
    amdW16(hdr, 3); // ET_DYN (HSACO)
    amdW16(hdr, EM_AMDGPU);
    amdW32(hdr, 1);
    amdW64(hdr, textVa);
    amdW64(hdr, 64 as i64);
    amdW64(hdr, shoff);
    amdW32(hdr, EF_AMDGPU_MACH_GFX1030);
    amdW16(hdr, 64); amdW16(hdr, 56); amdW16(hdr, 3);
    amdW16(hdr, 64); amdW16(hdr, 7); amdW16(hdr, 6);
    copyBytes(out.data as usize, hdr.data as usize, 64);
    return out;
  }
}
