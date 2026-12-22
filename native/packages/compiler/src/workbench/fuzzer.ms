// SPDX-License-Identifier: AGPL-3.0-or-later
// Deterministic Grammar Fuzzer walking `meta language { rules { ... } }` SymbolicNodes.
// Zero generics, Stage-0 safe, strictly `unsafe`-audited.
// Reuses `@modelscript/std` arena, `math/random` (`SplitMix64`), `text/byte-buffer`, `../grammar/sym`, and `../ir/ast`.
import { alloc, arenaInit } from "@modelscript/std/mem/arena";
import { SplitMix64 } from "@modelscript/std/math/random";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { SymbolicBlockHeader, SymbolicNode, reloc, symLitEq, symStrEq } from "../grammar/sym";
import { NodeKind } from "../ir/ast";

class FuzzRule {
  namePtr: usize;
  nameLen: i32;
  bodyPtr: usize;
  next: usize;
}

class FuzzCtx {
  rulesHead: usize;
  rngState: u64;
  delta: usize;
}

function nextRand(ctx: FuzzCtx): i32 {
  let sm = SplitMix64.fromSeed(ctx.rngState);
  let v: u64 = sm.nextU64();
  ctx.rngState = sm.state;
  return ((v >> 33u64) & 0x7fffffffu64) as i32;
}

function findFuzzRule(ctx: FuzzCtx, namePtr: usize, nameLen: i32): usize {
  let cur: usize = ctx.rulesHead;
  unsafe {
    while (cur != 0) {
      let r = cur as FuzzRule;
      if (symStrEq(r.namePtr, r.nameLen, namePtr, nameLen)) return r.bodyPtr;
      cur = r.next;
    }
  }
  return 0;
}

function emitSpace(outBuf: ByteBuffer): void {
  if (outBuf.len > 0) {
    let last: i32 = 0;
    unsafe {
      last = outBuf.data[outBuf.len - 1] as i32;
    }
    if (last != 32 && last != 10) outBuf.writeByte(32);
  }
}

function genFromSymNode(
  ctx: FuzzCtx,
  rawNodePtr: usize,
  depth: i32,
  maxDepth: i32,
  outBuf: ByteBuffer
): void {
  if (rawNodePtr == 0) return;
  let kind: NodeKind = NodeKind.Ident;
  let namePtr: usize = 0;
  let nameLen: i32 = 0;
  let leftPtr: usize = 0;
  unsafe {
    let n = reloc(rawNodePtr, ctx.delta) as SymbolicNode;
    kind = n.kind;
    namePtr = reloc(n.namePtr, ctx.delta);
    nameLen = n.nameLen;
    leftPtr = n.leftPtr;
  }

  if (kind == NodeKind.Str) {
    emitSpace(outBuf);
    unsafe { outBuf.writeBytes(namePtr as u8*, nameLen as isize); }
    return;
  }

  if (kind == NodeKind.Ident) {
    if (symLitEq(namePtr, nameLen, "ident" as usize)) {
      emitSpace(outBuf);
      outBuf.writeByte(118); // 'v'
      outBuf.writeDecimalI32(nextRand(ctx) % 10);
      return;
    }
    if (symLitEq(namePtr, nameLen, "int_lit" as usize)) {
      emitSpace(outBuf);
      outBuf.writeDecimalI32(nextRand(ctx) % 100);
      return;
    }
    if (symLitEq(namePtr, nameLen, "float_lit" as usize)) {
      emitSpace(outBuf);
      outBuf.writeDecimalI32(nextRand(ctx) % 50);
      unsafe { outBuf.writeString(".5" as u8*); }
      return;
    }
    if (symLitEq(namePtr, nameLen, "str_lit" as usize)) {
      emitSpace(outBuf);
      unsafe { outBuf.writeString("\"fuzz\"" as u8*); }
      return;
    }
    if (symLitEq(namePtr, nameLen, "eof" as usize) || symLitEq(namePtr, nameLen, "blank" as usize)) return;
    if (depth < maxDepth) {
      let body: usize = findFuzzRule(ctx, namePtr, nameLen);
      if (body != 0) genFromSymNode(ctx, body, depth + 1, maxDepth, outBuf);
    } else {
      emitSpace(outBuf);
      outBuf.writeDecimalI32(1);
    }
    return;
  }

  if (kind == NodeKind.Call) {
    if (symLitEq(namePtr, nameLen, "seq" as usize)) {
      let a: usize = leftPtr;
      while (a != 0) {
        genFromSymNode(ctx, a, depth, maxDepth, outBuf);
        unsafe {
          let an = reloc(a, ctx.delta) as SymbolicNode;
          a = (an.next as usize) if an.next != null else 0;
        }
      }
      return;
    }
    if (symLitEq(namePtr, nameLen, "choice" as usize)) {
      let count: i32 = 0;
      let a: usize = leftPtr;
      unsafe {
        while (a != 0) {
          count += 1;
          let an = reloc(a, ctx.delta) as SymbolicNode;
          a = (an.next as usize) if an.next != null else 0;
        }
      }
      if (count == 0) return;
      let pick: i32 = (count - 1) if depth >= maxDepth else (nextRand(ctx) % count);
      a = leftPtr;
      unsafe {
        for (let i: i32 = 0; i < pick && a != 0; i += 1) {
          let an = reloc(a, ctx.delta) as SymbolicNode;
          a = (an.next as usize) if an.next != null else 0;
        }
      }
      if (a != 0) genFromSymNode(ctx, a, depth + 1, maxDepth, outBuf);
      return;
    }
    if (symLitEq(namePtr, nameLen, "optional" as usize)) {
      if (depth < maxDepth && (nextRand(ctx) & 1) != 0) {
        genFromSymNode(ctx, leftPtr, depth + 1, maxDepth, outBuf);
      }
      return;
    }
    if (symLitEq(namePtr, nameLen, "repeat" as usize)) {
      let times: i32 = 0 if depth >= maxDepth else (nextRand(ctx) % 3);
      for (let i: i32 = 0; i < times; i += 1) {
        genFromSymNode(ctx, leftPtr, depth + 1, maxDepth, outBuf);
      }
      return;
    }
    if (symLitEq(namePtr, nameLen, "repeat1" as usize)) {
      let times: i32 = 1 if depth >= maxDepth else (1 + (nextRand(ctx) % 2));
      for (let i: i32 = 0; i < times; i += 1) {
        genFromSymNode(ctx, leftPtr, depth + 1, maxDepth, outBuf);
      }
      return;
    }
    if (symLitEq(namePtr, nameLen, "field" as usize) ||
        symLitEq(namePtr, nameLen, "prec" as usize) ||
        symLitEq(namePtr, nameLen, "semanticToken" as usize)) {
      let a2: usize = 0;
      if (leftPtr != 0) {
        unsafe {
          let a1n = reloc(leftPtr, ctx.delta) as SymbolicNode;
          a2 = (a1n.next as usize) if a1n.next != null else 0;
        }
      }
      genFromSymNode(ctx, a2, depth, maxDepth, outBuf);
      return;
    }
    if (symLitEq(namePtr, nameLen, "token" as usize)) {
      genFromSymNode(ctx, leftPtr, depth, maxDepth, outBuf);
      return;
    }
  }
}

export function fuzzLanguage(
  symPtr: usize,
  symCount: i32,
  seed: i32,
  maxDepth: i32,
  outBuf: ByteBuffer,
  baseDelta: usize
): i32 {
  if (symPtr == 0 || symCount <= 0 || (outBuf as usize) == 0) return -1;
  arenaInit(32);
  let rulesFirstExpr: usize = 0;
  let relSymPtr: usize = symPtr + baseDelta;
  let hdrSz = sizeof(SymbolicBlockHeader) as usize;
  unsafe {
    for (let i: i32 = 0; i < symCount; i += 1) {
      let hdr = (relSymPtr + ((i as usize) * hdrSz)) as SymbolicBlockHeader;
      if (symLitEq(reloc(hdr.blkPtr, baseDelta), hdr.blkLen, "rules" as usize)) {
        rulesFirstExpr = hdr.firstExpr;
        break;
      }
    }
  }
  if (rulesFirstExpr == 0) return -1;

  let ctx: FuzzCtx = 0 as FuzzCtx;
  let seedVal: u64 = (seed as u32) as u64 if seed != 0 else 1234567u64;
  unsafe {
    ctx = alloc(sizeof(FuzzCtx) as usize) as FuzzCtx;
    ctx.rulesHead = 0;
    ctx.rngState = seedVal;
    ctx.delta = baseDelta;
  }

  let firstBody: usize = 0;
  let startBody: usize = 0;
  let cur: usize = rulesFirstExpr;
  unsafe {
    while (cur != 0) {
      let stmt = reloc(cur, baseDelta) as SymbolicNode;
      if (stmt.kind == NodeKind.Assign && stmt.leftPtr != 0) {
        let lhs = reloc(stmt.leftPtr, baseDelta) as SymbolicNode;
        let lPtr: usize = reloc(lhs.namePtr, baseDelta);
        let rPtr: usize = alloc(sizeof(FuzzRule) as usize);
        let r = rPtr as FuzzRule;
        r.namePtr = lPtr;
        r.nameLen = lhs.nameLen;
        r.bodyPtr = stmt.rightPtr;
        r.next = ctx.rulesHead;
        ctx.rulesHead = rPtr;
        if (firstBody == 0) firstBody = stmt.rightPtr;
        if (symLitEq(lPtr, lhs.nameLen, "program" as usize)) startBody = stmt.rightPtr;
      }
      cur = (stmt.next as usize) if stmt.next != null else 0;
    }
  }

  let entry: usize = startBody if startBody != 0 else firstBody;
  if (entry != 0) genFromSymNode(ctx, entry, 0, maxDepth if maxDepth > 0 else 4, outBuf);
  return outBuf.len as i32;
}

export function fuzzMutate(
  srcPtr: usize,
  srcLen: i32,
  seed: i32,
  outBuf: ByteBuffer
): i32 {
  if (srcPtr == 0 || srcLen <= 0 || (outBuf as usize) == 0) return 0;
  let mag: i32 = -seed if seed < 0 else seed;
  let cut: i32 = (mag & 0x7fffffff) % srcLen;
  unsafe {
    for (let i: i32 = 0; i < srcLen; i += 1) {
      if (i == cut) outBuf.writeString(" ??? " as u8*);
      outBuf.writeByte(load<u8>(srcPtr + (i as usize)) as i32);
    }
  }
  return outBuf.len as i32;
}
