// SPDX-License-Identifier: AGPL-3.0-or-later
// Native Language Server Protocol (LSP) JSON-RPC server over stdio backed by the real compiler frontend.
// Stage-0 compatible: zero generics, no `Class*` pointer arrays, linked lists & typed primitive pointers only.
import { alloc } from "@modelscript/std/mem/arena";
import { bytesSliceEqual, copyBytes } from "@modelscript/std/mem/bytes";
import { print } from "@modelscript/std/sys/bootstrap/io";
import { STDIN_DESCRIPTOR, readDescriptor } from "@modelscript/std/sys/pal";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String } from "@modelscript/std/text/string";
import {
  AstNode,
  NodeKind,
} from "../ir/ast";
import {
  FieldInfo,
  FunctionInfo,
  GlobalInfo,
  NewtypeInfo,
  StructInfo,
  TY_BOOL,
  TY_ERROR,
  TY_F32,
  TY_F64,
  TY_I16,
  TY_I32,
  TY_I64,
  TY_I8,
  TY_NEVER,
  TY_NEWTYPE_BASE,
  TY_NULL,
  TY_STR,
  TY_STRUCT_BASE,
  TY_U16,
  TY_U32,
  TY_U64,
  TY_U8,
  TY_USIZE,
  TY_V128,
  TY_F32X4,
  TY_F64X2,
  TY_I32X4,
  TY_VOID,
  arrayElemType,
  arrayLen,
  fnTypeParamAt,
  fnTypeParamCount,
  fnTypeRetType,
  isArrayType,
  isFnType,
  isNewtypeId,
  isNullableType,
  isStructId,
  isTypedPtr,
  isUnitType,
  ptrElemType,
  unitBaseType,
  unwrapNullable,
} from "../ir/types";
import { CheckContext } from "../ir/symbols";
import { CST_ERROR, CstArena, CstNode } from "../parse/cst";
import { aotGlrLastArena, parseWithAot } from "../parse/driver";
import { glrLowerErrorCount, setLowerFileId } from "../syntax/helpers";
import { lowerGlrCstToAst } from "../syntax/lower";
import { elaborateProgram } from "../elaborate/index";
import { checkProgramPreOpt } from "../check/index";
import { setAccumulateErrors, setCheckerExitOnError } from "../check/diag";
import {
  DIAG_FORMAT_JSON,
  diagClearRecords,
  diagErrorAtFileIdSpan,
  diagRecordCount,
  diagRecordGetCol,
  diagRecordGetEndCol,
  diagRecordGetEndLine,
  diagRecordGetLine,
  diagRecordGetMsg,
  diagRecordGetSeverity,
  diagRegisterFile,
  diagRegisterFileSource,
  diagReset,
  diagSetFormat,
} from "../diag";

// LSP SymbolKind constants (subset matching ModelScript top-level declarations).
const LSP_SYM_CLASS: i32 = 5;
const LSP_SYM_ENUM: i32 = 10;
const LSP_SYM_INTERFACE: i32 = 11;
const LSP_SYM_FUNCTION: i32 = 12;
const LSP_SYM_VARIABLE: i32 = 13;
const LSP_SYM_STRUCT: i32 = 23;
const LSP_SYM_TYPE_PARAM: i32 = 26;

// LSP DiagnosticSeverity constants.
const LSP_DIAG_ERROR: i32 = 1;
const LSP_DIAG_WARNING: i32 = 2;
const LSP_DIAG_INFO: i32 = 3;

// WASI EINTR errno (negated when returned by readDescriptor).
const NEG_EINTR: i32 = -27;

// ---------------------------------------------------------------------------
// JSON encoding & decoding helpers (Stage-0, zero generics)
// ---------------------------------------------------------------------------

function lspHexDigit(b: i32): i32 {
  if (b >= 48 && b <= 57) return b - 48;
  if (b >= 65 && b <= 70) return b - 55;
  if (b >= 97 && b <= 102) return b - 87;
  return -1;
}

function lspAppendUtf8(b: ByteBuffer, cp: i32): void {
  if (cp < 0) return;
  if (cp <= 0x7F) {
    b.writeByte(cp);
  } else if (cp <= 0x7FF) {
    b.writeByte(0xC0 | ((cp >> 6) & 0x1F));
    b.writeByte(0x80 | (cp & 0x3F));
  } else if (cp <= 0xFFFF) {
    b.writeByte(0xE0 | ((cp >> 12) & 0x0F));
    b.writeByte(0x80 | ((cp >> 6) & 0x3F));
    b.writeByte(0x80 | (cp & 0x3F));
  } else if (cp <= 0x10FFFF) {
    b.writeByte(0xF0 | ((cp >> 18) & 0x07));
    b.writeByte(0x80 | ((cp >> 12) & 0x3F));
    b.writeByte(0x80 | ((cp >> 6) & 0x3F));
    b.writeByte(0x80 | (cp & 0x3F));
  }
}

function lspWriteJsonString(b: ByteBuffer, s: String): void {
  b.writeByte(34); // '"'
  if (s.isValid() && s.len > 0) {
    let data = s.data;
    let n = s.len;
    let idx: isize = 0;
    while (idx < n) {
      let c = data[idx] as i32;
      if (c == 34) { b.writeByte(92); b.writeByte(34); }
      else if (c == 92) { b.writeByte(92); b.writeByte(92); }
      else if (c == 10) { b.writeByte(92); b.writeByte(110); }
      else if (c == 13) { b.writeByte(92); b.writeByte(114); }
      else if (c == 9) { b.writeByte(92); b.writeByte(116); }
      else if (c == 8) { b.writeByte(92); b.writeByte(98); }
      else if (c == 12) { b.writeByte(92); b.writeByte(102); }
      else if (c < 32) {
        let hi = (c >> 4) & 15;
        let lo = c & 15;
        b.writeString("\\u00" as u8*);
        b.writeByte(48 + hi if hi < 10 else 87 + hi);
        b.writeByte(48 + lo if lo < 10 else 87 + lo);
      } else {
        b.writeByte(c);
      }
      idx += 1;
    }
  }
  b.writeByte(34); // '"'
}

function lspSkipWs(src: String, pos: isize, limit: isize): isize {
  let p = pos;
  while (p < limit) {
    let c = src.data[p] as i32;
    if (c == 32 || c == 9 || c == 10 || c == 13) {
      p += 1;
    } else {
      break;
    }
  }
  return p;
}

function lspParseHex4(src: String, pos: isize, limit: isize): i32 {
  if (pos + 4 > limit) return -1;
  let d0 = lspHexDigit(src.data[pos] as i32);
  let d1 = lspHexDigit(src.data[pos + 1] as i32);
  let d2 = lspHexDigit(src.data[pos + 2] as i32);
  let d3 = lspHexDigit(src.data[pos + 3] as i32);
  if (d0 < 0 || d1 < 0 || d2 < 0 || d3 < 0) return -1;
  return (d0 << 12) | (d1 << 8) | (d2 << 4) | d3;
}

function lspSkipJsonString(src: String, pos: isize, limit: isize): isize {
  if (pos >= limit || (src.data[pos] as i32) != 34) return pos;
  let p = pos + 1;
  while (p < limit) {
    let c = src.data[p] as i32;
    if (c == 92) {
      p += 2;
    } else if (c == 34) {
      return p + 1;
    } else {
      p += 1;
    }
  }
  return limit;
}

function lspSkipJsonValue(src: String, pos: isize, limit: isize): isize {
  let p = lspSkipWs(src, pos, limit);
  if (p >= limit) return limit;
  let c = src.data[p] as i32;
  if (c == 34) return lspSkipJsonString(src, p, limit);
  if (c == 123 || c == 91) { // '{' or '['
    let depth = 1;
    p += 1;
    while (p < limit && depth > 0) {
      let ch = src.data[p] as i32;
      if (ch == 34) {
        p = lspSkipJsonString(src, p, limit);
      } else if (ch == 123 || ch == 91) {
        depth += 1;
        p += 1;
      } else if (ch == 125 || ch == 93) {
        depth -= 1;
        p += 1;
      } else {
        p += 1;
      }
    }
    return p;
  }
  while (p < limit) {
    let ch = src.data[p] as i32;
    if (ch == 44 || ch == 125 || ch == 93 || ch == 32 || ch == 9 || ch == 10 || ch == 13) break;
    p += 1;
  }
  return p;
}

function lspDecodeJsonString(src: String, pos: isize, limit: isize, endOut: i32*): String {
  let p = lspSkipWs(src, pos, limit);
  if (p >= limit || (src.data[p] as i32) != 34) {
    if ((endOut as usize) != 0) endOut[0] = p as i32;
    return String.new(0, 0);
  }
  p += 1;
  let out = new ByteBuffer(64);
  while (p < limit) {
    let c = src.data[p] as i32;
    if (c == 34) {
      p += 1;
      break;
    }
    if (c == 92 && p + 1 < limit) {
      let esc = src.data[p + 1] as i32;
      p += 2;
      if (esc == 34) out.writeByte(34);
      else if (esc == 92) out.writeByte(92);
      else if (esc == 47) out.writeByte(47);
      else if (esc == 98) out.writeByte(8);
      else if (esc == 102) out.writeByte(12);
      else if (esc == 110) out.writeByte(10);
      else if (esc == 114) out.writeByte(13);
      else if (esc == 116) out.writeByte(9);
      else if (esc == 117) {
        let code = lspParseHex4(src, p, limit);
        if (code >= 0) {
          p += 4;
          // Handle UTF-16 surrogate pairs.
          if (code >= 0xD800 && code <= 0xDBFF && p + 6 <= limit) {
            if ((src.data[p] as i32) == 92 && (src.data[p + 1] as i32) == 117) {
              let low = lspParseHex4(src, p + 2, limit);
              if (low >= 0xDC00 && low <= 0xDFFF) {
                let full = 0x10000 + (((code - 0xD800) << 10) | (low - 0xDC00));
                lspAppendUtf8(out, full);
                p += 6;
                continue;
              }
            }
          }
          lspAppendUtf8(out, code);
        }
      } else {
        out.writeByte(esc);
      }
    } else {
      out.writeByte(c);
      p += 1;
    }
  }
  if ((endOut as usize) != 0) endOut[0] = p as i32;
  let copyPtr = alloc(out.len + 1) as u8*;
  if (out.len > 0) copyBytes(copyPtr as usize, out.data as usize, out.len);
  copyPtr[out.len] = 0u8;
  return String.fromBytes(copyPtr, out.len);
}

function lspFindObjectField(src: String, objStart: isize, limit: isize, key: String): isize {
  let p = lspSkipWs(src, objStart, limit);
  if (p >= limit || (src.data[p] as i32) != 123) return -1; // '{'
  p += 1;
  let endBuf = alloc(4) as i32*;
  while (p < limit) {
    p = lspSkipWs(src, p, limit);
    if (p >= limit || (src.data[p] as i32) == 125) return -1; // '}'
    if ((src.data[p] as i32) == 44) { // ','
      p += 1;
      continue;
    }
    if ((src.data[p] as i32) != 34) return -1;
    let decodedKey = lspDecodeJsonString(src, p, limit, endBuf);
    p = lspSkipWs(src, endBuf[0] as isize, limit);
    if (p >= limit || (src.data[p] as i32) != 58) return -1; // ':'
    p = lspSkipWs(src, p + 1, limit);
    if (decodedKey.equals(key)) return p;
    p = lspSkipJsonValue(src, p, limit);
  }
  return -1;
}

function lspFindArrayFirst(src: String, arrStart: isize, limit: isize): isize {
  let p = lspSkipWs(src, arrStart, limit);
  if (p >= limit || (src.data[p] as i32) != 91) return -1; // '['
  p = lspSkipWs(src, p + 1, limit);
  if (p >= limit || (src.data[p] as i32) == 93) return -1; // ']'
  return p;
}

function lspReadI32(src: String, pos: isize, limit: isize): i32 {
  let p = lspSkipWs(src, pos, limit);
  if (p >= limit) return 0;
  let neg = false;
  if ((src.data[p] as i32) == 45) {
    neg = true;
    p += 1;
  }
  let val: i32 = 0;
  while (p < limit) {
    let c = src.data[p] as i32;
    if (c < 48 || c > 57) break;
    val = val * 10 + (c - 48);
    p += 1;
  }
  return -val if neg else val;
}

function lspReadRawValue(src: String, pos: isize, limit: isize): String {
  let p = lspSkipWs(src, pos, limit);
  if (p >= limit) return String.new(0, 0);
  let endPos = lspSkipJsonValue(src, p, limit);
  if (endPos <= p) return String.new(0, 0);
  return src.slice(p, endPos);
}

// ---------------------------------------------------------------------------
// LSP Content-Length framing reader & writer over stdio
// ---------------------------------------------------------------------------

class LspReader {
  bufPtr: usize;
  bufCap: i32;
  bufStart: i32;
  bufEnd: i32;
  eof: bool;

  constructor(cap: i32) {
    let c = cap if cap > 4096 else 16384;
    this.bufPtr = alloc(c as usize);
    this.bufCap = c;
    this.bufStart = 0;
    this.bufEnd = 0;
    this.eof = false;
  }

  private compact(): void {
    if (this.bufStart <= 0) return;
    let avail = this.bufEnd - this.bufStart;
    if (avail > 0) {
      copyBytes(this.bufPtr, this.bufPtr + (this.bufStart as usize), avail as isize);
    }
    this.bufStart = 0;
    this.bufEnd = avail;
  }

  private fillMore(): i32 {
    if (this.eof) return 0;
    if (this.bufEnd >= this.bufCap) {
      this.compact();
      if (this.bufEnd >= this.bufCap) {
        let newCap = this.bufCap * 2;
        let newPtr = alloc(newCap as usize);
        let avail = this.bufEnd - this.bufStart;
        if (avail > 0) {
          copyBytes(newPtr, this.bufPtr + (this.bufStart as usize), avail as isize);
        }
        this.bufPtr = newPtr;
        this.bufCap = newCap;
        this.bufStart = 0;
        this.bufEnd = avail;
      }
    }
    let space = this.bufCap - this.bufEnd;
    if (space > 4096) space = 4096;
    while (true) {
      let n = readDescriptor(STDIN_DESCRIPTOR, this.bufPtr + (this.bufEnd as usize), space as usize);
      if (n == NEG_EINTR) continue;
      if (n <= 0) {
        this.eof = true;
        return 0;
      }
      this.bufEnd += n;
      return n;
    }
    return 0;
  }

  private findHeaderEnd(): i32 {
    let b = this.bufPtr as u8*;
    let p = this.bufStart;
    while (p + 3 < this.bufEnd) {
      if (b[p] == 13u8 && b[p + 1] == 10u8 && b[p + 2] == 13u8 && b[p + 3] == 10u8) {
        return p;
      }
      p += 1;
    }
    return -1;
  }

  private parseContentLength(hdrStart: i32, hdrEnd: i32): i32 {
    let b = this.bufPtr as u8*;
    let prefix: String = "content-length:";
    let p = hdrStart;
    while (p < hdrEnd) {
      let lineEnd = p;
      while (lineEnd < hdrEnd && b[lineEnd] != 10u8) lineEnd += 1;
      let trimEnd = lineEnd;
      if (trimEnd > p && b[trimEnd - 1] == 13u8) trimEnd -= 1;
      if (trimEnd - p >= prefix.len as i32) {
        let matched = true;
        for (let k: isize = 0; k < prefix.len; k += 1) {
          let ch = b[p + (k as i32)] as i32;
          if (ch >= 65 && ch <= 90) ch += 32;
          if (ch != (prefix.data[k] as i32)) {
            matched = false;
            break;
          }
        }
        if (matched) {
          let vp = p + (prefix.len as i32);
          while (vp < trimEnd && (b[vp] == 32u8 || b[vp] == 9u8)) vp += 1;
          let acc: i32 = 0;
          let sawDigit = false;
          while (vp < trimEnd) {
            let d = b[vp] as i32;
            if (d < 48 || d > 57) break;
            sawDigit = true;
            acc = acc * 10 + (d - 48);
            vp += 1;
          }
          return acc if sawDigit else -1;
        }
      }
      p = lineEnd + 1;
    }
    return -1;
  }

  readMessage(): String {
    while (true) {
      let hdrEnd = this.findHeaderEnd();
      if (hdrEnd >= 0) {
        let contentLen = this.parseContentLength(this.bufStart, hdrEnd);
        this.bufStart = hdrEnd + 4;
        if (contentLen < 0) {
          return String.new(0, 0);
        }
        let bodyPtr = alloc((contentLen + 1) as usize) as u8*;
        let got: i32 = 0;
        let avail = this.bufEnd - this.bufStart;
        if (avail > 0) {
          let take = avail if avail < contentLen else contentLen;
          copyBytes(bodyPtr as usize, this.bufPtr + (this.bufStart as usize), take as isize);
          this.bufStart += take;
          got += take;
        }
        while (got < contentLen) {
          let want = contentLen - got;
          let n = readDescriptor(STDIN_DESCRIPTOR, (bodyPtr as usize) + (got as usize), want as usize);
          if (n == NEG_EINTR) continue;
          if (n <= 0) {
            this.eof = true;
            return String.new(0, 0);
          }
          got += n;
        }
        bodyPtr[contentLen] = 0u8;
        return String.fromBytes(bodyPtr, contentLen as isize);
      }
      if (this.fillMore() <= 0) {
        return String.new(0, 0);
      }
    }
    return String.new(0, 0);
  }
}

function sendLspFrame(body: ByteBuffer): void {
  let hdr = new ByteBuffer(64);
  hdr.writeString("Content-Length: " as u8*);
  hdr.writeDecimalI32(body.len as i32);
  hdr.writeString("\r\n\r\n" as u8*);
  print(hdr.data as usize, hdr.len as usize);
  print(body.data as usize, body.len as usize);
}

function sendLspResult(rawId: String, resultJson: String): void {
  let b = new ByteBuffer(resultJson.len + 64);
  b.writeString("{\"jsonrpc\":\"2.0\",\"id\":" as u8*);
  b.writeView(rawId);
  b.writeString(",\"result\":" as u8*);
  b.writeView(resultJson);
  b.writeByte(125); // '}'
  sendLspFrame(b);
}

function sendLspError(rawId: String, code: i32, msg: String): void {
  let b = new ByteBuffer(msg.len + 96);
  b.writeString("{\"jsonrpc\":\"2.0\",\"id\":" as u8*);
  b.writeView(rawId);
  b.writeString(",\"error\":{\"code\":" as u8*);
  b.writeDecimalI32(code);
  b.writeString(",\"message\":" as u8*);
  lspWriteJsonString(b, msg);
  b.writeString("}}" as u8*);
  sendLspFrame(b);
}

// ---------------------------------------------------------------------------
// Document symbols & open document table (linked lists, zero generics)
// ---------------------------------------------------------------------------

class LspSymbol {
  name: String;
  lspKind: i32;
  nodeKind: i32;
  line: i32;
  col: i32;
  endLine: i32;
  endCol: i32;
  declNode: AstNode?;
  next: LspSymbol?;

  constructor(
    name: String,
    lspKind: i32,
    nodeKind: i32,
    line: i32,
    col: i32,
    endLine: i32,
    endCol: i32,
    declNode: AstNode?
  ) {
    this.name = name;
    this.lspKind = lspKind;
    this.nodeKind = nodeKind;
    this.line = line;
    this.col = col;
    this.endLine = endLine;
    this.endCol = endCol;
    this.declNode = declNode;
    this.next = null;
  }
}

class LspDoc {
  uri: String;
  textPtr: usize;
  textLen: i32;
  prog: AstNode?;
  checkCtx: CheckContext?;
  symbols: LspSymbol?;
  next: LspDoc?;

  constructor(uri: String, textPtr: usize, textLen: i32) {
    this.uri = uri;
    this.textPtr = textPtr;
    this.textLen = textLen;
    this.prog = null;
    this.checkCtx = null;
    this.symbols = null;
    this.next = null;
  }
}

let gDocsHead: LspDoc? = null;

function findDoc(uri: String): LspDoc? {
  let cur = gDocsHead;
  while (cur != null) {
    if (cur.uri.equals(uri)) return cur;
    cur = cur.next;
  }
  return null;
}

function copyTextToArena(text: String): usize {
  let buf = alloc((text.len + 1) as usize) as u8*;
  if (text.len > 0) copyBytes(buf as usize, text.data as usize, text.len);
  buf[text.len] = 0u8;
  return buf as usize;
}

function upsertDoc(uri: String, text: String): LspDoc {
  let existing = findDoc(uri);
  let bufPtr = copyTextToArena(text);
  if (existing != null) {
    existing.textPtr = bufPtr;
    existing.textLen = text.len as i32;
    existing.prog = null;
    existing.checkCtx = null;
    existing.symbols = null;
    return existing;
  }
  let uriPtr = copyTextToArena(uri);
  let doc = new LspDoc(String.new(uriPtr, uri.len), bufPtr, text.len as i32);
  doc.next = gDocsHead;
  gDocsHead = doc;
  return doc;
}

function removeDoc(uri: String): void {
  let prev: LspDoc? = null;
  let cur = gDocsHead;
  while (cur != null) {
    if (cur.uri.equals(uri)) {
      if (prev == null) gDocsHead = cur.next;
      else prev.next = cur.next;
      return;
    }
    prev = cur;
    cur = cur.next;
  }
}

// ---------------------------------------------------------------------------
// Type & signature formatting helpers
// ---------------------------------------------------------------------------

function lspWriteTypeName(b: ByteBuffer, ctx: CheckContext?, ty: i32): void {
  switch (ty) {
    case TY_I8: { b.writeString("i8" as u8*); return; }
    case TY_I16: { b.writeString("i16" as u8*); return; }
    case TY_I32: { b.writeString("i32" as u8*); return; }
    case TY_I64: { b.writeString("i64" as u8*); return; }
    case TY_F32: { b.writeString("f32" as u8*); return; }
    case TY_F64: { b.writeString("f64" as u8*); return; }
    case TY_U8: { b.writeString("u8" as u8*); return; }
    case TY_U16: { b.writeString("u16" as u8*); return; }
    case TY_U32: { b.writeString("u32" as u8*); return; }
    case TY_U64: { b.writeString("u64" as u8*); return; }
    case TY_BOOL: { b.writeString("bool" as u8*); return; }
    case TY_VOID: { b.writeString("void" as u8*); return; }
    case TY_NEVER: { b.writeString("never" as u8*); return; }
    case TY_USIZE: { b.writeString("usize" as u8*); return; }
    case TY_V128: { b.writeString("v128" as u8*); return; }
    case TY_F32X4: { b.writeString("f32x4" as u8*); return; }
    case TY_F64X2: { b.writeString("f64x2" as u8*); return; }
    case TY_I32X4: { b.writeString("i32x4" as u8*); return; }
    case TY_STR: { b.writeString("str" as u8*); return; }
    case TY_NULL: { b.writeString("null" as u8*); return; }
    case TY_ERROR: { b.writeString("<error>" as u8*); return; }
    default: break;
  }
  if (isUnitType(ty)) {
    if (unitBaseType(ty) == TY_F32) b.writeString("f32" as u8*);
    else b.writeString("f64" as u8*);
    return;
  }
  if (isNullableType(ty)) {
    lspWriteTypeName(b, ctx, unwrapNullable(ty));
    b.writeByte(63); // '?'
    return;
  }
  if (isFnType(ty)) {
    b.writeByte(40); // '('
    let pc = fnTypeParamCount(ty);
    for (let pi = 0; pi < pc; pi += 1) {
      if (pi > 0) b.writeString(", " as u8*);
      lspWriteTypeName(b, ctx, fnTypeParamAt(ty, pi));
    }
    b.writeString(") => " as u8*);
    lspWriteTypeName(b, ctx, fnTypeRetType(ty));
    return;
  }
  if (isArrayType(ty)) {
    lspWriteTypeName(b, ctx, arrayElemType(ty));
    b.writeByte(91); // '['
    b.writeDecimalI32(arrayLen(ty));
    b.writeByte(93); // ']'
    return;
  }
  if (isNewtypeId(ty) && ctx != null) {
    let ntPtr = ctx.findNewtypeById(ty - TY_NEWTYPE_BASE);
    if (ntPtr != 0) {
      let nt = ntPtr as NewtypeInfo;
      if (nt.namePtr != 0 && nt.nameLen > 0) {
        b.writeBytes(nt.namePtr as u8*, nt.nameLen as isize);
        return;
      }
    }
  }
  if (isTypedPtr(ty)) {
    lspWriteTypeName(b, ctx, ptrElemType(ty));
    b.writeByte(42); // '*'
    return;
  }
  if (isStructId(ty) && ctx != null) {
    let stPtr = ctx.findStructById(ty - TY_STRUCT_BASE);
    if (stPtr != 0) {
      let st = stPtr as StructInfo;
      if (st.namePtr != 0 && st.nameLen > 0) {
        b.writeBytes(st.namePtr as u8*, st.nameLen as isize);
        return;
      }
    }
  }
  b.writeString("unknown" as u8*);
}

function lspWriteTypeNodeText(b: ByteBuffer, tn: AstNode?): void {
  if (tn == null) {
    b.writeString("unknown" as u8*);
    return;
  }
  if (tn.namePtr != 0 && tn.nameLen > 0) {
    b.writeBytes(tn.namePtr as u8*, tn.nameLen as isize);
  } else {
    b.writeString("unknown" as u8*);
  }
}

function lspWriteRangeJson(b: ByteBuffer, startLine1: i32, startCol1: i32, endLine1: i32, endCol1: i32, nameLen: i32): void {
  let sl = (startLine1 - 1) if startLine1 > 0 else 0;
  let sc = (startCol1 - 1) if startCol1 > 0 else 0;
  let el = (endLine1 - 1) if endLine1 > 0 else sl;
  let ec = (endCol1 - 1) if endCol1 > 0 else (sc + (nameLen if nameLen > 0 else 1));
  if (el < sl) el = sl;
  if (el == sl && ec <= sc) ec = sc + (nameLen if nameLen > 0 else 1);
  b.writeString("{\"start\":{\"line\":" as u8*);
  b.writeDecimalI32(sl);
  b.writeString(",\"character\":" as u8*);
  b.writeDecimalI32(sc);
  b.writeString("},\"end\":{\"line\":" as u8*);
  b.writeDecimalI32(el);
  b.writeString(",\"character\":" as u8*);
  b.writeDecimalI32(ec);
  b.writeString("}}" as u8*);
}

// ---------------------------------------------------------------------------
// CST error reporting & frontend analysis
// ---------------------------------------------------------------------------

function lspHasCstError(arena: CstArena, nodeId: i32, depth: i32): bool {
  if ((arena as usize) == 0 || depth > 1024 || nodeId < 0) return false;
  let n = arena.nodePtr(nodeId) as CstNode;
  if (n.kind == CST_ERROR) return true;
  let ch = n.firstChild;
  while (ch >= 0) {
    if (lspHasCstError(arena, ch, depth + 1)) return true;
    ch = (arena.nodePtr(ch) as CstNode).nextSibling;
  }
  return false;
}

function lspOffsetToLineCol(src: String, offset: isize, outLine: i32*, outCol: i32*): void {
  let line = 1;
  let col = 1;
  let i: isize = 0;
  while (i < offset && i < src.len) {
    if ((src.data[i] as i32) == 10) {
      line += 1;
      col = 1;
    } else {
      col += 1;
    }
    i += 1;
  }
  outLine[0] = line;
  outCol[0] = col;
}

function lspReportCstErrors(
  fid: i32,
  arena: CstArena,
  nodeId: i32,
  src: String,
  depth: i32,
  seenStarts: i32*,
  seenEnds: i32*,
  countOut: i32*,
  maxErrors: i32
): void {
  if ((arena as usize) == 0 || depth > 1024 || nodeId < 0 || countOut[0] >= maxErrors) return;
  let n = arena.nodePtr(nodeId) as CstNode;
  if (n.kind == CST_ERROR) {
    let start: isize = n.start as isize;
    if (start < 0) start = 0;
    if (start > src.len) start = src.len;
    let end: isize = n.end as isize;
    if (end < start) end = start;
    if (end > src.len) end = src.len;
    for (let si = 0; si < countOut[0]; si += 1) {
      if (seenStarts[si] == (start as i32) && seenEnds[si] == (end as i32)) return;
    }
    let idx = countOut[0];
    seenStarts[idx] = start as i32;
    seenEnds[idx] = end as i32;
    countOut[0] = idx + 1;

    let lcBuf = alloc(8) as i32*;
    lspOffsetToLineCol(src, start, lcBuf, (lcBuf as usize + 4) as i32*);
    let line = lcBuf[0];
    let col = lcBuf[1];
    lspOffsetToLineCol(src, end, lcBuf, (lcBuf as usize + 4) as i32*);
    let endLine = lcBuf[0];
    let endCol = lcBuf[1];

    let snipLen = end - start;
    if (snipLen > 32) snipLen = 32;
    let clippedLen: isize = 0;
    while (clippedLen < snipLen) {
      let ch = src.data[start + clippedLen] as i32;
      if (ch == 10 || ch == 13) break;
      clippedLen += 1;
    }
    let msg: String = "unexpected syntax";
    if (clippedLen > 0) {
      let mb = new ByteBuffer(48);
      mb.writeString("unexpected '" as u8*);
      mb.writeBytes((src.data as usize + start as usize) as u8*, clippedLen);
      mb.writeByte(39); // '\''
      msg = mb.toView();
    }
    diagErrorAtFileIdSpan(fid, line, col, endLine, endCol, msg);
    return;
  }
  let ch = n.firstChild;
  while (ch >= 0) {
    lspReportCstErrors(fid, arena, ch, src, depth + 1, seenStarts, seenEnds, countOut, maxErrors);
    ch = (arena.nodePtr(ch) as CstNode).nextSibling;
  }
}

function lspNodeToSymbolKind(nodeKind: i32): i32 {
  if (nodeKind == NodeKind.Fn || nodeKind == NodeKind.MacroFn) return LSP_SYM_FUNCTION;
  if (nodeKind == NodeKind.Struct) return LSP_SYM_STRUCT;
  if (nodeKind == NodeKind.Class) return LSP_SYM_CLASS;
  if (nodeKind == NodeKind.Enum) return LSP_SYM_ENUM;
  if (nodeKind == NodeKind.Trait) return LSP_SYM_INTERFACE;
  if (nodeKind == NodeKind.Newtype) return LSP_SYM_TYPE_PARAM;
  if (nodeKind == NodeKind.GlobalLet) return LSP_SYM_VARIABLE;
  return 0;
}

function lspCollectSymbols(prog: AstNode): LspSymbol? {
  let head: LspSymbol? = null;
  let tail: LspSymbol? = null;
  let cur = prog.firstChild;
  while (cur != null) {
    let sk = lspNodeToSymbolKind(cur.kind);
    if (sk != 0 && cur.namePtr != 0 && cur.nameLen > 0) {
      let sym = new LspSymbol(
        cur.nameView(),
        sk,
        cur.kind,
        cur.line,
        cur.col,
        cur.getEndLine(),
        cur.getEndCol(),
        cur
      );
      if (tail == null) {
        head = sym;
        tail = sym;
      } else {
        tail.next = sym;
        tail = sym;
      }
    }
    cur = cur.next;
  }
  return head;
}

function publishDiagnostics(doc: LspDoc): void {
  let b = new ByteBuffer(256);
  b.writeString("{\"jsonrpc\":\"2.0\",\"method\":\"textDocument/publishDiagnostics\",\"params\":{\"uri\":" as u8*);
  lspWriteJsonString(b, doc.uri);
  b.writeString(",\"diagnostics\":[" as u8*);
  let count = diagRecordCount();
  let first = true;
  for (let i = 0; i < count; i += 1) {
    let ln = diagRecordGetLine(i);
    let cl = diagRecordGetCol(i);
    let eln = diagRecordGetEndLine(i);
    let ecl = diagRecordGetEndCol(i);
    let sevStr = diagRecordGetSeverity(i);
    let msg = diagRecordGetMsg(i);
    let sev = LSP_DIAG_ERROR;
    if (sevStr.startsWith("warning")) sev = LSP_DIAG_WARNING;
    else if (sevStr.startsWith("note")) sev = LSP_DIAG_INFO;
    if (!first) b.writeByte(44); // ','
    first = false;
    b.writeString("{\"range\":" as u8*);
    lspWriteRangeJson(b, ln, cl, eln, ecl, 1);
    b.writeString(",\"severity\":" as u8*);
    b.writeDecimalI32(sev);
    b.writeString(",\"source\":\"msc\",\"message\":" as u8*);
    lspWriteJsonString(b, msg);
    b.writeByte(125); // '}'
  }
  b.writeString("]}}" as u8*);
  sendLspFrame(b);
}

function publishEmptyDiagnostics(uri: String): void {
  let b = new ByteBuffer(128);
  b.writeString("{\"jsonrpc\":\"2.0\",\"method\":\"textDocument/publishDiagnostics\",\"params\":{\"uri\":" as u8*);
  lspWriteJsonString(b, uri);
  b.writeString(",\"diagnostics\":[]}}" as u8*);
  sendLspFrame(b);
}

function analyzeDoc(doc: LspDoc): void {
  diagSetFormat(DIAG_FORMAT_JSON);
  diagReset();
  diagClearRecords();
  setAccumulateErrors(1);
  setCheckerExitOnError(false);

  let src = String.new(doc.textPtr, doc.textLen as isize);
  let fid = diagRegisterFile(doc.uri);
  diagRegisterFileSource(fid, doc.textPtr, doc.textLen);

  let root = parseWithAot(src);
  if (root < 0) {
    diagErrorAtFileIdSpan(fid, 1, 1, 1, 2, "parse failed");
    doc.prog = null;
    doc.checkCtx = null;
    doc.symbols = null;
    publishDiagnostics(doc);
    return;
  }

  let arena = aotGlrLastArena();
  if (lspHasCstError(arena, root, 0)) {
    let maxParseErrors = 20;
    let seenStarts = alloc((maxParseErrors * 4) as usize) as i32*;
    let seenEnds = alloc((maxParseErrors * 4) as usize) as i32*;
    let countOut = alloc(4) as i32*;
    countOut[0] = 0;
    lspReportCstErrors(fid, arena, root, src, 0, seenStarts, seenEnds, countOut, maxParseErrors);
    if (countOut[0] == 0) {
      diagErrorAtFileIdSpan(fid, 1, 1, 1, 2, "syntax error");
    }
    doc.prog = null;
    doc.checkCtx = null;
    doc.symbols = null;
    publishDiagnostics(doc);
    return;
  }

  setLowerFileId(fid);
  let prog = lowerGlrCstToAst(arena, root, src.data as usize);
  if (glrLowerErrorCount() > 0) {
    diagErrorAtFileIdSpan(fid, 1, 1, 1, 2, "CST lowering failed");
    doc.prog = null;
    doc.checkCtx = null;
    doc.symbols = null;
    publishDiagnostics(doc);
    return;
  }

  doc.symbols = lspCollectSymbols(prog);
  doc.prog = prog;

  elaborateProgram(prog);
  // Keep accumulateErrors enabled and exitOnError disabled so checker never exits on user code errors.
  setAccumulateErrors(1);
  setCheckerExitOnError(false);
  let ctx = checkProgramPreOpt(prog);
  doc.checkCtx = ctx;

  publishDiagnostics(doc);
}

// ---------------------------------------------------------------------------
// Word/identifier extraction & AST scope lookup for hover / definition
// ---------------------------------------------------------------------------

function lspIsIdentChar(c: i32): bool {
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || (c >= 48 && c <= 57) || c == 95;
}

function lspExtractWordAt(doc: LspDoc, line0: i32, col0: i32): String {
  if (line0 < 0 || col0 < 0 || doc.textLen <= 0) return String.new(0, 0);
  let data = doc.textPtr as u8*;
  let n = doc.textLen;
  let curLine = 0;
  let i = 0;
  while (i < n && curLine < line0) {
    if ((data[i] as i32) == 10) curLine += 1;
    i += 1;
  }
  if (curLine != line0) return String.new(0, 0);
  let lineStart = i;
  let lineEnd = i;
  while (lineEnd < n && (data[lineEnd] as i32) != 10) lineEnd += 1;
  let pos = lineStart + col0;
  if (pos > lineEnd) pos = lineEnd;
  // If cursor sits immediately after an identifier char, snap left by 1.
  if (pos == lineEnd || !lspIsIdentChar(data[pos] as i32)) {
    if (pos > lineStart && lspIsIdentChar(data[pos - 1] as i32)) {
      pos -= 1;
    } else {
      return String.new(0, 0);
    }
  }
  let s = pos;
  while (s > lineStart && lspIsIdentChar(data[s - 1] as i32)) s -= 1;
  let e = pos;
  while (e < lineEnd && lspIsIdentChar(data[e] as i32)) e += 1;
  if (e <= s) return String.new(0, 0);
  return String.new(doc.textPtr + (s as usize), (e - s) as isize);
}

function lspFindEnclosingFn(prog: AstNode, line1: i32): AstNode? {
  let cur = prog.firstChild;
  while (cur != null) {
    if (cur.kind == NodeKind.Fn || cur.kind == NodeKind.MacroFn) {
      let sLine = cur.line;
      let ceLine = cur.getEndLine();
      let eLine = ceLine if ceLine >= sLine else sLine;
      if (line1 >= sLine && line1 <= eLine) return cur;
    }
    cur = cur.next;
  }
  return null;
}

function lspFindLocalDeclInStmt(stmt: AstNode?, word: String): AstNode? {
  if (stmt == null) return null;
  let k = stmt.kind;
  if (k == NodeKind.Let) {
    if (stmt.nameLen > 0 && stmt.hasName(word)) return stmt;
    return null;
  }
  if (k == NodeKind.Block) {
    let ch = stmt.firstChild;
    while (ch != null) {
      let found = lspFindLocalDeclInStmt(ch, word);
      if (found != null) return found;
      ch = ch.next;
    }
    return null;
  }
  if (k == NodeKind.If) {
    let f1 = lspFindLocalDeclInStmt(stmt.right, word);
    if (f1 != null) return f1;
    return lspFindLocalDeclInStmt(stmt.extra, word);
  }
  if (k == NodeKind.While || k == NodeKind.ForIn) {
    return lspFindLocalDeclInStmt(stmt.right, word);
  }
  if (k == NodeKind.For) {
    let fi = lspFindLocalDeclInStmt(stmt.extra, word);
    if (fi != null) return fi;
    return lspFindLocalDeclInStmt(stmt.firstChild, word);
  }
  if (k == NodeKind.Try) {
    let f1 = lspFindLocalDeclInStmt(stmt.left, word);
    if (f1 != null) return f1;
    return lspFindLocalDeclInStmt(stmt.right, word);
  }
  return null;
}

function lspFindLocalOrParam(fnNode: AstNode, word: String): AstNode? {
  let p = fnNode.firstChild;
  while (p != null) {
    if (p.kind == NodeKind.Param && p.nameLen > 0 && p.hasName(word)) {
      return p;
    }
    p = p.next;
  }
  return lspFindLocalDeclInStmt(fnNode.right, word);
}

// ---------------------------------------------------------------------------
// LSP request handlers
// ---------------------------------------------------------------------------

function handleDocumentSymbol(rawId: String, doc: LspDoc?): void {
  if (doc == null) {
    sendLspResult(rawId, "[]");
    return;
  }
  let b = new ByteBuffer(256);
  b.writeByte(91); // '['
  let sym = doc.symbols;
  let first = true;
  while (sym != null) {
    if (!first) b.writeByte(44); // ','
    first = false;
    b.writeString("{\"name\":" as u8*);
    lspWriteJsonString(b, sym.name);
    b.writeString(",\"kind\":" as u8*);
    b.writeDecimalI32(sym.lspKind);
    b.writeString(",\"range\":" as u8*);
    lspWriteRangeJson(b, sym.line, sym.col, sym.endLine, sym.endCol, sym.name.len as i32);
    b.writeString(",\"selectionRange\":" as u8*);
    lspWriteRangeJson(b, sym.line, sym.col, sym.line, sym.col + (sym.name.len as i32), sym.name.len as i32);
    b.writeByte(125); // '}'
    sym = sym.next;
  }
  b.writeByte(93); // ']'
  sendLspResult(rawId, b.toView());
}

function lspBuildFnSignature(sig: ByteBuffer, ctx: CheckContext?, fInfo: FunctionInfo): void {
  sig.writeString("function " as u8*);
  sig.writeBytes(fInfo.namePtr as u8*, fInfo.nameLen as isize);
  sig.writeByte(40); // '('
  let ptPtr = fInfo.paramTypesPtr as i32*;
  let fnNode = fInfo.nodePtr;
  let pNode: AstNode? = fnNode.firstChild if fnNode != null else null;
  for (let pi = 0; pi < fInfo.paramCount; pi += 1) {
    if (pi > 0) sig.writeString(", " as u8*);
    if (pNode != null && pNode.kind == NodeKind.Param && pNode.nameLen > 0) {
      sig.writeBytes(pNode.namePtr as u8*, pNode.nameLen as isize);
      sig.writeString(": " as u8*);
    }
    if ((ptPtr as usize) != 0) {
      lspWriteTypeName(sig, ctx, ptPtr[pi]);
    } else if (pNode != null && pNode.typeNode != null) {
      lspWriteTypeNodeText(sig, pNode.typeNode);
    } else {
      sig.writeString("unknown" as u8*);
    }
    if (pNode != null) pNode = pNode.next;
  }
  sig.writeString("): " as u8*);
  lspWriteTypeName(sig, ctx, fInfo.retType);
}

function lspBuildStructSignature(sig: ByteBuffer, ctx: CheckContext?, stInfo: StructInfo): void {
  let n = stInfo.nodePtr;
  if (n != null && n.kind == NodeKind.Class) sig.writeString("class " as u8*);
  else sig.writeString("struct " as u8*);
  sig.writeBytes(stInfo.namePtr as u8*, stInfo.nameLen as isize);
  sig.writeString(" { " as u8*);
  let fPtr = stInfo.firstField;
  let first = true;
  while (fPtr != 0) {
    let fi = fPtr as FieldInfo;
    if (!first) sig.writeString("; " as u8*);
    first = false;
    sig.writeBytes(fi.namePtr as u8*, fi.nameLen as isize);
    sig.writeString(": " as u8*);
    lspWriteTypeName(sig, ctx, fi.nominalTypeId if fi.nominalTypeId != 0 else fi.typeId);
    fPtr = fi.next;
  }
  sig.writeString(" }" as u8*);
}

function lspSendHoverText(rawId: String, text: String): void {
  let md = new ByteBuffer(text.len + 32);
  md.writeString("```modelscript\n" as u8*);
  md.writeView(text);
  md.writeString("\n```" as u8*);
  let res = new ByteBuffer(md.len + 64);
  res.writeString("{\"contents\":{\"kind\":\"markdown\",\"value\":" as u8*);
  lspWriteJsonString(res, md.toView());
  res.writeString("}}" as u8*);
  sendLspResult(rawId, res.toView());
}

function handleHover(rawId: String, doc: LspDoc?, line0: i32, col0: i32): void {
  if (doc == null) {
    sendLspResult(rawId, "null");
    return;
  }
  let word = lspExtractWordAt(doc, line0, col0);
  if (word.len <= 0) {
    sendLspResult(rawId, "null");
    return;
  }
  let sig = new ByteBuffer(128);
  let prog = doc.prog;
  let ctx = doc.checkCtx;

  // 1. Check local parameter / let declaration inside enclosing function.
  if (prog != null) {
    let encFn = lspFindEnclosingFn(prog, line0 + 1);
    if (encFn != null) {
      let localNode = lspFindLocalOrParam(encFn, word);
      if (localNode != null) {
        if (localNode.kind == NodeKind.Param) sig.writeString("param " as u8*);
        else sig.writeString("let " as u8*);
        sig.writeView(word);
        sig.writeString(": " as u8*);
        if (localNode.resolvedType != 0 && ctx != null) {
          lspWriteTypeName(sig, ctx, localNode.resolvedType);
        } else if (localNode.typeNode != null) {
          lspWriteTypeNodeText(sig, localNode.typeNode);
        } else if (localNode.left != null && localNode.left.resolvedType != 0 && ctx != null) {
          lspWriteTypeName(sig, ctx, localNode.left.resolvedType);
        } else {
          sig.writeString("unknown" as u8*);
        }
        lspSendHoverText(rawId, sig.toView());
        return;
      }
    }
  }

  // 2. Check CheckContext top-level symbols.
  if (ctx != null) {
    let fPtr = ctx.findFunction(word.data as usize, word.len as i32);
    if (fPtr != 0) {
      lspBuildFnSignature(sig, ctx, fPtr as FunctionInfo);
      lspSendHoverText(rawId, sig.toView());
      return;
    }
    let stPtr = ctx.findStruct(word.data as usize, word.len as i32);
    if (stPtr != 0) {
      lspBuildStructSignature(sig, ctx, stPtr as StructInfo);
      lspSendHoverText(rawId, sig.toView());
      return;
    }
    let gPtr = ctx.findGlobal(word.data as usize, word.len as i32);
    if (gPtr != 0) {
      let g = gPtr as GlobalInfo;
      sig.writeString("let " as u8*);
      sig.writeView(word);
      sig.writeString(": " as u8*);
      lspWriteTypeName(sig, ctx, g.typeId);
      lspSendHoverText(rawId, sig.toView());
      return;
    }
    let ntPtr = ctx.findNewtype(word.data as usize, word.len as i32);
    if (ntPtr != 0) {
      let nt = ntPtr as NewtypeInfo;
      sig.writeString("newtype " as u8*);
      sig.writeView(word);
      if (nt.baseType > 0) {
        sig.writeString(" = " as u8*);
        lspWriteTypeName(sig, ctx, nt.baseType);
      }
      lspSendHoverText(rawId, sig.toView());
      return;
    }
  }

  // 3. Fallback to document symbol list (works even if checkCtx is null).
  let sym = doc.symbols;
  while (sym != null) {
    if (sym.name.equals(word)) {
      if (sym.nodeKind == NodeKind.Fn || sym.nodeKind == NodeKind.MacroFn) sig.writeString("function " as u8*);
      else if (sym.nodeKind == NodeKind.Struct) sig.writeString("struct " as u8*);
      else if (sym.nodeKind == NodeKind.Class) sig.writeString("class " as u8*);
      else if (sym.nodeKind == NodeKind.Enum) sig.writeString("enum " as u8*);
      else if (sym.nodeKind == NodeKind.Trait) sig.writeString("interface " as u8*);
      else if (sym.nodeKind == NodeKind.Newtype) sig.writeString("newtype " as u8*);
      else sig.writeString("let " as u8*);
      sig.writeView(sym.name);
      lspSendHoverText(rawId, sig.toView());
      return;
    }
    sym = sym.next;
  }

  sendLspResult(rawId, "null");
}

function lspSendLocation(rawId: String, uri: String, line1: i32, col1: i32, endLine1: i32, endCol1: i32, nameLen: i32): void {
  let b = new ByteBuffer(uri.len + 128);
  b.writeString("{\"uri\":" as u8*);
  lspWriteJsonString(b, uri);
  b.writeString(",\"range\":" as u8*);
  lspWriteRangeJson(b, line1, col1, endLine1, endCol1, nameLen);
  b.writeByte(125); // '}'
  sendLspResult(rawId, b.toView());
}

function handleDefinition(rawId: String, doc: LspDoc?, line0: i32, col0: i32): void {
  if (doc == null) {
    sendLspResult(rawId, "null");
    return;
  }
  let word = lspExtractWordAt(doc, line0, col0);
  if (word.len <= 0) {
    sendLspResult(rawId, "null");
    return;
  }

  // 1. Locals / params in enclosing function.
  let prog = doc.prog;
  if (prog != null) {
    let encFn = lspFindEnclosingFn(prog, line0 + 1);
    if (encFn != null) {
      let localNode = lspFindLocalOrParam(encFn, word);
      if (localNode != null && localNode.line > 0) {
        lspSendLocation(rawId, doc.uri, localNode.line, localNode.col, localNode.getEndLine(), localNode.getEndCol(), word.len as i32);
        return;
      }
    }
  }

  // 2. Top-level document symbols (exact pre-elaboration positions).
  let sym = doc.symbols;
  while (sym != null) {
    if (sym.name.equals(word) && sym.line > 0) {
      lspSendLocation(rawId, doc.uri, sym.line, sym.col, sym.endLine, sym.endCol, sym.name.len as i32);
      return;
    }
    sym = sym.next;
  }

  // 3. Fallback to CheckContext nodePtr.
  let ctx = doc.checkCtx;
  if (ctx != null) {
    let fPtr = ctx.findFunction(word.data as usize, word.len as i32);
    if (fPtr != 0) {
      let fnNode = (fPtr as FunctionInfo).nodePtr;
      if (fnNode != null && fnNode.line > 0) {
        lspSendLocation(rawId, doc.uri, fnNode.line, fnNode.col, fnNode.getEndLine(), fnNode.getEndCol(), word.len as i32);
        return;
      }
    }
    let stPtr = ctx.findStruct(word.data as usize, word.len as i32);
    if (stPtr != 0) {
      let stNode = (stPtr as StructInfo).nodePtr;
      if (stNode != null && stNode.line > 0) {
        lspSendLocation(rawId, doc.uri, stNode.line, stNode.col, stNode.getEndLine(), stNode.getEndCol(), word.len as i32);
        return;
      }
    }
    let gPtr = ctx.findGlobal(word.data as usize, word.len as i32);
    if (gPtr != 0) {
      let gNode = (gPtr as GlobalInfo).nodePtr;
      if (gNode != null && gNode.line > 0) {
        lspSendLocation(rawId, doc.uri, gNode.line, gNode.col, gNode.getEndLine(), gNode.getEndCol(), word.len as i32);
        return;
      }
    }
  }

  sendLspResult(rawId, "null");
}

// ---------------------------------------------------------------------------
// Main JSON-RPC dispatch loop
// ---------------------------------------------------------------------------

export function runLspServer(): i32 {
  diagSetFormat(DIAG_FORMAT_JSON);
  setAccumulateErrors(1);
  setCheckerExitOnError(false);

  let reader = new LspReader(16384);
  let endBuf = alloc(4) as i32*;
  let shutdownRequested = false;

  while (true) {
    let msg = reader.readMessage();
    if (msg.len <= 0) {
      if (reader.eof) return 0;
      continue;
    }

    let limit = msg.len;
    let idPos = lspFindObjectField(msg, 0, limit, "id");
    let rawId: String = lspReadRawValue(msg, idPos, limit) if idPos >= 0 else String.new(0, 0);
    let hasId = idPos >= 0 && rawId.len > 0;

    let methodPos = lspFindObjectField(msg, 0, limit, "method");
    if (methodPos < 0) continue;
    let method = lspDecodeJsonString(msg, methodPos, limit, endBuf);
    let paramsPos = lspFindObjectField(msg, 0, limit, "params");

    if (method.equals("initialize")) {
      if (hasId) {
        sendLspResult(
          rawId,
          "{\"capabilities\":{\"textDocumentSync\":1,\"hoverProvider\":true,\"definitionProvider\":true,\"documentSymbolProvider\":true},\"serverInfo\":{\"name\":\"msc-lsp\",\"version\":\"0.1.0\"}}"
        );
      }
    } else if (method.equals("initialized")) {
      // No-op notification.
    } else if (method.equals("shutdown")) {
      shutdownRequested = true;
      if (hasId) sendLspResult(rawId, "null");
    } else if (method.equals("exit")) {
      return 0 if shutdownRequested else 1;
    } else if (method.equals("textDocument/didOpen")) {
      if (paramsPos >= 0) {
        let tdPos = lspFindObjectField(msg, paramsPos, limit, "textDocument");
        if (tdPos >= 0) {
          let uriPos = lspFindObjectField(msg, tdPos, limit, "uri");
          let textPos = lspFindObjectField(msg, tdPos, limit, "text");
          if (uriPos >= 0 && textPos >= 0) {
            let uri = lspDecodeJsonString(msg, uriPos, limit, endBuf);
            let text = lspDecodeJsonString(msg, textPos, limit, endBuf);
            let doc = upsertDoc(uri, text);
            analyzeDoc(doc);
          }
        }
      }
    } else if (method.equals("textDocument/didChange")) {
      if (paramsPos >= 0) {
        let tdPos = lspFindObjectField(msg, paramsPos, limit, "textDocument");
        let chPos = lspFindObjectField(msg, paramsPos, limit, "contentChanges");
        if (tdPos >= 0 && chPos >= 0) {
          let uriPos = lspFindObjectField(msg, tdPos, limit, "uri");
          let c0Pos = lspFindArrayFirst(msg, chPos, limit);
          if (uriPos >= 0 && c0Pos >= 0) {
            let textPos = lspFindObjectField(msg, c0Pos, limit, "text");
            if (textPos >= 0) {
              let uri = lspDecodeJsonString(msg, uriPos, limit, endBuf);
              let text = lspDecodeJsonString(msg, textPos, limit, endBuf);
              let doc = upsertDoc(uri, text);
              analyzeDoc(doc);
            }
          }
        }
      }
    } else if (method.equals("textDocument/didClose")) {
      if (paramsPos >= 0) {
        let tdPos = lspFindObjectField(msg, paramsPos, limit, "textDocument");
        if (tdPos >= 0) {
          let uriPos = lspFindObjectField(msg, tdPos, limit, "uri");
          if (uriPos >= 0) {
            let uri = lspDecodeJsonString(msg, uriPos, limit, endBuf);
            removeDoc(uri);
            publishEmptyDiagnostics(uri);
          }
        }
      }
    } else if (method.equals("textDocument/documentSymbol")) {
      if (hasId) {
        let doc: LspDoc? = null;
        if (paramsPos >= 0) {
          let tdPos = lspFindObjectField(msg, paramsPos, limit, "textDocument");
          if (tdPos >= 0) {
            let uriPos = lspFindObjectField(msg, tdPos, limit, "uri");
            if (uriPos >= 0) {
              let uri = lspDecodeJsonString(msg, uriPos, limit, endBuf);
              doc = findDoc(uri);
            }
          }
        }
        handleDocumentSymbol(rawId, doc);
      }
    } else if (method.equals("textDocument/hover")) {
      if (hasId) {
        let doc: LspDoc? = null;
        let line0: i32 = 0;
        let col0: i32 = 0;
        if (paramsPos >= 0) {
          let tdPos = lspFindObjectField(msg, paramsPos, limit, "textDocument");
          let posPos = lspFindObjectField(msg, paramsPos, limit, "position");
          if (tdPos >= 0) {
            let uriPos = lspFindObjectField(msg, tdPos, limit, "uri");
            if (uriPos >= 0) {
              let uri = lspDecodeJsonString(msg, uriPos, limit, endBuf);
              doc = findDoc(uri);
            }
          }
          if (posPos >= 0) {
            let lp = lspFindObjectField(msg, posPos, limit, "line");
            let cp = lspFindObjectField(msg, posPos, limit, "character");
            if (lp >= 0) line0 = lspReadI32(msg, lp, limit);
            if (cp >= 0) col0 = lspReadI32(msg, cp, limit);
          }
        }
        handleHover(rawId, doc, line0, col0);
      }
    } else if (method.equals("textDocument/definition")) {
      if (hasId) {
        let doc: LspDoc? = null;
        let line0: i32 = 0;
        let col0: i32 = 0;
        if (paramsPos >= 0) {
          let tdPos = lspFindObjectField(msg, paramsPos, limit, "textDocument");
          let posPos = lspFindObjectField(msg, paramsPos, limit, "position");
          if (tdPos >= 0) {
            let uriPos = lspFindObjectField(msg, tdPos, limit, "uri");
            if (uriPos >= 0) {
              let uri = lspDecodeJsonString(msg, uriPos, limit, endBuf);
              doc = findDoc(uri);
            }
          }
          if (posPos >= 0) {
            let lp = lspFindObjectField(msg, posPos, limit, "line");
            let cp = lspFindObjectField(msg, posPos, limit, "character");
            if (lp >= 0) line0 = lspReadI32(msg, lp, limit);
            if (cp >= 0) col0 = lspReadI32(msg, cp, limit);
          }
        }
        handleDefinition(rawId, doc, line0, col0);
      }
    } else if (hasId) {
      sendLspError(rawId, -32601, "Method not found");
    }
  }
  return 0;
}
