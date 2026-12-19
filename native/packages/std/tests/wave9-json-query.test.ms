// SPDX-License-Identifier: AGPL-3.0-or-later
// Track 9C tests: zero-copy streaming JSONPath-style query evaluator (`@modelscript/std/json/query`).
import { ErrorKind } from "@modelscript/std/core/error";
import { arenaAllocatedBytes, arenaInit } from "@modelscript/std/mem/arena";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { StringView } from "@modelscript/std/text/string-view";
import { assertNearF64 } from "@modelscript/std/test/assert";
import {
  JsonQueryKind,
  jsonQueryBool,
  jsonQueryCount,
  jsonQueryF64,
  jsonQueryFirst,
  jsonQueryI64,
  jsonQueryString,
  jsonQueryStrings,
  jsonQuerySumF64,
} from "@modelscript/std/json/query";

function sv(cstr: u8*): StringView {
  return StringView.fromCString(cstr as usize);
}

function storeDoc(): StringView {
  return sv(
    "{\"store\":{\"name\":\"BookHouse\",\"books\":[{\"title\":\"Dune\",\"price\":12.5},{\"title\":\"Solaris\",\"price\":15.0},{\"title\":\"Neuromancer\",\"price\":19.75}]},\"flags\":{\"active\":true,\"disabled\":false,\"empty\":null},\"count\":42,\"big\":9007199254740993}" as u8*,
  );
}

function ordersDoc(): StringView {
  return sv(
    "{\"orders\":[{\"customer\":\"alice\",\"items\":[{\"sku\":\"a1\",\"price\":10.5},{\"sku\":\"a2\",\"price\":4.25}]},{\"customer\":\"bob\",\"items\":[{\"sku\":\"b1\",\"price\":7.0}]},{\"customer\":\"carol\",\"items\":[{\"sku\":\"c1\",\"price\":1.5},{\"sku\":\"c2\",\"price\":2.75},{\"sku\":\"c3\",\"price\":3.0}]}]}" as u8*,
  );
}

export function test_json_query_nested_lookups(): i32 {
  let doc = storeDoc();

  let name = jsonQueryString(doc, sv("$.store.name" as u8*)) catch (e) { let _e = e; return 1; };
  if (name == null || !name.equals(sv("BookHouse" as u8*))) return 2;

  // Without leading '$'.
  let nameNoDollar = jsonQueryString(doc, sv("store.name" as u8*)) catch (e) { let _e = e; return 3; };
  if (nameNoDollar == null || !nameNoDollar.equals(sv("BookHouse" as u8*))) return 4;

  // With leading '.'.
  let nameLeadDot = jsonQueryString(doc, sv(".store.name" as u8*)) catch (e) { let _e = e; return 5; };
  if (nameLeadDot == null || !nameLeadDot.equals(sv("BookHouse" as u8*))) return 6;

  let b0 = jsonQueryString(doc, sv("$.store.books[0].title" as u8*)) catch (e) { let _e = e; return 7; };
  if (b0 == null || !b0.equals(sv("Dune" as u8*))) return 8;

  let b2p = jsonQueryF64(doc, sv("$.store.books[2].price" as u8*)) catch (e) { let _e = e; return 9; };
  if (b2p == null || assertNearF64(b2p, 19.75, 1e-9) != 0) return 10;

  let active = jsonQueryBool(doc, sv("$.flags.active" as u8*)) catch (e) { let _e = e; return 11; };
  if (active == null || !active) return 12;

  let disabled = jsonQueryBool(doc, sv("$.flags.disabled" as u8*)) catch (e) { let _e = e; return 13; };
  if (disabled == null || disabled) return 14;

  let nilVal = jsonQueryFirst(doc, sv("$.flags.empty" as u8*)) catch (e) { let _e = e; return 15; };
  if (nilVal.kind != JsonQueryKind.Null) return 16;

  let missing = jsonQueryFirst(doc, sv("$.missing.key" as u8*)) catch (e) { let _e = e; return 17; };
  if (missing.kind != JsonQueryKind.Missing) return 18;
  let missingStr = jsonQueryString(doc, sv("$.missing.key" as u8*)) catch (e) { let _e = e; return 19; };
  if (missingStr != null) return 20;

  let missingIdx = jsonQueryFirst(doc, sv("$.store.books[9].title" as u8*)) catch (e) { let _e = e; return 21; };
  if (missingIdx.kind != JsonQueryKind.Missing) return 22;

  let cnt = jsonQueryI64(doc, sv("$.count" as u8*)) catch (e) { let _e = e; return 23; };
  if (cnt == null || cnt != (42 as i64)) return 24;

  // Preserves exact 64-bit integer precision beyond f64 2^53.
  let big = jsonQueryI64(doc, sv("$.big" as u8*)) catch (e) { let _e = e; return 25; };
  if (big == null || big != (9007199254740993 as i64)) return 26;

  // Type mismatch helpers return null.
  let wrongStr = jsonQueryString(doc, sv("$.count" as u8*)) catch (e) { let _e = e; return 27; };
  if (wrongStr != null) return 28;
  let wrongF64 = jsonQueryF64(doc, sv("$.store.name" as u8*)) catch (e) { let _e = e; return 29; };
  if (wrongF64 != null) return 30;
  let wrongBool = jsonQueryBool(doc, sv("$.count" as u8*)) catch (e) { let _e = e; return 31; };
  if (wrongBool != null) return 32;
  let wrongI64 = jsonQueryI64(doc, sv("$.flags.active" as u8*)) catch (e) { let _e = e; return 33; };
  if (wrongI64 != null) return 34;

  // Matching an object returns Missing for scalar JsonQueryValue.
  let objFirst = jsonQueryFirst(doc, sv("$.store" as u8*)) catch (e) { let _e = e; return 35; };
  if (objFirst.kind != JsonQueryKind.Missing) return 36;

  // Root scalar query with '$'.
  let rootNum = jsonQueryF64(sv("3.25" as u8*), sv("$" as u8*)) catch (e) { let _e = e; return 37; };
  if (rootNum == null || assertNearF64(rootNum, 3.25, 1e-9) != 0) return 38;

  // Root array with wildcard/index.
  let rootArr = sv("[{\"name\":\"first\"},{\"name\":\"second\"}]" as u8*);
  let secondName = jsonQueryString(rootArr, sv("$[1].name" as u8*)) catch (e) { let _e = e; return 39; };
  if (secondName == null || !secondName.equals(sv("second" as u8*))) return 40;
  let allRootNames = jsonQueryStrings(rootArr, sv("$[*].name" as u8*)) catch (e) { let _e = e; return 41; };
  if (allRootNames.len != 2) return 42;
  if (!allRootNames.get(0).equals(sv("first" as u8*))) return 43;
  if (!allRootNames.get(1).equals(sv("second" as u8*))) return 44;

  // Zero-copy guarantee: returned StringView points strictly inside input buffer.
  let baseAddr = doc.data as usize;
  let endAddr = baseAddr + (doc.len as usize);
  let sliceAddr = name.data as usize;
  if (sliceAddr < baseAddr || sliceAddr + (name.len as usize) > endAddr) return 45;

  return 0;
}

export function test_json_query_wildcards_and_aggregations(): i32 {
  let doc = ordersDoc();

  let orderCount = jsonQueryCount(doc, sv("$.orders[*]" as u8*)) catch (e) { let _e = e; return 1; };
  if (orderCount != 3) return 2;

  let itemCount = jsonQueryCount(doc, sv("$.orders[*].items[*]" as u8*)) catch (e) { let _e = e; return 3; };
  if (itemCount != 6) return 4;

  // 10.5 + 4.25 + 7.0 + 1.5 + 2.75 + 3.0 = 29.0
  let total = jsonQuerySumF64(doc, sv("$.orders[*].items[*].price" as u8*)) catch (e) { let _e = e; return 5; };
  if (assertNearF64(total, 29.0, 1e-9) != 0) return 6;

  let missingSum = jsonQuerySumF64(doc, sv("$.orders[*].items[*].discount" as u8*)) catch (e) { let _e = e; return 7; };
  if (assertNearF64(missingSum, 0.0, 1e-12) != 0) return 8;

  let customers = jsonQueryStrings(doc, sv("$.orders[*].customer" as u8*)) catch (e) { let _e = e; return 9; };
  if (customers.len != 3) return 10;
  if (!customers.get(0).equals(sv("alice" as u8*))) return 11;
  if (!customers.get(1).equals(sv("bob" as u8*))) return 12;
  if (!customers.get(2).equals(sv("carol" as u8*))) return 13;

  // Verify zero-copy slicing on jsonQueryStrings results.
  let baseAddr = doc.data as usize;
  let endAddr = baseAddr + (doc.len as usize);
  for (let i: isize = 0; i < customers.len; i += 1) {
    let s = customers.get(i);
    let addr = s.data as usize;
    if (addr < baseAddr || addr + (s.len as usize) > endAddr) return 14;
  }

  // Count scalar/array/object matches mixed together.
  let mixed = sv("{\"x\":[1,\"a\",true,null,{},[]]}" as u8*);
  let mixedCount = jsonQueryCount(mixed, sv("$.x[*]" as u8*)) catch (e) { let _e = e; return 15; };
  if (mixedCount != 6) return 16;
  let mixedSum = jsonQuerySumF64(mixed, sv("$.x[*]" as u8*)) catch (e) { let _e = e; return 17; };
  if (assertNearF64(mixedSum, 1.0, 1e-12) != 0) return 18;
  let mixedStrs = jsonQueryStrings(mixed, sv("$.x[*]" as u8*)) catch (e) { let _e = e; return 19; };
  if (mixedStrs.len != 1 || !mixedStrs.get(0).equals(sv("a" as u8*))) return 20;

  return 0;
}

export function test_json_query_nested_arrays(): i32 {
  let doc = sv("{\"matrix\":[[10,20,30],[40,50,60],[70,80]]}" as u8*);

  let col1Count = jsonQueryCount(doc, sv("$.matrix[*][1]" as u8*)) catch (e) { let _e = e; return 1; };
  if (col1Count != 3) return 2;

  let col1Sum = jsonQuerySumF64(doc, sv("$.matrix[*][1]" as u8*)) catch (e) { let _e = e; return 3; };
  if (assertNearF64(col1Sum, 150.0, 1e-9) != 0) return 4;

  let col2Count = jsonQueryCount(doc, sv("$.matrix[*][2]" as u8*)) catch (e) { let _e = e; return 5; };
  if (col2Count != 2) return 6;

  let col2Sum = jsonQuerySumF64(doc, sv("$.matrix[*][2]" as u8*)) catch (e) { let _e = e; return 7; };
  if (assertNearF64(col2Sum, 90.0, 1e-9) != 0) return 8;

  let firstCol1 = jsonQueryF64(doc, sv("$.matrix[*][1]" as u8*)) catch (e) { let _e = e; return 9; };
  if (firstCol1 == null || assertNearF64(firstCol1, 20.0, 1e-9) != 0) return 10;

  let oobCount = jsonQueryCount(doc, sv("$.matrix[*][9]" as u8*)) catch (e) { let _e = e; return 11; };
  if (oobCount != 0) return 12;

  let m20 = jsonQueryI64(doc, sv("$.matrix[2][0]" as u8*)) catch (e) { let _e = e; return 13; };
  if (m20 == null || m20 != (70 as i64)) return 14;

  return 0;
}

function failsFirst(json: u8*, path: u8*): bool {
  let _v = jsonQueryFirst(sv(json), sv(path)) catch (e) {
    return e.kind == ErrorKind.InvalidInput;
  };
  return false;
}

function failsCount(json: u8*, path: u8*): bool {
  let _c = jsonQueryCount(sv(json), sv(path)) catch (e) {
    return e.kind == ErrorKind.InvalidInput;
  };
  return false;
}

function failsSum(json: u8*, path: u8*): bool {
  let _s = jsonQuerySumF64(sv(json), sv(path)) catch (e) {
    return e.kind == ErrorKind.InvalidInput;
  };
  return false;
}

export function test_json_query_errors(): i32 {
  // Malformed JSON propagation.
  if (!failsFirst("{" as u8*, "$.a" as u8*)) return 1;
  if (!failsFirst("{\"a\":1,}" as u8*, "$.missing" as u8*)) return 2;
  if (!failsFirst("{\"a\": [1, 2, ]}" as u8*, "$.a[5]" as u8*)) return 3;
  if (!failsCount("{\"a\":1} garbage" as u8*, "$.a" as u8*)) return 4;
  if (!failsSum("{\"items\":[1,2,bad]}" as u8*, "$.items[*]" as u8*)) return 5;
  if (!failsFirst("" as u8*, "$" as u8*)) return 6;
  if (!failsFirst("{\"a\":{\"x\":1" as u8*, "$.a" as u8*)) return 7;
  if (!failsCount("[1,2,3" as u8*, "$[*]" as u8*)) return 8;

  // Invalid path syntax.
  if (!failsFirst("{\"a\":1}" as u8*, "" as u8*)) return 10;
  if (!failsFirst("{\"a\":1}" as u8*, "$a" as u8*)) return 11;
  if (!failsFirst("{\"a\":1}" as u8*, "$..a" as u8*)) return 12;
  if (!failsFirst("{\"a\":1}" as u8*, "$.a." as u8*)) return 13;
  if (!failsFirst("{\"a\":1}" as u8*, "$.a[]" as u8*)) return 14;
  if (!failsFirst("{\"a\":1}" as u8*, "$.a[-1]" as u8*)) return 15;
  if (!failsFirst("{\"a\":1}" as u8*, "$.a[abc]" as u8*)) return 16;
  if (!failsFirst("{\"a\":1}" as u8*, "$.a[0" as u8*)) return 17;
  if (!failsFirst("{\"a\":1}" as u8*, "$.a[0]tail" as u8*)) return 18;
  if (!failsFirst("{\"a\":1}" as u8*, "$.a[*1]" as u8*)) return 19;
  if (!failsFirst("{\"a\":1}" as u8*, "$.a[999999999999999]" as u8*)) return 20;
  if (!failsFirst("{\"a\":1}" as u8*, "$.[0]" as u8*)) return 21;
  if (!failsFirst("{\"a\":1}" as u8*, "." as u8*)) return 22;

  // Path depth > 32 must fail.
  let deep = new ByteBuffer(80);
  deep.writeByte(36); // '$'
  for (let i = 0; i < 33; i += 1) {
    deep.writeString(".a" as u8*);
  }
  let deepView = deep.toView();
  let hitDepthErr = false;
  let _r = jsonQueryFirst(sv("{}" as u8*), deepView) catch (e) {
    hitDepthErr = e.kind == ErrorKind.InvalidInput;
  };
  if (!hitDepthErr) return 23;

  return 0;
}

function buildItemsPayload(n: i32): StringView {
  let buf = new ByteBuffer((n as isize) * 48 + 32);
  buf.writeString("{\"items\":[" as u8*);
  for (let i = 0; i < n; i += 1) {
    if (i > 0) buf.writeByte(44); // ','
    buf.writeString("{\"id\":" as u8*);
    buf.writeDecimalI64(i as i64);
    buf.writeString(",\"tag\":\"sensor-node\",\"price\":" as u8*);
    // 1.5 per item -> exact binary float, exact sum = 1.5 * n.
    buf.writeString("1.5" as u8*);
    buf.writeByte(125); // '}'
  }
  buf.writeString("]}" as u8*);
  return buf.toView();
}

export function test_json_query_sum_o1_memory(): i32 {
  arenaInit(8);
  let small = buildItemsPayload(10);
  let large = buildItemsPayload(1000); // > 40 KB JSON payload
  if (large.len < 30000) return 1;

  let path = sv("$.items[*].price" as u8*);

  let s0 = arenaAllocatedBytes();
  let smallSum = jsonQuerySumF64(small, path) catch (e) { let _e = e; return 2; };
  let smallDelta = arenaAllocatedBytes() - s0;
  if (assertNearF64(smallSum, 15.0, 1e-9) != 0) return 3;

  let l0 = arenaAllocatedBytes();
  let largeSum = jsonQuerySumF64(large, path) catch (e) { let _e = e; return 4; };
  let largeDelta = arenaAllocatedBytes() - l0;
  if (assertNearF64(largeSum, 1500.0, 1e-9) != 0) return 5;

  // Arena allocation must be strictly constant (independent of payload size) and tiny.
  if (largeDelta != smallDelta) return 6;
  if (largeDelta >= (1024 as usize)) return 7;

  return 0;
}
