// SPDX-License-Identifier: AGPL-3.0-or-later
// Unrecoverable failure: prints `panic: <message>` to stderr and exits with status 101.
import { exitProcess, writeStderr } from "@modelscript/std/sys/pal";
import { cStringLength } from "@modelscript/std/mem/bytes";
import { StringView } from "@modelscript/std/text/string-view";

export function panicString(message: StringView): void {
  writeStderr("panic: " as usize, 7);
  if (message.len > 0) writeStderr(message.data as usize, message.len as usize);
  writeStderr("\n" as usize, 1);
  exitProcess(101);
}

export function panicIfString(condition: bool, message: StringView): void {
  if (condition) panicString(message);
}

export function panic(message: u8*): void {
  writeStderr("panic: " as usize, 7);
  writeStderr(message as usize, cStringLength(message as usize));
  writeStderr("\n" as usize, 1);
  exitProcess(101);
}

export function panicIf(condition: bool, message: u8*): void {
  if (condition) panic(message);
}
