// SPDX-License-Identifier: AGPL-3.0-or-later
// Monomorphization pass: specializes generic `fn name<T>(...)` calls and
// generic `struct Box<T> { ... }` / `class Box<T> { ... }` instantiations before typechecking.
import { alloc, host_eprint, host_exit, sliceEq } from "../../stage0/arena";
import {
  AstNode,
  NK_CALL,
  NK_CLASS,
  NK_FN,
  NK_IDENT,
  NK_RECORD_LIT,
  NK_STRUCT,
  NK_TYPE_NAMED,
  appendChild,
  newNode,
} from "../../stage0/ast";
import { hoistMethods } from "../../stage0/elaborate";

struct MonoBinding {
  paramPtr: usize;
  paramLen: i32;
  typeNode: usize;
  next: usize;
}

struct MonoSpec {
  namePtr: usize;
  nameLen: i32;
  next: usize;
}

let firstMonoSpec: usize = 0;
let gMonoCount: i32 = 0;

function hasMonoSpec(namePtr: usize, nameLen: i32): bool {
  let cur: usize = firstMonoSpec;
  while (cur != 0) {
    let s: MonoSpec = changetype<MonoSpec>(cur);
    if (sliceEq(s.namePtr, s.nameLen, namePtr, nameLen)) return true;
    cur = s.next;
  }
  return false;
}

@unsafe
function addMonoSpec(namePtr: usize, nameLen: i32): void {
  let sp: usize = alloc(sizeof(MonoSpec));
  let s: MonoSpec = changetype<MonoSpec>(sp);
  s.namePtr = namePtr;
  s.nameLen = nameLen;
  s.next = firstMonoSpec;
  firstMonoSpec = sp;
}

function typeNodeToIdentLen(tyPtr: usize): i32 {
  if (tyPtr == 0) return 0;
  let t: AstNode = changetype<AstNode>(tyPtr);
  let len: i32 = t.nameLen;
  let ch: usize = t.firstChild;
  while (ch != 0) {
    len += 1 + typeNodeToIdentLen(ch);
    ch = changetype<AstNode>(ch).next;
  }
  return len;
}

@unsafe
function writeTypeNodeIdent(tyPtr: usize, dst: usize, pos: i32): i32 {
  if (tyPtr == 0) return pos;
  let t: AstNode = changetype<AstNode>(tyPtr);
  for (let i: i32 = 0; i < t.nameLen; i++) {
    store<u8>(dst + (pos as usize), load<u8>(t.namePtr + (i as usize)));
    pos += 1;
  }
  let ch: usize = t.firstChild;
  while (ch != 0) {
    store<u8>(dst + (pos as usize), 95); // '_'
    pos += 1;
    pos = writeTypeNodeIdent(ch, dst, pos);
    ch = changetype<AstNode>(ch).next;
  }
  return pos;
}

@unsafe
function mangleSpecName(basePtr: usize, baseLen: i32, typeArgsPtr: usize, outLenPtr: usize): usize {
  let total: i32 = baseLen;
  let ta: usize = typeArgsPtr;
  while (ta != 0) {
    total += 2 + typeNodeToIdentLen(ta);
    ta = changetype<AstNode>(ta).next;
  }
  let buf: usize = alloc(total + 1);
  let pos: i32 = 0;
  for (let i: i32 = 0; i < baseLen; i++) {
    store<u8>(buf + (pos as usize), load<u8>(basePtr + (i as usize)));
    pos += 1;
  }
  ta = typeArgsPtr;
  while (ta != 0) {
    store<u8>(buf + (pos as usize), 95); pos += 1;
    store<u8>(buf + (pos as usize), 95); pos += 1;
    pos = writeTypeNodeIdent(ta, buf, pos);
    ta = changetype<AstNode>(ta).next;
  }
  store<u8>(buf + (pos as usize), 0);
  store<i32>(outLenPtr, pos);
  return buf;
}

function findMonoBinding(bindings: usize, namePtr: usize, nameLen: i32): usize {
  let cur: usize = bindings;
  while (cur != 0) {
    let b: MonoBinding = changetype<MonoBinding>(cur);
    if (sliceEq(b.paramPtr, b.paramLen, namePtr, nameLen)) return b.typeNode;
    cur = b.next;
  }
  return 0;
}

function cloneAstSubst(nodePtr: usize, bindings: usize, depth: i32): usize {
  if (nodePtr == 0 || depth > 96) return 0;
  let src: AstNode = changetype<AstNode>(nodePtr);
  if (src.kind == NK_TYPE_NAMED) {
    let boundTy: usize = findMonoBinding(bindings, src.namePtr, src.nameLen);
    if (boundTy != 0 && src.firstChild == 0) {
      return cloneAstSubst(boundTy, 0, depth + 1);
    }
  }
  let dstPtr: usize = newNode(src.kind, src.line, src.col);
  let dst: AstNode = changetype<AstNode>(dstPtr);
  dst.op = src.op;
  dst.intVal = src.intVal;
  dst.floatVal = src.floatVal;
  dst.namePtr = src.namePtr;
  dst.nameLen = src.nameLen;
  dst.extPtr = src.extPtr;
  dst.extLen = src.extLen;
  dst.typeNode = cloneAstSubst(src.typeNode, bindings, depth + 1);
  dst.left = cloneAstSubst(src.left, bindings, depth + 1);
  dst.right = cloneAstSubst(src.right, bindings, depth + 1);
  dst.extra = cloneAstSubst(src.extra, bindings, depth + 1);
  let ch: usize = src.firstChild;
  while (ch != 0) {
    appendChild(dstPtr, cloneAstSubst(ch, bindings, depth + 1));
    ch = changetype<AstNode>(ch).next;
  }
  return dstPtr;
}

function buildBindings(paramHead: usize, argHead: usize): usize {
  let head: usize = 0;
  let p: usize = paramHead;
  let a: usize = argHead;
  while (p != 0 && a != 0) {
    let pn: AstNode = changetype<AstNode>(p);
    let bp: usize = alloc(sizeof(MonoBinding));
    let b: MonoBinding = changetype<MonoBinding>(bp);
    b.paramPtr = pn.namePtr;
    b.paramLen = pn.nameLen;
    b.typeNode = a;
    b.next = head;
    head = bp;
    p = pn.next;
    a = changetype<AstNode>(a).next;
  }
  return head;
}

function findGenericDecl(progPtr: usize, kindA: i32, kindB: i32, namePtr: usize, nameLen: i32): usize {
  let cur: usize = changetype<AstNode>(progPtr).firstChild;
  while (cur != 0) {
    let d: AstNode = changetype<AstNode>(cur);
    if ((d.kind == kindA || d.kind == kindB) && d.left != 0 && sliceEq(d.namePtr, d.nameLen, namePtr, nameLen)) {
      return cur;
    }
    cur = d.next;
  }
  return 0;
}

@unsafe
function rewriteReceiverType(fnPtr: usize, newNamePtr: usize, newNameLen: i32): void {
  let f: AstNode = changetype<AstNode>(fnPtr);
  let p: usize = f.firstChild;
  if (p != 0) {
    let pn: AstNode = changetype<AstNode>(p);
    if (
      pn.nameLen == 4 &&
      load<u8>(pn.namePtr) == 115 &&
      load<u8>(pn.namePtr + 1) == 101 &&
      load<u8>(pn.namePtr + 2) == 108 &&
      load<u8>(pn.namePtr + 3) == 102 &&
      pn.typeNode != 0
    ) {
      let tn: AstNode = changetype<AstNode>(pn.typeNode);
      tn.namePtr = newNamePtr;
      tn.nameLen = newNameLen;
      tn.firstChild = 0;
    }
  }
}

@unsafe
function hasTraitImplMethod(progPtr: usize, trPtr: usize, trLen: i32, tyPtr: usize, tyLen: i32): bool {
  let c: usize = changetype<AstNode>(progPtr).firstChild;
  let needPrefixLen: i32 = trLen + 2 + tyLen + 2;
  while (c != 0) {
    let d: AstNode = changetype<AstNode>(c);
    if (d.kind == NK_FN && d.nameLen > needPrefixLen) {
      let ok: bool = true;
      for (let i: i32 = 0; i < trLen; i++) {
        if (load<u8>(d.namePtr + (i as usize)) != load<u8>(trPtr + (i as usize))) { ok = false; break; }
      }
      if (ok && load<u8>(d.namePtr + (trLen as usize)) == 95 && load<u8>(d.namePtr + ((trLen + 1) as usize)) == 95) {
        let off: i32 = trLen + 2;
        for (let j: i32 = 0; j < tyLen; j++) {
          if (load<u8>(d.namePtr + ((off + j) as usize)) != load<u8>(tyPtr + (j as usize))) { ok = false; break; }
        }
        if (ok && load<u8>(d.namePtr + ((off + tyLen) as usize)) == 95 && load<u8>(d.namePtr + ((off + tyLen + 1) as usize)) == 95) {
          return true;
        }
      }
    }
    c = d.next;
  }
  return false;
}

@unsafe
function verifyTraitBounds(progPtr: usize, tpHead: usize, typeArgs: usize): void {
  let tp: usize = tpHead;
  let ta: usize = typeArgs;
  while (tp != 0 && ta != 0) {
    let tpn: AstNode = changetype<AstNode>(tp);
    let tan: AstNode = changetype<AstNode>(ta);
    if (tpn.typeNode != 0) {
      let bn: AstNode = changetype<AstNode>(tpn.typeNode);
      if (bn.nameLen > 0 && tan.nameLen > 0) {
        if (!hasTraitImplMethod(progPtr, bn.namePtr, bn.nameLen, tan.namePtr, tan.nameLen)) {
          host_eprint("error: Type '" as usize, 13);
          host_eprint(tan.namePtr, tan.nameLen);
          host_eprint("' does not implement trait bound '" as usize, 34);
          host_eprint(bn.namePtr, bn.nameLen);
          host_eprint("'\n" as usize, 2);
          host_exit(1);
        }
      }
    }
    tp = tpn.next;
    ta = tan.next;
  }
}

@unsafe
function specializeGenericStruct(progPtr: usize, genPtr: usize, typeArgs: usize, lenOut: usize): usize {
  let g: AstNode = changetype<AstNode>(genPtr);
  verifyTraitBounds(progPtr, g.left, typeArgs);
  let specPtr: usize = mangleSpecName(g.namePtr, g.nameLen, typeArgs, lenOut);
  let specLen: i32 = load<i32>(lenOut);
  if (!hasMonoSpec(specPtr, specLen)) {
    addMonoSpec(specPtr, specLen);
    gMonoCount += 1;
    let bindings: usize = buildBindings(g.left, typeArgs);
    let cloned: usize = cloneAstSubst(genPtr, bindings, 0);
    let cn: AstNode = changetype<AstNode>(cloned);
    cn.left = 0;
    cn.next = 0;
    cn.namePtr = specPtr;
    cn.nameLen = specLen;
    let ch: usize = cn.firstChild;
    while (ch != 0) {
      let cNode: AstNode = changetype<AstNode>(ch);
      if (cNode.kind == NK_FN) rewriteReceiverType(ch, specPtr, specLen);
      ch = cNode.next;
    }
    appendChild(progPtr, cloned);
    hoistMethods(progPtr, cloned);
  }
  return specPtr;
}

@unsafe
function specializeGenericFn(progPtr: usize, genPtr: usize, typeArgs: usize, lenOut: usize): usize {
  let g: AstNode = changetype<AstNode>(genPtr);
  verifyTraitBounds(progPtr, g.left, typeArgs);
  let specPtr: usize = mangleSpecName(g.namePtr, g.nameLen, typeArgs, lenOut);
  let specLen: i32 = load<i32>(lenOut);
  if (!hasMonoSpec(specPtr, specLen)) {
    addMonoSpec(specPtr, specLen);
    gMonoCount += 1;
    let bindings: usize = buildBindings(g.left, typeArgs);
    let cloned: usize = cloneAstSubst(genPtr, bindings, 0);
    let cn: AstNode = changetype<AstNode>(cloned);
    cn.left = 0;
    cn.next = 0;
    cn.namePtr = specPtr;
    cn.nameLen = specLen;
    appendChild(progPtr, cloned);
  }
  return specPtr;
}

@unsafe
function visitAndSpecialize(progPtr: usize, nodePtr: usize, lenOut: usize, depth: i32): void {
  if (nodePtr == 0 || depth > 96) return;
  let n: AstNode = changetype<AstNode>(nodePtr);
  if (n.kind == NK_TYPE_NAMED && n.firstChild != 0) {
    let genSt: usize = findGenericDecl(progPtr, NK_STRUCT, NK_CLASS, n.namePtr, n.nameLen);
    if (genSt != 0) {
      let sPtr: usize = specializeGenericStruct(progPtr, genSt, n.firstChild, lenOut);
      n.namePtr = sPtr;
      n.nameLen = load<i32>(lenOut);
      n.firstChild = 0;
    }
  } else if (n.kind == NK_RECORD_LIT && n.left != 0 && n.extra != 0) {
    let idNode: AstNode = changetype<AstNode>(n.left);
    if (idNode.kind == NK_IDENT) {
      let genSt: usize = findGenericDecl(progPtr, NK_STRUCT, NK_CLASS, idNode.namePtr, idNode.nameLen);
      if (genSt != 0) {
        let sPtr: usize = specializeGenericStruct(progPtr, genSt, n.extra, lenOut);
        idNode.namePtr = sPtr;
        idNode.nameLen = load<i32>(lenOut);
        n.extra = 0;
      }
    }
  } else if (n.kind == NK_CALL && n.left != 0 && n.extra != 0) {
    let callee: AstNode = changetype<AstNode>(n.left);
    if (callee.kind == NK_IDENT) {
      let genFn: usize = findGenericDecl(progPtr, NK_FN, NK_FN, callee.namePtr, callee.nameLen);
      if (genFn != 0) {
        let sPtr: usize = specializeGenericFn(progPtr, genFn, n.extra, lenOut);
        callee.namePtr = sPtr;
        callee.nameLen = load<i32>(lenOut);
        n.extra = 0;
      }
    }
  }
  if (n.kind != NK_FN && n.kind != NK_STRUCT && n.kind != NK_CLASS) {
    visitAndSpecialize(progPtr, n.left, lenOut, depth + 1);
  }
  visitAndSpecialize(progPtr, n.typeNode, lenOut, depth + 1);
  visitAndSpecialize(progPtr, n.right, lenOut, depth + 1);
  visitAndSpecialize(progPtr, n.extra, lenOut, depth + 1);
  let ch: usize = n.firstChild;
  while (ch != 0) {
    visitAndSpecialize(progPtr, ch, lenOut, depth + 1);
    ch = changetype<AstNode>(ch).next;
  }
}

@unsafe
export function monomorphProgram(progPtr: usize): i32 {
  firstMonoSpec = 0;
  gMonoCount = 0;
  let lenOut: usize = alloc(4);

  // Iteratively specialize non-template nodes & newly appended specializations
  let prevCount: i32 = -1;
  let rounds: i32 = 0;
  while (prevCount != gMonoCount && rounds < 16) {
    prevCount = gMonoCount;
    rounds += 1;
    let cur: usize = changetype<AstNode>(progPtr).firstChild;
    while (cur != 0) {
      let d: AstNode = changetype<AstNode>(cur);
      if (!((d.kind == NK_FN || d.kind == NK_STRUCT || d.kind == NK_CLASS) && d.left != 0)) {
        visitAndSpecialize(progPtr, cur, lenOut, 0);
      }
      cur = d.next;
    }
  }

  // Unlink generic templates so downstream checker only sees concrete decls
  let prog: AstNode = changetype<AstNode>(progPtr);
  let prev: usize = 0;
  let cur: usize = prog.firstChild;
  while (cur != 0) {
    let d: AstNode = changetype<AstNode>(cur);
    let next: usize = d.next;
    if ((d.kind == NK_FN || d.kind == NK_STRUCT || d.kind == NK_CLASS) && d.left != 0) {
      if (prev == 0) prog.firstChild = next;
      else changetype<AstNode>(prev).next = next;
    } else {
      prev = cur;
    }
    cur = next;
  }
  return gMonoCount;
}
