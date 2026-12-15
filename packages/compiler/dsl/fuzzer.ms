// SPDX-License-Identifier: AGPL-3.0-or-later
// Track E: Deterministic Grammar Fuzzer walking `meta language { rules { ... } }` SymNodes.
import { alloc, arenaInit } from "../stage0/arena";
import { NK_ASSIGN, NK_CALL, NK_IDENT, NK_STR } from "../stage0/ast";
import { Buf, bufByte, bufBytes, bufI32, bufLen, bufStr } from "../src/buf";
import { reloc, SymBlockHeader, symLitEq, SymNode, symStrEq } from "./sym";

struct FuzzRule {
  namePtr: usize;
  nameLen: i32;
  bodyPtr: usize;
  next: usize;
}

struct FuzzCtx {
  rulesHead: usize;
  rng: i32;
  delta: usize;
}

function nextRand(ctx: FuzzCtx): i32 {
  let x: i32 = ctx.rng;
  if (x == 0) x = 246353424;
  x ^= x << 13;
  x ^= (x >> 17) & 0x7FFF;
  x ^= x << 5;
  ctx.rng = x;
  return x < 0 ? -x : x;
}

function findFuzzRule(ctx: FuzzCtx, namePtr: usize, nameLen: i32): usize {
  let cur: usize = ctx.rulesHead;
  while (cur != 0) {
    let r: FuzzRule = changetype<FuzzRule>(cur);
    if (symStrEq(r.namePtr, r.nameLen, namePtr, nameLen)) return r.bodyPtr;
    cur = r.next;
  }
  return 0;
}

function emitSpace(outBuf: usize): void {
  let b: Buf = changetype<Buf>(outBuf);
  if (b.len > 0) {
    let last: i32 = b.data[b.len - 1] as i32;
    if (last != 32 && last != 10) bufByte(outBuf, 32);
  }
}

@unsafe
function genFromSymNode(ctx: FuzzCtx, rawNodePtr: usize, depth: i32, maxDepth: i32, outBuf: usize): void {
  if (rawNodePtr == 0) return;
  let n: SymNode = changetype<SymNode>(reloc(rawNodePtr, ctx.delta));
  let namePtr: usize = reloc(n.namePtr, ctx.delta);

  if (n.kind == NK_STR) {
    emitSpace(outBuf);
    bufBytes(outBuf, namePtr as ptr<u8>, n.nameLen);
    return;
  }

  if (n.kind == NK_IDENT) {
    if (symLitEq(namePtr, n.nameLen, "ident")) {
      emitSpace(outBuf);
      bufByte(outBuf, 118); // 'v'
      bufI32(outBuf, nextRand(ctx) % 10);
      return;
    }
    if (symLitEq(namePtr, n.nameLen, "int_lit")) {
      emitSpace(outBuf);
      bufI32(outBuf, nextRand(ctx) % 100);
      return;
    }
    if (symLitEq(namePtr, n.nameLen, "float_lit")) {
      emitSpace(outBuf);
      bufI32(outBuf, nextRand(ctx) % 50);
      bufStr(outBuf, ".5");
      return;
    }
    if (symLitEq(namePtr, n.nameLen, "str_lit")) {
      emitSpace(outBuf);
      bufStr(outBuf, "\"fuzz\"");
      return;
    }
    if (symLitEq(namePtr, n.nameLen, "eof") || symLitEq(namePtr, n.nameLen, "blank")) return;
    if (depth < maxDepth) {
      let body: usize = findFuzzRule(ctx, namePtr, n.nameLen);
      if (body != 0) genFromSymNode(ctx, body, depth + 1, maxDepth, outBuf);
    } else {
      emitSpace(outBuf);
      bufI32(outBuf, 1);
    }
    return;
  }

  if (n.kind == NK_CALL) {
    if (symLitEq(namePtr, n.nameLen, "seq")) {
      let a: usize = n.leftPtr;
      while (a != 0) {
        genFromSymNode(ctx, a, depth, maxDepth, outBuf);
        a = changetype<SymNode>(reloc(a, ctx.delta)).nextPtr;
      }
      return;
    }
    if (symLitEq(namePtr, n.nameLen, "choice")) {
      let count: i32 = 0;
      let a: usize = n.leftPtr;
      while (a != 0) { count += 1; a = changetype<SymNode>(reloc(a, ctx.delta)).nextPtr; }
      if (count == 0) return;
      let pick: i32 = depth >= maxDepth ? count - 1 : (nextRand(ctx) % count);
      a = n.leftPtr;
      for (let i: i32 = 0; i < pick && a != 0; i++) a = changetype<SymNode>(reloc(a, ctx.delta)).nextPtr;
      if (a != 0) genFromSymNode(ctx, a, depth + 1, maxDepth, outBuf);
      return;
    }
    if (symLitEq(namePtr, n.nameLen, "optional")) {
      if (depth < maxDepth && (nextRand(ctx) & 1) != 0) {
        genFromSymNode(ctx, n.leftPtr, depth + 1, maxDepth, outBuf);
      }
      return;
    }
    if (symLitEq(namePtr, n.nameLen, "repeat")) {
      let times: i32 = depth >= maxDepth ? 0 : (nextRand(ctx) % 3);
      for (let i: i32 = 0; i < times; i++) genFromSymNode(ctx, n.leftPtr, depth + 1, maxDepth, outBuf);
      return;
    }
    if (symLitEq(namePtr, n.nameLen, "repeat1")) {
      let times: i32 = depth >= maxDepth ? 1 : (1 + (nextRand(ctx) % 2));
      for (let i: i32 = 0; i < times; i++) genFromSymNode(ctx, n.leftPtr, depth + 1, maxDepth, outBuf);
      return;
    }
    if (symLitEq(namePtr, n.nameLen, "field") || symLitEq(namePtr, n.nameLen, "prec") || symLitEq(namePtr, n.nameLen, "semanticToken")) {
      let a1: usize = n.leftPtr;
      let a2: usize = a1 != 0 ? changetype<SymNode>(reloc(a1, ctx.delta)).nextPtr : 0;
      genFromSymNode(ctx, a2, depth, maxDepth, outBuf);
      return;
    }
    if (symLitEq(namePtr, n.nameLen, "token")) {
      genFromSymNode(ctx, n.leftPtr, depth, maxDepth, outBuf);
      return;
    }
  }
}

@unsafe
export fn fuzzLanguage(
  symPtr: usize,
  symCount: i32,
  seed: i32,
  maxDepth: i32,
  outBuf: usize,
  baseDelta: usize
): i32 {
  arenaInit(32);
  let rulesFirstExpr: usize = 0;
  let relSymPtr: usize = symPtr + baseDelta;
  for (let i: i32 = 0; i < symCount; i++) {
    let hdr: SymBlockHeader = changetype<SymBlockHeader>(relSymPtr + ((i * 24) as usize));
    if (symLitEq(reloc(hdr.blkPtr, baseDelta), hdr.blkLen, "rules")) {
      rulesFirstExpr = hdr.firstExpr;
      break;
    }
  }
  if (rulesFirstExpr == 0) return -1;

  let ctx: FuzzCtx = changetype<FuzzCtx>(alloc(sizeof(FuzzCtx)));
  ctx.rulesHead = 0;
  ctx.rng = seed != 0 ? seed : 1234567;
  ctx.delta = baseDelta;

  let firstBody: usize = 0;
  let startBody: usize = 0;
  let cur: usize = rulesFirstExpr;
  while (cur != 0) {
    let stmt: SymNode = changetype<SymNode>(reloc(cur, baseDelta));
    if (stmt.kind == NK_ASSIGN && stmt.leftPtr != 0) {
      let lhs: SymNode = changetype<SymNode>(reloc(stmt.leftPtr, baseDelta));
      let lPtr: usize = reloc(lhs.namePtr, baseDelta);
      let rPtr: usize = alloc(sizeof(FuzzRule));
      let r: FuzzRule = changetype<FuzzRule>(rPtr);
      r.namePtr = lPtr;
      r.nameLen = lhs.nameLen;
      r.bodyPtr = stmt.rightPtr;
      r.next = ctx.rulesHead;
      ctx.rulesHead = rPtr;
      if (firstBody == 0) firstBody = stmt.rightPtr;
      if (symLitEq(lPtr, lhs.nameLen, "program")) startBody = stmt.rightPtr;
    }
    cur = stmt.nextPtr;
  }

  let entry: usize = startBody != 0 ? startBody : firstBody;
  if (entry != 0) genFromSymNode(ctx, entry, 0, maxDepth > 0 ? maxDepth : 4, outBuf);
  return bufLen(outBuf);
}

@unsafe
export fn fuzzMutate(srcPtr: usize, srcLen: i32, seed: i32, outBuf: usize): i32 {
  if (srcLen <= 0) return 0;
  let cut: i32 = (seed < 0 ? -seed : seed) % srcLen;
  for (let i: i32 = 0; i < srcLen; i++) {
    if (i == cut) bufStr(outBuf, " ??? ");
    bufByte(outBuf, load<u8>(srcPtr + (i as usize)) as i32);
  }
  return bufLen(outBuf);
}
