// SPDX-License-Identifier: AGPL-3.0-or-later
// Pure ModelScript AMDGPU (RDNA2/GFX1030) native GPU ISA + ELF64 (EM_AMDGPU=224, HSA) backend.
// Emits native AMDGPU machine code directly from IR/AST without ROCm/LLVM/hipcc.
import {
  alloc,
  arenaInit,
  host_arg_count,
  host_arg_get,
  host_write_file,
  sliceEq,
} from "../../stage0/arena";
import {
  AstNode,
  NK_ASSIGN,
  NK_BINARY,
  NK_BLOCK,
  NK_BOOL,
  NK_CALL,
  NK_CAST,
  NK_EXPR_STMT,
  NK_FN,
  NK_FOR,
  NK_IDENT,
  NK_IF,
  NK_INDEX,
  NK_INT,
  NK_JUMP,
  NK_LABEL,
  NK_LET,
  NK_RETURN,
  NK_UNARY,
  NK_WHILE,
} from "../../stage0/ast";
import {
  TK_AMP,
  TK_CARET,
  TK_MINUS,
  TK_PIPE,
  TK_PLUS,
  TK_STAR,
} from "../../stage0/lexer";
import { Buf, bufLen, bufNew, bufPatch32, bufU32 } from "../../src/buf";
import { emitElf64SingleLoad } from "../common/elf";
import { checkProgram } from "../../stage0/checker";
import { elaborateProgram } from "../../stage0/elaborate";
import { loadEntryProgramGlr } from "../../src/loader";
import { constFoldProgram } from "../../src/passes/const-fold";
import { dceProgram } from "../../src/passes/dce";
import { egraphOptProgram } from "../../src/passes/egraph-opt";
import {
  findKernelFn,
  getKernelSharedFloats,
  getKernelWorkgroupSize,
  getKernelWorkgroupSizeY,
  getKernelWorkgroupSizeZ,
  isKernelFn,
} from "../../src/passes/gpu-lower";
import { gvnProgram } from "../../src/passes/gvn";
import { inlineProgram } from "../../src/passes/inline";
import { lowerProgramToIr } from "../../src/passes/lower-to-ir";
import { macroExpandProgram } from "../../src/passes/macro-expand";
import { insertSafeBoundsChecksProgram, verifyOwnershipProgramMode } from "../../src/passes/ownership";
import { regallocProgram } from "../../src/passes/regalloc";
import { sroaProgram } from "../../src/passes/sroa";

const EM_AMDGPU: i32 = 224;
const ELFOSABI_AMDGPU_HSA: i32 = 64;

struct AmdState {
  code: usize;
  labelOffsets: ptr<i32>;
  branchFixups: ptr<i32>; // [count * 2]: patchOff, labelId
  fixupCount: i32;
}

// VOP1: v_mov_b32 vdst, imm32 (using literal constant src0=255)
function amdVMovImm(b: usize, vdst: i32, imm: i32): void {
  if (imm >= 0 && imm <= 64) {
    bufU32(b, 0x7E000200 | ((vdst & 255) << 17) | (128 + imm));
  } else {
    bufU32(b, 0x7E0002FF | ((vdst & 255) << 17));
    bufU32(b, imm);
  }
}

function amdVMovReg(b: usize, vdst: i32, vsrc: i32): void {
  bufU32(b, 0x7E000300 | ((vdst & 255) << 17) | (vsrc & 255));
}

function amdVOp2(b: usize, op: i32, vdst: i32, vsrc0: i32, vsrc1: i32): void {
  // VOP2: [31]=0, [30:25]=op, [24:17]=vdst, [16:9]=vsrc1, [8:0]=256+vsrc0
  bufU32(b, ((op & 0x3F) << 25) | ((vdst & 255) << 17) | ((vsrc1 & 255) << 9) | (256 + (vsrc0 & 255)));
}

function amdVMulLoU32(b: usize, vdst: i32, vsrc0: i32, vsrc1: i32): void {
  // VOP3 v_mul_lo_u32 (op=0x169 in RDNA2)
  bufU32(b, 0xD5690000 | (vdst & 255));
  bufU32(b, ((256 + (vsrc1 & 255)) << 9) | (256 + (vsrc0 & 255)));
}

function amdGlobalLoadDword(b: usize, vdst: i32, vaddrPair: i32): void {
  // FLAT/GLOBAL global_load_dword (seg=2, op=0x14): 64-bit encoding
  bufU32(b, 0xDC508000);
  bufU32(b, ((vdst & 255) << 24) | (vaddrPair & 255));
  bufU32(b, 0xBF8C0F70); // s_waitcnt vmcnt(0)
}

function amdGlobalStoreDword(b: usize, vaddrPair: i32, vdata: i32): void {
  // FLAT/GLOBAL global_store_dword (seg=2, op=0x1C): 64-bit encoding
  bufU32(b, 0xDC708000);
  bufU32(b, ((vdata & 255) << 8) | (vaddrPair & 255));
  bufU32(b, 0xBF8C0F70); // s_waitcnt vmcnt(0)
}

function amdDsReadB32(b: usize, vdst: i32, vaddr: i32): void {
  // DS ds_read_b32 (op=0x36 in RDNA2/GFX10): 64-bit encoding
  bufU32(b, 0xD86C0000);
  bufU32(b, ((vdst & 255) << 24) | (vaddr & 255));
  bufU32(b, 0xBF8C0000); // s_waitcnt vmcnt(0) & lgkmcnt(0)
}

function amdDsWriteB32(b: usize, vaddr: i32, vdata: i32): void {
  // DS ds_write_b32 (op=0x0D in RDNA2/GFX10): 64-bit encoding
  bufU32(b, 0xD81A0000);
  bufU32(b, ((vdata & 255) << 8) | (vaddr & 255));
  bufU32(b, 0xBF8C0000); // s_waitcnt vmcnt(0) & lgkmcnt(0)
}

function amdVAddF32Dpp(b: usize, vdst: i32, vsrc0: i32, vsrc1: i32, dppCtrl: i32): void {
  // VOP2_DPP v_add_f32_dpp (op=0x03, src0=0xFA): row_mask=0xf, bank_mask=0xf
  bufU32(b, 0x060000FA | ((vdst & 255) << 17) | ((vsrc1 & 255) << 9));
  bufU32(b, 0xFF000000 | ((dppCtrl & 0x1FF) << 8) | (vsrc0 & 255));
}

function amdDsSwizzleB32(b: usize, vdst: i32, vsrc: i32, offset: i32): void {
  // DS ds_swizzle_b32 (RDNA2/GFX10): 64-bit encoding + s_waitcnt lgkmcnt(0)
  bufU32(b, 0xD8D40000 | (offset & 0xFFFF));
  bufU32(b, ((vdst & 255) << 24) | (vsrc & 255));
  bufU32(b, 0xBF8CC07F); // s_waitcnt lgkmcnt(0)
}

function amdDsBpermuteB32(b: usize, vdst: i32, vaddr: i32, vdata: i32): void {
  // DS ds_bpermute_b32 (RDNA2/GFX10): 64-bit encoding + s_waitcnt lgkmcnt(0)
  bufU32(b, 0xDACC0000);
  bufU32(b, ((vdst & 255) << 24) | ((vdata & 255) << 8) | (vaddr & 255));
  bufU32(b, 0xBF8CC07F); // s_waitcnt lgkmcnt(0)
}

function amdVLshlrevB32Imm(b: usize, vdst: i32, shift: i32, vsrc1: i32): void {
  // VOP2 v_lshlrev_b32_e32 vdst, imm(0..64), vsrc1 (op=0x1A)
  bufU32(b, 0x34000000 | ((vdst & 255) << 17) | ((vsrc1 & 255) << 9) | (128 + (shift & 31)));
}

function amdVCmpNeU32VccZero(b: usize, vsrc0: i32): void {
  // VOP3 v_cmp_ne_u32_e64 vcc_lo, vsrc0, 0
  bufU32(b, 0xD4C5006A);
  bufU32(b, 0x00010100 | (vsrc0 & 255));
}

function amdVMovVccLo(b: usize, vdst: i32): void {
  // VOP1 v_mov_b32_e32 vdst, vcc_lo (src0=106=0x6A)
  bufU32(b, 0x7E00026A | ((vdst & 255) << 17));
}

function emitAmdExpr(st: AmdState, exprPtr: usize, dstReg: i32): void {
  if (exprPtr == 0) { amdVMovImm(st.code, dstReg, 0); return; }
  let node: AstNode = exprPtr as AstNode;
  let b: usize = st.code;
  let k: i32 = node.kind;

  if (k == NK_INT || k == NK_BOOL) {
    amdVMovImm(b, dstReg, node.intVal);
    return;
  }
  if (k == NK_IDENT) {
    let vreg: i32 = 4 + (node.resolvedIdx & 31);
    if (vreg != dstReg) amdVMovReg(b, dstReg, vreg);
    return;
  }
  if (k == NK_CAST) {
    emitAmdExpr(st, node.left, dstReg);
    return;
  }
  if (k == NK_UNARY) {
    emitAmdExpr(st, node.left, dstReg);
    if (node.op == TK_MINUS) {
      amdVMovImm(b, 2, 0);
      amdVOp2(b, 0x26, dstReg, 2, dstReg); // v_sub_nc_u32
    } else if (node.op == TK_STAR) {
      amdGlobalLoadDword(b, dstReg, dstReg);
    }
    return;
  }
  if (k == NK_INDEX) {
    emitAmdExpr(st, node.left, dstReg);
    emitAmdExpr(st, node.right, dstReg + 1);
    amdVOp2(b, 0x25, dstReg, dstReg, dstReg + 1);
    amdGlobalLoadDword(b, dstReg, dstReg);
    return;
  }
  if (k == NK_BINARY) {
    emitAmdExpr(st, node.left, dstReg);
    emitAmdExpr(st, node.right, dstReg + 1);
    let op: i32 = node.op;
    if (op == TK_PLUS) amdVOp2(b, 0x25, dstReg, dstReg, dstReg + 1);       // v_add_nc_u32
    else if (op == TK_MINUS) amdVOp2(b, 0x26, dstReg, dstReg, dstReg + 1); // v_sub_nc_u32
    else if (op == TK_STAR) amdVMulLoU32(b, dstReg, dstReg, dstReg + 1);
    else if (op == TK_AMP) amdVOp2(b, 0x1B, dstReg, dstReg, dstReg + 1);   // v_and_b32
    else if (op == TK_PIPE) amdVOp2(b, 0x1C, dstReg, dstReg, dstReg + 1);  // v_or_b32
    else if (op == TK_CARET) amdVOp2(b, 0x1D, dstReg, dstReg, dstReg + 1); // v_xor_b32
    return;
  }
  if (k == NK_ASSIGN) {
    let lhs: AstNode = node.left as AstNode;
    emitAmdExpr(st, node.right, dstReg);
    if (lhs.kind == NK_IDENT) {
      let vreg: i32 = 4 + (lhs.resolvedIdx & 31);
      if (vreg != dstReg) amdVMovReg(b, vreg, dstReg);
    } else if (lhs.kind == NK_UNARY && lhs.op == TK_STAR) {
      emitAmdExpr(st, lhs.left, dstReg + 1);
      amdGlobalStoreDword(b, dstReg + 1, dstReg);
    } else if (lhs.kind == NK_INDEX) {
      emitAmdExpr(st, lhs.left, dstReg + 1);
      emitAmdExpr(st, lhs.right, dstReg + 2);
      amdVOp2(b, 0x25, dstReg + 1, dstReg + 1, dstReg + 2);
      amdGlobalStoreDword(b, dstReg + 1, dstReg);
    }
    return;
  }
  if (k == NK_CALL) {
    let ri: i32 = node.resolvedIdx;
    if (ri == -30 || ri == -34) {
      amdVMovReg(b, dstReg, 0); // v0: workitem_id_x
      return;
    }
    if (ri == -31 || ri == -92) {
      amdVMovReg(b, dstReg, 1); // v1: workitem_id_y
      return;
    }
    if (ri == -32 || ri == -93) {
      amdVMovReg(b, dstReg, 2); // v2: workitem_id_z
      return;
    }
    if (ri == -33) {
      amdVMovReg(b, dstReg, 3); // workgroup_id_x
      return;
    }
    if (ri == -90) {
      amdVMovReg(b, dstReg, 4); // workgroup_id_y
      return;
    }
    if (ri == -91) {
      amdVMovReg(b, dstReg, 5); // workgroup_id_z
      return;
    }
    if (ri == -94) {
      amdVMovImm(b, dstReg, 32); // RDNA2 wave32
      return;
    }
    if (ri == -95) {
      // mma_f32(a, b, acc) -> RDNA2 VOP3 v_fma_f32 (0xD513xxxx)
      let a0: usize = node.firstChild;
      let a1: usize = (a0 as AstNode).next if a0 != 0 else 0;
      let a2: usize = (a1 as AstNode).next if a1 != 0 else 0;
      if (a0 != 0) emitAmdExpr(st, a0, dstReg);
      if (a1 != 0) emitAmdExpr(st, a1, dstReg + 1);
      if (a2 != 0) emitAmdExpr(st, a2, dstReg + 2);
      bufU32(b, 0xD5130000 | (dstReg & 0xFF));
      bufU32(b, ((dstReg & 0xFF) + 256) | ((((dstReg + 1) & 0xFF) + 256) << 9) | ((((dstReg + 2) & 0xFF) + 256) << 18));
      return;
    }
    if (ri == -36) {
      bufU32(b, 0xBF8A0000); // s_barrier
      amdVMovImm(b, dstReg, 0);
      return;
    }
    if (ri == -24) {
      bufU32(b, 0xBF8C0000); // s_waitcnt vmcnt(0) & lgkmcnt(0)
      amdVMovImm(b, dstReg, 0);
      return;
    }
    if (ri == -39) {
      emitAmdExpr(st, node.firstChild, dstReg);
      amdVMovImm(b, dstReg + 1, 4);
      amdVMulLoU32(b, dstReg, dstReg, dstReg + 1);
      amdDsReadB32(b, dstReg, dstReg);
      return;
    }
    if (ri == -40) {
      let a0: usize = node.firstChild;
      let a1: usize = (a0 as AstNode).next if a0 != 0 else 0;
      emitAmdExpr(st, a0, dstReg);
      amdVMovImm(b, dstReg + 1, 4);
      amdVMulLoU32(b, dstReg, dstReg, dstReg + 1);
      emitAmdExpr(st, a1, dstReg + 1);
      amdDsWriteB32(b, dstReg, dstReg + 1);
      amdVMovImm(b, dstReg, 0);
      return;
    }
    if (ri == -37) {
      // subgroup_reduce_add_f32(val): Wave32 butterfly reduction via DPP16 + ds_swizzle_b32
      emitAmdExpr(st, node.firstChild, dstReg);
      let vTmp: i32 = dstReg + 1;
      amdVAddF32Dpp(b, dstReg, dstReg, dstReg, 0x0B1); // quad_perm:[1,0,3,2] (XOR 1)
      amdVAddF32Dpp(b, dstReg, dstReg, dstReg, 0x04E); // quad_perm:[2,3,0,1] (XOR 2)
      amdVAddF32Dpp(b, dstReg, dstReg, dstReg, 0x164); // row_xmask:4 (XOR 4)
      amdVAddF32Dpp(b, dstReg, dstReg, dstReg, 0x168); // row_xmask:8 (XOR 8)
      amdDsSwizzleB32(b, vTmp, dstReg, 0x401F);       // XOR 16 across half-wavefronts
      amdVOp2(b, 0x03, dstReg, dstReg, vTmp);          // v_add_f32_e32 vDst, vDst, vTmp
      return;
    }
    if (ri == -38) {
      // subgroup_shuffle_f32(val, lane): v_lshlrev_b32 lane*4 + ds_bpermute_b32 + s_waitcnt lgkmcnt(0)
      let a0: usize = node.firstChild;
      let a1: usize = (a0 as AstNode).next if a0 != 0 else 0;
      let vTmp: i32 = dstReg + 1;
      emitAmdExpr(st, a0, dstReg);
      emitAmdExpr(st, a1, vTmp);
      amdVLshlrevB32Imm(b, vTmp, 2, vTmp);
      amdDsBpermuteB32(b, dstReg, vTmp, dstReg);
      return;
    }
    if (ri == -53) {
      // subgroup_ballot(pred): v_cmp_ne_u32_e64 vcc_lo, vPred, 0 + v_mov_b32_e32 vDst, vcc_lo
      emitAmdExpr(st, node.firstChild, dstReg);
      amdVCmpNeU32VccZero(b, dstReg);
      amdVMovVccLo(b, dstReg);
      return;
    }
    amdVMovImm(b, dstReg, 0);
    return;
  }
  amdVMovImm(b, dstReg, 0);
}

function emitAmdStmt(st: AmdState, stmtPtr: usize): void {
  if (stmtPtr == 0) return;
  let node: AstNode = stmtPtr as AstNode;
  let b: usize = st.code;
  let k: i32 = node.kind;

  if (k == NK_LET) {
    if (node.right != 0) emitAmdExpr(st, node.right, 4 + (node.resolvedIdx & 31));
    return;
  }
  if (k == NK_EXPR_STMT) { emitAmdExpr(st, node.left, 0); return; }
  if (k == NK_RETURN) {
    if (node.left != 0) emitAmdExpr(st, node.left, 0);
    bufU32(b, 0xBF810000); // s_endpgm
    return;
  }
  if (k == NK_BLOCK) {
    let s: usize = node.firstChild;
    while (s != 0) { emitAmdStmt(st, s); s = (s as AstNode).next; }
    return;
  }
  if (k == NK_IF) {
    emitAmdExpr(st, node.left, 0);
    emitAmdStmt(st, node.right);
    if (node.extra != 0) emitAmdStmt(st, node.extra);
    return;
  }
  if (k == NK_WHILE || k == NK_FOR) {
    if (k == NK_FOR && node.extra != 0) emitAmdStmt(st, node.extra);
    let loopTop: i32 = bufLen(b);
    if (node.left != 0) emitAmdExpr(st, node.left, 0);
    let jExit: i32 = bufLen(b);
    bufU32(b, 0xBF840000); // s_cbranch_scc0 exit
    emitAmdStmt(st, node.firstChild if k == NK_FOR else node.right);
    if (k == NK_FOR && node.right != 0) emitAmdExpr(st, node.right, 0);
    let backSimm16: i32 = ((loopTop - (bufLen(b) + 4)) >> 2) & 0xFFFF;
    bufU32(b, 0xBF820000 | backSimm16);
    let exitSimm16: i32 = ((bufLen(b) - (jExit + 4)) >> 2) & 0xFFFF;
    bufPatch32(b, jExit, 0xBF840000 | exitSimm16);
    return;
  }
  if (k == NK_LABEL) {
    st.labelOffsets[node.resolvedIdx] = bufLen(b);
    return;
  }
  if (k == NK_JUMP) {
    if (node.left != 0) emitAmdExpr(st, node.left, 0);
    let patchOff: i32 = bufLen(b);
    bufU32(b, 0xBF820000); // s_branch 0
    if (node.firstChild != 0 && st.fixupCount < 256) {
      st.branchFixups[st.fixupCount * 2] = patchOff;
      st.branchFixups[st.fixupCount * 2 + 1] = (node.firstChild as AstNode).resolvedIdx;
      st.fixupCount += 1;
    }
    return;
  }
}

export function main(): i32 {
  arenaInit(32);
  let argc: i32 = host_arg_count();
  if (argc < 1) return 1;

  let inPath: usize = alloc(512);
  let inLen: i32 = host_arg_get(0, inPath, 512);
  if (inLen <= 0) return 1;

  let outPath: usize = alloc(512);
  let defOut: ptr<u8> = "kernel.hsaco" as ptr<u8>;
  for (let i: i32 = 0; i < 12; i++) store<u8>(outPath + i, defOut[i]);
  let outLen: i32 = 12;
  let strictMem: bool = false;
  let safeMem: bool = false;
  let argBuf: usize = alloc(512);
  let ai: i32 = 1;
  while (ai < argc) {
    let al: i32 = host_arg_get(ai, argBuf, 512);
    if (al == 2 && load<u8>(argBuf) == 45 && load<u8>(argBuf + 1) == 111 && ai + 1 < argc) {
      outLen = host_arg_get(ai + 1, outPath, 512);
      ai += 2;
      continue;
    }
    if (al == 15 && sliceEq(argBuf, al, "--strict-memory" as usize, 15)) {
      strictMem = true;
    } else if (al == 13 && sliceEq(argBuf, al, "--safe-memory" as usize, 13)) {
      safeMem = true;
      strictMem = true;
    } else if (al == 21 && sliceEq(argBuf, al, "--strict-memory=sound" as usize, 21)) {
      safeMem = true;
      strictMem = true;
    }
    ai += 1;
  }

  let progPtr: usize = loadEntryProgramGlr(inPath, inLen);
  elaborateProgram(progPtr);
  let kernelFn: usize = findKernelFn(progPtr);
  let hasKernelAnnot: bool = kernelFn != 0 && isKernelFn(kernelFn);
  let _wgSize: i32 = getKernelWorkgroupSize(kernelFn) if kernelFn != 0 else 64;
  let _wgSizeY: i32 = getKernelWorkgroupSizeY(kernelFn) if kernelFn != 0 else 1;
  let _wgSizeZ: i32 = getKernelWorkgroupSizeZ(kernelFn) if kernelFn != 0 else 1;
  let _sharedFloats: i32 = getKernelSharedFloats(kernelFn) if kernelFn != 0 else 256;
  macroExpandProgram(progPtr);
  inlineProgram(progPtr);
  checkProgram(progPtr);
  let memErrs: i32 = verifyOwnershipProgramMode(progPtr, strictMem || safeMem, safeMem, 0);
  if ((strictMem || safeMem) && memErrs > 0) return 2;
  if (safeMem) {
    insertSafeBoundsChecksProgram(progPtr);
  }
  constFoldProgram(progPtr);
  egraphOptProgram(progPtr);
  gvnProgram(progPtr);
  sroaProgram(progPtr);
  lowerProgramToIr(progPtr);
  dceProgram(progPtr);
  regallocProgram(progPtr);

  let st: AmdState = (alloc(sizeof(AmdState))) as AmdState;
  st.code = bufNew(32768);
  st.labelOffsets = alloc(1024) as ptr<i32>;
  st.branchFixups = alloc(2048) as ptr<i32>;
  st.fixupCount = 0;

  if (hasKernelAnnot) {
    let kd: AstNode = kernelFn as AstNode;
    emitAmdStmt(st, kd.right);
    bufU32(st.code, 0xBF810000); // s_endpgm
    let cur: usize = (progPtr as AstNode).firstChild;
    while (cur != 0) {
      let d: AstNode = cur as AstNode;
      if (d.kind == NK_FN && (d.op & 2) == 0 && cur != kernelFn) {
        emitAmdStmt(st, d.right);
        bufU32(st.code, 0xBF810000); // s_endpgm
      }
      cur = d.next;
    }
  } else {
    let cur: usize = (progPtr as AstNode).firstChild;
    while (cur != 0) {
      let d: AstNode = cur as AstNode;
      if (d.kind == NK_FN && (d.op & 2) == 0) {
        emitAmdStmt(st, d.right);
        bufU32(st.code, 0xBF810000); // s_endpgm
      }
      cur = d.next;
    }
  }

  for (let i: i32 = 0; i < st.fixupCount; i++) {
    let patchOff: i32 = st.branchFixups[i * 2];
    let targetOff: i32 = st.labelOffsets[st.branchFixups[i * 2 + 1]];
    let simm16: i32 = ((targetOff - (patchOff + 4)) >> 2) & 0xFFFF;
    bufPatch32(st.code, patchOff, 0xBF820000 | simm16);
  }

  let codeLen: i32 = bufLen(st.code);
  let codeFileOff: i32 = 0x1000;
  let vaddr: i32 = 0x1000;

  // ELF64 Header (EM_AMDGPU=224, ELFOSABI_AMDGPU_HSA=64) via shared ELF helper
  let elf: usize = emitElf64SingleLoad(
    st.code,
    3,
    EM_AMDGPU,
    ELFOSABI_AMDGPU_HSA,
    2,
    0x33,
    vaddr,
    vaddr,
    codeFileOff,
    codeLen,
    5
  );

  host_write_file(outPath, outLen, (elf as Buf).data as usize, bufLen(elf));
  return 0;
}
