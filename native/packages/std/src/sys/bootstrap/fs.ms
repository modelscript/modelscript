// SPDX-License-Identifier: AGPL-3.0-or-later
// Stage-0-safe whole-file operations (`@modelscript/std/sys/bootstrap/fs`).
// Used by `packages/compiler` during cold-start bootstrap. General callers should use `@modelscript/std/fs`.
import { alloc, scratchAlloc, scratchMark, scratchReset } from "@modelscript/std/mem/arena";
import { copyBytes } from "@modelscript/std/mem/bytes";
import {
  OpenFlags,
  SCRATCH_WIDE,
  closeDescriptor,
  openPath,
  readDescriptor,
  writeDescriptor
} from "@modelscript/std/sys/pal";
import { String } from "@modelscript/std/text/string";

// Reads up to `maxLen` bytes. Returns the byte count, -1 on any I/O error, or -2 when the file is larger.
export function readFile(pathPtr: usize, pathLen: usize, outPtr: usize, maxLen: usize): i32 {
  let fd = openPath(pathPtr, pathLen, OpenFlags.Read);
  if (fd < 0) return -1;
  let total: usize = 0;
  while (total < maxLen) {
    let n = readDescriptor(fd, outPtr + total, maxLen - total);
    if (n < 0) {
      closeDescriptor(fd);
      return -1;
    }
    if (n == 0) break;
    total += n as usize;
  }
  if (total == maxLen) {
    // Probe one extra byte to detect truncation (the caller grows its buffer on -2).
    let extra = readDescriptor(fd, SCRATCH_WIDE, 1);
    if (extra > 0) {
      closeDescriptor(fd);
      return -2;
    }
  }
  closeDescriptor(fd);
  return total as i32;
}

// Creates or truncates `path` and writes all of `data`. Returns 0 or -1.
export function writeFile(pathPtr: usize, pathLen: usize, dataPtr: usize, dataLen: usize): i32 {
  let fd = openPath(pathPtr, pathLen, OpenFlags.Write | OpenFlags.Create | OpenFlags.Truncate);
  if (fd < 0) return -1;
  let written = writeDescriptor(fd, dataPtr, dataLen);
  closeDescriptor(fd);
  if (written < 0 || (written as usize) != dataLen) return -1;
  return 0;
}

// Reads a whole file into a NUL-terminated arena copy. Returns `String(0, -1)` on failure
// (use `fs/file`'s `File.readAll` for `throws Error`).
@alloc(ManualScratch)
export function readFileToStringView(path: String): String {
  let cap: usize = 65536;
  let mark = scratchMark();
  while (true) {
    let tmpBuf = scratchAlloc(cap);
    let n = readFile(path.data as usize, path.len as usize, tmpBuf, cap);
    if (n == -2) {
      scratchReset(mark);
      cap = cap * 2;
      continue;
    }
    if (n < 0) {
      scratchReset(mark);
      return String.new(0, -1);
    }
    let outBuf = alloc(n + 1);
    copyBytes(outBuf, tmpBuf, n as usize);
    unsafe {
      (outBuf as u8*)[n] = 0 as u8;
    }
    scratchReset(mark);
    return String.new(outBuf, n);
  }
}
