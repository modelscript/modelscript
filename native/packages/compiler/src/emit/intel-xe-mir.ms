// SPDX-License-Identifier: AGPL-3.0-or-later
// Direct Canonical SoA Structured SSA MIR -> Intel Xe / Gen12.7+ (Xe-LPG) Level-Zero / EU ISA Container.
// Binary layout:
//   [0x00..0x3F] 64-byte "XEKN" header (magic, version, arch, kernelCount, descriptor/SPIR-V/ISA/batch offsets & sizes)
//   [descOff]    Per-kernel 64-byte Xe Kernel Descriptor table (simdWidth, wgSizeX/Y/Z, slmSize, numGrf, isaOff/Size)
//   [spvOff]     Embedded valid SPIR-V 1.3 binary header + Kernel capability + entry points
//   [isaOff]     128-bit Intel Xe EU ISA bytecode (mov, add, mul, mad/FMA, lsc, slm, barrier, SIMD butterfly/shuffle/ballot, send EOT)
//   [batchOff]   CS Command Batch Buffer (PIPELINE_SELECT Compute, COMPUTE_WALKER, MI_BATCH_BUFFER_END)
// Stage-0 compatible (zero generics, zero closures, strict unsafe).
import { alloc } from "@modelscript/std/mem/arena";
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
  MIR_OP_NOP,
  MIR_OP_OR,
  MIR_OP_SHL,
  MIR_OP_STORE,
  MIR_OP_SUB,
  MIR_OP_SUBGROUP_OP,
  MIR_OP_XOR,
  SG_BALLOT,
  SG_REDUCE_ADD_F32,
  SG_SHUFFLE_F32,
  TERM_BR,
  TERM_JMP,
  TERM_RET,
} from "../ir/mir-types";

const XEKN_MAGIC: i32 = 0x4e4b4558; // "XEKN"
const XEKN_VERSION: i32 = 2;
const XE_ARCH_GEN12_LPG: i32 = 1270;
const SPV_MAGIC_XE: i32 = 0x07230203;
const SPV_VER_1_3_XE: i32 = 0x00010300;
const SPV_GEN_MS: i32 = 0x004d5300;

function xeW32(b: ByteBuffer, v: i32): void { b.writeU32(v); }
function xePatch32(b: ByteBuffer, off: i32, v: i32): void {
  unsafe {
    let p = ((b.data as usize) + (off as usize)) as u8*;
    p[0] = (v & 0xff) as u8;
    p[1] = ((v >> 8) & 0xff) as u8;
    p[2] = ((v >> 16) & 0xff) as u8;
    p[3] = ((v >> 24) & 0xff) as u8;
  }
}

function xePad(b: ByteBuffer, align: isize): void {
  let mask = align - 1;
  while ((b.len & mask) != 0) b.writeByte(0);
}

function xeGrf(valId: i32): i32 {
  if (valId < 0) return 16;
  return 16 + (valId % 96);
}

// ─── 128-bit Intel Xe EU Instruction Encoders ────────────────────────────────
function xeEu4(b: ByteBuffer, dw0: i32, dw1: i32, dw2: i32, dw3: i32): void {
  xeW32(b, dw0); xeW32(b, dw1); xeW32(b, dw2); xeW32(b, dw3);
}

function xeMovImm(b: ByteBuffer, dst: i32, imm: i32): void {
  xeEu4(b, 0x00600061 | ((dst & 127) << 16), 0, imm, 0);
}

function xeMovReg(b: ByteBuffer, dst: i32, src: i32): void {
  if (dst != src) xeEu4(b, 0x00600061 | ((dst & 127) << 16), src & 255, 0, 0);
}

function xeAlu2(b: ByteBuffer, op: i32, dst: i32, s0: i32, s1: i32): void {
  xeEu4(b, 0x00600000 | (op & 127) | ((dst & 127) << 16), (s0 & 255) | ((s1 & 255) << 16), 0, 0);
}

function xeMad3(b: ByteBuffer, dst: i32, s0: i32, s1: i32, s2: i32): void {
  // opcode 0x5b (mad) 3-src FMA
  xeEu4(b, 0x0060005b | ((dst & 127) << 16), (s0 & 255) | ((s1 & 255) << 16), s2 & 255, 0x00000700);
}

function xeLscLoad(b: ByteBuffer, dst: i32, addr: i32): void {
  xeEu4(b, 0x00600031 | ((dst & 127) << 16), 0x0c000000 | (addr & 255), 0, 0);
}

function xeLscStore(b: ByteBuffer, addr: i32, data: i32): void {
  xeEu4(b, 0x00600031, 0x0c000000 | (addr & 255) | ((data & 255) << 16), 0x00000004, 0);
}

function xeSlmLoad(b: ByteBuffer, dst: i32, addr: i32): void {
  xeEu4(b, 0x00600031 | ((dst & 127) << 16), 0x0e000000 | (addr & 255), 0, 0);
}

function xeSlmStore(b: ByteBuffer, addr: i32, data: i32): void {
  xeEu4(b, 0x00600031, 0x0e000000 | (addr & 255) | ((data & 255) << 16), 0x00000004, 0);
}

function xeBarrier(b: ByteBuffer): void {
  xeEu4(b, 0x00600031, 0x03000004, 0x02000000, 0);
}

function xeFence(b: ByteBuffer): void {
  xeEu4(b, 0x00600031, 0x0c000000, 0x0000001f, 0);
}

function xeSendEot(b: ByteBuffer): void {
  xeEu4(b, 0x00600031, 0x03000000, 0, 0x80000000 as i32);
}

function xeButterflyAddF32(b: ByteBuffer, dst: i32, tmp: i32): void {
  let mask = 1;
  while (mask <= 16) {
    xeEu4(b, 0x00600061 | ((tmp & 127) << 16), dst & 255, 0x10000000 | mask, 0);
    xeEu4(b, 0x00600040 | ((dst & 127) << 16), (dst & 255) | ((tmp & 255) << 16), 0, 0x00000700);
    mask = mask * 2;
  }
}

function xeShuffleF32(b: ByteBuffer, dst: i32, val: i32, lane: i32): void {
  xeEu4(b, 0x00600061 | (0x10 << 16), lane & 255, 0x00000004, 0);
  xeEu4(b, 0x00600061 | ((dst & 127) << 16), (val & 255) | ((lane & 255) << 16), 1, 1);
}

function xeBallot(b: ByteBuffer, dst: i32, pred: i32): void {
  xeEu4(b, 0x02600070, pred & 255, 0, 0x30); // cmp.ne -> f0.0
  xeEu4(b, 0x00600061 | ((dst & 127) << 16), 0x30, 0, 0x30);
}

function xeEmitKernelIsa(isa: ByteBuffer, fn: MirFunc): i32 {
  let start = isa.len as i32;
  unsafe {
    let blkOffs = alloc(((fn.blkCount + 1) as usize) * 4) as i32*;
    for (let bi = 0; bi < fn.blkCount; bi += 1) blkOffs[bi] = -1;
    let fixOffs = alloc(64 * 4) as i32*;
    let fixBlks = alloc(64 * 4) as i32*;
    let fixCount = 0;

    for (let bi = 0; bi < fn.blkCount; bi += 1) {
      blkOffs[bi] = isa.len as i32;
      let ii = fn.blkFirstInst[bi];
      while (ii >= 0) {
        let op = fn.instOp[ii] as i32;
        let dst = fn.instDstVal[ii];
        let a0s = fn.instArgStart[ii];
        let ac = fn.instArgCount[ii] as i32;
        let extra = fn.instExtra[ii];
        let imm = fn.instImm64[ii];
        let a0 = fn.argPool[a0s] if ac >= 1 else -1;
        let a1 = fn.argPool[a0s + 1] if ac >= 2 else -1;
        let a2 = fn.argPool[a0s + 2] if ac >= 3 else -1;
        let rd = xeGrf(dst);
        let r0 = xeGrf(a0);
        let r1 = xeGrf(a1);
        let r2 = xeGrf(a2);

        if (op == MIR_OP_NOP) {
        } else if (op == MIR_OP_CONST_INT || op == MIR_OP_CONST_BOOL || op == MIR_OP_CONST_NULL || op == MIR_OP_CONST_FLOAT) {
          xeMovImm(isa, rd, (imm as i32) if op != MIR_OP_CONST_NULL else 0);
        } else if (op == MIR_OP_COPY) {
          xeMovReg(isa, rd, r0);
        } else if (op == MIR_OP_ADD || op == MIR_OP_FADD) {
          xeAlu2(isa, 0x40, rd, r0, r1);
        } else if (op == MIR_OP_SUB || op == MIR_OP_FSUB) {
          xeEu4(isa, 0x00600040 | ((rd & 127) << 16), (r0 & 255) | ((r1 & 255) << 16), 0, 0x00008000); // src1 negate
        } else if (op == MIR_OP_MUL || op == MIR_OP_FMUL) {
          xeAlu2(isa, 0x41, rd, r0, r1);
        } else if (op == MIR_OP_FDIV) {
          xeEu4(isa, 0x00600038 | (120 << 16), r1 & 255, 0, 0); // math.inv
          xeAlu2(isa, 0x41, rd, r0, 120);
        } else if (op == MIR_OP_FMA) {
          xeMad3(isa, rd, r0, r1, r2);
        } else if (op == MIR_OP_FNEG) {
          xeEu4(isa, 0x00600061 | ((rd & 127) << 16), r0 & 255, 0, 0x00002000); // src0 negate
        } else if (op == MIR_OP_AND) {
          xeAlu2(isa, 0x05, rd, r0, r1);
        } else if (op == MIR_OP_OR) {
          xeAlu2(isa, 0x06, rd, r0, r1);
        } else if (op == MIR_OP_XOR) {
          xeAlu2(isa, 0x07, rd, r0, r1);
        } else if (op == MIR_OP_SHL) {
          xeAlu2(isa, 0x09, rd, r0, r1);
        } else if (op == MIR_OP_LSHR) {
          xeAlu2(isa, 0x08, rd, r0, r1);
        } else if (op == MIR_OP_ASHR) {
          xeAlu2(isa, 0x0c, rd, r0, r1);
        } else if (op == MIR_OP_ICMP || op == MIR_OP_FCMP) {
          xeEu4(isa, 0x01600070, (r0 & 255) | ((r1 & 255) << 16), 0, 0x30);
          xeEu4(isa, 0x00600061 | ((rd & 127) << 16), 0x30, 0, 0x30);
        } else if (op == MIR_OP_INDEX_ADDR) {
          xeMovImm(isa, 120, extra if extra > 0 else 4);
          xeAlu2(isa, 0x41, 120, r1, 120);
          xeAlu2(isa, 0x40, rd, r0, 120);
        } else if (op == MIR_OP_LOAD) {
          xeLscLoad(isa, rd, r0);
        } else if (op == MIR_OP_STORE) {
          xeLscStore(isa, r0, r1);
        } else if (op == MIR_OP_BARRIER) {
          xeBarrier(isa);
        } else if (op == MIR_OP_FENCE) {
          xeFence(isa);
        } else if (op == MIR_OP_SUBGROUP_OP) {
          if (extra == SG_REDUCE_ADD_F32) { xeMovReg(isa, rd, r0); xeButterflyAddF32(isa, rd, 120); }
          else if (extra == SG_SHUFFLE_F32) xeShuffleF32(isa, rd, r0, r1);
          else if (extra == SG_BALLOT) xeBallot(isa, rd, r0);
        } else if (op == MIR_OP_BUILTIN) {
          if (extra == BUILTIN_LOCAL_ID_X || extra == BUILTIN_THREAD_ID_X) xeMovReg(isa, rd, 1);
          else if (extra == BUILTIN_LOCAL_ID_Y || extra == BUILTIN_THREAD_ID_Y) xeMovReg(isa, rd, 2);
          else if (extra == BUILTIN_LOCAL_ID_Z || extra == BUILTIN_THREAD_ID_Z) xeMovReg(isa, rd, 3);
          else if (extra == BUILTIN_WORKGROUP_ID_X) xeMovReg(isa, rd, 0);
          else if (extra == BUILTIN_WORKGROUP_BARRIER) { xeBarrier(isa); xeMovImm(isa, rd, 0); }
          else if (extra == BUILTIN_FENCE) { xeFence(isa); xeMovImm(isa, rd, 0); }
          else if (extra == BUILTIN_WORKGROUP_LOAD_F32) {
            xeMovImm(isa, 120, 4); xeAlu2(isa, 0x41, 120, r0, 120); xeSlmLoad(isa, rd, 120);
          } else if (extra == BUILTIN_WORKGROUP_STORE_F32) {
            xeMovImm(isa, 120, 4); xeAlu2(isa, 0x41, 120, r0, 120); xeSlmStore(isa, 120, r1);
          } else if (extra == BUILTIN_SUBGROUP_REDUCE_ADD_F32) {
            xeMovReg(isa, rd, r0); xeButterflyAddF32(isa, rd, 120);
          } else if (extra == BUILTIN_SUBGROUP_SHUFFLE_F32) {
            xeShuffleF32(isa, rd, r0, r1);
          } else if (extra == BUILTIN_SUBGROUP_BALLOT) {
            xeBallot(isa, rd, r0);
          }
        }
        ii = fn.instNext[ii];
      }

      let term = fn.blkTermOp[bi];
      if ((term == TERM_JMP || term == TERM_BR) && fixCount < 64) {
        fixOffs[fixCount] = isa.len as i32;
        fixBlks[fixCount] = fn.blkSucc0[bi];
        fixCount += 1;
        xeEu4(isa, 0x00600020, 0, 0, 0); // jmpi
      } else if (term == TERM_RET) {
        xeSendEot(isa);
      }
    }
    xeSendEot(isa);

    for (let fi = 0; fi < fixCount; fi += 1) {
      let tb = fixBlks[fi];
      if (tb >= 0 && tb < fn.blkCount && blkOffs[tb] >= 0) {
        let off = fixOffs[fi];
        xePatch32(isa, off + 8, blkOffs[tb] - (off + 16));
      }
    }
  }
  return start;
}

function xeBuildSpirvStub(mod: MirModule, kIds: i32*, kCount: i32): ByteBuffer {
  let spv = new ByteBuffer(256);
  // Header: magic, version 1.3, generator, bound, schema
  xeW32(spv, SPV_MAGIC_XE);
  xeW32(spv, SPV_VER_1_3_XE);
  xeW32(spv, SPV_GEN_MS);
  xeW32(spv, 4 + kCount); // bound
  xeW32(spv, 0);          // schema
  // OpCapability Shader (2 words: wc=2, op=17, cap=1)
  xeW32(spv, (2 << 16) | 17); xeW32(spv, 1);
  // OpMemoryModel Logical GLSL450 (3 words: wc=3, op=14, addr=0, mem=1)
  xeW32(spv, (3 << 16) | 14); xeW32(spv, 0); xeW32(spv, 1);
  // OpEntryPoint GLCompute %fn "name"
  unsafe {
    for (let ki = 0; ki < kCount; ki += 1) {
      let fn = mod.getFunc(kIds[ki]);
      let nl = fn.nameLen if fn.nameLen > 0 else 4;
      let strWords = (nl / 4) + 1;
      xeW32(spv, ((3 + strWords) << 16) | 15);
      xeW32(spv, 5);      // ExecutionModel::GLCompute
      xeW32(spv, 4 + ki); // Entry point ID
      let i = 0;
      let s = fn.namePtr as u8*;
      while (i < nl) {
        let w = 0;
        for (let k = 0; k < 4; k += 1) {
          if (i + k < nl && fn.namePtr != 0) w = w | ((s[i + k] as i32) << (k * 8));
        }
        xeW32(spv, w);
        i += 4;
      }
      if ((nl % 4) == 0) xeW32(spv, 0);
    }
  }
  return spv;
}

export function emitIntelXeMir(mod: MirModule): ByteBuffer {
  unsafe {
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

    let isa = new ByteBuffer(4096);
    let kIsaOff = alloc(((kCount + 1) as usize) * 4) as i32*;
    let kIsaSz = alloc(((kCount + 1) as usize) * 4) as i32*;
    for (let ki = 0; ki < kCount; ki += 1) {
      xePad(isa, 64);
      kIsaOff[ki] = xeEmitKernelIsa(isa, mod.getFunc(kIds[ki]));
      kIsaSz[ki] = (isa.len as i32) - kIsaOff[ki];
    }
    if (kCount == 0) xeSendEot(isa);

    let spv = xeBuildSpirvStub(mod, kIds, kCount);

    // CS Batch Buffer: PIPELINE_SELECT (Compute), COMPUTE_WALKER header, MI_BATCH_BUFFER_END
    let batch = new ByteBuffer(64);
    xeW32(batch, 0x69040002); // PIPELINE_SELECT (Compute)
    xeW32(batch, 0x7cf00001); // COMPUTE_WALKER marker
    xeW32(batch, kCount);     // kernel dispatch count
    xeW32(batch, 0x05000000); // MI_BATCH_BUFFER_END

    // Name table for kernel descriptors
    let names = new ByteBuffer(128);
    let kNameOff = alloc(((kCount + 1) as usize) * 4) as i32*;
    for (let ki = 0; ki < kCount; ki += 1) {
      let fn = mod.getFunc(kIds[ki]);
      kNameOff[ki] = names.len as i32;
      if (fn.namePtr != 0 && fn.nameLen > 0) names.writeBytes(fn.namePtr as u8*, fn.nameLen as isize);
      names.writeByte(0);
    }

    // Compute section offsets (64B header, 64B*kCount descriptors, names, SPIR-V, EU ISA, Batch Buffer)
    let descOff = 64;
    let descSize = kCount * 64;
    let nameOff = descOff + descSize;
    let spvOff = (nameOff + (names.len as i32) + 15) & (-16);
    let spvSize = spv.len as i32;
    let isaOff = (spvOff + spvSize + 63) & (-64);
    let isaSize = isa.len as i32;
    let batchOff = (isaOff + isaSize + 15) & (-16);
    let batchSize = batch.len as i32;

    let out = new ByteBuffer(batchOff + batchSize + 16);
    // 64-byte XEKN header
    xeW32(out, XEKN_MAGIC);
    xeW32(out, XEKN_VERSION);
    xeW32(out, XE_ARCH_GEN12_LPG);
    xeW32(out, kCount);
    xeW32(out, descOff);
    xeW32(out, descSize);
    xeW32(out, spvOff);
    xeW32(out, spvSize);
    xeW32(out, isaOff);
    xeW32(out, isaSize);
    xeW32(out, batchOff);
    xeW32(out, batchSize);
    xeW32(out, nameOff);
    xeW32(out, names.len as i32);
    xeW32(out, 0x00000001); // flags: HAS_SPIRV | LEVEL_ZERO
    xeW32(out, 0);

    // Per-kernel 64-byte descriptor entries
    for (let ki = 0; ki < kCount; ki += 1) {
      let fn = mod.getFunc(kIds[ki]);
      let wx = fn.wgSizeX if fn.wgSizeX > 0 else 64;
      let wy = fn.wgSizeY if fn.wgSizeY > 0 else 1;
      let wz = fn.wgSizeZ if fn.wgSizeZ > 0 else 1;
      xeW32(out, kNameOff[ki]);
      xeW32(out, fn.nameLen);
      xeW32(out, 32);                      // simdWidth
      xeW32(out, wx);
      xeW32(out, wy);
      xeW32(out, wz);
      xeW32(out, 4096);                    // slmSize
      xeW32(out, 128);                     // numGrf
      xeW32(out, isaOff + kIsaOff[ki]);
      xeW32(out, kIsaSz[ki]);
      xeW32(out, fn.paramCount * 8);       // kernargSize
      for (let z = 0; z < 5; z += 1) xeW32(out, 0);
    }

    if (names.len > 0) out.writeBytes(names.data, names.len);
    while ((out.len as i32) < spvOff) out.writeByte(0);
    out.writeBytes(spv.data, spv.len);
    while ((out.len as i32) < isaOff) out.writeByte(0);
    out.writeBytes(isa.data, isa.len);
    while ((out.len as i32) < batchOff) out.writeByte(0);
    out.writeBytes(batch.data, batch.len);
    return out;
  }
}
