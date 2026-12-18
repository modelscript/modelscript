// SPDX-License-Identifier: AGPL-3.0-or-later
// Strict number parsing for `StringView`. Rejects empty input, stray characters and overflow via `throws Error`.
import { Error, ErrorKind } from "@modelscript/std/core/error";
import { StringView } from "@modelscript/std/text/string-view";

function parseMagnitude(text: StringView, limit: u64): u64 throws Error {
  if (text.len <= 0) throw Error.new(ErrorKind.InvalidInput, 0);
  let ten = 10 as u64;
  let acc = 0 as u64;
  for (let i: isize = 0; i < text.len; i += 1) {
    let c = text.data[i] as i32;
    if (c < 48 || c > 57) throw Error.new(ErrorKind.InvalidInput, 0);
    let digit = (c - 48) as u64;
    if (acc > (limit - digit) / ten) throw Error.new(ErrorKind.OutOfBounds, 0);
    acc = acc * ten + digit;
  }
  return acc;
}

export function parseI64(text: StringView): i64 throws Error {
  let negative = text.len > 0 && text.data[0] == 45u8;
  let digits = text;
  if (negative || (text.len > 0 && text.data[0] == 43u8)) digits = text.slice(1, text.len);
  let limit = 9223372036854775807 as u64;
  if (negative) limit = limit + (1 as u64);
  let magnitude = parseMagnitude(digits, limit);
  if (negative) return ((0 as u64) - magnitude) as i64;
  return magnitude as i64;
}

export function parseI32(text: StringView): i32 throws Error {
  let wide = parseI64(text);
  if (wide < (-2147483648 as i64) || wide > (2147483647 as i64)) {
    throw Error.new(ErrorKind.OutOfBounds, 0);
  }
  return wide as i32;
}

// Parses `[+-]digits[.digits][(e|E)[+-]digits]`.
export function parseF64(text: StringView): f64 throws Error {
  let n = text.len;
  let i: isize = 0;
  if (n <= 0) throw Error.new(ErrorKind.InvalidInput, 0);
  let negative = false;
  if (text.data[0] == 45u8) {
    negative = true;
    i = 1;
  } else if (text.data[0] == 43u8) {
    i = 1;
  }
  let value = 0.0;
  let sawDigit = false;
  while (i < n && text.data[i] >= 48u8 && text.data[i] <= 57u8) {
    value = value * 10.0 + ((text.data[i] as i32) - 48) as f64;
    sawDigit = true;
    i += 1;
  }
  if (i < n && text.data[i] == 46u8) {
    i += 1;
    let place = 0.1;
    while (i < n && text.data[i] >= 48u8 && text.data[i] <= 57u8) {
      value = value + place * (((text.data[i] as i32) - 48) as f64);
      place = place / 10.0;
      sawDigit = true;
      i += 1;
    }
  }
  if (!sawDigit) throw Error.new(ErrorKind.InvalidInput, 0);
  if (i < n && (text.data[i] == 101u8 || text.data[i] == 69u8)) {
    i += 1;
    let expNegative = false;
    if (i < n && (text.data[i] == 45u8 || text.data[i] == 43u8)) {
      expNegative = text.data[i] == 45u8;
      i += 1;
    }
    let exponent = 0;
    let sawExp = false;
    while (i < n && text.data[i] >= 48u8 && text.data[i] <= 57u8) {
      exponent = exponent * 10 + ((text.data[i] as i32) - 48);
      if (exponent > 400) exponent = 400;
      sawExp = true;
      i += 1;
    }
    if (!sawExp) throw Error.new(ErrorKind.InvalidInput, 0);
    if (value != 0.0 && exponent > 0) {
      if (exponent > 300) {
        let first = 300;
        let rest = exponent - first;
        let s1 = 1.0;
        for (let k = 0; k < first; k += 1) s1 = s1 * 10.0;
        let s2 = 1.0;
        for (let k = 0; k < rest; k += 1) s2 = s2 * 10.0;
        if (expNegative) {
          value = value / s1;
          value = value / s2;
        } else {
          value = value * s1;
          value = value * s2;
        }
      } else {
        let scale = 1.0;
        for (let k = 0; k < exponent; k += 1) scale = scale * 10.0;
        if (expNegative) value = value / scale;
        else value = value * scale;
      }
    }
  }
  if (i != n) throw Error.new(ErrorKind.InvalidInput, 0);
  if (value == 0.0) return -0.0 if negative else 0.0;
  return -value if negative else value;
}
