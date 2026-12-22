// SPDX-License-Identifier: AGPL-3.0-or-later
// Wave 13B tests: safe `String` literals, `ByteBuffer.write(String)`, `@modelscript/std/io/print`,
// explicit `c"..."` C-string (`u8*`) literals, and backward-compatible `u8*` interop.
import { arenaInit } from "@modelscript/std/mem/arena";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String } from "@modelscript/std/text/string";
import { eprint, eprintln, print, println } from "@modelscript/std/io/print";

function cstrlen(p: u8*): isize {
  if ((p as usize) == 0) return 0;
  let n: isize = 0;
  unsafe {
    while (p[n] != 0u8) n += 1;
  }
  return n;
}

export function test_safe_string_literals(): i32 {
  arenaInit(16);

  let empty = "";
  if (empty.len != 0) return 1;
  let hello = "hello";
  if (hello.len != 5) return 2;
  if (!(hello == "hello")) return 3;
  if (hello != "hello") return 4;
  if (hello + "!" != "hello!") return 5;
  let esc = "a\nb";
  if (esc.len != 3 || esc[1] != 10u8) return 6;

  return 0;
}

export function test_byte_buffer_write_string(): i32 {
  arenaInit(16);

  let b = new ByteBuffer(8);
  b.write("");
  b.write("hello");
  let tail = ", " + "world";
  b.write(tail);
  if (!(b.toView() == "hello, world")) return 1;

  // Backward-compatible `writeString(u8*)` signature remains intact.
  b.writeString("!" as u8*);
  if (!(b.toView() == "hello, world!")) return 2;

  // `c"..."` passes directly to C-string APIs expecting `u8*`.
  b.writeString(c" ok");
  if (!(b.toView() == "hello, world! ok")) return 3;

  return 0;
}

export function test_io_print_helpers(): i32 {
  arenaInit(16);

  // Verify safe `String`-typed print helpers accept literals and empty strings directly.
  print("");
  println("");
  eprint("");
  eprintln("");
  return 0;
}

export function test_c_string_literals(): i32 {
  arenaInit(16);

  let s1: u8* = c"hello";
  if (cstrlen(s1) != 5) return 1;
  unsafe {
    if (s1[0] != 104u8 || s1[4] != 111u8 || s1[5] != 0u8) return 2;
  }

  let s2: u8* = c"hello\0";
  if (cstrlen(s2) != 5) return 3;
  unsafe {
    if (s2[5] != 0u8 || s2[6] != 0u8) return 4;
  }

  let sEmpty: u8* = c"";
  if (cstrlen(sEmpty) != 0) return 5;
  unsafe {
    if (sEmpty[0] != 0u8) return 6;
  }

  let roundtrip = String.fromCString(c"ffi" as usize);
  if (!(roundtrip == "ffi")) return 7;

  return 0;
}

export function test_legacy_u8_ptr_compat(): i32 {
  arenaInit(16);

  unsafe {
    let raw = "foo" as u8*;
    if (cstrlen(raw) != 3) return 1;
    if (raw[0] != 102u8 || raw[1] != 111u8 || raw[2] != 111u8 || raw[3] != 0u8) return 2;
  }

  let safePtr = "bar" as u8*;
  if (cstrlen(safePtr) != 3) return 3;

  let sv = String.fromCString("foo" as usize);
  if (!(sv == "foo")) return 4;

  let b = new ByteBuffer(8);
  b.writeString("foo" as u8*);
  if (!(b.toView() == "foo")) return 5;

  return 0;
}

@effects(no_unsafe)
function safe_c_str_helper(): u8* {
  return c"hello";
}

@effects(no_unsafe)
function safe_b_str_len(): isize {
  let bytes: u8[] = b"hello";
  return bytes.len;
}

export function test_c_string_under_no_unsafe(): i32 {
  arenaInit(16);

  let s = safe_c_str_helper();
  if (cstrlen(s) != 5) return 1;
  unsafe {
    if (s[0] != 104u8 || s[4] != 111u8 || s[5] != 0u8) return 2;
  }
  if (safe_b_str_len() != 5) return 3;

  return 0;
}
