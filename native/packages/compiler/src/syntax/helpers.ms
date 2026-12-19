// SPDX-License-Identifier: AGPL-3.0-or-later
// Direct CstNode-tree to AstNode lowering (zero token-stream re-parsing).
import { alloc, scratchAlloc } from "@modelscript/std/mem/arena";
import { StringView } from "@modelscript/std/text/string-view";
import { AstNode } from "../ir/ast";
import { CST_ERROR, CstArena, CstNode } from "../parse/cst";
import { cstIsNamedRule } from "../../gen/cst-kinds";

export class CstNodeList {
  count: i32;
  cap: i32;
  items: i32*;
  _pad0: i32;

  @alloc(ManualScratch)
  push(id: i32): void {
    if (this.count >= this.cap) {
      let nc = this.cap * 2;
      let ni = scratchAlloc(nc * 4) as i32*;
      for (let i = 0; i < this.count; i++) ni[i] = this.items[i];
      this.items = ni;
      this.cap = nc;
    }
    this.items[this.count] = id;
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

  node(id: i32): CstNode {
    return this.arena.nodePtr(id) as CstNode;
  }

  textPtr(id: i32): usize {
    return this.srcPtr + (this.node(id).start as usize);
  }

  textLen(id: i32): i32 {
    let n = this.node(id);
    return n.end - n.start;
  }

  tokIs(id: i32, tokKind: i32): bool {
    if (id < 0) return false;
    let n = this.node(id);
    return n.firstChild < 0 && n.kind == tokKind;
  }

  litEq(id: i32, lit: usize): bool {
    if (id < 0) return false;
    let n = this.node(id);
    if (n.firstChild < 0 && (lit as u8*)[0] != 0 && (lit as u8*)[1] == 0) {
      let ch = (lit as u8*)[0] as i32;
      if (n.kind == 1000 + ch) return true;
    }
    let s = n.start;
    let len = n.end - s;
    let i = 0;
    while (i < len) {
      let lc = (lit as u8*)[i];
      if (lc == 0) return false;
      if ((this.srcPtr as u8*)[s + i] != lc) return false;
      i += 1;
    }
    return (lit as u8*)[len] == 0;
  }

  collectHelper(nodeId: i32, v: CstNodeList, depth: i32): void {
    if (nodeId < 0 || depth > 512) return;
    let ch = this.node(nodeId).firstChild;
    while (ch >= 0) {
      let cn = this.node(ch);
      if (cn.kind != CST_ERROR) {
        if (cn.firstChild < 0 || cstIsNamedRule(cn.kind)) {
          if (cn.firstChild >= 0 || cn.end > cn.start) {
            v.push(ch);
          }
        } else {
          this.collectHelper(ch, v, depth + 1);
        }
      }
      ch = cn.nextSibling;
    }
  }

  children(nodeId: i32): CstNodeList {
    let v = cstNodeListNew(16);
    this.collectHelper(nodeId, v, 0);
    return v;
  }

  @alloc(ManualScratch)
  buildLineStarts(maxOffset: i32): void {
    let lines = 1;
    if (this.srcPtr != 0) {
      for (let i = 0; i < maxOffset; i++) {
        if (((this.srcPtr as u8*)[i] as i32) == '\n') lines += 1;
      }
    }
    let ls = scratchAlloc(lines * 4) as i32*;
    ls[0] = 0;
    let idx = 1;
    if (this.srcPtr != 0) {
      for (let i = 0; i < maxOffset; i++) {
        if (((this.srcPtr as u8*)[i] as i32) == '\n') {
          ls[idx] = i + 1;
          idx += 1;
        }
      }
    }
    this.lineStarts = ls;
    this.lineCount = lines;
  }

  lineColAt(offset: i32, outLine: i32*, outCol: i32*): void {
    let lo = 0;
    let hi = this.lineCount - 1;
    while (lo < hi) {
      let mid = lo + ((hi - lo + 1) >> 1);
      if (this.lineStarts[mid] <= offset) lo = mid;
      else hi = mid - 1;
    }
    outLine[0] = lo + 1;
    let i = this.lineStarts[lo];
    let col1 = 1;
    if (this.srcPtr != 0) {
      while (i < offset) {
        let b = (this.srcPtr as u8*)[i] as i32;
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
    } else {
      col1 = offset - this.lineStarts[lo] + 1;
    }
    outCol[0] = col1;
  }

  setNodeSpan(ast: AstNode?, cstId: i32): void {
    if (cstId < 0 || ast == null) return;
    let cn = this.node(cstId);
    let lcAddr = this.lcBuf;
    let lc = lcAddr as i32*;
    this.lineColAt(cn.start, lc, (lcAddr + 4) as i32*);
    this.lineColAt(cn.end, (lcAddr + 8) as i32*, (lcAddr + 12) as i32*);
    ast.line = lc[0];
    ast.col = lc[1];
    ast.endLine = lc[2];
    ast.endCol = lc[3];
    ast.fileId = this.fileId;
  }

  @alloc(ManualScratch)
  parseInt(id: i32): i32 {
    let n = this.node(id);
    let s = n.start;
    let e = n.end;
    if (s + 2 <= e && ((this.srcPtr as u8*)[s] as i32) == '\'') {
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
    }
    let v = 0;
    let stepBox = scratchAlloc(4) as i32*;
    let i = s;
    while (i < e) {
      let dv = cstDigitVal(this.srcPtr, e, i, stepBox);
      if (dv >= 0) {
        v = v * 10 + dv;
        i += stepBox[0];
      } else {
        i += 1;
      }
    }
    return v;
  }

  @alloc(ManualScratch)
  parseInt64(id: i32): i64 {
    let n = this.node(id);
    let s = n.start;
    let e = n.end;
    if (s + 2 <= e && ((this.srcPtr as u8*)[s] as i32) == '\'') {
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
    }
    let v = 0i64;
    let stepBox = scratchAlloc(4) as i32*;
    let i = s;
    while (i < e) {
      let dv = cstDigitVal(this.srcPtr, e, i, stepBox);
      if (dv >= 0) {
        v = v * (10i64) + (dv as i64);
        i += stepBox[0];
      } else {
        i += 1;
      }
    }
    return v;
  }

  @alloc(ManualScratch)
  parseFloat(id: i32): f64 {
    let n = this.node(id);
    let s = n.start;
    let e = n.end;
    let i = s;
    let stepBox = scratchAlloc(4) as i32*;
    let intPart = 0.0;
    while (i < e) {
      if (((this.srcPtr as u8*)[i] as i32) == '_') { i += 1; continue; }
      let dv = cstDigitVal(this.srcPtr, e, i, stepBox);
      if (dv < 0) break;
      intPart = intPart * 10.0 + (dv as f64);
      i += stepBox[0];
    }
    let fracPart = 0.0;
    let fracScale = 1.0;
    if (i < e && ((this.srcPtr as u8*)[i] as i32) == '.') {
      i += 1;
      while (i < e) {
        if (((this.srcPtr as u8*)[i] as i32) == '_') { i += 1; continue; }
        let dv = cstDigitVal(this.srcPtr, e, i, stepBox);
        if (dv < 0) break;
        fracPart = fracPart * 10.0 + (dv as f64);
        fracScale = fracScale * 10.0;
        i += stepBox[0];
      }
    }
    let val = intPart + fracPart / fracScale;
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
          if (expVal < 10000) expVal = expVal * 10 + (ch - '0');
          i += 1;
        }
        if (expVal > 400) {
          if (expNeg) val = 0.0;
          else if (val != 0.0) val = 1.0e308 * 10.0;
        } else {
          let p10 = 1.0;
          for (let k = 0; k < expVal; k++) p10 = p10 * 10.0;
          if (expNeg) val = val / p10;
          else val = val * p10;
        }
      }
    }
    return val;
  }

  unquote(id: i32, outLenPtr: i32*): usize {
    let n = this.node(id);
    let len = n.end - n.start;
    let ptr = this.srcPtr + (n.start as usize);
    if (len >= 2 && ((ptr as u8*)[0] as i32) == '"') {
      return decodeEscapes(ptr + 1, len - 2, outLenPtr);
    }
    outLenPtr[0] = len;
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

@alloc(ManualScratch)
export function cstNodeListNew(initCap: i32): CstNodeList {
  let v = (scratchAlloc(sizeof(CstNodeList))) as CstNodeList;
  v.count = 0;
  v.cap = initCap if initCap > 8 else 16;
  v.items = scratchAlloc(v.cap * 4) as i32*;
  return v;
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
  let b0 = (srcPtr as u8*)[pos] as i32;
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
  }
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
    if (((src as u8*)[i] as i32) == '\\') { hasEsc = true; break; }
  }
  if (!hasEsc) {
    outLenPtr[0] = len;
    return src;
  }
  let dst = alloc(len + 1);
  let o = 0;
  let i = 0;
  while (i < len) {
    let c = (src as u8*)[i] as i32;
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
    (dst as u8*)[o] = c as u8;
    o += 1;
    i += 1;
  }
  (dst as u8*)[o] = 0 as u8;
  outLenPtr[0] = o;
  return dst;
}

export function setNormalizedTypeName(n: AstNode, p: usize, len: i32): void {
  if (len > 0 && ((p as u8*)[0] as i32) >= 0x80) {
    let s = StringView.new(p, len as isize);
    if (s == "ص٣٢" || s == "صحيح٣٢") { n.namePtr = "i32" as usize; n.nameLen = 3; return; }
    if (s == "ص٦٤" || s == "صحيح٦٤") { n.namePtr = "i64" as usize; n.nameLen = 3; return; }
    if (s == "ع٣٢" || s == "عشري٣٢") { n.namePtr = "f32" as usize; n.nameLen = 3; return; }
    if (s == "ع٦٤" || s == "عشري٦٤") { n.namePtr = "f64" as usize; n.nameLen = 3; return; }
    if (s == "منطقي") { n.namePtr = "bool" as usize; n.nameLen = 4; return; }
    if (s == "نص") { n.namePtr = "string" as usize; n.nameLen = 6; return; }
    if (s == "فراغ") { n.namePtr = "void" as usize; n.nameLen = 4; return; }
    if (s == "حجم") { n.namePtr = "usize" as usize; n.nameLen = 5; return; }
    if (s == "بايت") { n.namePtr = "u8" as usize; n.nameLen = 2; return; }
  }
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
