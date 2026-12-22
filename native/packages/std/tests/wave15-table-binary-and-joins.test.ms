// SPDX-License-Identifier: AGPL-3.0-or-later
// Wave 15 Track 15C tests: Table Str joins, multi-column groupByPairSumF64,
// and compact little-endian columnar binary wire format ("MSCT").
import { arenaInit } from "@modelscript/std/mem/arena";
import { ErrorKind } from "@modelscript/std/core/error";
import { String } from "@modelscript/std/text/string";
import { assertEqual, assertFalse, assertNearF64, assertTrue } from "@modelscript/std/test/assert";
import { ColumnKind, Table } from "@modelscript/std/data/index";

function sv(cstr: u8*): String {
  return String.fromCString(cstr as usize);
}

function testFnv1a32(data: u8*, len: isize): u32 {
  let h: u32 = 2166136261 as u32;
  let prime: u32 = 16777619 as u32;
  for (let i: isize = 0; i < len; i += 1) {
    unsafe { h = (h ^ (data[i] as u32)) * prime; }
  }
  return h;
}

function writeTestU32LE(data: u8*, pos: isize, v: u32): void {
  unsafe {
    data[pos] = (v & (255 as u32)) as u8;
    data[pos + 1] = ((v >> (8 as u32)) & (255 as u32)) as u8;
    data[pos + 2] = ((v >> (16 as u32)) & (255 as u32)) as u8;
    data[pos + 3] = ((v >> (24 as u32)) & (255 as u32)) as u8;
  }
}

export function test_inner_join_on_str(): i32 {
  arenaInit(16);
  let left = Table.create();
  left.addStrColumn(sv("code" as u8*));
  left.addI64Column(sv("qty" as u8*));

  left.pushStr(0, sv("A" as u8*));
  left.pushI64(1, 1 as i64);

  left.pushStr(0, sv("B" as u8*));
  left.pushI64(1, 2 as i64);

  left.pushNull(0);
  left.pushI64(1, 3 as i64);

  left.pushStr(0, sv("A" as u8*));
  left.pushI64(1, 4 as i64);

  left.pushStr(0, sv("C" as u8*));
  left.pushI64(1, 5 as i64);

  let right = Table.create();
  right.addStrColumn(sv("r_code" as u8*));
  right.addF64Column(sv("price" as u8*));

  right.pushStr(0, sv("A" as u8*));
  right.pushF64(1, 10.5);

  right.pushNull(0);
  right.pushF64(1, 99.9);

  right.pushStr(0, sv("A" as u8*));
  right.pushF64(1, 20.5);

  right.pushStr(0, sv("D" as u8*));
  right.pushF64(1, 30.0);

  let joined = left.innerJoinOnStr(right, 0, 0);
  // Expect 3 cols: code, qty, price.
  if (assertEqual(joined.colCount(), 3 as isize) != 0) return 1;
  if (!joined.columnName(0).equals(sv("code" as u8*))) return 2;
  if (!joined.columnName(1).equals(sv("qty" as u8*))) return 3;
  if (!joined.columnName(2).equals(sv("price" as u8*))) return 4;

  // Two "A" rows on left x two "A" rows on right = 4 rows.
  // "B", "C", "D", and null keys do not match.
  if (assertEqual(joined.rowCount(), 4 as isize) != 0) return 5;

  if (!joined.getStr(0, 0).equals(sv("A" as u8*))) return 6;
  if (assertEqual(joined.getI64(1, 0), 1 as i64) != 0) return 7;
  if (assertNearF64(joined.getF64(2, 0), 10.5, 1e-12) != 0) return 8;

  if (!joined.getStr(0, 1).equals(sv("A" as u8*))) return 9;
  if (assertEqual(joined.getI64(1, 1), 1 as i64) != 0) return 10;
  if (assertNearF64(joined.getF64(2, 1), 20.5, 1e-12) != 0) return 11;

  if (!joined.getStr(0, 2).equals(sv("A" as u8*))) return 12;
  if (assertEqual(joined.getI64(1, 2), 4 as i64) != 0) return 13;
  if (assertNearF64(joined.getF64(2, 2), 10.5, 1e-12) != 0) return 14;

  if (!joined.getStr(0, 3).equals(sv("A" as u8*))) return 15;
  if (assertEqual(joined.getI64(1, 3), 4 as i64) != 0) return 16;
  if (assertNearF64(joined.getF64(2, 3), 20.5, 1e-12) != 0) return 17;

  return 0;
}

export function test_left_join_on_str(): i32 {
  arenaInit(16);
  let left = Table.create();
  left.addStrColumn(sv("k" as u8*));
  left.addI64Column(sv("id" as u8*));

  left.pushStr(0, sv("x" as u8*));
  left.pushI64(1, 1 as i64);

  left.pushStr(0, sv("miss" as u8*));
  left.pushI64(1, 2 as i64);

  left.pushNull(0);
  left.pushI64(1, 3 as i64);

  let right = Table.create();
  right.addStrColumn(sv("rk" as u8*));
  right.addStrColumn(sv("label" as u8*));
  right.addF64Column(sv("score" as u8*));

  right.pushStr(0, sv("x" as u8*));
  right.pushStr(1, sv("first" as u8*));
  right.pushF64(2, 1.5);

  right.pushStr(0, sv("x" as u8*));
  right.pushStr(1, sv("second" as u8*));
  right.pushF64(2, 2.5);

  right.pushNull(0);
  right.pushStr(1, sv("should-not-match" as u8*));
  right.pushF64(2, 9.9);

  let joined = left.leftJoinOnStr(right, 0, 0);
  if (assertEqual(joined.colCount(), 4 as isize) != 0) return 1;
  if (assertEqual(joined.rowCount(), 4 as isize) != 0) return 2;

  // Row 0: x -> first
  if (!joined.getStr(0, 0).equals(sv("x" as u8*))) return 3;
  if (assertEqual(joined.getI64(1, 0), 1 as i64) != 0) return 4;
  if (assertFalse(joined.isNull(2, 0)) != 0) return 5;
  if (!joined.getStr(2, 0).equals(sv("first" as u8*))) return 6;
  if (assertNearF64(joined.getF64(3, 0), 1.5, 1e-12) != 0) return 7;

  // Row 1: x -> second
  if (!joined.getStr(0, 1).equals(sv("x" as u8*))) return 8;
  if (assertEqual(joined.getI64(1, 1), 1 as i64) != 0) return 9;
  if (!joined.getStr(2, 1).equals(sv("second" as u8*))) return 10;
  if (assertNearF64(joined.getF64(3, 1), 2.5, 1e-12) != 0) return 11;

  // Row 2: miss -> nulls
  if (!joined.getStr(0, 2).equals(sv("miss" as u8*))) return 12;
  if (assertEqual(joined.getI64(1, 2), 2 as i64) != 0) return 13;
  if (assertTrue(joined.isNull(2, 2)) != 0) return 14;
  if (assertTrue(joined.isNull(3, 2)) != 0) return 15;

  // Row 3: null left key -> nulls (never matches null right key)
  if (assertTrue(joined.isNull(0, 3)) != 0) return 16;
  if (assertEqual(joined.getI64(1, 3), 3 as i64) != 0) return 17;
  if (assertTrue(joined.isNull(2, 3)) != 0) return 18;
  if (assertTrue(joined.isNull(3, 3)) != 0) return 19;

  return 0;
}

export function test_group_by_pair_sum_f64_int_str(): i32 {
  arenaInit(16);
  let t = Table.create();
  t.addI64Column(sv("year" as u8*));
  t.addStrColumn(sv("region" as u8*));
  t.addF64Column(sv("rev" as u8*));

  t.pushI64(0, 2025 as i64); t.pushStr(1, sv("EU" as u8*)); t.pushF64(2, 10.0);
  t.pushI64(0, 2025 as i64); t.pushStr(1, sv("US" as u8*)); t.pushF64(2, 20.0);
  t.pushI64(0, 2025 as i64); t.pushStr(1, sv("EU" as u8*)); t.pushF64(2, 5.5);
  t.pushI64(0, 2026 as i64); t.pushStr(1, sv("EU" as u8*)); t.pushF64(2, 30.0);
  t.pushI64(0, 2025 as i64); t.pushStr(1, sv("US" as u8*)); t.pushF64(2, 2.5);

  let g = t.groupByPairSumF64(0, 1, 2);
  if (assertEqual(g.colCount(), 3 as isize) != 0) return 1;
  if (!g.columnName(0).equals(sv("year" as u8*))) return 2;
  if (!g.columnName(1).equals(sv("region" as u8*))) return 3;
  if (!g.columnName(2).equals(sv("sum" as u8*))) return 4;
  if (assertEqual(g.rowCount(), 3 as isize) != 0) return 5;

  // First-seen group order: (2025, EU), (2025, US), (2026, EU)
  if (assertEqual(g.getI64(0, 0), 2025 as i64) != 0) return 6;
  if (!g.getStr(1, 0).equals(sv("EU" as u8*))) return 7;
  if (assertNearF64(g.getF64(2, 0), 15.5, 1e-12) != 0) return 8;

  if (assertEqual(g.getI64(0, 1), 2025 as i64) != 0) return 9;
  if (!g.getStr(1, 1).equals(sv("US" as u8*))) return 10;
  if (assertNearF64(g.getF64(2, 1), 22.5, 1e-12) != 0) return 11;

  if (assertEqual(g.getI64(0, 2), 2026 as i64) != 0) return 12;
  if (!g.getStr(1, 2).equals(sv("EU" as u8*))) return 13;
  if (assertNearF64(g.getF64(2, 2), 30.0, 1e-12) != 0) return 14;

  return 0;
}

export function test_group_by_pair_sum_f64_str_str_and_nulls(): i32 {
  arenaInit(16);
  let t = Table.create();
  t.addStrColumn(sv("k1" as u8*));
  t.addStrColumn(sv("k2" as u8*));
  t.addF64Column(sv("v" as u8*));

  t.pushStr(0, sv("a" as u8*)); t.pushStr(1, sv("b" as u8*)); t.pushF64(2, 1.0);
  t.pushNull(0);               t.pushStr(1, sv("b" as u8*)); t.pushF64(2, 2.0);
  t.pushStr(0, sv("a" as u8*)); t.pushStr(1, sv("b" as u8*)); t.pushNull(2);
  t.pushNull(0);               t.pushStr(1, sv("b" as u8*)); t.pushF64(2, 3.0);
  t.pushStr(0, sv("" as u8*)); t.pushStr(1, sv("b" as u8*)); t.pushF64(2, 4.0);
  t.pushStr(0, sv("a" as u8*)); t.pushStr(1, sv("b" as u8*)); t.pushF64(2, 5.0);

  let g = t.groupByPairSumF64(0, 1, 2);
  if (assertEqual(g.rowCount(), 3 as isize) != 0) return 1;

  // Group 0: ("a", "b") -> 1.0 + (skip null) + 5.0 = 6.0
  if (!g.getStr(0, 0).equals(sv("a" as u8*))) return 2;
  if (!g.getStr(1, 0).equals(sv("b" as u8*))) return 3;
  if (assertNearF64(g.getF64(2, 0), 6.0, 1e-12) != 0) return 4;

  // Group 1: (null, "b") -> 2.0 + 3.0 = 5.0
  if (assertTrue(g.isNull(0, 1)) != 0) return 5;
  if (!g.getStr(1, 1).equals(sv("b" as u8*))) return 6;
  if (assertNearF64(g.getF64(2, 1), 5.0, 1e-12) != 0) return 7;

  // Group 2: ("", "b") -> 4.0 (distinct from null!)
  if (assertFalse(g.isNull(0, 2)) != 0) return 8;
  if (!g.getStr(0, 2).equals(sv("" as u8*))) return 9;
  if (assertNearF64(g.getF64(2, 2), 4.0, 1e-12) != 0) return 10;

  return 0;
}

export function test_group_by_pair_sum_f64_int_int(): i32 {
  arenaInit(16);
  let t = Table.create();
  t.addI64Column(sv("a" as u8*));
  t.addI64Column(sv("b" as u8*));
  t.addF64Column(sv("w" as u8*));

  t.pushI64(0, -1 as i64); t.pushI64(1, 10 as i64); t.pushF64(2, 1.5);
  t.pushI64(0, 2 as i64);  t.pushI64(1, 20 as i64); t.pushF64(2, 3.0);
  t.pushI64(0, -1 as i64); t.pushI64(1, 10 as i64); t.pushF64(2, 2.5);

  let g = t.groupByPairSumF64(0, 1, 2);
  if (assertEqual(g.rowCount(), 2 as isize) != 0) return 1;
  if (assertEqual(g.getI64(0, 0), -1 as i64) != 0) return 2;
  if (assertEqual(g.getI64(1, 0), 10 as i64) != 0) return 3;
  if (assertNearF64(g.getF64(2, 0), 4.0, 1e-12) != 0) return 4;
  if (assertEqual(g.getI64(0, 1), 2 as i64) != 0) return 5;
  if (assertEqual(g.getI64(1, 1), 20 as i64) != 0) return 6;
  if (assertNearF64(g.getF64(2, 1), 3.0, 1e-12) != 0) return 7;
  return 0;
}

export function test_table_binary_roundtrip_all_types(): i32 {
  arenaInit(16);
  let t = Table.create();
  t.addI64Column(sv("id" as u8*));
  t.addF64Column(sv("val" as u8*));
  t.addStrColumn(sv("name" as u8*));
  t.addBoolColumn(sv("ok" as u8*));

  // Row 0: normal values + ASCII
  t.pushI64(0, -42 as i64);
  t.pushF64(1, 3.141592653589793);
  t.pushStr(2, sv("hello" as u8*));
  t.pushBool(3, true);

  // Row 1: empty string + null numeric
  t.pushNull(0);
  t.pushF64(1, -12345.6789);
  t.pushStr(2, sv("" as u8*));
  t.pushBool(3, false);

  // Row 2: Unicode UTF-8 string + null float + large i64 + null bool
  t.pushI64(0, 9007199254740993 as i64);
  t.pushNull(1);
  t.pushStr(2, sv("caf\xc3\xa9 \xe2\x9c\x93 \xf0\x9f\x9a\x80" as u8*));
  t.pushNull(3);

  // Row 3: null string
  t.pushI64(0, 0 as i64);
  t.pushF64(1, 0.0);
  t.pushNull(2);
  t.pushBool(3, true);

  let buf = t.toBinary();
  if (assertTrue(buf.len > 20) != 0) return 1;
  // Check magic "MSCT"
  unsafe {
    if (buf.data[0] != 0x4du8 || buf.data[1] != 0x53u8 || buf.data[2] != 0x43u8 || buf.data[3] != 0x54u8) return 2;
  }

  let decoded = Table.create();
  let decodeOk = true;
  try {
    decoded = Table.fromBinary(buf.data, buf.len);
  } catch (err) {
    decodeOk = false;
  }
  if (assertTrue(decodeOk) != 0) return 3;

  if (assertEqual(decoded.colCount(), 4 as isize) != 0) return 4;
  if (assertEqual(decoded.rowCount(), 4 as isize) != 0) return 5;
  if (!decoded.columnName(0).equals(sv("id" as u8*))) return 6;
  if (!decoded.columnName(1).equals(sv("val" as u8*))) return 7;
  if (!decoded.columnName(2).equals(sv("name" as u8*))) return 8;
  if (!decoded.columnName(3).equals(sv("ok" as u8*))) return 9;
  if (decoded.columnKind(0) != ColumnKind.Int64) return 10;
  if (decoded.columnKind(1) != ColumnKind.Float64) return 11;
  if (decoded.columnKind(2) != ColumnKind.Str) return 12;
  if (decoded.columnKind(3) != ColumnKind.Bool) return 13;

  // Row 0
  if (assertFalse(decoded.isNull(0, 0)) != 0) return 14;
  if (assertEqual(decoded.getI64(0, 0), -42 as i64) != 0) return 15;
  if (assertNearF64(decoded.getF64(1, 0), 3.141592653589793, 1e-15) != 0) return 16;
  if (!decoded.getStr(2, 0).equals(sv("hello" as u8*))) return 17;
  if (assertTrue(decoded.getBool(3, 0)) != 0) return 18;

  // Row 1
  if (assertTrue(decoded.isNull(0, 1)) != 0) return 19;
  if (assertNearF64(decoded.getF64(1, 1), -12345.6789, 1e-12) != 0) return 20;
  if (assertFalse(decoded.isNull(2, 1)) != 0) return 21;
  if (!decoded.getStr(2, 1).equals(sv("" as u8*))) return 22;
  if (assertFalse(decoded.getBool(3, 1)) != 0) return 23;

  // Row 2
  if (assertEqual(decoded.getI64(0, 2), 9007199254740993 as i64) != 0) return 24;
  if (assertTrue(decoded.isNull(1, 2)) != 0) return 25;
  if (!decoded.getStr(2, 2).equals(sv("caf\xc3\xa9 \xe2\x9c\x93 \xf0\x9f\x9a\x80" as u8*))) return 26;
  if (assertTrue(decoded.isNull(3, 2)) != 0) return 27;

  // Row 3
  if (assertEqual(decoded.getI64(0, 3), 0 as i64) != 0) return 28;
  if (assertNearF64(decoded.getF64(1, 3), 0.0, 1e-15) != 0) return 29;
  if (assertTrue(decoded.isNull(2, 3)) != 0) return 30;
  if (assertTrue(decoded.getBool(3, 3)) != 0) return 31;

  // Mutating original buffer after decode must NOT corrupt decoded string data.
  unsafe { buf.data[buf.len - 10] = 0x58u8; }
  if (!decoded.getStr(2, 0).equals(sv("hello" as u8*))) return 32;

  return 0;
}

export function test_table_binary_empty_table(): i32 {
  arenaInit(16);
  let t = Table.create();
  t.addI64Column(sv("a" as u8*));
  t.addF64Column(sv("b" as u8*));
  t.addStrColumn(sv("c" as u8*));

  let buf = t.toBinary();
  let decoded = Table.create();
  let ok = true;
  try {
    decoded = Table.fromBinary(buf.data, buf.len);
  } catch (err) {
    ok = false;
  }
  if (assertTrue(ok) != 0) return 1;
  if (assertEqual(decoded.colCount(), 3 as isize) != 0) return 2;
  if (assertEqual(decoded.rowCount(), 0 as isize) != 0) return 3;
  if (!decoded.columnName(0).equals(sv("a" as u8*))) return 4;
  if (!decoded.columnName(1).equals(sv("b" as u8*))) return 5;
  if (!decoded.columnName(2).equals(sv("c" as u8*))) return 6;

  // 0-col 0-row table encodes to exactly 20 bytes (16B header + 4B checksum)
  let bare = Table.create();
  let bareBuf = bare.toBinary();
  if (assertEqual(bareBuf.len, 20 as isize) != 0) return 7;
  let bareDecoded = Table.create();
  let ok2 = true;
  try {
    bareDecoded = Table.fromBinary(bareBuf.data, bareBuf.len);
  } catch (err) {
    ok2 = false;
  }
  if (assertTrue(ok2) != 0) return 8;
  if (assertEqual(bareDecoded.colCount(), 0 as isize) != 0) return 9;
  if (assertEqual(bareDecoded.rowCount(), 0 as isize) != 0) return 10;

  return 0;
}

export function test_table_binary_corruption_detection(): i32 {
  arenaInit(16);
  let t = Table.create();
  t.addI64Column(sv("x" as u8*));
  t.addStrColumn(sv("s" as u8*));
  t.pushI64(0, 123 as i64);
  t.pushStr(1, sv("verify-me" as u8*));

  let buf = t.toBinary();

  // 1. Truncated buffer
  let threwTrunc = false;
  try {
    let _ = Table.fromBinary(buf.data, buf.len - 1);
  } catch (err) {
    threwTrunc = (err.kind == ErrorKind.InvalidInput);
  }
  if (assertTrue(threwTrunc) != 0) return 1;

  // 2. Flipped payload byte
  unsafe { buf.data[18] = (buf.data[18] ^ 0x01u8); }
  let threwFlip = false;
  try {
    let _ = Table.fromBinary(buf.data, buf.len);
  } catch (err) {
    threwFlip = (err.kind == ErrorKind.InvalidInput);
  }
  unsafe { buf.data[18] = (buf.data[18] ^ 0x01u8); }
  if (assertTrue(threwFlip) != 0) return 2;

  // 3. Flipped checksum byte
  unsafe { buf.data[buf.len - 1] = (buf.data[buf.len - 1] ^ 0xffu8); }
  let threwCsum = false;
  try {
    let _ = Table.fromBinary(buf.data, buf.len);
  } catch (err) {
    threwCsum = (err.kind == ErrorKind.InvalidInput);
  }
  unsafe { buf.data[buf.len - 1] = (buf.data[buf.len - 1] ^ 0xffu8); }
  if (assertTrue(threwCsum) != 0) return 3;

  // 4. Bad magic with valid recomputed checksum
  unsafe { buf.data[0] = 0x58u8; } // 'X'
  let badMagicSum = testFnv1a32(buf.data, buf.len - 4);
  writeTestU32LE(buf.data, buf.len - 4, badMagicSum);
  let threwMagic = false;
  try {
    let _ = Table.fromBinary(buf.data, buf.len);
  } catch (err) {
    threwMagic = (err.kind == ErrorKind.InvalidInput);
  }
  if (assertTrue(threwMagic) != 0) return 4;

  // 5. Restore magic, set bad version with valid checksum
  unsafe { buf.data[0] = 0x4du8; } // 'M'
  writeTestU32LE(buf.data, 4, 99 as u32);
  let badVerSum = testFnv1a32(buf.data, buf.len - 4);
  writeTestU32LE(buf.data, buf.len - 4, badVerSum);
  let threwVer = false;
  try {
    let _ = Table.fromBinary(buf.data, buf.len);
  } catch (err) {
    threwVer = (err.kind == ErrorKind.InvalidInput);
  }
  if (assertTrue(threwVer) != 0) return 5;

  return 0;
}
