// SPDX-License-Identifier: AGPL-3.0-or-later
// Direct CstNode-tree to AstNode lowering (zero token-stream re-parsing).
import { alloc, scratchAlloc, scratchMark, scratchReset } from "@modelscript/std/mem/arena";
import { String } from "@modelscript/std/text/string";
import { AstNode } from "../ir/ast";
import { CST_ERROR, CstArena, CstNode } from "../parse/cst";
import { cstIsNamedRule } from "../../gen/cst-kinds";

export class CstNodeList {
  count: i32;
  cap: i32;
  items: i32*;
  _pad0: i32;

  push(id: i32): void {
    if (this.count >= this.cap) {
      let nc = this.cap * 2;
      unsafe { let ni = scratchAlloc(nc * 4) as i32*;
      for (let i = 0; i < this.count; i++) ni[i] = this.items[i];
      this.items = ni; }
      this.cap = nc;
    }
    unsafe { this.items[this.count] = id; }
    this.count += 1;
  }
}

export class CstLoweringContext {
  lineCount: i32;
  extLen: i32;
  arena: CstArena;
  _pad0: i32;
  srcPtr: usize;
  _pad1: i32;
  lineStarts: i32*;
  _pad2: i32;
  lcBuf: usize;
  _pad3: i32;
  extPtr: usize;
  _pad4: i32;
  annPtr: AstNode?;
  modFlags: i32;
  _pad5: i32;
  scMark: usize;
  _pad6: i32;
  fileId: i32;
  absStartsPtr: i32*;
  lineAscii: u8*;
  lastLineIdx: i32;
  lineMaxOff: i32;

  node(id: i32): CstNode {
    unsafe { return this.arena.nodePtr(id) as CstNode; }
  }

  nodeStart(id: i32): i32 {
    if (id < 0 || id >= this.arena.nodeCount) return -1;
    unsafe {
      return this.absStartsPtr[id];
    }
  }

  nodeEnd(id: i32): i32 {
    if (id < 0 || id >= this.arena.nodeCount) return -1;
    let bl = -1;
    unsafe {
      let p = this.arena.nodePtr(id);
      bl = (p as i32*)[2];
    }
    if (bl < 0) return -1;
    let s = this.nodeStart(id);
    return (s + bl) if s >= 0 else -1;
  }

  textPtr(id: i32): usize {
    return this.srcPtr + (this.nodeStart(id) as usize);
  }

  textLen(id: i32): i32 {
    if (id < 0 || id >= this.arena.nodeCount) return 0;
    let bl = -1;
    unsafe {
      let p = this.arena.nodePtr(id);
      bl = (p as i32*)[2];
    }
    return bl if bl >= 0 else 0;
  }

  tokIs(id: i32, tokKind: i32): bool {
    if (id < 0 || id >= this.arena.nodeCount) return false;
    unsafe {
      let p = this.arena.nodePtr(id);
      return (p as i32*)[3] < 0 && ((p as i16*)[0] as i32) == tokKind;
    }
  }

  fieldOf(childId: i32): i32 {
    return this.arena.fieldOf(childId);
  }

  childByField(nodeId: i32, fid: i32): i32 {
    return this.nextChildByField(nodeId, -1, fid);
  }

  nextChildByField(nodeId: i32, prevChild: i32, fid: i32): i32 {
    if (nodeId < 0 || fid <= 0) return -1;
    unsafe {
      let p0 = this.arena.nodePtr(nodeId);
      let ch = (p0 as i32*)[3];
      let foundPrev = prevChild < 0;
      while (ch >= 0) {
        let cp = this.arena.nodePtr(ch);
        let cKind = (cp as i16*)[0] as i32;
        if (!foundPrev) {
          if (ch == prevChild) foundPrev = true;
        } else if (cKind != CST_ERROR) {
          let rawF = ((cp as u16*)[1] as i32) & 0x3ff;
          let cf = -1 if rawF == 1023 else rawF;
          if (cf == fid) return ch;
        }
        ch = (cp as i32*)[4];
      }
    }
    return -1;
  }

  litEq(id: i32, lit: usize): bool {
    if (id < 0) return false;
    let nKind = 0;
    let nFirst = 0;
    let nByteLen = 0;
    unsafe {
      let p = this.arena.nodePtr(id);
      nKind = (p as i16*)[0] as i32;
      nFirst = (p as i32*)[3];
      nByteLen = (p as i32*)[2];
      if (nFirst < 0 && (lit as u8*)[0] != 0 && (lit as u8*)[1] == 0) {
        let ch = (lit as u8*)[0] as i32;
        if (nKind == 1000 + ch) return true;
      }
    }
    let s = this.nodeStart(id);
    let len = nByteLen if nByteLen >= 0 else 0;
    let i = 0;
    while (i < len) {
      unsafe { let lc = (lit as u8*)[i];
      if (lc == 0) return false;
      if ((this.srcPtr as u8*)[s + i] != lc) return false; }
      i += 1;
    }
    unsafe { return (lit as u8*)[len] == 0; }
  }

  collectHelper(nodeId: i32, v: CstNodeList, depth: i32): void {
    if (nodeId < 0 || depth > 512) return;
    unsafe {
      let p0 = this.arena.nodePtr(nodeId);
      let ch = (p0 as i32*)[3];
      while (ch >= 0) {
        let cp = this.arena.nodePtr(ch);
        let cKind = (cp as i16*)[0] as i32;
        let cFirst = (cp as i32*)[3];
        let cNext = (cp as i32*)[4];
        if (cKind != CST_ERROR) {
          if (cFirst < 0 || cstIsNamedRule(cKind)) {
            if (cFirst >= 0 || (cp as i32*)[2] > 0) {
              v.push(ch);
            }
          } else {
            this.collectHelper(ch, v, depth + 1);
          }
        }
        ch = cNext;
      }
    }
  }

  children(nodeId: i32): CstNodeList {
    let v = cstNodeListNew(16);
    this.collectHelper(nodeId, v, 0);
    return v;
  }

  buildLineStarts(maxOffset: i32): void {
    let lines = 1;
    if (this.srcPtr != 0) {
      unsafe {
        let sp = this.srcPtr as u8*;
        for (let i = 0; i < maxOffset; i++) {
          if ((sp[i] as i32) == '\n') lines += 1;
        }
      }
    }
    unsafe {
      let ls = scratchAlloc(lines * 4) as i32*;
      let la = scratchAlloc(lines) as u8*;
      ls[0] = 0;
      let idx = 1;
      let lineMask = 0;
      if (this.srcPtr != 0) {
        let sp2 = this.srcPtr as u8*;
        for (let i = 0; i < maxOffset; i++) {
          let b = sp2[i] as i32;
          if (b == '\n') {
            la[idx - 1] = 1u8 if (lineMask & 0x80) == 0 else 0u8;
            lineMask = 0;
            ls[idx] = i + 1;
            idx += 1;
          } else {
            lineMask = lineMask | b;
          }
        }
      }
      la[idx - 1] = 1u8 if (lineMask & 0x80) == 0 else 0u8;
      this.lineStarts = ls;
      this.lineAscii = la;
    }
    this.lineCount = lines;
    this.lastLineIdx = 0;
    this.lineMaxOff = maxOffset;
  }

  lineColAt(offset: i32, outLine: i32*, outCol: i32*): void {
    let lc = this.lineCount;
    let lo = 0;
    unsafe {
      let ls = this.lineStarts;
      let last = this.lastLineIdx;
      if (last >= 0 && last < lc && ls[last] <= offset && (last + 1 >= lc || offset < ls[last + 1])) {
        lo = last;
      } else if (last + 1 >= 0 && last + 1 < lc && ls[last + 1] <= offset && (last + 2 >= lc || offset < ls[last + 2])) {
        lo = last + 1;
      } else {
        let hi = lc - 1;
        while (lo < hi) {
          let mid = lo + ((hi - lo + 1) >> 1);
          if (ls[mid] <= offset) lo = mid;
          else hi = mid - 1;
        }
      }
      this.lastLineIdx = lo;
      outLine[0] = lo + 1;
      let lineStart = ls[lo];
      if (this.srcPtr == 0) {
        outCol[0] = offset - lineStart + 1;
        return;
      }
      if (offset <= lineStart) {
        outCol[0] = 1;
        return;
      }
      if (offset <= this.lineMaxOff && this.lineAscii[lo] != 0u8) {
        outCol[0] = offset - lineStart + 1;
        return;
      }
      let i = lineStart;
      let col1 = 1;
      let sp = this.srcPtr as u8*;
      while (i < offset) {
        let b = sp[i] as i32;
        if (b < 0x80) {
          col1 += 1;
          i += 1;
        } else if ((b & 0xE0) == 0xC0) {
          col1 += 1;
          i += 2;
        } else if ((b & 0xF0) == 0xE0) {
          col1 += 1;
          i += 3;
        } else if ((b & 0xF8) == 0xF0) {
          col1 += 2;
          i += 4;
        } else {
          col1 += 1;
          i += 1;
        }
      }
      outCol[0] = col1;
    }
  }

  setNodeSpan(ast: AstNode?, cstId: i32): void {
    if (cstId < 0 || ast == null) return;
    let s = this.nodeStart(cstId);
    let e = this.nodeEnd(cstId);
    let lcAddr = this.lcBuf;
    unsafe { let lc = lcAddr as i32*;
    this.lineColAt(s, lc, (lcAddr + 4) as i32*);
    this.lineColAt(e, (lcAddr + 8) as i32*, (lcAddr + 12) as i32*);
    ast.line = lc[0];
    ast.col = lc[1];
    ast.setEndSpan(lc[2], lc[3]); }
    ast.fileId = this.fileId;
  }

  parseInt(id: i32): i32 {
    let s = this.nodeStart(id);
    let e = this.nodeEnd(id);
    unsafe { if (s + 2 <= e && ((this.srcPtr as u8*)[s] as i32) == '\'') {
      let ch = (this.srcPtr as u8*)[s + 1] as i32;
      if (ch == '\\' && s + 3 <= e) {
        let esc = (this.srcPtr as u8*)[s + 2] as i32;
        if (esc == 'n') return '\n';
        if (esc == 'r') return '\r';
        if (esc == 't') return '\t';
        if (esc == '0') return '\0';
        return esc;
      }
      return ch;
    }
    if (s + 2 <= e && ((this.srcPtr as u8*)[s] as i32) == '0') {
      let x = (this.srcPtr as u8*)[s + 1] as i32;
      if (x == 'b' || x == 'B' || x == 'o' || x == 'O') {
        let isBin = (x == 'b' || x == 'B');
        let radix = 2 if isBin else 8;
        let maxDig = '1' if isBin else '7';
        let rv = 0;
        for (let i = s + 2; i < e; i++) {
          let ch = (this.srcPtr as u8*)[i] as i32;
          if (ch >= '0' && ch <= maxDig) rv = rv * radix + (ch - '0');
        }
        return rv;
      }
      if (x == 'x' || x == 'X') {
        let hv = 0;
        for (let i = s + 2; i < e; i++) {
          let ch = (this.srcPtr as u8*)[i] as i32;
          if (ch >= '0' && ch <= '9') hv = hv * 16 + (ch - '0');
          else if (ch >= 'A' && ch <= 'F') hv = hv * 16 + (10 + ch - 'A');
          else if (ch >= 'a' && ch <= 'f') hv = hv * 16 + (10 + ch - 'a');
        }
        return hv;
      }
    } }
    let v = 0;
    unsafe { let stepBox = (this.lcBuf + 16) as i32*;
    let i = s;
    while (i < e) {
      let dv = cstDigitVal(this.srcPtr, e, i, stepBox);
      if (dv >= 0) {
        v = v * 10 + dv;
        i += stepBox[0];
      } else {
        i += 1;
      }
    } }
    return v;
  }

  parseInt64(id: i32): i64 {
    let s = this.nodeStart(id);
    let e = this.nodeEnd(id);
    unsafe { if (s + 2 <= e && ((this.srcPtr as u8*)[s] as i32) == '\'') {
      let ch = (this.srcPtr as u8*)[s + 1] as i32;
      if (ch == '\\' && s + 3 <= e) {
        let esc = (this.srcPtr as u8*)[s + 2] as i32;
        if (esc == 'n') return '\n' as i64;
        if (esc == 'r') return '\r' as i64;
        if (esc == 't') return '\t' as i64;
        if (esc == '0') return '\0' as i64;
        return esc as i64;
      }
      return ch as i64;
    }
    if (s + 2 <= e && ((this.srcPtr as u8*)[s] as i32) == '0') {
      let x = (this.srcPtr as u8*)[s + 1] as i32;
      if (x == 'b' || x == 'B' || x == 'o' || x == 'O') {
        let isBin = (x == 'b' || x == 'B');
        let radix64 = 2i64 if isBin else 8i64;
        let maxDig = '1' if isBin else '7';
        let rv = 0i64;
        for (let i = s + 2; i < e; i++) {
          let ch = (this.srcPtr as u8*)[i] as i32;
          if (ch >= '0' && ch <= maxDig) rv = rv * radix64 + ((ch - '0') as i64);
        }
        return rv;
      }
      if (x == 'x' || x == 'X') {
        let hv = 0i64;
        for (let i = s + 2; i < e; i++) {
          let ch = (this.srcPtr as u8*)[i] as i32;
          if (ch >= '0' && ch <= '9') hv = hv * (16i64) + ((ch - '0') as i64);
          else if (ch >= 'A' && ch <= 'F') hv = hv * (16i64) + ((10 + ch - 'A') as i64);
          else if (ch >= 'a' && ch <= 'f') hv = hv * (16i64) + ((10 + ch - 'a') as i64);
        }
        return hv;
      }
    } }
    let v = 0i64;
    unsafe { let stepBox = (this.lcBuf + 16) as i32*;
    let i = s;
    while (i < e) {
      let dv = cstDigitVal(this.srcPtr, e, i, stepBox);
      if (dv >= 0) {
        v = v * (10i64) + (dv as i64);
        i += stepBox[0];
      } else {
        i += 1;
      }
    } }
    return v;
  }

  parseFloat(id: i32): f64 {
    let s = this.nodeStart(id);
    let e = this.nodeEnd(id);
    unsafe { let stepBox = (this.lcBuf + 16) as i32*;
    let scMark = scratchMark();
    let digits = scratchAlloc(FP_MAX_DIGITS + 2) as u8*;
    let sigDigits = 0;
    let decExp = 0;
    let stickyTrunc = false;
    let i = s;
    while (i < e) {
      if (((this.srcPtr as u8*)[i] as i32) == '_') { i += 1; continue; }
      let dv = cstDigitVal(this.srcPtr, e, i, stepBox);
      if (dv < 0) break;
      if (sigDigits == 0 && dv == 0) {
        // skip leading zeros before decimal point
      } else if (sigDigits < FP_MAX_DIGITS) {
        digits[sigDigits] = dv as u8;
        sigDigits += 1;
      } else {
        decExp += 1;
        if (dv != 0) stickyTrunc = true;
      }
      i += stepBox[0];
    }
    if (i < e && ((this.srcPtr as u8*)[i] as i32) == '.') {
      i += 1;
      while (i < e) {
        if (((this.srcPtr as u8*)[i] as i32) == '_') { i += 1; continue; }
        let dv = cstDigitVal(this.srcPtr, e, i, stepBox);
        if (dv < 0) break;
        if (sigDigits == 0 && dv == 0) {
          decExp -= 1;
        } else if (sigDigits < FP_MAX_DIGITS) {
          digits[sigDigits] = dv as u8;
          sigDigits += 1;
          decExp -= 1;
        } else {
          if (dv != 0) stickyTrunc = true;
        }
        i += stepBox[0];
      }
    }
    if (i < e) {
      let ec = (this.srcPtr as u8*)[i] as i32;
      if (ec == 'e' || ec == 'E') {
        i += 1;
        let expNeg = false;
        if (i < e) {
          let sc = (this.srcPtr as u8*)[i] as i32;
          if (sc == '-') { expNeg = true; i += 1; }
          else if (sc == '+') { i += 1; }
        }
        let expVal = 0;
        while (i < e) {
          let ch = (this.srcPtr as u8*)[i] as i32;
          if (ch == '_') { i += 1; continue; }
          if (ch < '0' || ch > '9') break;
          if (expVal < 100000) expVal = expVal * 10 + (ch - '0');
          i += 1;
        }
        if (expNeg) decExp -= expVal;
        else decExp += expVal;
      }
    }
    let fv = fpDecimalToF64(digits, sigDigits, decExp, stickyTrunc);
    scratchReset(scMark);
    return fv; }
  }

  unquote(id: i32, outLenPtr: i32*): usize {
    let s = this.nodeStart(id);
    let nByteLen = 0;
    unsafe {
      let p = this.arena.nodePtr(id);
      nByteLen = (p as i32*)[2];
    }
    let len = nByteLen if nByteLen >= 0 else 0;
    let ptr = this.srcPtr + (s as usize);
    unsafe { if (len >= 2 && ((ptr as u8*)[0] as i32) == '"') {
      return decodeEscapes(ptr + 1, len - 2, outLenPtr);
    }
    outLenPtr[0] = len; }
    return ptr;
  }
}

class SyntaxLowerState {
  errorCount: i32;
  fileId: i32;
  swCounter: i32;

  constructor() {
    this.errorCount = 0;
    this.fileId = 0;
    this.swCounter = 0;
  }
}

let gLowerState: SyntaxLowerState? = null;

function getLowerState(): SyntaxLowerState {
  let s = gLowerState;
  if (s != null) return s;
  let created = new SyntaxLowerState();
  gLowerState = created;
  return created;
}

export function glrLowerErrorCount(): i32 {
  return getLowerState().errorCount;
}

export function cstNodeListNew(initCap: i32): CstNodeList {
  unsafe { let v = (scratchAlloc(sizeof(CstNodeList))) as CstNodeList;
  v.count = 0;
  v.cap = initCap if initCap > 8 else 16;
  v.items = scratchAlloc(v.cap * 4) as i32*;
  return v; }
}

// File id (see `diagRegisterFile`) stamped on every AST node lowered next.
export function setLowerFileId(id: i32): void {
  getLowerState().fileId = id;
}

export function currentLowerFileId(): i32 {
  return getLowerState().fileId;
}

export function cstDigitVal(srcPtr: usize, end: i32, pos: i32, outStepPtr: i32*): i32 {
  if (pos >= end) return -1;
  unsafe { let b0 = (srcPtr as u8*)[pos] as i32;
  if (b0 >= '0' && b0 <= '9') {
    outStepPtr[0] = 1;
    return b0 - '0';
  }
  if (pos + 1 < end) {
    let b1 = (srcPtr as u8*)[pos + 1] as i32;
    if (b0 == 0xD9 && b1 >= 0xA0 && b1 <= 0xA9) {
      outStepPtr[0] = 2;
      return b1 - 0xA0;
    }
    if (b0 == 0xDB && b1 >= 0xB0 && b1 <= 0xB9) {
      outStepPtr[0] = 2;
      return b1 - 0xB0;
    }
  } }
  return -1;
}

export function hexDigitVal(ch: i32): i32 {
  if (ch >= '0' && ch <= '9') return ch - '0';
  if (ch >= 'a' && ch <= 'f') return 10 + (ch - 'a');
  if (ch >= 'A' && ch <= 'F') return 10 + (ch - 'A');
  return -1;
}

// Decodes `\n \t \r \0 \\ \" \' \xNN` in a string literal body. Zero-copy when there are no escapes.
function decodeEscapes(src: usize, len: i32, outLenPtr: i32*): usize {
  let hasEsc = false;
  for (let i = 0; i < len; i++) {
    unsafe { if (((src as u8*)[i] as i32) == '\\') { hasEsc = true; break; } }
  }
  if (!hasEsc) {
    unsafe { outLenPtr[0] = len; }
    return src;
  }
  let dst = alloc(len + 1);
  let o = 0;
  let i = 0;
  while (i < len) {
    unsafe { let c = (src as u8*)[i] as i32;
    if (c == '\\' && i + 1 < len) {
      let e = (src as u8*)[i + 1] as i32;
      if (e == 'x' && i + 3 < len) {
        let hi = hexDigitVal((src as u8*)[i + 2] as i32);
        let lo = hexDigitVal((src as u8*)[i + 3] as i32);
        if (hi >= 0 && lo >= 0) {
          (dst as u8*)[o] = ((hi << 4) | lo) as u8;
          o += 1;
          i += 4;
          continue;
        }
      }
      let d = -1;
      if (e == 'n') d = '\n';
      else if (e == 't') d = '\t';
      else if (e == 'r') d = '\r';
      else if (e == '0') d = '\0';
      else if (e == '\\' || e == '"' || e == '\'') d = e;
      if (d >= 0) {
        (dst as u8*)[o] = d as u8;
        o += 1;
        i += 2;
        continue;
      }
    }
    (dst as u8*)[o] = c as u8; }
    o += 1;
    i += 1;
  }
  unsafe { (dst as u8*)[o] = 0 as u8;
  outLenPtr[0] = o; }
  return dst;
}

export function setNormalizedTypeName(n: AstNode, p: usize, len: i32): void {
  unsafe { if (len > 0 && ((p as u8*)[0] as i32) >= 0x80) {
    let s = String.new(p, len as isize);
    if (s == "ص٣٢" || s == "صحيح٣٢") { n.namePtr = "i32" as usize; n.nameLen = 3; return; }
    if (s == "ص٦٤" || s == "صحيح٦٤") { n.namePtr = "i64" as usize; n.nameLen = 3; return; }
    if (s == "ع٣٢" || s == "عشري٣٢") { n.namePtr = "f32" as usize; n.nameLen = 3; return; }
    if (s == "ع٦٤" || s == "عشري٦٤") { n.namePtr = "f64" as usize; n.nameLen = 3; return; }
    if (s == "منطقي") { n.namePtr = "bool" as usize; n.nameLen = 4; return; }
    if (s == "نص") { n.namePtr = "string" as usize; n.nameLen = 6; return; }
    if (s == "فراغ") { n.namePtr = "void" as usize; n.nameLen = 4; return; }
    if (s == "حجم") { n.namePtr = "usize" as usize; n.nameLen = 5; return; }
    if (s == "بايت") { n.namePtr = "u8" as usize; n.nameLen = 2; return; }
  } }
  n.namePtr = p;
  n.nameLen = len;
}

export function glrIncLowerError(): void {
  getLowerState().errorCount += 1;
}
export function glrResetLowerErrors(): void {
  getLowerState().errorCount = 0;
}

export function nextSwitchTempId(): i32 {
  let st = getLowerState();
  let id = st.swCounter;
  st.swCounter += 1;
  return id;
}

const FP_MAX_DIGITS: i32 = 768;
const FP_BIG_WORDS: i32 = 224;

function fpBiMulAddU32(a: u32*, len: i32, mul: u32, add: u32): i32 {
  let carry = add as u64;
  let m64 = mul as u64;
  let curLen = len;
  for (let i = 0; i < curLen; i++) {
    unsafe { let prod = (a[i] as u64) * m64 + carry;
    a[i] = prod as u32;
    carry = prod >> 32; }
  }
  if (carry != (0 as u64) && curLen < FP_BIG_WORDS) {
    unsafe { a[curLen] = carry as u32; }
    curLen += 1;
  }
  return curLen;
}

function fpBiMulPow5(a: u32*, len: i32, exp: i32): i32 {
  let curLen = len;
  let e = exp;
  while (e >= 9) {
    curLen = fpBiMulAddU32(a, curLen, 1953125 as u32, 0 as u32);
    e -= 9;
  }
  if (e > 0) {
    let p = 1 as u32;
    for (let k = 0; k < e; k++) p = p * (5 as u32);
    curLen = fpBiMulAddU32(a, curLen, p, 0 as u32);
  }
  return curLen;
}

function fpBiShl(a: u32*, len: i32, bits: i32): i32 {
  if (len <= 0 || bits <= 0) return len;
  let wordShift = bits >> 5;
  let bitShift = bits & 31;
  if (bitShift == 0) {
    let newLen = len + wordShift;
    if (newLen > FP_BIG_WORDS) newLen = FP_BIG_WORDS;
    for (let i = newLen - 1; i >= wordShift; i--) {
      let src = i - wordShift;
      unsafe { a[i] = a[src] if src < len else (0 as u32); }
    }
    let zeroEnd = wordShift if wordShift < FP_BIG_WORDS else FP_BIG_WORDS;
    unsafe { for (let i = 0; i < zeroEnd; i++) a[i] = 0 as u32;
    while (newLen > 0 && a[newLen - 1] == (0 as u32)) newLen -= 1; }
    return newLen;
  }
  let inv = 32 - bitShift;
  let newLen = len + wordShift + 1;
  if (newLen > FP_BIG_WORDS) newLen = FP_BIG_WORDS;
  for (let i = newLen - 1; i >= 0; i--) {
    let hi = 0 as u32;
    let lo = 0 as u32;
    let srcHi = i - wordShift;
    let srcLo = srcHi - 1;
    unsafe { if (srcHi >= 0 && srcHi < len) hi = a[srcHi] << bitShift;
    if (srcLo >= 0 && srcLo < len) lo = a[srcLo] >> inv;
    a[i] = hi | lo; }
  }
  unsafe { while (newLen > 0 && a[newLen - 1] == (0 as u32)) newLen -= 1; }
  return newLen;
}

function fpBiCopyShl(dst: u32*, src: u32*, len: i32, bits: i32): i32 {
  if (len <= 0) return 0;
  let copyLen = len if len <= FP_BIG_WORDS else FP_BIG_WORDS;
  unsafe { for (let i = 0; i < copyLen; i++) dst[i] = src[i]; }
  return fpBiShl(dst, copyLen, bits);
}

function fpBiShr1(a: u32*, len: i32): i32 {
  let carry = 0 as u32;
  for (let i = len - 1; i >= 0; i--) {
    unsafe { let w = a[i];
    a[i] = (w >> 1) | carry;
    carry = (w & (1 as u32)) << 31; }
  }
  let curLen = len;
  unsafe { while (curLen > 0 && a[curLen - 1] == (0 as u32)) curLen -= 1; }
  return curLen;
}

function fpBiBitLen(a: u32*, len: i32): i32 {
  if (len <= 0) return 0;
  unsafe { let top = a[len - 1];
  let b = 0;
  while (top != (0 as u32)) {
    b += 1;
    top = top >> 1;
  }
  return (len - 1) * 32 + b; }
}

function fpBiCmp(a: u32*, al: i32, b: u32*, bl: i32): i32 {
  if (al != bl) return 1 if al > bl else -1;
  for (let i = al - 1; i >= 0; i--) {
    unsafe { let av = a[i];
    let bv = b[i];
    if (av != bv) return 1 if av > bv else -1; }
  }
  return 0;
}

function fpBiSub(a: u32*, al: i32, b: u32*, bl: i32): i32 {
  let borrow = 0 as u64;
  let base = (1 as u64) << 32;
  for (let i = 0; i < al; i++) {
    unsafe { let av = a[i] as u64;
    let bv = (b[i] as u64) if i < bl else (0 as u64);
    let sub = bv + borrow;
    if (av >= sub) {
      a[i] = (av - sub) as u32;
      borrow = 0 as u64;
    } else {
      a[i] = (base + av - sub) as u32;
      borrow = 1 as u64;
    } }
  }
  let curLen = al;
  unsafe { while (curLen > 0 && a[curLen - 1] == (0 as u32)) curLen -= 1; }
  return curLen;
}

function fpBitsToF64(bits: u64, buf: usize): f64 {
  unsafe { (buf as u64*)[0] = bits;
  return (buf as f64*)[0]; }
}

function fpBuildDecimal(num: u32*, digits: u8*, count: i32): i32 {
  let len = 0;
  let i = 0;
  while (i < count) {
    let chunk = 0 as u32;
    let mul = 1 as u32;
    let end = i + 9;
    if (end > count) end = count;
    while (i < end) {
      unsafe { chunk = chunk * (10 as u32) + (digits[i] as u32); }
      mul = mul * (10 as u32);
      i += 1;
    }
    len = fpBiMulAddU32(num, len, mul, chunk);
  }
  return len;
}

function fpDecimalToF64(digits: u8*, sigDigitsIn: i32, decExpIn: i32, stickyTrunc: bool): f64 {
  let sigDigits = sigDigitsIn;
  let decExp = decExpIn;
  unsafe { while (sigDigits > 0 && (digits[sigDigits - 1] as i32) == 0) {
    sigDigits -= 1;
    decExp += 1;
  } }
  if (sigDigits == 0) return 0.0;

  // Fast path (Clinger 1990): exact in binary64 when M < 10^15 and |e| <= 22.
  if (!stickyTrunc && sigDigits <= 15 && decExp >= -22 && decExp <= 22) {
    let m = 0 as u64;
    for (let k = 0; k < sigDigits; k++) {
      unsafe { m = m * (10 as u64) + (digits[k] as u64); }
    }
    let mf = m as f64;
    if (decExp == 0) return mf;
    let absExp = decExp if decExp > 0 else -decExp;
    let p10 = 1.0;
    for (let k = 0; k < absExp; k++) p10 = p10 * 10.0;
    if (decExp > 0) return mf * p10;
    return mf / p10;
  }

  let scMark = scratchMark();
  let bitsBuf = scratchAlloc(8);
  let posInfBits = (0x7ff00000 as u64) << 32;
  let sciExp = decExp + sigDigits;
  if (sciExp < -326) { scratchReset(scMark); return 0.0; }
  if (sciExp > 310) { let infV = fpBitsToF64(posInfBits, bitsBuf); scratchReset(scMark); return infV; }

  // Exact BigInt fallback: V = (num / den) * 2^binExp.
  unsafe { let num = scratchAlloc((FP_BIG_WORDS * 4) as usize) as u32*;
  let den = scratchAlloc((FP_BIG_WORDS * 4) as usize) as u32*;
  let tmp = scratchAlloc((FP_BIG_WORDS * 4) as usize) as u32*;
  let numLen = fpBuildDecimal(num, digits, sigDigits);
  den[0] = 1 as u32;
  let denLen = 1;
  let binExp = decExp;
  if (decExp > 0) {
    numLen = fpBiMulPow5(num, numLen, decExp);
  } else if (decExp < 0) {
    denLen = fpBiMulPow5(den, denLen, -decExp);
  }

  // Exact floor(log2(V)) = e2 so 2^e2 <= V < 2^(e2 + 1).
  let nl = fpBiBitLen(num, numLen);
  let dl = fpBiBitLen(den, denLen);
  let e2 = nl - dl + binExp;
  let ge = false;
  if (dl >= nl) {
    let tLen = fpBiCopyShl(tmp, num, numLen, dl - nl);
    ge = fpBiCmp(tmp, tLen, den, denLen) >= 0;
  } else {
    let tLen = fpBiCopyShl(tmp, den, denLen, nl - dl);
    ge = fpBiCmp(num, numLen, tmp, tLen) >= 0;
  }
  if (!ge) e2 -= 1;

  if (e2 > 1023) { let infV = fpBitsToF64(posInfBits, bitsBuf); scratchReset(scMark); return infV; }
  if (e2 < -1076) { scratchReset(scMark); return 0.0; }

  let lsbExp = (e2 - 52) if e2 >= -1022 else -1074;
  let shift = binExp - lsbExp;
  if (shift > 0) {
    numLen = fpBiShl(num, numLen, shift);
  } else if (shift < 0) {
    denLen = fpBiShl(den, denLen, -shift);
  }

  // Exact binary integer division: q = floor(num / den), num = num % den.
  let q = 0 as u64;
  let qnl = fpBiBitLen(num, numLen);
  let qdl = fpBiBitLen(den, denLen);
  if (qnl >= qdl) {
    let diff = qnl - qdl;
    let tmpLen = fpBiCopyShl(tmp, den, denLen, diff);
    for (let bit = diff; bit >= 0; bit--) {
      q = q << 1;
      if (fpBiCmp(num, numLen, tmp, tmpLen) >= 0) {
        numLen = fpBiSub(num, numLen, tmp, tmpLen);
        q = q | (1 as u64);
      }
      if (bit > 0) {
        tmpLen = fpBiShr1(tmp, tmpLen);
      }
    }
  }

  // Round-to-nearest-even using exact remainder comparison 2*rem vs den.
  numLen = fpBiShl(num, numLen, 1);
  let cmp = fpBiCmp(num, numLen, den, denLen);
  if (cmp > 0) {
    q = q + (1 as u64);
  } else if (cmp == 0) {
    if (stickyTrunc || ((q & (1 as u64)) != (0 as u64))) {
      q = q + (1 as u64);
    }
  }

  if (lsbExp == -1074) {
    let subV = fpBitsToF64(q, bitsBuf);
    scratchReset(scMark);
    return subV;
  }
  let one52 = (1 as u64) << 52;
  let one53 = (1 as u64) << 53;
  let mantMask = one52 - (1 as u64);
  if (q >= one53) {
    q = q >> 1;
    lsbExp += 1;
  }
  let expField = lsbExp + 52 + 1023;
  if (expField >= 2047) {
    let infV2 = fpBitsToF64(posInfBits, bitsBuf);
    scratchReset(scMark);
    return infV2;
  }
  let bits = ((expField as u64) << 52) | (q & mantMask);
  let resV = fpBitsToF64(bits, bitsBuf);
  scratchReset(scMark);
  return resV; }
}
