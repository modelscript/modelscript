// SPDX-License-Identifier: AGPL-3.0-or-later
// Wave A dogfooding test across `@modelscript/std`:
// - Default interface methods on `InputStream` / `OutputStream` with implicit `throws` propagation & `try { } catch`
// - `rethrows` on `Vector.map`, `Deque.map`, `HashMap.forEach`, `HashSet.forEach`
// - `StringView` literals, `b"..."` byte slices, `Vector.asSlice()`, `for (x in slice)`, `|>`, `..=`
// - `static` factory methods on `SocketAddress` and `Instant`
import { arenaInit } from "@modelscript/std/mem/arena";
import { Error, ERROR_KIND_INVALID_INPUT, ERROR_KIND_UNEXPECTED_EOF } from "@modelscript/std/core/error";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { StringView } from "@modelscript/std/text/string-view";
import { parseI32 } from "@modelscript/std/text/parse";
import { InputStream, OutputStream } from "@modelscript/std/io/stream";
import { BufferOutputStream, SliceInputStream } from "@modelscript/std/io/memory";
import { Vector } from "@modelscript/std/coll/vector";
import { Deque } from "@modelscript/std/coll/deque";
import { SocketAddress } from "@modelscript/std/net/address";
import { Instant } from "@modelscript/std/sys/time";
import { assertEqual, assertTrue } from "@modelscript/std/test/assert";

function writeGreetingAndReadBack(): StringView throws Error {
  let buf = new ByteBuffer(16);
  let out: OutputStream = new BufferOutputStream(buf);
  out.writeView("hello");
  out.writeLine(" world");
  out.flush();

  let inp: InputStream = new SliceInputStream(buf.toView());
  return inp.readToEnd();
}

function parseVectorStrict(items: Vector<StringView>): Vector<i32> throws Error {
  return items.map<i32>((s: StringView) => parseI32(s));
}

function parseDequeStrict(items: Deque<StringView>): Deque<i32> throws Error {
  return items.map<i32>((s: StringView) => parseI32(s));
}

function addOne(x: i32): i32 {
  return x + 1;
}

function mulBy(x: i32, factor: i32): i32 {
  return x * factor;
}

export function test_stream_default_methods_and_try_catch(): i32 {
  arenaInit(16);
  let got: StringView = "";
  let caught = false;
  try {
    got = writeGreetingAndReadBack();
  } catch (e) {
    caught = true;
  }
  if (caught) return 1;
  if (assertTrue(got.equals("hello world\n")) != 0) return 2;

  // Test `readAllToView` and `readExact` default methods directly on concrete stream
  let concrete = new SliceInputStream("abcde");
  let all = concrete.readAllToView() catch "";
  if (assertTrue(all.equals("abcde")) != 0) return 3;

  let shortInp = new SliceInputStream("hi");
  let scratch = new ByteBuffer(8);
  scratch.ensure(8);
  let eofKind = 0;
  try {
    shortInp.readExact(scratch.data, 5);
  } catch (e) {
    eofKind = e.kind;
  }
  if (assertEqual(eofKind, ERROR_KIND_UNEXPECTED_EOF) != 0) return 4;
  return 0;
}

export function test_vector_and_deque_rethrows(): i32 {
  arenaInit(16);

  // Pure lambda on Vector.map requires no `catch` or `throws`
  let words: Vector<StringView> = new Vector<StringView>(4);
  words.push("10");
  words.push("20");
  words.push("30");
  let lengths = words.map<isize>((s: StringView) => s.len);
  if (assertEqual(lengths.len, 3 as isize) != 0) return 1;
  if (assertEqual(lengths.get(0), 2 as isize) != 0) return 2;

  // Throwing lambda (`parseI32`) via `rethrows` on Vector.map — happy path
  let parsed = parseVectorStrict(words) catch (e) { return 3; };
  if (assertEqual(parsed.len, 3 as isize) != 0) return 4;
  if (assertEqual(parsed.get(0) + parsed.get(1) + parsed.get(2), 60) != 0) return 5;

  // Throwing lambda — error path + inline `catch` fallback
  let badWords: Vector<StringView> = new Vector<StringView>(4);
  badWords.push("42");
  badWords.push("not-a-number");
  let errKind = 0;
  try {
    let _ = parseVectorStrict(badWords);
  } catch (e) {
    errKind = e.kind;
  }
  if (assertEqual(errKind, ERROR_KIND_INVALID_INPUT) != 0) return 6;

  // Inline `catch` fallback inside pure lambda
  let safeParsed = badWords.map<i32>((s: StringView) => parseI32(s) catch -1);
  if (assertEqual(safeParsed.get(0), 42) != 0) return 7;
  if (assertEqual(safeParsed.get(1), -1) != 0) return 8;

  // Deque.map with `rethrows` (pure and throwing)
  let dq: Deque<StringView> = new Deque<StringView>(4);
  dq.pushBack("7");
  dq.pushBack("8");
  let dqLens = dq.map<isize>((s: StringView) => s.len);
  if (assertEqual(dqLens.get(0) + dqLens.get(1), 2 as isize) != 0) return 9;

  let dqNums = parseDequeStrict(dq) catch (e) { return 10; };
  if (assertEqual(dqNums.get(0) + dqNums.get(1), 15) != 0) return 11;

  dq.pushBack("oops");
  let dqErrKind = 0;
  try {
    let _ = parseDequeStrict(dq);
  } catch (e) {
    dqErrKind = e.kind;
  }
  if (assertEqual(dqErrKind, ERROR_KIND_INVALID_INPUT) != 0) return 12;

  return 0;
}

export function test_slices_pipeline_ranges_and_static_structs(): i32 {
  arenaInit(16);

  // `b"..."` byte slice + `for (b in bytes)`
  let bytes: u8[] = b"ABC";
  let byteSum = 0;
  for (b in bytes) {
    byteSum += b as i32;
  }
  // 65 + 66 + 67 = 198
  if (assertEqual(byteSum, 198) != 0) return 1;

  // Inclusive range `..=` + `Vector.asSlice()` + `for (x in slice)` + `|>` pipeline
  let nums: Vector<i32> = new Vector<i32>(8);
  for (i in 1..=5) {
    nums.push(i |> addOne |> mulBy(2));
  }
  // (1+1)*2=4, 6, 8, 10, 12 => sum = 40
  let total = 0;
  let slice: i32[] = nums.asSlice();
  for (x in slice) {
    total += x;
  }
  if (assertEqual(total, 40) != 0) return 2;

  // Explicit `static` factory methods on `struct`s
  let addr = SocketAddress.ipv4(10, 0, 0, 1, 443);
  if (assertEqual(addr.octet(0), 10) != 0 || assertEqual(addr.port, 443) != 0) return 3;
  let t0 = Instant.fromNanoseconds(1000 as i64);
  let t1 = Instant.fromNanoseconds(2500 as i64);
  if (assertEqual(t1.since(t0), 1500 as i64) != 0) return 4;

  return 0;
}
