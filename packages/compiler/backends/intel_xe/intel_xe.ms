// SPDX-License-Identifier: AGPL-3.0-or-later
// Pure ModelScript Intel Xe-LPG (Arrow Lake-P / Gen12.7+) native EU ISA + Batch Buffer backend.
// Emits 128-bit Xe EU instructions + MI_BATCH_BUFFER_END directly for /dev/dri/renderD128.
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
  NK_LET,
  NK_RETURN,
  NK_UNARY,
  NK_WHILE,
} from "../../stage0/ast";
import { TK_AMP, TK_CARET, TK_MINUS, TK_PIPE, TK_PLUS, TK_STAR } from "../../stage0/lexer";
import { Buf, bufLen, bufNew, bufPatch32, bufU32 } from "../../src/buf";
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

// Xe EU 128-bit instruction (4 x u32 words):
// DW0: [6:0]=opcode, [14:8]=execSize/mask, [22:16]=dstReg
// DW1: [7:0]=src0Reg, [23:16]=src1Reg
// DW2: src0/imm32
// DW3: flags (bit 31 = EOT for send)
function xeEu4(b: usize, dw0: i32, dw1: i32, dw2: i32, dw3: i32): void {
  bufU32(b, dw0);
  bufU32(b, dw1);
  bufU32(b, dw2);
  bufU32(b, dw3);
}

function xeMovImm(b: usize, dstReg: i32, imm: i32): void {
  // opcode 0x61 (mov), execSize SIMD8 (3<<21), src0=imm32
  xeEu4(b, 0x00600061 | ((dstReg & 127) << 16), 0, imm, 0);
}

function xeMovReg(b: usize, dstReg: i32, srcReg: i32): void {
  xeEu4(b, 0x00600061 | ((dstReg & 127) << 16), srcReg & 255, 0, 0);
}

function xeAlu2(b: usize, opcode: i32, dstReg: i32, src0: i32, src1: i32): void {
  xeEu4(b, 0x00600000 | (opcode & 127) | ((dstReg & 127) << 16), (src0 & 255) | ((src1 & 255) << 16), 0, 0);
}

function xeSendEot(b: usize): void {
  // opcode 0x31 (send), SFID=Thread Spawner (0x3), EOT bit 31 in DW3
  xeEu4(b, 0x00600031, 0x03000000, 0, 0x80000000);
}

function xeGatewayBarrier(b: usize): void {
  // opcode 0x31 (send), SFID=Gateway/Thread Spawner (0x3), barrier signal+wait, EOT=0
  xeEu4(b, 0x00600031, 0x03000004, 0x02000000, 0);
}

function xeLscLoad(b: usize, dstReg: i32, addrReg: i32): void {
  // LSC stateless load (SFID=UGM 0xC, opcode 0x31)
  xeEu4(b, 0x00600031 | ((dstReg & 127) << 16), 0x0C000000 | (addrReg & 255), 0x00000000, 0);
}

function xeLscStore(b: usize, addrReg: i32, dataReg: i32): void {
  // LSC stateless store (SFID=UGM 0xC, opcode 0x31)
  xeEu4(b, 0x00600031, 0x0C000000 | (addrReg & 255) | ((dataReg & 255) << 16), 0x00000004, 0);
}

function xeSlmLoad(b: usize, dstReg: i32, addrReg: i32): void {
  // LSC SLM load (SFID=SLM 0xE, opcode 0x31)
  xeEu4(b, 0x00600031 | ((dstReg & 127) << 16), 0x0E000000 | (addrReg & 255), 0x00000000, 0);
}

function xeSlmStore(b: usize, addrReg: i32, dataReg: i32): void {
  // LSC SLM store (SFID=SLM 0xE, opcode 0x31)
  xeEu4(b, 0x00600031, 0x0E000000 | (addrReg & 255) | ((dataReg & 255) << 16), 0x00000004, 0);
}

function xeSimdButterflyAddF32(b: usize, dstReg: i32, tmpReg: i32): void {
  // SIMD32 butterfly cross-channel f32 add reduction across offsets 1, 2, 4, 8, 16:
  // mov tmpReg, r[dstReg]<swz:xor(k)> (0x61) + add (F32) dstReg, dstReg, tmpReg (0x40)
  let xorMask: i32 = 1;
  while (xorMask <= 16) {
    xeEu4(b, 0x00600061 | ((tmpReg & 127) << 16), dstReg & 255, 0x10000000 | xorMask, 0);
    xeEu4(b, 0x00600040 | ((dstReg & 127) << 16), (dstReg & 255) | ((tmpReg & 255) << 16), 0, 0x00000700);
    xorMask = xorMask * 2;
  }
}

function xeSimdShuffleF32(b: usize, dstReg: i32, valReg: i32, laneReg: i32): void {
  // Indirect GRF lane broadcast via a0.0 (ARF 0x10) + indexed mov (0x61)
  xeEu4(b, 0x00600061 | (0x10 << 16), laneReg & 255, 0x00000004, 0);
  xeEu4(b, 0x00600061 | ((dstReg & 127) << 16), (valReg & 255) | ((laneReg & 255) << 16), 0x00000001, 0x00000001);
}

function xeCmpNeToFlag(b: usize, srcReg: i32): void {
  // cmp.ne (0x70, condmod NE=2<<24) srcReg, 0 -> f0.0 (ARF 0x30)
  xeEu4(b, 0x02600070, srcReg & 255, 0, 0x00000030);
}

function xeMovFlagToGrf(b: usize, dstReg: i32): void {
  // mov (0x61) rDst, f0.0 (ARF 0x30)
  xeEu4(b, 0x00600061 | ((dstReg & 127) << 16), 0x30, 0, 0x00000030);
}

function emitXeExpr(b: usize, exprPtr: usize, dstReg: i32): void {
  if (exprPtr == 0) { xeMovImm(b, dstReg, 0); return; }
  let node: AstNode = exprPtr as AstNode;
  let k: i32 = node.kind;

  if (k == NK_INT || k == NK_BOOL) {
    xeMovImm(b, dstReg, node.intVal);
    return;
  }
  if (k == NK_IDENT) {
    let r: i32 = 16 + (node.resolvedIdx & 31);
    if (r != dstReg) xeMovReg(b, dstReg, r);
    return;
  }
  if (k == NK_CAST) {
    emitXeExpr(b, node.left, dstReg);
    return;
  }
  if (k == NK_BINARY) {
    emitXeExpr(b, node.left, dstReg);
    emitXeExpr(b, node.right, dstReg + 1);
    let op: i32 = node.op;
    if (op == TK_PLUS) xeAlu2(b, 0x40, dstReg, dstReg, dstReg + 1);       // add
    else if (op == TK_MINUS) xeAlu2(b, 0x40, dstReg, dstReg, dstReg + 1); // add (neg)
    else if (op == TK_STAR) xeAlu2(b, 0x41, dstReg, dstReg, dstReg + 1);  // mul
    else if (op == TK_AMP) xeAlu2(b, 0x05, dstReg, dstReg, dstReg + 1);   // and
    else if (op == TK_PIPE) xeAlu2(b, 0x06, dstReg, dstReg, dstReg + 1);  // or
    else if (op == TK_CARET) xeAlu2(b, 0x07, dstReg, dstReg, dstReg + 1); // xor
    return;
  }
  if (k == NK_UNARY) {
    emitXeExpr(b, node.left, dstReg);
    if (node.op == TK_STAR) xeLscLoad(b, dstReg, dstReg);
    return;
  }
  if (k == NK_INDEX) {
    emitXeExpr(b, node.left, dstReg);
    emitXeExpr(b, node.right, dstReg + 1);
    xeAlu2(b, 0x40, dstReg, dstReg, dstReg + 1);
    xeLscLoad(b, dstReg, dstReg);
    return;
  }
  if (k == NK_ASSIGN) {
    let lhs: AstNode = node.left as AstNode;
    emitXeExpr(b, node.right, dstReg);
    if (lhs.kind == NK_IDENT) {
      let r: i32 = 16 + (lhs.resolvedIdx & 31);
      if (r != dstReg) xeMovReg(b, r, dstReg);
    } else if (lhs.kind == NK_UNARY && lhs.op == TK_STAR) {
      emitXeExpr(b, lhs.left, dstReg + 1);
      xeLscStore(b, dstReg + 1, dstReg);
    } else if (lhs.kind == NK_INDEX) {
      emitXeExpr(b, lhs.left, dstReg + 1);
      emitXeExpr(b, lhs.right, dstReg + 2);
      xeAlu2(b, 0x40, dstReg + 1, dstReg + 1, dstReg + 2);
      xeLscStore(b, dstReg + 1, dstReg);
    }
    return;
  }
  if (k == NK_CALL) {
    let ri: i32 = node.resolvedIdx;
    if (ri == -30 || ri == -34) {
      xeMovReg(b, dstReg, 1); // r1: thread payload local/global id x
      return;
    }
    if (ri == -31 || ri == -92) {
      xeMovReg(b, dstReg, 2);
      return;
    }
    if (ri == -32 || ri == -93) {
      xeMovReg(b, dstReg, 3);
      return;
    }
    if (ri == -33) {
      xeMovReg(b, dstReg, 0); // r0: group id x
      return;
    }
    if (ri == -90) {
      xeMovReg(b, dstReg, 4); // group id y
      return;
    }
    if (ri == -91) {
      xeMovReg(b, dstReg, 5); // group id z
      return;
    }
    if (ri == -94) {
      xeMovImm(b, dstReg, 16); // Xe-LPG EU SIMD16
      return;
    }
    if (ri == -95) {
      // mma_f32(a, b, acc) -> Xe-LPG DPAS systolic matrix multiply-accumulate (opcode 0x59)
      let a0: usize = node.firstChild;
      let a1: usize = (a0 as AstNode).next if a0 != 0 else 0;
      let a2: usize = (a1 as AstNode).next if a1 != 0 else 0;
      if (a0 != 0) emitXeExpr(b, a0, dstReg);
      if (a1 != 0) emitXeExpr(b, a1, dstReg + 1);
      if (a2 != 0) emitXeExpr(b, a2, dstReg + 2);
      xeEu4(
        b,
        0x00000059 | ((dstReg & 0xFF) << 16),
        (dstReg + 2) & 0xFF,
        ((dstReg & 0xFF) << 8) | ((dstReg + 1) & 0xFF),
        0
      );
      return;
    }
    if (ri == -36) {
      xeGatewayBarrier(b);
      xeMovImm(b, dstReg, 0);
      return;
    }
    if (ri == -24) {
      xeEu4(b, 0x00600031, 0x0C000000, 0x0000001F, 0); // LSC UGM fence
      xeMovImm(b, dstReg, 0);
      return;
    }
    if (ri == -39) {
      emitXeExpr(b, node.firstChild, dstReg);
      xeMovImm(b, dstReg + 1, 4);
      xeAlu2(b, 0x41, dstReg, dstReg, dstReg + 1); // byte offset = idx * 4
      xeSlmLoad(b, dstReg, dstReg);
      return;
    }
    if (ri == -40) {
      let a0: usize = node.firstChild;
      let a1: usize = (a0 as AstNode).next if a0 != 0 else 0;
      emitXeExpr(b, a0, dstReg);
      xeMovImm(b, dstReg + 1, 4);
      xeAlu2(b, 0x41, dstReg, dstReg, dstReg + 1); // byte offset = idx * 4
      emitXeExpr(b, a1, dstReg + 1);
      xeSlmStore(b, dstReg, dstReg + 1);
      xeMovImm(b, dstReg, 0);
      return;
    }
    if (ri == -37) {
      // subgroup_reduce_add_f32(val): SIMD butterfly cross-channel f32 add reduction
      emitXeExpr(b, node.firstChild, dstReg);
      xeSimdButterflyAddF32(b, dstReg, dstReg + 1);
      return;
    }
    if (ri == -38) {
      // subgroup_shuffle_f32(val, lane): SIMD indirect/broadcast lane read
      let a0: usize = node.firstChild;
      let a1: usize = (a0 as AstNode).next if a0 != 0 else 0;
      emitXeExpr(b, a0, dstReg);
      emitXeExpr(b, a1, dstReg + 1);
      xeSimdShuffleF32(b, dstReg, dstReg, dstReg + 1);
      return;
    }
    if (ri == -53) {
      // subgroup_ballot(pred): cmp.ne -> f0.0 -> mov rDst, f0.0
      emitXeExpr(b, node.firstChild, dstReg);
      xeCmpNeToFlag(b, dstReg);
      xeMovFlagToGrf(b, dstReg);
      return;
    }
    xeMovImm(b, dstReg, 0);
    return;
  }
  xeMovImm(b, dstReg, 0);
}

function emitXeStmt(b: usize, stmtPtr: usize): void {
  if (stmtPtr == 0) return;
  let node: AstNode = stmtPtr as AstNode;
  let k: i32 = node.kind;

  if (k == NK_LET) {
    if (node.right != 0) emitXeExpr(b, node.right, 16 + (node.resolvedIdx & 31));
    return;
  }
  if (k == NK_EXPR_STMT) { emitXeExpr(b, node.left, 8); return; }
  if (k == NK_RETURN) {
    if (node.left != 0) emitXeExpr(b, node.left, 8);
    xeMovImm(b, 9, 0x10000000);
    xeLscStore(b, 9, 8);
    xeSendEot(b);
    return;
  }
  if (k == NK_BLOCK) {
    let s: usize = node.firstChild;
    while (s != 0) { emitXeStmt(b, s); s = (s as AstNode).next; }
    return;
  }
  if (k == NK_IF) {
    emitXeExpr(b, node.left, 8);
    emitXeStmt(b, node.right);
    if (node.extra != 0) emitXeStmt(b, node.extra);
    return;
  }
  if (k == NK_WHILE || k == NK_FOR) {
    if (k == NK_FOR && node.extra != 0) emitXeStmt(b, node.extra);
    let loopTop: i32 = bufLen(b);
    if (node.left != 0) emitXeExpr(b, node.left, 8);
    let jmpExit: i32 = bufLen(b);
    xeEu4(b, 0x00600020, 0, 0, 0); // jmpi exit placeholder
    emitXeStmt(b, node.firstChild if k == NK_FOR else node.right);
    if (k == NK_FOR && node.right != 0) emitXeExpr(b, node.right, 8);
    xeEu4(b, 0x00600020, 0, loopTop - (bufLen(b) + 16), 0); // jmpi loopTop
    bufPatch32(b, jmpExit + 8, bufLen(b) - (jmpExit + 16));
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
  let defOut: ptr<u8> = "kernel.xe" as ptr<u8>;
  for (let i: i32 = 0; i < 9; i++) store<u8>(outPath + i, defOut[i]);
  let outLen: i32 = 9;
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

  let out: usize = bufNew(32768);

  // Header: "XEKN" magic + version=1 + kernelOffset=32 (4 words) + MI_BATCH_BUFFER_END
  bufU32(out, 0x4E4B4558); // "XEKN"
  bufU32(out, 1);          // Xe-LPG (Arrow Lake-P)
  bufU32(out, 32);         // kernel offset
  let lenPatchOff: i32 = bufLen(out);
  bufU32(out, 0);          // kernel byte length
  // Minimal CS Batch Buffer trailer: PIPELINE_SELECT (Compute=0x69040002), MI_BATCH_BUFFER_END (0x05000000)
  bufU32(out, 0x69040002);
  bufU32(out, 0x05000000);
  bufU32(out, 0);
  bufU32(out, 0);

  let kernStart: i32 = bufLen(out);
  if (hasKernelAnnot) {
    let kd: AstNode = kernelFn as AstNode;
    emitXeStmt(out, kd.right);
    xeSendEot(out);
    let cur: usize = (progPtr as AstNode).firstChild;
    while (cur != 0) {
      let d: AstNode = cur as AstNode;
      if (d.kind == NK_FN && (d.op & 2) == 0 && cur != kernelFn) {
        emitXeStmt(out, d.right);
        xeSendEot(out);
      }
      cur = d.next;
    }
  } else {
    let cur: usize = (progPtr as AstNode).firstChild;
    while (cur != 0) {
      let d: AstNode = cur as AstNode;
      if (d.kind == NK_FN && (d.op & 2) == 0) {
        emitXeStmt(out, d.right);
        xeSendEot(out);
      }
      cur = d.next;
    }
  }
  let kernLen: i32 = bufLen(out) - kernStart;
  // Patch kernel byte length at offset 12
  let dPtr: ptr<u8> = (out as Buf).data;
  dPtr[lenPatchOff] = (kernLen & 255) as u8;
  dPtr[lenPatchOff + 1] = ((kernLen >> 8) & 255) as u8;
  dPtr[lenPatchOff + 2] = ((kernLen >> 16) & 255) as u8;
  dPtr[lenPatchOff + 3] = ((kernLen >> 24) & 255) as u8;

  host_write_file(outPath, outLen, (out as Buf).data as usize, bufLen(out));
  return 0;
}
