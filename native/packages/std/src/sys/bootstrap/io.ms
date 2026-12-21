// SPDX-License-Identifier: AGPL-3.0-or-later
// Stage-0-safe standard I/O (`@modelscript/std/sys/bootstrap/io`).
// Used by `packages/compiler` during cold-start bootstrap. General callers should use `@modelscript/std/io`.
import { writeStderr, writeStdout } from "@modelscript/std/sys/pal";
import { String } from "@modelscript/std/text/string";

export function print(ptr: usize, len: usize): void {
  writeStdout(ptr, len);
}

export function printError(ptr: usize, len: usize): void {
  writeStderr(ptr, len);
}

export function printView(view: String): void {
  if (view.len > 0) writeStdout(view.data as usize, view.len as usize);
}

export function printErrorView(view: String): void {
  if (view.len > 0) writeStderr(view.data as usize, view.len as usize);
}

// Prints `view` followed by a newline.
export function printLine(view: String): void {
  printView(view);
  writeStdout("\n" as usize, 1);
}
