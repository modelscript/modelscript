// SPDX-License-Identifier: AGPL-3.0-or-later
// Higher-level string operations (`@modelscript/std/text/ops`): split, joinViews, replace, ASCII case conversion.
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { StringView } from "@modelscript/std/text/string-view";
import { Vector } from "@modelscript/std/coll/vector";

// Splits `text` on every occurrence of `delimiter` byte.
export function splitByte(text: StringView, delimiter: u8): Vector<StringView> {
  let parts: Vector<StringView> = new Vector<StringView>(8);
  let start: isize = 0;
  for (let i: isize = 0; i < text.len; i += 1) {
    if (text.data[i] == delimiter) {
      parts.push(text.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(text.slice(start, text.len));
  return parts;
}

// Splits `text` on every non-overlapping occurrence of `separator`.
export function split(text: StringView, separator: StringView): Vector<StringView> {
  let parts: Vector<StringView> = new Vector<StringView>(8);
  if (separator.len <= 0) {
    parts.push(text);
    return parts;
  }
  let rest = text;
  while (true) {
    let idx = rest.find(separator);
    if (idx < 0) {
      parts.push(rest);
      break;
    }
    parts.push(rest.slice(0, idx));
    rest = rest.slice(idx + separator.len, rest.len);
  }
  return parts;
}

// Joins `parts` with `separator` between adjacent elements.
export function joinViews(parts: Vector<StringView>, separator: StringView): StringView {
  let buf = new ByteBuffer(64);
  for (let i: isize = 0; i < parts.len; i += 1) {
    if (i > 0) buf.writeView(separator);
    buf.writeView(parts.get(i));
  }
  return buf.toView();
}

// Replaces every non-overlapping occurrence of `needle` with `replacement`.
export function replace(text: StringView, needle: StringView, replacement: StringView): StringView {
  if (needle.len <= 0) return text;
  let buf = new ByteBuffer(text.len + 16);
  let rest = text;
  while (true) {
    let idx = rest.find(needle);
    if (idx < 0) {
      buf.writeView(rest);
      break;
    }
    buf.writeView(rest.slice(0, idx));
    buf.writeView(replacement);
    rest = rest.slice(idx + needle.len, rest.len);
  }
  return buf.toView();
}

export function toLowerAscii(text: StringView): StringView {
  let buf = new ByteBuffer(text.len + 1);
  for (let i: isize = 0; i < text.len; i += 1) {
    let c = text.data[i] as i32;
    if (c >= 65 && c <= 90) c += 32;
    buf.writeByte(c);
  }
  return buf.toView();
}

export function toUpperAscii(text: StringView): StringView {
  let buf = new ByteBuffer(text.len + 1);
  for (let i: isize = 0; i < text.len; i += 1) {
    let c = text.data[i] as i32;
    if (c >= 97 && c <= 122) c -= 32;
    buf.writeByte(c);
  }
  return buf.toView();
}
