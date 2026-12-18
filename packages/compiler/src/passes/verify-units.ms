// SPDX-License-Identifier: AGPL-3.0-or-later
// Compile-time Physical Unit / Dimensional Analysis Pass over @unit("...") & Quantity<T, U>.
import { alloc, host_eprint, sliceEq } from "../../stage0/arena";
import {
  AstNode,
  NK_ANNOTATION,
  NK_ASSIGN,
  NK_BINARY,
  NK_BLOCK,
  NK_CALL,
  NK_ENTITY,
  NK_EXPR_STMT,
  NK_FIELD,
  NK_FLOAT,
  NK_FN,
  NK_IDENT,
  NK_INT,
  NK_LET,
  NK_METACLASS,
  NK_PARAM,
  NK_PROP,
  NK_RETURN,
  NK_SYM_BLOCK,
  NK_TYPE_NAMED,
  NK_UNARY,
} from "../../stage0/ast";
import { TK_EQ, TK_EQEQ, TK_GT, TK_GTE, TK_LT, TK_LTE, TK_MINUS, TK_NEQ, TK_PLUS, TK_SLASH, TK_STAR } from "../../stage0/lexer";

// SI 7-base exponent vector: [L, M, T, I, Theta, N, J]
struct DimVec {
  valid: i32;
  l: i32;
  m: i32;
  t: i32;
  i: i32;
  th: i32;
  n: i32;
  j: i32;
}

struct UnitVar {
  namePtr: usize;
  nameLen: i32;
  dim: DimVec;
}

function makeDim(valid: i32, l: i32, m: i32, t: i32, i: i32, th: i32, n: i32, j: i32): DimVec {
  let d: DimVec = DimVec { valid: valid, l: l, m: m, t: t, i: i, th: th, n: n, j: j };
  return d;
}

function dimsEqual(a: DimVec, b: DimVec): bool {
  return a.l == b.l && a.m == b.m && a.t == b.t && a.i == b.i && a.th == b.th && a.n == b.n && a.j == b.j;
}

function addDims(a: DimVec, b: DimVec, sign: i32): DimVec {
  return makeDim(
    1,
    a.l + sign * b.l,
    a.m + sign * b.m,
    a.t + sign * b.t,
    a.i + sign * b.i,
    a.th + sign * b.th,
    a.n + sign * b.n,
    a.j + sign * b.j
  );
}

function scaleDim(a: DimVec, k: i32): DimVec {
  return makeDim(a.valid, a.l * k, a.m * k, a.t * k, a.i * k, a.th * k, a.n * k, a.j * k);
}

@unsafe
function parseBaseUnitAtom(ptr: usize, len: i32): DimVec {
  if (ptr == 0 || len <= 0) return makeDim(0, 0, 0, 0, 0, 0, 0, 0);
  if (sliceEq(ptr, len, "1" as usize, 1)) return makeDim(1, 0, 0, 0, 0, 0, 0, 0);
  if (sliceEq(ptr, len, "m" as usize, 1)) return makeDim(1, 1, 0, 0, 0, 0, 0, 0);
  if (sliceEq(ptr, len, "kg" as usize, 2) || sliceEq(ptr, len, "g" as usize, 1)) return makeDim(1, 0, 1, 0, 0, 0, 0, 0);
  if (sliceEq(ptr, len, "s" as usize, 1)) return makeDim(1, 0, 0, 1, 0, 0, 0, 0);
  if (sliceEq(ptr, len, "A" as usize, 1)) return makeDim(1, 0, 0, 0, 1, 0, 0, 0);
  if (sliceEq(ptr, len, "K" as usize, 1)) return makeDim(1, 0, 0, 0, 0, 1, 0, 0);
  if (sliceEq(ptr, len, "mol" as usize, 3)) return makeDim(1, 0, 0, 0, 0, 0, 1, 0);
  if (sliceEq(ptr, len, "cd" as usize, 2)) return makeDim(1, 0, 0, 0, 0, 0, 0, 1);
  if (sliceEq(ptr, len, "Hz" as usize, 2)) return makeDim(1, 0, 0, -1, 0, 0, 0, 0);
  if (sliceEq(ptr, len, "mps" as usize, 3)) return makeDim(1, 1, 0, -1, 0, 0, 0, 0);
  if (sliceEq(ptr, len, "mps2" as usize, 4)) return makeDim(1, 1, 0, -2, 0, 0, 0, 0);
  if (sliceEq(ptr, len, "N" as usize, 1)) return makeDim(1, 1, 1, -2, 0, 0, 0, 0);
  if (sliceEq(ptr, len, "J" as usize, 1)) return makeDim(1, 2, 1, -2, 0, 0, 0, 0);
  if (sliceEq(ptr, len, "W" as usize, 1)) return makeDim(1, 2, 1, -3, 0, 0, 0, 0);
  if (sliceEq(ptr, len, "Pa" as usize, 2)) return makeDim(1, -1, 1, -2, 0, 0, 0, 0);
  if (sliceEq(ptr, len, "V" as usize, 1)) return makeDim(1, 2, 1, -3, -1, 0, 0, 0);
  if (sliceEq(ptr, len, "Ohm" as usize, 3)) return makeDim(1, 2, 1, -3, -2, 0, 0, 0);
  if (sliceEq(ptr, len, "F" as usize, 1)) return makeDim(1, -2, -1, 4, 2, 0, 0, 0);
  if (sliceEq(ptr, len, "H" as usize, 1)) return makeDim(1, 2, 1, -2, -2, 0, 0, 0);
  if (sliceEq(ptr, len, "C" as usize, 1)) return makeDim(1, 0, 0, 1, 1, 0, 0, 0);
  return makeDim(0, 0, 0, 0, 0, 0, 0, 0);
}

@unsafe
function parsePrefixedUnitAtom(ptr: usize, len: i32): DimVec {
  let d: DimVec = parseBaseUnitAtom(ptr, len);
  if (d.valid != 0) return d;
  if (len >= 2) {
    let p: u8 = load<u8>(ptr);
    // SI metric prefixes: G(71), M(77), k(107), c(99), m(109), u(117), n(110), p(112)
    if (p == 71 || p == 77 || p == 107 || p == 99 || p == 109 || p == 117 || p == 110 || p == 112) {
      return parseBaseUnitAtom(ptr + 1, len - 1);
    }
  }
  return makeDim(0, 0, 0, 0, 0, 0, 0, 0);
}

@unsafe
function parseUnitStr(ptr: usize, len: i32): DimVec {
  if (ptr == 0 || len <= 0) return makeDim(0, 0, 0, 0, 0, 0, 0, 0);
  let acc: DimVec = makeDim(1, 0, 0, 0, 0, 0, 0, 0);
  let i: i32 = 0;
  let opSign: i32 = 1;
  while (i < len) {
    let start: i32 = i;
    while (i < len) {
      let c: u8 = load<u8>(ptr + (i as usize));
      if (c == 42 || c == 47 || c == 94) break; // '*', '/', '^'
      i += 1;
    }
    let atom: DimVec = parsePrefixedUnitAtom(ptr + (start as usize), i - start);
    if (atom.valid == 0) return makeDim(0, 0, 0, 0, 0, 0, 0, 0);
    let expVal: i32 = 1;
    if (i < len && load<u8>(ptr + (i as usize)) == 94) {
      i += 1;
      let neg: i32 = 1;
      if (i < len && load<u8>(ptr + (i as usize)) == 45) { neg = -1; i += 1; }
      let e: i32 = 0;
      let hasDig: bool = false;
      while (i < len) {
        let dc: u8 = load<u8>(ptr + (i as usize));
        if (dc < 48 || dc > 57) break;
        e = e * 10 + ((dc - 48) as i32);
        hasDig = true;
        i += 1;
      }
      if (hasDig) expVal = neg * e;
    }
    acc = addDims(acc, scaleDim(atom, expVal), opSign);
    if (i < len) {
      let sep: u8 = load<u8>(ptr + (i as usize));
      if (sep == 42) opSign = 1;
      else if (sep == 47) opSign = -1;
      else return makeDim(0, 0, 0, 0, 0, 0, 0, 0);
      i += 1;
    }
  }
  return acc;
}

@unsafe
function findUnitAnn(annList: usize): DimVec {
  let cur: usize = annList;
  while (cur != 0) {
    let an: AstNode = cur as AstNode;
    if (an.kind == NK_ANNOTATION && sliceEq(an.namePtr, an.nameLen, "unit" as usize, 4) && an.extLen > 0) {
      return parseUnitStr(an.extPtr, an.extLen);
    }
    cur = an.next;
  }
  return makeDim(0, 0, 0, 0, 0, 0, 0, 0);
}

@unsafe
function findQuantityTypeDim(typeNodePtr: usize): DimVec {
  if (typeNodePtr == 0) return makeDim(0, 0, 0, 0, 0, 0, 0, 0);
  let tn: AstNode = typeNodePtr as AstNode;
  if (tn.kind == NK_TYPE_NAMED && sliceEq(tn.namePtr, tn.nameLen, "Quantity" as usize, 8)) {
    // Quantity<T, Unit> -> second type arg (firstChild.next or right)
    let arg1: usize = tn.firstChild;
    let arg2: usize = (arg1 as AstNode).next if arg1 != 0 else 0;
    if (arg2 != 0) {
      let u: AstNode = arg2 as AstNode;
      if (u.nameLen > 0) return parseUnitStr(u.namePtr, u.nameLen);
    }
  }
  return makeDim(0, 0, 0, 0, 0, 0, 0, 0);
}

@unsafe
function lookupVarDim(varsPtr: usize, varCount: i32, namePtr: usize, nameLen: i32): DimVec {
  for (let i: i32 = 0; i < varCount; i++) {
    let uv: UnitVar = (varsPtr + ((i * (sizeof(UnitVar) as i32)) as usize)) as UnitVar;
    if (sliceEq(uv.namePtr, uv.nameLen, namePtr, nameLen)) return uv.dim;
  }
  return makeDim(0, 0, 0, 0, 0, 0, 0, 0);
}

@unsafe
function checkExprDim(nodePtr: usize, varsPtr: usize, varCount: i32, errPtr: ptr<i32>): DimVec {
  if (nodePtr == 0) return makeDim(0, 0, 0, 0, 0, 0, 0, 0);
  let n: AstNode = nodePtr as AstNode;
  if (n.kind == NK_IDENT) return lookupVarDim(varsPtr, varCount, n.namePtr, n.nameLen);
  if (n.kind == NK_INT || n.kind == NK_FLOAT) return makeDim(0, 0, 0, 0, 0, 0, 0, 0);
  if (n.kind == NK_UNARY) return checkExprDim(n.left, varsPtr, varCount, errPtr);
  if (n.kind == NK_CALL) {
    if (n.left != 0) {
      let callee: AstNode = n.left as AstNode;
      if (sliceEq(callee.namePtr, callee.nameLen, "der" as usize, 3) && n.firstChild != 0) {
        let inner: DimVec = checkExprDim(n.firstChild, varsPtr, varCount, errPtr);
        if (inner.valid != 0) {
          inner.t -= 1;
          return inner;
        }
      } else if (sliceEq(callee.namePtr, callee.nameLen, "connect" as usize, 7) && n.firstChild != 0) {
        let aPtr: usize = n.firstChild;
        let ad: DimVec = checkExprDim(aPtr, varsPtr, varCount, errPtr);
        let bPtr: usize = (aPtr as AstNode).next;
        while (bPtr != 0) {
          let bd: DimVec = checkExprDim(bPtr, varsPtr, varCount, errPtr);
          if (ad.valid != 0 && bd.valid != 0 && !dimsEqual(ad, bd)) {
            host_eprint("Unit error: incompatible physical dimensions in connect()\n" as usize, 58);
            errPtr[0] = errPtr[0] + 1;
          }
          bPtr = (bPtr as AstNode).next;
        }
      }
    }
    return makeDim(0, 0, 0, 0, 0, 0, 0, 0);
  }
  if (n.kind == NK_BINARY || n.kind == NK_ASSIGN) {
    let ld: DimVec = checkExprDim(n.left, varsPtr, varCount, errPtr);
    let rd: DimVec = checkExprDim(n.right, varsPtr, varCount, errPtr);
    if (n.op == TK_STAR) {
      if (ld.valid != 0 && rd.valid != 0) return addDims(ld, rd, 1);
      return makeDim(0, 0, 0, 0, 0, 0, 0, 0);
    }
    if (n.op == TK_SLASH) {
      if (ld.valid != 0 && rd.valid != 0) return addDims(ld, rd, -1);
      return makeDim(0, 0, 0, 0, 0, 0, 0, 0);
    }
    if (
      n.op == TK_PLUS ||
      n.op == TK_MINUS ||
      n.op == TK_EQ ||
      n.op == TK_EQEQ ||
      n.op == TK_NEQ ||
      n.op == TK_LT ||
      n.op == TK_LTE ||
      n.op == TK_GT ||
      n.op == TK_GTE
    ) {
      if (ld.valid != 0 && rd.valid != 0 && !dimsEqual(ld, rd)) {
        host_eprint("Unit error: incompatible physical dimensions in expression\n" as usize, 59);
        errPtr[0] = errPtr[0] + 1;
        return makeDim(0, 0, 0, 0, 0, 0, 0, 0);
      }
      return ld if ld.valid != 0 else rd;
    }
  }
  return makeDim(0, 0, 0, 0, 0, 0, 0, 0);
}

@unsafe
function checkFnUnits(fnNode: AstNode, errPtr: ptr<i32>): void {
  let cap: i32 = 32;
  let varsPtr: usize = alloc(cap * (sizeof(UnitVar) as i32));
  let varCount: i32 = 0;
  let ch: usize = fnNode.firstChild;
  while (ch != 0 && (ch as AstNode).kind == NK_PARAM) {
    let pm: AstNode = ch as AstNode;
    let dv: DimVec = findQuantityTypeDim(pm.typeNode);
    if (dv.valid != 0 && varCount < cap) {
      let slot: UnitVar = (varsPtr + ((varCount * (sizeof(UnitVar) as i32)) as usize)) as UnitVar;
      slot.namePtr = pm.namePtr;
      slot.nameLen = pm.nameLen;
      slot.dim = dv;
      varCount += 1;
    }
    ch = pm.next;
  }
  let retDim: DimVec = findQuantityTypeDim(fnNode.typeNode);
  if (varCount == 0 && retDim.valid == 0) return;
  if (fnNode.right != 0 && (fnNode.right as AstNode).kind == NK_BLOCK) {
    let st: usize = (fnNode.right as AstNode).firstChild;
    while (st != 0) {
      let sn: AstNode = st as AstNode;
      if (sn.kind == NK_LET && sn.typeNode != 0 && varCount < cap) {
        let ldv: DimVec = findQuantityTypeDim(sn.typeNode);
        if (ldv.valid != 0) {
          if (sn.right != 0) {
            let rdv: DimVec = checkExprDim(sn.right, varsPtr, varCount, errPtr);
            if (rdv.valid != 0 && !dimsEqual(ldv, rdv)) {
              host_eprint("Unit error: incompatible physical dimensions in expression\n" as usize, 59);
              errPtr[0] = errPtr[0] + 1;
            }
          }
          let slot: UnitVar = (varsPtr + ((varCount * (sizeof(UnitVar) as i32)) as usize)) as UnitVar;
          slot.namePtr = sn.namePtr;
          slot.nameLen = sn.nameLen;
          slot.dim = ldv;
          varCount += 1;
        }
      } else if (sn.kind == NK_RETURN && sn.left != 0 && retDim.valid != 0) {
        let rv: DimVec = checkExprDim(sn.left, varsPtr, varCount, errPtr);
        if (rv.valid != 0 && !dimsEqual(retDim, rv)) {
          host_eprint("Unit error: incompatible physical dimensions in return\n" as usize, 55);
          errPtr[0] = errPtr[0] + 1;
        }
      } else if (sn.kind == NK_EXPR_STMT && sn.left != 0) {
        checkExprDim(sn.left, varsPtr, varCount, errPtr);
      }
      st = sn.next;
    }
  }
}

@unsafe
export function verifyUnitsProgram(progPtr: usize): i32 {
  if (progPtr == 0) return 0;
  let errBox: ptr<i32> = alloc(4) as ptr<i32>;
  errBox[0] = 0;
  let prog: AstNode = progPtr as AstNode;
  let cur: usize = prog.firstChild;
  while (cur != 0) {
    let decl: AstNode = cur as AstNode;
    if (decl.kind == NK_FN) {
      checkFnUnits(decl, errBox);
    } else if (decl.kind == NK_ENTITY || decl.kind == NK_METACLASS) {
      let cap: i32 = 64;
      let varsPtr: usize = alloc(cap * (sizeof(UnitVar) as i32));
      let varCount: i32 = 0;
      let ch: usize = decl.firstChild;
      while (ch != 0) {
        let mem: AstNode = ch as AstNode;
        if ((mem.kind == NK_PROP || mem.kind == NK_FIELD) && varCount < cap) {
          let dv: DimVec = findUnitAnn(mem.extra) if mem.extra != 0 else makeDim(0, 0, 0, 0, 0, 0, 0, 0);
          if (dv.valid == 0 && mem.typeNode != 0) dv = findQuantityTypeDim(mem.typeNode);
          if (dv.valid != 0) {
            let slot: UnitVar = (varsPtr + ((varCount * (sizeof(UnitVar) as i32)) as usize)) as UnitVar;
            slot.namePtr = mem.namePtr;
            slot.nameLen = mem.nameLen;
            slot.dim = dv;
            varCount += 1;
          }
        }
        ch = mem.next;
      }
      if (varCount > 0) {
        ch = decl.firstChild;
        while (ch != 0) {
          let mem: AstNode = ch as AstNode;
          if (mem.kind == NK_SYM_BLOCK) {
            let ex: usize = mem.firstChild;
            while (ex != 0) {
              let en: AstNode = ex as AstNode;
              let exprPtr: usize = en.left if (en.kind == NK_EXPR_STMT && en.left != 0) else ex;
              checkExprDim(exprPtr, varsPtr, varCount, errBox);
              ex = en.next;
            }
          }
          ch = mem.next;
        }
      }
    }
    cur = decl.next;
  }
  return errBox[0];
}
