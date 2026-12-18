// SPDX-License-Identifier: AGPL-3.0-or-later
import { arenaInit } from "@modelscript/std/mem/arena";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { StringView } from "@modelscript/std/text/string-view";
import { InputStream, OutputStream, copyStream, readExact, readToEnd, writeAll, writeLine } from "@modelscript/std/io/stream";
import { BufferOutputStream, SliceInputStream } from "@modelscript/std/io/memory";
import { BufferedInputStream, BufferedOutputStream } from "@modelscript/std/io/buffered";
import { assertEqual, assertFalse, assertTrue } from "@modelscript/std/test/assert";

export function test_memory_streams(): i32 {
  arenaInit(16);
  let sink = new ByteBuffer(4);
  let out = new BufferOutputStream(sink);
  try writeAll(out, StringView.fromCString("hello" as usize)) catch (e) { return 1; };
  try writeLine(out, StringView.fromCString(" world" as usize)) catch (e) { return 2; };
  let expected: StringView = StringView.fromCString("hello world\n" as usize);
  if (assertTrue(sink.toView().equals(expected)) != 0) return 3;

  let input = new SliceInputStream(expected);
  let all = try readToEnd(input) catch (e) { return 4; };
  if (assertTrue(all.equals(expected)) != 0) return 5;

  let again = new SliceInputStream(expected);
  let head: u8* = (sink.data as u8*);
  try readExact(again, head, 5) catch (e) { return 6; };
  let tooMuch = new SliceInputStream(StringView.fromCString("ab" as usize));
  let failed = false;
  try readExact(tooMuch, head, 5) catch (e) { failed = true; };
  if (assertTrue(failed) != 0) return 7;
  return 0;
}

export function test_buffered_stream(): i32 {
  arenaInit(16);
  let sink = new ByteBuffer(4);
  let inner = new BufferOutputStream(sink);
  let buffered = new BufferedOutputStream(inner, 8);
  try buffered.write("abc" as u8*, 3) catch (e) { return 1; };
  if (assertEqual(sink.len, 0) != 0) return 2;
  try buffered.write("defghijk" as u8*, 8) catch (e) { return 3; };
  try buffered.flush() catch (e) { return 4; };
  if (assertTrue(sink.toView().equals(StringView.fromCString("abcdefghijk" as usize))) != 0) return 5;
  return 0;
}

export function test_buffered_input_stream(): i32 {
  arenaInit(16);
  let src = new SliceInputStream(StringView.fromCString("first\r\nsecond\nthird" as usize));
  let reader = new BufferedInputStream(src, 4);
  let l1 = try reader.readLine() catch (e) { return 1; };
  if (assertTrue(l1.isSome()) != 0) return 2;
  if (assertTrue(l1.unwrapOr(StringView.new(0, 0)).equals(StringView.fromCString("first" as usize))) != 0) return 3;
  let l2 = try reader.readLine() catch (e) { return 4; };
  if (assertTrue(l2.unwrapOr(StringView.new(0, 0)).equals(StringView.fromCString("second" as usize))) != 0) return 5;
  let l3 = try reader.readLine() catch (e) { return 6; };
  if (assertTrue(l3.unwrapOr(StringView.new(0, 0)).equals(StringView.fromCString("third" as usize))) != 0) return 7;
  let eof = try reader.readLine() catch (e) { return 8; };
  if (assertFalse(eof.isSome()) != 0) return 9;
  return 0;
}

export function test_streams_are_values_of_interface_type(): i32 {
  arenaInit(16);
  let sink = new ByteBuffer(4);
  let out: OutputStream = new BufferOutputStream(sink);
  let src: InputStream = new SliceInputStream(StringView.fromCString("copy me" as usize));
  let copied = try copyStream(src, out) catch (e) { return 1; };
  if (assertTrue(copied == (7 as i64)) != 0) return 2;
  if (assertTrue(sink.toView().equals(StringView.fromCString("copy me" as usize))) != 0) return 3;

  let sink2 = new ByteBuffer(4);
  let layered: OutputStream = new BufferedOutputStream(new BufferOutputStream(sink2), 4);
  try writeAll(layered, StringView.fromCString("xyz" as usize)) catch (e) { return 4; };
  if (assertEqual(sink2.len, 0) != 0) return 5;
  try layered.flush() catch (e) { return 6; };
  if (assertTrue(sink2.toView().equals(StringView.fromCString("xyz" as usize))) != 0) return 7;
  return 0;
}
