// SPDX-License-Identifier: AGPL-3.0-or-later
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
  NK_ARRAY_LIT,
  NK_ASSIGN,
  NK_BINARY,
  NK_BLOCK,
  NK_BOOL,
  NK_BREAK,
  NK_CALL,
  NK_CAST,
  NK_CONTINUE,
  NK_EXPR_STMT,
  NK_FLOAT,
  NK_FN,
  NK_FOR,
  NK_GLOBAL_LET,
  NK_IDENT,
  NK_IF,
  NK_INDEX,
  NK_INT,
  NK_JUMP,
  NK_LABEL,
  NK_LET,
  NK_MEMBER,
  NK_RECORD_LIT,
  NK_RETURN,
  NK_STRUCT,
  NK_TERNARY,
  NK_UNARY,
  NK_WHILE,
} from "../../stage0/ast";
import {
  CheckContext,
  checkProgram,
  isPtrType,
  ptrElemType,
  StructInfo,
  TY_BOOL,
  TY_BF16,
  TY_F16,
  TY_F32,
  TY_F64,
  TY_F8E4M3,
  TY_F8E5M2,
  TY_I32,
  TY_I64,
  TY_STRUCT_BASE,
  TY_U32,
  TY_U8,
  TY_USIZE,
  TY_VOID,
} from "../../stage0/checker";
import { elaborateProgram } from "../../stage0/elaborate";
import {
  TK_AMP,
  TK_ANDAND,
  TK_BANG,
  TK_CARET,
  TK_EQEQ,
  TK_GT,
  TK_GTE,
  TK_LT,
  TK_LTE,
  TK_MINUS,
  TK_NEQ,
  TK_OROR,
  TK_PERCENT,
  TK_PIPE,
  TK_PLUS,
  TK_SHL,
  TK_SHR,
  TK_SLASH,
  TK_STAR,
  TK_TILDE,
} from "../../stage0/lexer";
import { loadEntryProgramGlr } from "../../src/loader";
import { constFoldProgram } from "../../src/passes/const-fold";
import {
  findFragmentFn,
  findKernelFn,
  findVertexFn,
  getKernelSharedFloats,
  getKernelWorkgroupSize,
  getKernelWorkgroupSizeY,
  getKernelWorkgroupSizeZ,
  isKernelFn,
} from "../../src/passes/gpu-lower";
import { macroExpandProgram } from "../../src/passes/macro-expand";
import { insertSafeBoundsChecksProgram, verifyOwnershipProgramMode } from "../../src/passes/ownership";
import { Buf, bufByte, bufBytes, bufI32, bufNew, bufStr } from "../../src/buf";

let wgslInComputeEntry: bool = false;
let wgslNeedPrivInit: bool = false;
let wgslNeedPrivSgid: bool = false;
let wgslIsGfxShader: bool = false;
let wgslGfxStage: i32 = 0;

function scanWgslGpuFlags(nodePtr: usize): i32 {
  if (nodePtr == 0) return 0;
  let n: AstNode = nodePtr as AstNode;
  let flags: i32 = 0;
  if (n.kind == NK_CALL) {
    let ri: i32 = n.resolvedIdx;
    if (ri <= -20 && ri >= -23) flags = flags | 1;
    if (ri == -35 || ri == -37 || ri == -38 || ri == -53) flags = flags | 2;
    if (ri <= -30 && ri >= -34) flags = flags | 4;
    if (ri <= -90 && ri >= -94) flags = flags | 4;
    if (ri == -35) flags = flags | 8;
    if (ri == -33 || ri == -34 || (ri <= -90 && ri >= -93)) flags = flags | 16;
    if (ri == -39 || ri == -40) flags = flags | 32;
  }
  flags = flags | scanWgslGpuFlags(n.left);
  flags = flags | scanWgslGpuFlags(n.right);
  if (n.kind == NK_IF || n.kind == NK_FOR || n.kind == NK_TERNARY) {
    flags = flags | scanWgslGpuFlags(n.extra);
  }
  let c: usize = n.firstChild;
  while (c != 0) {
    flags = flags | scanWgslGpuFlags(c);
    c = (c as AstNode).next;
  }
  return flags;
}

function scanWgslGfxFlags(nodePtr: usize): i32 {
  if (nodePtr == 0) return 0;
  let n: AstNode = nodePtr as AstNode;
  if (n.kind == NK_FN && (n.op & 2) != 0) return 0;
  let flags: i32 = 0;
  if (n.kind == NK_CALL && n.left != 0) {
    let cal: AstNode = n.left as AstNode;
    if (cal.kind == NK_IDENT && cal.namePtr != 0) {
      let np: usize = cal.namePtr;
      let nl: i32 = cal.nameLen;
      if (nl == 15 && (
        sliceEq(np, nl, "gfx_in_normal_x" as usize, 15) ||
        sliceEq(np, nl, "gfx_in_normal_y" as usize, 15) ||
        sliceEq(np, nl, "gfx_in_normal_z" as usize, 15)
      )) flags = flags | 1;
      else if (nl == 14 && sliceEq(np, nl, "gfx_out_normal" as usize, 14)) flags = flags | 1;
      else if (nl == 11 && (
        sliceEq(np, nl, "gfx_in_uv_x" as usize, 11) ||
        sliceEq(np, nl, "gfx_in_uv_y" as usize, 11)
      )) flags = flags | 2;
      else if (nl == 10 && sliceEq(np, nl, "gfx_out_uv" as usize, 10)) flags = flags | 2;
      else if (nl == 12 && (
        sliceEq(np, nl, "gfx_sample_r" as usize, 12) ||
        sliceEq(np, nl, "gfx_sample_g" as usize, 12) ||
        sliceEq(np, nl, "gfx_sample_b" as usize, 12) ||
        sliceEq(np, nl, "gfx_sample_a" as usize, 12)
      )) flags = flags | 4;
    }
  }
  flags = flags | scanWgslGfxFlags(n.left);
  flags = flags | scanWgslGfxFlags(n.right);
  if (n.kind == NK_IF || n.kind == NK_FOR || n.kind == NK_TERNARY) {
    flags = flags | scanWgslGfxFlags(n.extra);
  }
  let c: usize = n.firstChild;
  while (c != 0) {
    flags = flags | scanWgslGfxFlags(c);
    c = (c as AstNode).next;
  }
  return flags;
}

function newWBuf(cap: i32): usize { return bufNew(cap); }
function wByte(bPtr: usize, v: i32): void { bufByte(bPtr, v); }
function wBytes(bPtr: usize, ptr: ptr<u8>, len: i32): void { bufBytes(bPtr, ptr, len); }
function wStr(bPtr: usize, s: ptr<u8>): void { bufStr(bPtr, s); }
function wI32(bPtr: usize, v: i32): void { bufI32(bPtr, v); }

function wF32(bPtr: usize, v: f64): void {
  if (v < 0.0) {
    wByte(bPtr, 45);
    v = -v;
  }
  let intPart: i32 = v as i32;
  wI32(bPtr, intPart);
  wByte(bPtr, 46);
  let frac: f64 = v - (intPart as f64);
  let i: i32 = 0;
  while (i < 6) {
    frac = frac * 10.0;
    let d: i32 = frac as i32;
    if (d < 0) d = 0;
    if (d > 9) d = 9;
    wByte(bPtr, 48 + d);
    frac = frac - (d as f64);
    i += 1;
  }
}

function wIndent(bPtr: usize, ind: i32): void {
  let i: i32 = 0;
  while (i < ind) {
    wByte(bPtr, 32);
    wByte(bPtr, 32);
    i += 1;
  }
}

function isMainName(ptr: usize, len: i32): bool {
  return len == 4 && load<u8>(ptr) == 109 && load<u8>(ptr + 1) == 97 && load<u8>(ptr + 2) == 105 && load<u8>(ptr + 3) == 110;
}

function emitWgslNamedSharedDecls(b: usize, ctxPtr: usize, nodePtr: usize): void {
  if (nodePtr == 0) return;
  let n: AstNode = nodePtr as AstNode;
  if (n.kind == NK_LET && n.op == 64 && n.intVal > 0) {
    let elemTy: i32 = ptrElemType(n.resolvedType) if isPtrType(n.resolvedType) else n.resolvedType;
    wStr(b, "var<workgroup> ");
    wBytes(b, n.namePtr, n.nameLen);
    wStr(b, ": array<");
    emitWType(b, ctxPtr, elemTy);
    wStr(b, ", ");
    wI32(b, n.intVal);
    wStr(b, ">;\n");
  }
  emitWgslNamedSharedDecls(b, ctxPtr, n.left);
  emitWgslNamedSharedDecls(b, ctxPtr, n.right);
  if (n.kind != NK_PROGRAM && n.kind != NK_LET && n.extra != 0) {
    emitWgslNamedSharedDecls(b, ctxPtr, n.extra);
  }
  let c: usize = n.firstChild;
  while (c != 0) {
    emitWgslNamedSharedDecls(b, ctxPtr, c);
    c = (c as AstNode).next;
  }
}

function scanWgslUsesF16(nodePtr: usize): bool {
  if (nodePtr == 0) return false;
  let n: AstNode = nodePtr as AstNode;
  if (n.resolvedType == TY_F16) return true;
  if (n.left != 0 && scanWgslUsesF16(n.left)) return true;
  if (n.right != 0 && scanWgslUsesF16(n.right)) return true;
  if (n.kind != NK_PROGRAM && n.extra != 0 && scanWgslUsesF16(n.extra)) return true;
  let c: usize = n.firstChild;
  while (c != 0) {
    if (scanWgslUsesF16(c)) return true;
    c = (c as AstNode).next;
  }
  return false;
}

function emitWType(b: usize, ctxPtr: usize, ty: i32): void {
  if (ty == TY_I32 || ty == TY_I64) { wStr(b, "i32"); return; }
  if (ty == TY_U32 || ty == TY_USIZE || ty == TY_U8) { wStr(b, "u32"); return; }
  if (ty == TY_BOOL) { wStr(b, "bool"); return; }
  if (ty == TY_F16) { wStr(b, "f16"); return; }
  if (ty == TY_F64 || ty == TY_F32 || ty == TY_BF16 || ty == TY_F8E4M3 || ty == TY_F8E5M2) { wStr(b, "f32"); return; }
  if (ty >= TY_STRUCT_BASE) {
    let ctx: CheckContext = ctxPtr as CheckContext;
    let sPtr: usize = ctx.firstStruct;
    while (sPtr != 0) {
      let si: StructInfo = sPtr as StructInfo;
      if (si.id == ty) {
        wBytes(b, si.namePtr, si.nameLen);
        return;
      }
      sPtr = si.next;
    }
  }
  wStr(b, "i32");
}

function emitWGfxOutVec(b: usize, ctxPtr: usize, prefix: ptr<u8>, count: i32, firstArg: usize, defaultLast: ptr<u8>): void {
  wStr(b, prefix);
  wStr(b, " = vec");
  wI32(b, count);
  wStr(b, "<f32>(");
  let arg: usize = firstArg;
  for (let i: i32 = 0; i < count; i++) {
    if (i > 0) wStr(b, ", ");
    wStr(b, "f32(");
    if (arg != 0) {
      emitWExpr(b, ctxPtr, arg);
      arg = (arg as AstNode).next;
    } else {
      wStr(b, defaultLast if i == count - 1 else "0.0");
    }
    wByte(b, 41);
  }
  wByte(b, 41);
}

function emitWGfxTexSample(b: usize, ctxPtr: usize, firstArg: usize, suffix: ptr<u8>): void {
  let a0: usize = firstArg;
  let a1: usize = (a0 as AstNode).next if a0 != 0 else 0;
  wStr(b, "(textureSample(_ms_tex, _ms_samp, vec2<f32>(f32(");
  if (a0 != 0) emitWExpr(b, ctxPtr, a0);
  else wStr(b, "0.0");
  wStr(b, "), f32(");
  if (a1 != 0) emitWExpr(b, ctxPtr, a1);
  else wStr(b, "0.0");
  wStr(b, "))))");
  wStr(b, suffix);
}

function emitWExpr(b: usize, ctxPtr: usize, nodePtr: usize): void {
  if (nodePtr == 0) return;
  let n: AstNode = nodePtr as AstNode;
  if (n.kind == NK_INT) {
    wI32(b, n.intVal);
    if (n.resolvedType == TY_U32 || n.resolvedType == TY_USIZE || n.resolvedType == TY_U8) {
      wByte(b, 117); // 'u'
    }
    return;
  }
  if (n.kind == NK_FLOAT) {
    wF32(b, n.floatVal);
    return;
  }
  if (n.kind == NK_BOOL) {
    wStr(b, "true" if n.intVal != 0 else "false");
    return;
  }
  if (n.kind == NK_IDENT) {
    wBytes(b, n.namePtr, n.nameLen);
    return;
  }
  if (n.kind == NK_UNARY) {
    wByte(b, 40);
    if (n.op == TK_MINUS) wByte(b, 45);
    else if (n.op == TK_BANG) wByte(b, 33);
    else if (n.op == TK_TILDE) wByte(b, 126);
    emitWExpr(b, ctxPtr, n.left);
    wByte(b, 41);
    return;
  }
  if (n.kind == NK_BINARY) {
    wByte(b, 40);
    emitWExpr(b, ctxPtr, n.left);
    if (n.op == TK_PLUS) wStr(b, " + ");
    else if (n.op == TK_MINUS) wStr(b, " - ");
    else if (n.op == TK_STAR) wStr(b, " * ");
    else if (n.op == TK_SLASH) wStr(b, " / ");
    else if (n.op == TK_PERCENT) wStr(b, " % ");
    else if (n.op == TK_EQEQ) wStr(b, " == ");
    else if (n.op == TK_NEQ) wStr(b, " != ");
    else if (n.op == TK_LT) wStr(b, " < ");
    else if (n.op == TK_LTE) wStr(b, " <= ");
    else if (n.op == TK_GT) wStr(b, " > ");
    else if (n.op == TK_GTE) wStr(b, " >= ");
    else if (n.op == TK_ANDAND) wStr(b, " && ");
    else if (n.op == TK_OROR) wStr(b, " || ");
    else if (n.op == TK_AMP) wStr(b, " & ");
    else if (n.op == TK_PIPE) wStr(b, " | ");
    else if (n.op == TK_CARET) wStr(b, " ^ ");
    else if (n.op == TK_SHL) wStr(b, " << ");
    else if (n.op == TK_SHR) wStr(b, " >> ");
    else wStr(b, " + ");
    emitWExpr(b, ctxPtr, n.right);
    wByte(b, 41);
    return;
  }
  if (n.kind == NK_ASSIGN) {
    emitWExpr(b, ctxPtr, n.left);
    wStr(b, " = ");
    emitWExpr(b, ctxPtr, n.right);
    return;
  }
  if (n.kind == NK_CALL) {
    if (wgslIsGfxShader && n.left != 0) {
      let cal: AstNode = n.left as AstNode;
      if (cal.kind == NK_IDENT && cal.namePtr != 0) {
        let np: usize = cal.namePtr;
        let nl: i32 = cal.nameLen;
        if (nl == 12) {
          if (sliceEq(np, nl, "gfx_in_pos_x" as usize, 12)) { wStr(b, "_in.pos.x"); return; }
          if (sliceEq(np, nl, "gfx_in_pos_y" as usize, 12)) { wStr(b, "_in.pos.y"); return; }
          if (sliceEq(np, nl, "gfx_in_pos_z" as usize, 12)) { wStr(b, "_in.pos.z"); return; }
          if (sliceEq(np, nl, "gfx_sample_r" as usize, 12)) { emitWGfxTexSample(b, ctxPtr, n.firstChild, ".r"); return; }
          if (sliceEq(np, nl, "gfx_sample_g" as usize, 12)) { emitWGfxTexSample(b, ctxPtr, n.firstChild, ".g"); return; }
          if (sliceEq(np, nl, "gfx_sample_b" as usize, 12)) { emitWGfxTexSample(b, ctxPtr, n.firstChild, ".b"); return; }
          if (sliceEq(np, nl, "gfx_sample_a" as usize, 12)) { emitWGfxTexSample(b, ctxPtr, n.firstChild, ".a"); return; }
        } else if (nl == 15) {
          if (sliceEq(np, nl, "gfx_in_normal_x" as usize, 15)) { wStr(b, "_in_normal.x" if wgslGfxStage == 2 else "_in.normal.x"); return; }
          if (sliceEq(np, nl, "gfx_in_normal_y" as usize, 15)) { wStr(b, "_in_normal.y" if wgslGfxStage == 2 else "_in.normal.y"); return; }
          if (sliceEq(np, nl, "gfx_in_normal_z" as usize, 15)) { wStr(b, "_in_normal.z" if wgslGfxStage == 2 else "_in.normal.z"); return; }
        } else if (nl == 14) {
          if (sliceEq(np, nl, "gfx_in_color_r" as usize, 14)) { wStr(b, "_in_color.r" if wgslGfxStage == 2 else "_in.color.r"); return; }
          if (sliceEq(np, nl, "gfx_in_color_g" as usize, 14)) { wStr(b, "_in_color.g" if wgslGfxStage == 2 else "_in.color.g"); return; }
          if (sliceEq(np, nl, "gfx_in_color_b" as usize, 14)) { wStr(b, "_in_color.b" if wgslGfxStage == 2 else "_in.color.b"); return; }
          if (sliceEq(np, nl, "gfx_in_color_a" as usize, 14)) { wStr(b, "_in_color.a" if wgslGfxStage == 2 else "_in.color.a"); return; }
          if (sliceEq(np, nl, "gfx_out_normal" as usize, 14)) {
            emitWGfxOutVec(b, ctxPtr, "_out.normal", 3, n.firstChild, "0.0");
            return;
          }
        } else if (nl == 11) {
          if (sliceEq(np, nl, "gfx_in_uv_x" as usize, 11)) { wStr(b, "_in_uv.x" if wgslGfxStage == 2 else "_in.uv.x"); return; }
          if (sliceEq(np, nl, "gfx_in_uv_y" as usize, 11)) { wStr(b, "_in_uv.y" if wgslGfxStage == 2 else "_in.uv.y"); return; }
          if (sliceEq(np, nl, "gfx_ubo_f32" as usize, 11)) {
            wStr(b, "_ms_ubo[u32(");
            if (n.firstChild != 0) emitWExpr(b, ctxPtr, n.firstChild);
            else wByte(b, 48);
            wStr(b, ") >> 2u][u32(");
            if (n.firstChild != 0) emitWExpr(b, ctxPtr, n.firstChild);
            else wByte(b, 48);
            wStr(b, ") & 3u]");
            return;
          }
          if (sliceEq(np, nl, "gfx_out_pos" as usize, 11)) {
            emitWGfxOutVec(b, ctxPtr, "_out.pos", 4, n.firstChild, "1.0");
            return;
          }
        } else if (nl == 13) {
          if (sliceEq(np, nl, "gfx_out_color" as usize, 13)) {
            emitWGfxOutVec(b, ctxPtr, "_frag_out" if wgslGfxStage == 2 else "_out.color", 4, n.firstChild, "1.0");
            return;
          }
        } else if (nl == 10) {
          if (sliceEq(np, nl, "gfx_out_uv" as usize, 10)) {
            emitWGfxOutVec(b, ctxPtr, "_out.uv", 2, n.firstChild, "0.0");
            return;
          }
        }
      }
    }
    let ri: i32 = n.resolvedIdx;
    if (ri == -20) {
      wStr(b, "atomicLoad(&_ms_abuf[u32(");
      emitWExpr(b, ctxPtr, n.firstChild);
      wStr(b, ")])");
      return;
    }
    if (ri == -21) {
      let a0: usize = n.firstChild;
      let a1: usize = (a0 as AstNode).next if a0 != 0 else 0;
      wStr(b, "atomicStore(&_ms_abuf[u32(");
      emitWExpr(b, ctxPtr, a0);
      wStr(b, ")], i32(");
      emitWExpr(b, ctxPtr, a1);
      wStr(b, "))");
      return;
    }
    if (ri == -22) {
      let a0: usize = n.firstChild;
      let a1: usize = (a0 as AstNode).next if a0 != 0 else 0;
      let a2: usize = (a1 as AstNode).next if a1 != 0 else 0;
      wStr(b, "atomicCompareExchangeWeak(&_ms_abuf[u32(");
      emitWExpr(b, ctxPtr, a0);
      wStr(b, ")], i32(");
      emitWExpr(b, ctxPtr, a1);
      wStr(b, "), i32(");
      emitWExpr(b, ctxPtr, a2);
      wStr(b, ")).old_value");
      return;
    }
    if (ri == -23) {
      let a0: usize = n.firstChild;
      let a1: usize = (a0 as AstNode).next if a0 != 0 else 0;
      wStr(b, "atomicAdd(&_ms_abuf[u32(");
      emitWExpr(b, ctxPtr, a0);
      wStr(b, ")], i32(");
      emitWExpr(b, ctxPtr, a1);
      wStr(b, "))");
      return;
    }
    if (ri == -24) {
      wStr(b, "storageBarrier()");
      return;
    }
    if (ri == -30) {
      wStr(b, "i32(gid.x)" if wgslInComputeEntry else "i32(_ms_gid.x)");
      return;
    }
    if (ri == -31) {
      wStr(b, "i32(gid.y)" if wgslInComputeEntry else "i32(_ms_gid.y)");
      return;
    }
    if (ri == -32) {
      wStr(b, "i32(gid.z)" if wgslInComputeEntry else "i32(_ms_gid.z)");
      return;
    }
    if (ri == -33) {
      wStr(b, "i32(wid.x)" if wgslInComputeEntry else "i32(_ms_wid.x)");
      return;
    }
    if (ri == -90) {
      wStr(b, "i32(wid.y)" if wgslInComputeEntry else "i32(_ms_wid.y)");
      return;
    }
    if (ri == -91) {
      wStr(b, "i32(wid.z)" if wgslInComputeEntry else "i32(_ms_wid.z)");
      return;
    }
    if (ri == -34) {
      wStr(b, "i32(lid.x)" if wgslInComputeEntry else "i32(_ms_lid.x)");
      return;
    }
    if (ri == -92) {
      wStr(b, "i32(lid.y)" if wgslInComputeEntry else "i32(_ms_lid.y)");
      return;
    }
    if (ri == -93) {
      wStr(b, "i32(lid.z)" if wgslInComputeEntry else "i32(_ms_lid.z)");
      return;
    }
    if (ri == -94) {
      wStr(b, "32");
      return;
    }
    if (ri == -95) {
      let a0: usize = n.firstChild;
      let a1: usize = (a0 as AstNode).next if a0 != 0 else 0;
      let a2: usize = (a1 as AstNode).next if a1 != 0 else 0;
      wStr(b, "fma(f32(");
      emitWExpr(b, ctxPtr, a0);
      wStr(b, "), f32(");
      emitWExpr(b, ctxPtr, a1);
      wStr(b, "), f32(");
      emitWExpr(b, ctxPtr, a2);
      wStr(b, "))");
      return;
    }
    if (ri == -35) {
      wStr(b, "i32(sgid)" if wgslInComputeEntry else "i32(_ms_sgid)");
      return;
    }
    if (ri == -36) {
      wStr(b, "workgroupBarrier()");
      return;
    }
    if (ri == -37) {
      wStr(b, "subgroupAdd(f32(");
      emitWExpr(b, ctxPtr, n.firstChild);
      wStr(b, "))");
      return;
    }
    if (ri == -38) {
      let a0: usize = n.firstChild;
      let a1: usize = (a0 as AstNode).next if a0 != 0 else 0;
      wStr(b, "subgroupShuffle(f32(");
      emitWExpr(b, ctxPtr, a0);
      wStr(b, "), u32(");
      emitWExpr(b, ctxPtr, a1);
      wStr(b, "))");
      return;
    }
    if (ri == -53) {
      let a0: usize = n.firstChild;
      if (a0 == 0) {
        wStr(b, "i32(subgroupBallot(false).x)");
        return;
      }
      wStr(b, "i32(subgroupBallot(");
      if ((a0 as AstNode).resolvedType == TY_BOOL) {
        emitWExpr(b, ctxPtr, a0);
      } else {
        wByte(b, 40);
        emitWExpr(b, ctxPtr, a0);
        wStr(b, " != 0)");
      }
      wStr(b, ").x)");
      return;
    }
    if (ri == -39) {
      wStr(b, "_ms_wg[u32(");
      if (n.firstChild != 0) emitWExpr(b, ctxPtr, n.firstChild);
      else wByte(b, 48);
      wStr(b, ")]");
      return;
    }
    if (ri == -40) {
      let a0: usize = n.firstChild;
      let a1: usize = (a0 as AstNode).next if a0 != 0 else 0;
      wStr(b, "_ms_wg[u32(");
      if (a0 != 0) emitWExpr(b, ctxPtr, a0);
      else wByte(b, 48);
      wStr(b, ")] = f32(");
      if (a1 != 0) emitWExpr(b, ctxPtr, a1);
      else wStr(b, "0.0");
      wByte(b, 41);
      return;
    }
    emitWExpr(b, ctxPtr, n.left);
    wByte(b, 40);
    let a: usize = n.firstChild;
    let first: bool = true;
    while (a != 0) {
      if (!first) wStr(b, ", ");
      emitWExpr(b, ctxPtr, a);
      first = false;
      a = (a as AstNode).next;
    }
    wByte(b, 41);
    return;
  }
  if (n.kind == NK_MEMBER) {
    emitWExpr(b, ctxPtr, n.left);
    wByte(b, 46);
    wBytes(b, n.namePtr, n.nameLen);
    return;
  }
  if (n.kind == NK_INDEX) {
    emitWExpr(b, ctxPtr, n.left);
    wByte(b, 91);
    emitWExpr(b, ctxPtr, n.right);
    wByte(b, 93);
    return;
  }
  if (n.kind == NK_CAST) {
    emitWType(b, ctxPtr, n.resolvedType);
    wByte(b, 40);
    emitWExpr(b, ctxPtr, n.left);
    wByte(b, 41);
    return;
  }
  if (n.kind == NK_TERNARY) {
    wStr(b, "select(");
    emitWExpr(b, ctxPtr, n.extra);
    wStr(b, ", ");
    emitWExpr(b, ctxPtr, n.right);
    wStr(b, ", ");
    emitWExpr(b, ctxPtr, n.left);
    wByte(b, 41);
    return;
  }
  if (n.kind == NK_RECORD_LIT) {
    emitWType(b, ctxPtr, n.resolvedType);
    wByte(b, 40);
    let f: usize = n.firstChild;
    let first: bool = true;
    while (f != 0) {
      if (!first) wStr(b, ", ");
      emitWExpr(b, ctxPtr, (f as AstNode).right);
      first = false;
      f = (f as AstNode).next;
    }
    wByte(b, 41);
    return;
  }
  if (n.kind == NK_ARRAY_LIT) {
    let firstElem: usize = n.firstChild;
    let elemTy: i32 = (firstElem as AstNode).resolvedType if firstElem != 0 else TY_I32;
    wStr(b, "array<");
    emitWType(b, ctxPtr, elemTy);
    wStr(b, ", ");
    wI32(b, n.intVal if n.intVal > 0 else 1);
    wStr(b, ">(");
    let el: usize = firstElem;
    let first: bool = true;
    while (el != 0) {
      if (!first) wStr(b, ", ");
      emitWExpr(b, ctxPtr, el);
      first = false;
      el = (el as AstNode).next;
    }
    wByte(b, 41);
    return;
  }
}

function emitWStmt(b: usize, ctxPtr: usize, nodePtr: usize, ind: i32): void {
  if (nodePtr == 0) return;
  let n: AstNode = nodePtr as AstNode;
  if (n.kind == NK_BLOCK) {
    wIndent(b, ind);
    wStr(b, "{\n");
    if (ind == 0) {
      if (wgslGfxStage == 1) {
        wStr(b, "  var _out: _MsVertOut;\n");
      } else if (wgslGfxStage == 2) {
        wStr(b, "  var _frag_out: vec4<f32>;\n");
      } else if (wgslInComputeEntry && wgslNeedPrivInit) {
        wStr(b, "  _ms_gid = gid;\n  _ms_wid = wid;\n  _ms_lid = lid;\n");
        if (wgslNeedPrivSgid) wStr(b, "  _ms_sgid = sgid;\n");
      }
    }
    let c: usize = n.firstChild;
    let lastKind: i32 = 0;
    while (c != 0) {
      lastKind = (c as AstNode).kind;
      emitWStmt(b, ctxPtr, c, ind + 1);
      c = (c as AstNode).next;
    }
    if (ind == 0 && wgslGfxStage != 0 && lastKind != NK_RETURN) {
      wStr(b, "  return _out;\n" if wgslGfxStage == 1 else "  return _frag_out;\n");
    }
    wIndent(b, ind);
    wStr(b, "}\n");
    return;
  }
  if (n.kind == NK_LET) {
    if (n.op == 64) return;
    wIndent(b, ind);
    wStr(b, "var ");
    wBytes(b, n.namePtr, n.nameLen);
    wStr(b, ": ");
    emitWType(b, ctxPtr, n.resolvedType);
    if (n.right != 0) {
      wStr(b, " = ");
      emitWExpr(b, ctxPtr, n.right);
    }
    wStr(b, ";\n");
    return;
  }
  if (n.kind == NK_RETURN) {
    wIndent(b, ind);
    if (wgslGfxStage == 1 && n.left == 0) {
      wStr(b, "return _out;\n");
      return;
    }
    if (wgslGfxStage == 2 && n.left == 0) {
      wStr(b, "return _frag_out;\n");
      return;
    }
    wStr(b, "return");
    if (n.left != 0) {
      wByte(b, 32);
      emitWExpr(b, ctxPtr, n.left);
    }
    wStr(b, ";\n");
    return;
  }
  if (n.kind == NK_IF) {
    wIndent(b, ind);
    wStr(b, "if (");
    emitWExpr(b, ctxPtr, n.left);
    wStr(b, ") {\n");
    let tc: usize = n.right;
    if (tc != 0 && (tc as AstNode).kind == NK_BLOCK) {
      let inner: usize = (tc as AstNode).firstChild;
      while (inner != 0) {
        emitWStmt(b, ctxPtr, inner, ind + 1);
        inner = (inner as AstNode).next;
      }
    } else if (tc != 0) {
      emitWStmt(b, ctxPtr, tc, ind + 1);
    }
    wIndent(b, ind);
    wByte(b, 125);
    if (n.extra != 0) {
      wStr(b, " else {\n");
      let ec: usize = n.extra;
      if ((ec as AstNode).kind == NK_BLOCK) {
        let innerE: usize = (ec as AstNode).firstChild;
        while (innerE != 0) {
          emitWStmt(b, ctxPtr, innerE, ind + 1);
          innerE = (innerE as AstNode).next;
        }
      } else {
        emitWStmt(b, ctxPtr, ec, ind + 1);
      }
      wIndent(b, ind);
      wByte(b, 125);
    }
    wByte(b, 10);
    return;
  }
  if (n.kind == NK_WHILE) {
    wIndent(b, ind);
    wStr(b, "while (");
    emitWExpr(b, ctxPtr, n.left);
    wStr(b, ") {\n");
    if (n.right != 0 && (n.right as AstNode).kind == NK_BLOCK) {
      let inner: usize = (n.right as AstNode).firstChild;
      while (inner != 0) {
        emitWStmt(b, ctxPtr, inner, ind + 1);
        inner = (inner as AstNode).next;
      }
    } else if (n.right != 0) {
      emitWStmt(b, ctxPtr, n.right, ind + 1);
    }
    wIndent(b, ind);
    wStr(b, "}\n");
    return;
  }
  if (n.kind == NK_FOR) {
    wIndent(b, ind);
    wStr(b, "for (");
    if (n.extra != 0) {
      let ini: AstNode = n.extra as AstNode;
      if (ini.kind == NK_LET) {
        wStr(b, "var ");
        wBytes(b, ini.namePtr, ini.nameLen);
        wStr(b, ": ");
        emitWType(b, ctxPtr, ini.resolvedType);
        if (ini.right != 0) {
          wStr(b, " = ");
          emitWExpr(b, ctxPtr, ini.right);
        }
      } else if (ini.kind == NK_EXPR_STMT) {
        emitWExpr(b, ctxPtr, ini.left);
      } else {
        emitWExpr(b, ctxPtr, n.extra);
      }
    }
    wStr(b, "; ");
    if (n.left != 0) emitWExpr(b, ctxPtr, n.left);
    wStr(b, "; ");
    if (n.right != 0) emitWExpr(b, ctxPtr, n.right);
    wStr(b, ") {\n");
    if (n.firstChild != 0 && (n.firstChild as AstNode).kind == NK_BLOCK) {
      let inner: usize = (n.firstChild as AstNode).firstChild;
      while (inner != 0) {
        emitWStmt(b, ctxPtr, inner, ind + 1);
        inner = (inner as AstNode).next;
      }
    } else if (n.firstChild != 0) {
      emitWStmt(b, ctxPtr, n.firstChild, ind + 1);
    }
    wIndent(b, ind);
    wStr(b, "}\n");
    return;
  }
  if (n.kind == NK_BREAK) {
    wIndent(b, ind);
    wStr(b, "break;\n");
    return;
  }
  if (n.kind == NK_CONTINUE) {
    wIndent(b, ind);
    wStr(b, "continue;\n");
    return;
  }
  if (n.kind == NK_EXPR_STMT) {
    wIndent(b, ind);
    emitWExpr(b, ctxPtr, n.left);
    wStr(b, ";\n");
    return;
  }
}

function emitWBlockArgs(b: usize, ctxPtr: usize, argPtr: usize, lblPtr: usize, ind: i32): void {
  if (lblPtr == 0) return;
  let lbl: AstNode = lblPtr as AstNode;
  let p: usize = lbl.firstChild;
  let a: usize = argPtr;
  while (p != 0 && a != 0) {
    let pn: AstNode = p as AstNode;
    wIndent(b, ind);
    wBytes(b, pn.namePtr, pn.nameLen);
    wStr(b, " = ");
    emitWExpr(b, ctxPtr, a);
    wStr(b, ";\n");
    p = pn.next;
    a = (a as AstNode).next;
  }
}

function emitWCfgBody(b: usize, ctxPtr: usize, bodyPtr: usize): void {
  wStr(b, "{\n");
  let blk: AstNode = bodyPtr as AstNode;
  // Pre-declare all block params and CFG locals at function scope
  let s: usize = blk.firstChild;
  while (s != 0) {
    let sn: AstNode = s as AstNode;
    if (sn.kind == NK_LABEL) {
      let p: usize = sn.firstChild;
      while (p != 0) {
        let pn: AstNode = p as AstNode;
        wStr(b, "  var ");
        wBytes(b, pn.namePtr, pn.nameLen);
        wStr(b, ": ");
        emitWType(b, ctxPtr, pn.resolvedType);
        wStr(b, ";\n");
        p = pn.next;
      }
    } else if (sn.kind == NK_LET) {
      if (sn.op != 64) {
        wStr(b, "  var ");
        wBytes(b, sn.namePtr, sn.nameLen);
        wStr(b, ": ");
        emitWType(b, ctxPtr, sn.resolvedType);
        wStr(b, ";\n");
      }
    }
    s = sn.next;
  }
  wStr(b, "  var _pc: i32 = 0;\n");
  wStr(b, "  loop {\n");
  wStr(b, "    switch (_pc) {\n");

  let openCase: bool = false;
  s = blk.firstChild;
  while (s != 0) {
    let sn: AstNode = s as AstNode;
    if (sn.kind == NK_LABEL) {
      if (openCase) wStr(b, "      }\n");
      wStr(b, "      case ");
      wI32(b, sn.resolvedIdx);
      wStr(b, ": {\n");
      openCase = true;
    } else if (sn.kind == NK_LET) {
      if (sn.op != 64 && sn.right != 0) {
        wStr(b, "        ");
        wBytes(b, sn.namePtr, sn.nameLen);
        wStr(b, " = ");
        emitWExpr(b, ctxPtr, sn.right);
        wStr(b, ";\n");
      }
    } else if (sn.kind == NK_JUMP) {
      if (sn.left != 0) {
        wStr(b, "        if (");
        emitWExpr(b, ctxPtr, sn.left);
        wStr(b, ") {\n");
        emitWBlockArgs(b, ctxPtr, sn.firstChild, sn.extra, 5);
        wStr(b, "          _pc = ");
        wI32(b, (sn.extra as AstNode).resolvedIdx if sn.extra != 0 else 0);
        wStr(b, ";\n          continue;\n        } else {\n");
        if (sn.right != 0 && sn.typeNode != 0) {
          emitWBlockArgs(b, ctxPtr, (sn.right as AstNode).firstChild, sn.typeNode, 5);
        }
        wStr(b, "          _pc = ");
        wI32(b, (sn.typeNode as AstNode).resolvedIdx if sn.typeNode != 0 else 0);
        wStr(b, ";\n          continue;\n        }\n");
      } else {
        emitWBlockArgs(b, ctxPtr, sn.firstChild, sn.extra, 4);
        wStr(b, "        _pc = ");
        wI32(b, (sn.extra as AstNode).resolvedIdx if sn.extra != 0 else 0);
        wStr(b, ";\n        continue;\n");
      }
    } else {
      emitWStmt(b, ctxPtr, s, 4);
    }
    s = sn.next;
  }
  if (openCase) wStr(b, "      }\n");
  wStr(b, "      default: { break; }\n");
  wStr(b, "    }\n");
  wStr(b, "    break;\n");
  wStr(b, "  }\n");
  wStr(b, "}\n");
}

let wgslWgSizeY: i32 = 1;
let wgslWgSizeZ: i32 = 1;

function emitComputeSig(b: usize, wgSize: i32, namePtr: usize, nameLen: i32, fullBuiltins: bool, needSgid: bool): void {
  wStr(b, "@compute @workgroup_size(");
  wI32(b, wgSize);
  if (wgslWgSizeY > 1 || wgslWgSizeZ > 1) {
    wStr(b, ", ");
    wI32(b, wgslWgSizeY);
    wStr(b, ", ");
    wI32(b, wgslWgSizeZ);
  }
  wStr(b, ")\nfn ");
  wBytes(b, namePtr, nameLen);
  wStr(b, "(@builtin(global_invocation_id) gid: vec3<u32>");
  if (fullBuiltins) {
    wStr(b, ", @builtin(workgroup_id) wid: vec3<u32>, @builtin(local_invocation_id) lid: vec3<u32>");
  }
  if (needSgid) {
    wStr(b, ", @builtin(subgroup_invocation_id) sgid: u32");
  }
  wStr(b, ") ");
}

export function main(): i32 {
  arenaInit(32);
  let argc: i32 = host_arg_count();
  if (argc < 1) return 1;

  let inPath: usize = alloc(512);
  let inLen: i32 = host_arg_get(0, inPath, 512);
  if (inLen <= 0) return 1;

  let outPath: usize = alloc(512);
  store<u8>(outPath, 111); store<u8>(outPath + 1, 117); store<u8>(outPath + 2, 116);
  store<u8>(outPath + 3, 46); store<u8>(outPath + 4, 119); store<u8>(outPath + 5, 103);
  store<u8>(outPath + 6, 115); store<u8>(outPath + 7, 108);
  let outLen: i32 = 8;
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
  let vertexFn: usize = findVertexFn(progPtr);
  let fragmentFn: usize = findFragmentFn(progPtr);
  let isGfxShader: bool = vertexFn != 0 || fragmentFn != 0;
  let kernelFn: usize = 0 if isGfxShader else findKernelFn(progPtr);
  let hasKernelAnnot: bool = kernelFn != 0 && isKernelFn(kernelFn);
  let kernelWgSize: i32 = getKernelWorkgroupSize(kernelFn) if kernelFn != 0 else 64;
  wgslWgSizeY = getKernelWorkgroupSizeY(kernelFn) if kernelFn != 0 else 1;
  wgslWgSizeZ = getKernelWorkgroupSizeZ(kernelFn) if kernelFn != 0 else 1;
  let kernelSharedFloats: i32 = getKernelSharedFloats(kernelFn) if kernelFn != 0 else 256;
  macroExpandProgram(progPtr);
  let ctxPtr: usize = checkProgram(progPtr);
  let memErrs: i32 = verifyOwnershipProgramMode(progPtr, strictMem || safeMem, safeMem, 0);
  if ((strictMem || safeMem) && memErrs > 0) return 2;
  if (safeMem) {
    insertSafeBoundsChecksProgram(progPtr);
  }
  constFoldProgram(progPtr);

  let gpuFlags: i32 = 0 if isGfxShader else scanWgslGpuFlags(progPtr);
  let gfxFlags: i32 = scanWgslGfxFlags(progPtr) if isGfxShader else 0;
  let usesNormal: bool = (gfxFlags & 1) != 0;
  let usesUv: bool = (gfxFlags & 2) != 0;
  let usesTexSample: bool = (gfxFlags & 4) != 0;
  let needSubgroups: bool = (gpuFlags & 2) != 0;
  let needAtomics: bool = (gpuFlags & 1) != 0;
  let needSgid: bool = (gpuFlags & 8) != 0;
  let usesWorkgroup: bool = (gpuFlags & 32) != 0;

  let helperNeedsPriv: bool = false;
  if (!isGfxShader) {
    let scanCur: usize = (progPtr as AstNode).firstChild;
    while (scanCur != 0) {
      let sd: AstNode = scanCur as AstNode;
      if (sd.kind == NK_FN && (sd.op & 2) == 0) {
        if (scanCur != kernelFn || sd.resolvedType != TY_VOID) {
          if ((scanWgslGpuFlags(scanCur) & 12) != 0) {
            helperNeedsPriv = true;
          }
        }
      }
      scanCur = sd.next;
    }
  }
  wgslNeedPrivInit = helperNeedsPriv;
  wgslNeedPrivSgid = needSgid;
  wgslIsGfxShader = isGfxShader;
  wgslGfxStage = 0;

  let b: usize = newWBuf(16384);
  wStr(b, "// Generated by ModelScript backends/wgsl/wgsl.ms\n");
  if (scanWgslUsesF16(progPtr)) {
    wStr(b, "enable f16;\n");
  }
  if (isGfxShader) {
    wStr(b, "@group(0) @binding(0) var<uniform> _ms_ubo: array<vec4<f32>, 16>;\n");
    if (usesTexSample) {
      wStr(b, "@group(0) @binding(1) var _ms_tex: texture_2d<f32>;\n");
      wStr(b, "@group(0) @binding(2) var _ms_samp: sampler;\n");
    }
    wStr(b, "struct _MsVertIn {\n  @location(0) pos: vec3<f32>,\n  @location(1) color: vec4<f32>,\n");
    if (usesNormal) wStr(b, "  @location(2) normal: vec3<f32>,\n");
    if (usesUv) wStr(b, "  @location(3) uv: vec2<f32>,\n");
    wStr(b, "};\n");
    wStr(b, "struct _MsVertOut {\n  @builtin(position) pos: vec4<f32>,\n  @location(0) color: vec4<f32>,\n");
    if (usesNormal) wStr(b, "  @location(1) normal: vec3<f32>,\n");
    if (usesUv) wStr(b, "  @location(2) uv: vec2<f32>,\n");
    wStr(b, "};\n");
  } else {
    if (needSubgroups) {
      wStr(b, "enable subgroups;\n");
    }
    wStr(b, "@group(0) @binding(0) var<storage, read_write> _ms_buf: array<f32>;\n");
    let nextBinding: i32 = 1;
    if (needAtomics) {
      wStr(b, "@group(0) @binding(1) var<storage, read_write> _ms_abuf: array<atomic<i32>>;\n");
      nextBinding = 2;
    }
    if (hasKernelAnnot && kernelFn != 0) {
      let kp: usize = (kernelFn as AstNode).firstChild;
      while (kp != 0) {
        let kpn: AstNode = kp as AstNode;
        if (isPtrType(kpn.resolvedType)) {
          wStr(b, "@group(0) @binding(");
          wI32(b, nextBinding);
          wStr(b, ") var<storage, read_write> ");
          wBytes(b, kpn.namePtr, kpn.nameLen);
          wStr(b, ": array<");
          emitWType(b, ctxPtr, ptrElemType(kpn.resolvedType));
          wStr(b, ">;\n");
          nextBinding += 1;
        }
        kp = kpn.next;
      }
    }
    if (usesWorkgroup) {
      wStr(b, "var<workgroup> _ms_wg: array<f32, ");
      wI32(b, kernelSharedFloats);
      wStr(b, ">;\n");
    }
    if (kernelFn != 0) {
      emitWgslNamedSharedDecls(b, ctxPtr, (kernelFn as AstNode).right);
    }
    if (helperNeedsPriv) {
      wStr(b, "var<private> _ms_gid: vec3<u32>;\n");
      wStr(b, "var<private> _ms_wid: vec3<u32>;\n");
      wStr(b, "var<private> _ms_lid: vec3<u32>;\n");
      if (needSgid) {
        wStr(b, "var<private> _ms_sgid: u32;\n");
      }
    }
  }
  wByte(b, 10);

  let cur: usize = (progPtr as AstNode).firstChild;
  let hasMain: bool = false;
  let mainRetTy: i32 = TY_VOID;
  let entryNamePtr: usize = 0;
  let entryNameLen: i32 = 0;

  while (cur != 0) {
    let d: AstNode = cur as AstNode;
    if (d.kind == NK_STRUCT) {
      wStr(b, "struct ");
      wBytes(b, d.namePtr, d.nameLen);
      wStr(b, " {\n");
      let f: usize = d.firstChild;
      while (f != 0) {
        let fnNode: AstNode = f as AstNode;
        wStr(b, "  ");
        wBytes(b, fnNode.namePtr, fnNode.nameLen);
        wStr(b, ": ");
        emitWType(b, ctxPtr, fnNode.resolvedType);
        wStr(b, ",\n");
        f = fnNode.next;
      }
      wStr(b, "};\n\n");
    } else if (d.kind == NK_GLOBAL_LET) {
      wStr(b, "const ");
      wBytes(b, d.namePtr, d.nameLen);
      wStr(b, ": ");
      emitWType(b, ctxPtr, d.resolvedType);
      if (d.right != 0) {
        wStr(b, " = ");
        emitWExpr(b, ctxPtr, d.right);
      }
      wStr(b, ";\n");
    } else if (d.kind == NK_FN && (d.op & 2) == 0) {
      let isEntry: bool = !isGfxShader && cur == kernelFn;
      wgslInComputeEntry = false;
      wgslGfxStage = 0;
      if (isGfxShader && cur == vertexFn) {
        wgslGfxStage = 1;
        wStr(b, "@vertex\nfn vs_main(_in: _MsVertIn) -> _MsVertOut ");
      } else if (isGfxShader && cur == fragmentFn) {
        wgslGfxStage = 2;
        wStr(b, "@fragment\nfn fs_main(@location(0) _in_color: vec4<f32>");
        if (usesNormal) wStr(b, ", @location(1) _in_normal: vec3<f32>");
        if (usesUv) wStr(b, ", @location(2) _in_uv: vec2<f32>");
        wStr(b, ") -> @location(0) vec4<f32> ");
      } else if (isEntry) {
        hasMain = true;
        mainRetTy = d.resolvedType;
        entryNamePtr = d.namePtr;
        entryNameLen = d.nameLen;
        if (d.resolvedType == TY_VOID) {
          wgslInComputeEntry = true;
          emitComputeSig(b, kernelWgSize, d.namePtr, d.nameLen, hasKernelAnnot || (gpuFlags & 16) != 0, needSgid);
        } else {
          wStr(b, "fn _ms_main(");
          let p: usize = d.firstChild;
          let first: bool = true;
          while (p != 0) {
            let pn: AstNode = p as AstNode;
            if (!(hasKernelAnnot && isPtrType(pn.resolvedType))) {
              if (!first) wStr(b, ", ");
              wBytes(b, pn.namePtr, pn.nameLen);
              wStr(b, ": ");
              emitWType(b, ctxPtr, pn.resolvedType);
              first = false;
            }
            p = pn.next;
          }
          wStr(b, ") -> ");
          emitWType(b, ctxPtr, d.resolvedType);
          wByte(b, 32);
        }
      } else {
        wStr(b, "fn ");
        wBytes(b, d.namePtr, d.nameLen);
        wByte(b, 40);
        let p: usize = d.firstChild;
        let first: bool = true;
        while (p != 0) {
          let pn: AstNode = p as AstNode;
          if (!first) wStr(b, ", ");
          wBytes(b, pn.namePtr, pn.nameLen);
          wStr(b, ": ");
          emitWType(b, ctxPtr, pn.resolvedType);
          first = false;
          p = pn.next;
        }
        wByte(b, 41);
        if (d.resolvedType != TY_VOID) {
          wStr(b, " -> ");
          emitWType(b, ctxPtr, d.resolvedType);
        }
        wByte(b, 32);
      }
      if (d.extLen > 0) {
        emitWCfgBody(b, ctxPtr, d.right);
      } else {
        emitWStmt(b, ctxPtr, d.right, 0);
      }
      wgslInComputeEntry = false;
      wgslGfxStage = 0;
      wByte(b, 10);
    }
    cur = d.next;
  }

  if (!isGfxShader && hasMain && mainRetTy != TY_VOID) {
    emitComputeSig(b, kernelWgSize, entryNamePtr, entryNameLen, hasKernelAnnot || (gpuFlags & 16) != 0, needSgid);
    wStr(b, "{\n");
    if (helperNeedsPriv) {
      wStr(b, "  _ms_gid = gid;\n  _ms_wid = wid;\n  _ms_lid = lid;\n");
      if (needSgid) wStr(b, "  _ms_sgid = sgid;\n");
    }
    wStr(b, "  _ms_buf[gid.x] = f32(_ms_main());\n");
    wStr(b, "}\n");
  }

  let outBuf: Buf = b as Buf;
  host_write_file(outPath, outLen, outBuf.data, outBuf.len);
  return 0;
}
