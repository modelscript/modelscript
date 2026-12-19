// SPDX-License-Identifier: AGPL-3.0-or-later
// Strict RFC 3629 UTF-8 codec, validation, and code point iteration (`@modelscript/std/text/utf8`).
import { StringView, isValidUtf8Bytes, utf8CharCount, utf8DecodeAt } from "@modelscript/std/text/string-view";

export {
  Utf8CharIter,
  isValidUtf8Bytes,
  utf8ByteOffsetOfChar,
  utf8CharCount,
  utf8DecodeAt,
  utf8EncodeChar,
  utf8SeqLen,
} from "./string-view";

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
  return utf8DecodeAt(text.data, text.len, index);
}

// Validates that `text` is strictly valid RFC 3629 UTF-8.
export function isValidUtf8(text: StringView): bool {
  return isValidUtf8Bytes(text.data, text.len);
}

// Counts valid code points in `text`; invalid bytes count as 1 replacement step each.
export function countCodePoints(text: StringView): isize {
  return utf8CharCount(text.data, text.len);
}
