// SPDX-License-Identifier: AGPL-3.0-or-later
// Compile-time Synchronous / HDL Verification Pass (transitive @comb cycle detection, Bits<N>/Logic<N> width check).
import { alloc, host_eprint, sliceEq } from "../../stage0/arena";
import {
  AstNode,
  newNode,
  NK_ANNOTATION,
  NK_ASSIGN,
  NK_BINARY,
  NK_BLOCK,
  NK_CALL,
  NK_ENTITY,
  NK_EXPR_STMT,
  NK_FIELD,
  NK_FN,
  NK_IDENT,
  NK_INT,
  NK_MEMBER,
  NK_METACLASS,
  NK_PARAM,
  NK_PROP,
  NK_RETURN,
  NK_STRUCT,
  NK_SYM_BLOCK,
  NK_TYPE_NAMED,
  NK_UNARY,
} from "../../stage0/ast";
import { TK_AMP, TK_EQ, TK_PIPE, TK_SHL } from "../../stage0/lexer";

@unsafe
function hasBlkAnn(annList: usize, namePtr: usize, nameLen: i32): bool {
  let cur: usize = annList;
  while (cur != 0) {
    let an: AstNode = changetype<AstNode>(cur);
    if (an.kind == NK_ANNOTATION && sliceEq(an.namePtr, an.nameLen, namePtr, nameLen)) return true;
    cur = an.next;
  }
  return false;
}

@unsafe
function checkBitsAnnotation(annList: usize): i32 {
  let cur: usize = annList;
  while (cur != 0) {
    let an: AstNode = changetype<AstNode>(cur);
    if (an.kind == NK_ANNOTATION && sliceEq(an.namePtr, an.nameLen, "bits" as usize, 4)) {
      if (an.intVal <= 0 || an.intVal > 65536) {
        host_eprint("HDL error: @bits(N) width must be in 1..65536\n" as usize, 48);
        return 1;
      }
    }
    cur = an.next;
  }
  return 0;
}

struct CombEdge {
  lhsPtr: usize;
  lhsLen: i32;
  rhsExpr: usize;
}

@unsafe
function collectIdentsInExpr(
  nodePtr: usize,
  edgesPtr: usize,
  edgeCount: i32,
  lhsIdx: i32,
  adj: ptr<u8>,
  maxSigs: i32
): void {
  if (nodePtr == 0) return;
  let n: AstNode = changetype<AstNode>(nodePtr);
  if (n.kind == NK_IDENT) {
    for (let j: i32 = 0; j < edgeCount; j++) {
      let ej: CombEdge = changetype<CombEdge>(edgesPtr + ((j * (sizeof(CombEdge) as i32)) as usize));
      if (sliceEq(n.namePtr, n.nameLen, ej.lhsPtr, ej.lhsLen)) {
        adj[lhsIdx * maxSigs + j] = 1;
      }
    }
    return;
  }
  if (n.kind == NK_CALL) {
    if (n.left != 0) {
      let callee: AstNode = changetype<AstNode>(n.left);
      if (sliceEq(callee.namePtr, callee.nameLen, "pre" as usize, 3)) return;
    }
    let arg: usize = n.firstChild;
    while (arg != 0) {
      collectIdentsInExpr(arg, edgesPtr, edgeCount, lhsIdx, adj, maxSigs);
      arg = changetype<AstNode>(arg).next;
    }
    return;
  }
  if (n.kind == NK_UNARY) {
    collectIdentsInExpr(n.left, edgesPtr, edgeCount, lhsIdx, adj, maxSigs);
    return;
  }
  if (n.kind == NK_BINARY) {
    collectIdentsInExpr(n.left, edgesPtr, edgeCount, lhsIdx, adj, maxSigs);
    collectIdentsInExpr(n.right, edgesPtr, edgeCount, lhsIdx, adj, maxSigs);
  }
}

@unsafe
function hasCycleDfs(u: i32, n: i32, adj: ptr<u8>, state: ptr<u8>, maxSigs: i32): bool {
  state[u] = 1; // visiting
  for (let v: i32 = 0; v < n; v++) {
    if (adj[u * maxSigs + v] != 0) {
      if (state[v] == 1) return true;
      if (state[v] == 0 && hasCycleDfs(v, n, adj, state, maxSigs)) return true;
    }
  }
  state[u] = 2; // visited
  return false;
}

@unsafe
export function verifyHdlProgram(progPtr: usize): i32 {
  if (progPtr == 0) return 0;
  let errs: i32 = 0;
  let prog: AstNode = changetype<AstNode>(progPtr);
  let cur: usize = prog.firstChild;
  while (cur != 0) {
    let decl: AstNode = changetype<AstNode>(cur);
    if (decl.kind == NK_ENTITY || decl.kind == NK_METACLASS) {
      let ch: usize = decl.firstChild;
      while (ch != 0) {
        let mem: AstNode = changetype<AstNode>(ch);
        if ((mem.kind == NK_PROP || mem.kind == NK_FIELD) && mem.extra != 0) {
          errs += checkBitsAnnotation(mem.extra);
        } else if (mem.kind == NK_SYM_BLOCK && hasBlkAnn(mem.extra, "comb" as usize, 4)) {
          let maxSigs: i32 = 32;
          let edgesPtr: usize = alloc(maxSigs * (sizeof(CombEdge) as i32));
          let edgeCount: i32 = 0;
          let ex: usize = mem.firstChild;
          while (ex != 0 && edgeCount < maxSigs) {
            let en: AstNode = changetype<AstNode>(ex);
            let exprPtr: usize = (en.kind == NK_EXPR_STMT && en.left != 0) ? en.left : ex;
            let asn: AstNode = changetype<AstNode>(exprPtr);
            if (asn.kind == NK_ASSIGN && asn.op == TK_EQ && asn.left != 0) {
              let lhs: AstNode = changetype<AstNode>(asn.left);
              if (lhs.kind == NK_IDENT) {
                let slot: CombEdge = changetype<CombEdge>(edgesPtr + ((edgeCount * (sizeof(CombEdge) as i32)) as usize));
                slot.lhsPtr = lhs.namePtr;
                slot.lhsLen = lhs.nameLen;
                slot.rhsExpr = asn.right;
                edgeCount += 1;
              }
            }
            ex = en.next;
          }
          if (edgeCount > 0) {
            let adj: ptr<u8> = alloc(maxSigs * maxSigs) as ptr<u8>;
            let state: ptr<u8> = alloc(maxSigs) as ptr<u8>;
            for (let i: i32 = 0; i < maxSigs * maxSigs; i++) adj[i] = 0;
            for (let i: i32 = 0; i < maxSigs; i++) state[i] = 0;
            for (let i: i32 = 0; i < edgeCount; i++) {
              let ei: CombEdge = changetype<CombEdge>(edgesPtr + ((i * (sizeof(CombEdge) as i32)) as usize));
              collectIdentsInExpr(ei.rhsExpr, edgesPtr, edgeCount, i, adj, maxSigs);
            }
            for (let i: i32 = 0; i < edgeCount; i++) {
              if (state[i] == 0 && hasCycleDfs(i, edgeCount, adj, state, maxSigs)) {
                host_eprint("HDL error: combinational loop detected in @comb block\n" as usize, 56);
                errs += 1;
                break;
              }
            }
          }
        }
        ch = mem.next;
      }
    }
    cur = decl.next;
  }
  return errs;
}

@unsafe
function hasPackAnn(annList: usize): bool {
  let c: usize = annList;
  while (c != 0) {
    let a: AstNode = changetype<AstNode>(c);
    if (a.kind == NK_ANNOTATION && sliceEq(a.namePtr, a.nameLen, "pack" as usize, 4)) return true;
    c = a.next;
  }
  return false;
}

@unsafe
function getBitsWidth(annList: usize): i32 {
  let c: usize = annList;
  while (c != 0) {
    let a: AstNode = changetype<AstNode>(c);
    if (a.kind == NK_ANNOTATION && sliceEq(a.namePtr, a.nameLen, "bits" as usize, 4) && a.intVal > 0) {
      return a.intVal;
    }
    c = a.next;
  }
  return 0;
}

@unsafe
function makeSuffixName(basePtr: usize, baseLen: i32, sufPtr: usize, sufLen: i32, outLen: ptr<i32>): usize {
  let tot: i32 = baseLen + sufLen;
  let buf: ptr<u8> = alloc(tot + 1) as ptr<u8>;
  for (let i: i32 = 0; i < baseLen; i++) buf[i] = load<u8>(basePtr + (i as usize));
  for (let i: i32 = 0; i < sufLen; i++) buf[baseLen + i] = load<u8>(sufPtr + (i as usize));
  buf[tot] = 0;
  outLen[0] = tot;
  return buf as usize;
}

@unsafe
function makeTy(namePtr: usize, nameLen: i32): usize {
  let t: usize = newNode(NK_TYPE_NAMED, 1, 1);
  changetype<AstNode>(t).namePtr = namePtr;
  changetype<AstNode>(t).nameLen = nameLen;
  return t;
}

@unsafe
function makeBin(op: i32, l: usize, r: usize): usize {
  let b: usize = newNode(NK_BINARY, 1, 1);
  let bn: AstNode = changetype<AstNode>(b);
  bn.op = op; bn.left = l; bn.right = r;
  return b;
}

@unsafe
function makeIntNode(v: i32): usize {
  let n: usize = newNode(NK_INT, 1, 1);
  changetype<AstNode>(n).intVal = v;
  return n;
}

@unsafe
function makeRetFn(namePtr: usize, nameLen: i32, tyPtr: usize, exprPtr: usize): usize {
  let fnPtr: usize = newNode(NK_FN, 1, 1);
  let fnN: AstNode = changetype<AstNode>(fnPtr);
  fnN.namePtr = namePtr; fnN.nameLen = nameLen; fnN.typeNode = tyPtr;
  let blkPtr: usize = newNode(NK_BLOCK, 1, 1);
  let retPtr: usize = newNode(NK_RETURN, 1, 1);
  changetype<AstNode>(retPtr).left = exprPtr;
  changetype<AstNode>(blkPtr).firstChild = retPtr;
  fnN.right = blkPtr;
  return fnPtr;
}

@unsafe
export function genBitcodecProgram(progPtr: usize): void {
  if (progPtr == 0) return;
  let prog: AstNode = changetype<AstNode>(progPtr);
  let tail: usize = prog.firstChild;
  if (tail == 0) return;
  while (changetype<AstNode>(tail).next != 0) tail = changetype<AstNode>(tail).next;

  let lenBox: ptr<i32> = alloc(4) as ptr<i32>;
  let cur: usize = prog.firstChild;
  while (cur != 0) {
    let decl: AstNode = changetype<AstNode>(cur);
    let nextDecl: usize = decl.next;
    if ((decl.kind == NK_STRUCT || decl.kind == NK_ENTITY) && hasPackAnn(decl.extra)) {
      let totalBits: i32 = 0;
      let ch: usize = decl.firstChild;
      while (ch != 0) {
        let mem: AstNode = changetype<AstNode>(ch);
        if (mem.kind == NK_FIELD || mem.kind == NK_PROP) {
          let bw: i32 = getBitsWidth(mem.extra);
          totalBits += bw > 0 ? bw : 32;
        }
        ch = mem.next;
      }
      if (totalBits > 0) {
        let bName: usize = makeSuffixName(decl.namePtr, decl.nameLen, "_bitSize" as usize, 8, lenBox);
        let bFn: usize = makeRetFn(bName, lenBox[0], makeTy("i32" as usize, 3), makeIntNode(totalBits));
        changetype<AstNode>(tail).next = bFn; tail = bFn;

        let byName: usize = makeSuffixName(decl.namePtr, decl.nameLen, "_byteSize" as usize, 9, lenBox);
        let byFn: usize = makeRetFn(byName, lenBox[0], makeTy("i32" as usize, 3), makeIntNode((totalBits + 7) >> 3));
        changetype<AstNode>(tail).next = byFn; tail = byFn;

        if (totalBits <= 32) {
          let pName: usize = makeSuffixName(decl.namePtr, decl.nameLen, "_packU32" as usize, 8, lenBox);
          let shift: i32 = totalBits;
          let accExpr: usize = 0;
          ch = decl.firstChild;
          while (ch != 0) {
            let mem: AstNode = changetype<AstNode>(ch);
            if (mem.kind == NK_FIELD || mem.kind == NK_PROP) {
              let bw: i32 = getBitsWidth(mem.extra);
              if (bw <= 0) bw = 32;
              shift -= bw;
              let selfId: usize = newNode(NK_IDENT, 1, 1);
              changetype<AstNode>(selfId).namePtr = "self" as usize; changetype<AstNode>(selfId).nameLen = 4;
              let memExpr: usize = newNode(NK_MEMBER, 1, 1);
              changetype<AstNode>(memExpr).left = selfId;
              changetype<AstNode>(memExpr).namePtr = mem.namePtr; changetype<AstNode>(memExpr).nameLen = mem.nameLen;
              let masked: usize = makeBin(TK_AMP, memExpr, makeIntNode(bw == 32 ? -1 : ((1 << bw) - 1)));
              let term: usize = shift > 0 ? makeBin(TK_SHL, masked, makeIntNode(shift)) : masked;
              accExpr = accExpr == 0 ? term : makeBin(TK_PIPE, accExpr, term);
            }
            ch = mem.next;
          }
          let packFn: usize = makeRetFn(pName, lenBox[0], makeTy("u32" as usize, 3), accExpr);
          let pm: usize = newNode(NK_PARAM, 1, 1);
          changetype<AstNode>(pm).namePtr = "self" as usize; changetype<AstNode>(pm).nameLen = 4;
          changetype<AstNode>(pm).typeNode = makeTy(decl.namePtr, decl.nameLen);
          changetype<AstNode>(packFn).firstChild = pm;
          changetype<AstNode>(tail).next = packFn; tail = packFn;
        }
      }
    }
    cur = nextDecl;
  }
}
