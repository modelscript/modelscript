// SPDX-License-Identifier: AGPL-3.0-or-later
// WASM-specific binary encoding helpers (LEB128 varints, names, sections) built on `std/text/byte-buffer.ByteBuffer`.
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { AstNode, NodeKind } from "../ir/ast";
import {
  isPtrType,
  ptrElemType,
  TY_F32,
  TY_F64,
  TY_I16,
  TY_I32,
  TY_I64,
  TY_I8,
  TY_U16,
  TY_U64,
  TY_U8,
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
  stackLimit: i32;
  stackAllocLimit: i32;
  stackAlign: i32;
  savedSpLocal: i32;
  stackSzLocal: i32;
  stackAllocHelperIdx: i32;
  retValueSize: i32;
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
    let op = 0x28;
    let nat = 2;
    if (ty == TY_I8) { op = 0x2c; nat = 0; }
    else if (ty == TY_U8) { op = 0x2d; nat = 0; }
    else if (ty == TY_I16) { op = 0x2e; nat = 1; }
    else if (ty == TY_U16) { op = 0x2f; nat = 1; }
    else if (ty == TY_F32) { op = 0x2a; nat = 2; }
    else if (ty == TY_F64) { op = 0x2b; nat = 3; }
    else if (ty == TY_I64 || ty == TY_U64) { op = 0x29; nat = 3; }
    let a = nat if (align < 0 || align > nat) else align;
    this.out.writeByte(op);
    emitU32(this.out, a);
    emitU32(this.out, off);
  }
  emitStore(ty: i32, align: i32, off: i32): void {
    let op = 0x36;
    let nat = 2;
    if (ty == TY_I8 || ty == TY_U8) { op = 0x3a; nat = 0; }
    else if (ty == TY_I16 || ty == TY_U16) { op = 0x3b; nat = 1; }
    else if (ty == TY_F32) { op = 0x38; nat = 2; }
    else if (ty == TY_F64) { op = 0x39; nat = 3; }
    else if (ty == TY_I64 || ty == TY_U64) { op = 0x37; nat = 3; }
    let a = nat if (align < 0 || align > nat) else align;
    this.out.writeByte(op);
    emitU32(this.out, a);
    emitU32(this.out, off);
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
  if (ty == TY_F64) return 0x7c;
  if (ty == TY_F32) return 0x7d;
  if (ty == TY_I64 || ty == TY_U64) return 0x7e;
  return 0x7f;
}

export function atomicElemTypeS0(node: AstNode, ptrArg: AstNode?, valArg: AstNode?): i32 {
  let ex = node.extra;
  if (ex != null) return ex.resolvedType;
  if (node.resolvedIdx != -21 && node.resolvedType != 0) return node.resolvedType;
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
  b.writeByte(0x41); emitI32(b, stackLimit);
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
