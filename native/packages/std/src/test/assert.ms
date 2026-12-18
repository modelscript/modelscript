// SPDX-License-Identifier: AGPL-3.0-or-later
// ModelScript native test assertions. Every `assert*` returns 0 on success and 1 on failure so tests can write
// `if (assertEqual(a, b) != 0) return 1;`. Use `expect*` to fail loudly instead: it prints the failure and exits.
import { bytesEqual } from "@modelscript/std/mem/bytes";
import { exitProcess, writeStderr } from "@modelscript/std/sys/pal";
import { StringView } from "@modelscript/std/text/string-view";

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

// Aborts the process (status 70) with `message` when `cond` is false.
export function expect(cond: bool, message: StringView): void {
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
  while (message[n] != 0u8) n += 1;
  writeStderr(message as usize, n as usize);
  writeStderr("\n" as usize, 1);
  exitProcess(70);
}
