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
  NK_INT,
  NK_RECORD_LIT,
  NK_STRUCT,
  NK_TRAIT,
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
    let s: MonoSpec = cur as MonoSpec;
    if (sliceEq(s.namePtr, s.nameLen, namePtr, nameLen)) return true;
    cur = s.next;
  }
  return false;
}

@unsafe
function addMonoSpec(namePtr: usize, nameLen: i32): void {
  let sp: usize = alloc(sizeof(MonoSpec));
  let s: MonoSpec = sp as MonoSpec;
  s.namePtr = namePtr;
  s.nameLen = nameLen;
  s.next = firstMonoSpec;
  firstMonoSpec = sp;
}

function typeNodeToIdentLen(tyPtr: usize): i32 {
  if (tyPtr == 0) return 0;
  let t: AstNode = tyPtr as AstNode;
  let len: i32 = t.nameLen;
  let ch: usize = t.firstChild;
  while (ch != 0) {
    len += 1 + typeNodeToIdentLen(ch);
    ch = (ch as AstNode).next;
  }
  return len;
}

@unsafe
function writeTypeNodeIdent(tyPtr: usize, dst: usize, pos: i32): i32 {
  if (tyPtr == 0) return pos;
  let t: AstNode = tyPtr as AstNode;
  for (let i: i32 = 0; i < t.nameLen; i++) {
    store<u8>(dst + (pos as usize), load<u8>(t.namePtr + (i as usize)));
    pos += 1;
  }
  let ch: usize = t.firstChild;
  while (ch != 0) {
    store<u8>(dst + (pos as usize), 95); // '_'
    pos += 1;
    pos = writeTypeNodeIdent(ch, dst, pos);
    ch = (ch as AstNode).next;
  }
  return pos;
}

@unsafe
function mangleSpecName(basePtr: usize, baseLen: i32, typeArgsPtr: usize, outLenPtr: usize): usize {
  let total: i32 = baseLen;
  let ta: usize = typeArgsPtr;
  while (ta != 0) {
    total += 2 + typeNodeToIdentLen(ta);
    ta = (ta as AstNode).next;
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
    ta = (ta as AstNode).next;
  }
  store<u8>(buf + (pos as usize), 0);
  store<i32>(outLenPtr, pos);
  return buf;
}

function findMonoBinding(bindings: usize, namePtr: usize, nameLen: i32): usize {
  let cur: usize = bindings;
  while (cur != 0) {
    let b: MonoBinding = cur as MonoBinding;
    if (sliceEq(b.paramPtr, b.paramLen, namePtr, nameLen)) return b.typeNode;
    cur = b.next;
  }
  return 0;
}

function cloneAstSubst(nodePtr: usize, bindings: usize, depth: i32): usize {
  if (nodePtr == 0 || depth > 96) return 0;
  let src: AstNode = nodePtr as AstNode;
  if (src.kind == NK_TYPE_NAMED) {
    let boundTy: usize = findMonoBinding(bindings, src.namePtr, src.nameLen);
    if (boundTy != 0 && src.firstChild == 0) {
      return cloneAstSubst(boundTy, 0, depth + 1);
    }
  } else if (src.kind == NK_IDENT) {
    let boundVal: usize = findMonoBinding(bindings, src.namePtr, src.nameLen);
    if (boundVal != 0 && (boundVal as AstNode).kind == NK_INT) {
      return cloneAstSubst(boundVal, 0, depth + 1);
    }
  }
  let dstPtr: usize = newNode(src.kind, src.line, src.col);
  let dst: AstNode = dstPtr as AstNode;
  dst.op = src.op;
  dst.intVal = src.intVal;
  dst.intVal64 = src.intVal64;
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
    ch = (ch as AstNode).next;
  }
  return dstPtr;
}

function buildBindings(paramHead: usize, argHead: usize): usize {
  let head: usize = 0;
  let p: usize = paramHead;
  let a: usize = argHead;
  while (p != 0 && a != 0) {
    let pn: AstNode = p as AstNode;
    let bp: usize = alloc(sizeof(MonoBinding));
    let b: MonoBinding = bp as MonoBinding;
    b.paramPtr = pn.namePtr;
    b.paramLen = pn.nameLen;
    b.typeNode = a;
    b.next = head;
    head = bp;
    p = pn.next;
    a = (a as AstNode).next;
  }
  return head;
}

function findGenericDecl(progPtr: usize, kindA: i32, kindB: i32, namePtr: usize, nameLen: i32): usize {
  let cur: usize = (progPtr as AstNode).firstChild;
  while (cur != 0) {
    let d: AstNode = cur as AstNode;
    if ((d.kind == kindA || d.kind == kindB) && d.left != 0 && sliceEq(d.namePtr, d.nameLen, namePtr, nameLen)) {
      return cur;
    }
    cur = d.next;
  }
  return 0;
}

@unsafe
function rewriteReceiverType(fnPtr: usize, newNamePtr: usize, newNameLen: i32): void {
  let f: AstNode = fnPtr as AstNode;
  let p: usize = f.firstChild;
  if (p != 0) {
    let pn: AstNode = p as AstNode;
    if (
      pn.nameLen == 4 &&
      load<u8>(pn.namePtr) == 115 &&
      load<u8>(pn.namePtr + 1) == 101 &&
      load<u8>(pn.namePtr + 2) == 108 &&
      load<u8>(pn.namePtr + 3) == 102 &&
      pn.typeNode != 0
    ) {
      let tn: AstNode = pn.typeNode as AstNode;
      tn.namePtr = newNamePtr;
      tn.nameLen = newNameLen;
      tn.firstChild = 0;
    }
  }
}

@unsafe
function hasStructMethod(progPtr: usize, tyPtr: usize, tyLen: i32, mPtr: usize, mLen: i32): bool {
  let c: usize = (progPtr as AstNode).firstChild;
  let needLen: i32 = tyLen + 1 + mLen;
  while (c != 0) {
    let d: AstNode = c as AstNode;
    if (d.kind == NK_FN && d.nameLen == needLen) {
      let ok: bool = true;
      for (let i: i32 = 0; i < tyLen; i++) {
        if (load<u8>(d.namePtr + (i as usize)) != load<u8>(tyPtr + (i as usize))) { ok = false; break; }
      }
      if (ok && load<u8>(d.namePtr + (tyLen as usize)) == 95) {
        let off: i32 = tyLen + 1;
        for (let j: i32 = 0; j < mLen; j++) {
          if (load<u8>(d.namePtr + ((off + j) as usize)) != load<u8>(mPtr + (j as usize))) { ok = false; break; }
        }
        if (ok) return true;
      }
    }
    c = d.next;
  }
  return false;
}

@unsafe
function hasTraitImplMethod(progPtr: usize, trPtr: usize, trLen: i32, tyPtr: usize, tyLen: i32): bool {
  let c: usize = (progPtr as AstNode).firstChild;
  let needPrefixLen: i32 = trLen + 2 + tyLen + 2;
  let ifaceNode: usize = 0;
  while (c != 0) {
    let d: AstNode = c as AstNode;
    if (d.kind == NK_TRAIT && d.nameLen == trLen && sliceEq(d.namePtr, d.nameLen, trPtr, trLen)) {
      ifaceNode = c;
    } else if (d.kind == NK_FN && d.nameLen > needPrefixLen) {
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
  // Structural conformance: every method in the interface exists on the type
  if (ifaceNode != 0) {
    let m: usize = (ifaceNode as AstNode).firstChild;
    while (m != 0) {
      let mn: AstNode = m as AstNode;
      if (mn.kind == NK_FN && mn.nameLen > 0) {
        if (!hasStructMethod(progPtr, tyPtr, tyLen, mn.namePtr, mn.nameLen)) {
          return false;
        }
      }
      m = mn.next;
    }
    return true;
  }
  return false;
}

@unsafe
function verifyTraitBounds(progPtr: usize, tpHead: usize, typeArgs: usize): void {
  let tp: usize = tpHead;
  let ta: usize = typeArgs;
  while (tp != 0 && ta != 0) {
    let tpn: AstNode = tp as AstNode;
    let tan: AstNode = ta as AstNode;
    if (tpn.op != 1 && tpn.typeNode != 0) {
      let bn: AstNode = tpn.typeNode as AstNode;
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
  let g: AstNode = genPtr as AstNode;
  verifyTraitBounds(progPtr, g.left, typeArgs);
  let specPtr: usize = mangleSpecName(g.namePtr, g.nameLen, typeArgs, lenOut);
  let specLen: i32 = load<i32>(lenOut);
  if (!hasMonoSpec(specPtr, specLen)) {
    addMonoSpec(specPtr, specLen);
    gMonoCount += 1;
    let bindings: usize = buildBindings(g.left, typeArgs);
    let cloned: usize = cloneAstSubst(genPtr, bindings, 0);
    let cn: AstNode = cloned as AstNode;
    cn.left = 0;
    cn.next = 0;
    cn.namePtr = specPtr;
    cn.nameLen = specLen;
    let ch: usize = cn.firstChild;
    while (ch != 0) {
      let cNode: AstNode = ch as AstNode;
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
  let g: AstNode = genPtr as AstNode;
  verifyTraitBounds(progPtr, g.left, typeArgs);
  let specPtr: usize = mangleSpecName(g.namePtr, g.nameLen, typeArgs, lenOut);
  let specLen: i32 = load<i32>(lenOut);
  if (!hasMonoSpec(specPtr, specLen)) {
    addMonoSpec(specPtr, specLen);
    gMonoCount += 1;
    let bindings: usize = buildBindings(g.left, typeArgs);
    let cloned: usize = cloneAstSubst(genPtr, bindings, 0);
    let cn: AstNode = cloned as AstNode;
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
  let n: AstNode = nodePtr as AstNode;
  if (n.kind == NK_TYPE_NAMED && n.firstChild != 0) {
    let genSt: usize = findGenericDecl(progPtr, NK_STRUCT, NK_CLASS, n.namePtr, n.nameLen);
    if (genSt != 0) {
      let sPtr: usize = specializeGenericStruct(progPtr, genSt, n.firstChild, lenOut);
      n.namePtr = sPtr;
      n.nameLen = load<i32>(lenOut);
      n.firstChild = 0;
    }
  } else if (n.kind == NK_RECORD_LIT && n.left != 0 && n.extra != 0) {
    let idNode: AstNode = n.left as AstNode;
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
    let callee: AstNode = n.left as AstNode;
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
    ch = (ch as AstNode).next;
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
    let cur: usize = (progPtr as AstNode).firstChild;
    while (cur != 0) {
      let d: AstNode = cur as AstNode;
      if (!((d.kind == NK_FN || d.kind == NK_STRUCT || d.kind == NK_CLASS) && d.left != 0)) {
        visitAndSpecialize(progPtr, cur, lenOut, 0);
      }
      cur = d.next;
    }
  }

  // Unlink generic templates so downstream checker only sees concrete decls
  let prog: AstNode = progPtr as AstNode;
  let prev: usize = 0;
  let cur: usize = prog.firstChild;
  while (cur != 0) {
    let d: AstNode = cur as AstNode;
    let next: usize = d.next;
    if ((d.kind == NK_FN || d.kind == NK_STRUCT || d.kind == NK_CLASS) && d.left != 0) {
      if (prev == 0) prog.firstChild = next;
      else (prev as AstNode).next = next;
    } else {
      prev = cur;
    }
    cur = next;
  }
  return gMonoCount;
}
