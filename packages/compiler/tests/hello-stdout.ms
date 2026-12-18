// SPDX-License-Identifier: AGPL-3.0-or-later
// Shared Hello World using std/io/streams stdout across x86-64 bare metal and 6502/NES.
import { stdoutInitNes, stdoutWrite } from "../std/io/streams";

export function main(): i32 {
  stdoutInitNes();
  stdoutWrite("Hello, World!" as ptr<u8> as usize, 13);
  return 0;
}
