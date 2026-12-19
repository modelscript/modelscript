// SPDX-License-Identifier: AGPL-3.0-or-later
// WASM-specific binary encoding helpers (LEB128 varints, names, sections) built on `std/text/byte-buffer.ByteBuffer`.
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { AstNode, NodeKind } from "../ir/ast";
import {
  BUILTIN_ATOMIC_STORE,
  isPtrType,
  isStructId,
  ptrElemType,
  StructInfo,
  TY_BOOL,
  TY_F32,
  TY_F64,
  TY_I16,
  TY_I32,
  TY_I64,
  TY_I8,
  TY_NEVER,
  TY_STRUCT_BASE,
  TY_U16,
  TY_U32,
  TY_U64,
  TY_U8,
  TY_USIZE,
  TY_V128,
  TY_F32X4,
  TY_F64X2,
  TY_I32X4,
  TY_VOID,
  unwrapNullable,
} from "../ir/types";

export class EmitState {
  out: ByteBuffer;
  blockDepth: i32;
  loopContinueDepth: i32;
  loopBreakDepth: i32;
  scratchLocal: i32;
  bumpGlobalIdx: i32;
  allocFnIdx: i32;
  scratchAllocFnIdx: i32;
  spGlobalIdx: i32;
  spLimitGlobalIdx: i32;
  stackLimit: i32;
  stackAllocLimit: i32;
  stackAlign: i32;
  savedSpLocal: i32;
  stackSzLocal: i32;
  stackAllocHelperIdx: i32;
  retValueSize: i32;
  retType: i32;
  pcLocal: i32;
  cfgDispatchDepth: i32;
  symPtrAddr: i32;
  symCount: i32;
  propPtrAddr: i32;
  propCount: i32;
  impCount: i32;
  threadShift: i32;
  spawnFnIdx: i32;
  tidFnIdx: i32;
  typeCall1Idx: i32;
  typeCallRangeIdx: i32;
  needsSpSave: i32;
  hasExplicitRmwLocals: i32;
  rmwPtrLocal: i32;
  rmw32BaseLocal: i32;
  rmw64BaseLocal: i32;
  firstStruct: usize;
  gcNative: i32;
  vtabDataAddrs: usize;
  totalFns: i32;
  retMultiVal: i32;
  multiValFlags: usize;
  mvTmp0: i32;
  mvTmp1: i32;
  sroaCount: i32;
  sroaMaxLoc: i32;
  sroaLoc0: usize;
  sroaLoc1: usize;
  sroaOff0: usize;
  sroaOff1: usize;
  sroaTy0: usize;
  sroaTy1: usize;
  lineMapBuf: ByteBuffer?;
  lastLine: i32;
  lastCol: i32;
  lineMapCount: i32;

  lookupSroaFieldLocal(origIdx: i32, fieldOff: i32): i32 {
    if (this.sroaCount == 0 || origIdx < 0 || origIdx >= this.sroaMaxLoc) return -1;
    let l0 = (this.sroaLoc0 as i32*)[origIdx];
    if (l0 < 0) return -1;
    if ((this.sroaOff0 as i32*)[origIdx] == fieldOff) return l0;
    let l1 = (this.sroaLoc1 as i32*)[origIdx];
    if (l1 >= 0 && (this.sroaOff1 as i32*)[origIdx] == fieldOff) return l1;
    return -1;
  }

  localGet(idx: i32): void { this.out.writeByte(0x20); emitU32(this.out, idx); }
  localSet(idx: i32): void { this.out.writeByte(0x21); emitU32(this.out, idx); }
  localTee(idx: i32): void { this.out.writeByte(0x22); emitU32(this.out, idx); }
  globalGet(idx: i32): void { this.out.writeByte(0x23); emitU32(this.out, idx); }
  globalSet(idx: i32): void { this.out.writeByte(0x24); emitU32(this.out, idx); }
  i32Const(val: i32): void { this.out.writeByte(0x41); emitI32(this.out, val); }
  i32Eqz(): void { this.out.writeByte(0x45); }
  i32Add(): void { this.out.writeByte(0x6a); }
  drop(): void { this.out.writeByte(0x1a); }
  ret(): void { this.out.writeByte(0x0f); }
  returnCall(fnIdx: i32): void { this.out.writeByte(0x12); emitU32(this.out, fnIdx); }
  returnCallIndirect(typeIdx: i32, tableIdx: i32): void {
    this.out.writeByte(0x13);
    emitU32(this.out, typeIdx);
    emitU32(this.out, tableIdx);
  }
  br(depth: i32): void { this.out.writeByte(0x0c); emitU32(this.out, depth); }
  brIf(depth: i32): void { this.out.writeByte(0x0d); emitU32(this.out, depth); }
  blockVoid(): void { this.out.writeByte(0x02); this.out.writeByte(0x40); this.blockDepth += 1; }
  loopVoid(): void { this.out.writeByte(0x03); this.out.writeByte(0x40); this.blockDepth += 1; }
  ifVoid(): void { this.out.writeByte(0x04); this.out.writeByte(0x40); this.blockDepth += 1; }
  elseOp(): void { this.out.writeByte(0x05); }
  endBlock(): void { this.out.writeByte(0x0b); this.blockDepth -= 1; }
  memCopy(): void { this.out.writeByte(0xfc); emitU32(this.out, 10); this.out.writeByte(0x00); this.out.writeByte(0x00); }
  memFill(): void { this.out.writeByte(0xfc); emitU32(this.out, 11); this.out.writeByte(0x00); }
  emitLoad(ty: i32, align: i32, off: i32): void {
    if (ty == TY_V128 || ty == TY_F32X4 || ty == TY_F64X2 || ty == TY_I32X4) {
      let a = 0 if (align < 0 || align > 4) else align;
      this.out.writeByte(0xfd);
      emitU32(this.out, 0x00); // v128.load
      emitU32(this.out, a);
      emitU32(this.out, off);
      return;
    }
    let op = 0x28;
    let nat = 2;
    switch (ty) {
      case TY_I8: { op = 0x2c; nat = 0; break; }
      case TY_U8: { op = 0x2d; nat = 0; break; }
      case TY_I16: { op = 0x2e; nat = 1; break; }
      case TY_U16: { op = 0x2f; nat = 1; break; }
      case TY_F32: { op = 0x2a; nat = 2; break; }
      case TY_F64: { op = 0x2b; nat = 3; break; }
      case TY_I64:
      case TY_U64: { op = 0x29; nat = 3; break; }
    }
    let a = nat if (align < 0 || align > nat) else align;
    this.out.writeByte(op);
    emitU32(this.out, a);
    emitU32(this.out, off);
  }
  emitStore(ty: i32, align: i32, off: i32): void {
    if (ty == TY_V128 || ty == TY_F32X4 || ty == TY_F64X2 || ty == TY_I32X4) {
      let a = 0 if (align < 0 || align > 4) else align;
      this.out.writeByte(0xfd);
      emitU32(this.out, 0x0b); // v128.store
      emitU32(this.out, a);
      emitU32(this.out, off);
      return;
    }
    let op = 0x36;
    let nat = 2;
    switch (ty) {
      case TY_I8:
      case TY_U8: { op = 0x3a; nat = 0; break; }
      case TY_I16:
      case TY_U16: { op = 0x3b; nat = 1; break; }
      case TY_F32: { op = 0x38; nat = 2; break; }
      case TY_F64: { op = 0x39; nat = 3; break; }
      case TY_I64:
      case TY_U64: { op = 0x37; nat = 3; break; }
    }
    let a = nat if (align < 0 || align > nat) else align;
    this.out.writeByte(op);
    emitU32(this.out, a);
    emitU32(this.out, off);
  }
  emitStackOrSpillAllocZero(alignedSize: i32, dstLocal: i32): void {
    this.emitStackOrSpillAlloc(alignedSize, dstLocal, true);
  }
  emitStackOrSpillAlloc(alignedSize: i32, dstLocal: i32, zeroFill: bool): void {
    let b = this.out;
    let canFitStack = alignedSize <= this.stackAllocLimit;
    if (canFitStack) {
      this.globalGet(this.spGlobalIdx);
      this.i32Const(alignedSize);
      this.i32Add();
      if (this.spLimitGlobalIdx >= 0) this.globalGet(this.spLimitGlobalIdx);
      else this.i32Const(this.stackLimit);
      b.writeByte(0x4d); // i32.le_u
      this.ifVoid();
      this.globalGet(this.spGlobalIdx);
      this.localTee(dstLocal);
      this.i32Const(alignedSize);
      this.i32Add();
      this.globalSet(this.spGlobalIdx);
      if (zeroFill) {
        this.localGet(dstLocal);
        this.i32Const(0);
        this.i32Const(alignedSize);
        this.memFill();
      }
      this.elseOp();
    }
    let spillFn = this.scratchAllocFnIdx if this.scratchAllocFnIdx >= 0 else this.allocFnIdx;
    if (spillFn >= 0) {
      this.i32Const(alignedSize);
      b.writeByte(0x10); emitU32(b, spillFn);
      this.localTee(dstLocal);
      if (zeroFill) {
        this.i32Const(0);
        this.i32Const(alignedSize);
        this.memFill();
      } else {
        this.drop();
      }
    } else {
      let growPages = (alignedSize + 65535) >> 16;
      if (growPages < 16) growPages = 16;
      this.globalGet(this.bumpGlobalIdx);
      this.i32Const(alignedSize);
      this.i32Add();
      b.writeByte(0x3f); b.writeByte(0x00); // memory.size
      this.i32Const(16);
      b.writeByte(0x74); // i32.shl
      b.writeByte(0x4b); // i32.gt_u
      this.ifVoid();
      this.i32Const(growPages);
      b.writeByte(0x40); b.writeByte(0x00); // memory.grow
      this.drop();
      this.endBlock();
      this.globalGet(this.bumpGlobalIdx);
      this.localTee(dstLocal);
      this.i32Const(alignedSize);
      this.i32Add();
      this.globalSet(this.bumpGlobalIdx);
      if (zeroFill) {
        this.localGet(dstLocal);
        this.i32Const(0);
        this.i32Const(alignedSize);
        this.memFill();
      }
    }
    if (canFitStack) {
      this.endBlock();
    }
  }
}

export function emitU32(b: ByteBuffer, val: i32): void {
  let v = val as u32;
  while (true) {
    let byte = (v & 0x7f) as i32;
    v = v >> 7;
    if (v != 0) {
      b.writeByte(byte | 0x80);
    } else {
      b.writeByte(byte);
      break;
    }
  }
}

export function emitI32(b: ByteBuffer, val: i32): void {
  let v = val;
  while (true) {
    let byte = v & 0x7f;
    v = v >> 7;
    let signBit = (byte & 0x40) != 0;
    if ((v == 0 && !signBit) || (v == -1 && signBit)) {
      b.writeByte(byte);
      break;
    } else {
      b.writeByte(byte | 0x80);
    }
  }
}

export function emitI64(b: ByteBuffer, val: i64): void {
  let v = val;
  while (true) {
    let byte = (v & (0x7f as i64)) as i32;
    v = v >> (7 as i64);
    let signBit = (byte & 0x40) != 0;
    if ((v == (0 as i64) && !signBit) || (v == (-1 as i64) && signBit)) {
      b.writeByte(byte);
      break;
    } else {
      b.writeByte(byte | 0x80);
    }
  }
}

export function nodeInt64Val(node: AstNode): i64 {
  if (node.kind != NodeKind.Int) return node.intVal as i64;
  if ((node.intVal64 as i32) != node.intVal) return node.intVal as i64;
  return node.intVal64;
}

export function emitName(b: ByteBuffer, ptr: u8*, len: isize): void {
  emitU32(b, len);
  b.writeBytes(ptr, len);
}

export function emitSection(out: ByteBuffer, secId: i32, body: ByteBuffer): void {
  if (body.len == 0) return;
  out.writeByte(secId);
  emitU32(out, body.len);
  out.writeBytes(body.data, body.len);
}

export function wasmValType(ty: i32): i32 {
  switch (ty) {
    case TY_F64: return 0x7c;
    case TY_F32: return 0x7d;
    case TY_I64:
    case TY_U64: return 0x7e;
    case TY_V128:
    case TY_F32X4:
    case TY_F64X2:
    case TY_I32X4: return 0x7b;
    default: return 0x7f;
  }
}

function isUnsigned32Ty(ty: i32): bool {
  return ty == TY_U32 || ty == TY_USIZE || ty == TY_U8 || ty == TY_U16 || ty == TY_BOOL;
}

export function emitNumericCoercion(b: ByteBuffer, srcTy: i32, dstTy: i32): void {
  if (srcTy == dstTy || srcTy == TY_NEVER || dstTy == TY_NEVER || srcTy == TY_VOID || dstTy == TY_VOID) return;
  if (dstTy == TY_F64) {
    if (srcTy == TY_F32) b.writeByte(0xbb); // f64.promote_f32
    else if (srcTy == TY_I64) b.writeByte(0xb9); // f64.convert_i64_s
    else if (srcTy == TY_U64) b.writeByte(0xba); // f64.convert_i64_u
    else if (isUnsigned32Ty(srcTy)) b.writeByte(0xb8); // f64.convert_i32_u
    else b.writeByte(0xb7); // f64.convert_i32_s
  } else if (dstTy == TY_F32) {
    if (srcTy == TY_F64) b.writeByte(0xb6); // f32.demote_f64
    else if (srcTy == TY_I64) b.writeByte(0xb4); // f32.convert_i64_s
    else if (srcTy == TY_U64) b.writeByte(0xb5); // f32.convert_i64_u
    else if (isUnsigned32Ty(srcTy)) b.writeByte(0xb3); // f32.convert_i32_u
    else b.writeByte(0xb2); // f32.convert_i32_s
  } else if (dstTy == TY_I64 || dstTy == TY_U64) {
    if (srcTy == TY_I64 || srcTy == TY_U64) return;
    if (srcTy == TY_F64) b.writeByte(0xb1 if dstTy == TY_U64 else 0xb0); // i64.trunc_f64_{u,s}
    else if (srcTy == TY_F32) b.writeByte(0xaf if dstTy == TY_U64 else 0xae); // i64.trunc_f32_{u,s}
    else b.writeByte(0xad if isUnsigned32Ty(srcTy) else 0xac); // i64.extend_i32_{u,s}
  } else {
    let dstUnsigned = isUnsigned32Ty(dstTy);
    if (srcTy == TY_F64) b.writeByte(0xab if dstUnsigned else 0xaa); // i32.trunc_f64_{u,s}
    else if (srcTy == TY_F32) b.writeByte(0xa9 if dstUnsigned else 0xa8); // i32.trunc_f32_{u,s}
    else if (srcTy == TY_I64 || srcTy == TY_U64) b.writeByte(0xa7); // i32.wrap_i64
  }
}

export function emitTypedZero(b: ByteBuffer, ty: i32): void {
  switch (ty) {
    case TY_F64:
      b.writeByte(0x44);
      b.writeF64(0.0);
      return;
    case TY_F32:
      b.writeByte(0x43);
      b.writeF32(0.0);
      return;
    case TY_I64:
    case TY_U64:
      b.writeByte(0x42);
      emitI32(b, 0);
      return;
    case TY_V128:
    case TY_F32X4:
    case TY_F64X2:
    case TY_I32X4:
      b.writeByte(0xfd);
      emitU32(b, 0x0c); // v128.const
      for (let zi = 0; zi < 16; zi += 1) b.writeByte(0);
      return;
    default:
      b.writeByte(0x41);
      emitI32(b, 0);
      return;
  }
}

export function findValueStructSize(firstStruct: usize, ty: i32): i32 {
  let uTy = unwrapNullable(ty);
  if (firstStruct == 0 || !isStructId(uTy)) return 0;
  let targetId = uTy - TY_STRUCT_BASE;
  let sc = firstStruct;
  while (sc != 0) {
    let si = sc as StructInfo;
    if (si.id == targetId) {
      return si.size if si.isValue != 0 else 0;
    }
    sc = si.next;
  }
  return 0;
}

export function atomicElemTypeS0(node: AstNode, ptrArg: AstNode?, valArg: AstNode?): i32 {
  let ex = node.extra;
  if (ex != null) return ex.resolvedType;
  if (node.resolvedIdx != BUILTIN_ATOMIC_STORE && node.resolvedType != 0) return node.resolvedType;
  if (ptrArg != null) {
    let pTy = ptrArg.resolvedType;
    if (isPtrType(pTy)) return ptrElemType(pTy);
  }
  if (valArg != null) return valArg.resolvedType;
  return TY_I32;
}

export function emitStackAllocBody(
  b: ByteBuffer,
  stackSzLocal: i32,
  scratchLocal: i32,
  spGlobalIdx: i32,
  spLimitGlobalIdx: i32,
  bumpGlobalIdx: i32,
  stackLimit: i32,
  stackAllocLimit: i32,
  stackAlign: i32,
  spillFn: i32,
  sizeAlreadyInLocal: bool
): void {
  let align = stackAlign if stackAlign > 0 else 8;
  let alignMask = 0 - align;
  // aligned = (size <= 0) ? align : ((size + (align - 1)) & (-align))
  if (sizeAlreadyInLocal) {
    b.writeByte(0x20); emitU32(b, stackSzLocal); // local.get stackSz
  } else {
    b.writeByte(0x22); emitU32(b, stackSzLocal); // local.tee stackSz
  }
  b.writeByte(0x41); emitI32(b, 0);
  b.writeByte(0x4c); // i32.le_s
  b.writeByte(0x04); b.writeByte(0x7f); // if (result i32)
  b.writeByte(0x41); emitI32(b, align);
  b.writeByte(0x05);
  b.writeByte(0x20); emitU32(b, stackSzLocal);
  b.writeByte(0x41); emitI32(b, align - 1);
  b.writeByte(0x6a); // i32.add
  b.writeByte(0x41); emitI32(b, alignMask);
  b.writeByte(0x71); // i32.and
  b.writeByte(0x0b);
  b.writeByte(0x22); emitU32(b, stackSzLocal); // local.tee stackSz
  // condition: aligned <= stackAllocLimit && __sp + aligned <= stackLimit && __sp + aligned >= __sp
  b.writeByte(0x41); emitI32(b, stackAllocLimit);
  b.writeByte(0x4d); // i32.le_u
  b.writeByte(0x23); emitU32(b, spGlobalIdx);
  b.writeByte(0x20); emitU32(b, stackSzLocal);
  b.writeByte(0x6a); // i32.add
  b.writeByte(0x22); emitU32(b, scratchLocal); // nextSp
  if (spLimitGlobalIdx >= 0) {
    b.writeByte(0x23); emitU32(b, spLimitGlobalIdx);
  } else {
    b.writeByte(0x41); emitI32(b, stackLimit);
  }
  b.writeByte(0x4d); // i32.le_u
  b.writeByte(0x71); // i32.and
  b.writeByte(0x20); emitU32(b, scratchLocal);
  b.writeByte(0x23); emitU32(b, spGlobalIdx);
  b.writeByte(0x4f); // i32.ge_u
  b.writeByte(0x71); // i32.and
  b.writeByte(0x04); b.writeByte(0x7f); // if (result i32)
  // Fast path: bump __sp and zero
  b.writeByte(0x23); emitU32(b, spGlobalIdx);
  b.writeByte(0x21); emitU32(b, scratchLocal); // ptr = old __sp
  b.writeByte(0x20); emitU32(b, scratchLocal);
  b.writeByte(0x20); emitU32(b, stackSzLocal);
  b.writeByte(0x6a); // i32.add
  b.writeByte(0x24); emitU32(b, spGlobalIdx);
  b.writeByte(0x20); emitU32(b, scratchLocal);
  b.writeByte(0x41); emitI32(b, 0);
  b.writeByte(0x20); emitU32(b, stackSzLocal);
  b.writeByte(0xfc); emitU32(b, 11); b.writeByte(0x00); // memory.fill
  b.writeByte(0x20); emitU32(b, scratchLocal);
  b.writeByte(0x05);
  // Spill path: scratchAlloc -> alloc -> bumpGlobal
  if (spillFn >= 0) {
    b.writeByte(0x20); emitU32(b, stackSzLocal);
    b.writeByte(0x10); emitU32(b, spillFn);
  } else {
    b.writeByte(0x23); emitU32(b, bumpGlobalIdx);
    b.writeByte(0x20); emitU32(b, stackSzLocal);
    b.writeByte(0x6a);
    b.writeByte(0x3f); b.writeByte(0x00);
    b.writeByte(0x41); emitI32(b, 16);
    b.writeByte(0x74);
    b.writeByte(0x4b);
    b.writeByte(0x04); b.writeByte(0x40);
    b.writeByte(0x41); emitI32(b, 16);
    b.writeByte(0x40); b.writeByte(0x00);
    b.writeByte(0x1a);
    b.writeByte(0x0b);
    b.writeByte(0x23); emitU32(b, bumpGlobalIdx);
    b.writeByte(0x22); emitU32(b, scratchLocal);
    b.writeByte(0x20); emitU32(b, stackSzLocal);
    b.writeByte(0x6a);
    b.writeByte(0x24); emitU32(b, bumpGlobalIdx);
    b.writeByte(0x20); emitU32(b, scratchLocal);
  }
  b.writeByte(0x0b);
}
