// SPDX-License-Identifier: AGPL-3.0-or-later
// Process environment (`@modelscript/std/sys/env`).
import { alloc, scratchAlloc, scratchMark, scratchReset } from "@modelscript/std/mem/arena";
import { copyBytes } from "@modelscript/std/mem/bytes";
import { copyEnvironmentEntry, countEnvironmentEntries } from "@modelscript/std/sys/pal/wasi-env";
import { String } from "@modelscript/std/text/string";

const ENTRY_CAPACITY: usize = 32768;

export function environmentCount(): i32 {
  return countEnvironmentEntries();
}

// Value of variable `name`, copied into the arena (`null` when unset). Entries over 32 KiB are skipped.
@alloc(ManualScratch)
export function getEnvironment(name: String): String? {
  let mark = scratchMark();
  let entry = scratchAlloc(ENTRY_CAPACITY);
  let count = countEnvironmentEntries();
  for (let i = 0; i < count; i += 1) {
    let n = copyEnvironmentEntry(i, entry, ENTRY_CAPACITY);
    if (n <= name.len) continue;
    let text = String.new(entry, n as isize);
    if (text.data[name.len] != 61u8) continue;
    if (!text.startsWith(name)) continue;
    let valueLen = n - (name.len as i32) - 1;
    let copy = alloc((valueLen + 1) as usize);
    copyBytes(copy, entry + (name.len as usize) + 1, valueLen as usize);
    scratchReset(mark);
    return String.new(copy, valueLen as isize);
  }
  scratchReset(mark);
  return null;
}
