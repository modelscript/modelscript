// SPDX-License-Identifier: AGPL-3.0-or-later
// Portable whole-file operations (`@modelscript/std/fs`). Stage0-safe; richer APIs live in `fs/file`.
import { alloc, scratchAlloc, scratchMark, scratchReset } from "@modelscript/std/mem/arena";
import { copyBytes } from "@modelscript/std/mem/bytes";
import {
  OPEN_CREATE,
  OPEN_READ,
  OPEN_TRUNCATE,
  OPEN_WRITE,
  SCRATCH_WIDE,
  closeDescriptor,
  openPath,
  readDescriptor,
  writeDescriptor
} from "@modelscript/std/sys/pal";
import { StringView } from "@modelscript/std/text/string-view";
export { Path } from "./path";

// Reads up to `maxLen` bytes. Returns the byte count, -1 on any I/O error, or -2 when the file is larger.
export function readFile(pathPtr: usize, pathLen: usize, outPtr: usize, maxLen: usize): i32 {
  let fd = openPath(pathPtr, pathLen, OPEN_READ);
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
  let fd = openPath(pathPtr, pathLen, OPEN_WRITE | OPEN_CREATE | OPEN_TRUNCATE);
  if (fd < 0) return -1;
  let written = writeDescriptor(fd, dataPtr, dataLen);
  closeDescriptor(fd);
  if (written < 0 || (written as usize) != dataLen) return -1;
  return 0;
}

// Reads a whole file into a NUL-terminated arena copy. Returns `StringView(0, -1)` on failure
// (use `fs/file`'s `readAllToView` for a `Result`).
export function readFileToStringView(path: StringView): StringView {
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
      return StringView.new(0, -1);
    }
    let outBuf = alloc(n + 1);
    copyBytes(outBuf, tmpBuf, n as usize);
    (outBuf as u8*)[n] = 0 as u8;
    scratchReset(mark);
    return StringView.new(outBuf, n);
  }
}
