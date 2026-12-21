// SPDX-License-Identifier: AGPL-3.0-or-later
// Track 13A: exact IEEE-754 binary64 bit-pattern parity for compiler float literals and std/text/parse.parseF64.
import { alloc, arenaInit } from "@modelscript/std/mem/arena";
import { String } from "@modelscript/std/text/string";
import { parseF64 } from "@modelscript/std/text/parse";

function bitsOf(x: f64): u64 {
  let buf = alloc(8);
  unsafe {
    (buf as f64*)[0] = x;
    return (buf as u64*)[0];
  }
}

function u64Hex(hi: u32, lo: u32): u64 {
  return ((hi as u64) << 32) | (lo as u64);
}

function checkParsed(litBits: u64, text: String, expected: u64, code: i32): i32 {
  if (litBits != expected) return code;
  let p = parseF64(text) catch (e) { return code + 100; };
  if (bitsOf(p) != expected) return code + 200;
  return 0;
}

export function test_exact_subnormal_and_boundary_bits(): i32 {
  arenaInit(4);
  let r = 0;

  r = checkParsed(bitsOf(5e-324), "5e-324", u64Hex(0x00000000u32, 0x00000001u32), 1);
  if (r != 0) return r;

  // In IEEE-754 binary64, 0.5 * 2^-1074 = 2.47032822920623275e-324, so 2.5e-324 rounds up to 0x1.
  r = checkParsed(bitsOf(2.5e-324), "2.5e-324", u64Hex(0x00000000u32, 0x00000001u32), 2);
  if (r != 0) return r;

  r = checkParsed(bitsOf(2.4703282292062327e-324), "2.4703282292062327e-324", u64Hex(0x00000000u32, 0x00000000u32), 3);
  if (r != 0) return r;

  r = checkParsed(bitsOf(2.4703282292062328e-324), "2.4703282292062328e-324", u64Hex(0x00000000u32, 0x00000001u32), 4);
  if (r != 0) return r;

  r = checkParsed(bitsOf(2.5000000000000001e-324), "2.5000000000000001e-324", u64Hex(0x00000000u32, 0x00000001u32), 5);
  if (r != 0) return r;

  r = checkParsed(bitsOf(7.5e-324), "7.5e-324", u64Hex(0x00000000u32, 0x00000002u32), 6);
  if (r != 0) return r;

  // Largest subnormal and smallest normal.
  r = checkParsed(bitsOf(2.2250738585072009e-308), "2.2250738585072009e-308", u64Hex(0x000fffffu32, 0xffffffffu32), 7);
  if (r != 0) return r;

  r = checkParsed(bitsOf(2.2250738585072014e-308), "2.2250738585072014e-308", u64Hex(0x00100000u32, 0x00000000u32), 8);
  if (r != 0) return r;

  // Below 1.0, max finite, overflow, underflow.
  r = checkParsed(bitsOf(0.9999999999999999), "0.9999999999999999", u64Hex(0x3fefffffu32, 0xffffffffu32), 9);
  if (r != 0) return r;

  r = checkParsed(bitsOf(1.7976931348623157e308), "1.7976931348623157e308", u64Hex(0x7fefffffu32, 0xffffffffu32), 10);
  if (r != 0) return r;

  r = checkParsed(bitsOf(1e309), "1e309", u64Hex(0x7ff00000u32, 0x00000000u32), 11);
  if (r != 0) return r;

  r = checkParsed(bitsOf(1e-325), "1e-325", u64Hex(0x00000000u32, 0x00000000u32), 12);
  if (r != 0) return r;

  return 0;
}

export function test_exact_normal_ties_and_signs(): i32 {
  arenaInit(4);
  let r = 0;

  r = checkParsed(bitsOf(0.1), "0.1", u64Hex(0x3fb99999u32, 0x9999999au32), 1);
  if (r != 0) return r;

  r = checkParsed(bitsOf(0.3), "0.3", u64Hex(0x3fd33333u32, 0x33333333u32), 2);
  if (r != 0) return r;

  r = checkParsed(bitsOf(3.141592653589793), "3.141592653589793", u64Hex(0x400921fbu32, 0x54442d18u32), 3);
  if (r != 0) return r;

  // Exact halfway round-to-nearest-even ties above 2^53.
  r = checkParsed(bitsOf(9007199254740993.0), "9007199254740993.0", u64Hex(0x43400000u32, 0x00000000u32), 4);
  if (r != 0) return r;

  r = checkParsed(bitsOf(9007199254740995.0), "9007199254740995.0", u64Hex(0x43400000u32, 0x00000002u32), 5);
  if (r != 0) return r;

  // Underscore digit separators in compiler literals.
  if (bitsOf(1_000.25_0e-2) != bitsOf(10.0025)) return 6;
  let pu = parseF64("10.0025") catch (e) { return 7; };
  if (bitsOf(pu) != bitsOf(10.0025)) return 8;

  // Signed zeros & negative overflow/underflow in parseF64.
  let nz = parseF64("-0.0") catch (e) { return 9; };
  if (bitsOf(nz) != u64Hex(0x80000000u32, 0x00000000u32)) return 10;

  let nuf = parseF64("-1e-325") catch (e) { return 11; };
  if (bitsOf(nuf) != u64Hex(0x80000000u32, 0x00000000u32)) return 12;

  let nof = parseF64("-1e309") catch (e) { return 13; };
  if (bitsOf(nof) != u64Hex(0xfff00000u32, 0x00000000u32)) return 14;

  // Strict syntax rejections remain intact.
  let bad = 0;
  let _a = parseF64("") catch (e) { bad += 1; 0.0; };
  let _b = parseF64("e5") catch (e) { bad += 1; 0.0; };
  let _c = parseF64("1e") catch (e) { bad += 1; 0.0; };
  let _d = parseF64("1.2.3") catch (e) { bad += 1; 0.0; };
  let _e = parseF64("1.0abc") catch (e) { bad += 1; 0.0; };
  if (bad != 5) return 15;

  return 0;
}
