// SPDX-License-Identifier: AGPL-3.0-or-later
// Single-source host+device kernel outlining pass:
// For each `@kernel(...)` function `k(args...)`, preserves `k` intact for GPU backends
// and synthesizes a host-callable CPU grid launcher `k__launch_cpu(gridX: i32, gridY: i32, ...args)`
// so single-source programs can run seamlessly on CPU/WASM when no GPU driver is attached.

import { alloc, sliceEq } from "../../stage0/arena";
import {
  AstNode,
  NK_ANNOTATION,
  NK_CALL,
  NK_EXPR_STMT,
  NK_FN,
  NK_IDENT,
  NK_INT,
  NK_PARAM,
  NK_TYPE_NAMED,
  NK_BLOCK,
  NK_LET,
  NK_BINARY,
  NK_ASSIGN,
  NK_WHILE,
  appendChild,
  newNode,
} from "../../stage0/ast";
import { TK_EQ, TK_LT, TK_PLUSEQ } from "../../stage0/lexer";

let gOutlinedKernelCount: i32 = 0;

export function deviceOutlinedKernelCount(): i32 {
  return gOutlinedKernelCount;
}

function isKernelAnnotated(fnPtr: usize): bool {
  let d: AstNode = fnPtr as AstNode;
  let annPtr: usize = d.typeNode;
  while (annPtr != 0) {
    let ann: AstNode = annPtr as AstNode;
    if (ann.kind == NK_ANNOTATION && sliceEq(ann.namePtr, ann.nameLen, "kernel" as usize, 6)) {
      return true;
    }
    annPtr = ann.next;
  }
  return false;
}

@unsafe
function makeLauncherName(basePtr: usize, baseLen: i32, outLenPtr: usize): usize {
  let sfx: ptr<u8> = "__launch_cpu" as ptr<u8>;
  let sfxLen: i32 = 12;
  let total: i32 = baseLen + sfxLen;
  let buf: usize = alloc(total + 1);
  for (let i: i32 = 0; i < baseLen; i += 1) {
    store<u8>(buf + (i as usize), load<u8>(basePtr + (i as usize)));
  }
  for (let j: i32 = 0; j < sfxLen; j += 1) {
    store<u8>(buf + ((baseLen + j) as usize), sfx[j]);
  }
  store<u8>(buf + (total as usize), 0);
  store<i32>(outLenPtr, total);
  return buf;
}

function cloneTypeRef(srcPtr: usize): usize {
  if (srcPtr == 0) return 0;
  let s: AstNode = srcPtr as AstNode;
  let dstPtr: usize = newNode(s.kind, s.line, s.col);
  let d: AstNode = dstPtr as AstNode;
  d.op = s.op;
  d.intVal = s.intVal;
  d.namePtr = s.namePtr;
  d.nameLen = s.nameLen;
  d.extPtr = s.extPtr;
  d.extLen = s.extLen;
  let ch: usize = s.firstChild;
  while (ch != 0) {
    appendChild(dstPtr, cloneTypeRef(ch));
    ch = (ch as AstNode).next;
  }
  return dstPtr;
}

function makeIntNode(val: i32, line: i32, col: i32): usize {
  let p: usize = newNode(NK_INT, line, col);
  (p as AstNode).intVal = val;
  (p as AstNode).intVal64 = val as i64;
  return p;
}

function makeIdentNode(ptr: usize, len: i32, line: i32, col: i32): usize {
  let p: usize = newNode(NK_IDENT, line, col);
  (p as AstNode).namePtr = ptr;
  (p as AstNode).nameLen = len;
  return p;
}

function makeI32Type(line: i32, col: i32): usize {
  let p: usize = newNode(NK_TYPE_NAMED, line, col);
  (p as AstNode).namePtr = "i32" as usize;
  (p as AstNode).nameLen = 3;
  return p;
}

function hasFnNamed(progPtr: usize, namePtr: usize, nameLen: i32): bool {
  let c: usize = (progPtr as AstNode).firstChild;
  while (c != 0) {
    let d: AstNode = c as AstNode;
    if (d.kind == NK_FN && sliceEq(d.namePtr, d.nameLen, namePtr, nameLen)) return true;
    c = d.next;
  }
  return false;
}

@unsafe
function makeGridLoop(varPtr: usize, varLen: i32, limitPtr: usize, limitLen: i32, bodyStmt: usize, line: i32, col: i32): usize {
  let outerBlk: usize = newNode(NK_BLOCK, line, col);

  let initPtr: usize = newNode(NK_LET, line, col);
  let initN: AstNode = initPtr as AstNode;
  initN.namePtr = varPtr;
  initN.nameLen = varLen;
  initN.typeNode = makeI32Type(line, col);
  initN.right = makeIntNode(0, line, col);
  appendChild(outerBlk, initPtr);

  let whPtr: usize = newNode(NK_WHILE, line, col);
  let wh: AstNode = whPtr as AstNode;
  let condPtr: usize = newNode(NK_BINARY, line, col);
  let condN: AstNode = condPtr as AstNode;
  condN.op = TK_LT;
  condN.left = makeIdentNode(varPtr, varLen, line, col);
  condN.right = makeIdentNode(limitPtr, limitLen, line, col);
  wh.left = condPtr;

  let bodyBlk: usize = newNode(NK_BLOCK, line, col);
  appendChild(bodyBlk, bodyStmt);
  let stepPtr: usize = newNode(NK_ASSIGN, line, col);
  let stepN: AstNode = stepPtr as AstNode;
  stepN.op = TK_PLUSEQ;
  stepN.left = makeIdentNode(varPtr, varLen, line, col);
  stepN.right = makeIntNode(1, line, col);
  let stepEs: usize = newNode(NK_EXPR_STMT, line, col);
  (stepEs as AstNode).left = stepPtr;
  appendChild(bodyBlk, stepEs);
  wh.right = bodyBlk;
  appendChild(outerBlk, whPtr);
  return outerBlk;
}

@unsafe
function buildCpuLauncher(kPtr: usize, outLenPtr: usize): usize {
  let k: AstNode = kPtr as AstNode;
  let lnPtr: usize = makeLauncherName(k.namePtr, k.nameLen, outLenPtr);
  let lnLen: i32 = load<i32>(outLenPtr);

  let fnPtr: usize = newNode(NK_FN, k.line, k.col);
  let fnN: AstNode = fnPtr as AstNode;
  fnN.op = 1; // export
  fnN.namePtr = lnPtr;
  fnN.nameLen = lnLen;
  let voidTy: usize = newNode(NK_TYPE_NAMED, k.line, k.col);
  (voidTy as AstNode).namePtr = "void" as usize;
  (voidTy as AstNode).nameLen = 4;
  fnN.extra = voidTy;

  // Add (gridX: i32, gridY: i32, ...kernelParams)
  let gxParam: usize = newNode(NK_PARAM, k.line, k.col);
  (gxParam as AstNode).namePtr = "_gridX" as usize;
  (gxParam as AstNode).nameLen = 6;
  (gxParam as AstNode).typeNode = makeI32Type(k.line, k.col);
  appendChild(fnPtr, gxParam);

  let gyParam: usize = newNode(NK_PARAM, k.line, k.col);
  (gyParam as AstNode).namePtr = "_gridY" as usize;
  (gyParam as AstNode).nameLen = 6;
  (gyParam as AstNode).typeNode = makeI32Type(k.line, k.col);
  appendChild(fnPtr, gyParam);

  let callPtr: usize = newNode(NK_CALL, k.line, k.col);
  (callPtr as AstNode).left = makeIdentNode(k.namePtr, k.nameLen, k.line, k.col);

  let kp: usize = k.firstChild;
  while (kp != 0) {
    let kpn: AstNode = kp as AstNode;
    let cp: usize = newNode(NK_PARAM, kpn.line, kpn.col);
    (cp as AstNode).namePtr = kpn.namePtr;
    (cp as AstNode).nameLen = kpn.nameLen;
    (cp as AstNode).typeNode = cloneTypeRef(kpn.typeNode);
    appendChild(fnPtr, cp);
    appendChild(callPtr, makeIdentNode(kpn.namePtr, kpn.nameLen, kpn.line, kpn.col));
    kp = kpn.next;
  }

  let esPtr: usize = newNode(NK_EXPR_STMT, k.line, k.col);
  (esPtr as AstNode).left = callPtr;

  let innerLoop: usize = makeGridLoop("_gx" as usize, 3, "_gridX" as usize, 6, esPtr, k.line, k.col);
  let outerLoop: usize = makeGridLoop("_gy" as usize, 3, "_gridY" as usize, 6, innerLoop, k.line, k.col);
  let bodyBlk: usize = newNode(NK_BLOCK, k.line, k.col);
  appendChild(bodyBlk, outerLoop);
  fnN.right = bodyBlk;
  return fnPtr;
}

@unsafe
export function deviceOutlineProgram(progPtr: usize): i32 {
  gOutlinedKernelCount = 0;
  if (progPtr == 0) return 0;
  let lenOut: usize = alloc(4);
  let genHead: usize = 0;
  let genTail: usize = 0;

  let cur: usize = (progPtr as AstNode).firstChild;
  while (cur != 0) {
    let d: AstNode = cur as AstNode;
    if (d.kind == NK_FN && (d.op & 2) == 0 && isKernelAnnotated(cur)) {
      let checkName: usize = makeLauncherName(d.namePtr, d.nameLen, lenOut);
      let checkLen: i32 = load<i32>(lenOut);
      if (!hasFnNamed(progPtr, checkName, checkLen)) {
        let launcher: usize = buildCpuLauncher(cur, lenOut);
        if (genHead == 0) genHead = launcher;
        else (genTail as AstNode).next = launcher;
        genTail = launcher;
        gOutlinedKernelCount += 1;
      }
    }
    cur = d.next;
  }

  let gCur: usize = genHead;
  while (gCur != 0) {
    let gNext: usize = (gCur as AstNode).next;
    (gCur as AstNode).next = 0;
    appendChild(progPtr, gCur);
    gCur = gNext;
  }
  return gOutlinedKernelCount;
}
