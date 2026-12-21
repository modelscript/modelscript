// SPDX-License-Identifier: AGPL-3.0-or-later
// ModelScript native test assertions. Every `assert*` returns 0 on success and 1 on failure so tests can write
// `if (assertEqual(a, b) != 0) return 1;`. Use `expect*` to fail loudly instead: it prints the failure and exits.
import { bytesEqual } from "@modelscript/std/mem/bytes";
import { exitProcess, writeStderr } from "@modelscript/std/sys/pal";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String } from "@modelscript/std/text/string";

export function assertTrue(cond: bool): i32 {
  if (cond) return 0;
  return 1;
}

export function assertFalse(cond: bool): i32 {
  if (!cond) return 0;
  return 1;
}

export function assertEqual<T>(actual: T, expected: T): i32 {
  if (actual == expected) return 0;
  return 1;
}

export function assertNotEqual<T>(actual: T, unexpected: T): i32 {
  if (actual != unexpected) return 0;
  return 1;
}

export function assertNearF64(actual: f64, expected: f64, tol: f64): i32 {
  let diff = actual - expected;
  if (diff < 0.0) diff = -diff;
  if (diff <= tol) return 0;
  return 1;
}

export function assertBytesEqual(a: usize, b: usize, len: usize): i32 {
  if (bytesEqual(a, b, len)) return 0;
  return 1;
}

export function assertSliceEqual<T>(actual: T[], expected: T[]): i32 {
  if (actual.len != expected.len) return 1;
  unsafe {
    for (let i: isize = 0; i < actual.len; i += 1) {
      if (actual.data[i] != expected.data[i]) return 1;
    }
  }
  return 0;
}

// Aborts the process (status 70) with `message` when `cond` is false.
export function expect(cond: bool, message: String): void {
  if (cond) return;
  writeStderr("assertion failed: " as usize, 18);
  if (message.len > 0) writeStderr(message.data as usize, message.len as usize);
  writeStderr("\n" as usize, 1);
  exitProcess(70);
}

// Aborts the process (status 70) with a NUL-terminated C string `message` when `cond` is false.
export function expectCString(cond: bool, message: u8*): void {
  if (cond) return;
  writeStderr("assertion failed: " as usize, 18);
  let n = 0;
  unsafe {
    while (message[n] != 0u8) n += 1;
  }
  writeStderr(message as usize, n as usize);
  writeStderr("\n" as usize, 1);
  exitProcess(70);
}

// Equality assertion for i64 that prints a structured diff to stderr on mismatch.
export function assertEqualI64Diff(actual: i64, expected: i64, label: String): i32 {
  if (actual == expected) return 0;
  let b = new ByteBuffer(96);
  b.writeString("FAIL " as u8*);
  if (label.len > 0) b.writeView(label);
  b.writeString(": expected=" as u8*);
  b.writeDecimalI64(expected);
  b.writeString(", actual=" as u8*);
  b.writeDecimalI64(actual);
  b.writeByte(10);
  writeStderr(b.data as usize, b.len as usize);
  return 1;
}

// Equality assertion for String that prints a structured diff to stderr on mismatch.
export function assertEqualStringDiff(actual: String, expected: String, label: String): i32 {
  if (actual.equals(expected)) return 0;
  let b = new ByteBuffer(128 + actual.len + expected.len);
  b.writeString("FAIL " as u8*);
  if (label.len > 0) b.writeView(label);
  b.writeString(": expected=\"" as u8*);
  if (expected.len > 0) b.writeView(expected);
  b.writeString("\", actual=\"" as u8*);
  if (actual.len > 0) b.writeView(actual);
  b.writeString("\"\n" as u8*);
  writeStderr(b.data as usize, b.len as usize);
  return 1;
}
