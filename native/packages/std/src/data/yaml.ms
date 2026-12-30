// SPDX-License-Identifier: AGPL-3.0-or-later
// Lightweight indentation-based YAML parser (`@modelscript/std/data/yaml`).
// Supports mappings, `- ` sequences, nested blocks, flow `[...]`/`{...}`, scalars
// (null, bool, int, float, string), single/double-quoted strings, and `#` comments.
import { Error, ErrorKind } from "@modelscript/std/core/error";
import { Arena } from "@modelscript/std/mem/arena";
import { Vector } from "@modelscript/std/coll/vector";
import { HashMap } from "@modelscript/std/coll/hash-map";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { formatF64Ecma } from "@modelscript/std/text/float-fmt";
import { String } from "@modelscript/std/text/string";
import { parseF64, parseI64 } from "@modelscript/std/text/parse";

function byteAt(data: u8*, idx: isize): u8 {
  unsafe {
    return data[idx];
  }
}

const MAX_YAML_DEPTH: i32 = 64;

export enum YamlKind {
  Null = 0,
  Bool = 1,
  Int = 2,
  Float = 3,
  Str = 4,
  Seq = 5,
  Map = 6,
}

function yamlErr(line: i32, msg: u8*): Error {
  return Error.withMessage(ErrorKind.InvalidInput, line, String.fromCString(msg as usize));
}

function isWs(c: u8): bool {
  return c == 32u8 || c == 9u8;
}

function isDigit(c: u8): bool {
  return c >= 48u8 && c <= 57u8;
}

export class YamlValue {
  kind: YamlKind;
  boolVal: bool;
  intVal: i64;
  floatVal: f64;
  strVal: String;
  seqVal: Vector<YamlValue>;
  mapKeys: Vector<String>;
  mapIndex: HashMap<String, isize>;
  mapVals: Vector<YamlValue>;

  constructor(kind: YamlKind) {
    this.kind = kind;
    this.boolVal = false;
    this.intVal = 0 as i64;
    this.floatVal = 0.0;
    this.strVal = String.new(0, 0);
    this.seqVal = 0 as Vector<YamlValue>;
    this.mapKeys = 0 as Vector<String>;
    this.mapIndex = 0 as HashMap<String, isize>;
    this.mapVals = 0 as Vector<YamlValue>;
  }

  // All collections are arena-backed; explicit no-op prevents Heap.deallocate on arena pointers.
  destructor(): void {}

  static nullVal(): YamlValue {
    return new<Arena> YamlValue(YamlKind.Null);
  }

  static fromBool(b: bool): YamlValue {
    let v = new<Arena> YamlValue(YamlKind.Bool);
    v.boolVal = b;
    return v;
  }

  static fromInt(n: i64): YamlValue {
    let v = new<Arena> YamlValue(YamlKind.Int);
    v.intVal = n;
    return v;
  }

  static fromFloat(x: f64): YamlValue {
    let v = new<Arena> YamlValue(YamlKind.Float);
    v.floatVal = x;
    return v;
  }

  static fromStr(s: String): YamlValue {
    let v = new<Arena> YamlValue(YamlKind.Str);
    v.strVal = s;
    return v;
  }

  static newSeq(): YamlValue {
    let v = new<Arena> YamlValue(YamlKind.Seq);
    v.seqVal = new<Arena> Vector<YamlValue>(4);
    return v;
  }

  static newMap(): YamlValue {
    let v = new<Arena> YamlValue(YamlKind.Map);
    v.mapKeys = new<Arena> Vector<String>(8);
    v.mapIndex = new<Arena> HashMap<String, isize>(8);
    v.mapVals = new<Arena> Vector<YamlValue>(8);
    return v;
  }

  isNull(): bool { return this.kind == YamlKind.Null; }
  isBool(): bool { return this.kind == YamlKind.Bool; }
  isInt(): bool { return this.kind == YamlKind.Int; }
  isFloat(): bool { return this.kind == YamlKind.Float; }
  isStr(): bool { return this.kind == YamlKind.Str; }
  isSeq(): bool { return this.kind == YamlKind.Seq; }
  isMap(): bool { return this.kind == YamlKind.Map; }

  push(item: YamlValue): void {
    if (this.kind != YamlKind.Seq) return;
    this.seqVal.push(item);
  }

  len(): isize {
    if (this.kind == YamlKind.Seq) return this.seqVal.len;
    if (this.kind == YamlKind.Map) return this.mapKeys.len;
    return 0;
  }

  at(index: isize): YamlValue? {
    if (this.kind != YamlKind.Seq) return null;
    if (index < 0 || index >= this.seqVal.len) return null;
    return this.seqVal.get(index);
  }

  set(key: String, val: YamlValue): void {
    if (this.kind != YamlKind.Map) return;
    let existing = this.mapIndex.getOr(key, -1);
    if (existing >= 0) {
      this.mapVals.set(existing, val);
    } else {
      let idx = this.mapVals.len;
      this.mapKeys.push(key);
      this.mapVals.push(val);
      this.mapIndex.put(key, idx);
    }
  }

  get(key: String): YamlValue? {
    if (this.kind != YamlKind.Map) return null;
    let idx = this.mapIndex.getOr(key, -1);
    if (idx < 0) return null;
    return this.mapVals.get(idx);
  }

  has(key: String): bool {
    if (this.kind != YamlKind.Map) return false;
    return this.mapIndex.contains(key);
  }

  keys(): Vector<String> {
    if (this.kind != YamlKind.Map) return new<Arena> Vector<String>(0);
    let out = new<Arena> Vector<String>(this.mapKeys.len);
    for (let i: isize = 0; i < this.mapKeys.len; i += 1) {
      out.push(this.mapKeys.get(i));
    }
    return out;
  }

  getStr(key: String): String? {
    let v = this.get(key);
    if (v == null || v.kind != YamlKind.Str) return null;
    return v.strVal;
  }

  getInt(key: String): i64? {
    let v = this.get(key);
    if (v == null || v.kind != YamlKind.Int) return null;
    return v.intVal;
  }

  getFloat(key: String): f64? {
    let v = this.get(key);
    if (v == null || v.kind != YamlKind.Float) return null;
    return v.floatVal;
  }

  getBool(key: String): bool? {
    let v = this.get(key);
    if (v == null || v.kind != YamlKind.Bool) return null;
    return v.boolVal;
  }
}

struct YamlLine {
  lineNum: i32;
  indent: i32;
  content: String;
}

function stripYamlComment(s: String): String {
  let inSingle = false;
  let inDouble = false;
  let i: isize = 0;
  while (i < s.len) {
    let c = byteAt(s.data, i);
    if (inDouble) {
      if (c == 92u8 && i + 1 < s.len) {
        i += 2;
        continue;
      }
      if (c == 34u8) inDouble = false;
      i += 1;
      continue;
    }
    if (inSingle) {
      if (c == 39u8) {
        if (i + 1 < s.len && byteAt(s.data, i + 1) == 39u8) {
          i += 2;
          continue;
        }
        inSingle = false;
      }
      i += 1;
      continue;
    }
    if (c == 34u8) {
      inDouble = true;
    } else if (c == 39u8) {
      inSingle = true;
    } else if (c == 35u8) {
      if (i == 0 || isWs(byteAt(s.data, i - 1))) {
        return s.slice(0, i).trimEnd();
      }
    }
    i += 1;
  }
  return s.trimEnd();
}

function parseDoubleQuoted(raw: String, lineNum: i32): String throws Error {
  let buf = new<Arena> ByteBuffer(raw.len);
  let i: isize = 1;
  let closed = false;
  while (i < raw.len) {
    let c = byteAt(raw.data, i);
    if (c == 34u8) {
      i += 1;
      closed = true;
      break;
    }
    if (c == 92u8) {
      i += 1;
      if (i >= raw.len) throw yamlErr(lineNum, "yaml: unterminated escape sequence" as u8*);
      let esc = byteAt(raw.data, i);
      i += 1;
      if (esc == 34u8) buf.writeByte(34);
      else if (esc == 92u8) buf.writeByte(92);
      else if (esc == 110u8) buf.writeByte(10);
      else if (esc == 114u8) buf.writeByte(13);
      else if (esc == 116u8) buf.writeByte(9);
      else if (esc == 48u8) buf.writeByte(0);
      else if (esc == 47u8) buf.writeByte(47);
      else throw yamlErr(lineNum, "yaml: invalid escape sequence" as u8*);
    } else {
      buf.writeByte(c as i32);
      i += 1;
    }
  }
  if (!closed) throw yamlErr(lineNum, "yaml: unterminated double-quoted string" as u8*);
  while (i < raw.len && isWs(byteAt(raw.data, i))) i += 1;
  if (i < raw.len) throw yamlErr(lineNum, "yaml: unexpected trailing characters after quoted string" as u8*);
  return buf.toView();
}

function parseSingleQuoted(raw: String, lineNum: i32): String throws Error {
  let buf = new<Arena> ByteBuffer(raw.len);
  let i: isize = 1;
  let closed = false;
  while (i < raw.len) {
    let c = byteAt(raw.data, i);
    if (c == 39u8) {
      if (i + 1 < raw.len && byteAt(raw.data, i + 1) == 39u8) {
        buf.writeByte(39);
        i += 2;
        continue;
      }
      i += 1;
      closed = true;
      break;
    }
    buf.writeByte(c as i32);
    i += 1;
  }
  if (!closed) throw yamlErr(lineNum, "yaml: unterminated single-quoted string" as u8*);
  while (i < raw.len && isWs(byteAt(raw.data, i))) i += 1;
  if (i < raw.len) throw yamlErr(lineNum, "yaml: unexpected trailing characters after quoted string" as u8*);
  return buf.toView();
}

function looksLikeInt(s: String): bool {
  if (s.len == 0) return false;
  let i: isize = 0;
  if (byteAt(s.data, 0) == 45u8 || byteAt(s.data, 0) == 43u8) {
    i = 1;
    if (i >= s.len) return false;
  }
  while (i < s.len) {
    if (!isDigit(byteAt(s.data, i))) return false;
    i += 1;
  }
  return true;
}

function looksLikeFloat(s: String): bool {
  if (s.len == 0) return false;
  let i: isize = 0;
  if (byteAt(s.data, 0) == 45u8 || byteAt(s.data, 0) == 43u8) {
    i = 1;
    if (i >= s.len) return false;
  }
  let sawDigit = false;
  let sawDotOrExp = false;
  while (i < s.len) {
    let c = byteAt(s.data, i);
    if (isDigit(c)) {
      sawDigit = true;
      i += 1;
    } else if (c == 46u8 && !sawDotOrExp) {
      sawDotOrExp = true;
      i += 1;
    } else if ((c == 101u8 || c == 69u8) && sawDigit) {
      sawDotOrExp = true;
      i += 1;
      if (i < s.len && (byteAt(s.data, i) == 45u8 || byteAt(s.data, i) == 43u8)) i += 1;
      if (i >= s.len || !isDigit(byteAt(s.data, i))) return false;
    } else {
      return false;
    }
  }
  return sawDigit && sawDotOrExp;
}

function equalsCstr(s: String, cstr: u8*): bool {
  return s.equals(String.fromCString(cstr as usize));
}

function parseScalar(raw: String, lineNum: i32): YamlValue throws Error {
  let s = raw.trim();
  if (s.len == 0) return YamlValue.nullVal();
  let first = byteAt(s.data, 0);
  if (first == 34u8) {
    return YamlValue.fromStr(parseDoubleQuoted(s, lineNum));
  }
  if (first == 39u8) {
    return YamlValue.fromStr(parseSingleQuoted(s, lineNum));
  }
  if (
    equalsCstr(s, "null" as u8*) ||
    equalsCstr(s, "Null" as u8*) ||
    equalsCstr(s, "NULL" as u8*) ||
    equalsCstr(s, "~" as u8*)
  ) {
    return YamlValue.nullVal();
  }
  if (
    equalsCstr(s, "true" as u8*) ||
    equalsCstr(s, "True" as u8*) ||
    equalsCstr(s, "TRUE" as u8*)
  ) {
    return YamlValue.fromBool(true);
  }
  if (
    equalsCstr(s, "false" as u8*) ||
    equalsCstr(s, "False" as u8*) ||
    equalsCstr(s, "FALSE" as u8*)
  ) {
    return YamlValue.fromBool(false);
  }
  if (looksLikeInt(s)) {
    let n = parseI64(s) catch (e) {
      let _e = e;
      return YamlValue.fromStr(s);
    };
    return YamlValue.fromInt(n);
  }
  if (looksLikeFloat(s)) {
    let x = parseF64(s) catch (e) {
      let _e = e;
      return YamlValue.fromStr(s);
    };
    return YamlValue.fromFloat(x);
  }
  return YamlValue.fromStr(s);
}

// Finds the ':' separator for a YAML mapping key at top-level (respecting quotes).
// Returns the byte index of ':' or -1 if this line is not a mapping entry.
function findMappingColon(s: String): isize {
  if (s.len == 0) return -1;
  let i: isize = 0;
  let first = byteAt(s.data, 0);
  if (first == 34u8) {
    i = 1;
    while (i < s.len) {
      let c = byteAt(s.data, i);
      if (c == 92u8 && i + 1 < s.len) {
        i += 2;
        continue;
      }
      if (c == 34u8) {
        i += 1;
        break;
      }
      i += 1;
    }
    while (i < s.len && isWs(byteAt(s.data, i))) i += 1;
    if (i < s.len && byteAt(s.data, i) == 58u8) {
      if (i + 1 == s.len || isWs(byteAt(s.data, i + 1))) return i;
    }
    return -1;
  }
  if (first == 39u8) {
    i = 1;
    while (i < s.len) {
      if (byteAt(s.data, i) == 39u8) {
        if (i + 1 < s.len && byteAt(s.data, i + 1) == 39u8) {
          i += 2;
          continue;
        }
        i += 1;
        break;
      }
      i += 1;
    }
    while (i < s.len && isWs(byteAt(s.data, i))) i += 1;
    if (i < s.len && byteAt(s.data, i) == 58u8) {
      if (i + 1 == s.len || isWs(byteAt(s.data, i + 1))) return i;
    }
    return -1;
  }
  if (first == 91u8 || first == 123u8) return -1;
  while (i < s.len) {
    let c = byteAt(s.data, i);
    if (c == 58u8) {
      if (i + 1 == s.len || isWs(byteAt(s.data, i + 1))) return i;
    }
    i += 1;
  }
  return -1;
}

function unquoteKey(rawKey: String, lineNum: i32): String throws Error {
  let k = rawKey.trim();
  if (k.len == 0) throw yamlErr(lineNum, "yaml: empty mapping key" as u8*);
  if (byteAt(k.data, 0) == 34u8) return parseDoubleQuoted(k, lineNum);
  if (byteAt(k.data, 0) == 39u8) return parseSingleQuoted(k, lineNum);
  return k;
}

function isSeqMarker(s: String): bool {
  if (s.len == 1 && byteAt(s.data, 0) == 45u8) return true;
  if (s.len >= 2 && byteAt(s.data, 0) == 45u8 && isWs(byteAt(s.data, 1))) return true;
  return false;
}

function parseFlowValue(raw: String, lineNum: i32, depth: i32): YamlValue throws Error {
  if (depth > MAX_YAML_DEPTH) throw yamlErr(lineNum, "yaml: nesting depth exceeded" as u8*);
  let s = raw.trim();
  if (s.len >= 2 && byteAt(s.data, 0) == 91u8 && byteAt(s.data, s.len - 1) == 93u8) {
    let seq = YamlValue.newSeq();
    let inner = s.slice(1, s.len - 1).trim();
    if (inner.len == 0) return seq;
    let start: isize = 0;
    let i: isize = 0;
    let inSingle = false;
    let inDouble = false;
    let nest: i32 = 0;
    while (i <= inner.len) {
      let atEnd = i == inner.len;
      let c = 0u8 if atEnd else byteAt(inner.data, i);
      if (!atEnd && inDouble) {
        if (c == 92u8 && i + 1 < inner.len) { i += 2; continue; }
        if (c == 34u8) inDouble = false;
        i += 1;
        continue;
      }
      if (!atEnd && inSingle) {
        if (c == 39u8) {
          if (i + 1 < inner.len && byteAt(inner.data, i + 1) == 39u8) { i += 2; continue; }
          inSingle = false;
        }
        i += 1;
        continue;
      }
      if (!atEnd) {
        if (c == 34u8) { inDouble = true; i += 1; continue; }
        if (c == 39u8) { inSingle = true; i += 1; continue; }
        if (c == 91u8 || c == 123u8) { nest += 1; i += 1; continue; }
        if (c == 93u8 || c == 125u8) { nest -= 1; i += 1; continue; }
      }
      if (atEnd || (c == 44u8 && nest == 0)) {
        let part = inner.slice(start, i).trim();
        if (part.len == 0 && !atEnd) throw yamlErr(lineNum, "yaml: empty element in flow sequence" as u8*);
        if (part.len > 0) seq.push(parseFlowValue(part, lineNum, depth + 1));
        start = i + 1;
      }
      i += 1;
    }
    return seq;
  }
  if (s.len >= 2 && byteAt(s.data, 0) == 123u8 && byteAt(s.data, s.len - 1) == 125u8) {
    let map = YamlValue.newMap();
    let inner = s.slice(1, s.len - 1).trim();
    if (inner.len == 0) return map;
    let start: isize = 0;
    let i: isize = 0;
    let inSingle = false;
    let inDouble = false;
    let nest: i32 = 0;
    while (i <= inner.len) {
      let atEnd = i == inner.len;
      let c = 0u8 if atEnd else byteAt(inner.data, i);
      if (!atEnd && inDouble) {
        if (c == 92u8 && i + 1 < inner.len) { i += 2; continue; }
        if (c == 34u8) inDouble = false;
        i += 1;
        continue;
      }
      if (!atEnd && inSingle) {
        if (c == 39u8) {
          if (i + 1 < inner.len && byteAt(inner.data, i + 1) == 39u8) { i += 2; continue; }
          inSingle = false;
        }
        i += 1;
        continue;
      }
      if (!atEnd) {
        if (c == 34u8) { inDouble = true; i += 1; continue; }
        if (c == 39u8) { inSingle = true; i += 1; continue; }
        if (c == 91u8 || c == 123u8) { nest += 1; i += 1; continue; }
        if (c == 93u8 || c == 125u8) { nest -= 1; i += 1; continue; }
      }
      if (atEnd || (c == 44u8 && nest == 0)) {
        let part = inner.slice(start, i).trim();
        if (part.len > 0) {
          let colon = findMappingColon(part);
          if (colon < 0) throw yamlErr(lineNum, "yaml: expected ':' in flow mapping entry" as u8*);
          let key = unquoteKey(part.slice(0, colon), lineNum);
          let val = parseFlowValue(part.slice(colon + 1, part.len), lineNum, depth + 1);
          map.set(key, val);
        }
        start = i + 1;
      }
      i += 1;
    }
    return map;
  }
  return parseScalar(s, lineNum);
}

function isBlockScalarHeader(s: String): bool {
  if (s.len == 0) return false;
  let c0 = byteAt(s.data, 0);
  if (c0 != 124u8 && c0 != 62u8) return false; // '|' or '>'
  if (s.len == 1) return true;
  if (s.len == 2) {
    let c1 = byteAt(s.data, 1);
    return c1 == 45u8 || c1 == 43u8; // '-' or '+'
  }
  return false;
}

function isAnchorChar(c: u8): bool {
  return (c >= 48u8 && c <= 57u8) ||
    (c >= 65u8 && c <= 90u8) ||
    (c >= 97u8 && c <= 122u8) ||
    c == 95u8 || c == 45u8;
}

struct AnchorParts {
  anchor: String;
  rest: String;
}

function extractAnchor(raw: String): AnchorParts {
  let s = raw.trim();
  if (s.len >= 2 && byteAt(s.data, 0) == 38u8) { // '&'
    let i: isize = 1;
    while (i < s.len && isAnchorChar(byteAt(s.data, i))) {
      i += 1;
    }
    if (i > 1 && (i == s.len || isWs(byteAt(s.data, i)))) {
      return AnchorParts {
        anchor: s.slice(1, i),
        rest: s.slice(i, s.len).trim(),
      };
    }
  }
  return AnchorParts { anchor: String.new(0, 0), rest: s };
}

class YamlParser {
  lines: Vector<YamlLine>;
  idx: isize;
  anchors: HashMap<String, YamlValue>;

  constructor(lines: Vector<YamlLine>) {
    this.lines = lines;
    this.idx = 0;
    this.anchors = new<Arena> HashMap<String, YamlValue>(8);
  }

  destructor(): void {}

  parseBlockScalar(parentIndent: i32, header: String): YamlValue {
    let folded = byteAt(header.data, 0) == 62u8; // '>'
    let chomp: i32 = 0; // 0=clip, -1=strip, 1=keep
    if (header.len >= 2) {
      let c1 = byteAt(header.data, 1);
      if (c1 == 45u8) chomp = -1;
      else if (c1 == 43u8) chomp = 1;
    }

    let out = new ByteBuffer(64);
    let blockIndent: i32 = -1;
    let prevLineNum: i32 = -1;
    let hasContent = false;

    while (this.idx < this.lines.len) {
      let ln = this.lines.get(this.idx);
      if (ln.indent <= parentIndent) break;
      if (blockIndent < 0) {
        blockIndent = ln.indent;
      }
      if (prevLineNum >= 0) {
        let gap = ln.lineNum - prevLineNum - 1;
        if (gap > 0) {
          for (let g: i32 = 0; g < gap; g += 1) {
            out.writeByte(10);
          }
          if (folded) out.writeByte(10);
        } else if (folded) {
          out.writeByte(32); // ' '
        } else {
          out.writeByte(10);
        }
      }
      let relIndent = ln.indent - blockIndent;
      for (let s: i32 = 0; s < relIndent; s += 1) {
        out.writeByte(32);
      }
      out.writeView(ln.content);
      prevLineNum = ln.lineNum;
      hasContent = true;
      this.idx += 1;
    }

    if (hasContent && chomp >= 0) {
      out.writeByte(10);
    }
    return YamlValue.fromStr(out.toView());
  }

  parseAliasOrFlow(valText: String, lineNum: i32, parentIndent: i32, depth: i32): YamlValue throws Error {
    let parts = extractAnchor(valText);
    let rest = parts.rest;
    let result: YamlValue;
    if (rest.len == 0) {
      if (this.idx < this.lines.len && this.lines.get(this.idx).indent > parentIndent) {
        result = this.parseNode(this.lines.get(this.idx).indent, depth + 1);
      } else {
        result = YamlValue.nullVal();
      }
    } else if (isBlockScalarHeader(rest)) {
      result = this.parseBlockScalar(parentIndent, rest);
    } else if (byteAt(rest.data, 0) == 42u8 && rest.len >= 2) { // '*alias'
      let name = rest.slice(1, rest.len).trim();
      let found = this.anchors.get(name);
      if (found == null) {
        throw yamlErr(lineNum, "yaml: unknown alias reference" as u8*);
      }
      result = found;
    } else {
      result = parseFlowValue(rest, lineNum, depth + 1);
    }
    if (!parts.anchor.isEmpty()) {
      this.anchors.put(parts.anchor, result);
    }
    return result;
  }

  parseNode(expectedIndent: i32, depth: i32): YamlValue throws Error {
    if (depth > MAX_YAML_DEPTH) {
      throw yamlErr(0, "yaml: nesting depth exceeded" as u8*);
    }
    if (this.idx >= this.lines.len) {
      return YamlValue.nullVal();
    }
    let line = this.lines.get(this.idx);
    if (isSeqMarker(line.content)) {
      return this.parseSeq(line.indent, depth);
    }
    let colon = findMappingColon(line.content);
    if (colon >= 0) {
      return this.parseMap(line.indent, depth);
    }
    this.idx += 1;
    let _exp = expectedIndent;
    return parseFlowValue(line.content, line.lineNum, depth);
  }

  parseSeq(seqIndent: i32, depth: i32): YamlValue throws Error {
    if (depth > MAX_YAML_DEPTH) {
      throw yamlErr(0, "yaml: nesting depth exceeded" as u8*);
    }
    let seq = YamlValue.newSeq();
    while (this.idx < this.lines.len) {
      let line = this.lines.get(this.idx);
      if (line.indent < seqIndent) break;
      if (line.indent > seqIndent) {
        throw yamlErr(line.lineNum, "yaml: unexpected indentation in sequence" as u8*);
      }
      if (!isSeqMarker(line.content)) break;
      this.idx += 1;

      let after = line.content.slice(1, line.content.len);
      let wsCount: i32 = 0;
      let start: isize = 0;
      while (start < after.len && isWs(byteAt(after.data, start))) {
        start += 1;
        wsCount += 1;
      }
      let rest = after.slice(start, after.len);

      if (rest.len == 0) {
        if (this.idx < this.lines.len && this.lines.get(this.idx).indent > seqIndent) {
          let childIndent = this.lines.get(this.idx).indent;
          seq.push(this.parseNode(childIndent, depth + 1));
        } else {
          seq.push(YamlValue.nullVal());
        }
        continue;
      }

      let itemIndent = seqIndent + 1 + wsCount;
      let colon = findMappingColon(rest);
      if (colon >= 0) {
        // Inline mapping starting on the `- ` line: e.g. `- name: Alice`
        let map = YamlValue.newMap();
        let key = unquoteKey(rest.slice(0, colon), line.lineNum);
        let valText = rest.slice(colon + 1, rest.len).trim();
        if (valText.len > 0) {
          map.set(key, parseFlowValue(valText, line.lineNum, depth + 1));
        } else if (this.idx < this.lines.len && this.lines.get(this.idx).indent > itemIndent) {
          let childIndent = this.lines.get(this.idx).indent;
          map.set(key, this.parseNode(childIndent, depth + 1));
        } else {
          map.set(key, YamlValue.nullVal());
        }
        // Parse any sibling keys indented to `itemIndent`
        while (this.idx < this.lines.len) {
          let next = this.lines.get(this.idx);
          if (next.indent < itemIndent) break;
          if (next.indent > itemIndent) {
            throw yamlErr(next.lineNum, "yaml: unexpected indentation in sequence mapping item" as u8*);
          }
          if (isSeqMarker(next.content)) break;
          let nc = findMappingColon(next.content);
          if (nc < 0) break;
          this.idx += 1;
          let nk = unquoteKey(next.content.slice(0, nc), next.lineNum);
          let nvText = next.content.slice(nc + 1, next.content.len).trim();
          if (nvText.len > 0) {
            map.set(nk, parseFlowValue(nvText, next.lineNum, depth + 1));
          } else if (this.idx < this.lines.len && this.lines.get(this.idx).indent > itemIndent) {
            let childIndent = this.lines.get(this.idx).indent;
            map.set(nk, this.parseNode(childIndent, depth + 1));
          } else if (this.idx < this.lines.len && this.lines.get(this.idx).indent == itemIndent && isSeqMarker(this.lines.get(this.idx).content)) {
            map.set(nk, this.parseSeq(itemIndent, depth + 1));
          } else {
            map.set(nk, YamlValue.nullVal());
          }
        }
        seq.push(map);
        continue;
      }

      if (isSeqMarker(rest)) {
        // Nested inline sequence: `- - a`
        let innerSeq = YamlValue.newSeq();
        let innerRest = rest.slice(1, rest.len).trim();
        innerSeq.push(parseFlowValue(innerRest, line.lineNum, depth + 1));
        seq.push(innerSeq);
        continue;
      }

      seq.push(this.parseAliasOrFlow(rest, line.lineNum, seqIndent, depth));
    }
    return seq;
  }

  parseMap(mapIndent: i32, depth: i32): YamlValue throws Error {
    if (depth > MAX_YAML_DEPTH) {
      throw yamlErr(0, "yaml: nesting depth exceeded" as u8*);
    }
    let map = YamlValue.newMap();
    while (this.idx < this.lines.len) {
      let line = this.lines.get(this.idx);
      if (line.indent < mapIndent) break;
      if (line.indent > mapIndent) {
        throw yamlErr(line.lineNum, "yaml: unexpected indentation in mapping" as u8*);
      }
      if (isSeqMarker(line.content)) break;
      let colon = findMappingColon(line.content);
      if (colon < 0) {
        throw yamlErr(line.lineNum, "yaml: expected ':' in mapping entry" as u8*);
      }
      this.idx += 1;
      let key = unquoteKey(line.content.slice(0, colon), line.lineNum);
      let valText = line.content.slice(colon + 1, line.content.len).trim();
      if (valText.len > 0) {
        map.set(key, this.parseAliasOrFlow(valText, line.lineNum, mapIndent, depth));
      } else if (this.idx < this.lines.len) {
        let next = this.lines.get(this.idx);
        if (next.indent > mapIndent) {
          map.set(key, this.parseNode(next.indent, depth + 1));
        } else if (next.indent == mapIndent && isSeqMarker(next.content)) {
          map.set(key, this.parseSeq(mapIndent, depth + 1));
        } else {
          map.set(key, YamlValue.nullVal());
        }
      } else {
        map.set(key, YamlValue.nullVal());
      }
    }
    return map;
  }
}

export function parseYaml(text: String): YamlValue throws Error {
  let lines = new<Arena> Vector<YamlLine>(16);
  let data = text.data;
  let len = text.len;
  let pos: isize = 0;
  let lineNum: i32 = 0;

  while (pos < len) {
    lineNum += 1;
    let lineStart = pos;
    while (pos < len && byteAt(data, pos) != 10u8 && byteAt(data, pos) != 13u8) {
      pos += 1;
    }
    let lineEnd = pos;
    if (pos < len && byteAt(data, pos) == 13u8) {
      pos += 1;
      if (pos < len && byteAt(data, pos) == 10u8) pos += 1;
    } else if (pos < len && byteAt(data, pos) == 10u8) {
      pos += 1;
    }

    let rawLine = text.slice(lineStart, lineEnd);
    let indent: i32 = 0;
    let i: isize = 0;
    while (i < rawLine.len) {
      let c = byteAt(rawLine.data, i);
      if (c == 32u8) {
        indent += 1;
        i += 1;
      } else if (c == 9u8) {
        throw yamlErr(lineNum, "yaml: tabs are not allowed for indentation" as u8*);
      } else {
        break;
      }
    }
    if (i >= rawLine.len) continue;
    let rest = rawLine.slice(i, rawLine.len);
    let stripped = stripYamlComment(rest);
    if (stripped.len == 0) continue;

    // Document start/end markers at root indentation
    if (indent == 0 && (equalsCstr(stripped, "---" as u8*) || equalsCstr(stripped, "..." as u8*))) {
      if (equalsCstr(stripped, "..." as u8*)) break;
      continue;
    }

    lines.push(YamlLine { lineNum: lineNum, indent: indent, content: stripped });
  }

  if (lines.len == 0) return YamlValue.nullVal();
  let parser = new<Arena> YamlParser(lines);
  let rootIndent = lines.get(0).indent;
  let root = parser.parseNode(rootIndent, 0);
  if (parser.idx < lines.len) {
    let extra = lines.get(parser.idx);
    throw yamlErr(extra.lineNum, "yaml: unexpected trailing content" as u8*);
  }
  return root;
}

function yamlNeedsQuotes(s: String): bool {
  if (s.len == 0) return true;
  if (equalsCstr(s, "true" as u8*) || equalsCstr(s, "false" as u8*) || equalsCstr(s, "null" as u8*)) return true;
  if (looksLikeInt(s) || looksLikeFloat(s)) return true;
  let c0 = byteAt(s.data, 0);
  if (c0 == 32u8 || c0 == 45u8 || c0 == 91u8 || c0 == 123u8 || c0 == 38u8 || c0 == 42u8 || c0 == 35u8 || c0 == 34u8 || c0 == 39u8 || c0 == 124u8 || c0 == 62u8) {
    return true;
  }
  for (let i: isize = 0; i < s.len; i += 1) {
    let c = byteAt(s.data, i);
    if (c == 58u8 || c == 35u8 || c == 10u8 || c == 13u8 || c == 34u8 || c == 92u8) return true;
  }
  return false;
}

function writeYamlString(out: ByteBuffer, s: String): void {
  if (!yamlNeedsQuotes(s)) {
    out.writeView(s);
    return;
  }
  out.writeByte(34); // '"'
  for (let i: isize = 0; i < s.len; i += 1) {
    let c = byteAt(s.data, i);
    if (c == 34u8) out.writeString("\\\"" as u8*);
    else if (c == 92u8) out.writeString("\\\\" as u8*);
    else if (c == 10u8) out.writeString("\\n" as u8*);
    else if (c == 13u8) out.writeString("\\r" as u8*);
    else if (c == 9u8) out.writeString("\\t" as u8*);
    else out.writeByte(c as i32);
  }
  out.writeByte(34);
}

function writeYamlIndent(out: ByteBuffer, spaces: i32): void {
  for (let i: i32 = 0; i < spaces; i += 1) {
    out.writeByte(32);
  }
}

function writeYamlNode(out: ByteBuffer, val: YamlValue, indent: i32): void {
  if (val.kind == YamlKind.Null) {
    out.writeString("null" as u8*);
  } else if (val.kind == YamlKind.Bool) {
    out.writeString(("true" as u8*) if val.boolVal else ("false" as u8*));
  } else if (val.kind == YamlKind.Int) {
    out.writeDecimalI64(val.intVal);
  } else if (val.kind == YamlKind.Float) {
    out.writeView(formatF64Ecma(val.floatVal));
  } else if (val.kind == YamlKind.Str) {
    writeYamlString(out, val.strVal);
  } else if (val.kind == YamlKind.Seq) {
    let n = val.seqVal.len;
    if (n == 0) {
      out.writeString("[]" as u8*);
      return;
    }
    for (let i: isize = 0; i < n; i += 1) {
      if (i > 0) {
        out.writeByte(10);
        writeYamlIndent(out, indent);
      }
      let item = val.seqVal.get(i);
      if (item.kind == YamlKind.Map && item.mapKeys.len > 0) {
        out.writeString("- " as u8*);
        writeYamlNode(out, item, indent + 2);
      } else if (item.kind == YamlKind.Seq && item.seqVal.len > 0) {
        out.writeString("-\n" as u8*);
        writeYamlIndent(out, indent + 2);
        writeYamlNode(out, item, indent + 2);
      } else {
        out.writeString("- " as u8*);
        writeYamlNode(out, item, indent + 2);
      }
    }
  } else if (val.kind == YamlKind.Map) {
    let n = val.mapKeys.len;
    if (n == 0) {
      out.writeString("{}" as u8*);
      return;
    }
    for (let i: isize = 0; i < n; i += 1) {
      if (i > 0) {
        out.writeByte(10);
        writeYamlIndent(out, indent);
      }
      let k = val.mapKeys.get(i);
      let v = val.mapVals.get(i);
      writeYamlString(out, k);
      if ((v.kind == YamlKind.Map && v.mapKeys.len > 0) || (v.kind == YamlKind.Seq && v.seqVal.len > 0)) {
        out.writeString(":\n" as u8*);
        writeYamlIndent(out, indent + 2);
        writeYamlNode(out, v, indent + 2);
      } else {
        out.writeString(": " as u8*);
        writeYamlNode(out, v, indent + 2);
      }
    }
  }
}

// Serializes a `YamlValue` tree to indentation-based YAML text.
export function stringifyYaml(val: YamlValue): String {
  let out = new ByteBuffer(128);
  writeYamlNode(out, val, 0);
  return out.toView();
}
