// SPDX-License-Identifier: AGPL-3.0-or-later
import io;
import io as ioAlias;
import { print } from io;
import { printError } from std:io;

export function test_stage0_short_imports(): i32 {
  // Verify all four short import forms resolve and typecheck cleanly in stage0.
  let p: usize = 0;
  if (p != 0) {
    io.print(p, 0);
    ioAlias.print(p, 0);
    print(p, 0);
    printError(p, 0);
  }
  return 0;
}
