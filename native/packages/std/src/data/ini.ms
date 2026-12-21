// SPDX-License-Identifier: AGPL-3.0-or-later
// Lightweight INI configuration parser and document (`@modelscript/std/data/ini`).
// Supports `[section]` headers, `key = value`, `#`/`;` comments, and quoted values.
import { Error, ErrorKind } from "@modelscript/std/core/error";
import { Arena } from "@modelscript/std/mem/arena";
import { Vector } from "@modelscript/std/coll/vector";
import { HashMap } from "@modelscript/std/coll/hash-map";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String } from "@modelscript/std/text/string";

function byteAt(data: u8*, idx: isize): u8 {
  unsafe {
    return data[idx];
  }
}

function iniErr(line: i32, msg: u8*): Error {
  return Error.withMessage(ErrorKind.InvalidInput, line, String.fromCString(msg as usize));
}

function isIniWs(c: u8): bool {
  return c == 32u8 || c == 9u8;
}

class IniSection {
  name: String;
  entries: HashMap<String, String>;
  keys: Vector<String>;

  constructor(name: String) {
    this.name = name;
    this.entries = new<Arena> HashMap<String, String>(8);
    this.keys = new<Arena> Vector<String>(8);
  }

  // All fields are arena-backed; explicit no-op prevents auto-synthesized destructor
  // from calling Heap.deallocate on arena pointers.
  destructor(): void {}
}

export class IniDocument {
  private sectionIndex: HashMap<String, isize>;
  private sectionList: Vector<usize>;

  constructor() {
    this.sectionIndex = new<Arena> HashMap<String, isize>(8);
    this.sectionList = new<Arena> Vector<usize>(8);
  }

  // All fields are arena-backed; explicit no-op prevents auto-synthesized destructor
  // from calling Heap.deallocate on arena pointers.
  destructor(): void {}

  private sectionAt(idx: isize): IniSection {
    unsafe {
      return this.sectionList.get(idx) as IniSection;
    }
  }

  private getOrCreateSection(section: String): IniSection {
    let idx = this.sectionIndex.getOr(section, -1);
    if (idx >= 0) {
      return this.sectionAt(idx);
    }
    let sec = new<Arena> IniSection(section);
    let newIdx = this.sectionList.len;
    this.sectionList.push(sec as usize);
    this.sectionIndex.put(section, newIdx);
    return sec;
  }

  set(section: String, key: String, value: String): void {
    let sec = this.getOrCreateSection(section);
    if (!sec.entries.contains(key)) {
      sec.keys.push(key);
    }
    sec.entries.put(key, value);
  }

  get(section: String, key: String): String? {
    let idx = this.sectionIndex.getOr(section, -1);
    if (idx < 0) return null;
    let sec = this.sectionAt(idx);
    return sec.entries.get(key);
  }

  has(section: String, key: String): bool {
    let idx = this.sectionIndex.getOr(section, -1);
    if (idx < 0) return false;
    let sec = this.sectionAt(idx);
    return sec.entries.contains(key);
  }

  sectionKeys(section: String): Vector<String> {
    let idx = this.sectionIndex.getOr(section, -1);
    if (idx < 0) return new<Arena> Vector<String>(0);
    let sec = this.sectionAt(idx);
    let src = sec.keys;
    let out = new<Arena> Vector<String>(src.len);
    for (let i: isize = 0; i < src.len; i += 1) {
      out.push(src.get(i));
    }
    return out;
  }

  sections(): Vector<String> {
    let out = new<Arena> Vector<String>(this.sectionList.len);
    for (let i: isize = 0; i < this.sectionList.len; i += 1) {
      let sec = this.sectionAt(i);
      out.push(sec.name);
    }
    return out;
  }
}

function parseIniDoubleQuoted(raw: String, lineNum: i32): String throws Error {
  // raw starts with '"'
  let out = new<Arena> ByteBuffer(raw.len);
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
      if (i >= raw.len) throw iniErr(lineNum, "ini: unterminated escape sequence" as u8*);
      let esc = byteAt(raw.data, i);
      i += 1;
      if (esc == 34u8) out.writeByte(34);
      else if (esc == 92u8) out.writeByte(92);
      else if (esc == 110u8) out.writeByte(10);
      else if (esc == 114u8) out.writeByte(13);
      else if (esc == 116u8) out.writeByte(9);
      else out.writeByte(esc as i32);
    } else {
      out.writeByte(c as i32);
      i += 1;
    }
  }
  if (!closed) {
    throw iniErr(lineNum, "ini: unterminated double-quoted value" as u8*);
  }
  // Allow only whitespace or comment after closing quote.
  while (i < raw.len && isIniWs(byteAt(raw.data, i))) i += 1;
  if (i < raw.len && byteAt(raw.data, i) != 35u8 && byteAt(raw.data, i) != 59u8) {
    throw iniErr(lineNum, "ini: unexpected trailing characters after quoted value" as u8*);
  }
  return out.toView();
}

function parseIniSingleQuoted(raw: String, lineNum: i32): String throws Error {
  // raw starts with '\''
  let i: isize = 1;
  while (i < raw.len && byteAt(raw.data, i) != 39u8) i += 1;
  if (i >= raw.len) {
    throw iniErr(lineNum, "ini: unterminated single-quoted value" as u8*);
  }
  let val = raw.slice(1, i);
  i += 1;
  while (i < raw.len && isIniWs(byteAt(raw.data, i))) i += 1;
  if (i < raw.len && byteAt(raw.data, i) != 35u8 && byteAt(raw.data, i) != 59u8) {
    throw iniErr(lineNum, "ini: unexpected trailing characters after quoted value" as u8*);
  }
  return val;
}

function stripInlineComment(raw: String): String {
  for (let i: isize = 0; i < raw.len; i += 1) {
    let c = byteAt(raw.data, i);
    if (c == 35u8 || c == 59u8) {
      if (i > 0 && isIniWs(byteAt(raw.data, i - 1))) {
        return raw.slice(0, i).trim();
      }
    }
  }
  return raw.trim();
}

export function parseIni(text: String): IniDocument throws Error {
  let doc = new<Arena> IniDocument();
  let currentSection = String.new(0, 0);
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

    let line = text.slice(lineStart, lineEnd).trim();
    if (line.len == 0) continue;
    let first = byteAt(line.data, 0);
    if (first == 35u8 || first == 59u8) continue;

    if (first == 91u8) {
      // [section]
      let closeIdx = line.indexOf(93u8);
      if (closeIdx < 0) {
        throw iniErr(lineNum, "ini: unterminated section header" as u8*);
      }
      let secName = line.slice(1, closeIdx).trim();
      if (secName.len == 0) {
        throw iniErr(lineNum, "ini: empty section name" as u8*);
      }
      let tail = line.slice(closeIdx + 1, line.len).trim();
      if (tail.len > 0 && byteAt(tail.data, 0) != 35u8 && byteAt(tail.data, 0) != 59u8) {
        throw iniErr(lineNum, "ini: unexpected trailing characters after section header" as u8*);
      }
      currentSection = secName;
      continue;
    }

    let eqIdx = line.indexOf(61u8);
    if (eqIdx < 0) {
      throw iniErr(lineNum, "ini: expected '=' in key/value entry" as u8*);
    }
    let key = line.slice(0, eqIdx).trim();
    if (key.len == 0) {
      throw iniErr(lineNum, "ini: empty key name" as u8*);
    }
    let rawVal = line.slice(eqIdx + 1, line.len).trimStart();
    let val = String.new(0, 0);
    if (rawVal.len > 0 && byteAt(rawVal.data, 0) == 34u8) {
      val = parseIniDoubleQuoted(rawVal, lineNum);
    } else if (rawVal.len > 0 && byteAt(rawVal.data, 0) == 39u8) {
      val = parseIniSingleQuoted(rawVal, lineNum);
    } else {
      val = stripInlineComment(rawVal);
    }
    doc.set(currentSection, key, val);
  }

  return doc;
}
