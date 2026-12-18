// SPDX-License-Identifier: AGPL-3.0-or-later
// External DOS utility ("HELLO.ELF") executed in foreground by COMMAND.ELF.
import { dosExit, dosWrite } from "../std/platform/sys/dos/dos";

export function main(): i32 {
  let msg: ptr<u8> = "Hello from DOS external ELF!\n" as ptr<u8>;
  dosWrite(msg as usize, 29);
  dosExit(42);
  return 42;
}
