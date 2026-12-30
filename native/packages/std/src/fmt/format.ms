// SPDX-License-Identifier: AGPL-3.0-or-later
// One-shot formatting helpers and template interpolation (`@modelscript/std/fmt/format`).
import { Vector } from "@modelscript/std/coll/vector";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { parseF64, parseI64, parseU64 } from "@modelscript/std/text/parse";
import { String } from "@modelscript/std/text/string";
import { Formatter } from "./formatter";

export function formatI32(value: i32): String {
  let f = new Formatter();
  f.i32(value);
  return f.toView();
}

export function formatF64(value: f64, digits: i32): String {
  let f = new Formatter();
  f.f64(value, digits);
  return f.toView();
}

export function fmtShortest(value: f64): String {
  let f = new Formatter();
  f.f64Shortest(value);
  return f.toView();
}

export function fmtInt(value: i64, spec: String): String {
  let f = new Formatter();
  f.intSpec(value, spec);
  return f.toView();
}

export function fmtU64(value: u64, spec: String): String {
  let f = new Formatter();
  f.u64Spec(value, spec);
  return f.toView();
}

export function fmtFloat(value: f64, spec: String): String {
  let f = new Formatter();
  f.floatSpec(value, spec);
  return f.toView();
}

export function fmtStr(text: String, spec: String): String {
  let f = new Formatter();
  f.strSpec(text, spec);
  return f.toView();
}

export function format(x: i32): String {
  let f = new Formatter();
  f.i32(x);
  return f.toView();
}

export function format(x: i64): String {
  let f = new Formatter();
  f.i64(x);
  return f.toView();
}

export function format(x: u64): String {
  let f = new Formatter();
  f.u64(x);
  return f.toView();
}

function strByteAt(s: String, idx: isize): u8 {
  unsafe {
    return s.data[idx];
  }
}

export function format(x: f64): String {
  if (x != x) return String.fromCString("nan" as usize);
  let inf = 1.0 / 0.0;
  if (x == inf) return String.fromCString("inf" as usize);
  if (x == -inf) return String.fromCString("-inf" as usize);
  let f = new Formatter();
  f.f64(x, 6);
  let v = f.toView();
  // Trim trailing fractional zeros and a trailing decimal point.
  let hasDot = false;
  for (let i: isize = 0; i < v.len; i += 1) {
    if (strByteAt(v, i) == 46u8) {
      hasDot = true;
      break;
    }
  }
  if (!hasDot) return v;
  let end = v.len;
  while (end > 0 && strByteAt(v, end - 1) == 48u8) end -= 1;
  if (end > 0 && strByteAt(v, end - 1) == 46u8) end -= 1;
  return v.slice(0, end);
}

export function format(x: bool): String {
  let f = new Formatter();
  f.bool(x);
  return f.toView();
}

export function format(x: String): String {
  return x;
}

function formatArgWithSpec(out: ByteBuffer, arg: String, spec: String): void {
  let f = new Formatter();
  let kind: u8 = strByteAt(spec, spec.len - 1) if spec.len > 1 else 0u8;
  if (kind == 102u8 || kind == 101u8 || kind == 69u8) {
    // 'f', 'e', 'E'
    try {
      let fv = parseF64(arg);
      f.floatSpec(fv, spec);
      out.writeView(f.toView());
      return;
    } catch (_e) {
      f.strSpec(arg, spec);
      out.writeView(f.toView());
      return;
    }
  }
  if (kind == 120u8 || kind == 88u8 || kind == 98u8 || kind == 111u8 || kind == 100u8) {
    // 'x', 'X', 'b', 'o', 'd'
    try {
      let iv = parseI64(arg);
      f.intSpec(iv, spec);
      out.writeView(f.toView());
      return;
    } catch (_e) {
      try {
        let uv = parseU64(arg);
        f.u64Spec(uv, spec);
        out.writeView(f.toView());
        return;
      } catch (_e2) {
        f.strSpec(arg, spec);
        out.writeView(f.toView());
        return;
      }
    }
  }
  f.strSpec(arg, spec);
  out.writeView(f.toView());
}

// Interpolates `{}` (sequential), `{0}` (positional), and `{:spec}` / `{0:spec}` placeholders from `args`.
// Supported inline specs include `{:.Nf}`, `{:x}`, `{:X}`, `{:b}`, `{:>W}`, `{:<W}`, and `{:0>W}`.
// Escaped braces `{{` and `}}` emit literal `{` and `}`.
export function formatTemplate(template: String, args: Vector<String>): String {
  let n = template.len;
  let out = new ByteBuffer(n + 16);
  let nextIdx: isize = 0;
  let i: isize = 0;
  while (i < n) {
    let c = strByteAt(template, i);
    if (c == 123u8) {
      // '{'
      if (i + 1 < n && strByteAt(template, i + 1) == 123u8) {
        out.writeByte(123);
        i += 2;
        continue;
      }
      if (i + 1 < n && strByteAt(template, i + 1) == 125u8) {
        if (nextIdx >= 0 && nextIdx < args.len) {
          out.writeView(args.get(nextIdx));
        } else {
          out.writeByte(123);
          out.writeByte(125);
        }
        nextIdx += 1;
        i += 2;
        continue;
      }
      // Try parsing `{digits}`, `{:spec}`, or `{digits:spec}`.
      let j = i + 1;
      let idx: isize = 0;
      let sawDigit = false;
      let overflow = false;
      while (j < n && strByteAt(template, j) >= 48u8 && strByteAt(template, j) <= 57u8) {
        sawDigit = true;
        let d = (strByteAt(template, j) - 48u8) as isize;
        if (idx < 1000000) {
          idx = idx * 10 + d;
        } else {
          overflow = true;
        }
        j += 1;
      }
      if (sawDigit && j < n && strByteAt(template, j) == 125u8) {
        if (!overflow && idx >= 0 && idx < args.len) {
          out.writeView(args.get(idx));
        } else {
          out.writeView(template.slice(i, j + 1));
        }
        i = j + 1;
        continue;
      }
      if (j < n && strByteAt(template, j) == 58u8) {
        // ':'
        let colon = j;
        let close = colon + 1;
        while (close < n && strByteAt(template, close) != 125u8 && strByteAt(template, close) != 123u8) {
          close += 1;
        }
        if (close < n && strByteAt(template, close) == 125u8) {
          let argIdx: isize = idx if sawDigit else nextIdx;
          if (!sawDigit) nextIdx += 1;
          if (!overflow && argIdx >= 0 && argIdx < args.len) {
            let spec = template.slice(colon, close);
            formatArgWithSpec(out, args.get(argIdx), spec);
          } else {
            out.writeView(template.slice(i, close + 1));
          }
          i = close + 1;
          continue;
        }
      }
      out.writeByte(123);
      i += 1;
    } else if (c == 125u8) {
      // '}'
      if (i + 1 < n && strByteAt(template, i + 1) == 125u8) {
        out.writeByte(125);
        i += 2;
      } else {
        out.writeByte(125);
        i += 1;
      }
    } else {
      out.writeByte(c as i32);
      i += 1;
    }
  }
  return out.toView();
}
