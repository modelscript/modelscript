import { SymAnnEntry, SymBlockHeader, SymNode, symLitEq, symStrEq } from "../dsl/sym";
import {
  NK_ASSIGN,
  NK_BINARY,
  NK_BLOCK,
  NK_CALL,
  NK_EXPR_STMT,
  NK_FLOAT,
  NK_FOR_IN,
  NK_IDENT,
  NK_IF,
  NK_INT,
  NK_RANGE,
} from "../stage0/ast";
import {
  TK_EQ,
  TK_EQEQ,
  TK_GT,
  TK_GTE,
  TK_LT,
  TK_LTE,
  TK_MINUS,
  TK_NEQ,
  TK_PLUS,
  TK_SLASH,
  TK_STAR,
} from "../stage0/lexer";

@external("env", "dae_add_var")
declare function dae_add_var(namePtr: usize, nameLen: i32, startVal: f64, isParam: i32): i32;

@external("env", "dae_real")
declare function dae_real(val: f64): i32;

@external("env", "dae_var_expr")
declare function dae_var_expr(namePtr: usize, nameLen: i32): i32;

@external("env", "dae_neg")
declare function dae_neg(inner: i32): i32;

@external("env", "dae_bin")
declare function dae_bin(op: i32, left: i32, right: i32): i32;

@external("env", "dae_der")
declare function dae_der(inner: i32): i32;

@external("env", "dae_eq")
declare function dae_eq(lhs: i32, rhs: i32): void;

struct PropEntry {
  entPtr: usize;
  entLen: i32;
  propPtr: usize;
  propLen: i32;
  typePtr: usize;
  typeLen: i32;
  defaultVal: f64;
}

function strEq(aPtr: usize, aLen: i32, bPtr: usize, bLen: i32): bool {
  return symStrEq(aPtr, aLen, bPtr, bLen);
}

function isEquationBlk(ptr: usize, len: i32): bool {
  if (len != 8) return false;
  return (
    load<u8>(ptr) == 101 &&
    load<u8>(ptr + 1) == 113 &&
    load<u8>(ptr + 2) == 117 &&
    load<u8>(ptr + 3) == 97 &&
    load<u8>(ptr + 4) == 116 &&
    load<u8>(ptr + 5) == 105 &&
    load<u8>(ptr + 6) == 111 &&
    load<u8>(ptr + 7) == 110
  );
}

function isDerName(ptr: usize, len: i32): bool {
  if (len != 3) return false;
  return load<u8>(ptr) == 100 && load<u8>(ptr + 1) == 101 && load<u8>(ptr + 2) == 114;
}

function isConnectName(ptr: usize, len: i32): bool {
  if (len != 7) return false;
  return (
    load<u8>(ptr) == 99 && load<u8>(ptr + 1) == 111 && load<u8>(ptr + 2) == 110 &&
    load<u8>(ptr + 3) == 110 && load<u8>(ptr + 4) == 101 && load<u8>(ptr + 5) == 99 &&
    load<u8>(ptr + 6) == 116
  );
}

let tmpNamePtr: usize = 0;

function makePinVarExpr(pinPtr: usize, pinLen: i32, suffixChar: i32): i32 {
  if (tmpNamePtr == 0) {
    tmpNamePtr = (memory.grow(1) as usize) << 16;
  }
  let i: i32 = 0;
  while (i < pinLen) {
    store<u8>(tmpNamePtr + (i as usize), load<u8>(pinPtr + (i as usize)));
    i += 1;
  }
  store<u8>(tmpNamePtr + (pinLen as usize), 95); // '_'
  store<u8>(tmpNamePtr + ((pinLen + 1) as usize), suffixChar as u8);
  let totalLen: i32 = pinLen + 2;
  dae_add_var(tmpNamePtr, totalLen, 0.0, 0);
  return dae_var_expr(tmpNamePtr, totalLen);
}

function qtyUnitScale(uPtr: usize, uLen: i32): f64 {
  if (symLitEq(uPtr, uLen, "kV" as usize)) return 1.0e3;
  if (symLitEq(uPtr, uLen, "MV" as usize)) return 1.0e6;
  if (symLitEq(uPtr, uLen, "mV" as usize)) return 1.0e-3;
  if (symLitEq(uPtr, uLen, "kA" as usize)) return 1.0e3;
  if (symLitEq(uPtr, uLen, "mA" as usize)) return 1.0e-3;
  if (symLitEq(uPtr, uLen, "us" as usize)) return 1.0e-6;
  if (symLitEq(uPtr, uLen, "ms" as usize)) return 1.0e-3;
  if (symLitEq(uPtr, uLen, "mOhm" as usize)) return 1.0e-3;
  if (symLitEq(uPtr, uLen, "kOhm" as usize)) return 1.0e3;
  if (symLitEq(uPtr, uLen, "mH" as usize)) return 1.0e-3;
  if (symLitEq(uPtr, uLen, "uH" as usize)) return 1.0e-6;
  if (symLitEq(uPtr, uLen, "uF" as usize)) return 1.0e-6;
  if (symLitEq(uPtr, uLen, "nF" as usize)) return 1.0e-9;
  if (symLitEq(uPtr, uLen, "deg" as usize)) return 3.141592653589793 / 180.0;
  if (symLitEq(uPtr, uLen, "MVA" as usize)) return 1.0e6;
  return 1.0;
}

function evalQtyCall(callNode: SymNode): f64 {
  if (callNode.leftPtr == 0) return 0.0;
  let numN: SymNode = callNode.leftPtr as SymNode;
  let v: f64 = numN.floatVal if numN.kind == 42 else ((numN.intVal as f64) if numN.kind == 30 else 0.0);
  if (numN.nextPtr != 0) {
    let unitN: SymNode = numN.nextPtr as SymNode;
    v *= qtyUnitScale(unitN.namePtr, unitN.nameLen);
  }
  return v;
}

function lowerSymExpr(nodePtr: usize): i32 {
  if (nodePtr == 0) return -1;
  let n: SymNode = nodePtr as SymNode;
  let k: i32 = n.kind;

  // NK_FLOAT (42)
  if (k == 42) {
    return dae_real(n.floatVal);
  }
  // NK_INT (30)
  if (k == 30) {
    return dae_real(n.intVal as f64);
  }
  // NK_IDENT (33)
  if (k == 33) {
    dae_add_var(n.namePtr, n.nameLen, 0.0, 0);
    return dae_var_expr(n.namePtr, n.nameLen);
  }
  // NK_UNARY (34), TK_MINUS (51)
  if (k == 34 && n.op == 51) {
    let inner: i32 = lowerSymExpr(n.leftPtr);
    return dae_neg(inner);
  }
  // NK_BINARY (35)
  if (k == 35) {
    let l: i32 = lowerSymExpr(n.leftPtr);
    let r: i32 = lowerSymExpr(n.rightPtr);
    return dae_bin(n.op, l, r);
  }
  // NK_CALL (37)
  if (k == 37) {
    if (isDerName(n.namePtr, n.nameLen)) {
      let arg: i32 = lowerSymExpr(n.leftPtr);
      return dae_der(arg);
    }
    if (symLitEq(n.namePtr, n.nameLen, "__qty" as usize)) {
      return dae_real(evalQtyCall(n));
    }
  }
  return -1;
}

export function lowerToDae(symPtr: usize, symCount: i32, targetPtr: usize, targetLen: i32): i32 {
  let eqCount: i32 = 0;
  let i: i32 = 0;
  while (i < symCount) {
    let hdr: SymBlockHeader = (symPtr + ((i * 24) as usize)) as SymBlockHeader;
    if (strEq(hdr.entPtr, hdr.entLen, targetPtr, targetLen) && isEquationBlk(hdr.blkPtr, hdr.blkLen)) {
      let cur: usize = hdr.firstExpr;
      while (cur != 0) {
        let eqNode: SymNode = cur as SymNode;
        // NK_ASSIGN (36) with TK_EQ (55)
        if (eqNode.kind == 36 && eqNode.op == 55) {
          let lhs: i32 = lowerSymExpr(eqNode.leftPtr);
          let rhs: i32 = lowerSymExpr(eqNode.rightPtr);
          dae_eq(lhs, rhs);
          eqCount += 1;
        } else if (eqNode.kind == 37 && isConnectName(eqNode.namePtr, eqNode.nameLen)) {
          // N-ary connect(p1, p2, ...): emit p1.v = pk.v and sum(pk.i) = 0.0
          let argA: SymNode = eqNode.leftPtr as SymNode;
          let curPtr: usize = argA.nextPtr;
          let av: i32 = makePinVarExpr(argA.namePtr, argA.nameLen, 118); // 'v'
          let sumI: i32 = makePinVarExpr(argA.namePtr, argA.nameLen, 105); // 'i'
          while (curPtr != 0) {
            let argB: SymNode = curPtr as SymNode;
            let bv: i32 = makePinVarExpr(argB.namePtr, argB.nameLen, 118);
            dae_eq(av, bv);
            eqCount += 1;
            let bi: i32 = makePinVarExpr(argB.namePtr, argB.nameLen, 105);
            sumI = dae_bin(50, sumI, bi); // TK_PLUS = 50
            curPtr = argB.nextPtr;
          }
          let zero: i32 = dae_real(0.0);
          dae_eq(sumI, zero);
          eqCount += 1;
        } else if (eqNode.kind == NK_IF && eqNode.rightPtr != 0) {
          let wCur: usize = eqNode.rightPtr;
          while (wCur != 0) {
            let wn: SymNode = wCur as SymNode;
            if (wn.kind == 36 && wn.op == 55) {
              dae_eq(lowerSymExpr(wn.leftPtr), lowerSymExpr(wn.rightPtr));
              eqCount += 1;
            }
            wCur = wn.nextPtr;
          }
        }
        cur = eqNode.nextPtr;
      }
    }
    i += 1;
  }
  return eqCount;
}

let scratchPtr: usize = 0;
let scratchOffset: i32 = 0;

function ensureScratch(): void {
  if (scratchPtr == 0) {
    scratchPtr = (memory.grow(1) as usize) << 16;
    scratchOffset = 0;
  }
}

function allocScratch(bytes: i32): usize {
  ensureScratch();
  if (scratchOffset + bytes > 65536) scratchOffset = 0;
  let p: usize = scratchPtr + (scratchOffset as usize);
  scratchOffset += bytes;
  return p;
}

function hasModelDef(
  propPtr: usize,
  propCount: i32,
  symPtr: usize,
  symCount: i32,
  annPtr: usize,
  annCount: i32,
  namePtr: usize,
  nameLen: i32
): bool {
  if (nameLen <= 0) return false;
  let i: i32 = 0;
  while (i < symCount) {
    let hdr: SymBlockHeader = (symPtr + ((i * 24) as usize)) as SymBlockHeader;
    if (strEq(hdr.entPtr, hdr.entLen, namePtr, nameLen)) return true;
    i += 1;
  }
  let j: i32 = 0;
  while (j < propCount) {
    let pr: PropEntry = (propPtr + ((j * 32) as usize)) as PropEntry;
    if (strEq(pr.entPtr, pr.entLen, namePtr, nameLen)) return true;
    j += 1;
  }
  let k: i32 = 0;
  while (k < annCount) {
    let ae: SymAnnEntry = (annPtr + ((k * 48) as usize)) as SymAnnEntry;
    if (ae.targetKind == 4 && strEq(ae.entPtr, ae.entLen, namePtr, nameLen)) return true;
    k += 1;
  }
  return false;
}

function findExtendsBase(annPtr: usize, annCount: i32, entPtr: usize, entLen: i32): usize {
  let k: i32 = 0;
  while (k < annCount) {
    let ae: SymAnnEntry = (annPtr + ((k * 48) as usize)) as SymAnnEntry;
    if (ae.targetKind == 4 && strEq(ae.entPtr, ae.entLen, entPtr, entLen)) {
      return annPtr + ((k * 48) as usize);
    }
    k += 1;
  }
  return 0;
}

function isParamAnn(ptr: usize, len: i32): bool {
  // "parameter" (9) or "constant" (8)
  if (len == 9) {
    return load<u8>(ptr) == 112 && load<u8>(ptr + 1) == 97 && load<u8>(ptr + 2) == 114 &&
      load<u8>(ptr + 3) == 97 && load<u8>(ptr + 4) == 109 && load<u8>(ptr + 5) == 101 &&
      load<u8>(ptr + 6) == 116 && load<u8>(ptr + 7) == 101 && load<u8>(ptr + 8) == 114;
  }
  if (len == 8) {
    return load<u8>(ptr) == 99 && load<u8>(ptr + 1) == 111 && load<u8>(ptr + 2) == 110 &&
      load<u8>(ptr + 3) == 115 && load<u8>(ptr + 4) == 116 && load<u8>(ptr + 5) == 97 &&
      load<u8>(ptr + 6) == 110 && load<u8>(ptr + 7) == 116;
  }
  return false;
}

function isContAnn(ptr: usize, len: i32): bool {
  // "flow" (4), "across" (6), "stream" (6), "discrete" (8)
  if (len == 4) {
    return load<u8>(ptr) == 102 && load<u8>(ptr + 1) == 108 && load<u8>(ptr + 2) == 111 && load<u8>(ptr + 3) == 119;
  }
  if (len == 6) {
    if (load<u8>(ptr) == 97 && load<u8>(ptr + 1) == 99 && load<u8>(ptr + 2) == 114 &&
        load<u8>(ptr + 3) == 111 && load<u8>(ptr + 4) == 115 && load<u8>(ptr + 5) == 115) return true;
    return load<u8>(ptr) == 115 && load<u8>(ptr + 1) == 116 && load<u8>(ptr + 2) == 114 &&
      load<u8>(ptr + 3) == 101 && load<u8>(ptr + 4) == 97 && load<u8>(ptr + 5) == 109;
  }
  if (len == 8) {
    return load<u8>(ptr) == 100 && load<u8>(ptr + 1) == 105 && load<u8>(ptr + 2) == 115 &&
      load<u8>(ptr + 3) == 99 && load<u8>(ptr + 4) == 114 && load<u8>(ptr + 5) == 101 &&
      load<u8>(ptr + 6) == 116 && load<u8>(ptr + 7) == 101;
  }
  return false;
}

function hasPropAnnKind(
  annPtr: usize,
  annCount: i32,
  entPtr: usize,
  entLen: i32,
  propPtr: usize,
  propLen: i32,
  wantParam: bool
): bool {
  let k: i32 = 0;
  while (k < annCount) {
    let ae: SymAnnEntry = (annPtr + ((k * 48) as usize)) as SymAnnEntry;
    if (
      ae.targetKind == 2 &&
      strEq(ae.entPtr, ae.entLen, entPtr, entLen) &&
      strEq(ae.targetPtr, ae.targetLen, propPtr, propLen) &&
      (isParamAnn(ae.annPtr, ae.annLen) if wantParam else isContAnn(ae.annPtr, ae.annLen))
    ) {
      return true;
    }
    k += 1;
  }
  let baseAnnPtr: usize = findExtendsBase(annPtr, annCount, entPtr, entLen);
  if (baseAnnPtr != 0) {
    let baseAe: SymAnnEntry = baseAnnPtr as SymAnnEntry;
    return hasPropAnnKind(annPtr, annCount, baseAe.targetPtr, baseAe.targetLen, propPtr, propLen, wantParam);
  }
  return false;
}

function writePrefixed(dst: usize, prefixPtr: usize, prefixLen: i32, namePtr: usize, nameLen: i32): i32 {
  let pos: i32 = 0;
  let i: i32 = 0;
  while (i < prefixLen) {
    store<u8>(dst + (pos as usize), load<u8>(prefixPtr + (i as usize)));
    pos += 1;
    i += 1;
  }
  let j: i32 = 0;
  while (j < nameLen) {
    store<u8>(dst + (pos as usize), load<u8>(namePtr + (j as usize)));
    pos += 1;
    j += 1;
  }
  return pos;
}

function flattenNodeName(nodePtr: usize, dst: usize, pos: i32): i32 {
  let n: SymNode = nodePtr as SymNode;
  if (n.kind == 33) {
    // NK_IDENT
    let i: i32 = 0;
    while (i < n.nameLen) {
      store<u8>(dst + (pos as usize), load<u8>(n.namePtr + (i as usize)));
      pos += 1;
      i += 1;
    }
    return pos;
  }
  if (n.kind == 38) {
    // NK_MEMBER (left.name)
    pos = flattenNodeName(n.leftPtr, dst, pos);
    store<u8>(dst + (pos as usize), 95); // '_'
    pos += 1;
    let j: i32 = 0;
    while (j < n.nameLen) {
      store<u8>(dst + (pos as usize), load<u8>(n.namePtr + (j as usize)));
      pos += 1;
      j += 1;
    }
    return pos;
  }
  return pos;
}

function makePrefixedPinVarExpr(nodePtr: usize, prefixPtr: usize, prefixLen: i32, suffixChar: i32): i32 {
  let buf: usize = allocScratch(256);
  let pos: i32 = 0;
  let i: i32 = 0;
  while (i < prefixLen) {
    store<u8>(buf + (pos as usize), load<u8>(prefixPtr + (i as usize)));
    pos += 1;
    i += 1;
  }
  pos = flattenNodeName(nodePtr, buf, pos);
  store<u8>(buf + (pos as usize), 95); // '_'
  store<u8>(buf + ((pos + 1) as usize), suffixChar as u8);
  let totalLen: i32 = pos + 2;
  dae_add_var(buf, totalLen, 0.0, 0);
  return dae_var_expr(buf, totalLen);
}

let loopVarPtr: usize = 0;
let loopVarLen: i32 = 0;
let loopVarVal: i32 = 0;
let loopVarActive: i32 = 0;

function isDaeSumCall(p: usize, l: i32): bool {
  return l == 3 && load<u8>(p) == 115 && load<u8>(p + 1) == 117 && load<u8>(p + 2) == 109;
}
function isDaeProdCall(p: usize, l: i32): bool {
  return l == 4 && load<u8>(p) == 112 && load<u8>(p + 1) == 114 && load<u8>(p + 2) == 111 && load<u8>(p + 3) == 100;
}

function lowerSymExprPrefixed(nodePtr: usize, prefixPtr: usize, prefixLen: i32): i32 {
  if (nodePtr == 0) return -1;
  let n: SymNode = nodePtr as SymNode;
  let k: i32 = n.kind;
  if (k == 42) return dae_real(n.floatVal);
  if (k == 30) return dae_real(n.intVal as f64);
  if (k == 33 && loopVarActive != 0 && strEq(n.namePtr, n.nameLen, loopVarPtr, loopVarLen)) {
    return dae_real(loopVarVal as f64);
  }
  if (k == 33 || k == 38) {
    let buf: usize = allocScratch(256);
    let pos: i32 = 0;
    let i: i32 = 0;
    while (i < prefixLen) {
      store<u8>(buf + (pos as usize), load<u8>(prefixPtr + (i as usize)));
      pos += 1;
      i += 1;
    }
    pos = flattenNodeName(nodePtr, buf, pos);
    dae_add_var(buf, pos, 0.0, 0);
    return dae_var_expr(buf, pos);
  }
  if (k == 34 && n.op == 51) {
    return dae_neg(lowerSymExprPrefixed(n.leftPtr, prefixPtr, prefixLen));
  }
  if (k == 35) {
    let l: i32 = lowerSymExprPrefixed(n.leftPtr, prefixPtr, prefixLen);
    let r: i32 = lowerSymExprPrefixed(n.rightPtr, prefixPtr, prefixLen);
    return dae_bin(n.op, l, r);
  }
  if (k == 37 && isDerName(n.namePtr, n.nameLen)) {
    return dae_der(lowerSymExprPrefixed(n.leftPtr, prefixPtr, prefixLen));
  }
  if (k == 37 && symLitEq(n.namePtr, n.nameLen, "__qty" as usize)) {
    return dae_real(evalQtyCall(n));
  }
  if (k == 37 && (isDaeSumCall(n.namePtr, n.nameLen) || isDaeProdCall(n.namePtr, n.nameLen)) && n.leftPtr != 0) {
    let isProd: bool = isDaeProdCall(n.namePtr, n.nameLen);
    let a0: SymNode = n.leftPtr as SymNode;
    let a1Ptr: usize = a0.nextPtr;
    let a2Ptr: usize = (a1Ptr as SymNode).nextPtr if a1Ptr != 0 else 0;
    let a3Ptr: usize = (a2Ptr as SymNode).nextPtr if a2Ptr != 0 else 0;
    if (a3Ptr != 0) {
      let loN: SymNode = a1Ptr as SymNode;
      let hiN: SymNode = a2Ptr as SymNode;
      let loV: i32 = loN.intVal if loN.kind == NK_INT else 0;
      let hiV: i32 = hiN.intVal if hiN.kind == NK_INT else 0;
      let prevPtr: usize = loopVarPtr;
      let prevLen: i32 = loopVarLen;
      let prevVal: i32 = loopVarVal;
      let prevAct: i32 = loopVarActive;
      loopVarPtr = a0.namePtr;
      loopVarLen = a0.nameLen;
      loopVarActive = 1;
      let acc: i32 = dae_real(1.0 if isProd else 0.0);
      let idx: i32 = loV;
      while (idx < hiV) {
        loopVarVal = idx;
        let term: i32 = lowerSymExprPrefixed(a3Ptr, prefixPtr, prefixLen);
        acc = dae_bin(52 if isProd else 50, acc, term);
        idx += 1;
      }
      loopVarPtr = prevPtr;
      loopVarLen = prevLen;
      loopVarVal = prevVal;
      loopVarActive = prevAct;
      return acc;
    }
  }
  return -1;
}

function findOverrideVal(
  propPtr: usize,
  propCount: i32,
  ovEntPtr: usize,
  ovEntLen: i32,
  namePtr: usize,
  nameLen: i32,
  fallback: f64
): f64 {
  if (ovEntLen <= 0) return fallback;
  let j: i32 = 0;
  while (j < propCount) {
    let pr: PropEntry = (propPtr + ((j * 32) as usize)) as PropEntry;
    if (strEq(pr.entPtr, pr.entLen, ovEntPtr, ovEntLen) && strEq(pr.propPtr, pr.propLen, namePtr, nameLen)) {
      return pr.defaultVal;
    }
    j += 1;
  }
  return fallback;
}

function exprContainsDerOf(nodePtr: usize, namePtr: usize, nameLen: i32): bool {
  if (nodePtr == 0) return false;
  let n: SymNode = nodePtr as SymNode;
  if (n.kind == 37 && isDerName(n.namePtr, n.nameLen)) {
    let arg: SymNode = n.leftPtr as SymNode;
    if (arg.kind == 33 && strEq(arg.namePtr, arg.nameLen, namePtr, nameLen)) return true;
  }
  if (exprContainsDerOf(n.leftPtr, namePtr, nameLen)) return true;
  if (exprContainsDerOf(n.rightPtr, namePtr, nameLen)) return true;
  return false;
}

function isContinuousVarInEntity(
  symPtr: usize,
  symCount: i32,
  entPtr: usize,
  entLen: i32,
  namePtr: usize,
  nameLen: i32
): bool {
  // Pin variables ending in _v or _i are always continuous
  if (nameLen >= 2 && load<u8>(namePtr + ((nameLen - 2) as usize)) == 95) {
    let ch: u8 = load<u8>(namePtr + ((nameLen - 1) as usize));
    if (ch == 118 || ch == 105) return true; // 'v' or 'i'
  }
  let i: i32 = 0;
  while (i < symCount) {
    let hdr: SymBlockHeader = (symPtr + ((i * 24) as usize)) as SymBlockHeader;
    if (strEq(hdr.entPtr, hdr.entLen, entPtr, entLen) && isEquationBlk(hdr.blkPtr, hdr.blkLen)) {
      let cur: usize = hdr.firstExpr;
      while (cur != 0) {
        let eqNode: SymNode = cur as SymNode;
        if (eqNode.kind == 36 && eqNode.op == 55) {
          let lhs: SymNode = eqNode.leftPtr as SymNode;
          if (lhs.kind == 33 && strEq(lhs.namePtr, lhs.nameLen, namePtr, nameLen)) return true;
          if (exprContainsDerOf(eqNode.leftPtr, namePtr, nameLen)) return true;
          if (exprContainsDerOf(eqNode.rightPtr, namePtr, nameLen)) return true;
        }
        cur = eqNode.nextPtr;
      }
    }
    i += 1;
  }
  return false;
}

function evalSymCond(
  nodePtr: usize,
  propPtr: usize,
  propCount: i32,
  entPtr: usize,
  entLen: i32,
  ovEntPtr: usize,
  ovEntLen: i32
): bool {
  if (nodePtr == 0) return false;
  let n: SymNode = nodePtr as SymNode;
  if (n.kind == 31) return n.intVal != 0; // NK_BOOL
  if (n.kind == 30) return n.intVal != 0; // NK_INT
  if (n.kind == 35) {
    let lNode: SymNode = n.leftPtr as SymNode;
    let rNode: SymNode = n.rightPtr as SymNode;
    let lv: f64 = 0.0;
    let rv: f64 = 0.0;
    if (lNode.kind == 42) lv = lNode.floatVal;
    else if (lNode.kind == 30) lv = lNode.intVal as f64;
    else if (lNode.kind == 33) {
      let defL: f64 = findOverrideVal(propPtr, propCount, entPtr, entLen, lNode.namePtr, lNode.nameLen, 0.0);
      lv = findOverrideVal(propPtr, propCount, ovEntPtr, ovEntLen, lNode.namePtr, lNode.nameLen, defL);
    }
    if (rNode.kind == 42) rv = rNode.floatVal;
    else if (rNode.kind == 30) rv = rNode.intVal as f64;
    else if (rNode.kind == 33) {
      let defR: f64 = findOverrideVal(propPtr, propCount, entPtr, entLen, rNode.namePtr, rNode.nameLen, 0.0);
      rv = findOverrideVal(propPtr, propCount, ovEntPtr, ovEntLen, rNode.namePtr, rNode.nameLen, defR);
    }
    if (n.op == 56) return lv == rv;
    if (n.op == 57) return lv != rv;
    if (n.op == 58) return lv < rv;
    if (n.op == 59) return lv <= rv;
    if (n.op == 60) return lv > rv;
    if (n.op == 61) return lv >= rv;
  }
  return false;
}

function evalStaticCond(
  nodePtr: usize,
  propPtr: usize,
  propCount: i32,
  entPtr: usize,
  entLen: i32,
  ovEntPtr: usize,
  ovEntLen: i32
): f64 {
  if (nodePtr == 0) return 0.0;
  let n: SymNode = nodePtr as SymNode;
  if (n.kind == NK_INT) return n.intVal as f64;
  if (n.kind == NK_FLOAT) return n.floatVal;
  if (n.kind == NK_IDENT) {
    let j: i32 = 0;
    while (j < propCount) {
      let pr: PropEntry = (propPtr + ((j * 32) as usize)) as PropEntry;
      if (strEq(pr.entPtr, pr.entLen, entPtr, entLen) && strEq(pr.propPtr, pr.propLen, n.namePtr, n.nameLen)) {
        return findOverrideVal(propPtr, propCount, ovEntPtr, ovEntLen, pr.propPtr, pr.propLen, pr.defaultVal);
      }
      j += 1;
    }
    return 0.0;
  }
  if (n.kind == NK_BINARY) {
    let lv: f64 = evalStaticCond(n.leftPtr, propPtr, propCount, entPtr, entLen, ovEntPtr, ovEntLen);
    let rv: f64 = evalStaticCond(n.rightPtr, propPtr, propCount, entPtr, entLen, ovEntPtr, ovEntLen);
    if (n.op == TK_EQEQ) return 1.0 if lv == rv else 0.0;
    if (n.op == TK_NEQ) return 1.0 if lv != rv else 0.0;
    if (n.op == TK_LT) return 1.0 if lv < rv else 0.0;
    if (n.op == TK_LTE) return 1.0 if lv <= rv else 0.0;
    if (n.op == TK_GT) return 1.0 if lv > rv else 0.0;
    if (n.op == TK_GTE) return 1.0 if lv >= rv else 0.0;
    if (n.op == TK_PLUS) return lv + rv;
    if (n.op == TK_MINUS) return lv - rv;
    if (n.op == TK_STAR) return lv * rv;
    if (n.op == TK_SLASH) return lv / rv;
  }
  return 0.0;
}

function isFlowAnnName(p: usize, l: i32): bool {
  return l == 4 && load<u8>(p) == 102 && load<u8>(p + 1) == 108 && load<u8>(p + 2) == 111 && load<u8>(p + 3) == 119;
}

function isAcrossAnnName(p: usize, l: i32): bool {
  if (l == 6) {
    return load<u8>(p) == 97 && load<u8>(p + 1) == 99 && load<u8>(p + 2) == 114 &&
      load<u8>(p + 3) == 111 && load<u8>(p + 4) == 115 && load<u8>(p + 5) == 115;
  }
  if (l == 9) {
    return load<u8>(p) == 112 && load<u8>(p + 1) == 111 && load<u8>(p + 2) == 116 &&
      load<u8>(p + 3) == 101 && load<u8>(p + 4) == 110 && load<u8>(p + 5) == 116 &&
      load<u8>(p + 6) == 105 && load<u8>(p + 7) == 97 && load<u8>(p + 8) == 108;
  }
  return false;
}

function makePrefixedPinFieldExpr(
  nodePtr: usize,
  prefixPtr: usize,
  prefixLen: i32,
  fldPtr: usize,
  fldLen: i32
): i32 {
  let buf: usize = allocScratch(256);
  let pos: i32 = 0;
  let i: i32 = 0;
  while (i < prefixLen) {
    store<u8>(buf + (pos as usize), load<u8>(prefixPtr + (i as usize)));
    pos += 1;
    i += 1;
  }
  pos = flattenNodeName(nodePtr, buf, pos);
  store<u8>(buf + (pos as usize), 95); // '_'
  pos += 1;
  i = 0;
  while (i < fldLen) {
    store<u8>(buf + (pos as usize), load<u8>(fldPtr + (i as usize)));
    pos += 1;
    i += 1;
  }
  dae_add_var(buf, pos, 0.0, 0);
  return dae_var_expr(buf, pos);
}

function emitConnectEqs(
  argAPtr: usize,
  argBPtr: usize,
  propPtr: usize,
  propCount: i32,
  annPtr: usize,
  annCount: i32,
  entPtr: usize,
  entLen: i32,
  prefixPtr: usize,
  prefixLen: i32
): i32 {
  // Check if pinA's connector type has @flow / @across annotations
  let aNode: SymNode = argAPtr as SymNode;
  if (annCount > 0 && aNode.kind == NK_IDENT) {
    let j: i32 = 0;
    while (j < propCount) {
      let pr: PropEntry = (propPtr + ((j * 32) as usize)) as PropEntry;
      if (strEq(pr.entPtr, pr.entLen, entPtr, entLen) && strEq(pr.propPtr, pr.propLen, aNode.namePtr, aNode.nameLen) && pr.typeLen > 0) {
        let emitted: i32 = 0;
        let k: i32 = 0;
        while (k < annCount) {
          let ae: SymAnnEntry = (annPtr + ((k * 48) as usize)) as SymAnnEntry;
          if (ae.targetKind == 2 && strEq(ae.entPtr, ae.entLen, pr.typePtr, pr.typeLen)) {
            if (isAcrossAnnName(ae.annPtr, ae.annLen)) {
              let av: i32 = makePrefixedPinFieldExpr(argAPtr, prefixPtr, prefixLen, ae.targetPtr, ae.targetLen);
              let bv: i32 = makePrefixedPinFieldExpr(argBPtr, prefixPtr, prefixLen, ae.targetPtr, ae.targetLen);
              dae_eq(av, bv);
              emitted += 1;
            } else if (isFlowAnnName(ae.annPtr, ae.annLen)) {
              let ai: i32 = makePrefixedPinFieldExpr(argAPtr, prefixPtr, prefixLen, ae.targetPtr, ae.targetLen);
              let bi: i32 = makePrefixedPinFieldExpr(argBPtr, prefixPtr, prefixLen, ae.targetPtr, ae.targetLen);
              dae_eq(dae_bin(50, ai, bi), dae_real(0.0));
              emitted += 1;
            }
          }
          k += 1;
        }
        if (emitted > 0) return emitted;
      }
      j += 1;
    }
  }
  let av: i32 = makePrefixedPinVarExpr(argAPtr, prefixPtr, prefixLen, 118); // 'v'
  let bv: i32 = makePrefixedPinVarExpr(argBPtr, prefixPtr, prefixLen, 118);
  dae_eq(av, bv);
  let ai: i32 = makePrefixedPinVarExpr(argAPtr, prefixPtr, prefixLen, 105); // 'i'
  let bi: i32 = makePrefixedPinVarExpr(argBPtr, prefixPtr, prefixLen, 105);
  dae_eq(dae_bin(50, ai, bi), dae_real(0.0));
  return 2;
}

function lowerEqStmtList(
  firstStmt: usize,
  propPtr: usize,
  propCount: i32,
  annPtr: usize,
  annCount: i32,
  entPtr: usize,
  entLen: i32,
  prefixPtr: usize,
  prefixLen: i32,
  ovEntPtr: usize,
  ovEntLen: i32
): i32 {
  let eqCount: i32 = 0;
  let cur: usize = firstStmt;
  while (cur != 0) {
    let eqNode: SymNode = cur as SymNode;
    if (eqNode.kind == 20) {
      // NK_BLOCK
      eqCount += lowerEqStmtList(eqNode.leftPtr, propPtr, propCount, annPtr, annCount, entPtr, entLen, prefixPtr, prefixLen, ovEntPtr, ovEntLen);
    } else if (eqNode.kind == 23) {
      // NK_IF: evaluate constant/parameter condition
      if (evalSymCond(eqNode.leftPtr, propPtr, propCount, entPtr, entLen, ovEntPtr, ovEntLen)) {
        eqCount += lowerEqStmtList(eqNode.rightPtr, propPtr, propCount, annPtr, annCount, entPtr, entLen, prefixPtr, prefixLen, ovEntPtr, ovEntLen);
      }
    } else if (eqNode.kind == NK_IF) {
      // Static parameter conditional equation
      let condVal: f64 = evalStaticCond(eqNode.leftPtr, propPtr, propCount, entPtr, entLen, ovEntPtr, ovEntLen);
      if (condVal != 0.0 && eqNode.rightPtr != 0) {
        let th: SymNode = eqNode.rightPtr as SymNode;
        let bodyPtr: usize = th.leftPtr if th.kind == NK_BLOCK else eqNode.rightPtr;
        eqCount += lowerEqStmtList(bodyPtr, propPtr, propCount, annPtr, annCount, entPtr, entLen, prefixPtr, prefixLen, ovEntPtr, ovEntLen);
      }
    } else if (eqNode.kind == NK_FOR_IN && eqNode.leftPtr != 0 && eqNode.rightPtr != 0) {
      let rng: SymNode = eqNode.leftPtr as SymNode;
      if ((rng.kind == NK_RANGE || rng.kind == NK_BINARY) && rng.leftPtr != 0 && rng.rightPtr != 0) {
        let loN: SymNode = rng.leftPtr as SymNode;
        let hiN: SymNode = rng.rightPtr as SymNode;
        let loV: i32 = loN.intVal if loN.kind == NK_INT else 0;
        let hiV: i32 = hiN.intVal if hiN.kind == NK_INT else 0;
        let prevPtr: usize = loopVarPtr;
        let prevLen: i32 = loopVarLen;
        let prevVal: i32 = loopVarVal;
        let prevAct: i32 = loopVarActive;
        loopVarPtr = eqNode.namePtr;
        loopVarLen = eqNode.nameLen;
        loopVarActive = 1;
        let idx: i32 = loV;
        while (idx < hiV) {
          loopVarVal = idx;
          let bodyNode: SymNode = eqNode.rightPtr as SymNode;
          let bodyPtr: usize = bodyNode.leftPtr if bodyNode.kind == NK_BLOCK else eqNode.rightPtr;
          eqCount += lowerEqStmtList(bodyPtr, propPtr, propCount, annPtr, annCount, entPtr, entLen, prefixPtr, prefixLen, ovEntPtr, ovEntLen);
          idx += 1;
        }
        loopVarPtr = prevPtr;
        loopVarLen = prevLen;
        loopVarVal = prevVal;
        loopVarActive = prevAct;
      }
    } else if (eqNode.kind == NK_EXPR_STMT && eqNode.leftPtr != 0) {
      eqCount += lowerEqStmtList(eqNode.leftPtr, propPtr, propCount, annPtr, annCount, entPtr, entLen, prefixPtr, prefixLen, ovEntPtr, ovEntLen);
    } else if (eqNode.kind == NK_ASSIGN && eqNode.op == TK_EQ) {
      let lhs: i32 = lowerSymExprPrefixed(eqNode.leftPtr, prefixPtr, prefixLen);
      let rhs: i32 = lowerSymExprPrefixed(eqNode.rightPtr, prefixPtr, prefixLen);
      dae_eq(lhs, rhs);
      eqCount += 1;
    } else if (eqNode.kind == NK_CALL && isConnectName(eqNode.namePtr, eqNode.nameLen)) {
      let argAPtr: usize = eqNode.leftPtr;
      let argBPtr: usize = (argAPtr as SymNode).nextPtr;
      eqCount += emitConnectEqs(argAPtr, argBPtr, propPtr, propCount, annPtr, annCount, entPtr, entLen, prefixPtr, prefixLen);
    }
    cur = eqNode.nextPtr;
  }
  return eqCount;
}

function lowerEntityRecursive(
  propPtr: usize,
  propCount: i32,
  symPtr: usize,
  symCount: i32,
  annPtr: usize,
  annCount: i32,
  entPtr: usize,
  entLen: i32,
  prefixPtr: usize,
  prefixLen: i32,
  ovEntPtr: usize,
  ovEntLen: i32
): i32 {
  let eqCount: i32 = 0;

  // 1. Register scalar properties and recursively flatten sub-component properties
  let j: i32 = 0;
  while (j < propCount) {
    let pr: PropEntry = (propPtr + ((j * 32) as usize)) as PropEntry;
    if (strEq(pr.entPtr, pr.entLen, entPtr, entLen)) {
      if (hasModelDef(propPtr, propCount, symPtr, symCount, annPtr, annCount, pr.typePtr, pr.typeLen)) {
        let subPrefix: usize = allocScratch(256);
        let subLen: i32 = writePrefixed(subPrefix, prefixPtr, prefixLen, pr.propPtr, pr.propLen);
        store<u8>(subPrefix + (subLen as usize), 95); // '_'
        subLen += 1;

        let baseOvPtr: usize = ovEntPtr if ovEntLen > 0 else entPtr;
        let baseOvLen: i32 = ovEntLen if ovEntLen > 0 else entLen;
        let childOvLen: i32 = baseOvLen + 1 + pr.propLen;
        let childOvPtr: usize = allocScratch(childOvLen);
        writePrefixed(childOvPtr, baseOvPtr, baseOvLen, pr.propPtr, pr.propLen);
        let k: i32 = pr.propLen - 1;
        while (k >= 0) {
          store<u8>(childOvPtr + ((baseOvLen + 1 + k) as usize), load<u8>(pr.propPtr + (k as usize)));
          k -= 1;
        }
        store<u8>(childOvPtr + (baseOvLen as usize), 46); // '.'
        eqCount += lowerEntityRecursive(
          propPtr, propCount, symPtr, symCount, annPtr, annCount,
          pr.typePtr, pr.typeLen, subPrefix, subLen, childOvPtr, childOvLen
        );
      } else {
        let varBuf: usize = allocScratch(256);
        let varLen: i32 = writePrefixed(varBuf, prefixPtr, prefixLen, pr.propPtr, pr.propLen);
        let val: f64 = findOverrideVal(propPtr, propCount, ovEntPtr, ovEntLen, pr.propPtr, pr.propLen, pr.defaultVal);
        let isParam: i32 = 0;
        if (hasPropAnnKind(annPtr, annCount, entPtr, entLen, pr.propPtr, pr.propLen, true)) {
          isParam = 1;
        } else if (hasPropAnnKind(annPtr, annCount, entPtr, entLen, pr.propPtr, pr.propLen, false)) {
          isParam = 0;
        } else {
          let isCont: bool = isContinuousVarInEntity(symPtr, symCount, entPtr, entLen, pr.propPtr, pr.propLen);
          isParam = 0 if isCont else 1;
        }
        dae_add_var(varBuf, varLen, val, isParam);
      }
    }
    j += 1;
  }

  // 2. Lower all equation blocks belonging to this entity with prefix
  let i: i32 = 0;
  while (i < symCount) {
    let hdr: SymBlockHeader = (symPtr + ((i * 24) as usize)) as SymBlockHeader;
    if (strEq(hdr.entPtr, hdr.entLen, entPtr, entLen) && isEquationBlk(hdr.blkPtr, hdr.blkLen)) {
      eqCount += lowerEqStmtList(hdr.firstExpr, propPtr, propCount, annPtr, annCount, entPtr, entLen, prefixPtr, prefixLen, ovEntPtr, ovEntLen);
    }
    i += 1;
  }
  return eqCount;
}

export function lowerHierarchicalToDaeEx(
  propPtr: usize,
  propCount: i32,
  symPtr: usize,
  symCount: i32,
  annPtr: usize,
  annCount: i32,
  targetPtr: usize,
  targetLen: i32
): i32 {
  return lowerEntityRecursive(propPtr, propCount, symPtr, symCount, annPtr, annCount, targetPtr, targetLen, 0, 0, 0, 0);
}

export function lowerHierarchicalToDae(
  propPtr: usize,
  propCount: i32,
  symPtr: usize,
  symCount: i32,
  targetPtr: usize,
  targetLen: i32
): i32 {
  return lowerEntityRecursive(propPtr, propCount, symPtr, symCount, 0, 0, targetPtr, targetLen, 0, 0, 0, 0);
}

function kEmitByte(outBufPtr: usize, maxCap: i32, pos: i32, b: i32): i32 {
  if (pos < maxCap) {
    store<u8>(outBufPtr + (pos as usize), b as u8);
  }
  return pos + 1;
}

function kEmitStr(outBufPtr: usize, maxCap: i32, pos: i32, s: ptr<u8>): i32 {
  let i: i32 = 0;
  while (s[i] != 0) {
    pos = kEmitByte(outBufPtr, maxCap, pos, s[i] as i32);
    i += 1;
  }
  return pos;
}

function kEmitLine(outBufPtr: usize, maxCap: i32, pos: i32, s: ptr<u8>): i32 {
  pos = kEmitStr(outBufPtr, maxCap, pos, s);
  return kEmitByte(outBufPtr, maxCap, pos, 10);
}

function kEmitI32(outBufPtr: usize, maxCap: i32, pos: i32, val: i32): i32 {
  if (val == 0) {
    return kEmitByte(outBufPtr, maxCap, pos, 48);
  }
  let v: i32 = val;
  if (v < 0) {
    pos = kEmitByte(outBufPtr, maxCap, pos, 45);
    v = -v;
  }
  let digits: ptr<u8> = allocScratch(16) as ptr<u8>;
  let n: i32 = 0;
  while (v > 0) {
    digits[n] = (48 + (v % 10)) as u8;
    v = v / 10;
    n += 1;
  }
  while (n > 0) {
    n -= 1;
    pos = kEmitByte(outBufPtr, maxCap, pos, digits[n] as i32);
  }
  return pos;
}

export function emitBatchedDaeGpuKernel(nVars: i32, dt: f64, steps: i32, outBufPtr: usize, maxCap: i32): i32 {
  if (nVars <= 0 || steps <= 0 || !(dt > 0.0) || outBufPtr == 0 || maxCap <= 0) {
    return -1;
  }
  let dtQ14: i32 = (dt * 16384.0) as i32;
  if (dtQ14 < 1) dtQ14 = 1;
  if (dtQ14 > 65536) dtQ14 = 65536;

  let pos: i32 = 0;
  pos = kEmitLine(outBufPtr, maxCap, pos, "@kernel(64)");
  pos = kEmitLine(outBufPtr, maxCap, pos, "export function batched_dae_kernel(): void {");
  pos = kEmitLine(outBufPtr, maxCap, pos, "  let tid: i32 = thread_id_x();");
  pos = kEmitLine(outBufPtr, maxCap, pos, "  let localIdx: i32 = local_id_x();");
  pos = kEmitStr(outBufPtr, maxCap, pos, "  let dtQ14: i32 = ");
  pos = kEmitI32(outBufPtr, maxCap, pos, dtQ14);
  pos = kEmitLine(outBufPtr, maxCap, pos, ";");
  pos = kEmitLine(outBufPtr, maxCap, pos, "  let denomQ14: i32 = 16384 + dtQ14;");
  pos = kEmitLine(outBufPtr, maxCap, pos, "  let acc: i32 = 0;");
  pos = kEmitStr(outBufPtr, maxCap, pos, "  for (let v: i32 = 0; v < ");
  pos = kEmitI32(outBufPtr, maxCap, pos, nVars);
  pos = kEmitLine(outBufPtr, maxCap, pos, "; v = v + 1) {");
  pos = kEmitLine(outBufPtr, maxCap, pos, "    let x: i32 = 16384 + (((tid & 15) + (v & 7)) * 64);");
  pos = kEmitStr(outBufPtr, maxCap, pos, "    for (let s: i32 = 0; s < ");
  pos = kEmitI32(outBufPtr, maxCap, pos, steps);
  pos = kEmitLine(outBufPtr, maxCap, pos, "; s = s + 1) {");
  pos = kEmitLine(outBufPtr, maxCap, pos, "      x = (x * 16384) / denomQ14;");
  pos = kEmitLine(outBufPtr, maxCap, pos, "      workgroupStoreF32(localIdx, (x as f32) / (16384.0 as f32));");
  pos = kEmitLine(outBufPtr, maxCap, pos, "      workgroup_barrier();");
  pos = kEmitLine(outBufPtr, maxCap, pos, "      let diag: i32 = workgroupLoadF32(localIdx) as i32;");
  pos = kEmitLine(outBufPtr, maxCap, pos, "      acc = acc + diag;");
  pos = kEmitLine(outBufPtr, maxCap, pos, "    }");
  pos = kEmitLine(outBufPtr, maxCap, pos, "    acc = acc + x;");
  pos = kEmitLine(outBufPtr, maxCap, pos, "  }");
  pos = kEmitLine(outBufPtr, maxCap, pos, "  let donePtr: usize = 0 as usize;");
  pos = kEmitLine(outBufPtr, maxCap, pos, "  atomicAdd<i32>(donePtr, 1 + (acc & 0), 3);");
  pos = kEmitLine(outBufPtr, maxCap, pos, "}");

  if (pos > maxCap) return -1;
  if (pos < maxCap) {
    store<u8>(outBufPtr + (pos as usize), 0);
  }
  return pos;
}

export function main(): i32 {
  return 0;
}
