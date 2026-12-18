// SPDX-License-Identifier: AGPL-3.0-or-later
// Symbolic Expression Inversion, Dialect Translation & 8-Strategy Isolation Engine
// Ported from packages/dsl/src/codegen/analysis/{inversion,isolation}.ts & isolation_domain.ts
import { alloc } from "../stage0/arena";
import { bufByte, bufBytes, bufLen, bufStr } from "../src/buf";
import { acosF64, asinF64, atan2F64, atanF64, expF64, logF64, sqrtF64 } from "../std/math/elementary";

export const INV_NONE: i32 = 0;
export const INV_AFFINE: i32 = 1;
export const INV_UNIT: i32 = 2;
export const INV_PREFIX: i32 = 3;
export const INV_NONLINEAR: i32 = 4;
export const INV_CUSTOM: i32 = 5;

export const DIALECT_MODELICA_TO_SYSML2: i32 = 0;
export const DIALECT_SYSML2_TO_MODELICA: i32 = 1;

export const ISOLATION_EXPLICIT: i32 = 1;
export const ISOLATION_LINEAR: i32 = 2;
export const ISOLATION_QUADRATIC: i32 = 3;
export const ISOLATION_HARMONIC: i32 = 4;
export const ISOLATION_LAMBERT_W: i32 = 5;
export const ISOLATION_TREE_PEELING: i32 = 6;
export const ISOLATION_FIXED_POINT: i32 = 7;
export const ISOLATION_GROEBNER: i32 = 8;

export const PEEL_SIN: i32 = 1;
export const PEEL_COS: i32 = 2;
export const PEEL_TAN: i32 = 3;
export const PEEL_SINH: i32 = 4;
export const PEEL_COSH: i32 = 5;
export const PEEL_TANH: i32 = 6;
export const PEEL_EXP: i32 = 7;
export const PEEL_LOG: i32 = 8;
export const PEEL_SQRT: i32 = 9;

// ---------------------------------------------------------------------------
// Byte-slice helpers for zero-allocation pattern matching
// ---------------------------------------------------------------------------

function isWs(c: i32): i32 {
  return 1 if (c == 32 || c == 9 || c == 10 || c == 13) else 0;
}

function isAlpha(c: i32): i32 {
  return 1 if ((c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c == 95) else 0;
}

function isDigit(c: i32): i32 {
  return 1 if (c >= 48 && c <= 57) else 0;
}

function isIdentChar(c: i32): i32 {
  return 1 if (isAlpha(c) != 0 || isDigit(c) != 0) else 0;
}

function trimSpan(p: ptr<u8>, s: i32, e: i32, outS: ptr<i32>, outE: ptr<i32>): void {
  while (s < e && isWs(p[s] as i32) != 0) s += 1;
  while (e > s && isWs(p[e - 1] as i32) != 0) e -= 1;
  outS[0] = s;
  outE[0] = e;
}

function skipWs(p: ptr<u8>, pos: i32, end: i32): i32 {
  while (pos < end && isWs(p[pos] as i32) != 0) pos += 1;
  return pos;
}

function parseIdent(p: ptr<u8>, pos: i32, end: i32, outS: ptr<i32>, outE: ptr<i32>): i32 {
  if (pos >= end || isAlpha(p[pos] as i32) == 0) return -1;
  let s: i32 = pos;
  pos += 1;
  while (pos < end && isIdentChar(p[pos] as i32) != 0) pos += 1;
  outS[0] = s;
  outE[0] = pos;
  return pos;
}

function parseNumber(p: ptr<u8>, pos: i32, end: i32, outS: ptr<i32>, outE: ptr<i32>): i32 {
  if (pos >= end) return -1;
  let s: i32 = pos;
  let sawDigit: i32 = 0;
  while (pos < end) {
    let c: i32 = p[pos] as i32;
    if (isDigit(c) != 0) {
      sawDigit = 1;
      pos += 1;
    } else if (c == 46) {
      pos += 1;
    } else {
      break;
    }
  }
  if (sawDigit == 0) return -1;
  outS[0] = s;
  outE[0] = pos;
  return pos;
}

function spanEqLit(p: ptr<u8>, s: i32, e: i32, lit: ptr<u8>, litLen: i32): i32 {
  if (e - s != litLen) return 0;
  for (let i: i32 = 0; i < litLen; i++) {
    if (p[s + i] != lit[i]) return 0;
  }
  return 1;
}

function spansEq(p1: ptr<u8>, s1: i32, e1: i32, p2: ptr<u8>, s2: i32, e2: i32): i32 {
  if (e1 - s1 != e2 - s2) return 0;
  let n: i32 = e1 - s1;
  for (let i: i32 = 0; i < n; i++) {
    if (p1[s1 + i] != p2[s2 + i]) return 0;
  }
  return 1;
}

function emitSpan(buf: usize, p: ptr<u8>, s: i32, e: i32): void {
  if (buf != 0 && e > s) {
    bufBytes(buf, (p as usize + (s as usize)) as ptr<u8>, e - s);
  }
}

function isIdentSpan(p: ptr<u8>, s: i32, e: i32): i32 {
  if (s >= e || isAlpha(p[s] as i32) == 0) return 0;
  for (let i: i32 = s + 1; i < e; i++) {
    if (isIdentChar(p[i] as i32) == 0) return 0;
  }
  return 1;
}

function invOpChar(op: i32): i32 {
  if (op == 43) return 45; // + -> -
  if (op == 45) return 43; // - -> +
  if (op == 42) return 47; // * -> /
  if (op == 47) return 42; // / -> *
  return op;
}

// ---------------------------------------------------------------------------
// Symbolic Expression Inversion: invertExpression
// Solves y = f(x) for x. Returns INV_* constant.
// ---------------------------------------------------------------------------

export function invertExpression(
  exprPtr: usize,
  exprLen: i32,
  targetVarPtr: usize,
  targetVarLen: i32,
  sourceHintPtr: usize,
  sourceHintLen: i32,
  outExprBuf: usize,
  outSrcVarBuf: usize,
  outTgtVarBuf: usize
): i32 {
  if (exprPtr == 0 || exprLen <= 0 || outExprBuf == 0) return INV_NONE;
  let p: ptr<u8> = exprPtr as ptr<u8>;
  let spBase: usize = alloc(32);
  let sp0: ptr<i32> = spBase as ptr<i32>;
  let sp1: ptr<i32> = (spBase + 4) as ptr<i32>;
  let s: i32 = 0;
  let e: i32 = exprLen;
  trimSpan(p, s, e, sp0, sp1);
  s = sp0[0];
  e = sp1[0];
  if (s >= e) return INV_NONE;

  let tgtPtr: ptr<u8> = (targetVarPtr as ptr<u8>) if targetVarPtr != 0 && targetVarLen > 0 else ("y" as ptr<u8>);
  let tgtLen: i32 = targetVarLen if targetVarPtr != 0 && targetVarLen > 0 else 1;
  let hintPtr: ptr<u8> = sourceHintPtr as ptr<u8>;
  let hintLen: i32 = sourceHintLen;

  // Strip leading `lhs = ...` if present (not ==, !=, <=, >=)
  for (let i: i32 = s + 1; i < e; i++) {
    if ((p[i] as i32) == 61) {
      let prev: i32 = p[i - 1] as i32;
      let next: i32 = (p[i + 1] as i32) if (i + 1 < e) else 0;
      if (next != 61 && prev != 33 && prev != 60 && prev != 62) {
        trimSpan(p, s, i, sp0, sp1);
        if (isIdentSpan(p, sp0[0], sp1[0]) != 0) {
          if (hintLen == 0 && (tgtLen != 1 || tgtPtr[0] != 121)) {
            if (spansEq(tgtPtr, 0, tgtLen, p, sp0[0], sp1[0]) == 0) {
              hintPtr = tgtPtr;
              hintLen = tgtLen;
            }
          }
          tgtPtr = (p as usize + (sp0[0] as usize)) as ptr<u8>;
          tgtLen = sp1[0] - sp0[0];
          trimSpan(p, i + 1, e, sp0, sp1);
          s = sp0[0];
          e = sp1[0];
        }
      }
      break;
    }
  }

  let aS: ptr<i32> = (spBase + 8) as ptr<i32>;
  let aE: ptr<i32> = (spBase + 12) as ptr<i32>;
  let bS: ptr<i32> = (spBase + 16) as ptr<i32>;
  let bE: ptr<i32> = (spBase + 20) as ptr<i32>;
  let cS: ptr<i32> = (spBase + 24) as ptr<i32>;
  let cE: ptr<i32> = (spBase + 28) as ptr<i32>;

  // 0a. x (*|/) A (+|-) B
  let pos: i32 = parseIdent(p, s, e, aS, aE);
  if (pos > 0) {
    pos = skipWs(p, pos, e);
    if (pos < e && ((p[pos] as i32) == 42 || (p[pos] as i32) == 47)) {
      let op1: i32 = p[pos] as i32;
      pos = skipWs(p, pos + 1, e);
      pos = parseNumber(p, pos, e, bS, bE);
      if (pos > 0) {
        pos = skipWs(p, pos, e);
        if (pos < e && ((p[pos] as i32) == 43 || (p[pos] as i32) == 45)) {
          let op2: i32 = p[pos] as i32;
          pos = skipWs(p, pos + 1, e);
          pos = parseNumber(p, pos, e, cS, cE);
          if (pos == e) {
            emitSpan(outSrcVarBuf, p, aS[0], aE[0]);
            emitSpan(outTgtVarBuf, tgtPtr, 0, tgtLen);
            bufByte(outExprBuf, 40);
            emitSpan(outExprBuf, tgtPtr, 0, tgtLen);
            bufByte(outExprBuf, 32);
            bufByte(outExprBuf, invOpChar(op2));
            bufByte(outExprBuf, 32);
            emitSpan(outExprBuf, p, cS[0], cE[0]);
            bufStr(outExprBuf, ") ");
            bufByte(outExprBuf, invOpChar(op1));
            bufByte(outExprBuf, 32);
            emitSpan(outExprBuf, p, bS[0], bE[0]);
            return INV_AFFINE;
          }
        }
      }
    }
  }

  // 0b. A * x (+|-) B
  pos = parseNumber(p, s, e, bS, bE);
  if (pos > 0) {
    pos = skipWs(p, pos, e);
    if (pos < e && (p[pos] as i32) == 42) {
      pos = skipWs(p, pos + 1, e);
      pos = parseIdent(p, pos, e, aS, aE);
      if (pos > 0) {
        pos = skipWs(p, pos, e);
        if (pos < e && ((p[pos] as i32) == 43 || (p[pos] as i32) == 45)) {
          let op2: i32 = p[pos] as i32;
          pos = skipWs(p, pos + 1, e);
          pos = parseNumber(p, pos, e, cS, cE);
          if (pos == e) {
            emitSpan(outSrcVarBuf, p, aS[0], aE[0]);
            emitSpan(outTgtVarBuf, tgtPtr, 0, tgtLen);
            bufByte(outExprBuf, 40);
            emitSpan(outExprBuf, tgtPtr, 0, tgtLen);
            bufByte(outExprBuf, 32);
            bufByte(outExprBuf, invOpChar(op2));
            bufByte(outExprBuf, 32);
            emitSpan(outExprBuf, p, cS[0], cE[0]);
            bufStr(outExprBuf, ") / ");
            emitSpan(outExprBuf, p, bS[0], bE[0]);
            return INV_AFFINE;
          }
        }
      }
    }
  }

  // 0c/0d. B (+|-) A * x  or  B (+|-) x (*|/) A
  pos = parseNumber(p, s, e, bS, bE);
  if (pos > 0) {
    pos = skipWs(p, pos, e);
    if (pos < e && ((p[pos] as i32) == 43 || (p[pos] as i32) == 45)) {
      let addOp: i32 = p[pos] as i32;
      let rest: i32 = skipWs(p, pos + 1, e);
      // B (+/-) A * x
      let p1: i32 = parseNumber(p, rest, e, cS, cE);
      if (p1 > 0) {
        p1 = skipWs(p, p1, e);
        if (p1 < e && (p[p1] as i32) == 42) {
          p1 = skipWs(p, p1 + 1, e);
          p1 = parseIdent(p, p1, e, aS, aE);
          if (p1 == e) {
            emitSpan(outSrcVarBuf, p, aS[0], aE[0]);
            emitSpan(outTgtVarBuf, tgtPtr, 0, tgtLen);
            bufByte(outExprBuf, 40);
            if (addOp == 43) {
              emitSpan(outExprBuf, tgtPtr, 0, tgtLen);
              bufStr(outExprBuf, " - ");
              emitSpan(outExprBuf, p, bS[0], bE[0]);
            } else {
              emitSpan(outExprBuf, p, bS[0], bE[0]);
              bufStr(outExprBuf, " - ");
              emitSpan(outExprBuf, tgtPtr, 0, tgtLen);
            }
            bufStr(outExprBuf, ") / ");
            emitSpan(outExprBuf, p, cS[0], cE[0]);
            return INV_AFFINE;
          }
        }
      }
      // B (+/-) x (*|/) A
      let p2: i32 = parseIdent(p, rest, e, aS, aE);
      if (p2 > 0) {
        p2 = skipWs(p, p2, e);
        if (p2 < e && ((p[p2] as i32) == 42 || (p[p2] as i32) == 47)) {
          let mulOp: i32 = p[p2] as i32;
          p2 = skipWs(p, p2 + 1, e);
          p2 = parseNumber(p, p2, e, cS, cE);
          if (p2 == e) {
            emitSpan(outSrcVarBuf, p, aS[0], aE[0]);
            emitSpan(outTgtVarBuf, tgtPtr, 0, tgtLen);
            bufByte(outExprBuf, 40);
            if (addOp == 43) {
              emitSpan(outExprBuf, tgtPtr, 0, tgtLen);
              bufStr(outExprBuf, " - ");
              emitSpan(outExprBuf, p, bS[0], bE[0]);
            } else {
              emitSpan(outExprBuf, p, bS[0], bE[0]);
              bufStr(outExprBuf, " - ");
              emitSpan(outExprBuf, tgtPtr, 0, tgtLen);
            }
            bufStr(outExprBuf, ") ");
            bufByte(outExprBuf, invOpChar(mulOp));
            bufByte(outExprBuf, 32);
            emitSpan(outExprBuf, p, cS[0], cE[0]);
            return INV_AFFINE;
          }
        }
      }
    }
  }

  // 1 & 2. x (+|-|*|/) C
  pos = parseIdent(p, s, e, aS, aE);
  if (pos > 0) {
    pos = skipWs(p, pos, e);
    if (pos < e) {
      let op: i32 = p[pos] as i32;
      if (op == 43 || op == 45 || op == 42 || op == 47) {
        let rest: i32 = skipWs(p, pos + 1, e);
        let pNum: i32 = parseNumber(p, rest, e, bS, bE);
        if (pNum == e) {
          emitSpan(outSrcVarBuf, p, aS[0], aE[0]);
          emitSpan(outTgtVarBuf, tgtPtr, 0, tgtLen);
          emitSpan(outExprBuf, tgtPtr, 0, tgtLen);
          bufByte(outExprBuf, 32);
          bufByte(outExprBuf, invOpChar(op));
          bufByte(outExprBuf, 32);
          emitSpan(outExprBuf, p, bS[0], bE[0]);
          return INV_AFFINE;
        }
        // 2c. Two-variable symbolic binary expression: v1 (+|-|*|/) v2
        let pVar2: i32 = parseIdent(p, rest, e, bS, bE);
        if (pVar2 == e) {
          let solveForV2: i32 = 0;
          if (hintPtr != 0 && hintLen > 0) {
            if (spansEq(hintPtr, 0, hintLen, p, bS[0], bE[0]) != 0 && spansEq(hintPtr, 0, hintLen, p, aS[0], aE[0]) == 0) {
              solveForV2 = 1;
            }
          }
          let srcS: i32 = bS[0] if solveForV2 != 0 else aS[0];
          let srcE: i32 = bE[0] if solveForV2 != 0 else aE[0];
          let othS: i32 = aS[0] if solveForV2 != 0 else bS[0];
          let othE: i32 = aE[0] if solveForV2 != 0 else bE[0];
          emitSpan(outSrcVarBuf, p, srcS, srcE);
          emitSpan(outTgtVarBuf, tgtPtr, 0, tgtLen);
          if (op == 43) {
            emitSpan(outExprBuf, tgtPtr, 0, tgtLen);
            bufStr(outExprBuf, " - ");
            emitSpan(outExprBuf, p, othS, othE);
          } else if (op == 45) {
            if (solveForV2 != 0) {
              emitSpan(outExprBuf, p, othS, othE);
              bufStr(outExprBuf, " - ");
              emitSpan(outExprBuf, tgtPtr, 0, tgtLen);
            } else {
              emitSpan(outExprBuf, tgtPtr, 0, tgtLen);
              bufStr(outExprBuf, " + ");
              emitSpan(outExprBuf, p, othS, othE);
            }
          } else if (op == 42) {
            emitSpan(outExprBuf, tgtPtr, 0, tgtLen);
            bufStr(outExprBuf, " / ");
            emitSpan(outExprBuf, p, othS, othE);
          } else {
            if (solveForV2 != 0) {
              emitSpan(outExprBuf, p, othS, othE);
              bufStr(outExprBuf, " / ");
              emitSpan(outExprBuf, tgtPtr, 0, tgtLen);
            } else {
              emitSpan(outExprBuf, tgtPtr, 0, tgtLen);
              bufStr(outExprBuf, " * ");
              emitSpan(outExprBuf, p, othS, othE);
            }
          }
          return INV_AFFINE;
        }
      }
    }
  }

  // 1b, 2b, 2b-div. C (+|*|/) x
  pos = parseNumber(p, s, e, bS, bE);
  if (pos > 0) {
    pos = skipWs(p, pos, e);
    if (pos < e) {
      let op: i32 = p[pos] as i32;
      if (op == 43 || op == 42 || op == 47) {
        let pId: i32 = parseIdent(p, skipWs(p, pos + 1, e), e, aS, aE);
        if (pId == e) {
          emitSpan(outSrcVarBuf, p, aS[0], aE[0]);
          emitSpan(outTgtVarBuf, tgtPtr, 0, tgtLen);
          if (op == 47) {
            emitSpan(outExprBuf, p, bS[0], bE[0]);
            bufStr(outExprBuf, " / ");
            emitSpan(outExprBuf, tgtPtr, 0, tgtLen);
            return INV_NONLINEAR;
          }
          emitSpan(outExprBuf, tgtPtr, 0, tgtLen);
          bufByte(outExprBuf, 32);
          bufByte(outExprBuf, invOpChar(op));
          bufByte(outExprBuf, 32);
          emitSpan(outExprBuf, p, bS[0], bE[0]);
          return INV_AFFINE;
        }
      }
    }
  }

  // 3. String prefix concatenation: "Prefix" + x
  if ((p[s] as i32) == 34) {
    let qEnd: i32 = s + 1;
    while (qEnd < e && (p[qEnd] as i32) != 34) qEnd += 1;
    if (qEnd > s + 1 && qEnd < e) {
      let pPlus: i32 = skipWs(p, qEnd + 1, e);
      if (pPlus < e && (p[pPlus] as i32) == 43) {
        let pId: i32 = parseIdent(p, skipWs(p, pPlus + 1, e), e, aS, aE);
        if (pId == e) {
          emitSpan(outSrcVarBuf, p, aS[0], aE[0]);
          emitSpan(outTgtVarBuf, tgtPtr, 0, tgtLen);
          emitSpan(outExprBuf, tgtPtr, 0, tgtLen);
          bufStr(outExprBuf, ".replace(/^");
          emitSpan(outExprBuf, p, s + 1, qEnd);
          bufStr(outExprBuf, "/, \"\")");
          return INV_PREFIX;
        }
      }
    }
  }

  // 4. Parenthesized unit conversion: (x +/- offset) *|/ scale
  if ((p[s] as i32) == 40) {
    let pIn: i32 = skipWs(p, s + 1, e);
    pIn = parseIdent(p, pIn, e, aS, aE);
    if (pIn > 0) {
      pIn = skipWs(p, pIn, e);
      if (pIn < e && ((p[pIn] as i32) == 43 || (p[pIn] as i32) == 45)) {
        let op1: i32 = p[pIn] as i32;
        pIn = parseNumber(p, skipWs(p, pIn + 1, e), e, bS, bE);
        if (pIn > 0) {
          pIn = skipWs(p, pIn, e);
          if (pIn < e && (p[pIn] as i32) == 41) {
            pIn = skipWs(p, pIn + 1, e);
            if (pIn < e && ((p[pIn] as i32) == 42 || (p[pIn] as i32) == 47)) {
              let op2: i32 = p[pIn] as i32;
              pIn = parseNumber(p, skipWs(p, pIn + 1, e), e, cS, cE);
              if (pIn == e) {
                emitSpan(outSrcVarBuf, p, aS[0], aE[0]);
                emitSpan(outTgtVarBuf, tgtPtr, 0, tgtLen);
                emitSpan(outExprBuf, tgtPtr, 0, tgtLen);
                bufByte(outExprBuf, 32);
                bufByte(outExprBuf, invOpChar(op2));
                bufByte(outExprBuf, 32);
                emitSpan(outExprBuf, p, cS[0], cE[0]);
                bufByte(outExprBuf, 32);
                bufByte(outExprBuf, invOpChar(op1));
                bufByte(outExprBuf, 32);
                emitSpan(outExprBuf, p, bS[0], bE[0]);
                return INV_UNIT;
              }
            }
          }
        }
      }
    }
  }

  // 5. Power x ** k or x ^ k
  pos = parseIdent(p, s, e, aS, aE);
  if (pos > 0) {
    let opPos: i32 = skipWs(p, pos, e);
    let powEnd: i32 = -1;
    if (opPos < e && (p[opPos] as i32) == 94) powEnd = opPos + 1;
    else if (opPos + 1 < e && (p[opPos] as i32) == 42 && (p[opPos + 1] as i32) == 42) powEnd = opPos + 2;
    if (powEnd > 0) {
      let pExp: i32 = parseNumber(p, skipWs(p, powEnd, e), e, bS, bE);
      if (pExp == e) {
        emitSpan(outSrcVarBuf, p, aS[0], aE[0]);
        emitSpan(outTgtVarBuf, tgtPtr, 0, tgtLen);
        if (bE[0] - bS[0] == 1 && (p[bS[0]] as i32) == 50) {
          bufStr(outExprBuf, "Math.sqrt(");
          emitSpan(outExprBuf, tgtPtr, 0, tgtLen);
          bufByte(outExprBuf, 41);
        } else {
          bufStr(outExprBuf, "Math.pow(");
          emitSpan(outExprBuf, tgtPtr, 0, tgtLen);
          bufStr(outExprBuf, ", 1 / ");
          emitSpan(outExprBuf, p, bS[0], bE[0]);
          bufByte(outExprBuf, 41);
        }
        return INV_NONLINEAR;
      }
    }
  }

  // 6, 7, 8. sqrt(x), exp(x), log(x)/ln(x) (with optional Math. prefix)
  let fnS: i32 = s;
  if (e - s > 5 && spanEqLit(p, s, s + 5, "Math." as ptr<u8>, 5) != 0) fnS = s + 5;
  let fnE: i32 = fnS;
  while (fnE < e && isAlpha(p[fnE] as i32) != 0) fnE += 1;
  let pOpen: i32 = skipWs(p, fnE, e);
  if (pOpen < e && (p[pOpen] as i32) == 40) {
    let pArg: i32 = parseIdent(p, skipWs(p, pOpen + 1, e), e, aS, aE);
    if (pArg > 0) {
      let pClose: i32 = skipWs(p, pArg, e);
      if (pClose + 1 == e && (p[pClose] as i32) == 41) {
        if (spanEqLit(p, fnS, fnE, "sqrt" as ptr<u8>, 4) != 0) {
          emitSpan(outSrcVarBuf, p, aS[0], aE[0]);
          emitSpan(outTgtVarBuf, tgtPtr, 0, tgtLen);
          bufStr(outExprBuf, "Math.pow(");
          emitSpan(outExprBuf, tgtPtr, 0, tgtLen);
          bufStr(outExprBuf, ", 2)");
          return INV_NONLINEAR;
        }
        if (spanEqLit(p, fnS, fnE, "exp" as ptr<u8>, 3) != 0) {
          emitSpan(outSrcVarBuf, p, aS[0], aE[0]);
          emitSpan(outTgtVarBuf, tgtPtr, 0, tgtLen);
          bufStr(outExprBuf, "Math.log(");
          emitSpan(outExprBuf, tgtPtr, 0, tgtLen);
          bufByte(outExprBuf, 41);
          return INV_NONLINEAR;
        }
        if (spanEqLit(p, fnS, fnE, "log" as ptr<u8>, 3) != 0 || spanEqLit(p, fnS, fnE, "ln" as ptr<u8>, 2) != 0) {
          emitSpan(outSrcVarBuf, p, aS[0], aE[0]);
          emitSpan(outTgtVarBuf, tgtPtr, 0, tgtLen);
          bufStr(outExprBuf, "Math.exp(");
          emitSpan(outExprBuf, tgtPtr, 0, tgtLen);
          bufByte(outExprBuf, 41);
          return INV_NONLINEAR;
        }
      }
    }
  }

  // 9. Relational Equality: lhs == rhs or lhs = rhs
  for (let i: i32 = s + 1; i < e - 1; i++) {
    if ((p[i] as i32) == 61) {
      let opLen: i32 = 2 if ((p[i + 1] as i32) == 61) else 1;
      if (i + opLen < e) {
        trimSpan(p, s, i, aS, aE);
        trimSpan(p, i + opLen, e, bS, bE);
        if (aE[0] > aS[0] && bE[0] > bS[0]) {
          emitSpan(outSrcVarBuf, p, aS[0], aE[0]);
          emitSpan(outTgtVarBuf, p, bS[0], bE[0]);
          emitSpan(outExprBuf, p, bS[0], bE[0]);
          bufStr(outExprBuf, " == ");
          emitSpan(outExprBuf, p, aS[0], aE[0]);
          return INV_CUSTOM;
        }
      }
      break;
    }
  }

  return INV_NONE;
}

export function translateExpression(exprPtr: usize, exprLen: i32, dialect: i32, outBuf: usize): i32 {
  if (exprPtr == 0 || exprLen <= 0 || outBuf == 0) return 0;
  let p: ptr<u8> = exprPtr as ptr<u8>;
  let i: i32 = 0;
  while (i < exprLen) {
    let c: i32 = p[i] as i32;
    if (dialect == DIALECT_MODELICA_TO_SYSML2) {
      if (c == 60 && i + 1 < exprLen && (p[i + 1] as i32) == 62) {
        bufStr(outBuf, "!=");
        i += 2;
        continue;
      }
      if (c == 94) {
        bufStr(outBuf, "**");
        i += 1;
        continue;
      }
      if (i + 3 < exprLen && (i == 0 || isIdentChar(p[i - 1] as i32) == 0)) {
        if ((p[i] as i32) == 100 && (p[i + 1] as i32) == 101 && (p[i + 2] as i32) == 114) {
          let j: i32 = skipWs(p, i + 3, exprLen);
          if (j < exprLen && (p[j] as i32) == 40) {
            bufStr(outBuf, "rate(");
            i = j + 1;
            continue;
          }
        }
      }
    } else {
      if (c == 33 && i + 1 < exprLen && (p[i + 1] as i32) == 61) {
        bufStr(outBuf, "<>");
        i += 2;
        continue;
      }
      if (c == 42 && i + 1 < exprLen && (p[i + 1] as i32) == 42) {
        bufByte(outBuf, 94);
        i += 2;
        continue;
      }
      if (i + 4 < exprLen && (i == 0 || isIdentChar(p[i - 1] as i32) == 0)) {
        if ((p[i] as i32) == 114 && (p[i + 1] as i32) == 97 && (p[i + 2] as i32) == 116 && (p[i + 3] as i32) == 101) {
          let j: i32 = skipWs(p, i + 4, exprLen);
          if (j < exprLen && (p[j] as i32) == 40) {
            bufStr(outBuf, "der(");
            i = j + 1;
            continue;
          }
        }
      }
    }
    bufByte(outBuf, c);
    i += 1;
  }
  return bufLen(outBuf);
}

// ---------------------------------------------------------------------------
// 8 Symbolic Isolation Algorithms + Hyperbolic / LambertW Helpers
// ---------------------------------------------------------------------------

export function inverseSinh(x: f64): f64 {
  return logF64(x + sqrtF64(x * x + 1.0));
}

export function inverseCosh(x: f64): f64 {
  if (x < 1.0) return 0.0;
  return logF64(x + sqrtF64(x * x - 1.0));
}

export function inverseTanh(x: f64): f64 {
  if (x <= -1.0 || x >= 1.0) return 0.0;
  return 0.5 * logF64((1.0 + x) / (1.0 - x));
}

// Principal branch W_0(z) via Halley's method for z >= -1/e
export function lambertW0(z: f64): f64 {
  if (z < -0.36787944117144233) return 0.0;
  if (z == 0.0) return 0.0;
  let w: f64 = z if z < 1.0 else logF64(z);
  for (let i: i32 = 0; i < 32; i++) {
    let ew: f64 = expF64(w);
    let wew: f64 = w * ew;
    let f: f64 = wew - z;
    let df: f64 = ew * (w + 1.0);
    if (df == 0.0) break;
    let denom: f64 = df - (f * (w + 2.0)) / (2.0 * (w + 1.0));
    if (denom == 0.0) break;
    let dw: f64 = f / denom;
    w -= dw;
    if (dw > -1e-14 && dw < 1e-14) break;
  }
  return w;
}

export function isolateExplicit(lhsVal: f64, rhsVal: f64): f64 {
  return rhsVal;
}

export function isolateLinear(coeffA: f64, coeffB: f64): f64 {
  if (coeffA == 0.0) return 0.0;
  return -coeffB / coeffA;
}

export function isolateQuadraticBranch(a: f64, b: f64, c: f64, branch: f64): f64 {
  if (a == 0.0) return isolateLinear(b, c);
  let disc: f64 = b * b - 4.0 * a * c;
  if (disc < 0.0) return 0.0;
  let sqrtDisc: f64 = sqrtF64(disc);
  let sgn: f64 = 1.0 if b >= 0.0 else -1.0;
  let q: f64 = -0.5 * (b + sgn * sqrtDisc);
  if (branch >= 0.0) {
    if (b >= 0.0) return c / q if q != 0.0 else 0.0;
    return q / a if a != 0.0 else 0.0;
  }
  if (b >= 0.0) return q / a if a != 0.0 else 0.0;
  return c / q if q != 0.0 else 0.0;
}

export function isolateQuadratic(a: f64, b: f64, c: f64): f64 {
  return isolateQuadraticBranch(a, b, c, 1.0);
}

export function isolateHarmonic(a: f64, b: f64, c: f64): f64 {
  let r: f64 = sqrtF64(a * a + b * b);
  if (r == 0.0) return 0.0;
  let alpha: f64 = atan2F64(b, a);
  let ratio: f64 = -c / r;
  if (ratio < -1.0 || ratio > 1.0) return 0.0;
  return asinF64(ratio) - alpha;
}

export function isolateLambertW(a: f64, b: f64, c: f64): f64 {
  if (a == 0.0 || b == 0.0) return 0.0;
  let arg: f64 = (-c * b) / a;
  return lambertW0(arg) / b;
}

export function isolateTreePeelTrig(funcOp: i32, val: f64): f64 {
  if (funcOp == PEEL_SIN) {
    if (val < -1.0 || val > 1.0) return 0.0;
    return asinF64(val);
  }
  if (funcOp == PEEL_COS) {
    if (val < -1.0 || val > 1.0) return 0.0;
    return acosF64(val);
  }
  if (funcOp == PEEL_TAN) return atanF64(val);
  if (funcOp == PEEL_SINH) return inverseSinh(val);
  if (funcOp == PEEL_COSH) return inverseCosh(val);
  if (funcOp == PEEL_TANH) return inverseTanh(val);
  if (funcOp == PEEL_EXP) {
    if (val <= 0.0) return 0.0;
    return logF64(val);
  }
  if (funcOp == PEEL_LOG) return expF64(val);
  if (funcOp == PEEL_SQRT) return val * val;
  return val;
}

export function isolateFixedPoint(linearA: f64, restVal: f64): f64 {
  if (linearA == 0.0) return 0.0;
  return -restVal / linearA;
}

export function isolateGroebnerTriangularized(polyResult: f64): f64 {
  return polyResult;
}
