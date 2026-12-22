// SPDX-License-Identifier: AGPL-3.0-or-later
// Wave 5 Track 5C tests: RFC 4180 CsvReader/CsvWriter and columnar Table (DataFrame).
import { arenaAllocatedBytes, arenaInit } from "@modelscript/std/mem/arena";
import { ErrorKind } from "@modelscript/std/core/error";
import { Vector } from "@modelscript/std/coll/vector";
import { HashSet } from "@modelscript/std/coll/hash-set";
import { String } from "@modelscript/std/text/string";
import { StringBuffer } from "@modelscript/std/text/string-buffer";
import { assertEqual, assertFalse, assertNearF64, assertTrue } from "@modelscript/std/test/assert";
import {
  ColumnKind,
  CsvFieldStatus,
  CsvReader,
  CsvWriter,
  Table,
} from "@modelscript/std/data/index";
import { ColSummary } from "@modelscript/std/data/table";
import { JsonValue, parseJson } from "@modelscript/std/json/index";
import { sqrt } from "@modelscript/std/core/math";

function sv(cstr: u8*): String {
  return String.fromCString(cstr as usize);
}

export function test_csv_reader_rfc4180_edge_cases(): i32 {
  arenaInit(16);
  // Quoted commas, escaped "", embedded \n, \r\n line endings, trailing newline (no phantom row).
  let input = sv("a,b,c\r\n\"hello, \"\"world\"\"\",\"line1\nline2\",42\r\n,mid,\r\n" as u8*);
  let r = new CsvReader(input, 0u8);
  let row = new Vector<String>(4);

  if (assertEqual(r.rowNumber(), 0 as isize) != 0) return 1;
  if (assertTrue(r.readRow(row)) != 0) return 2;
  if (assertEqual(r.rowNumber(), 1 as isize) != 0) return 3;
  if (assertEqual(row.len, 3 as isize) != 0) return 4;
  if (!row.get(0).equals(sv("a" as u8*))) return 5;
  if (!row.get(1).equals(sv("b" as u8*))) return 6;
  if (!row.get(2).equals(sv("c" as u8*))) return 7;

  if (assertTrue(r.readRow(row)) != 0) return 8;
  if (assertEqual(r.rowNumber(), 2 as isize) != 0) return 9;
  if (assertEqual(row.len, 3 as isize) != 0) return 10;
  if (!row.get(0).equals(sv("hello, \"world\"" as u8*))) return 11;
  if (!row.get(1).equals(sv("line1\nline2" as u8*))) return 12;
  if (!row.get(2).equals(sv("42" as u8*))) return 13;

  if (assertTrue(r.readRow(row)) != 0) return 14;
  if (assertEqual(r.rowNumber(), 3 as isize) != 0) return 15;
  if (assertEqual(row.len, 3 as isize) != 0) return 16;
  if (!row.get(0).equals(sv("" as u8*))) return 17;
  if (!row.get(1).equals(sv("mid" as u8*))) return 18;
  if (!row.get(2).equals(sv("" as u8*))) return 19;

  // Trailing newline must NOT emit a phantom 4th row.
  if (assertFalse(r.readRow(row)) != 0) return 20;
  if (assertEqual(r.rowNumber(), 3 as isize) != 0) return 21;

  // Empty input yields 0 rows.
  let emptyReader = new CsvReader(sv("" as u8*), 44u8);
  if (assertFalse(emptyReader.readRow(row)) != 0) return 22;
  if (assertEqual(emptyReader.rowNumber(), 0 as isize) != 0) return 23;

  // Zero-copy nextField + unescapeField direct check.
  let rawReader = new CsvReader(sv("\"x\"\"y\",plain\n" as u8*), 44u8);
  let f0 = rawReader.nextField();
  if (f0.status != CsvFieldStatus.Field) return 24;
  if (!f0.hasQuotes) return 25;
  if (!f0.raw.equals(sv("\"x\"\"y\"" as u8*))) return 26;
  let sb = new StringBuffer(16);
  let decoded = rawReader.unescapeField(f0.raw, sb);
  if (!decoded.equals(sv("x\"y" as u8*))) return 27;

  let f1 = rawReader.nextField();
  if (f1.status != CsvFieldStatus.EndOfRow) return 28;
  if (f1.hasQuotes) return 29;
  if (!f1.raw.equals(sv("plain" as u8*))) return 30;

  let f2 = rawReader.nextField();
  if (f2.status != CsvFieldStatus.Eof) return 31;

  return 0;
}

export function test_csv_writer_and_custom_delimiter_roundtrip(): i32 {
  arenaInit(16);
  let buf = new StringBuffer(128);
  let semi: u8 = 59u8; // ';'
  let w = new CsvWriter(buf, semi);

  let r1 = new Vector<String>(3);
  r1.push(sv("alpha" as u8*));
  r1.push(sv("semi;colon" as u8*));
  r1.push(sv("quote \"here\"" as u8*));
  w.writeRowVector(r1);

  w.writeField(sv("multi\nline" as u8*));
  w.writeField(sv("cr\rhere" as u8*));
  w.writeField(sv("plain" as u8*));
  w.endRow();

  let encoded = buf.view();
  let reader = new CsvReader(encoded, semi);
  let out = new Vector<String>(3);

  if (!reader.readRow(out)) return 1;
  if (out.len != 3) return 2;
  if (!out.get(0).equals(sv("alpha" as u8*))) return 3;
  if (!out.get(1).equals(sv("semi;colon" as u8*))) return 4;
  if (!out.get(2).equals(sv("quote \"here\"" as u8*))) return 5;

  if (!reader.readRow(out)) return 6;
  if (out.len != 3) return 7;
  if (!out.get(0).equals(sv("multi\nline" as u8*))) return 8;
  if (!out.get(1).equals(sv("cr\rhere" as u8*))) return 9;
  if (!out.get(2).equals(sv("plain" as u8*))) return 10;

  if (reader.readRow(out)) return 11;

  // Verify slice-based writeRow with default comma delimiter.
  let cbuf = new StringBuffer(64);
  let cw = new CsvWriter(cbuf, 0u8);
  let parts = new Vector<String>(2);
  parts.push(sv("one,two" as u8*));
  parts.push(sv("three" as u8*));
  cw.writeRow(parts.asSlice());
  if (!cbuf.view().equals(sv("\"one,two\",three\n" as u8*))) return 12;

  return 0;
}

export function test_table_from_csv_and_errors(): i32 {
  arenaInit(16);
  let csv = sv("id,name,score,active\n1,\"Alice, A.\",9.5,true\n2,Bob,4.25,false\n3,Carol,7.0,1\n" as u8*);
  let kinds: ColumnKind[] = [ColumnKind.Int64, ColumnKind.Str, ColumnKind.Float64, ColumnKind.Bool];

  let t = Table.fromCsv(csv, kinds, true) catch (e) {
    let _e = e;
    return 1;
  };
  if (assertEqual(t.colCount(), 4 as isize) != 0) return 2;
  if (assertEqual(t.rowCount(), 3 as isize) != 0) return 3;
  if (assertEqual(t.columnIndex(sv("score" as u8*)), 2 as isize) != 0) return 4;
  if (assertEqual(t.columnIndex(sv("missing" as u8*)), -1 as isize) != 0) return 5;
  if (!t.columnName(1).equals(sv("name" as u8*))) return 6;
  if (t.columnKind(0) != ColumnKind.Int64) return 7;
  if (t.columnKind(1) != ColumnKind.Str) return 8;
  if (t.columnKind(2) != ColumnKind.Float64) return 9;
  if (t.columnKind(3) != ColumnKind.Bool) return 10;

  if (assertEqual(t.getI64(0, 0), 1 as i64) != 0) return 11;
  if (!t.getStr(1, 0).equals(sv("Alice, A." as u8*))) return 12;
  if (assertNearF64(t.getF64(2, 0), 9.5, 1e-12) != 0) return 13;
  if (assertTrue(t.getBool(3, 0)) != 0) return 14;
  if (assertFalse(t.getBool(3, 1)) != 0) return 15;
  if (assertTrue(t.getBool(3, 2)) != 0) return 16;

  // Headerless CSV generates col0, col1, ...
  let noHeader = sv("10,2.5\n20,3.5\n" as u8*);
  let k2: ColumnKind[] = [ColumnKind.Int64, ColumnKind.Float64];
  let t2 = Table.fromCsv(noHeader, k2, false) catch (e) {
    let _e = e;
    return 17;
  };
  if (assertEqual(t2.rowCount(), 2 as isize) != 0) return 18;
  if (!t2.columnName(0).equals(sv("col0" as u8*))) return 19;
  if (!t2.columnName(1).equals(sv("col1" as u8*))) return 20;

  // Malformed numeric field must throw Error.
  let badNum = sv("id,val\n1,not_a_number\n" as u8*);
  let sawErr = false;
  let _bad1 = Table.fromCsv(badNum, k2, true) catch (e) {
    sawErr = e.kind == ErrorKind.InvalidInput;
    return 0 if sawErr else 21;
  };
  if (!sawErr) return 22;

  return 0;
}

export function test_table_from_csv_malformed_i64_and_bool(): i32 {
  arenaInit(16);
  let kInt: ColumnKind[] = [ColumnKind.Int64];
  let badIntErr = false;
  let _t1 = Table.fromCsv(sv("12abc\n" as u8*), kInt, false) catch (e) {
    badIntErr = e.kind == ErrorKind.InvalidInput;
    return 0 if badIntErr else 1;
  };
  let _u1 = _t1;
  return 1;
}

export function test_table_from_csv_malformed_bool_and_mismatch(): i32 {
  arenaInit(16);
  let kBool: ColumnKind[] = [ColumnKind.Bool];
  let _t2 = Table.fromCsv(sv("maybe\n" as u8*), kBool, false) catch (e) {
    if (e.kind != ErrorKind.InvalidInput) return 1;
    let k2: ColumnKind[] = [ColumnKind.Int64, ColumnKind.Int64];
    let _t3 = Table.fromCsv(sv("1,2\n3\n" as u8*), k2, false) catch (e2) {
      return 0 if e2.kind == ErrorKind.InvalidInput else 2;
    };
    let _u3 = _t3;
    return 3;
  };
  let _u2 = _t2;
  return 4;
}

export function test_table_simd_aggregations(): i32 {
  arenaInit(32);
  // Empty table column aggregations.
  let empty = Table.create();
  let ec = empty.addF64Column(sv("x" as u8*));
  if (assertNearF64(empty.sumF64(ec), 0.0, 1e-12) != 0) return 1;
  if (assertNearF64(empty.meanF64(ec), 0.0, 1e-12) != 0) return 2;
  if (assertNearF64(empty.varianceF64(ec), 0.0, 1e-12) != 0) return 3;

  // Even count > 100 (100 rows: 1..100).
  let tEven = Table.create();
  let cfEven = tEven.addF64Column(sv("x" as u8*));
  let ciEven = tEven.addI64Column(sv("i" as u8*));
  for (let i = 1; i <= 100; i += 1) {
    tEven.pushF64(cfEven, i as f64);
    tEven.pushI64(ciEven, i as i64);
  }
  // sum(1..100) = 5050, mean = 50.5, pop var(1..N) = (N^2 - 1) / 12 = 9999 / 12 = 833.25
  if (assertNearF64(tEven.sumF64(cfEven), 5050.0, 1e-9) != 0) return 4;
  if (assertNearF64(tEven.meanF64(cfEven), 50.5, 1e-9) != 0) return 5;
  if (assertNearF64(tEven.minF64(cfEven), 1.0, 1e-9) != 0) return 6;
  if (assertNearF64(tEven.maxF64(cfEven), 100.0, 1e-9) != 0) return 7;
  if (assertNearF64(tEven.varianceF64(cfEven), 833.25, 1e-9) != 0) return 8;
  if (assertEqual(tEven.sumI64(ciEven), 5050 as i64) != 0) return 9;
  if (assertEqual(tEven.minI64(ciEven), 1 as i64) != 0) return 10;
  if (assertEqual(tEven.maxI64(ciEven), 100 as i64) != 0) return 11;

  // Odd count > 100 (105 rows: 1..105) to exercise SIMD scalar tail.
  let tOdd = Table.create();
  let cfOdd = tOdd.addF64Column(sv("v" as u8*));
  let ciOdd = tOdd.addI64Column(sv("k" as u8*));
  for (let i = 1; i <= 105; i += 1) {
    tOdd.pushF64(cfOdd, i as f64);
    tOdd.pushI64(ciOdd, (i - 50) as i64);
  }
  // sum(1..105) = 105 * 106 / 2 = 5565, mean = 53.0, var = (105^2 - 1) / 12 = 11024 / 12
  if (assertNearF64(tOdd.sumF64(cfOdd), 5565.0, 1e-9) != 0) return 12;
  if (assertNearF64(tOdd.meanF64(cfOdd), 53.0, 1e-9) != 0) return 13;
  if (assertNearF64(tOdd.varianceF64(cfOdd), 11024.0 / 12.0, 1e-9) != 0) return 14;
  if (assertEqual(tOdd.minI64(ciOdd), -49 as i64) != 0) return 15;
  if (assertEqual(tOdd.maxI64(ciOdd), 55 as i64) != 0) return 16;

  // countWhereF64 with threshold capture.
  let thresh = 50.0;
  let gt50 = tOdd.countWhereF64(cfOdd, (x: f64) => x > thresh);
  if (assertEqual(gt50, 55 as isize) != 0) return 17;

  return 0;
}

export function test_table_relational_ops(): i32 {
  arenaInit(32);
  let t = Table.create();
  let cId = t.addI64Column(sv("id" as u8*));
  let cGrp = t.addStrColumn(sv("grp" as u8*));
  let cVal = t.addF64Column(sv("val" as u8*));

  let ids = new Vector<i64>(5);
  ids.push(1 as i64);
  ids.push(2 as i64);
  ids.push(3 as i64);
  ids.push(4 as i64);
  ids.push(5 as i64);

  let grps = new Vector<String>(5);
  grps.push(sv("A" as u8*));
  grps.push(sv("B" as u8*));
  grps.push(sv("A" as u8*));
  grps.push(sv("C" as u8*));
  grps.push(sv("B" as u8*));

  let vals = new Vector<f64>(5);
  vals.push(30.0);
  vals.push(10.0);
  vals.push(50.0);
  vals.push(20.0);
  vals.push(40.0);

  for (let i: isize = 0; i < 5; i += 1) {
    t.pushI64(cId, ids.get(i));
    t.pushStr(cGrp, grps.get(i));
    t.pushF64(cVal, vals.get(i));
  }

  // filterRows
  let minVal = 25.0;
  let filtered = t.filterRows((tbl: Table, r: isize) => tbl.getF64(cVal, r) >= minVal);
  if (assertEqual(filtered.rowCount(), 3 as isize) != 0) return 1;
  if (assertEqual(filtered.getI64(0, 0), 1 as i64) != 0) return 2;
  if (assertEqual(filtered.getI64(0, 1), 3 as i64) != 0) return 3;
  if (assertEqual(filtered.getI64(0, 2), 5 as i64) != 0) return 4;

  // selectColumns (reorder: [val, id])
  let selIdx = new Vector<isize>(2);
  selIdx.push(cVal);
  selIdx.push(cId);
  let selected = t.selectColumns(selIdx.asSlice());
  if (assertEqual(selected.colCount(), 2 as isize) != 0) return 5;
  if (assertEqual(selected.rowCount(), 5 as isize) != 0) return 6;
  if (!selected.columnName(0).equals(sv("val" as u8*))) return 7;
  if (!selected.columnName(1).equals(sv("id" as u8*))) return 8;
  if (assertNearF64(selected.getF64(0, 2), 50.0, 1e-12) != 0) return 9;
  if (assertEqual(selected.getI64(1, 2), 3 as i64) != 0) return 10;

  // sortByF64 ascending & descending
  let asc = t.sortByF64(cVal, true);
  if (assertNearF64(asc.getF64(cVal, 0), 10.0, 1e-12) != 0) return 11;
  if (assertNearF64(asc.getF64(cVal, 4), 50.0, 1e-12) != 0) return 12;
  if (assertEqual(asc.getI64(cId, 0), 2 as i64) != 0) return 13;
  if (assertEqual(asc.getI64(cId, 4), 3 as i64) != 0) return 14;

  let desc = t.sortByF64(cVal, false);
  if (assertNearF64(desc.getF64(cVal, 0), 50.0, 1e-12) != 0) return 15;
  if (assertNearF64(desc.getF64(cVal, 4), 10.0, 1e-12) != 0) return 16;

  // Larger sort (> 20 rows) to exercise quicksort path.
  let big = Table.create();
  let bc = big.addF64Column(sv("n" as u8*));
  for (let i = 0; i < 30; i += 1) {
    big.pushF64(bc, ((i * 17) % 30) as f64);
  }
  let bigAsc = big.sortByF64(bc, true);
  for (let i = 0; i < 30; i += 1) {
    if (assertNearF64(bigAsc.getF64(bc, i), i as f64, 1e-12) != 0) return 17;
  }

  // groupBySumF64 with Str keys: A -> 80, B -> 50, C -> 20 (first-seen order).
  let gStr = t.groupBySumF64(cGrp, cVal);
  if (assertEqual(gStr.colCount(), 2 as isize) != 0) return 18;
  if (assertEqual(gStr.rowCount(), 3 as isize) != 0) return 19;
  if (!gStr.getStr(0, 0).equals(sv("A" as u8*))) return 20;
  if (assertNearF64(gStr.getF64(1, 0), 80.0, 1e-12) != 0) return 21;
  if (!gStr.getStr(0, 1).equals(sv("B" as u8*))) return 22;
  if (assertNearF64(gStr.getF64(1, 1), 50.0, 1e-12) != 0) return 23;
  if (!gStr.getStr(0, 2).equals(sv("C" as u8*))) return 24;
  if (assertNearF64(gStr.getF64(1, 2), 20.0, 1e-12) != 0) return 25;

  // groupBySumF64 with Int64 keys.
  let ti = Table.create();
  let tk = ti.addI64Column(sv("k" as u8*));
  let tv = ti.addF64Column(sv("v" as u8*));
  ti.pushI64(tk, 10 as i64); ti.pushF64(tv, 1.5);
  ti.pushI64(tk, 20 as i64); ti.pushF64(tv, 2.0);
  ti.pushI64(tk, 10 as i64); ti.pushF64(tv, 4.5);
  ti.pushI64(tk, 20 as i64); ti.pushF64(tv, 3.0);
  let gI64 = ti.groupBySumF64(tk, tv);
  if (assertEqual(gI64.rowCount(), 2 as isize) != 0) return 26;
  if (assertEqual(gI64.getI64(0, 0), 10 as i64) != 0) return 27;
  if (assertNearF64(gI64.getF64(1, 0), 6.0, 1e-12) != 0) return 28;
  if (assertEqual(gI64.getI64(0, 1), 20 as i64) != 0) return 29;
  if (assertNearF64(gI64.getF64(1, 1), 5.0, 1e-12) != 0) return 30;

  return 0;
}

export function test_table_inner_join_on_i64(): i32 {
  arenaInit(32);
  let left = Table.create();
  let lId = left.addI64Column(sv("id" as u8*));
  let lName = left.addStrColumn(sv("name" as u8*));
  left.pushI64(lId, 1 as i64); left.pushStr(lName, sv("alice" as u8*));
  left.pushI64(lId, 2 as i64); left.pushStr(lName, sv("bob" as u8*));
  left.pushI64(lId, 2 as i64); left.pushStr(lName, sv("bob2" as u8*));
  left.pushI64(lId, 9 as i64); left.pushStr(lName, sv("unmatched" as u8*));

  let right = Table.create();
  let rId = right.addI64Column(sv("id" as u8*));
  let rScore = right.addF64Column(sv("score" as u8*));
  right.pushI64(rId, 2 as i64); right.pushF64(rScore, 100.0);
  right.pushI64(rId, 2 as i64); right.pushF64(rScore, 200.0);
  right.pushI64(rId, 1 as i64); right.pushF64(rScore, 50.0);
  right.pushI64(rId, 7 as i64); right.pushF64(rScore, 999.0);

  let joined = left.innerJoinOnI64(right, lId, rId);
  // Output columns: [id, name, score]
  if (assertEqual(joined.colCount(), 3 as isize) != 0) return 1;
  // Matches: (1,alice,50), (2,bob,100), (2,bob,200), (2,bob2,100), (2,bob2,200) -> 5 rows
  if (assertEqual(joined.rowCount(), 5 as isize) != 0) return 2;

  if (assertEqual(joined.getI64(0, 0), 1 as i64) != 0) return 3;
  if (!joined.getStr(1, 0).equals(sv("alice" as u8*))) return 4;
  if (assertNearF64(joined.getF64(2, 0), 50.0, 1e-12) != 0) return 5;

  if (assertEqual(joined.getI64(0, 1), 2 as i64) != 0) return 6;
  if (!joined.getStr(1, 1).equals(sv("bob" as u8*))) return 7;
  if (assertNearF64(joined.getF64(2, 1), 100.0, 1e-12) != 0) return 8;

  if (assertNearF64(joined.getF64(2, 2), 200.0, 1e-12) != 0) return 9;
  if (!joined.getStr(1, 3).equals(sv("bob2" as u8*))) return 10;
  if (assertNearF64(joined.getF64(2, 3), 100.0, 1e-12) != 0) return 11;
  if (assertNearF64(joined.getF64(2, 4), 200.0, 1e-12) != 0) return 12;

  return 0;
}

export function test_table_with_heap_and_idempotent_drop(): i32 {
  arenaInit(16);
  let t = Table.withHeap();
  let ci = t.addI64Column(sv("i" as u8*));
  let cf = t.addF64Column(sv("f" as u8*));
  let cs = t.addStrColumn(sv("s" as u8*));
  let cb = t.addBoolColumn(sv("b" as u8*));

  for (let i = 0; i < 20; i += 1) {
    t.pushI64(ci, i as i64);
    t.pushF64(cf, (i as f64) * 2.0);
    t.pushStr(cs, sv("row" as u8*));
    t.pushBool(cb, (i % 2) == 0);
  }
  if (assertEqual(t.rowCount(), 20 as isize) != 0) return 1;
  if (assertEqual(t.sumI64(ci), 190 as i64) != 0) return 2;
  if (assertNearF64(t.sumF64(cf), 380.0, 1e-9) != 0) return 3;
  if (!t.getStr(cs, 5).equals(sv("row" as u8*))) return 4;
  if (assertTrue(t.getBool(cb, 4)) != 0) return 5;
  if (assertFalse(t.getBool(cb, 5)) != 0) return 6;

  // Explicit `@closes free()` releases backing storage cleanly.
  t.free();
  return 0;
}

export function test_table_column_kinds_slice_and_heap_cleanup(): i32 {
  arenaInit(16);

  // Verify `ColumnKind[]` slice inspection directly via `table.columnKinds()`.
  let schemaTable = Table.create();
  let _c0 = schemaTable.addI64Column(sv("id" as u8*));
  let _c1 = schemaTable.addF64Column(sv("score" as u8*));
  let _c2 = schemaTable.addStrColumn(sv("name" as u8*));
  let _c3 = schemaTable.addBoolColumn(sv("active" as u8*));
  let kinds: ColumnKind[] = schemaTable.columnKinds();
  if (assertEqual(kinds.len, 4 as isize) != 0) return 1;
  unsafe {
    if (kinds.data[0] != ColumnKind.Int64) return 2;
    if (kinds.data[1] != ColumnKind.Float64) return 3;
    if (kinds.data[2] != ColumnKind.Str) return 4;
    if (kinds.data[3] != ColumnKind.Bool) return 5;
  }

  // Warm up TLSF heap before checking zero arena & zero page growth.
  {
    let wt = Table.withHeap();
    let wi = wt.addI64Column(sv("i" as u8*));
    let wf = wt.addF64Column(sv("f" as u8*));
    let ws = wt.addStrColumn(sv("s" as u8*));
    let wb = wt.addBoolColumn(sv("b" as u8*));
    for (let j: i32 = 0; j < 20; j += 1) {
      wt.pushI64(wi, j as i64);
      wt.pushF64(wf, j as f64);
      wt.pushStr(ws, sv("w" as u8*));
      wt.pushBool(wb, true);
    }
    wt.free();
    let whs = HashSet<i32>.withHeap(8);
    for (let j: i32 = 0; j < 32; j += 1) whs.add(j);
    whs.free();
  }

  let beforeArena = arenaAllocatedBytes();
  let beforePages = memory.grow(0);

  let firstTableAddr: usize = 0;
  let reusedTable = false;
  let firstSetAddr: usize = 0;
  let reusedSet = false;

  for (let iter: i32 = 0; iter < 50; iter += 1) {
    let ht = Table.withHeap();
    if (iter == 0) firstTableAddr = ht as usize;
    else if ((ht as usize) == firstTableAddr) reusedTable = true;
    let hi = ht.addI64Column(sv("id" as u8*));
    let hf = ht.addF64Column(sv("val" as u8*));
    let hs = ht.addStrColumn(sv("tag" as u8*));
    let hb = ht.addBoolColumn(sv("ok" as u8*));
    let hk: ColumnKind[] = ht.columnKinds();
    unsafe {
      if (hk.len != 4 || hk.data[0] != ColumnKind.Int64 || hk.data[1] != ColumnKind.Float64) return 6;
      if (hk.data[2] != ColumnKind.Str || hk.data[3] != ColumnKind.Bool) return 7;
    }
    for (let r: i32 = 0; r < 24; r += 1) {
      ht.pushI64(hi, (r + iter) as i64);
      ht.pushF64(hf, (r as f64) * 1.5);
      ht.pushStr(hs, sv("t" as u8*));
      ht.pushBool(hb, (r & 1) == 0);
    }
    if (ht.rowCount() != 24) return 8;
    ht.free();

    let set = HashSet<i32>.withHeap(8);
    if (iter == 0) firstSetAddr = set as usize;
    else if ((set as usize) == firstSetAddr) reusedSet = true;
    for (let r: i32 = 0; r < 32; r += 1) {
      set.add(r + iter);
    }
    if (set.len() != 32) return 10;
    if (!set.contains(iter) || !set.contains(iter + 31)) return 11;
    set.free();
  }

  if (!reusedTable) return 12;
  if (!reusedSet) return 13;
  if (arenaAllocatedBytes() != beforeArena) return 14;
  if (memory.grow(0) != beforePages) return 15;
  return 0;
}

export function test_table_describe_f64(): i32 {
  arenaInit(32);

  // Empty column returns zeroed ColSummary.
  let empty = Table.create();
  let ec = empty.addF64Column(sv("x" as u8*));
  let s0: ColSummary = empty.describeF64(ec);
  if (assertEqual(s0.count, 0 as isize) != 0) return 1;
  if (assertNearF64(s0.sum, 0.0, 1e-12) != 0) return 2;
  if (assertNearF64(s0.mean, 0.0, 1e-12) != 0) return 3;
  if (assertNearF64(s0.min, 0.0, 1e-12) != 0) return 4;
  if (assertNearF64(s0.max, 0.0, 1e-12) != 0) return 5;
  if (assertNearF64(s0.stddev, 0.0, 1e-12) != 0) return 6;

  // Single row: stddev is 0.
  let one = Table.create();
  let oc = one.addF64Column(sv("v" as u8*));
  one.pushF64(oc, 42.5);
  let s1: ColSummary = one.describeF64(oc);
  if (assertEqual(s1.count, 1 as isize) != 0) return 7;
  if (assertNearF64(s1.sum, 42.5, 1e-12) != 0) return 8;
  if (assertNearF64(s1.mean, 42.5, 1e-12) != 0) return 9;
  if (assertNearF64(s1.min, 42.5, 1e-12) != 0) return 10;
  if (assertNearF64(s1.max, 42.5, 1e-12) != 0) return 11;
  if (assertNearF64(s1.stddev, 0.0, 1e-12) != 0) return 12;

  // Odd count (5 rows: 1..5): sum=15, mean=3, pop var=2, pop stddev=sqrt(2).
  let odd = Table.create();
  let oddC = odd.addF64Column(sv("v" as u8*));
  for (let i = 1; i <= 5; i += 1) {
    odd.pushF64(oddC, i as f64);
  }
  let so: ColSummary = odd.describeF64(oddC);
  if (assertEqual(so.count, 5 as isize) != 0) return 13;
  if (assertNearF64(so.sum, 15.0, 1e-12) != 0) return 14;
  if (assertNearF64(so.mean, 3.0, 1e-12) != 0) return 15;
  if (assertNearF64(so.min, 1.0, 1e-12) != 0) return 16;
  if (assertNearF64(so.max, 5.0, 1e-12) != 0) return 17;
  if (assertNearF64(so.stddev, sqrt(2.0), 1e-12) != 0) return 18;

  // Even count (100 rows: 1..100): pop var = 833.25.
  let even = Table.create();
  let evenC = even.addF64Column(sv("x" as u8*));
  for (let i = 1; i <= 100; i += 1) {
    even.pushF64(evenC, i as f64);
  }
  let se: ColSummary = even.describeF64(evenC);
  if (assertEqual(se.count, 100 as isize) != 0) return 19;
  if (assertNearF64(se.sum, 5050.0, 1e-9) != 0) return 20;
  if (assertNearF64(se.mean, 50.5, 1e-9) != 0) return 21;
  if (assertNearF64(se.min, 1.0, 1e-9) != 0) return 22;
  if (assertNearF64(se.max, 100.0, 1e-9) != 0) return 23;
  if (assertNearF64(se.stddev, sqrt(833.25), 1e-9) != 0) return 24;

  return 0;
}

export function test_table_to_csv_roundtrip(): i32 {
  arenaInit(32);

  let t = Table.create();
  let cId = t.addI64Column(sv("id" as u8*));
  let cName = t.addStrColumn(sv("name" as u8*));
  let cScore = t.addF64Column(sv("score" as u8*));
  let cActive = t.addBoolColumn(sv("active" as u8*));

  t.pushI64(cId, 1 as i64);
  t.pushStr(cName, sv("Alice, \"A.\"" as u8*));
  t.pushF64(cScore, 9.5);
  t.pushBool(cActive, true);

  t.pushI64(cId, -2 as i64);
  t.pushStr(cName, sv("Bob\nLine2" as u8*));
  t.pushF64(cScore, -3.14159265);
  t.pushBool(cActive, false);

  t.pushI64(cId, 3 as i64);
  t.pushStr(cName, sv("" as u8*));
  t.pushF64(cScore, 0.0);
  t.pushBool(cActive, true);

  t.pushI64(cId, 4 as i64);
  t.pushStr(cName, sv("Plain" as u8*));
  t.pushF64(cScore, 42.0);
  t.pushBool(cActive, false);

  let csvBuf = t.toCsv();
  let expected = sv("id,name,score,active\n1,\"Alice, \"\"A.\"\"\",9.5,true\n-2,\"Bob\nLine2\",-3.14159265,false\n3,,0,true\n4,Plain,42,false\n" as u8*);
  if (!csvBuf.view().equals(expected)) return 1;

  let roundTripped = Table.fromCsv(csvBuf.view(), t.columnKinds(), true) catch (e) {
    let _e = e;
    return 2;
  };
  if (assertEqual(roundTripped.colCount(), 4 as isize) != 0) return 3;
  if (assertEqual(roundTripped.rowCount(), 4 as isize) != 0) return 4;
  if (!roundTripped.columnName(0).equals(sv("id" as u8*))) return 5;
  if (!roundTripped.columnName(1).equals(sv("name" as u8*))) return 6;
  if (!roundTripped.columnName(2).equals(sv("score" as u8*))) return 7;
  if (!roundTripped.columnName(3).equals(sv("active" as u8*))) return 8;

  if (assertEqual(roundTripped.getI64(0, 0), 1 as i64) != 0) return 9;
  if (!roundTripped.getStr(1, 0).equals(sv("Alice, \"A.\"" as u8*))) return 10;
  if (assertNearF64(roundTripped.getF64(2, 0), 9.5, 1e-12) != 0) return 11;
  if (assertTrue(roundTripped.getBool(3, 0)) != 0) return 12;

  if (assertEqual(roundTripped.getI64(0, 1), -2 as i64) != 0) return 13;
  if (!roundTripped.getStr(1, 1).equals(sv("Bob\nLine2" as u8*))) return 14;
  if (assertNearF64(roundTripped.getF64(2, 1), -3.14159265, 1e-11) != 0) return 15;
  if (assertFalse(roundTripped.getBool(3, 1)) != 0) return 16;

  if (assertEqual(roundTripped.getI64(0, 2), 3 as i64) != 0) return 17;
  if (!roundTripped.getStr(1, 2).equals(sv("" as u8*))) return 18;
  if (assertNearF64(roundTripped.getF64(2, 2), 0.0, 1e-12) != 0) return 19;
  if (assertTrue(roundTripped.getBool(3, 2)) != 0) return 20;

  if (assertEqual(roundTripped.getI64(0, 3), 4 as i64) != 0) return 21;
  if (!roundTripped.getStr(1, 3).equals(sv("Plain" as u8*))) return 22;
  if (assertNearF64(roundTripped.getF64(2, 3), 42.0, 1e-12) != 0) return 23;
  if (assertFalse(roundTripped.getBool(3, 3)) != 0) return 24;

  // Empty schema produces empty output; schema-only table emits header and round-trips with 0 rows.
  let noCols = Table.create();
  if (assertEqual(noCols.toCsv().len(), 0 as isize) != 0) return 25;

  let headerOnly = Table.create();
  let _hc0 = headerOnly.addI64Column(sv("a" as u8*));
  let _hc1 = headerOnly.addStrColumn(sv("b,c" as u8*));
  let hCsv = headerOnly.toCsv();
  if (!hCsv.view().equals(sv("a,\"b,c\"\n" as u8*))) return 26;
  let hBack = Table.fromCsv(hCsv.view(), headerOnly.columnKinds(), true) catch (e) {
    let _e = e;
    return 27;
  };
  if (assertEqual(hBack.colCount(), 2 as isize) != 0) return 28;
  if (assertEqual(hBack.rowCount(), 0 as isize) != 0) return 29;
  if (!hBack.columnName(1).equals(sv("b,c" as u8*))) return 30;

  return 0;
}

export function test_table_sort_by_i64(): i32 {
  arenaInit(32);

  let t = Table.create();
  let cKey = t.addI64Column(sv("k" as u8*));
  let cTag = t.addStrColumn(sv("tag" as u8*));
  let cVal = t.addF64Column(sv("val" as u8*));

  t.pushI64(cKey, 30 as i64); t.pushStr(cTag, sv("c" as u8*)); t.pushF64(cVal, 3.0);
  t.pushI64(cKey, -5 as i64); t.pushStr(cTag, sv("neg" as u8*)); t.pushF64(cVal, -0.5);
  t.pushI64(cKey, 10 as i64); t.pushStr(cTag, sv("a" as u8*)); t.pushF64(cVal, 1.0);
  t.pushI64(cKey, 20 as i64); t.pushStr(cTag, sv("b" as u8*)); t.pushF64(cVal, 2.0);
  t.pushI64(cKey, 0 as i64);  t.pushStr(cTag, sv("z" as u8*)); t.pushF64(cVal, 0.0);

  let asc = t.sortByI64(cKey, true);
  if (assertEqual(asc.rowCount(), 5 as isize) != 0) return 1;
  if (assertEqual(asc.getI64(cKey, 0), -5 as i64) != 0) return 2;
  if (!asc.getStr(cTag, 0).equals(sv("neg" as u8*))) return 3;
  if (assertNearF64(asc.getF64(cVal, 0), -0.5, 1e-12) != 0) return 4;
  if (assertEqual(asc.getI64(cKey, 1), 0 as i64) != 0) return 5;
  if (assertEqual(asc.getI64(cKey, 2), 10 as i64) != 0) return 6;
  if (assertEqual(asc.getI64(cKey, 3), 20 as i64) != 0) return 7;
  if (assertEqual(asc.getI64(cKey, 4), 30 as i64) != 0) return 8;
  if (!asc.getStr(cTag, 4).equals(sv("c" as u8*))) return 9;

  let desc = t.sortByI64(cKey, false);
  if (assertEqual(desc.getI64(cKey, 0), 30 as i64) != 0) return 10;
  if (assertEqual(desc.getI64(cKey, 1), 20 as i64) != 0) return 11;
  if (assertEqual(desc.getI64(cKey, 2), 10 as i64) != 0) return 12;
  if (assertEqual(desc.getI64(cKey, 3), 0 as i64) != 0) return 13;
  if (assertEqual(desc.getI64(cKey, 4), -5 as i64) != 0) return 14;
  if (!desc.getStr(cTag, 4).equals(sv("neg" as u8*))) return 15;

  // Larger sort (> 20 rows) exercises quicksort path.
  let big = Table.create();
  let bc = big.addI64Column(sv("n" as u8*));
  for (let i = 0; i < 30; i += 1) {
    big.pushI64(bc, ((i * 17) % 30) as i64);
  }
  let bigAsc = big.sortByI64(bc, true);
  let bigDesc = big.sortByI64(bc, false);
  for (let i = 0; i < 30; i += 1) {
    if (assertEqual(bigAsc.getI64(bc, i), i as i64) != 0) return 16;
    if (assertEqual(bigDesc.getI64(bc, i), (29 - i) as i64) != 0) return 17;
  }

  return 0;
}

export function test_table_group_by_agg_f64(): i32 {
  arenaInit(32);

  // Str keys: A -> [10, 30, 50] (count=3, sum=90, mean=30, min=10, max=50),
  //           B -> [40, 20] (count=2, sum=60, mean=30, min=20, max=40),
  //           C -> [-5] (count=1, sum=-5, mean=-5, min=-5, max=-5).
  let ts = Table.create();
  let sKey = ts.addStrColumn(sv("grp" as u8*));
  let sVal = ts.addF64Column(sv("val" as u8*));
  ts.pushStr(sKey, sv("A" as u8*)); ts.pushF64(sVal, 10.0);
  ts.pushStr(sKey, sv("B" as u8*)); ts.pushF64(sVal, 40.0);
  ts.pushStr(sKey, sv("A" as u8*)); ts.pushF64(sVal, 30.0);
  ts.pushStr(sKey, sv("C" as u8*)); ts.pushF64(sVal, -5.0);
  ts.pushStr(sKey, sv("B" as u8*)); ts.pushF64(sVal, 20.0);
  ts.pushStr(sKey, sv("A" as u8*)); ts.pushF64(sVal, 50.0);

  let gs = ts.groupByAggF64(sKey, sVal);
  if (assertEqual(gs.colCount(), 6 as isize) != 0) return 1;
  if (assertEqual(gs.rowCount(), 3 as isize) != 0) return 2;
  if (!gs.columnName(0).equals(sv("key" as u8*))) return 3;
  if (!gs.columnName(1).equals(sv("count" as u8*))) return 4;
  if (!gs.columnName(2).equals(sv("sum" as u8*))) return 5;
  if (!gs.columnName(3).equals(sv("mean" as u8*))) return 6;
  if (!gs.columnName(4).equals(sv("min" as u8*))) return 7;
  if (!gs.columnName(5).equals(sv("max" as u8*))) return 8;
  if (gs.columnKind(0) != ColumnKind.Str) return 9;
  if (gs.columnKind(1) != ColumnKind.Int64) return 10;

  if (!gs.getStr(0, 0).equals(sv("A" as u8*))) return 11;
  if (assertEqual(gs.getI64(1, 0), 3 as i64) != 0) return 12;
  if (assertNearF64(gs.getF64(2, 0), 90.0, 1e-12) != 0) return 13;
  if (assertNearF64(gs.getF64(3, 0), 30.0, 1e-12) != 0) return 14;
  if (assertNearF64(gs.getF64(4, 0), 10.0, 1e-12) != 0) return 15;
  if (assertNearF64(gs.getF64(5, 0), 50.0, 1e-12) != 0) return 16;

  if (!gs.getStr(0, 1).equals(sv("B" as u8*))) return 17;
  if (assertEqual(gs.getI64(1, 1), 2 as i64) != 0) return 18;
  if (assertNearF64(gs.getF64(2, 1), 60.0, 1e-12) != 0) return 19;
  if (assertNearF64(gs.getF64(3, 1), 30.0, 1e-12) != 0) return 20;
  if (assertNearF64(gs.getF64(4, 1), 20.0, 1e-12) != 0) return 21;
  if (assertNearF64(gs.getF64(5, 1), 40.0, 1e-12) != 0) return 22;

  if (!gs.getStr(0, 2).equals(sv("C" as u8*))) return 23;
  if (assertEqual(gs.getI64(1, 2), 1 as i64) != 0) return 24;
  if (assertNearF64(gs.getF64(2, 2), -5.0, 1e-12) != 0) return 25;
  if (assertNearF64(gs.getF64(3, 2), -5.0, 1e-12) != 0) return 26;
  if (assertNearF64(gs.getF64(4, 2), -5.0, 1e-12) != 0) return 27;
  if (assertNearF64(gs.getF64(5, 2), -5.0, 1e-12) != 0) return 28;

  // Int64 keys: 10 -> [2.0, 6.0, 4.0], 20 -> [10.0, -2.0].
  let ti = Table.create();
  let iKey = ti.addI64Column(sv("k" as u8*));
  let iVal = ti.addF64Column(sv("v" as u8*));
  ti.pushI64(iKey, 10 as i64); ti.pushF64(iVal, 2.0);
  ti.pushI64(iKey, 20 as i64); ti.pushF64(iVal, 10.0);
  ti.pushI64(iKey, 10 as i64); ti.pushF64(iVal, 6.0);
  ti.pushI64(iKey, 10 as i64); ti.pushF64(iVal, 4.0);
  ti.pushI64(iKey, 20 as i64); ti.pushF64(iVal, -2.0);

  let gi = ti.groupByAggF64(iKey, iVal);
  if (assertEqual(gi.colCount(), 6 as isize) != 0) return 29;
  if (assertEqual(gi.rowCount(), 2 as isize) != 0) return 30;
  if (gi.columnKind(0) != ColumnKind.Int64) return 31;
  if (gi.columnKind(1) != ColumnKind.Int64) return 32;

  if (assertEqual(gi.getI64(0, 0), 10 as i64) != 0) return 33;
  if (assertEqual(gi.getI64(1, 0), 3 as i64) != 0) return 34;
  if (assertNearF64(gi.getF64(2, 0), 12.0, 1e-12) != 0) return 35;
  if (assertNearF64(gi.getF64(3, 0), 4.0, 1e-12) != 0) return 36;
  if (assertNearF64(gi.getF64(4, 0), 2.0, 1e-12) != 0) return 37;
  if (assertNearF64(gi.getF64(5, 0), 6.0, 1e-12) != 0) return 38;

  if (assertEqual(gi.getI64(0, 1), 20 as i64) != 0) return 39;
  if (assertEqual(gi.getI64(1, 1), 2 as i64) != 0) return 40;
  if (assertNearF64(gi.getF64(2, 1), 8.0, 1e-12) != 0) return 41;
  if (assertNearF64(gi.getF64(3, 1), 4.0, 1e-12) != 0) return 42;
  if (assertNearF64(gi.getF64(4, 1), -2.0, 1e-12) != 0) return 43;
  if (assertNearF64(gi.getF64(5, 1), 10.0, 1e-12) != 0) return 44;

  return 0;
}

export function test_table_left_join_on_i64(): i32 {
  arenaInit(32);

  let left = Table.create();
  let lId = left.addI64Column(sv("id" as u8*));
  let lName = left.addStrColumn(sv("name" as u8*));
  left.pushI64(lId, 1 as i64); left.pushStr(lName, sv("alice" as u8*));
  left.pushI64(lId, 2 as i64); left.pushStr(lName, sv("bob" as u8*));
  left.pushI64(lId, 9 as i64); left.pushStr(lName, sv("ghost" as u8*));

  let right = Table.create();
  let rId = right.addI64Column(sv("id" as u8*));
  let rCode = right.addI64Column(sv("code" as u8*));
  let rScore = right.addF64Column(sv("score" as u8*));
  let rNote = right.addStrColumn(sv("note" as u8*));
  let rOk = right.addBoolColumn(sv("ok" as u8*));
  right.pushI64(rId, 2 as i64); right.pushI64(rCode, 201 as i64); right.pushF64(rScore, 100.0); right.pushStr(rNote, sv("first" as u8*)); right.pushBool(rOk, true);
  right.pushI64(rId, 2 as i64); right.pushI64(rCode, 202 as i64); right.pushF64(rScore, 200.0); right.pushStr(rNote, sv("second" as u8*)); right.pushBool(rOk, false);
  right.pushI64(rId, 1 as i64); right.pushI64(rCode, 101 as i64); right.pushF64(rScore, 50.0);  right.pushStr(rNote, sv("solo" as u8*));   right.pushBool(rOk, true);
  right.pushI64(rId, 7 as i64); right.pushI64(rCode, 701 as i64); right.pushF64(rScore, 999.0); right.pushStr(rNote, sv("skip" as u8*));   right.pushBool(rOk, true);

  let joined = left.leftJoinOnI64(right, lId, rId);
  // Output columns: [id, name, code, score, note, ok, _matched]
  if (assertEqual(joined.colCount(), 7 as isize) != 0) return 1;
  if (!joined.columnName(6).equals(sv("_matched" as u8*))) return 2;
  if (joined.columnKind(6) != ColumnKind.Bool) return 3;
  // Rows: (1,alice,101,50,solo,true,true), (2,bob,201,100,first,true,true),
  //       (2,bob,202,200,second,false,true), (9,ghost,0,0,"",false,false)
  if (assertEqual(joined.rowCount(), 4 as isize) != 0) return 4;

  // Row 0: alice matched
  if (assertEqual(joined.getI64(0, 0), 1 as i64) != 0) return 5;
  if (!joined.getStr(1, 0).equals(sv("alice" as u8*))) return 6;
  if (assertEqual(joined.getI64(2, 0), 101 as i64) != 0) return 7;
  if (assertNearF64(joined.getF64(3, 0), 50.0, 1e-12) != 0) return 8;
  if (!joined.getStr(4, 0).equals(sv("solo" as u8*))) return 9;
  if (assertTrue(joined.getBool(5, 0)) != 0) return 10;
  if (assertTrue(joined.getBool(6, 0)) != 0) return 11;

  // Row 1 & 2: bob matched twice in right-table order
  if (assertEqual(joined.getI64(2, 1), 201 as i64) != 0) return 12;
  if (assertTrue(joined.getBool(6, 1)) != 0) return 13;
  if (assertEqual(joined.getI64(2, 2), 202 as i64) != 0) return 14;
  if (assertFalse(joined.getBool(5, 2)) != 0) return 15;
  if (assertTrue(joined.getBool(6, 2)) != 0) return 16;

  // Row 3: ghost unmatched -> sentinel cells + _matched == false
  if (assertEqual(joined.getI64(0, 3), 9 as i64) != 0) return 17;
  if (!joined.getStr(1, 3).equals(sv("ghost" as u8*))) return 18;
  if (assertEqual(joined.getI64(2, 3), 0 as i64) != 0) return 19;
  if (assertNearF64(joined.getF64(3, 3), 0.0, 1e-12) != 0) return 20;
  if (!joined.getStr(4, 3).equals(sv("" as u8*))) return 21;
  if (assertFalse(joined.getBool(5, 3)) != 0) return 22;
  if (assertFalse(joined.getBool(6, 3)) != 0) return 23;

  // Right table empty: all left rows still emitted with sentinels and _matched == false.
  let emptyRight = Table.create();
  let erId = emptyRight.addI64Column(sv("id" as u8*));
  let _erV = emptyRight.addF64Column(sv("v" as u8*));
  let ljEmpty = left.leftJoinOnI64(emptyRight, lId, erId);
  if (assertEqual(ljEmpty.rowCount(), 3 as isize) != 0) return 24;
  if (assertFalse(ljEmpty.getBool(3, 0)) != 0) return 25;
  if (assertFalse(ljEmpty.getBool(3, 1)) != 0) return 26;
  if (assertFalse(ljEmpty.getBool(3, 2)) != 0) return 27;

  return 0;
}

export function test_table_full_outer_join_on_i64(): i32 {
  arenaInit(32);

  let left = Table.create();
  let lId = left.addI64Column(sv("id" as u8*));
  let lName = left.addStrColumn(sv("name" as u8*));
  left.pushI64(lId, 1 as i64); left.pushStr(lName, sv("alice" as u8*));
  left.pushI64(lId, 2 as i64); left.pushStr(lName, sv("bob" as u8*));
  left.pushI64(lId, 2 as i64); left.pushStr(lName, sv("bob2" as u8*));
  left.pushI64(lId, 9 as i64); left.pushStr(lName, sv("left_only" as u8*));
  left.pushNull(lId);          left.pushStr(lName, sv("null_left" as u8*));

  let right = Table.create();
  let rId = right.addI64Column(sv("id" as u8*));
  let rScore = right.addF64Column(sv("score" as u8*));
  let rTag = right.addStrColumn(sv("tag" as u8*));
  right.pushI64(rId, 7 as i64); right.pushF64(rScore, 70.0);  right.pushStr(rTag, sv("r7" as u8*));
  right.pushI64(rId, 2 as i64); right.pushF64(rScore, 100.0); right.pushStr(rTag, sv("r2a" as u8*));
  right.pushI64(rId, 2 as i64); right.pushF64(rScore, 200.0); right.pushNull(rTag);
  right.pushI64(rId, 1 as i64); right.pushF64(rScore, 50.0);  right.pushStr(rTag, sv("r1" as u8*));
  right.pushNull(rId);          right.pushF64(rScore, 80.0);  right.pushStr(rTag, sv("null_right" as u8*));
  right.pushI64(rId, 8 as i64); right.pushF64(rScore, 85.0);  right.pushStr(rTag, sv("r8" as u8*));

  let joined = left.fullOuterJoinOnI64(right, lId, rId);
  // Output columns: [id, name, score, tag]
  if (assertEqual(joined.colCount(), 4 as isize) != 0) return 1;
  // Expected rows (10 total):
  // 0: (1, alice, 50, r1)
  // 1: (2, bob, 100, r2a)
  // 2: (2, bob, 200, NULL)
  // 3: (2, bob2, 100, r2a)
  // 4: (2, bob2, 200, NULL)
  // 5: (9, left_only, NULL, NULL)
  // 6: (NULL, null_left, NULL, NULL)
  // 7: (NULL, NULL, 70, r7)
  // 8: (NULL, NULL, 80, null_right)
  // 9: (NULL, NULL, 85, r8)
  if (assertEqual(joined.rowCount(), 10 as isize) != 0) return 2;

  // Row 0: matched key 1
  if (assertFalse(joined.isNull(0, 0)) != 0) return 3;
  if (assertEqual(joined.getI64(0, 0), 1 as i64) != 0) return 4;
  if (!joined.getStr(1, 0).equals(sv("alice" as u8*))) return 5;
  if (assertNearF64(joined.getF64(2, 0), 50.0, 1e-12) != 0) return 6;
  if (!joined.getStr(3, 0).equals(sv("r1" as u8*))) return 7;

  // Rows 1..4: duplicate key 2 cartesian product, preserving null in tag
  if (assertEqual(joined.getI64(0, 1), 2 as i64) != 0) return 8;
  if (!joined.getStr(1, 1).equals(sv("bob" as u8*))) return 9;
  if (assertNearF64(joined.getF64(2, 1), 100.0, 1e-12) != 0) return 10;
  if (assertFalse(joined.isNull(3, 1)) != 0) return 11;
  if (assertNearF64(joined.getF64(2, 2), 200.0, 1e-12) != 0) return 12;
  if (assertTrue(joined.isNull(3, 2)) != 0) return 13;
  if (!joined.getStr(1, 3).equals(sv("bob2" as u8*))) return 14;
  if (assertNearF64(joined.getF64(2, 3), 100.0, 1e-12) != 0) return 15;
  if (assertNearF64(joined.getF64(2, 4), 200.0, 1e-12) != 0) return 16;
  if (assertTrue(joined.isNull(3, 4)) != 0) return 17;

  // Row 5: unmatched left row (9, left_only)
  if (assertEqual(joined.getI64(0, 5), 9 as i64) != 0) return 18;
  if (!joined.getStr(1, 5).equals(sv("left_only" as u8*))) return 19;
  if (assertTrue(joined.isNull(2, 5)) != 0) return 20;
  if (assertTrue(joined.isNull(3, 5)) != 0) return 21;

  // Row 6: null left key does not match null right key
  if (assertTrue(joined.isNull(0, 6)) != 0) return 22;
  if (!joined.getStr(1, 6).equals(sv("null_left" as u8*))) return 23;
  if (assertTrue(joined.isNull(2, 6)) != 0) return 24;
  if (assertTrue(joined.isNull(3, 6)) != 0) return 25;

  // Rows 7..9: unmatched right rows in original right-table order (r7, null_right, r8)
  if (assertTrue(joined.isNull(0, 7)) != 0) return 26;
  if (assertTrue(joined.isNull(1, 7)) != 0) return 27;
  if (assertNearF64(joined.getF64(2, 7), 70.0, 1e-12) != 0) return 28;
  if (!joined.getStr(3, 7).equals(sv("r7" as u8*))) return 29;

  if (assertTrue(joined.isNull(0, 8)) != 0) return 30;
  if (assertTrue(joined.isNull(1, 8)) != 0) return 31;
  if (assertNearF64(joined.getF64(2, 8), 80.0, 1e-12) != 0) return 32;
  if (!joined.getStr(3, 8).equals(sv("null_right" as u8*))) return 33;

  if (assertTrue(joined.isNull(0, 9)) != 0) return 34;
  if (assertTrue(joined.isNull(1, 9)) != 0) return 35;
  if (assertNearF64(joined.getF64(2, 9), 85.0, 1e-12) != 0) return 36;
  if (!joined.getStr(3, 9).equals(sv("r8" as u8*))) return 37;

  // Empty left table emits all right rows with left cols null.
  let emptyLeft = Table.create();
  let elId = emptyLeft.addI64Column(sv("id" as u8*));
  let _elName = emptyLeft.addStrColumn(sv("name" as u8*));
  let fjEmptyL = emptyLeft.fullOuterJoinOnI64(right, elId, rId);
  if (assertEqual(fjEmptyL.rowCount(), right.rowCount()) != 0) return 38;
  if (assertTrue(fjEmptyL.isNull(0, 0)) != 0) return 39;
  if (assertTrue(fjEmptyL.isNull(1, 0)) != 0) return 40;
  if (!fjEmptyL.getStr(3, 0).equals(sv("r7" as u8*))) return 41;

  // Empty right table emits all left rows with right cols null.
  let emptyRight = Table.create();
  let erId = emptyRight.addI64Column(sv("id" as u8*));
  let _erScore = emptyRight.addF64Column(sv("score" as u8*));
  let fjEmptyR = left.fullOuterJoinOnI64(emptyRight, lId, erId);
  if (assertEqual(fjEmptyR.rowCount(), left.rowCount()) != 0) return 42;
  if (assertTrue(fjEmptyR.isNull(2, 0)) != 0) return 43;
  if (assertEqual(fjEmptyR.getI64(0, 0), 1 as i64) != 0) return 44;

  return 0;
}

export function test_table_rolling_mean_f64(): i32 {
  arenaInit(32);

  // Input: [10, 20, null, 30, null, null, null, 40]
  // Window = 3:
  // row 0: null (incomplete)
  // row 1: null (incomplete)
  // row 2: mean([10, 20, null]) = 15
  // row 3: mean([20, null, 30]) = 25
  // row 4: mean([null, 30, null]) = 30
  // row 5: mean([30, null, null]) = 30
  // row 6: mean([null, null, null]) = null
  // row 7: mean([null, null, 40]) = 40
  let t = Table.create();
  let c = t.addF64Column(sv("v" as u8*));
  t.pushF64(c, 10.0);
  t.pushF64(c, 20.0);
  t.pushNull(c);
  t.pushF64(c, 30.0);
  t.pushNull(c);
  t.pushNull(c);
  t.pushNull(c);
  t.pushF64(c, 40.0);

  let rm = t.rollingMeanF64(c, 3);
  if (assertEqual(rm.colCount(), 1 as isize) != 0) return 1;
  if (!rm.columnName(0).equals(sv("rolling_mean" as u8*))) return 2;
  if (rm.columnKind(0) != ColumnKind.Float64) return 3;
  if (assertEqual(rm.rowCount(), 8 as isize) != 0) return 4;

  if (assertTrue(rm.isNull(0, 0)) != 0) return 5;
  if (assertTrue(rm.isNull(0, 1)) != 0) return 6;
  if (assertFalse(rm.isNull(0, 2)) != 0) return 7;
  if (assertNearF64(rm.getF64(0, 2), 15.0, 1e-12) != 0) return 8;
  if (assertNearF64(rm.getF64(0, 3), 25.0, 1e-12) != 0) return 9;
  if (assertNearF64(rm.getF64(0, 4), 30.0, 1e-12) != 0) return 10;
  if (assertNearF64(rm.getF64(0, 5), 30.0, 1e-12) != 0) return 11;
  if (assertTrue(rm.isNull(0, 6)) != 0) return 12;
  if (assertFalse(rm.isNull(0, 7)) != 0) return 13;
  if (assertNearF64(rm.getF64(0, 7), 40.0, 1e-12) != 0) return 14;

  // Window = 1 preserves values and nulls.
  let rm1 = t.rollingMeanF64(c, 1);
  if (assertNearF64(rm1.getF64(0, 0), 10.0, 1e-12) != 0) return 15;
  if (assertTrue(rm1.isNull(0, 2)) != 0) return 16;

  // Window > rows produces all nulls.
  let rmBig = t.rollingMeanF64(c, 20);
  if (assertEqual(rmBig.rowCount(), 8 as isize) != 0) return 17;
  if (assertTrue(rmBig.isNull(0, 7)) != 0) return 18;

  return 0;
}

export function test_table_lag_lead_rank_f64(): i32 {
  arenaInit(32);

  // Input: [20, null, 10, 20, 30]
  let t = Table.create();
  let c = t.addF64Column(sv("x" as u8*));
  t.pushF64(c, 20.0);
  t.pushNull(c);
  t.pushF64(c, 10.0);
  t.pushF64(c, 20.0);
  t.pushF64(c, 30.0);

  // lagF64(c, 2, -1.0): [-1, -1, 20, null, 10]
  let lag = t.lagF64(c, 2, -1.0);
  if (assertEqual(lag.colCount(), 1 as isize) != 0) return 1;
  if (!lag.columnName(0).equals(sv("lag" as u8*))) return 2;
  if (assertEqual(lag.rowCount(), 5 as isize) != 0) return 3;
  if (assertNearF64(lag.getF64(0, 0), -1.0, 1e-12) != 0) return 4;
  if (assertNearF64(lag.getF64(0, 1), -1.0, 1e-12) != 0) return 5;
  if (assertNearF64(lag.getF64(0, 2), 20.0, 1e-12) != 0) return 6;
  if (assertTrue(lag.isNull(0, 3)) != 0) return 7;
  if (assertNearF64(lag.getF64(0, 4), 10.0, 1e-12) != 0) return 8;

  // leadF64(c, 1, 99.0): [null, 10, 20, 30, 99]
  let lead = t.leadF64(c, 1, 99.0);
  if (assertEqual(lead.colCount(), 1 as isize) != 0) return 9;
  if (!lead.columnName(0).equals(sv("lead" as u8*))) return 10;
  if (assertEqual(lead.rowCount(), 5 as isize) != 0) return 11;
  if (assertTrue(lead.isNull(0, 0)) != 0) return 12;
  if (assertNearF64(lead.getF64(0, 1), 10.0, 1e-12) != 0) return 13;
  if (assertNearF64(lead.getF64(0, 2), 20.0, 1e-12) != 0) return 14;
  if (assertNearF64(lead.getF64(0, 3), 30.0, 1e-12) != 0) return 15;
  if (assertNearF64(lead.getF64(0, 4), 99.0, 1e-12) != 0) return 16;

  // lagF64 offset 0 preserves exact values & nulls.
  let lag0 = t.lagF64(c, 0, -9.0);
  if (assertNearF64(lag0.getF64(0, 0), 20.0, 1e-12) != 0) return 17;
  if (assertTrue(lag0.isNull(0, 1)) != 0) return 18;

  // leadF64 offset >= rows fills everything.
  let leadAll = t.leadF64(c, 10, 77.0);
  if (assertNearF64(leadAll.getF64(0, 0), 77.0, 1e-12) != 0) return 19;
  if (assertFalse(leadAll.isNull(0, 1)) != 0) return 20;

  // rankF64 ascending on [20, null, 10, 20, 30] -> [2, null, 1, 2, 4]
  let rAsc = t.rankF64(c, true);
  if (assertEqual(rAsc.colCount(), 1 as isize) != 0) return 21;
  if (!rAsc.columnName(0).equals(sv("rank" as u8*))) return 22;
  if (rAsc.columnKind(0) != ColumnKind.Int64) return 23;
  if (assertEqual(rAsc.rowCount(), 5 as isize) != 0) return 24;
  if (assertEqual(rAsc.getI64(0, 0), 2 as i64) != 0) return 25;
  if (assertTrue(rAsc.isNull(0, 1)) != 0) return 26;
  if (assertEqual(rAsc.getI64(0, 2), 1 as i64) != 0) return 27;
  if (assertEqual(rAsc.getI64(0, 3), 2 as i64) != 0) return 28;
  if (assertEqual(rAsc.getI64(0, 4), 4 as i64) != 0) return 29;

  // rankF64 descending on [20, null, 10, 20, 30] -> [2, null, 4, 2, 1]
  let rDesc = t.rankF64(c, false);
  if (assertEqual(rDesc.getI64(0, 0), 2 as i64) != 0) return 30;
  if (assertTrue(rDesc.isNull(0, 1)) != 0) return 31;
  if (assertEqual(rDesc.getI64(0, 2), 4 as i64) != 0) return 32;
  if (assertEqual(rDesc.getI64(0, 3), 2 as i64) != 0) return 33;
  if (assertEqual(rDesc.getI64(0, 4), 1 as i64) != 0) return 34;

  // Pure competition ranking without nulls: [10, 20, 20, 30] -> [1, 2, 2, 4]
  let t2 = Table.create();
  let c2 = t2.addF64Column(sv("s" as u8*));
  t2.pushF64(c2, 10.0);
  t2.pushF64(c2, 20.0);
  t2.pushF64(c2, 20.0);
  t2.pushF64(c2, 30.0);
  let r2 = t2.rankF64(c2, true);
  if (assertEqual(r2.getI64(0, 0), 1 as i64) != 0) return 35;
  if (assertEqual(r2.getI64(0, 1), 2 as i64) != 0) return 36;
  if (assertEqual(r2.getI64(0, 2), 2 as i64) != 0) return 37;
  if (assertEqual(r2.getI64(0, 3), 4 as i64) != 0) return 38;

  return 0;
}

export function test_table_to_ndjson(): i32 {
  arenaInit(32);

  let t = Table.create();
  let cId = t.addI64Column(sv("id" as u8*));
  let cName = t.addStrColumn(sv("name" as u8*));
  let cVal = t.addF64Column(sv("val" as u8*));
  let cOk = t.addBoolColumn(sv("ok" as u8*));

  let nan = 0.0 / 0.0;
  let inf = 1.0 / 0.0;

  // Control char + standard JSON escapes in row 0.
  let escBuf = new StringBuffer(32);
  escBuf.appendCString("a\"b\\c" as u8*);
  escBuf.appendByte(8);  // \b
  escBuf.appendByte(12); // \f
  escBuf.appendByte(10); // \n
  escBuf.appendByte(13); // \r
  escBuf.appendByte(9);  // \t
  escBuf.appendByte(7);  // \u0007

  t.pushI64(cId, 1 as i64); t.pushStr(cName, escBuf.view()); t.pushF64(cVal, 2.5);   t.pushBool(cOk, true);
  t.pushNull(cId);          t.pushNull(cName);              t.pushF64(cVal, nan);   t.pushBool(cOk, false);
  t.pushI64(cId, 3 as i64); t.pushStr(cName, sv("ok" as u8*)); t.pushF64(cVal, inf); t.pushNull(cOk);
  t.pushI64(cId, 4 as i64); t.pushStr(cName, sv("neg" as u8*)); t.pushF64(cVal, -inf); t.pushBool(cOk, false);

  let nd = t.toNdJson();
  if (nd.len == 0) return 1;

  // Split by '\n' and verify each line parses with `parseJson`.
  let lineCount: isize = 0;
  let start: isize = 0;
  let i: isize = 0;
  while (i <= nd.len) {
    unsafe {
      if (i == nd.len || nd.data[i] == 10u8) {
        let line = nd.slice(start, i);
        if (line.len == 0) return 2;
        let parsed = parseJson(line) catch (e) {
          let _e = e;
          return 3;
        };
        switch (parsed) {
          JsonValue.Object(obj) => {
            if (lineCount == 0) {
              if (!obj.contains(sv("id" as u8*))) return 4;
              switch (obj.getOr(sv("name" as u8*), JsonValue.Null)) {
                JsonValue.Str(s) => {
                  if (!s.equals(escBuf.view())) return 5;
                }
                _ => return 6;
              }
              switch (obj.getOr(sv("val" as u8*), JsonValue.Null)) {
                JsonValue.Number(v) => {
                  if (assertNearF64(v, 2.5, 1e-12) != 0) return 7;
                }
                _ => return 8;
              }
              switch (obj.getOr(sv("ok" as u8*), JsonValue.Null)) {
                JsonValue.Bool(b) => {
                  if (!b) return 9;
                }
                _ => return 10;
              }
            } else if (lineCount == 1) {
              switch (obj.getOr(sv("id" as u8*), JsonValue.Bool(true))) {
                JsonValue.Null => {}
                _ => return 11;
              }
              switch (obj.getOr(sv("name" as u8*), JsonValue.Bool(true))) {
                JsonValue.Null => {}
                _ => return 12;
              }
              switch (obj.getOr(sv("val" as u8*), JsonValue.Bool(true))) {
                JsonValue.Null => {}
                _ => return 13;
              }
            } else if (lineCount == 2) {
              switch (obj.getOr(sv("val" as u8*), JsonValue.Bool(true))) {
                JsonValue.Null => {}
                _ => return 14;
              }
              switch (obj.getOr(sv("ok" as u8*), JsonValue.Bool(true))) {
                JsonValue.Null => {}
                _ => return 15;
              }
            } else if (lineCount == 3) {
              switch (obj.getOr(sv("val" as u8*), JsonValue.Bool(true))) {
                JsonValue.Null => {}
                _ => return 16;
              }
            }
          }
          _ => return 17;
        }
        lineCount += 1;
        start = i + 1;
      }
    }
    i += 1;
  }
  if (assertEqual(lineCount, 4 as isize) != 0) return 18;

  // Verify exact escape sequence encoding for row 0 contains `\u0007`.
  let expectedLine0 = sv("{\"id\":1,\"name\":\"a\\\"b\\\\c\\b\\f\\n\\r\\t\\u0007\",\"val\":2.5,\"ok\":true}" as u8*);
  let nlPos: isize = 0;
  unsafe { while (nlPos < nd.len && nd.data[nlPos] != 10u8) nlPos += 1; }
  if (!nd.slice(0, nlPos).equals(expectedLine0)) return 19;

  // Empty table emits empty string view.
  let empty = Table.create();
  if (assertEqual(empty.toNdJson().len, 0 as isize) != 0) return 20;

  return 0;
}
