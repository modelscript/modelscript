// SPDX-License-Identifier: AGPL-3.0-or-later
// Zero-copy streaming JSONPath-style query evaluator (`@modelscript/std/json/query`).
// Built directly on `JsonReader` with zero DOM tree allocation and fixed-size path storage.
import { Error, ErrorKind } from "@modelscript/std/core/error";
import { Vector } from "@modelscript/std/coll/vector";
import { String } from "@modelscript/std/text/string";
import { parseI64 } from "@modelscript/std/text/parse";
import { JsonReader, JsonToken, JsonTokenKind } from "@modelscript/std/json/stream";

function byteAt(data: u8*, idx: isize): u8 {
  unsafe {
    return data[idx];
  }
}

export const MAX_PATH_DEPTH: i32 = 32;

const SEG_KEY: i32 = 0;
const SEG_INDEX: i32 = 1;
const SEG_WILDCARD: i32 = 2;

const MODE_FIRST: i32 = 0;
const MODE_COUNT: i32 = 1;
const MODE_SUM: i32 = 2;
const MODE_STRINGS: i32 = 3;

const MAX_ARRAY_INDEX: i64 = 2147483647;

export enum JsonQueryKind {
  Missing = 0,
  Null = 1,
  Bool = 2,
  Number = 3,
  String = 4,
}

export struct JsonQueryValue {
  kind: JsonQueryKind;
  text: String;
  boolVal: bool;
  numVal: f64;
}

struct QueryResult {
  value: JsonQueryValue;
  count: isize;
  sum: f64;
}

function emptyView(): String {
  return String.new(0, 0);
}

function missingValue(): JsonQueryValue {
  return JsonQueryValue {
    kind: JsonQueryKind.Missing,
    text: emptyView(),
    boolVal: false,
    numVal: 0.0,
  };
}

function tokenToQueryValue(tok: JsonToken): JsonQueryValue {
  if (tok.kind == JsonTokenKind.Null) {
    return JsonQueryValue {
      kind: JsonQueryKind.Null,
      text: tok.text,
      boolVal: false,
      numVal: 0.0,
    };
  }
  if (tok.kind == JsonTokenKind.Bool) {
    return JsonQueryValue {
      kind: JsonQueryKind.Bool,
      text: tok.text,
      boolVal: tok.boolVal,
      numVal: 0.0,
    };
  }
  if (tok.kind == JsonTokenKind.Number) {
    return JsonQueryValue {
      kind: JsonQueryKind.Number,
      text: tok.text,
      boolVal: false,
      numVal: tok.numVal,
    };
  }
  if (tok.kind == JsonTokenKind.String) {
    return JsonQueryValue {
      kind: JsonQueryKind.String,
      text: tok.text,
      boolVal: false,
      numVal: 0.0,
    };
  }
  return missingValue();
}

function queryErr(pos: isize, msg: u8*): Error {
  return Error.withMessage(ErrorKind.InvalidInput, pos as i32, String.fromCString(msg as usize));
}

function isDigit(c: u8): bool {
  return c >= 48u8 && c <= 57u8;
}

function isKeyChar(c: u8): bool {
  return (c >= 97u8 && c <= 122u8) ||
    (c >= 65u8 && c <= 90u8) ||
    (c >= 48u8 && c <= 57u8) ||
    c == 95u8 ||
    c == 45u8;
}

class CompiledJsonPath {
  kinds: i32[32];
  keyStarts: isize[32];
  keyLens: isize[32];
  indices: isize[32];
  arrIdx: isize[32];
  src: u8*;
  count: i32;

  constructor(path: String) {
    this.src = path.data;
    this.count = 0;
  }

  pushKey(start: isize, keyLen: isize): void throws Error {
    if (this.count >= MAX_PATH_DEPTH) {
      throw queryErr(start, "json-query: path depth exceeded" as u8*);
    }
    let idx = this.count;
    this.kinds[idx] = SEG_KEY;
    this.keyStarts[idx] = start;
    this.keyLens[idx] = keyLen;
    this.indices[idx] = 0;
    this.arrIdx[idx] = 0;
    this.count = idx + 1;
  }

  pushIndex(pos: isize, arrIndex: isize): void throws Error {
    if (this.count >= MAX_PATH_DEPTH) {
      throw queryErr(pos, "json-query: path depth exceeded" as u8*);
    }
    let idx = this.count;
    this.kinds[idx] = SEG_INDEX;
    this.keyStarts[idx] = 0;
    this.keyLens[idx] = 0;
    this.indices[idx] = arrIndex;
    this.arrIdx[idx] = 0;
    this.count = idx + 1;
  }

  pushWildcard(pos: isize): void throws Error {
    if (this.count >= MAX_PATH_DEPTH) {
      throw queryErr(pos, "json-query: path depth exceeded" as u8*);
    }
    let idx = this.count;
    this.kinds[idx] = SEG_WILDCARD;
    this.keyStarts[idx] = 0;
    this.keyLens[idx] = 0;
    this.indices[idx] = 0;
    this.arrIdx[idx] = 0;
    this.count = idx + 1;
  }

  keyMatches(level: i32, tokText: String): bool {
    let wantLen = this.keyLens[level];
    if (tokText.len != wantLen) return false;
    let start = this.keyStarts[level];
    for (let i: isize = 0; i < wantLen; i += 1) {
      if (byteAt(tokText.data, i) != byteAt(this.src, start + i)) return false;
    }
    return true;
  }
}

function parseKeySegment(compiled: CompiledJsonPath, data: u8*, len: isize, pos: isize): isize throws Error {
  let start = pos;
  let i = pos;
  while (i < len && isKeyChar(byteAt(data, i))) {
    i += 1;
  }
  let keyLen = i - start;
  if (keyLen <= 0) {
    throw queryErr(pos, "json-query: expected key name" as u8*);
  }
  compiled.pushKey(start, keyLen);
  return i;
}

function parseBracketSegment(compiled: CompiledJsonPath, data: u8*, len: isize, pos: isize): isize throws Error {
  // Caller has already consumed '['.
  if (pos >= len) {
    throw queryErr(pos, "json-query: unclosed bracket" as u8*);
  }
  if (byteAt(data, pos) == 42u8) {
    // '*'
    if (pos + 1 >= len || byteAt(data, pos + 1) != 93u8) {
      throw queryErr(pos + 1, "json-query: expected ']' after '*'" as u8*);
    }
    compiled.pushWildcard(pos);
    return pos + 2;
  }
  let start = pos;
  let i = pos;
  let acc: i64 = 0;
  while (i < len && isDigit(byteAt(data, i))) {
    let d = (byteAt(data, i) - 48u8) as i64;
    if (acc > (MAX_ARRAY_INDEX - d) / (10 as i64)) {
      throw queryErr(i, "json-query: array index overflow" as u8*);
    }
    acc = acc * (10 as i64) + d;
    i += 1;
  }
  if (i == start) {
    throw queryErr(pos, "json-query: expected array index or '*'" as u8*);
  }
  if (i >= len || byteAt(data, i) != 93u8) {
    throw queryErr(i, "json-query: expected ']' after array index" as u8*);
  }
  compiled.pushIndex(start, acc as isize);
  return i + 1;
}

function compilePath(path: String): CompiledJsonPath throws Error {
  if (path.len <= 0 || (path.data as usize) == 0) {
    throw queryErr(0, "json-query: empty path" as u8*);
  }
  let compiled = new CompiledJsonPath(path);
  let data = path.data;
  let len = path.len;
  let i: isize = 0;

  if (byteAt(data, i) == 36u8) {
    // Optional leading '$'.
    i += 1;
    if (i < len && byteAt(data, i) != 46u8 && byteAt(data, i) != 91u8) {
      throw queryErr(i, "json-query: expected '.' or '[' after '$'" as u8*);
    }
  } else if (byteAt(data, i) != 46u8 && byteAt(data, i) != 91u8) {
    // Optional leading key without dot.
    i = parseKeySegment(compiled, data, len, i);
  }

  while (i < len) {
    let c = byteAt(data, i);
    if (c == 46u8) {
      i += 1;
      i = parseKeySegment(compiled, data, len, i);
    } else if (c == 91u8) {
      i += 1;
      i = parseBracketSegment(compiled, data, len, i);
    } else {
      throw queryErr(i, "json-query: expected '.' or '['" as u8*);
    }
  }

  return compiled;
}

function skipRestOfContainer(reader: JsonReader): void throws Error {
  let relDepth: i32 = 1;
  while (relDepth > 0) {
    let t = reader.nextToken();
    if (t.kind == JsonTokenKind.ObjectStart || t.kind == JsonTokenKind.ArrayStart) {
      relDepth += 1;
    } else if (t.kind == JsonTokenKind.ObjectEnd || t.kind == JsonTokenKind.ArrayEnd) {
      relDepth -= 1;
    } else if (t.kind == JsonTokenKind.Eof) {
      throw queryErr(reader.position(), "json-query: unexpected end of input" as u8*);
    }
  }
}

function evalQuery(json: String, path: String, mode: i32, outStrings: Vector<String>?): QueryResult throws Error {
  let compiled = compilePath(path);
  let reader = new JsonReader(json);
  let activeDepth: i32 = 0;
  let doneRoot = false;
  let found = false;
  let val = missingValue();
  let count: isize = 0;
  let sum = 0.0;
  let comp = 0.0;

  while (!doneRoot || activeDepth > 0) {
    let tok = JsonToken { kind: JsonTokenKind.Eof, text: emptyView(), boolVal: false, numVal: 0.0 };
    if (activeDepth == 0) {
      tok = reader.nextToken();
      doneRoot = true;
    } else {
      let level = activeDepth - 1;
      if (compiled.kinds[level] == SEG_KEY) {
        let keyTok = reader.nextToken();
        if (keyTok.kind == JsonTokenKind.ObjectEnd) {
          activeDepth -= 1;
          continue;
        }
        if (keyTok.kind != JsonTokenKind.Key) {
          throw queryErr(reader.position(), "json-query: expected object key" as u8*);
        }
        if (!compiled.keyMatches(level, keyTok.text)) {
          reader.skipValue();
          continue;
        }
        tok = reader.nextToken();
      } else {
        let elemTok = reader.nextToken();
        if (elemTok.kind == JsonTokenKind.ArrayEnd) {
          activeDepth -= 1;
          continue;
        }
        let idx = compiled.arrIdx[level];
        compiled.arrIdx[level] = idx + 1;
        let matchedIdx = compiled.kinds[level] == SEG_WILDCARD || idx == compiled.indices[level];
        if (!matchedIdx) {
          if (elemTok.kind == JsonTokenKind.ObjectStart || elemTok.kind == JsonTokenKind.ArrayStart) {
            skipRestOfContainer(reader);
          }
          continue;
        }
        tok = elemTok;
      }
    }

    if (tok.kind == JsonTokenKind.Eof) {
      throw queryErr(reader.position(), "json-query: unexpected end of input" as u8*);
    }

    let isObj = tok.kind == JsonTokenKind.ObjectStart;
    let isArr = tok.kind == JsonTokenKind.ArrayStart;

    if (activeDepth < compiled.count) {
      let nextKind = compiled.kinds[activeDepth];
      if (isObj && nextKind == SEG_KEY) {
        activeDepth += 1;
        continue;
      }
      if (isArr && (nextKind == SEG_INDEX || nextKind == SEG_WILDCARD)) {
        compiled.arrIdx[activeDepth] = 0;
        activeDepth += 1;
        continue;
      }
      if (isObj || isArr) {
        skipRestOfContainer(reader);
      }
      continue;
    }

    // Exact path match (`activeDepth == compiled.count`).
    if (isObj || isArr) {
      skipRestOfContainer(reader);
      if (mode == MODE_FIRST) {
        found = true;
        break;
      }
      if (mode == MODE_COUNT) {
        count += 1;
      }
      continue;
    }

    if (mode == MODE_FIRST) {
      val = tokenToQueryValue(tok);
      found = true;
      break;
    } else if (mode == MODE_COUNT) {
      count += 1;
    } else if (mode == MODE_SUM) {
      if (tok.kind == JsonTokenKind.Number) {
        let y = tok.numVal - comp;
        let t = sum + y;
        comp = (t - sum) - y;
        sum = t;
      }
    } else if (mode == MODE_STRINGS) {
      if (tok.kind == JsonTokenKind.String && outStrings != null) {
        outStrings.push(tok.text);
      }
    }
  }

  if (!found) {
    let eofTok = reader.nextToken();
    if (eofTok.kind != JsonTokenKind.Eof) {
      throw queryErr(reader.position(), "json-query: trailing characters after value" as u8*);
    }
  }

  return QueryResult {
    value: val,
    count: count,
    sum: sum,
  };
}

export function jsonQueryFirst(json: String, path: String): JsonQueryValue throws Error {
  return evalQuery(json, path, MODE_FIRST, null).value;
}

export function jsonQueryString(json: String, path: String): String? throws Error {
  let v = jsonQueryFirst(json, path);
  if (v.kind != JsonQueryKind.String) return null;
  return v.text;
}

export function jsonQueryF64(json: String, path: String): f64? throws Error {
  let v = jsonQueryFirst(json, path);
  if (v.kind != JsonQueryKind.Number) return null;
  return v.numVal;
}

export function jsonQueryI64(json: String, path: String): i64? throws Error {
  let v = jsonQueryFirst(json, path);
  if (v.kind != JsonQueryKind.Number) return null;
  return parseI64(v.text);
}

export function jsonQueryBool(json: String, path: String): bool? throws Error {
  let v = jsonQueryFirst(json, path);
  if (v.kind != JsonQueryKind.Bool) return null;
  return v.boolVal;
}

export function jsonQueryCount(json: String, path: String): isize throws Error {
  return evalQuery(json, path, MODE_COUNT, null).count;
}

export function jsonQuerySumF64(json: String, path: String): f64 throws Error {
  return evalQuery(json, path, MODE_SUM, null).sum;
}

export function jsonQueryStrings(json: String, path: String): Vector<String> throws Error {
  let out = new Vector<String>(8);
  evalQuery(json, path, MODE_STRINGS, out);
  return out;
}

export class JsonPath {
  static queryFirst(json: String, path: String): JsonQueryValue throws Error {
    return jsonQueryFirst(json, path);
  }

  static queryString(json: String, path: String): String? throws Error {
    return jsonQueryString(json, path);
  }

  static queryF64(json: String, path: String): f64? throws Error {
    return jsonQueryF64(json, path);
  }

  static queryI64(json: String, path: String): i64? throws Error {
    return jsonQueryI64(json, path);
  }

  static queryBool(json: String, path: String): bool? throws Error {
    return jsonQueryBool(json, path);
  }

  static queryCount(json: String, path: String): isize throws Error {
    return jsonQueryCount(json, path);
  }

  static querySumF64(json: String, path: String): f64 throws Error {
    return jsonQuerySumF64(json, path);
  }

  static queryStrings(json: String, path: String): Vector<String> throws Error {
    return jsonQueryStrings(json, path);
  }
}
