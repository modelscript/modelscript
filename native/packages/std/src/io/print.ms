// SPDX-License-Identifier: AGPL-3.0-or-later
// Safe `String`-typed console output helpers (`@modelscript/std/io/print`).
// Reuses `@modelscript/std/sys/bootstrap/io` so callers pass `String` directly without `as u8*`.
import { printErrorView, printLine, printView } from "../sys/bootstrap/io";
import { String } from "@modelscript/std/text/string";

export function print(text: String): void {
  printView(text);
}

export function println(text: String): void {
  printLine(text);
}

export function eprint(text: String): void {
  printErrorView(text);
}

export function eprintln(text: String): void {
  printErrorView(text);
  printErrorView("\n");
}
