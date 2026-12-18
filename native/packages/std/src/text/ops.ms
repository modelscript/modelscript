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
  return text.replace(needle, replacement);
}

export function toLowerAscii(text: StringView): StringView {
  return text.toLowerCase();
}

export function toUpperAscii(text: StringView): StringView {
  return text.toUpperCase();
}

export extend StringView {
  split(separator: StringView): Vector<StringView> {
    return split(this, separator);
  }

  splitByte(delimiter: u8): Vector<StringView> {
    return splitByte(this, delimiter);
  }
}
