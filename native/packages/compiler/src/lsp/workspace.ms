// SPDX-License-Identifier: AGPL-3.0-or-later
// Multi-file LSP workspace manager backed by `@modelscript/query` (`QueryDb` + `WorkspaceIndex`)
// and incremental GLR parsing (`parseWithAotIncremental` + `CstArena.compact`).
// Stage-0 compatible: zero generics, no `Class*` pointer arrays, linked lists & typed primitive pointers only.
import { alloc } from "@modelscript/std/mem/arena";
import { bytesSliceEqual, copyBytes } from "@modelscript/std/mem/bytes";
import { readFileToStringView } from "@modelscript/std/sys/bootstrap/fs";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String } from "@modelscript/std/text/string";
import {
  QueryDb,
  queryCancel,
  queryIsCancelled,
  queryNew,
  queryResetCancel,
} from "@modelscript/query/query";
import {
  WS_DOMAIN_MS,
  WorkspaceIndex,
  wsBeginResourceUpdate,
  wsDisposeResource,
  wsFinishResourceUpdate,
  wsNew,
  wsRegisterDocument,
  wsUpsertSymbol,
} from "@modelscript/query/workspace-index";
import { AstNode, NodeKind } from "../ir/ast";
import {
  FieldInfo,
  FunctionInfo,
  GlobalInfo,
  NewtypeInfo,
  StructInfo,
  TY_BOOL,
  TY_ERROR,
  TY_F32,
  TY_F32X4,
  TY_F64,
  TY_F64X2,
  TY_I16,
  TY_I32,
  TY_I32X4,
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
import { CST_ANON_LIST, CST_ERROR, CstArena, CstNode, TextEdit, cstNodeKind } from "../parse/cst";
import { aotGlrFormatRichError, aotGlrLastArena, aotGlrSymRuleForCstKind, parseWithAot, parseWithAotIncremental, parseWithAotWithMeta } from "../parse/driver";
import { GlrLsptSymRule } from "../parse/table-codec";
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
export const LSP_SYM_CLASS: i32 = 5;
export const LSP_SYM_METHOD: i32 = 6;
export const LSP_SYM_PROPERTY: i32 = 7;
export const LSP_SYM_FIELD: i32 = 8;
export const LSP_SYM_ENUM: i32 = 10;
export const LSP_SYM_INTERFACE: i32 = 11;
export const LSP_SYM_FUNCTION: i32 = 12;
export const LSP_SYM_VARIABLE: i32 = 13;
export const LSP_SYM_ENUM_MEMBER: i32 = 22;
export const LSP_SYM_STRUCT: i32 = 23;
export const LSP_SYM_TYPE_PARAM: i32 = 26;

// LSP DiagnosticSeverity constants.
export const LSP_DIAG_ERROR: i32 = 1;
export const LSP_DIAG_WARNING: i32 = 2;
export const LSP_DIAG_INFO: i32 = 3;

const LSP_COMPACT_EDIT_INTERVAL: i32 = 16;
const LSP_COMPACT_MIN_NODES: i32 = 64;
const LSP_MAX_IMPORT_DEPTH: i32 = 4;

// ---------------------------------------------------------------------------
// JSON encoding & decoding helpers (Stage-0, zero generics)
// ---------------------------------------------------------------------------

export function lspHexDigit(b: i32): i32 {
  if (b >= 48 && b <= 57) return b - 48;
  if (b >= 65 && b <= 70) return b - 55;
  if (b >= 97 && b <= 102) return b - 87;
  return -1;
}

export function lspAppendUtf8(b: ByteBuffer, cp: i32): void {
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

export function lspWriteJsonString(b: ByteBuffer, s: String): void {
  b.writeByte(34); // '"'
  if (s.isValid() && s.len > 0) {
    let data = s.data;
    let n = s.len;
    let idx: isize = 0;
    while (idx < n) {
      unsafe { let c = data[idx] as i32;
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
      } }
      idx += 1;
    }
  }
  b.writeByte(34); // '"'
}

export function lspWriteJsonBytes(b: ByteBuffer, ptr: usize, len: i32): void {
  if (ptr == 0 || len <= 0) {
    b.writeString("\"\"" as u8*);
    return;
  }
  lspWriteJsonString(b, String.new(ptr, len as isize));
}

export function lspSkipWs(src: String, pos: isize, limit: isize): isize {
  let p = pos;
  while (p < limit) {
    unsafe { let c = src.data[p] as i32;
    if (c == 32 || c == 9 || c == 10 || c == 13) {
      p += 1;
    } else {
      break;
    } }
  }
  return p;
}

export function lspParseHex4(src: String, pos: isize, limit: isize): i32 {
  if (pos + 4 > limit) return -1;
  unsafe { let d0 = lspHexDigit(src.data[pos] as i32);
  let d1 = lspHexDigit(src.data[pos + 1] as i32);
  let d2 = lspHexDigit(src.data[pos + 2] as i32);
  let d3 = lspHexDigit(src.data[pos + 3] as i32);
  if (d0 < 0 || d1 < 0 || d2 < 0 || d3 < 0) return -1;
  return (d0 << 12) | (d1 << 8) | (d2 << 4) | d3; }
}

export function lspSkipJsonString(src: String, pos: isize, limit: isize): isize {
  unsafe { if (pos >= limit || (src.data[pos] as i32) != 34) return pos; }
  let p = pos + 1;
  while (p < limit) {
    unsafe { let c = src.data[p] as i32;
    if (c == 92) {
      p += 2;
    } else if (c == 34) {
      return p + 1;
    } else {
      p += 1;
    } }
  }
  return limit;
}

export function lspSkipJsonValue(src: String, pos: isize, limit: isize): isize {
  let p = lspSkipWs(src, pos, limit);
  if (p >= limit) return limit;
  unsafe { let c = src.data[p] as i32;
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
  } }
  while (p < limit) {
    unsafe { let ch = src.data[p] as i32;
    if (ch == 44 || ch == 125 || ch == 93 || ch == 32 || ch == 9 || ch == 10 || ch == 13) break; }
    p += 1;
  }
  return p;
}

export function lspDecodeJsonString(src: String, pos: isize, limit: isize, endOut: i32*): String {
  let p = lspSkipWs(src, pos, limit);
  unsafe { if (p >= limit || (src.data[p] as i32) != 34) {
    if ((endOut as usize) != 0) endOut[0] = p as i32;
    return String.new(0, 0);
  } }
  p += 1;
  let out = new ByteBuffer(64);
  while (p < limit) {
    unsafe { let c = src.data[p] as i32;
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
    } }
  }
  unsafe { if ((endOut as usize) != 0) endOut[0] = p as i32;
  let copyPtr = alloc((out.len + 1) as usize) as u8*;
  if (out.len > 0) copyBytes(copyPtr as usize, out.data as usize, out.len);
  copyPtr[out.len] = 0u8;
  return String.fromBytes(copyPtr, out.len); }
}

export function lspFindObjectField(src: String, objStart: isize, limit: isize, key: String): isize {
  let p = lspSkipWs(src, objStart, limit);
  unsafe { if (p >= limit || (src.data[p] as i32) != 123) return -1; } // '{'
  p += 1;
  unsafe { let endBuf = alloc(4) as i32*;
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
  } }
  return -1;
}

export function lspFindArrayFirst(src: String, arrStart: isize, limit: isize): isize {
  let p = lspSkipWs(src, arrStart, limit);
  unsafe { if (p >= limit || (src.data[p] as i32) != 91) return -1; } // '['
  p = lspSkipWs(src, p + 1, limit);
  unsafe { if (p >= limit || (src.data[p] as i32) == 93) return -1; } // ']'
  return p;
}

export function lspFindArrayNext(src: String, elemStart: isize, limit: isize): isize {
  let p = lspSkipJsonValue(src, elemStart, limit);
  p = lspSkipWs(src, p, limit);
  unsafe { if (p >= limit || (src.data[p] as i32) != 44) return -1; } // ','
  p = lspSkipWs(src, p + 1, limit);
  unsafe { if (p >= limit || (src.data[p] as i32) == 93) return -1; } // ']'
  return p;
}

export function lspReadI32(src: String, pos: isize, limit: isize): i32 {
  let p = lspSkipWs(src, pos, limit);
  if (p >= limit) return 0;
  let neg = false;
  unsafe { if ((src.data[p] as i32) == 45) {
    neg = true;
    p += 1;
  } }
  let val: i32 = 0;
  while (p < limit) {
    unsafe { let c = src.data[p] as i32;
    if (c < 48 || c > 57) break;
    val = val * 10 + (c - 48); }
    p += 1;
  }
  return -val if neg else val;
}

export function lspReadBool(src: String, pos: isize, limit: isize, defVal: bool): bool {
  let p = lspSkipWs(src, pos, limit);
  unsafe { if (p + 4 <= limit &&
      (src.data[p] as i32) == 116 &&
      (src.data[p + 1] as i32) == 114 &&
      (src.data[p + 2] as i32) == 117 &&
      (src.data[p + 3] as i32) == 101) {
    return true;
  }
  if (p + 5 <= limit &&
      (src.data[p] as i32) == 102 &&
      (src.data[p + 1] as i32) == 97 &&
      (src.data[p + 2] as i32) == 108 &&
      (src.data[p + 3] as i32) == 115 &&
      (src.data[p + 4] as i32) == 101) {
    return false;
  } }
  return defVal;
}

export function lspReadRawValue(src: String, pos: isize, limit: isize): String {
  let p = lspSkipWs(src, pos, limit);
  if (p >= limit) return String.new(0, 0);
  let endPos = lspSkipJsonValue(src, p, limit);
  if (endPos <= p) return String.new(0, 0);
  return src.slice(p, endPos);
}

// ---------------------------------------------------------------------------
// Text / Position conversion helpers
// ---------------------------------------------------------------------------

export function lspCopyTextToArena(text: String): usize {
  unsafe { let buf = alloc((text.len + 1) as usize) as u8*;
  if (text.len > 0) copyBytes(buf as usize, text.data as usize, text.len);
  buf[text.len] = 0u8;
  return buf as usize; }
}

export function lspCopyBytesToArena(ptr: usize, len: i32): usize {
  let n = len if len > 0 else 0;
  unsafe { let buf = alloc((n + 1) as usize) as u8*;
  if (n > 0 && ptr != 0) copyBytes(buf as usize, ptr, n as isize);
  buf[n] = 0u8;
  return buf as usize; }
}

export function lspIsIdentChar(c: i32): bool {
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || (c >= 48 && c <= 57) || c == 95;
}

export function lspIsIdentStartChar(c: i32): bool {
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c == 95;
}

export function lspOffsetToLineCol(src: String, offset: isize, outLine: i32*, outCol: i32*): void {
  let line = 1;
  let col = 1;
  let i: isize = 0;
  while (i < offset && i < src.len) {
    unsafe { if ((src.data[i] as i32) == 10) {
      line += 1;
      col = 1;
    } else {
      col += 1;
    } }
    i += 1;
  }
  unsafe { outLine[0] = line;
  outCol[0] = col; }
}

export function lspByteToLineCol0(textPtr: usize, textLen: i32, offset: i32, outLine0: i32*, outCol0: i32*): void {
  unsafe { let data = textPtr as u8*;
  let limit = offset;
  if (limit < 0) limit = 0;
  if (limit > textLen) limit = textLen;
  let line = 0;
  let col = 0;
  let i = 0;
  while (i < limit) {
    if ((data[i] as i32) == 10) {
      line += 1;
      col = 0;
    } else {
      col += 1;
    }
    i += 1;
  }
  outLine0[0] = line;
  outCol0[0] = col; }
}

export function lspLineCol0ToByte(textPtr: usize, textLen: i32, targetLine0: i32, targetCol0: i32): i32 {
  if (textPtr == 0 || textLen <= 0 || targetLine0 < 0) return 0;
  unsafe { let data = textPtr as u8*;
  let line = 0;
  let i = 0;
  while (i < textLen && line < targetLine0) {
    if ((data[i] as i32) == 10) line += 1;
    i += 1;
  }
  if (line < targetLine0) return textLen;
  let lineEnd = i;
  while (lineEnd < textLen && (data[lineEnd] as i32) != 10) lineEnd += 1;
  // Ignore trailing '\r' when clamping end-of-line positions.
  let clampEnd = lineEnd;
  if (clampEnd > i && (data[clampEnd - 1] as i32) == 13) clampEnd -= 1;
  let col = targetCol0 if targetCol0 > 0 else 0;
  let pos = i + col;
  if (pos > clampEnd) pos = clampEnd;
  return pos; }
}

export function lspWriteRangeJson(
  b: ByteBuffer,
  startLine1: i32,
  startCol1: i32,
  endLine1: i32,
  endCol1: i32,
  nameLen: i32
): void {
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

export function lspWriteRange0Json(b: ByteBuffer, sl: i32, sc: i32, el: i32, ec: i32): void {
  let s0 = sl if sl >= 0 else 0;
  let c0 = sc if sc >= 0 else 0;
  let e0 = el if el >= s0 else s0;
  let ec0 = ec if ec >= 0 else 0;
  if (e0 == s0 && ec0 < c0) ec0 = c0;
  b.writeString("{\"start\":{\"line\":" as u8*);
  b.writeDecimalI32(s0);
  b.writeString(",\"character\":" as u8*);
  b.writeDecimalI32(c0);
  b.writeString("},\"end\":{\"line\":" as u8*);
  b.writeDecimalI32(e0);
  b.writeString(",\"character\":" as u8*);
  b.writeDecimalI32(ec0);
  b.writeString("}}" as u8*);
}

export function lspUriToFsPath(uri: String): String {
  if (!uri.isValid() || uri.len <= 0) return String.new(0, 0);
  let prefix: String = "file://";
  let start: isize = 0;
  if (uri.len >= prefix.len && uri.startsWith(prefix)) {
    start = prefix.len;
  }
  let out = new ByteBuffer(uri.len + 1);
  let i = start;
  while (i < uri.len) {
    unsafe { let c = uri.data[i] as i32;
    if (c == 37 && i + 2 < uri.len) { // '%XX'
      let hi = lspHexDigit(uri.data[i + 1] as i32);
      let lo = lspHexDigit(uri.data[i + 2] as i32);
      if (hi >= 0 && lo >= 0) {
        out.writeByte((hi << 4) | lo);
        i += 3;
        continue;
      }
    }
    out.writeByte(c); }
    i += 1;
  }
  let buf = lspCopyBytesToArena(out.data as usize, out.len as i32);
  return String.new(buf, out.len);
}

export function lspFsPathToUri(fsPath: String): String {
  if (!fsPath.isValid() || fsPath.len <= 0) return String.new(0, 0);
  if (fsPath.startsWith("file://")) return fsPath;
  let out = new ByteBuffer(fsPath.len + 16);
  out.writeString("file://" as u8*);
  unsafe { if ((fsPath.data[0] as i32) != 47) out.writeByte(47); }
  for (let i: isize = 0; i < fsPath.len; i += 1) {
    unsafe { let c = fsPath.data[i] as i32;
    if (c == 32) {
      out.writeString("%20" as u8*);
    } else {
      out.writeByte(c);
    } }
  }
  let buf = lspCopyBytesToArena(out.data as usize, out.len as i32);
  return String.new(buf, out.len);
}

export function lspPathDirname(fsPath: String): String {
  if (!fsPath.isValid() || fsPath.len <= 0) return String.new(0, 0);
  let lastSlash: isize = -1;
  for (let i: isize = 0; i < fsPath.len; i += 1) {
    unsafe { if ((fsPath.data[i] as i32) == 47) lastSlash = i; }
  }
  if (lastSlash <= 0) return String.new(0, 0);
  let buf = lspCopyBytesToArena(fsPath.data as usize, lastSlash as i32);
  return String.new(buf, lastSlash);
}

function lspJoinAndNormalizePath(baseDir: String, relPath: String): String {
  let raw = new ByteBuffer(baseDir.len + relPath.len + 16);
  unsafe { if (relPath.len > 0 && (relPath.data[0] as i32) == 47) {
    raw.writeView(relPath);
  } else {
    if (baseDir.len > 0) {
      raw.writeView(baseDir);
      if ((baseDir.data[baseDir.len - 1] as i32) != 47) raw.writeByte(47);
    }
    raw.writeView(relPath);
  }
  // Collapse `.` and `..` segments cleanly.
  let segStarts = alloc((64 * 4) as usize) as i32*;
  let segLens = alloc((64 * 4) as usize) as i32*;
  let segCount = 0;
  let abs = raw.len > 0 && (raw.data[0] as i32) == 47;
  let i: isize = 0;
  let n = raw.len;
  while (i < n) {
    while (i < n && (raw.data[i] as i32) == 47) i += 1;
    let s = i;
    while (i < n && (raw.data[i] as i32) != 47) i += 1;
    let slen = (i - s) as i32;
    if (slen <= 0) continue;
    if (slen == 1 && (raw.data[s] as i32) == 46) continue;
    if (slen == 2 && (raw.data[s] as i32) == 46 && (raw.data[s + 1] as i32) == 46) {
      if (segCount > 0) segCount -= 1;
      continue;
    }
    if (segCount < 64) {
      segStarts[segCount] = s as i32;
      segLens[segCount] = slen;
      segCount += 1;
    }
  }
  let out = new ByteBuffer(raw.len + 8);
  if (abs) out.writeByte(47);
  for (let k = 0; k < segCount; k += 1) {
    if (k > 0) out.writeByte(47);
    out.writeBytes((raw.data as usize + segStarts[k] as usize) as u8*, segLens[k] as isize);
  }
  let buf = lspCopyBytesToArena(out.data as usize, out.len as i32);
  return String.new(buf, out.len); }
}

// ---------------------------------------------------------------------------
// Document symbols, open documents & WorkspaceIndex state
// ---------------------------------------------------------------------------

export class LspSymbol {
  name: String;
  lspKind: i32;
  nodeKind: i32;
  line: i32;
  col: i32;
  endLine: i32;
  endCol: i32;
  declNode: AstNode?;
  wsSymId: i32;
  next: LspSymbol?;

  constructor(
    name: String,
    lspKind: i32,
    nodeKind: i32,
    line: i32,
    col: i32,
    endLine: i32,
    endCol: i32,
    declNode: AstNode?,
    wsSymId: i32
  ) {
    this.name = name;
    this.lspKind = lspKind;
    this.nodeKind = nodeKind;
    this.line = line;
    this.col = col;
    this.endLine = endLine;
    this.endCol = endCol;
    this.declNode = declNode;
    this.wsSymId = wsSymId;
    this.next = null;
  }
}

export class LspDoc {
  uri: String;
  fsPath: String;
  textPtr: usize;
  textLen: i32;
  version: i32;
  cstArena: CstArena;
  cstRootId: i32;
  editCount: i32;
  prog: AstNode?;
  lastGoodProg: AstNode?;
  checkCtx: CheckContext?;
  lastGoodCheckCtx: CheckContext?;
  symbols: LspSymbol?;
  lastGoodSymbols: LspSymbol?;
  resourceId: i32;
  fileId: i32;
  isDiskLoaded: bool;
  lastParseIncremental: bool;
  hasSyntaxError: bool;
  diagCount: i32;
  diagLines: i32*;
  diagCols: i32*;
  diagEndLines: i32*;
  diagEndCols: i32*;
  diagMsgs: usize*;
  diagMsgLens: i32*;
  // Incremental 64-bit Merkle early cutoff & top-level declaration diff tracking.
  lastRootMerkle: u64;
  lastHasMerkle: bool;
  declMerklePtr: usize;
  declStartPtr: usize;
  declEndPtr: usize;
  declCount: i32;
  declCap: i32;
  changedRangeCount: i32;
  changedStartPtr: usize;
  changedEndPtr: usize;
  changedCap: i32;
  earlyCutoffCount: i32;
  next: LspDoc?;

  constructor(uri: String, fsPath: String, textPtr: usize, textLen: i32, version: i32, resourceId: i32) {
    this.uri = uri;
    this.fsPath = fsPath;
    this.textPtr = textPtr;
    this.textLen = textLen;
    this.version = version;
    this.cstArena = 0 as CstArena;
    this.cstRootId = -1;
    this.editCount = 0;
    this.prog = null;
    this.lastGoodProg = null;
    this.checkCtx = null;
    this.lastGoodCheckCtx = null;
    this.symbols = null;
    this.lastGoodSymbols = null;
    this.resourceId = resourceId;
    this.fileId = 0;
    this.isDiskLoaded = false;
    this.lastParseIncremental = false;
    this.hasSyntaxError = false;
    this.diagCount = 0;
    this.diagLines = 0 as i32*;
    this.diagCols = 0 as i32*;
    this.diagEndLines = 0 as i32*;
    this.diagEndCols = 0 as i32*;
    this.diagMsgs = 0 as usize*;
    this.diagMsgLens = 0 as i32*;
    this.lastRootMerkle = 0 as u64;
    this.lastHasMerkle = false;
    this.declMerklePtr = 0;
    this.declStartPtr = 0;
    this.declEndPtr = 0;
    this.declCount = 0;
    this.declCap = 0;
    this.changedRangeCount = 0;
    this.changedStartPtr = 0;
    this.changedEndPtr = 0;
    this.changedCap = 0;
    this.earlyCutoffCount = 0;
    this.next = null;
  }
}

export class LspWorkspace {
  db: QueryDb;
  ws: WorkspaceIndex;
  docsHead: LspDoc?;
  rootUri: String;
  rootPath: String;
  nextResourceId: i32;
  nextSymId: i32;

  constructor() {
    let qdb = queryNew(65536);
    this.db = qdb;
    this.ws = wsNew(qdb as usize, 32768);
    this.docsHead = null;
    this.rootUri = String.new(0, 0);
    this.rootPath = String.new(0, 0);
    this.nextResourceId = 1;
    this.nextSymId = 1;
  }
}

let gWorkspace: LspWorkspace? = null;

export function lspGetWorkspace(): LspWorkspace {
  let w = gWorkspace;
  if (w != null) return w;
  let created = new LspWorkspace();
  gWorkspace = created;
  return created;
}

export function lspSetWorkspaceRoot(uri: String): void {
  if (!uri.isValid() || uri.len <= 0) return;
  let w = lspGetWorkspace();
  let uPtr = lspCopyTextToArena(uri);
  w.rootUri = String.new(uPtr, uri.len);
  w.rootPath = lspUriToFsPath(w.rootUri);
}

export function lspCancelRequest(): void {
  let w = lspGetWorkspace();
  queryCancel(w.db);
}

export function lspResetCancel(): void {
  let w = lspGetWorkspace();
  queryResetCancel(w.db);
}

export function lspIsCancelled(): bool {
  let w = lspGetWorkspace();
  return queryIsCancelled(w.db) != 0;
}

export function lspFindDoc(uri: String): LspDoc? {
  let w = lspGetWorkspace();
  let cur = w.docsHead;
  while (cur != null) {
    if (cur.uri.equals(uri)) return cur;
    cur = cur.next;
  }
  return null;
}

export function lspFindDocByFsPath(fsPath: String): LspDoc? {
  if (!fsPath.isValid() || fsPath.len <= 0) return null;
  let w = lspGetWorkspace();
  let cur = w.docsHead;
  while (cur != null) {
    if (cur.fsPath.equals(fsPath)) return cur;
    cur = cur.next;
  }
  return null;
}

export function lspFindDocByResourceId(resourceId: i32): LspDoc? {
  let w = lspGetWorkspace();
  let cur = w.docsHead;
  while (cur != null) {
    if (cur.resourceId == resourceId) return cur;
    cur = cur.next;
  }
  return null;
}

export function lspUpsertDocFull(uri: String, text: String, version: i32): LspDoc {
  let existing = lspFindDoc(uri);
  let bufPtr = lspCopyTextToArena(text);
  if (existing != null) {
    existing.textPtr = bufPtr;
    existing.textLen = text.len as i32;
    existing.version = version;
    existing.isDiskLoaded = false;
    existing.cstArena = 0 as CstArena;
    existing.cstRootId = -1;
    existing.editCount = 0;
    existing.lastParseIncremental = false;
    existing.lastRootMerkle = 0 as u64;
    existing.lastHasMerkle = false;
    existing.declCount = 0;
    existing.changedRangeCount = 0;
    return existing;
  }
  let w = lspGetWorkspace();
  let uriPtr = lspCopyTextToArena(uri);
  let uriCopy = String.new(uriPtr, uri.len);
  let fsPath = lspUriToFsPath(uriCopy);
  let rid = w.nextResourceId;
  w.nextResourceId += 1;
  let doc = new LspDoc(uriCopy, fsPath, bufPtr, text.len as i32, version, rid);
  doc.next = w.docsHead;
  w.docsHead = doc;
  return doc;
}

export function lspRemoveDoc(uri: String): void {
  let w = lspGetWorkspace();
  let prev: LspDoc? = null;
  let cur = w.docsHead;
  while (cur != null) {
    if (cur.uri.equals(uri)) {
      wsDisposeResource(w.ws, cur.resourceId);
      if (prev == null) w.docsHead = cur.next;
      else prev.next = cur.next;
      return;
    }
    prev = cur;
    cur = cur.next;
  }
}

export function lspActiveProg(doc: LspDoc): AstNode? {
  return doc.prog if doc.prog != null else doc.lastGoodProg;
}

export function lspActiveSymbols(doc: LspDoc): LspSymbol? {
  return doc.symbols if doc.symbols != null else doc.lastGoodSymbols;
}

// Metadata-driven CST `@symbol` extraction for broken files (keeps Outline/Breadcrumbs alive).
function lspWalkCstForSymbols(
  doc: LspDoc,
  arena: CstArena,
  nodeId: i32,
  prevEnd: i32,
  depth: i32,
  headPtr: usize*,
  tailPtr: usize*
): void {
  if ((arena as usize) == 0 || nodeId < 0 || nodeId >= arena.nodeCount || depth > 64) return;
  unsafe { let n = arena.nodePtr(nodeId) as CstNode;
  let ns = (prevEnd + n.padLen) if n.byteLen >= 0 else -1;
  let ne = (ns + n.byteLen) if n.byteLen >= 0 else -1;
  if (n.kind > 0) {
    let srPtr = aotGlrSymRuleForCstKind(n.kind);
    if (srPtr != 0) {
      let sr = srPtr as GlrLsptSymRule;
      let nameStart = -1;
      let nameEnd = -1;
      let ch = n.firstChild;
      let cCur = ns if ns >= 0 else 0;
      while (ch >= 0 && ch < arena.nodeCount) {
        let cn = arena.nodePtr(ch) as CstNode;
        let cs = -1;
        let ce = -1;
        if (cn.byteLen >= 0) {
          cs = cCur + cn.padLen;
          ce = cs + cn.byteLen;
          cCur = ce;
        }
        let fid = arena.fieldOf(ch);
        if (sr.nameFieldId > 0 && fid == sr.nameFieldId) {
          if (cs >= 0 && ce > cs) {
            nameStart = cs;
            nameEnd = ce;
            break;
          }
        }
        ch = cn.nextSibling;
      }
      if (nameStart >= 0 && nameEnd > nameStart && nameEnd <= doc.textLen) {
        let rawName = String.new(doc.textPtr + (nameStart as usize), (nameEnd - nameStart) as isize);
        let nameCopyPtr = lspCopyTextToArena(rawName);
        let nameCopy = String.new(nameCopyPtr, rawName.len);
        let lcBuf = alloc(8) as i32*;
        let sl = 0;
        let sc = 0;
        let el = 0;
        let ec = 0;
        lspByteToLineCol0(doc.textPtr, doc.textLen, ns, lcBuf, (lcBuf as usize + 4) as i32*);
        sl = lcBuf[0] + 1;
        sc = lcBuf[1] + 1;
        lspByteToLineCol0(doc.textPtr, doc.textLen, ne, lcBuf, (lcBuf as usize + 4) as i32*);
        el = lcBuf[0] + 1;
        ec = lcBuf[1] + 1;
        let symId = ((doc.resourceId * 100003) ^ lspHashName(nameCopy)) & 0x3fffffff;
        if (symId <= 0) symId = 1;
        let sym = new LspSymbol(nameCopy, sr.lspSymKind, n.kind, sl, sc, el, ec, null, symId);
        if (tailPtr[0] == 0) {
          headPtr[0] = sym as usize;
          tailPtr[0] = sym as usize;
        } else {
          (tailPtr[0] as LspSymbol).next = sym;
          tailPtr[0] = sym as usize;
        }
      }
      return;
    }
  }
  let ch = n.firstChild;
  let cur = ns if ns >= 0 else 0;
  while (ch >= 0 && ch < arena.nodeCount) {
    let cn = arena.nodePtr(ch) as CstNode;
    lspWalkCstForSymbols(doc, arena, ch, cur, depth + 1, headPtr, tailPtr);
    if (cn.byteLen >= 0) cur = cur + cn.padLen + cn.byteLen;
    ch = cn.nextSibling;
  } }
}

export function lspCollectCstSymbols(doc: LspDoc, arena: CstArena, rootId: i32): LspSymbol? {
  unsafe { let headPtr = alloc(sizeof(usize) as usize) as usize*;
  let tailPtr = alloc(sizeof(usize) as usize) as usize*;
  headPtr[0] = 0;
  tailPtr[0] = 0;
  lspWalkCstForSymbols(doc, arena, rootId, 0, 0, headPtr, tailPtr);
  return headPtr[0] as LspSymbol?; }
}

export function lspActiveCheckCtx(doc: LspDoc): CheckContext? {
  return doc.checkCtx if doc.checkCtx != null else doc.lastGoodCheckCtx;
}

// ---------------------------------------------------------------------------
// Incremental & full `textDocument/didChange` text patching
// ---------------------------------------------------------------------------

export function lspApplyIncrementalChanges(doc: LspDoc, msg: String, chPos: isize, limit: isize): TextEdit {
  let edit = TextEdit { startByte: -1, oldEndByte: -1, newEndByte: -1 };
  let elemPos = lspFindArrayFirst(msg, chPos, limit);
  if (elemPos < 0) return edit;

  let curPtr = doc.textPtr;
  let curLen = doc.textLen;
  let changeCount = 0;
  let singleStart = -1;
  let singleOldEnd = -1;
  let singleNewEnd = -1;
  let hadRange = false;
  let hadFull = false;

  while (elemPos >= 0) {
    let textPos = lspFindObjectField(msg, elemPos, limit, "text");
    if (textPos >= 0) {
      let newText = lspDecodeJsonString(msg, textPos, limit, 0 as i32*);
      let rangePos = lspFindObjectField(msg, elemPos, limit, "range");
      if (rangePos < 0) {
        // Full-document replacement.
        curPtr = lspCopyTextToArena(newText);
        curLen = newText.len as i32;
        hadFull = true;
        doc.cstArena = 0 as CstArena;
        doc.cstRootId = -1;
        doc.editCount = 0;
      } else {
        let startPos = lspFindObjectField(msg, rangePos, limit, "start");
        let endPos = lspFindObjectField(msg, rangePos, limit, "end");
        let sl = 0;
        let sc = 0;
        let el = 0;
        let ec = 0;
        if (startPos >= 0) {
          let lp = lspFindObjectField(msg, startPos, limit, "line");
          let cp = lspFindObjectField(msg, startPos, limit, "character");
          if (lp >= 0) sl = lspReadI32(msg, lp, limit);
          if (cp >= 0) sc = lspReadI32(msg, cp, limit);
        }
        if (endPos >= 0) {
          let lp = lspFindObjectField(msg, endPos, limit, "line");
          let cp = lspFindObjectField(msg, endPos, limit, "character");
          if (lp >= 0) el = lspReadI32(msg, lp, limit);
          if (cp >= 0) ec = lspReadI32(msg, cp, limit);
        }
        let sByte = lspLineCol0ToByte(curPtr, curLen, sl, sc);
        let eByte = lspLineCol0ToByte(curPtr, curLen, el, ec);
        if (eByte < sByte) eByte = sByte;
        let insLen = newText.len as i32;
        let nextLen = sByte + insLen + (curLen - eByte);
        if (nextLen < 0) nextLen = 0;
        unsafe { let nextBuf = alloc((nextLen + 1) as usize) as u8*;
        if (sByte > 0 && curPtr != 0) {
          copyBytes(nextBuf as usize, curPtr, sByte as isize);
        }
        if (insLen > 0) {
          copyBytes((nextBuf as usize) + (sByte as usize), newText.data as usize, insLen as isize);
        }
        let tailLen = curLen - eByte;
        if (tailLen > 0 && curPtr != 0) {
          copyBytes((nextBuf as usize) + ((sByte + insLen) as usize), curPtr + (eByte as usize), tailLen as isize);
        }
        nextBuf[nextLen] = 0u8;
        curPtr = nextBuf as usize; }
        curLen = nextLen;
        hadRange = true;
        if (changeCount == 0) {
          singleStart = sByte;
          singleOldEnd = eByte;
          singleNewEnd = sByte + insLen;
        }
      }
      changeCount += 1;
    }
    elemPos = lspFindArrayNext(msg, elemPos, limit);
  }

  doc.textPtr = curPtr;
  doc.textLen = curLen;
  if (changeCount == 1 && hadRange && !hadFull) {
    edit.startByte = singleStart;
    edit.oldEndByte = singleOldEnd;
    edit.newEndByte = singleNewEnd;
  }
  return edit;
}

// ---------------------------------------------------------------------------
// Type & signature formatting helpers
// ---------------------------------------------------------------------------

export function lspWriteTypeName(b: ByteBuffer, ctx: CheckContext?, ty: i32): void {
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
      unsafe { let nt = ntPtr as NewtypeInfo;
      if (nt.namePtr != 0 && nt.nameLen > 0) {
        b.writeBytes(nt.namePtr as u8*, nt.nameLen as isize);
        return;
      } }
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
      unsafe { let st = stPtr as StructInfo;
      if (st.namePtr != 0 && st.nameLen > 0) {
        b.writeBytes(st.namePtr as u8*, st.nameLen as isize);
        return;
      } }
    }
  }
  b.writeString("unknown" as u8*);
}

export function lspWriteTypeNodeText(b: ByteBuffer, tn: AstNode?): void {
  if (tn == null) {
    b.writeString("unknown" as u8*);
    return;
  }
  if (tn.namePtr != 0 && tn.nameLen > 0) {
    unsafe { b.writeBytes(tn.namePtr as u8*, tn.nameLen as isize); }
  } else {
    b.writeString("unknown" as u8*);
  }
}

export function lspBuildFnSignature(sig: ByteBuffer, ctx: CheckContext?, fInfo: FunctionInfo): void {
  sig.writeString("function " as u8*);
  unsafe { sig.writeBytes(fInfo.namePtr as u8*, fInfo.nameLen as isize); }
  sig.writeByte(40); // '('
  unsafe { let ptPtr = fInfo.paramTypesPtr as i32*;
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
  } }
  sig.writeString("): " as u8*);
  lspWriteTypeName(sig, ctx, fInfo.retType);
}

export function lspBuildFnAstSignature(sig: ByteBuffer, ctx: CheckContext?, fnNode: AstNode): void {
  sig.writeString("function " as u8*);
  if (fnNode.namePtr != 0 && fnNode.nameLen > 0) {
    unsafe { sig.writeBytes(fnNode.namePtr as u8*, fnNode.nameLen as isize); }
  }
  sig.writeByte(40); // '('
  let pNode = fnNode.firstChild;
  let pi = 0;
  while (pNode != null) {
    if (pNode.kind == NodeKind.Param) {
      if (pi > 0) sig.writeString(", " as u8*);
      if (pNode.namePtr != 0 && pNode.nameLen > 0) {
        unsafe { sig.writeBytes(pNode.namePtr as u8*, pNode.nameLen as isize); }
        sig.writeString(": " as u8*);
      }
      if (pNode.resolvedType != 0 && ctx != null) lspWriteTypeName(sig, ctx, pNode.resolvedType);
      else if (pNode.typeNode != null) lspWriteTypeNodeText(sig, pNode.typeNode);
      else sig.writeString("unknown" as u8*);
      pi += 1;
    }
    pNode = pNode.next;
  }
  sig.writeString("): " as u8*);
  if (fnNode.extra != null) lspWriteTypeNodeText(sig, fnNode.extra);
  else if (fnNode.resolvedType != 0 && ctx != null) lspWriteTypeName(sig, ctx, fnNode.resolvedType);
  else sig.writeString("void" as u8*);
}

export function lspBuildStructSignature(sig: ByteBuffer, ctx: CheckContext?, stInfo: StructInfo): void {
  let n = stInfo.nodePtr;
  if (n != null && n.kind == NodeKind.Class) sig.writeString("class " as u8*);
  else sig.writeString("struct " as u8*);
  unsafe { sig.writeBytes(stInfo.namePtr as u8*, stInfo.nameLen as isize); }
  sig.writeString(" { " as u8*);
  let fPtr = stInfo.firstField;
  let first = true;
  while (fPtr != 0) {
    unsafe { let fi = fPtr as FieldInfo;
    if (!first) sig.writeString("; " as u8*);
    first = false;
    sig.writeBytes(fi.namePtr as u8*, fi.nameLen as isize);
    sig.writeString(": " as u8*);
    lspWriteTypeName(sig, ctx, fi.nominalTypeId if fi.nominalTypeId != 0 else fi.typeId);
    fPtr = fi.next; }
  }
  sig.writeString(" }" as u8*);
}

// ---------------------------------------------------------------------------
// AST Scope & Word extraction helpers
// ---------------------------------------------------------------------------

export function lspDocExtractWordAt(doc: LspDoc, line0: i32, col0: i32): String {
  if (line0 < 0 || col0 < 0 || doc.textLen <= 0 || doc.textPtr == 0) return String.new(0, 0);
  unsafe { let data = doc.textPtr as u8*;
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
  return String.new(doc.textPtr + (s as usize), (e - s) as isize); }
}

export function lspDocExtractWordRangeAt(
  doc: LspDoc,
  line0: i32,
  col0: i32,
  outStartCol: i32*,
  outEndCol: i32*
): String {
  if (line0 < 0 || col0 < 0 || doc.textLen <= 0 || doc.textPtr == 0) return String.new(0, 0);
  unsafe { let data = doc.textPtr as u8*;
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
  outStartCol[0] = s - lineStart;
  outEndCol[0] = e - lineStart;
  return String.new(doc.textPtr + (s as usize), (e - s) as isize); }
}

export function lspFindEnclosingFn(prog: AstNode, line1: i32): AstNode? {
  let cur = prog.firstChild;
  while (cur != null) {
    if (cur.kind == NodeKind.Fn || cur.kind == NodeKind.MacroFn) {
      let sLine = cur.line;
      let ceLine = cur.getEndLine();
      let eLine = ceLine if ceLine >= sLine else sLine;
      if (line1 >= sLine && line1 <= eLine) return cur;
    } else if (cur.kind == NodeKind.Struct || cur.kind == NodeKind.Class) {
      let m = cur.firstChild;
      while (m != null) {
        if (m.kind == NodeKind.Fn) {
          let msLine = m.line;
          let mceLine = m.getEndLine();
          let meLine = mceLine if mceLine >= msLine else msLine;
          if (line1 >= msLine && line1 <= meLine) return m;
        }
        m = m.next;
      }
    }
    cur = cur.next;
  }
  return null;
}

export function lspFindLocalDeclInStmt(stmt: AstNode?, word: String): AstNode? {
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

export function lspFindLocalOrParam(fnNode: AstNode, word: String): AstNode? {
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
// CST error reporting & symbol indexing
// ---------------------------------------------------------------------------

// O(1) CST error check using bottom-up propagated `CST_FLAG_HAS_ERROR` on `nodeId`.
export function lspHasCstError(arena: CstArena, nodeId: i32, depth: i32): bool {
  if ((arena as usize) == 0 || nodeId < 0 || nodeId >= arena.nodeCount) return false;
  return arena.hasError(nodeId);
}

function lspReportCstErrors(
  fid: i32,
  arena: CstArena,
  nodeId: i32,
  prevEnd: i32,
  src: String,
  depth: i32,
  seenStarts: i32*,
  seenEnds: i32*,
  countOut: i32*,
  maxErrors: i32
): void {
  unsafe { if ((arena as usize) == 0 || depth > 1024 || nodeId < 0 || countOut[0] >= maxErrors) return;
  let n = arena.nodePtr(nodeId) as CstNode;
  let ns = (prevEnd + n.padLen) if n.byteLen >= 0 else -1;
  let ne = (ns + n.byteLen) if n.byteLen >= 0 else -1;
  if (n.kind == CST_ERROR) {
    let start: isize = ns as isize;
    if (start < 0) start = 0;
    if (start > src.len) start = src.len;
    let end: isize = ne as isize;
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

    let msg: String = aotGlrFormatRichError(arena, nodeId, start as i32, end as i32, src);
    diagErrorAtFileIdSpan(fid, line, col, endLine, endCol, msg);
    return;
  }
  let ch = n.firstChild;
  let cur = ns if ns >= 0 else 0;
  while (ch >= 0) {
    let cn = arena.nodePtr(ch) as CstNode;
    lspReportCstErrors(fid, arena, ch, cur, src, depth + 1, seenStarts, seenEnds, countOut, maxErrors);
    if (cn.byteLen >= 0) cur = cur + cn.padLen + cn.byteLen;
    ch = cn.nextSibling;
  } }
}

export function lspNodeToSymbolKind(nodeKind: i32): i32 {
  if (nodeKind == NodeKind.Fn || nodeKind == NodeKind.MacroFn) return LSP_SYM_FUNCTION;
  if (nodeKind == NodeKind.Struct) return LSP_SYM_STRUCT;
  if (nodeKind == NodeKind.Class) return LSP_SYM_CLASS;
  if (nodeKind == NodeKind.Enum) return LSP_SYM_ENUM;
  if (nodeKind == NodeKind.Trait) return LSP_SYM_INTERFACE;
  if (nodeKind == NodeKind.Newtype) return LSP_SYM_TYPE_PARAM;
  if (nodeKind == NodeKind.GlobalLet) return LSP_SYM_VARIABLE;
  return 0;
}

function lspHashName(name: String): i32 {
  let h: i32 = -2128831035;
  for (let i: isize = 0; i < name.len; i += 1) {
    unsafe { h = (h ^ (name.data[i] as i32)) * 16777619; }
  }
  h = h & 0x7fffffff;
  return 1 if h == 0 else h;
}

function lspCollectAndIndexSymbols(doc: LspDoc, prog: AstNode): LspSymbol? {
  let w = lspGetWorkspace();
  wsBeginResourceUpdate(w.ws, doc.resourceId);
  let head: LspSymbol? = null;
  let tail: LspSymbol? = null;
  let cur = prog.firstChild;
  while (cur != null) {
    let sk = lspNodeToSymbolKind(cur.kind);
    if (sk != 0 && cur.namePtr != 0 && cur.nameLen > 0) {
      let nameView = cur.nameView();
      let nameCopyPtr = lspCopyTextToArena(nameView);
      let nameCopy = String.new(nameCopyPtr, nameView.len);
      // Deterministic per-(resource, name) symbol ID so diffs hit backdating cleanly.
      let symId = ((doc.resourceId * 100003) ^ lspHashName(nameCopy)) & 0x3fffffff;
      if (symId <= 0) {
        symId = w.nextSymId;
        w.nextSymId += 1;
      }
      let startOff = lspLineCol0ToByte(doc.textPtr, doc.textLen, cur.line - 1, cur.col - 1);
      let endOff = lspLineCol0ToByte(doc.textPtr, doc.textLen, cur.getEndLine() - 1, cur.getEndCol() - 1);
      wsUpsertSymbol(
        w.ws,
        symId,
        0,
        WS_DOMAIN_MS,
        doc.resourceId,
        cur.kind,
        startOff,
        endOff,
        nameCopy.data as usize,
        nameCopy.len as i32,
        nameCopy.data as usize,
        nameCopy.len as i32,
        cur.op,
        -1
      );
      let sym = new LspSymbol(
        nameCopy,
        sk,
        cur.kind,
        cur.line,
        cur.col,
        cur.getEndLine(),
        cur.getEndCol(),
        cur,
        symId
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
  wsFinishResourceUpdate(w.ws, doc.resourceId);
  return head;
}

function lspSaveDocDiagnostics(doc: LspDoc): void {
  let count = diagRecordCount();
  doc.diagCount = count;
  if (count <= 0) {
    doc.diagLines = 0 as i32*;
    doc.diagCols = 0 as i32*;
    doc.diagEndLines = 0 as i32*;
    doc.diagEndCols = 0 as i32*;
    doc.diagMsgs = 0 as usize*;
    doc.diagMsgLens = 0 as i32*;
    return;
  }
  unsafe { let lines = alloc((count * 4) as usize) as i32*;
  let cols = alloc((count * 4) as usize) as i32*;
  let endLines = alloc((count * 4) as usize) as i32*;
  let endCols = alloc((count * 4) as usize) as i32*;
  let msgs = alloc((count * (sizeof(usize) as i32)) as usize) as usize*;
  let msgLens = alloc((count * 4) as usize) as i32*;
  for (let i = 0; i < count; i += 1) {
    lines[i] = diagRecordGetLine(i);
    cols[i] = diagRecordGetCol(i);
    endLines[i] = diagRecordGetEndLine(i);
    endCols[i] = diagRecordGetEndCol(i);
    let m = diagRecordGetMsg(i);
    msgs[i] = lspCopyTextToArena(m);
    msgLens[i] = m.len as i32;
  }
  doc.diagLines = lines;
  doc.diagCols = cols;
  doc.diagEndLines = endLines;
  doc.diagEndCols = endCols;
  doc.diagMsgs = msgs;
  doc.diagMsgLens = msgLens; }
}

// ---------------------------------------------------------------------------
// Cross-file import resolution & workspace symbol lookup
// ---------------------------------------------------------------------------

export function lspResolveImportDoc(fromDoc: LspDoc, importSpec: String): LspDoc? {
  if (!importSpec.isValid() || importSpec.len <= 0) return null;
  let w = lspGetWorkspace();
  let fromDir = lspPathDirname(fromDoc.fsPath);
  let candidates = new ByteBuffer(importSpec.len + 16);
  unsafe { let tryPaths = alloc((4 * (sizeof(usize) as i32)) as usize) as usize*;
  let tryLens = alloc((4 * 4) as usize) as i32*;
  let tryCount = 0;

  let base = lspJoinAndNormalizePath(fromDir, importSpec);
  let hasMsExt = base.endsWith(".ms");
  if (hasMsExt) {
    tryPaths[tryCount] = base.data as usize;
    tryLens[tryCount] = base.len as i32;
    tryCount += 1;
  } else {
    candidates.clear();
    candidates.writeView(base);
    candidates.writeString(".ms" as u8*);
    let p1 = lspCopyBytesToArena(candidates.data as usize, candidates.len as i32);
    tryPaths[tryCount] = p1;
    tryLens[tryCount] = candidates.len as i32;
    tryCount += 1;

    candidates.clear();
    candidates.writeView(base);
    candidates.writeString("/index.ms" as u8*);
    let p2 = lspCopyBytesToArena(candidates.data as usize, candidates.len as i32);
    tryPaths[tryCount] = p2;
    tryLens[tryCount] = candidates.len as i32;
    tryCount += 1;
  }

  if (w.rootPath.len > 0 && !fromDir.equals(w.rootPath)) {
    let rBase = lspJoinAndNormalizePath(w.rootPath, importSpec);
    if (rBase.endsWith(".ms") && tryCount < 4) {
      tryPaths[tryCount] = rBase.data as usize;
      tryLens[tryCount] = rBase.len as i32;
      tryCount += 1;
    } else if (tryCount < 4) {
      candidates.clear();
      candidates.writeView(rBase);
      candidates.writeString(".ms" as u8*);
      let p3 = lspCopyBytesToArena(candidates.data as usize, candidates.len as i32);
      tryPaths[tryCount] = p3;
      tryLens[tryCount] = candidates.len as i32;
      tryCount += 1;
    }
  }

  // First check already open / cached documents in workspace.
  for (let i = 0; i < tryCount; i += 1) {
    let cp = String.new(tryPaths[i], tryLens[i] as isize);
    let existing = lspFindDocByFsPath(cp);
    if (existing != null) return existing;
  }

  // Also check URI suffix match (e.g., open virtual docs in tests without real disk files).
  let stem = importSpec;
  if (stem.startsWith("./")) stem = stem.slice(2, stem.len);
  let stemMs = new ByteBuffer(stem.len + 8);
  stemMs.writeView(stem);
  if (!stem.endsWith(".ms")) stemMs.writeString(".ms" as u8*);
  let stemView = stemMs.toView();
  let cur = w.docsHead;
  while (cur != null) {
    if (cur != fromDoc && cur.uri.endsWith(stemView)) return cur;
    cur = cur.next;
  }

  // Otherwise try reading from disk via WASI FS.
  for (let i = 0; i < tryCount; i += 1) {
    let cp = String.new(tryPaths[i], tryLens[i] as isize);
    let contents = readFileToStringView(cp);
    if (contents.len >= 0 && contents.data as usize != 0) {
      let uri = lspFsPathToUri(cp);
      let rid = w.nextResourceId;
      w.nextResourceId += 1;
      let loaded = new LspDoc(uri, cp, contents.data as usize, contents.len as i32, 0, rid);
      loaded.isDiskLoaded = true;
      loaded.next = w.docsHead;
      w.docsHead = loaded;
      lspIndexDocSilently(loaded, 1);
      return loaded;
    }
  } }
  return null;
}

export function lspResolveImportedSymbolLocation(
  doc: LspDoc,
  word: String,
  outDoc: usize*
): LspSymbol? {
  let prog = lspActiveProg(doc);
  if (prog == null) return null;
  let cur = prog.firstChild;
  while (cur != null) {
    if (cur.kind == NodeKind.Import && cur.namePtr != 0 && cur.nameLen > 0) {
      let modSpec = cur.nameView();
      let matched = false;
      let origName = word;
      let spec = cur.firstChild;
      if (spec != null) {
        while (spec != null) {
          let localAlias: String = spec.nameView() if (spec.nameLen > 0 && spec.namePtr != 0) else spec.extView();
          if (localAlias.equals(word)) {
            matched = true;
            if (spec.extPtr != 0 && spec.extLen > 0) origName = spec.extView();
            break;
          }
          spec = spec.next;
        }
      } else if (cur.intVal == 2) {
        // Namespace / wildcard import
        matched = true;
      }
      if (matched) {
        let targetDoc = lspResolveImportDoc(doc, modSpec);
        if (targetDoc != null) {
          let sym = lspActiveSymbols(targetDoc);
          while (sym != null) {
            if (sym.name.equals(origName) && sym.line > 0) {
              unsafe { outDoc[0] = targetDoc as usize; }
              return sym;
            }
            sym = sym.next;
          }
        }
      }
    }
    cur = cur.next;
  }
  return null;
}

export function lspFindSymbolAcrossWorkspace(
  doc: LspDoc,
  word: String,
  outDoc: usize*
): LspSymbol? {
  let imported = lspResolveImportedSymbolLocation(doc, word, outDoc);
  if (imported != null) return imported;
  let w = lspGetWorkspace();
  let cur = w.docsHead;
  while (cur != null) {
    if (cur != doc) {
      let sym = lspActiveSymbols(cur);
      while (sym != null) {
        if (sym.name.equals(word) && sym.line > 0) {
          unsafe { outDoc[0] = cur as usize; }
          return sym;
        }
        sym = sym.next;
      }
    }
    cur = cur.next;
  }
  return null;
}

function lspLoadImportsForDoc(doc: LspDoc, prog: AstNode, depth: i32): void {
  if (depth >= LSP_MAX_IMPORT_DEPTH) return;
  let cur = prog.firstChild;
  while (cur != null) {
    if (cur.kind == NodeKind.Import && cur.namePtr != 0 && cur.nameLen > 0) {
      let target = lspResolveImportDoc(doc, cur.nameView());
      if (target != null && target.isDiskLoaded && target.prog == null && target.lastGoodProg == null) {
        lspIndexDocSilently(target, depth + 1);
      }
    }
    cur = cur.next;
  }
}

export function lspIndexDocSilently(doc: LspDoc, depth: i32): void {
  let src = String.new(doc.textPtr, doc.textLen as isize);
  let root = parseWithAot(src);
  if (root < 0) return;
  let arena = aotGlrLastArena();
  doc.cstArena = arena;
  doc.cstRootId = root;
  if (lspHasCstError(arena, root, 0)) return;
  let fid = diagRegisterFile(doc.uri);
  doc.fileId = fid;
  diagRegisterFileSource(fid, doc.textPtr, doc.textLen);
  setLowerFileId(fid);
  let prog = lowerGlrCstToAst(arena, root, src.data as usize);
  if (glrLowerErrorCount() > 0) return;
  let syms = lspCollectAndIndexSymbols(doc, prog);
  let w = lspGetWorkspace();
  wsRegisterDocument(w.ws, doc.resourceId, doc.textPtr, doc.textLen, arena as usize, root);
  doc.symbols = syms;
  doc.lastGoodSymbols = syms;
  doc.prog = prog;
  doc.lastGoodProg = prog;
  lspLoadImportsForDoc(doc, prog, depth);
}

// ---------------------------------------------------------------------------
// Primary document analysis pipeline (incremental parse -> lower -> check)
// ---------------------------------------------------------------------------

export function lspComputeRelativeImport(fromFsPath: String, targetFsPath: String): String {
  let targetNoExt = targetFsPath;
  if (targetNoExt.endsWith(".ms")) {
    targetNoExt = targetNoExt.slice(0, targetNoExt.len - 3);
  }
  let fromDir = lspPathDirname(fromFsPath);
  if (fromDir.len <= 0 || targetNoExt.len <= 0) {
    return targetNoExt;
  }
  // Split both paths into segments and strip common prefix.
  unsafe { let fStarts = alloc((64 * 4) as usize) as i32*;
  let fLens = alloc((64 * 4) as usize) as i32*;
  let fCount = 0;
  let i: isize = 0;
  while (i < fromDir.len) {
    while (i < fromDir.len && (fromDir.data[i] as i32) == 47) i += 1;
    let s = i;
    while (i < fromDir.len && (fromDir.data[i] as i32) != 47) i += 1;
    if (i > s && fCount < 64) {
      fStarts[fCount] = s as i32;
      fLens[fCount] = (i - s) as i32;
      fCount += 1;
    }
  }
  let tStarts = alloc((64 * 4) as usize) as i32*;
  let tLens = alloc((64 * 4) as usize) as i32*;
  let tCount = 0;
  let j: isize = 0;
  while (j < targetNoExt.len) {
    while (j < targetNoExt.len && (targetNoExt.data[j] as i32) == 47) j += 1;
    let s = j;
    while (j < targetNoExt.len && (targetNoExt.data[j] as i32) != 47) j += 1;
    if (j > s && tCount < 64) {
      tStarts[tCount] = s as i32;
      tLens[tCount] = (j - s) as i32;
      tCount += 1;
    }
  }
  let common = 0;
  while (common < fCount && common < tCount) {
    if (
      fLens[common] == tLens[common] &&
      bytesSliceEqual(
        fromDir.data as usize + fStarts[common] as usize,
        fLens[common],
        targetNoExt.data as usize + tStarts[common] as usize,
        tLens[common]
      )
    ) {
      common += 1;
    } else {
      break;
    }
  }
  let out = new ByteBuffer(targetNoExt.len + 16);
  let ups = fCount - common;
  if (ups <= 0) {
    out.writeString("./" as u8*);
  } else {
    for (let u = 0; u < ups; u += 1) {
      if (u > 0) out.writeByte(47);
      out.writeString(".." as u8*);
    }
    if (common < tCount) out.writeByte(47);
  }
  for (let k = common; k < tCount; k += 1) {
    if (k > common) out.writeByte(47);
    out.writeBytes((targetNoExt.data as usize + tStarts[k] as usize) as u8*, tLens[k] as isize);
  }
  let buf = lspCopyBytesToArena(out.data as usize, out.len as i32);
  return String.new(buf, out.len); }
}

// Handle `workspace/didChangeWatchedFiles` event:
// changeType: 1 = Created, 2 = Changed, 3 = Deleted.
// Returns: 0 = ignored/no-op, 1 = deleted, 2 = reloaded (created/changed).
export function lspReloadWatchedFile(uri: String, changeType: i32): i32 {
  if (!uri.isValid() || uri.len <= 0) return 0;
  let fsPath = lspUriToFsPath(uri);
  if (fsPath.len > 0 && !fsPath.endsWith(".ms")) return 0;
  let existing = lspFindDoc(uri);
  if (existing == null && fsPath.len > 0) {
    existing = lspFindDocByFsPath(fsPath);
  }
  if (changeType == 3) {
    if (existing != null) {
      lspRemoveDoc(existing.uri);
      return 1;
    }
    return 0;
  }
  // Created (1) or Changed (2): read fresh contents from disk.
  if (fsPath.len <= 0) return 0;
  let contents = readFileToStringView(fsPath);
  if (contents.data as usize == 0 || contents.len < 0) {
    // Disk read failed: if file is missing and was only disk-loaded, remove it.
    if (existing != null && existing.isDiskLoaded) {
      lspRemoveDoc(existing.uri);
      return 1;
    }
    return 0;
  }
  let wasDisk = true;
  let nextVer: i32 = 0;
  if (existing != null) {
    wasDisk = existing.isDiskLoaded;
    nextVer = existing.version + 1;
    wsDisposeResource(lspGetWorkspace().ws, existing.resourceId);
  }
  let doc = lspUpsertDocFull(uri, contents, nextVer);
  doc.isDiskLoaded = wasDisk;
  let noEdit = TextEdit { startByte: -1, oldEndByte: -1, newEndByte: -1 };
  if (wasDisk && existing == null) {
    lspIndexDocSilently(doc, 0);
  } else {
    lspAnalyzeDoc(doc, 0, 0, noEdit);
  }
  return 2;
}

// Top-level declaration Merkle diff & early cutoff helpers.
function lspCollectTopLevelDeclNodes(
  arena: CstArena,
  nodeId: i32,
  parentStart: i32,
  depth: i32,
  idsOut: i32*,
  startsOut: i32*,
  endsOut: i32*,
  cntPtr: i32*,
  maxDecls: i32
): void {
  if ((arena as usize) == 0 || nodeId < 0 || nodeId >= arena.nodeCount || depth > 8) return;
  unsafe { if (cntPtr[0] >= maxDecls) return;
  let n = arena.nodePtr(nodeId) as CstNode;
  let ch = n.firstChild;
  let cur = parentStart;
  while (ch >= 0 && ch < arena.nodeCount && cntPtr[0] < maxDecls) {
    let cn = arena.nodePtr(ch) as CstNode;
    let ck = cstNodeKind(cn);
    let cs = -1;
    let ce = -1;
    if (cn.byteLen >= 0) {
      cs = cur + cn.padLen;
      ce = cs + cn.byteLen;
      cur = ce;
    }
    if (ck == CST_ANON_LIST) {
      lspCollectTopLevelDeclNodes(arena, ch, cs if cs >= 0 else 0, depth + 1, idsOut, startsOut, endsOut, cntPtr, maxDecls);
    } else if (ck != CST_ERROR) {
      let idx = cntPtr[0];
      unsafe {
        idsOut[idx] = ch;
        startsOut[idx] = cs;
        endsOut[idx] = ce;
      }
      cntPtr[0] = idx + 1;
    }
    ch = cn.nextSibling;
  } }
}

function lspEnsureDocDeclCap(doc: LspDoc, needCap: i32): void {
  if (needCap <= doc.declCap) return;
  let nc = doc.declCap if doc.declCap > 0 else 64;
  while (nc < needCap) nc = nc * 2;
  doc.declMerklePtr = alloc((nc as usize) * 8usize);
  doc.declStartPtr = alloc((nc as usize) * 4usize);
  doc.declEndPtr = alloc((nc as usize) * 4usize);
  doc.declCap = nc;
}

function lspEnsureDocChangedCap(doc: LspDoc, needCap: i32): void {
  if (needCap <= doc.changedCap) return;
  let nc = doc.changedCap if doc.changedCap > 0 else 32;
  while (nc < needCap) nc = nc * 2;
  doc.changedStartPtr = alloc((nc as usize) * 4usize);
  doc.changedEndPtr = alloc((nc as usize) * 4usize);
  doc.changedCap = nc;
}

function lspDiffTopLevelDeclMerkles(doc: LspDoc, arena: CstArena, rootId: i32): void {
  if ((arena as usize) == 0 || rootId < 0 || !arena.hasIncrementalMeta()) {
    doc.changedRangeCount = 0;
    return;
  }
  let maxDecls = 256;
  unsafe { let ids = alloc((maxDecls as usize) * 4usize) as i32*;
  let dStarts = alloc((maxDecls as usize) * 4usize) as i32*;
  let dEnds = alloc((maxDecls as usize) * 4usize) as i32*;
  let cntBox = alloc(4) as i32*;
  cntBox[0] = 0;
  let rNode = arena.nodePtr(rootId) as CstNode;
  let rootStart = rNode.padLen if rNode.byteLen >= 0 else 0;
  let rootEnd = (rootStart + rNode.byteLen) if rNode.byteLen >= 0 else 0;
  lspCollectTopLevelDeclNodes(arena, rootId, rootStart, 0, ids, dStarts, dEnds, cntBox, maxDecls);
  let newCount = cntBox[0];

  let prevCount = doc.declCount;
  let prevM = doc.declMerklePtr as u64*;
  let changed = 0;
  let maxChg = newCount if newCount > prevCount else prevCount;
  if (maxChg > 0) lspEnsureDocChangedCap(doc, maxChg);
  let cs = doc.changedStartPtr as i32*;
  let ce = doc.changedEndPtr as i32*;

  // Compare prefix/suffix matched decl Merkles to find exact changed decl spans.
  unsafe {
    if (prevCount == newCount && prevCount > 0) {
      for (let i = 0; i < newCount; i += 1) {
        let nid = ids[i];
        let mh = arena.merkleAt(nid);
        if (mh != prevM[i]) {
          cs[changed] = dStarts[i];
          ce[changed] = dEnds[i];
          changed += 1;
        }
      }
    } else {
      // Match common prefix and common suffix by Merkle hash.
      let pref = 0;
      while (pref < prevCount && pref < newCount) {
        if (arena.merkleAt(ids[pref]) != prevM[pref]) break;
        pref += 1;
      }
      let suff = 0;
      while (suff < prevCount - pref && suff < newCount - pref) {
        if (arena.merkleAt(ids[newCount - 1 - suff]) != prevM[prevCount - 1 - suff]) break;
        suff += 1;
      }
      let newEndIdx = newCount - suff;
      for (let i = pref; i < newEndIdx; i += 1) {
        cs[changed] = dStarts[i];
        ce[changed] = dEnds[i];
        changed += 1;
      }
      if (changed == 0 && prevCount != newCount) {
        cs[0] = rootStart;
        ce[0] = rootEnd;
        changed = 1;
      }
    }
  }
  doc.changedRangeCount = changed;

  if (newCount > 0) lspEnsureDocDeclCap(doc, newCount);
  let dm = doc.declMerklePtr as u64*;
  let ds = doc.declStartPtr as i32*;
  let de = doc.declEndPtr as i32*;
  unsafe {
    for (let i = 0; i < newCount; i += 1) {
      let nid = ids[i];
      dm[i] = arena.merkleAt(nid);
      ds[i] = dStarts[i];
      de[i] = dEnds[i];
    }
  }
  doc.declCount = newCount; }
}

export function lspChangedRanges(doc: LspDoc): i32 {
  return doc.changedRangeCount;
}

export function lspChangedRangeStart(doc: LspDoc, idx: i32): i32 {
  if (idx < 0 || idx >= doc.changedRangeCount || doc.changedStartPtr == 0) return -1;
  unsafe {
    return (doc.changedStartPtr as i32*)[idx];
  }
}

export function lspChangedRangeEnd(doc: LspDoc, idx: i32): i32 {
  if (idx < 0 || idx >= doc.changedRangeCount || doc.changedEndPtr == 0) return -1;
  unsafe {
    return (doc.changedEndPtr as i32*)[idx];
  }
}

export function lspDocEarlyCutoffCount(doc: LspDoc): i32 {
  return doc.earlyCutoffCount;
}

export function lspDocRootMerkle(doc: LspDoc): u64 {
  return doc.lastRootMerkle;
}

export function lspAnalyzeDoc(
  doc: LspDoc,
  prevTextPtr: usize,
  prevTextLen: i32,
  pendingEdit: TextEdit
): void {
  let w = lspGetWorkspace();
  queryResetCancel(w.db);
  diagSetFormat(DIAG_FORMAT_JSON);
  diagReset();
  diagClearRecords();
  setAccumulateErrors(1);
  setCheckerExitOnError(false);

  let src = String.new(doc.textPtr, doc.textLen as isize);
  let fid = diagRegisterFile(doc.uri);
  doc.fileId = fid;
  diagRegisterFileSource(fid, doc.textPtr, doc.textLen);

  let root: i32 = -1;
  let usedIncr = false;
  if (
    pendingEdit.startByte >= 0 &&
    (doc.cstArena as usize) != 0 &&
    doc.cstRootId >= 0 &&
    prevTextPtr != 0 &&
    prevTextLen >= 0
  ) {
    let prevSrc = String.new(prevTextPtr, prevTextLen as isize);
    doc.cstArena.enableIncrementalMeta();
    root = parseWithAotIncremental(prevSrc, src, pendingEdit, doc.cstArena, doc.cstRootId);
    if (root >= 0) {
      usedIncr = true;
      doc.editCount += 1;
    }
  }
  if (root < 0) {
    root = parseWithAotWithMeta(src);
    doc.editCount = 0;
  }
  doc.lastParseIncremental = usedIncr;

  if (root < 0) {
    diagErrorAtFileIdSpan(fid, 1, 1, 1, 2, "parse failed");
    doc.prog = null;
    doc.checkCtx = null;
    doc.symbols = null;
    doc.hasSyntaxError = true;
    doc.lastHasMerkle = false;
    doc.lastRootMerkle = 0 as u64;
    lspSaveDocDiagnostics(doc);
    return;
  }

  let arena = aotGlrLastArena();
  if (doc.editCount >= LSP_COMPACT_EDIT_INTERVAL && arena.nodeCount > LSP_COMPACT_MIN_NODES) {
    root = arena.compact(root);
    doc.editCount = 0;
  }
  doc.cstArena = arena;
  doc.cstRootId = root;
  wsRegisterDocument(w.ws, doc.resourceId, doc.textPtr, doc.textLen, arena as usize, root);

  if (lspHasCstError(arena, root, 0)) {
    let maxParseErrors = 20;
    unsafe { let seenStarts = alloc((maxParseErrors * 4) as usize) as i32*;
    let seenEnds = alloc((maxParseErrors * 4) as usize) as i32*;
    let countOut = alloc(4) as i32*;
    countOut[0] = 0;
    lspReportCstErrors(fid, arena, root, 0, src, 0, seenStarts, seenEnds, countOut, maxParseErrors);
    if (countOut[0] == 0) {
      diagErrorAtFileIdSpan(fid, 1, 1, 1, 2, "syntax error");
    } }
    // Extract outline symbols from CST `@symbol` metadata so broken files stay navigable.
    let cstSyms = lspCollectCstSymbols(doc, arena, root);
    doc.prog = null;
    doc.checkCtx = null;
    doc.symbols = cstSyms;
    doc.hasSyntaxError = true;
    doc.lastHasMerkle = false;
    doc.lastRootMerkle = 0 as u64;
    lspSaveDocDiagnostics(doc);
    return;
  }

  let newRootMerkle = arena.merkleAt(root);
  lspDiffTopLevelDeclMerkles(doc, arena, root);

  // Early cutoff: identical root 64-bit Merkle hash (e.g. comment/whitespace edit)
  // skips AST lowering, elaboration, and type checking completely (< 1 ms).
  let hasDiagLineShift = (doc.textLen != prevTextLen) && (doc.diagCount > 0);
  if (
    doc.lastHasMerkle &&
    newRootMerkle != (0 as u64) &&
    newRootMerkle == doc.lastRootMerkle &&
    !hasDiagLineShift &&
    doc.prog != null &&
    doc.checkCtx != null
  ) {
    doc.hasSyntaxError = false;
    doc.earlyCutoffCount += 1;
    doc.changedRangeCount = 0;
    return;
  }

  doc.lastRootMerkle = newRootMerkle;
  doc.lastHasMerkle = newRootMerkle != (0 as u64);

  setLowerFileId(fid);
  let prog = lowerGlrCstToAst(arena, root, src.data as usize);
  if (glrLowerErrorCount() > 0) {
    diagErrorAtFileIdSpan(fid, 1, 1, 1, 2, "CST lowering failed");
    doc.prog = null;
    doc.checkCtx = null;
    doc.symbols = null;
    doc.hasSyntaxError = true;
    lspSaveDocDiagnostics(doc);
    return;
  }

  doc.hasSyntaxError = false;
  let syms = lspCollectAndIndexSymbols(doc, prog);
  doc.symbols = syms;
  doc.lastGoodSymbols = syms;
  doc.prog = prog;
  doc.lastGoodProg = prog;

  elaborateProgram(prog);
  setAccumulateErrors(1);
  setCheckerExitOnError(false);
  let ctx = checkProgramPreOpt(prog);
  doc.checkCtx = ctx;
  doc.lastGoodCheckCtx = ctx;

  lspSaveDocDiagnostics(doc);
  lspLoadImportsForDoc(doc, prog, 0);
}
