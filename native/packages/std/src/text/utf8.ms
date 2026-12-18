// SPDX-License-Identifier: AGPL-3.0-or-later
// UTF-8 validation and code point iteration over `StringView`.
import { StringView } from "@modelscript/std/text/string-view";

// Length of the sequence introduced by `lead`, or 0 when `lead` is not a valid lead byte.
export function utf8SequenceLength(lead: u8): i32 {
  let b = lead as i32;
  if (b < 128) return 1;
  if (b >= 194 && b <= 223) return 2;
  if (b >= 224 && b <= 239) return 3;
  if (b >= 240 && b <= 244) return 4;
  return 0;
}

// Decodes the code point at byte `index` into a value, or -1 when malformed or truncated.
export function decodeCodePoint(text: StringView, index: isize): i32 {
  if (index < 0 || index >= text.len) return -1;
  let lead = text.data[index] as i32;
  let size = utf8SequenceLength(text.data[index]);
  if (size == 0 || index + size > text.len) return -1;
  if (size == 1) return lead;
  let cp = lead & (255 >> (size + 1));
  for (let k: isize = 1; k < size; k += 1) {
    let c = text.data[index + k] as i32;
    if ((c & 192) != 128) return -1;
    cp = (cp << 6) | (c & 63);
  }
  if (size == 3 && (cp < 2048 || (cp >= 55296 && cp <= 57343))) return -1;
  if (size == 4 && (cp < 65536 || cp > 1114111)) return -1;
  if (size == 2 && cp < 128) return -1;
  return cp;
}

export function isValidUtf8(text: StringView): bool {
  let i: isize = 0;
  while (i < text.len) {
    if (decodeCodePoint(text, i) < 0) return false;
    i += utf8SequenceLength(text.data[i]) as isize;
  }
  return true;
}

export function countCodePoints(text: StringView): isize {
  let i: isize = 0;
  let count: isize = 0;
  while (i < text.len) {
    let size = utf8SequenceLength(text.data[i]);
    i += (size if size > 0 else 1) as isize;
    count += 1;
  }
  return count;
}
