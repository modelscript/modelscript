// SPDX-License-Identifier: AGPL-3.0-or-later
// Portable process arguments and exit (`@modelscript/std/sys`).
import * as pal from "@modelscript/std/sys/pal";

export function argumentCount(): i32 {
  return pal.countArguments();
}

export function getArgument(index: i32, outPtr: usize, maxLen: usize): i32 {
  return pal.copyArgument(index, outPtr, maxLen);
}

export function exit(code: i32): void {
  pal.exitProcess(code);
}

// Note: richer capability modules (`./env`, `./process`, `./random`, `./time`) are imported by subpath
// so this barrel remains Stage-0 compilable for `packages/compiler`.
