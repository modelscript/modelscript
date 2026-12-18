// SPDX-License-Identifier: AGPL-3.0-or-later
// Portable standard I/O (`@modelscript/std/io`).
import { writeStderr, writeStdout } from "@modelscript/std/sys/pal";
import { StringView } from "@modelscript/std/text/string-view";

export function print(ptr: usize, len: usize): void {
  writeStdout(ptr, len);
}

export function printError(ptr: usize, len: usize): void {
  writeStderr(ptr, len);
}

export function printView(view: StringView): void {
  if (view.len > 0) writeStdout(view.data as usize, view.len as usize);
}

export function printErrorView(view: StringView): void {
  if (view.len > 0) writeStderr(view.data as usize, view.len as usize);
}

// Prints `view` followed by a newline.
export function printLine(view: StringView): void {
  printView(view);
  writeStdout("\n" as usize, 1);
}

// Note: richer stream modules (`./stream`, `./descriptor`, `./memory`, `./buffered`) are imported
// by subpath so this barrel remains Stage-0 compilable for `packages/compiler`.
