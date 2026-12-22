// SPDX-License-Identifier: AGPL-3.0-or-later
// ModelScript native test assertions. Every `assert*` returns 0 on success and 1 on failure so tests can write
// `if (assertEqual(a, b) != 0) return 1;`. Use `expect*` to fail loudly instead: it prints the failure and exits.
import { bytesEqual } from "@modelscript/std/mem/bytes";
import { exitProcess, writeStderr } from "@modelscript/std/sys/pal";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String } from "@modelscript/std/text/string";

function writeFailPrefix(b: ByteBuffer, fnName: u8*, label: String): void {
  b.writeString("FAIL " as u8*);
  b.writeString(fnName);
  if (label.len > 0) {
    b.writeString(" " as u8*);
    b.writeView(label);
  }
  b.writeString(": " as u8*);
}

function writeBoolText(b: ByteBuffer, v: bool): void {
  if (v) b.writeString("true" as u8*);
  else b.writeString("false" as u8*);
}

function flushDiag(b: ByteBuffer): void {
  b.writeByte(10);
  writeStderr(b.data as usize, b.len as usize);
}

export function assertTrue(cond: bool): i32 {
  if (cond) return 0;
  writeStderr("FAIL assertTrue: expected: true, actual: false\n" as usize, 47);
  return 1;
}

export function assertFalse(cond: bool): i32 {
  if (!cond) return 0;
  writeStderr("FAIL assertFalse: expected: false, actual: true\n" as usize, 48);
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
  let b = new ByteBuffer(128);
  b.writeString("FAIL assertNearF64: expected: " as u8*);
  b.writeDecimalF64(expected, 6);
  b.writeString(" (tol: " as u8*);
  b.writeDecimalF64(tol, 6);
  b.writeString("), actual: " as u8*);
  b.writeDecimalF64(actual, 6);
  b.writeString(", diff: " as u8*);
  b.writeDecimalF64(diff, 6);
  flushDiag(b);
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

// Equality assertion for i32 that prints `expected: ..., actual: ...` to stderr on mismatch.
export function assertEqualI32Diff(actual: i32, expected: i32, label: String): i32 {
  if (actual == expected) return 0;
  let b = new ByteBuffer(96 + label.len);
  writeFailPrefix(b, "assertEqualI32" as u8*, label);
  b.writeString("expected: " as u8*);
  b.writeDecimalI32(expected);
  b.writeString(", actual: " as u8*);
  b.writeDecimalI32(actual);
  flushDiag(b);
  return 1;
}

export function assertEqualI32(actual: i32, expected: i32): i32 {
  return assertEqualI32Diff(actual, expected, String.new(0, 0));
}

// Equality assertion for i64 that prints `expected: ..., actual: ...` to stderr on mismatch.
export function assertEqualI64Diff(actual: i64, expected: i64, label: String): i32 {
  if (actual == expected) return 0;
  let b = new ByteBuffer(96 + label.len);
  writeFailPrefix(b, "assertEqualI64" as u8*, label);
  b.writeString("expected: " as u8*);
  b.writeDecimalI64(expected);
  b.writeString(", actual: " as u8*);
  b.writeDecimalI64(actual);
  flushDiag(b);
  return 1;
}

export function assertEqualI64(actual: i64, expected: i64): i32 {
  return assertEqualI64Diff(actual, expected, String.new(0, 0));
}

// Equality assertion for f64 that prints `expected: ..., actual: ...` to stderr on mismatch.
export function assertEqualF64Diff(actual: f64, expected: f64, label: String): i32 {
  if (actual == expected) return 0;
  let b = new ByteBuffer(128 + label.len);
  writeFailPrefix(b, "assertEqualF64" as u8*, label);
  b.writeString("expected: " as u8*);
  b.writeDecimalF64(expected, 6);
  b.writeString(", actual: " as u8*);
  b.writeDecimalF64(actual, 6);
  flushDiag(b);
  return 1;
}

export function assertEqualF64(actual: f64, expected: f64): i32 {
  return assertEqualF64Diff(actual, expected, String.new(0, 0));
}

// Equality assertion for bool that prints `expected: ..., actual: ...` to stderr on mismatch.
export function assertEqualBoolDiff(actual: bool, expected: bool, label: String): i32 {
  if (actual == expected) return 0;
  let b = new ByteBuffer(96 + label.len);
  writeFailPrefix(b, "assertEqualBool" as u8*, label);
  b.writeString("expected: " as u8*);
  writeBoolText(b, expected);
  b.writeString(", actual: " as u8*);
  writeBoolText(b, actual);
  flushDiag(b);
  return 1;
}

export function assertEqualBool(actual: bool, expected: bool): i32 {
  return assertEqualBoolDiff(actual, expected, String.new(0, 0));
}

// Equality assertion for String that prints `expected: "...", actual: "..."` to stderr on mismatch.
export function assertEqualStringDiff(actual: String, expected: String, label: String): i32 {
  if (actual.equals(expected)) return 0;
  let b = new ByteBuffer(128 + label.len + actual.len + expected.len);
  writeFailPrefix(b, "assertEqualString" as u8*, label);
  b.writeString("expected: \"" as u8*);
  if (expected.len > 0) b.writeView(expected);
  b.writeString("\", actual: \"" as u8*);
  if (actual.len > 0) b.writeView(actual);
  b.writeString("\"" as u8*);
  flushDiag(b);
  return 1;
}

export function assertEqualString(actual: String, expected: String): i32 {
  return assertEqualStringDiff(actual, expected, String.new(0, 0));
}
