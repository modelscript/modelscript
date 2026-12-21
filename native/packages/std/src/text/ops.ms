// SPDX-License-Identifier: AGPL-3.0-or-later
// Higher-level string operations (`@modelscript/std/text/ops`): split, joinViews, replace, ASCII case conversion.
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String } from "@modelscript/std/text/string";
import { Vector } from "@modelscript/std/coll/vector";

function strByteAt(s: String, idx: isize): u8 {
  unsafe {
    return s.data[idx];
  }
}

// Splits `text` on every occurrence of `delimiter` byte.
export function splitByte(text: String, delimiter: u8): Vector<String> {
  let parts: Vector<String> = new Vector<String>(8);
  let start: isize = 0;
  for (let i: isize = 0; i < text.len; i += 1) {
    if (strByteAt(text, i) == delimiter) {
      parts.push(text.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(text.slice(start, text.len));
  return parts;
}

// Splits `text` on every non-overlapping occurrence of `separator`.
export function split(text: String, separator: String): Vector<String> {
  let parts: Vector<String> = new Vector<String>(8);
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
export function joinViews(parts: Vector<String>, separator: String): String {
  let buf = new ByteBuffer(64);
  for (let i: isize = 0; i < parts.len; i += 1) {
    if (i > 0) buf.writeView(separator);
    buf.writeView(parts.get(i));
  }
  return buf.toView();
}

// Replaces every non-overlapping occurrence of `needle` with `replacement`.
export function replace(text: String, needle: String, replacement: String): String {
  return text.replace(needle, replacement);
}

export function toLowerAscii(text: String): String {
  return text.toLowerCase();
}

export function toUpperAscii(text: String): String {
  return text.toUpperCase();
}

export extend String {
  static join(parts: Vector<String>, separator: String): String {
    return joinViews(parts, separator);
  }

  split(separator: String): Vector<String> {
    return split(this, separator);
  }

  splitByte(delimiter: u8): Vector<String> {
    return splitByte(this, delimiter);
  }
}
